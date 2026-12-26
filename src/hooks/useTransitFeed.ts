import { useCallback, useEffect, useState } from 'react';
import { syncServerClock } from '../shared/serverClock';
import type {
  BusVehicle,
  BusesApiResponse,
  FlightVehicle,
  FlightsApiResponse,
  TrainArrivalPrediction,
  TrainVehicle,
  TrainsApiResponse,
} from '../shared/types';

const TRAIN_POLL_MS = 5_000;
const BUS_POLL_MS = 12_000;
const FLIGHT_POLL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;

// Stable references, so consumers do not see a new array on every render.
const NO_TRAINS: TrainVehicle[] = [];
const NO_BUSES: BusVehicle[] = [];
const NO_FLIGHTS: FlightVehicle[] = [];
const NO_ARRIVALS: Record<string, TrainArrivalPrediction[]> = {};

export type FeedSource = 'live' | 'simulated';

/** Whether a feed has answered yet. A vehicle missing from one that has not may still turn up. */
export type FeedReach = 'waiting' | 'unreachable' | 'answered';

/** What to say about a missing vehicle while its feed has not answered. null once it has. */
export function describeFeedWait(reach: FeedReach, subject: string): string | null {
  if (reach === 'waiting') return `Looking for this ${subject}…`;
  if (reach === 'unreachable') return 'Can’t reach the live feed. Still trying…';
  return null;
}

export interface TransitFeed {
  trains: TrainVehicle[];
  arrivalsByStation: Record<string, TrainArrivalPrediction[]>;
  buses: BusVehicle[];
  flights: FlightVehicle[];
  /** null until the first response arrives. */
  railSource: FeedSource | null;
  busSource: FeedSource | null;
  flightSource: FeedSource | null;
  railReach: FeedReach;
  busReach: FeedReach;
  flightReach: FeedReach;
  railNotice: string | null;
  /** Client clock (ms) when the rail feed last arrived. Countdowns tick from here. */
  lastUpdated: number | null;
  isLoading: boolean;
  error: string | null;
  /** True while the rail feed keeps failing. Arrivals and train positions are then stale or missing. */
  isRailOffline: boolean;
  refresh: () => void;
}

interface PollState<T> {
  data: T | null;
  receivedAt: number | null;
  error: string | null;
  /** Polls failed in a row. One is a hiccup; the data on screen is a few seconds old at most. */
  failures: number;
}

function usePolledJson<T>(
  url: string,
  intervalMs: number,
  enabled: boolean,
  refreshNonce: number,
): PollState<T> {
  const [state, setState] = useState<PollState<T>>({
    data: null,
    receivedAt: null,
    error: null,
    failures: 0,
  });

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let isPolling = false;

    // Each poll is scheduled when the previous one settles, so requests never overlap.
    const poll = async () => {
      // A hidden tab or a locked phone stops polling. Coming back fetches at once.
      if (document.hidden) return;
      isPolling = true;
      try {
        const response = await fetch(url, {
          cache: 'no-store',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
        if (!response.ok) throw new Error(`${url} responded with ${response.status}`);
        syncServerClock(response.headers);
        const data = (await response.json()) as T;
        if (controller.signal.aborted) return;
        setState({ data, receivedAt: Date.now(), error: null, failures: 0 });
      } catch (cause) {
        if (controller.signal.aborted) return;
        const error = cause instanceof Error ? cause.message : `${url} is unreachable`;
        setState((previous) => ({ ...previous, error, failures: previous.failures + 1 }));
      }
      isPolling = false;
      timer = window.setTimeout(() => void poll(), intervalMs);
    };

    const handleVisibility = () => {
      window.clearTimeout(timer);
      if (!document.hidden && !isPolling) void poll();
    };

    void poll();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [url, intervalMs, enabled, refreshNonce]);

  return state;
}

function reachOf({ data, error }: PollState<unknown>): FeedReach {
  if (data !== null) return 'answered';
  return error === null ? 'waiting' : 'unreachable';
}

export function useTransitFeed(showBuses: boolean, showFlights = true): TransitFeed {
  const [refreshNonce, setRefreshNonce] = useState(0);
  const refresh = useCallback(() => setRefreshNonce((nonce) => nonce + 1), []);

  const rail = usePolledJson<TrainsApiResponse>('/api/trains', TRAIN_POLL_MS, true, refreshNonce);
  const bus = usePolledJson<BusesApiResponse>('/api/buses', BUS_POLL_MS, showBuses, refreshNonce);
  const flight = usePolledJson<FlightsApiResponse>(
    '/api/flights',
    FLIGHT_POLL_MS,
    showFlights,
    refreshNonce,
  );

  return {
    trains: rail.data?.trains ?? NO_TRAINS,
    arrivalsByStation: rail.data?.arrivalsByStation ?? NO_ARRIVALS,
    buses: showBuses ? (bus.data?.buses ?? NO_BUSES) : NO_BUSES,
    flights: showFlights ? (flight.data?.flights ?? NO_FLIGHTS) : NO_FLIGHTS,
    railSource: rail.data?.source ?? null,
    busSource: bus.data?.source ?? null,
    flightSource: flight.data?.source ?? null,
    railReach: reachOf(rail),
    busReach: reachOf(bus),
    flightReach: reachOf(flight),
    railNotice: rail.data?.notice ?? null,
    lastUpdated: rail.receivedAt,
    isLoading: rail.data === null && rail.error === null,
    error: rail.error ?? (showBuses ? bus.error : null),
    isRailOffline: rail.error !== null && (rail.data === null || rail.failures >= 2),
    refresh,
  };
}

/** Client clock that re-renders the caller once a second. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** Seconds left on a prediction, counted down locally between polls. */
export function secondsRemaining(
  waitingSeconds: number,
  lastUpdated: number | null,
  now: number,
): number {
  const elapsed = lastUpdated === null ? 0 : Math.max(0, (now - lastUpdated) / 1_000);
  return Math.max(0, Math.round(waitingSeconds - elapsed));
}

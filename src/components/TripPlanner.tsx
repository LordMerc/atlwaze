import { ArrowRight, ArrowUpDown, BusFront, ChevronDown, Clock, Shuffle } from 'lucide-react';
import { useRef, type RefObject } from 'react';
import { LINES, STATIONS_BY_ID } from '../data';
import { secondsRemaining, useNow } from '../hooks/useTransitFeed';
import type {
  BusVehicle,
  PlannedTrip,
  StationInfo,
  TrainArrivalPrediction,
  TripLeg,
} from '../shared/types';
import { LineBadge } from './LineFilterBar';
import { MobileSheet } from './MobileSheet';
import { StationCombobox } from './TopBar';
import { PanelCloseButton } from './TrainInspector';

interface TripPlannerProps {
  fromId: string | null;
  toId: string | null;
  trip: PlannedTrip | null;
  originArrivals?: TrainArrivalPrediction[];
  buses?: BusVehicle[];
  lastUpdated?: number | null;
  onChangeFrom: (stationId: string | null) => void;
  onChangeTo: (stationId: string | null) => void;
  onSelectBus?: (busId: string) => void;
  onClear: () => void;
  onClose: () => void;
}

export function TripPlanner({
  fromId,
  toId,
  trip,
  originArrivals = [],
  buses = [],
  lastUpdated = null,
  onChangeFrom,
  onChangeTo,
  onSelectBus,
  onClear,
  onClose,
}: TripPlannerProps) {
  const now = useNow();
  const toInputRef = useRef<HTMLInputElement>(null);

  const handlePickFrom = (stationId: string) => {
    onChangeFrom(stationId);
    if (!toId) {
      window.setTimeout(() => toInputRef.current?.focus(), 40);
    }
  };

  const swap = () => {
    onChangeFrom(toId);
    onChangeTo(fromId);
  };

  let hint = 'Pick any two MARTA rail stations to map the fastest route.';
  if (fromId && fromId === toId) {
    hint = 'Origin and destination are the same station. Pick a different stop.';
  } else if (fromId && toId) {
    hint = 'No rail route connects these stations.';
  }

  // Find the next live train matching Leg 1's line & direction at the origin station
  const firstLeg = trip?.legs[0];
  const nextTrainSeconds = (() => {
    if (!firstLeg || originArrivals.length === 0) return null;
    const matching = originArrivals
      .filter((a) => a.line === firstLeg.line && a.direction === firstLeg.direction)
      .map((a) => secondsRemaining(a.waitingSeconds, lastUpdated, now))
      .sort((a, b) => a - b);
    return matching[0] ?? null;
  })();

  const destinationStation = trip ? STATIONS_BY_ID[trip.toStationId] : undefined;
  const connectingBuses =
    destinationStation && buses.length > 0
      ? findConnectingBuses(destinationStation, buses, now)
      : [];

  return (
    <MobileSheet
      side="left"
      label="Trip planner"
      onClose={onClose}
      liftForKeyboard
      header={
        <div className="px-4 pb-3 pt-1 md:p-5 md:pb-4">
          <div className="flex items-start justify-between gap-3">
            <h2 className="font-sign text-2xl font-bold leading-none text-white max-md:mr-auto">
              Plan a trip
            </h2>
            {/* Takes the footer's place on phones, where the footer would crowd out the first leg. */}
            {trip && (
              <button
                type="button"
                onClick={onClear}
                className="relative -my-2 h-10 rounded-lg px-2 text-sm font-semibold text-zinc-300 active:bg-white/10 md:hidden"
              >
                Clear Route
              </button>
            )}
            <PanelCloseButton label="Close trip planner" onClose={onClose} />
          </div>

          <div className="mt-2.5 flex items-center gap-2 md:mt-4">
            <div className="min-w-0 flex-1 divide-y divide-white/10 rounded-xl bg-white/5">
              <StationField label="From" stationId={fromId} onPick={handlePickFrom} />
              <StationField label="To" stationId={toId} onPick={onChangeTo} inputRef={toInputRef} />
            </div>
            <button
              type="button"
              aria-label="Swap origin and destination"
              disabled={!fromId && !toId}
              onClick={swap}
              className="grid size-10 shrink-0 place-items-center rounded-xl bg-white/10 text-zinc-200 transition-colors enabled:hover:bg-white/15 disabled:text-zinc-600"
            >
              <ArrowUpDown className="size-4" aria-hidden />
            </button>
          </div>
        </div>
      }
      footer={
        trip && (
          <div className="hidden border-t border-white/10 p-3 md:block">
            <button
              type="button"
              onClick={onClear}
              className="h-10 w-full rounded-xl bg-white/10 text-sm font-semibold text-zinc-100 transition-colors hover:bg-white/15"
            >
              Clear Route
            </button>
          </div>
        )
      }
    >
      {trip ? (
        <div className="border-t border-white/10 px-4 pb-4 pt-2.5 md:px-5 md:py-4">
          <TripSummary trip={trip} nextTrainSeconds={nextTrainSeconds} />

          {/* Clean unified step-by-step timeline with no duplicate transfer station rows */}
          <ol className="mt-3 md:mt-5">
            {trip.legs.map((leg, index) => (
              <LegStep
                key={`${leg.line}-${leg.fromStationId}`}
                leg={leg}
                isFirst={index === 0}
                isLast={index === trip.legs.length - 1}
                nextLeg={trip.legs[index + 1]}
                nextTrainSeconds={index === 0 ? nextTrainSeconds : null}
              />
            ))}
          </ol>

          {destinationStation && connectingBuses.length > 0 && (
            <div className="mt-5 border-t border-white/10 pt-4">
              <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-cyan-300">
                <BusFront className="size-3.5" aria-hidden />
                Next buses near {destinationStation.name}
              </p>
              <ul className="mt-2 space-y-1.5">
                {connectingBuses.map((item) => (
                  <li key={item.bus.id}>
                    <button
                      type="button"
                      onClick={() => onSelectBus?.(item.bus.id)}
                      className="flex w-full items-center justify-between gap-2 rounded-xl bg-white/5 px-3 py-2 text-left transition-colors hover:bg-white/10"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="shrink-0 rounded-md bg-cyan-500/20 px-1.5 py-0.5 font-sign text-xs font-bold text-cyan-200">
                          {item.bus.routeId ? `Rt ${item.bus.routeId}` : 'Bus'}
                        </span>
                        <span className="truncate text-xs text-zinc-300">{item.stopLabel}</span>
                      </div>
                      <span className="shrink-0 font-sign text-xs font-bold tabular-nums text-emerald-300">
                        {item.etaText}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : (
        <p className="px-4 pb-4 text-sm text-zinc-400 md:px-5 md:pb-5">{hint}</p>
      )}
    </MobileSheet>
  );
}

interface StationFieldProps {
  label: string;
  stationId: string | null;
  onPick: (stationId: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
}

function StationField({ label, stationId, onPick, inputRef }: StationFieldProps) {
  return (
    <div className="flex items-center gap-2 pl-3 pr-2">
      <span aria-hidden className="w-9 shrink-0 text-xs font-medium text-zinc-400">
        {label}
      </span>
      <StationCombobox
        label={`${label} station`}
        placeholder="Choose a station"
        selectedName={stationId ? stationName(stationId) : ''}
        onPick={onPick}
        inputRef={inputRef}
        opensUpOnPhones
        className="min-w-0 flex-1"
      />
    </div>
  );
}

function TripSummary({
  trip,
  nextTrainSeconds,
}: {
  trip: PlannedTrip;
  nextTrainSeconds: number | null;
}) {
  return (
    // On phones the total sits beside the line chain; on desktop the two stack.
    <div className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-1 md:flex md:flex-col md:items-stretch md:gap-3">
      {/* 1-second glanceable line chain */}
      <div className="col-start-2 row-start-1 flex flex-wrap items-center gap-1.5">
        {trip.legs.map((leg, i) => (
          <span key={`${leg.line}-${i}`} className="inline-flex items-center gap-1.5">
            {i > 0 && <ArrowRight className="size-3.5 text-zinc-500" aria-hidden />}
            <LineBadge line={leg.line} />
          </span>
        ))}
        <span className="ml-auto text-xs font-medium text-zinc-400">
          {trip.transfers === 0 ? 'Direct ride' : plural(trip.transfers, 'transfer')}
        </span>
      </div>

      <div className="contents md:flex md:items-end md:justify-between md:gap-4">
        <p className="col-start-1 row-span-2 row-start-1 font-sign text-4xl font-bold leading-none tabular-nums text-white md:text-5xl">
          {Math.round(trip.totalMinutes)}{' '}
          <span className="text-xl font-semibold text-zinc-400">min</span>
        </p>
        <div className="col-start-2 row-start-2 text-sm tabular-nums leading-snug text-zinc-300 max-md:flex max-md:items-baseline max-md:justify-between md:text-right">
          <p>{plural(trip.totalStops, 'stop')}</p>
          {nextTrainSeconds !== null && (
            <p className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-400 md:mt-0.5">
              <Clock className="size-3" aria-hidden />
              {formatNextTrain(nextTrainSeconds)}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

interface LegStepProps {
  leg: TripLeg;
  isFirst: boolean;
  isLast: boolean;
  nextLeg: TripLeg | undefined;
  nextTrainSeconds: number | null;
}

function LegStep({ leg, isFirst, isLast, nextLeg, nextTrainSeconds }: LegStepProps) {
  const intermediateIds = leg.stationIds.slice(1, -1);
  const color = LINES[leg.line].color;

  return (
    <li>
      {/* Origin stop header (only shown on first leg; subsequent legs start from the transfer node) */}
      {isFirst && (
        <div className="relative pl-7 pb-1">
          <span
            aria-hidden
            className="absolute bottom-0 left-1 top-3 w-2 rounded-t-full"
            style={{ backgroundColor: color, boxShadow: `0 0 12px -2px ${color}` }}
          />
          <span
            aria-hidden
            className="absolute left-0 top-0.5 size-4 rounded-full border-[3px] border-zinc-950 bg-white"
          />
          <div className="flex items-center justify-between gap-2">
            <p className="text-[15px] font-semibold leading-5 text-white">
              {stationName(leg.fromStationId)}
            </p>
            <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-300">
              Start
            </span>
          </div>
          {nextTrainSeconds !== null && (
            <p className="mt-1 text-xs font-medium text-emerald-400 tabular-nums">
              Next {LINES[leg.line].shortName} train {formatNextTrain(nextTrainSeconds).toLowerCase()}
            </p>
          )}
        </div>
      )}

      {/* Riding segment */}
      <div className="relative pl-7 py-2.5">
        <span
          aria-hidden
          className="absolute inset-y-0 left-1 w-2"
          style={{ backgroundColor: color, boxShadow: `0 0 14px -2px ${color}` }}
        />
        <p className="flex items-center gap-2 text-sm text-zinc-100">
          <LineBadge line={leg.line} />
          <span className="min-w-0 truncate">toward {leg.headsign}</span>
        </p>
        {intermediateIds.length > 0 ? (
          <details className="group mt-1.5 text-[13px] text-zinc-400">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded tabular-nums hover:text-zinc-200 [&::-webkit-details-marker]:hidden">
              {plural(leg.stopsCount, 'stop')} · {Math.round(leg.estimatedMinutes)} min
              <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" aria-hidden />
            </summary>
            <ul className="mt-1.5 space-y-1 border-l border-white/10 pl-2.5">
              {intermediateIds.map((id) => (
                <li key={id}>{stationName(id)}</li>
              ))}
            </ul>
          </details>
        ) : (
          <p className="mt-1.5 text-[13px] tabular-nums text-zinc-400">
            {plural(leg.stopsCount, 'stop')} · {Math.round(leg.estimatedMinutes)} min
          </p>
        )}
      </div>

      {/* Transfer node (single clean row — no duplicate station name) */}
      {nextLeg && (
        <div className="relative pl-7 py-2">
          <span
            aria-hidden
            className="absolute left-0 top-3 size-4 rounded-full border-[3px] border-zinc-950 bg-amber-300"
          />
          <div className="rounded-lg border border-amber-400/20 bg-amber-400/10 px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 text-sm font-semibold text-white">
                <Shuffle className="size-3.5 text-amber-300" aria-hidden />
                Transfer at {stationName(leg.toStationId)}
              </p>
              <span className="text-xs font-medium tabular-nums text-amber-200">~5 min</span>
            </div>
            <p className="mt-0.5 text-xs text-zinc-300">
              Switch to {LINES[nextLeg.line].name} toward {nextLeg.headsign}
            </p>
          </div>
        </div>
      )}

      {/* Final destination stop */}
      {isLast && (
        <div className="relative pl-7 pt-1">
          <span
            aria-hidden
            className="absolute left-1 top-0 h-3 w-2 rounded-b-full"
            style={{ backgroundColor: color, boxShadow: `0 0 12px -2px ${color}` }}
          />
          <span
            aria-hidden
            className="absolute left-0 top-1.5 size-4 rounded-full border-[3px] border-zinc-950 bg-amber-300"
          />
          <div className="flex items-center justify-between gap-2">
            <p className="text-[15px] font-semibold leading-5 text-white">
              {stationName(leg.toStationId)}
            </p>
            <span className="rounded bg-amber-400/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
              Arrive
            </span>
          </div>
        </div>
      )}
    </li>
  );
}

function formatNextTrain(seconds: number): string {
  if (seconds <= 30) return 'Boarding now';
  if (seconds < 60) return `in ${seconds}s`;
  return `in ${Math.round(seconds / 60)} min`;
}

function stationName(stationId: string): string {
  return STATIONS_BY_ID[stationId]?.name ?? stationId;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

interface ConnectingBus {
  bus: BusVehicle;
  stopLabel: string;
  etaSeconds: number;
  etaText: string;
}

function approxMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = (lat2 - lat1) * 111_320;
  const dLng = (lng2 - lng1) * 111_320 * Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot(dLat, dLng);
}

/** Finds live MARTA buses currently approaching or right next to a station. */
function findConnectingBuses(
  station: StationInfo,
  buses: readonly BusVehicle[],
  nowMs: number,
): ConnectingBus[] {
  const nameNeedle = station.name.toLowerCase().split('/')[0].trim();
  const matches: ConnectingBus[] = [];

  for (const bus of buses) {
    const next = bus.nextStop;
    if (next) {
      const stopDist = approxMeters(station.lat, station.lng, next.lat, next.lng);
      const nameHit = nameNeedle.length >= 4 && next.name.toLowerCase().includes(nameNeedle);
      if (stopDist <= 550 || nameHit) {
        const rawEta = next.arrivalTime
          ? Math.max(0, Math.round((Date.parse(next.arrivalTime) - nowMs) / 1000))
          : (next.etaSeconds ?? 60);
        const etaText =
          rawEta <= 45 ? 'Arriving' : rawEta < 90 ? '1 min' : `${Math.round(rawEta / 60)} min`;
        matches.push({ bus, stopLabel: next.name, etaSeconds: rawEta, etaText });
        continue;
      }
    }
    const busDist = approxMeters(station.lat, station.lng, bus.lat, bus.lng);
    if (busDist <= 420) {
      const speed = Math.max(bus.speedMps, 4);
      const etaSeconds = Math.round(busDist / speed);
      const etaText = etaSeconds <= 45 ? 'Nearby' : `${Math.max(1, Math.round(etaSeconds / 60))} min`;
      matches.push({
        bus,
        stopLabel: `Bus #${bus.label} · ${Math.round(busDist)}m away`,
        etaSeconds,
        etaText,
      });
    }
  }

  return matches.sort((a, b) => a.etaSeconds - b.etaSeconds).slice(0, 4);
}

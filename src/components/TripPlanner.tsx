import { ArrowRight, ArrowUpDown, BusFront, ChevronDown, Clock, Shuffle } from 'lucide-react';
import { useRef, type RefObject } from 'react';
import { formatClockTime, LINES, STATIONS_BY_ID, type BoardingTrainMatch } from '../data';
import { secondsRemaining, useNow } from '../hooks/useTransitFeed';
import { busEtaSeconds, formatBusEta } from '../shared/busEta';
import type { BusVehicle, PlannedTrip, StationInfo, TripLeg } from '../shared/types';
import { LineBadge } from './LineFilterBar';
import { MobileSheet } from './MobileSheet';
import { ShareButton } from './ShareButton';
import { StationCombobox } from './TopBar';
import { PanelCloseButton } from './TrainInspector';

interface TripPlannerProps {
  fromId: string | null;
  toId: string | null;
  trip: PlannedTrip | null;
  boardingTrain?: BoardingTrainMatch | null;
  buses?: BusVehicle[];
  /** Meters from where the map draws a bus to its next stop. */
  metersToNextStop: (bus: BusVehicle) => number;
  lastUpdated?: number | null;
  onChangeFrom: (stationId: string | null) => void;
  onChangeTo: (stationId: string | null) => void;
  onSelectTrain?: (trainId: string) => void;
  onSelectBus?: (busId: string) => void;
  onClear: () => void;
  onClose: () => void;
}

export function TripPlanner({
  fromId,
  toId,
  trip,
  boardingTrain = null,
  buses = [],
  metersToNextStop,
  lastUpdated = null,
  onChangeFrom,
  onChangeTo,
  onSelectTrain,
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

  // Live countdown & clock arrival times for Leg 1 and the destination
  const nextTrainSeconds = boardingTrain
    ? secondsRemaining(boardingTrain.waitingSeconds, lastUpdated, now)
    : null;
  const boardAtMs = nextTrainSeconds !== null ? now + nextTrainSeconds * 1000 : null;
  const arriveAtMs = trip
    ? (boardAtMs ?? now) + Math.round(trip.totalMinutes) * 60_000
    : null;
  const boardTimeText = boardAtMs !== null ? formatClockTime(boardAtMs) : null;
  const arriveTimeText = arriveAtMs !== null ? formatClockTime(arriveAtMs) : null;

  const destinationStation = trip ? STATIONS_BY_ID[trip.toStationId] : undefined;
  const connectingBuses =
    destinationStation && buses.length > 0
      ? findConnectingBuses(destinationStation, buses, now, metersToNextStop)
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
              <div className="-my-2 flex md:hidden">
                <ShareButton
                  target={{ kind: 'trip', fromId: trip.fromStationId, toId: trip.toStationId }}
                  title={`${stationName(trip.fromStationId)} to ${stationName(trip.toStationId)} on MARTA`}
                  label="Share"
                  description="Share this route"
                  className="relative flex h-10 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-sm font-semibold text-zinc-300 active:bg-white/10"
                />
                <button
                  type="button"
                  onClick={onClear}
                  className="relative h-10 rounded-lg px-2 text-sm font-semibold text-zinc-300 active:bg-white/10"
                >
                  Clear
                </button>
              </div>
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
              className="grid size-10 shrink-0 place-items-center rounded-xl bg-white/10 text-zinc-200 transition-colors enabled:hover:bg-white/15 enabled:active:bg-white/20 disabled:text-zinc-600"
            >
              <ArrowUpDown className="size-4" aria-hidden />
            </button>
          </div>
        </div>
      }
      footer={
        trip && (
          <div className="hidden gap-2 border-t border-white/10 p-3 md:flex">
            <ShareButton
              target={{ kind: 'trip', fromId: trip.fromStationId, toId: trip.toStationId }}
              title={`${stationName(trip.fromStationId)} to ${stationName(trip.toStationId)} on MARTA`}
              label="Share Route"
              description="Share this route"
              className="flex h-10 flex-1 items-center justify-center gap-2 rounded-xl bg-white/10 text-sm font-semibold text-zinc-100 transition-colors hover:bg-white/15"
            />
            <button
              type="button"
              onClick={onClear}
              className="h-10 flex-1 rounded-xl bg-white/10 text-sm font-semibold text-zinc-100 transition-colors hover:bg-white/15"
            >
              Clear Route
            </button>
          </div>
        )
      }
    >
      {trip ? (
        <div className="border-t border-white/10 px-4 pb-4 pt-2.5 md:px-5 md:py-4">
          <TripSummary
            trip={trip}
            nextTrainSeconds={nextTrainSeconds}
            arriveTimeText={arriveTimeText}
          />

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
                boardTimeText={index === 0 ? boardTimeText : null}
                arriveTimeText={index === trip.legs.length - 1 ? arriveTimeText : null}
                boardingTrainId={index === 0 && boardingTrain?.isTracked ? boardingTrain.trainId : null}
                onSelectTrain={onSelectTrain}
              />
            ))}
          </ol>

          {destinationStation && connectingBuses.length > 0 && (
            <div className="mt-5 border-t border-white/10 pt-4">
              <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-cyan-300">
                <BusFront className="size-3.5" aria-hidden />
                Next buses near {destinationStation.name}
              </p>
              <ul className="mt-2 space-y-1.5">
                {connectingBuses.map((item) => (
                  <li key={item.bus.id}>
                    <button
                      type="button"
                      onClick={() => onSelectBus?.(item.bus.id)}
                      className="flex w-full items-center justify-between gap-2 rounded-xl bg-white/5 px-3 py-2 text-left transition-colors hover:bg-white/10 active:bg-white/15"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="shrink-0 rounded-md bg-cyan-500/20 px-1.5 py-0.5 font-sign text-xs font-bold text-cyan-200">
                          {item.bus.routeId ? `Rt ${item.bus.routeId}` : 'Bus'}
                        </span>
                        <span className="truncate text-sm text-zinc-200">{item.stopLabel}</span>
                      </div>
                      <span className="shrink-0 font-sign text-sm font-bold tabular-nums text-emerald-300">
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
        <p className="px-4 pb-4 text-[15px] text-zinc-300 md:px-5 md:pb-5">{hint}</p>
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
      <span aria-hidden className="w-10 shrink-0 text-sm font-medium text-zinc-400">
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
  arriveTimeText,
}: {
  trip: PlannedTrip;
  nextTrainSeconds: number | null;
  arriveTimeText: string | null;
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
        <span className="ml-auto text-sm font-medium text-zinc-300">
          {trip.transfers === 0 ? 'Direct ride' : plural(trip.transfers, 'transfer')}
        </span>
      </div>

      <div className="contents md:flex md:items-end md:justify-between md:gap-4">
        <p className="col-start-1 row-span-2 row-start-1 font-sign text-4xl font-bold leading-none tabular-nums text-white md:text-5xl">
          {Math.round(trip.totalMinutes)}{' '}
          <span className="text-xl font-semibold text-zinc-400">min</span>
        </p>
        <div className="col-start-2 row-start-2 text-sm tabular-nums leading-snug text-zinc-200 max-md:flex max-md:flex-wrap max-md:items-baseline max-md:justify-between max-md:gap-x-3 md:text-right">
          {arriveTimeText && (
            <p className="text-[15px] font-semibold text-white">Arrive {arriveTimeText}</p>
          )}
          <p className="text-sm text-zinc-300">
            {plural(trip.totalStops, 'stop')}
            {nextTrainSeconds !== null && (
              <span className="ml-2 inline-flex items-center gap-1 font-semibold text-emerald-400">
                <Clock className="size-3.5" aria-hidden />
                {formatNextTrain(nextTrainSeconds)}
              </span>
            )}
          </p>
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
  boardTimeText: string | null;
  arriveTimeText: string | null;
  boardingTrainId: string | null;
  onSelectTrain?: (trainId: string) => void;
}

function LegStep({
  leg,
  isFirst,
  isLast,
  nextLeg,
  nextTrainSeconds,
  boardTimeText,
  arriveTimeText,
  boardingTrainId,
  onSelectTrain,
}: LegStepProps) {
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
            <p className="text-base font-semibold leading-5 text-white">
              {stationName(leg.fromStationId)}
            </p>
            <span className="rounded bg-white/10 px-2 py-0.5 text-xs font-semibold uppercase tracking-wider text-zinc-200">
              Start
            </span>
          </div>
          {nextTrainSeconds !== null &&
            (boardingTrainId && onSelectTrain ? (
              <button
                type="button"
                onClick={() => onSelectTrain(boardingTrainId)}
                className="mt-1 inline-flex items-center gap-1.5 rounded-md text-left text-sm font-medium text-emerald-400 tabular-nums transition-colors hover:text-emerald-300"
              >
                Next {LINES[leg.line].shortName} train {formatNextTrain(nextTrainSeconds).toLowerCase()}
                {boardTimeText && nextTrainSeconds > 30 && (
                  <span className="text-zinc-400">· {boardTimeText}</span>
                )}
              </button>
            ) : (
              <p className="mt-1 text-sm font-medium text-emerald-400 tabular-nums">
                Next {LINES[leg.line].shortName} train {formatNextTrain(nextTrainSeconds).toLowerCase()}
                {boardTimeText && nextTrainSeconds > 30 && (
                  <span className="ml-1.5 text-zinc-400">· {boardTimeText}</span>
                )}
              </p>
            ))}
        </div>
      )}

      {/* Riding segment */}
      <div className="relative pl-7 py-2.5">
        <span
          aria-hidden
          className="absolute inset-y-0 left-1 w-2"
          style={{ backgroundColor: color, boxShadow: `0 0 14px -2px ${color}` }}
        />
        <p className="flex items-center gap-2 text-[15px] text-zinc-100">
          <LineBadge line={leg.line} />
          <span className="min-w-0 truncate">toward {leg.headsign}</span>
        </p>
        {intermediateIds.length > 0 ? (
          <details className="group mt-1.5 text-sm text-zinc-300">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded tabular-nums hover:text-white [&::-webkit-details-marker]:hidden">
              {plural(leg.stopsCount, 'stop')} · {Math.round(leg.estimatedMinutes)} min
              <ChevronDown className="size-4 transition-transform group-open:rotate-180" aria-hidden />
            </summary>
            <ul className="mt-1.5 space-y-1 border-l border-white/10 pl-2.5 text-zinc-300">
              {intermediateIds.map((id) => (
                <li key={id}>{stationName(id)}</li>
              ))}
            </ul>
          </details>
        ) : (
          <p className="mt-1.5 text-sm tabular-nums text-zinc-300">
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
          <div className="rounded-lg border border-amber-400/20 bg-amber-400/10 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 text-[15px] font-semibold text-white">
                <Shuffle className="size-4 text-amber-300" aria-hidden />
                Transfer at {stationName(leg.toStationId)}
              </p>
              <span className="text-sm font-medium tabular-nums text-amber-200">~5 min</span>
            </div>
            <p className="mt-0.5 text-[13px] text-zinc-200">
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
            className="absolute left-0 top-1.5 size-4 rounded-full border-[3px] border-zinc-950 bg-emerald-400"
          />
          <div className="flex items-center justify-between gap-2">
            <p className="text-base font-semibold leading-5 text-white">
              {stationName(leg.toStationId)}
            </p>
            <span className="rounded bg-emerald-400/15 px-2 py-0.5 text-xs font-semibold tabular-nums text-emerald-300">
              {arriveTimeText ? `Arrive ${arriveTimeText}` : 'Arrive'}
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
  metersToNextStop: (bus: BusVehicle) => number,
): ConnectingBus[] {
  const nameNeedle = station.name.toLowerCase().split('/')[0].trim();
  const matches: ConnectingBus[] = [];

  for (const bus of buses) {
    const next = bus.nextStop;
    if (next) {
      const stopDist = approxMeters(station.lat, station.lng, next.lat, next.lng);
      const nameHit = nameNeedle.length >= 4 && next.name.toLowerCase().includes(nameNeedle);
      if (stopDist <= 550 || nameHit) {
        const rawEta = busEtaSeconds(next, nowMs) ?? 60;
        const etaText = formatBusEta(rawEta, metersToNextStop(bus));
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

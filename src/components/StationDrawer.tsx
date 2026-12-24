import { ArrowDownToLine, ArrowUpFromLine, CircleParking, MapPin, Shuffle } from 'lucide-react';
import { useMemo } from 'react';
import { findStationByApiName } from '../data/stations';
import { secondsRemaining, useNow } from '../hooks/useTransitFeed';
import type { StationInfo, TrainArrivalPrediction, TrainVehicle } from '../shared/types';
import { LineBadge } from './LineFilterBar';
import { MobileSheet } from './MobileSheet';
import { DIRECTION_LABELS, PanelCloseButton } from './TrainInspector';

const ELEVATION_LABELS: Record<StationInfo['elevation'], string> = {
  underground: 'Underground',
  'at-grade': 'At grade',
  elevated: 'Elevated',
};

const MAX_DEPARTING = 8;
const MAX_ENDING = 3;

interface StationDrawerProps {
  station: StationInfo;
  arrivals: TrainArrivalPrediction[];
  trains: TrainVehicle[];
  lastUpdated: number | null;
  isLoading: boolean;
  /** True while the feed is failing, so an empty or aging board is not read as "no trains". */
  isOffline: boolean;
  onSelectTrain: (trainId: string) => void;
  onPlanFrom: (stationId: string) => void;
  onPlanTo: (stationId: string) => void;
  onClose: () => void;
}

export function StationDrawer({
  station,
  arrivals,
  trains,
  lastUpdated,
  isLoading,
  isOffline,
  onSelectTrain,
  onPlanFrom,
  onPlanTo,
  onClose,
}: StationDrawerProps) {
  return (
    <MobileSheet label={`${station.name} station`} onClose={onClose}>
      <div className="px-4 pb-3 pt-1 md:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {station.lines.map((line) => (
              <LineBadge key={line} line={line} />
            ))}
            <span className="rounded-md bg-white/10 px-2 py-1 font-sign text-xs font-bold leading-none tracking-wide text-zinc-200">
              {station.code}
            </span>
          </div>
          <PanelCloseButton label="Close station details" onClose={onClose} />
        </div>

        <h2 className="mt-2 text-balance font-sign text-2xl font-bold leading-none text-white md:mt-3 md:text-3xl">
          {station.name}
        </h2>
        {/* One line on phones, so arrivals start higher. */}
        <div className="mt-1 flex flex-wrap items-baseline gap-x-3 md:mt-1.5 md:block">
          <p className="text-sm text-zinc-300 md:text-[15px]">{station.neighborhood}</p>
          <ul className="flex flex-wrap gap-x-3 gap-y-1.5 text-sm text-zinc-200 md:mt-3 md:gap-x-4">
            {station.isTransferHub && (
              <li className="flex items-center gap-1.5 font-semibold text-amber-300">
                <Shuffle className="size-4" aria-hidden />
                Transfer hub
              </li>
            )}
            <li className="max-md:hidden">{ELEVATION_LABELS[station.elevation]}</li>
            <li className="flex items-center gap-1.5">
              <CircleParking className="size-4 text-zinc-400" aria-hidden />
              {station.parkingSpaces ? (
                <span className="tabular-nums">{station.parkingSpaces.toLocaleString('en-US')} spaces</span>
              ) : (
                'No parking'
              )}
            </li>
          </ul>
        </div>

        {station.landmarks && station.landmarks.length > 0 && (
          <p className="mt-3 hidden gap-1.5 text-sm leading-relaxed text-zinc-300 md:flex">
            <MapPin className="mt-[3px] size-4 shrink-0 text-zinc-400" aria-hidden />
            <span>
              <span className="sr-only">Landmarks: </span>
              {station.landmarks.join(', ')}
            </span>
          </p>
        )}

        {/* One joined control on phones, two buttons on the desktop card. */}
        <div
          role="group"
          aria-label="Plan a trip"
          className="mt-2.5 flex max-md:btn-group md:mt-4 md:gap-2"
        >
          <PlanButton label="From here" ariaLabel="Plan Trip From Here" onClick={() => onPlanFrom(station.id)}>
            <ArrowUpFromLine className="size-4 shrink-0" aria-hidden />
          </PlanButton>
          <PlanButton label="To here" ariaLabel="Plan Trip To Here" onClick={() => onPlanTo(station.id)}>
            <ArrowDownToLine className="size-4 shrink-0" aria-hidden />
          </PlanButton>
        </div>

        <ArrivalsBoard
          stationId={station.id}
          arrivals={arrivals}
          trains={trains}
          lastUpdated={lastUpdated}
          isLoading={isLoading}
          isOffline={isOffline}
          onSelectTrain={onSelectTrain}
        />
      </div>
    </MobileSheet>
  );
}

interface PlanButtonProps {
  label: string;
  ariaLabel: string;
  onClick: () => void;
  children: React.ReactNode;
}

function PlanButton({ label, ariaLabel, onClick, children }: PlanButtonProps) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={onClick}
      className="flex h-10 min-w-0 flex-1 items-center justify-center gap-2 whitespace-nowrap bg-white/10 px-2 text-sm font-semibold text-zinc-100 transition-colors hover:bg-white/15 active:bg-white/20 pointer-coarse:h-11 md:rounded-xl"
    >
      {children}
      {label}
    </button>
  );
}

interface Board {
  /** Trains a rider can board here, soonest first. */
  departing: TrainArrivalPrediction[];
  /** Trains whose run ends at this station. */
  ending: TrainArrivalPrediction[];
}

function arrivalKey(arrival: TrainArrivalPrediction): string {
  return `${arrival.trainId}-${arrival.line}-${arrival.direction}`;
}

/** One list in time order, like a station's own board, with the trains that end here set apart. */
function buildBoard(arrivals: TrainArrivalPrediction[], stationId: string): Board {
  const board: Board = { departing: [], ending: [] };
  const seen = new Set<string>();
  const soonestFirst = [...arrivals].sort(
    (x, y) => x.waitingSeconds - y.waitingSeconds || x.trainId.localeCompare(y.trainId),
  );
  for (const arrival of soonestFirst) {
    const key = arrivalKey(arrival);
    if (seen.has(key)) continue;
    seen.add(key);
    // Also true of a short-turn, e.g. a late Red train that only runs to Lindbergh.
    const endsHere = findStationByApiName(arrival.destination)?.id === stationId;
    if (endsHere) {
      if (board.ending.length < MAX_ENDING) board.ending.push(arrival);
    } else if (board.departing.length < MAX_DEPARTING) {
      board.departing.push(arrival);
    }
  }
  return board;
}

interface ArrivalsBoardProps {
  stationId: string;
  arrivals: TrainArrivalPrediction[];
  trains: TrainVehicle[];
  lastUpdated: number | null;
  isLoading: boolean;
  isOffline: boolean;
  onSelectTrain: (trainId: string) => void;
}

function ArrivalsBoard({
  stationId,
  arrivals,
  trains,
  lastUpdated,
  isLoading,
  isOffline,
  onSelectTrain,
}: ArrivalsBoardProps) {
  const now = useNow();
  const board = useMemo(() => buildBoard(arrivals, stationId), [arrivals, stationId]);
  const trackedIds = useMemo(() => new Set(trains.map((train) => train.id)), [trains]);
  const isSimulated = arrivals.length > 0 && arrivals.every((arrival) => !arrival.isRealtime);
  const isEmpty = board.departing.length === 0 && board.ending.length === 0;

  const renderRow = (arrival: TrainArrivalPrediction, endsHere: boolean) => (
    <li key={arrivalKey(arrival)}>
      <button
        type="button"
        // MARTA can predict a train before it has a position to focus on.
        disabled={!trackedIds.has(arrival.trainId)}
        onClick={() => onSelectTrain(arrival.trainId)}
        className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg px-2 py-1.5 text-left transition-colors enabled:hover:bg-white/10 enabled:active:bg-white/15 md:py-2"
      >
        <span className="w-[4.25rem] shrink-0">
          <LineBadge line={arrival.line} />
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={`block truncate text-base font-semibold ${endsHere ? 'text-zinc-300' : 'text-zinc-100'}`}
          >
            {endsHere ? DIRECTION_LABELS[arrival.direction] : arrival.destination}
          </span>
          <span className="block truncate text-[13px] tabular-nums text-zinc-400">
            {endsHere ? '' : `${DIRECTION_LABELS[arrival.direction]} · `}Train {arrival.trainId}
          </span>
        </span>
        <Countdown arrival={arrival} lastUpdated={lastUpdated} now={now} />
      </button>
    </li>
  );

  return (
    <section className="mt-3 md:mt-6" aria-label="Arrivals">
      <div className="flex items-baseline justify-between">
        <h3 className="text-lg font-bold text-white">{isSimulated ? 'Arrivals' : 'Live arrivals'}</h3>
        {isOffline && !isEmpty ? (
          <span className="text-[13px] font-semibold text-rose-300">Offline · times may be stale</span>
        ) : (
          isSimulated && <span className="text-[13px] text-amber-300">Simulated</span>
        )}
      </div>

      {isEmpty && (
        <p role="status" className={`mt-2 text-[15px] ${isOffline ? 'text-rose-300' : 'text-zinc-300'}`}>
          {isOffline
            ? 'Can’t reach the live feed. Retrying…'
            : isLoading
              ? 'Loading arrivals…'
              : 'No trains are predicted at this station right now.'}
        </p>
      )}

      {board.departing.length > 0 && (
        <ul className="mt-1 divide-y divide-white/5 md:mt-2">
          {board.departing.map((arrival) => renderRow(arrival, false))}
        </ul>
      )}

      {board.ending.length > 0 && (
        <div className="mt-3 md:mt-5">
          <h4 className="text-sm font-semibold text-zinc-400">Ends here</h4>
          <ul className="mt-0.5 divide-y divide-white/5 md:mt-1.5">
            {board.ending.map((arrival) => renderRow(arrival, true))}
          </ul>
        </div>
      )}
    </section>
  );
}

interface CountdownProps {
  arrival: TrainArrivalPrediction;
  lastUpdated: number | null;
  now: number;
}

function Countdown({ arrival, lastUpdated, now }: CountdownProps) {
  const badge = 'rounded-md px-2 py-1.5 font-sign text-lg font-bold leading-none';

  if (/^(brd|board)/i.test(arrival.waitingTimeText)) {
    return <span className={`${badge} bg-emerald-400 text-emerald-950`}>BRD</span>;
  }

  const remaining = secondsRemaining(arrival.waitingSeconds, lastUpdated, now);
  if (/^arr/i.test(arrival.waitingTimeText) || remaining < 30) {
    return <span className={`${badge} bg-amber-300 text-amber-950`}>ARR</span>;
  }

  return (
    <span className="font-sign text-2xl font-bold leading-none tabular-nums text-white">
      {Math.max(1, Math.round(remaining / 60))} <span className="text-sm font-semibold text-zinc-400">min</span>
    </span>
  );
}

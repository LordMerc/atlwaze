import { ArrowDownToLine, ArrowUpFromLine, CircleParking, MapPin, Shuffle } from 'lucide-react';
import { useMemo } from 'react';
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

const ARRIVALS_PER_GROUP = 4;

interface StationDrawerProps {
  station: StationInfo;
  arrivals: TrainArrivalPrediction[];
  trains: TrainVehicle[];
  lastUpdated: number | null;
  isLoading: boolean;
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
            <span className="rounded-md bg-white/10 px-1.5 py-1 font-sign text-[11px] font-bold leading-none tracking-wide text-zinc-200">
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
          <p className="text-[13px] text-zinc-400 md:text-sm">{station.neighborhood}</p>
          <ul className="flex flex-wrap gap-x-3 gap-y-1.5 text-[13px] text-zinc-300 md:mt-3 md:gap-x-4">
            {station.isTransferHub && (
              <li className="flex items-center gap-1.5 font-semibold text-amber-300">
                <Shuffle className="size-3.5" aria-hidden />
                Transfer hub
              </li>
            )}
            <li className="max-md:hidden">{ELEVATION_LABELS[station.elevation]}</li>
            <li className="flex items-center gap-1.5">
              <CircleParking className="size-3.5 text-zinc-400" aria-hidden />
              {station.parkingSpaces ? (
                <span className="tabular-nums">{station.parkingSpaces.toLocaleString('en-US')} spaces</span>
              ) : (
                'No parking'
              )}
            </li>
          </ul>
        </div>

        {station.landmarks && station.landmarks.length > 0 && (
          <p className="mt-3 hidden gap-1.5 text-[13px] leading-relaxed text-zinc-300 md:flex">
            <MapPin className="mt-[3px] size-3.5 shrink-0 text-zinc-400" aria-hidden />
            <span>
              <span className="sr-only">Landmarks: </span>
              {station.landmarks.join(', ')}
            </span>
          </p>
        )}

        <div className="mt-2.5 grid grid-cols-2 gap-2 md:mt-4">
          <PlanButton label="From here" ariaLabel="Plan Trip From Here" onClick={() => onPlanFrom(station.id)}>
            <ArrowUpFromLine className="size-4 shrink-0" aria-hidden />
          </PlanButton>
          <PlanButton label="To here" ariaLabel="Plan Trip To Here" onClick={() => onPlanTo(station.id)}>
            <ArrowDownToLine className="size-4 shrink-0" aria-hidden />
          </PlanButton>
        </div>

        <ArrivalsBoard
          arrivals={arrivals}
          trains={trains}
          lastUpdated={lastUpdated}
          isLoading={isLoading}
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
      className="flex h-10 items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-white/10 px-2 text-[13px] font-semibold text-zinc-100 transition-colors hover:bg-white/15"
    >
      {children}
      {label}
    </button>
  );
}

interface ArrivalGroup {
  key: string;
  line: TrainArrivalPrediction['line'];
  direction: TrainArrivalPrediction['direction'];
  arrivals: TrainArrivalPrediction[];
}

function groupArrivals(arrivals: TrainArrivalPrediction[]): ArrivalGroup[] {
  const groups = new Map<string, ArrivalGroup>();
  for (const arrival of [...arrivals].sort((a, b) => a.waitingSeconds - b.waitingSeconds)) {
    const key = `${arrival.direction}-${arrival.line}`;
    const group = groups.get(key) ?? { key, line: arrival.line, direction: arrival.direction, arrivals: [] };
    if (group.arrivals.length < ARRIVALS_PER_GROUP) group.arrivals.push(arrival);
    groups.set(key, group);
  }
  // A fixed order, so groups do not trade places as trains come and go.
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
}

interface ArrivalsBoardProps {
  arrivals: TrainArrivalPrediction[];
  trains: TrainVehicle[];
  lastUpdated: number | null;
  isLoading: boolean;
  onSelectTrain: (trainId: string) => void;
}

function ArrivalsBoard({ arrivals, trains, lastUpdated, isLoading, onSelectTrain }: ArrivalsBoardProps) {
  const now = useNow();
  const groups = useMemo(() => groupArrivals(arrivals), [arrivals]);
  const trackedIds = useMemo(() => new Set(trains.map((train) => train.id)), [trains]);
  const isSimulated = arrivals.length > 0 && arrivals.every((arrival) => !arrival.isRealtime);

  return (
    <section className="mt-3 md:mt-6" aria-label="Arrivals">
      <div className="flex items-baseline justify-between">
        <h3 className="text-base font-bold text-white">{isSimulated ? 'Arrivals' : 'Live arrivals'}</h3>
        {isSimulated && <span className="text-xs text-amber-300">Simulated</span>}
      </div>

      {groups.length === 0 && (
        <p className="mt-2 text-sm text-zinc-400">
          {isLoading ? 'Loading arrivals…' : 'No trains are predicted at this station right now.'}
        </p>
      )}

      {groups.map((group) => (
        <div key={group.key} className="mt-2 md:mt-4">
          <h4 className="flex items-center gap-2 text-[13px] font-semibold text-zinc-300">
            <LineBadge line={group.line} />
            {DIRECTION_LABELS[group.direction]}
          </h4>
          <ul className="mt-0.5 divide-y divide-white/5 md:mt-1.5">
            {group.arrivals.map((arrival, index) => (
              <li key={`${arrival.trainId}-${index}`}>
                <button
                  type="button"
                  // MARTA can predict a train before it has a position to focus on.
                  disabled={!trackedIds.has(arrival.trainId)}
                  onClick={() => onSelectTrain(arrival.trainId)}
                  className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg px-2 py-1.5 text-left transition-colors enabled:hover:bg-white/10 md:py-2"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] font-semibold text-zinc-100">
                      {arrival.destination}
                    </span>
                    <span className="block text-xs tabular-nums text-zinc-400">Train {arrival.trainId}</span>
                  </span>
                  <Countdown arrival={arrival} lastUpdated={lastUpdated} now={now} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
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

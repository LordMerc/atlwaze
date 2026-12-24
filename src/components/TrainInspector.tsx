import { ChevronDown, ChevronRight, Video, X } from 'lucide-react';
import { useState } from 'react';
import { LINES } from '../data';
import { secondsRemaining, useNow } from '../hooks/useTransitFeed';
import type { CardinalDirection, TrainVehicle } from '../shared/types';
import { LineBadge } from './LineFilterBar';
import { MobileSheet, useSheetDismiss } from './MobileSheet';

export const DIRECTION_LABELS: Record<CardinalDirection, string> = {
  N: 'Northbound',
  S: 'Southbound',
  E: 'Eastbound',
  W: 'Westbound',
};

const STATUS_LABELS: Record<TrainVehicle['status'], { label: string; className: string }> = {
  IN_TRANSIT: { label: 'IN TRANSIT', className: 'bg-sky-400/15 text-sky-300' },
  ARRIVING: { label: 'ARRIVING', className: 'bg-amber-400/15 text-amber-300' },
  BOARDING: { label: 'BOARDING', className: 'bg-emerald-400/15 text-emerald-300' },
  DELAYED: { label: 'DELAYED', className: 'bg-rose-400/15 text-rose-300' },
};

const MPH_PER_MPS = 2.23694;

/** Closes the sheet it sits in. Shared with the other panels. */
export function PanelCloseButton({ label, onClose }: { label: string; onClose: () => void }) {
  const dismissSheet = useSheetDismiss();
  return (
    <button
      type="button"
      aria-label={label}
      onClick={dismissSheet ?? onClose}
      // On phones the big touch target hangs below its row instead of stretching it.
      className="-mr-1.5 -mt-1.5 grid size-9 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-white/10 hover:text-white pointer-coarse:size-11 max-md:relative max-md:-mb-5"
    >
      <X className="size-4" aria-hidden />
    </button>
  );
}

interface TrainInspectorProps {
  trainId: string;
  /** Null when the selected train has dropped out of the feed. */
  train: TrainVehicle | null;
  lastUpdated: number | null;
  isFollowing: boolean;
  onToggleFollow: () => void;
  onSelectStation: (stationId: string) => void;
  onClose: () => void;
}

export function TrainInspector({
  trainId,
  train,
  lastUpdated,
  isFollowing,
  onToggleFollow,
  onSelectStation,
  onClose,
}: TrainInspectorProps) {
  const [showMore, setShowMore] = useState(false);
  if (!train) {
    return (
      <MobileSheet label={`Train ${trainId}`} onClose={onClose}>
        <div className="px-4 pb-4 pt-1 md:p-5">
          <div className="flex items-start justify-between gap-3">
            <h2 className="font-sign text-2xl font-bold leading-none text-white">Train {trainId}</h2>
            <PanelCloseButton label="Close train details" onClose={onClose} />
          </div>
          <p className="mt-3 text-sm leading-relaxed text-zinc-300">
            This train is not in the feed right now. It will reappear here if MARTA reports it again.
          </p>
        </div>
      </MobileSheet>
    );
  }

  const status = STATUS_LABELS[train.status];

  return (
    <MobileSheet
      label={`Train ${train.id}`}
      onClose={onClose}
      footer={
        <div className="border-t border-white/10 px-4 py-2 md:p-3">
          <button
            type="button"
            aria-pressed={isFollowing}
            onClick={onToggleFollow}
            className={`flex h-11 w-full items-center justify-center gap-2.5 rounded-xl text-[15px] font-bold transition-colors md:h-12 ${
              isFollowing
                ? 'bg-emerald-400/15 text-emerald-200 ring-1 ring-inset ring-emerald-400/40 hover:bg-emerald-400/25'
                : 'bg-white text-zinc-950 hover:bg-zinc-200'
            }`}
          >
            {isFollowing ? (
              <>
                <PulseDot />
                Following — Exit Chase Cam
              </>
            ) : (
              <>
                <Video className="size-4.5" aria-hidden />
                Follow Train (3D Chase Cam)
              </>
            )}
          </button>
        </div>
      }
    >
      <div className="px-4 pb-3 pt-1 md:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <LineBadge line={train.line} size="lg" />
            <span
              className={`rounded-md px-2 py-1.5 font-sign text-[13px] font-bold leading-none tracking-wide ${status.className}`}
            >
              {status.label}
            </span>
          </div>
          <PanelCloseButton label="Close train details" onClose={onClose} />
        </div>

        <h2 className="mt-2.5 text-balance font-sign text-2xl font-bold leading-none text-white md:mt-4 md:text-3xl">
          {train.destination}
        </h2>
        <p className="mt-1 text-sm text-zinc-300 md:mt-1.5 md:text-[15px]">
          Train <span className="tabular-nums text-zinc-100">{train.id}</span>, {DIRECTION_LABELS[train.direction]}
          {!train.isRealtime && <span className="text-amber-300 md:hidden"> · Simulated</span>}
        </p>

        <NextStop train={train} lastUpdated={lastUpdated} onSelectStation={onSelectStation} />

        <button
          type="button"
          aria-expanded={showMore}
          onClick={() => setShowMore((open) => !open)}
          className="mt-2 flex w-full items-center justify-center gap-1 rounded-lg py-1.5 text-xs font-semibold text-zinc-400 transition-colors hover:text-zinc-200 md:hidden"
        >
          {showMore ? 'Less info' : 'More info'}
          <ChevronDown
            className={`size-3.5 transition-transform ${showMore ? 'rotate-180' : ''}`}
            aria-hidden
          />
        </button>

        <dl className={`mt-2 grid-cols-2 gap-4 md:mt-4 md:grid ${showMore ? 'grid' : 'hidden'}`}>
          <div>
            <dt className="text-[13px] text-zinc-300">Estimated speed</dt>
            <dd className="mt-1 font-sign text-2xl font-bold leading-none tabular-nums text-white">
              {Math.round(train.speedMps * MPH_PER_MPS)}{' '}
              <span className="text-sm font-semibold text-zinc-400">mph</span>
            </dd>
          </div>
          <div>
            <dt className="text-[13px] text-zinc-300">{train.carCount}-car consist</dt>
            <dd className="mt-2 flex gap-0.5" aria-hidden>
              {Array.from({ length: train.carCount }, (_, car) => (
                <span
                  key={car}
                  className="h-3.5 w-5 rounded-[3px] first:rounded-l-md last:rounded-r-md"
                  style={{ backgroundColor: LINES[train.line].color }}
                />
              ))}
            </dd>
          </div>
        </dl>

        {!train.isRealtime && (
          <p className="mt-4 hidden text-xs text-zinc-400 md:block">Simulated position, not a real train.</p>
        )}
      </div>
    </MobileSheet>
  );
}

export function PulseDot() {
  return (
    <span aria-hidden className="relative flex size-2.5 shrink-0">
      <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400 opacity-70" />
      <span className="relative size-2.5 rounded-full bg-emerald-400" />
    </span>
  );
}

interface NextStopProps {
  train: TrainVehicle;
  lastUpdated: number | null;
  onSelectStation: (stationId: string) => void;
}

function NextStop({ train, lastUpdated, onSelectStation }: NextStopProps) {
  const now = useNow();
  const remaining = secondsRemaining(train.waitingSeconds, lastUpdated, now);
  const isBoarding = train.status === 'BOARDING';

  let eta = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;
  if (isBoarding) eta = 'BRD';
  else if (remaining === 0) eta = 'ARR';

  return (
    <button
      type="button"
      onClick={() => onSelectStation(train.nextStationId)}
      className="group mt-2.5 flex w-full items-center gap-3 rounded-xl bg-white/5 px-3 py-2 text-left transition-colors hover:bg-white/10 md:mt-5 md:p-3.5"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] text-zinc-300">{isBoarding ? 'Now at' : 'Next station'}</span>
        <span className="mt-0.5 flex items-center gap-1 text-[17px] font-semibold text-white">
          <span className="truncate">{train.nextStationName}</span>
          <ChevronRight
            className="size-4 shrink-0 text-zinc-500 transition-transform group-hover:translate-x-0.5"
            aria-hidden
          />
        </span>
      </span>
      <span className="font-sign text-4xl font-bold leading-none tabular-nums text-white">{eta}</span>
    </button>
  );
}

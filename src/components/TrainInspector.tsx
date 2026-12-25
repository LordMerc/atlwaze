import { ChevronRight, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { LINES } from '../data';
import { describeFeedWait, secondsRemaining, useNow, type FeedReach } from '../hooks/useTransitFeed';
import type { CardinalDirection, TrainVehicle } from '../shared/types';
import { FollowButton } from './FollowButton';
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

/** Shown instead of the status while a train stands at the last stop of its trip. */
const TRIP_ENDED_LABEL = { label: 'LAST STOP', className: 'bg-zinc-400/15 text-zinc-300' };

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
      className="-mr-1.5 -mt-1.5 grid size-9 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-white/10 hover:text-white active:bg-white/15 pointer-coarse:size-11 max-md:relative max-md:-mb-5"
    >
      <X className="size-4" aria-hidden />
    </button>
  );
}

interface TrainInspectorProps {
  trainId: string;
  /** Null when the selected train has dropped out of the feed. */
  train: TrainVehicle | null;
  feedReach: FeedReach;
  lastUpdated: number | null;
  isFollowing: boolean;
  onToggleFollow: () => void;
  onSelectStation: (stationId: string) => void;
  onClose: () => void;
}

export function TrainInspector({
  trainId,
  train,
  feedReach,
  lastUpdated,
  isFollowing,
  onToggleFollow,
  onSelectStation,
  onClose,
}: TrainInspectorProps) {
  const [showMore, setShowMore] = useState(false);
  const moreRef = useRef<HTMLDListElement>(null);
  // The footer button that opens the extra stats sits below them, so bring them into view.
  useEffect(() => {
    if (showMore) moreRef.current?.scrollIntoView({ block: 'nearest' });
  }, [showMore]);

  if (!train) {
    return (
      <MobileSheet label={`Train ${trainId}`} onClose={onClose}>
        <div className="px-4 pb-4 pt-1 md:p-5">
          <div className="flex items-start justify-between gap-3">
            <h2 className="font-sign text-2xl font-bold leading-none text-white">Train {trainId}</h2>
            <PanelCloseButton label="Close train details" onClose={onClose} />
          </div>
          <p className="mt-3 text-sm leading-relaxed text-zinc-300">
            {describeFeedWait(feedReach, 'train') ??
              'This train is not in the feed right now. It will reappear here if MARTA reports it again.'}
          </p>
        </div>
      </MobileSheet>
    );
  }

  const status = train.tripEnded ? TRIP_ENDED_LABEL : STATUS_LABELS[train.status];

  return (
    <MobileSheet
      label={`Train ${train.id}`}
      onClose={onClose}
      footer={
        <FollowButton
          subject="Train"
          isFollowing={isFollowing}
          onToggle={onToggleFollow}
          share={{
            target: { kind: 'train', id: train.id },
            title: `Train ${train.id} · ${LINES[train.line].name} to ${train.destination}`,
          }}
          details={{ isOpen: showMore, onToggle: () => setShowMore((open) => !open) }}
        />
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

        <dl
          ref={moreRef}
          className={`mt-3 grid-cols-2 gap-4 md:mt-4 md:grid ${showMore ? 'grid' : 'hidden'}`}
        >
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
  if (train.tripEnded) eta = 'END';
  else if (isBoarding) eta = 'BRD';
  else if (remaining === 0) eta = 'ARR';

  return (
    <button
      type="button"
      onClick={() => onSelectStation(train.nextStationId)}
      className="group mt-2.5 flex w-full items-center gap-3 rounded-xl bg-white/5 px-3 py-2 text-left transition-colors hover:bg-white/10 active:bg-white/15 md:mt-5 md:p-3.5"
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

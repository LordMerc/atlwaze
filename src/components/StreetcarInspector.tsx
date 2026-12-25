import { MapPin, TramFront } from 'lucide-react';
import { useNow } from '../hooks/useTransitFeed';
import { getStreetcarSnapshotAt } from '../map/StreetcarLayer3D';
import type { StreetcarInfo } from '../shared/types';
import { FollowButton } from './FollowButton';
import { MobileSheet } from './MobileSheet';
import { PanelCloseButton } from './TrainInspector';

const MPH_PER_MPS = 2.23694;

const STATUS_LABELS: Record<StreetcarInfo['status'], { label: string; className: string }> = {
  BOARDING: { label: 'BOARDING', className: 'bg-emerald-400/15 text-emerald-300' },
  IN_TRANSIT: { label: 'IN TRANSIT', className: 'bg-cyan-400/15 text-cyan-300' },
};

function formatEta(etaSeconds: number): string {
  const seconds = Math.max(0, Math.ceil(etaSeconds));
  return seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)} min`;
}

interface StreetcarInspectorProps {
  streetcarId: string;
  isFollowing: boolean;
  onToggleFollow: () => void;
  onClose: () => void;
}

export function StreetcarInspector({ streetcarId, isFollowing, onToggleFollow, onClose }: StreetcarInspectorProps) {
  // The streetcars run to a timetable, so the clock alone gives the car's current state.
  const now = useNow();
  const streetcar = getStreetcarSnapshotAt(streetcarId, now);

  if (!streetcar) {
    return (
      <MobileSheet label="Atlanta Streetcar" onClose={onClose}>
        <div className="px-4 pb-4 pt-1 md:p-5">
          <div className="flex items-start justify-between gap-3">
            <h2 className="font-sign text-2xl font-bold leading-none text-white">Atlanta Streetcar</h2>
            <PanelCloseButton label="Close streetcar details" onClose={onClose} />
          </div>
          <p className="mt-3 text-sm leading-relaxed text-zinc-300">This streetcar is not running right now.</p>
        </div>
      </MobileSheet>
    );
  }

  const status = STATUS_LABELS[streetcar.status];
  const loopPercent = Math.min(100, Math.max(0, Math.round(streetcar.loopProgress * 100)));

  return (
    <MobileSheet
      label={`Atlanta Streetcar ${streetcar.carNumber}`}
      onClose={onClose}
      footer={
        <FollowButton
          subject="Streetcar"
          isFollowing={isFollowing}
          onToggle={onToggleFollow}
          share={{
            target: { kind: 'streetcar', id: streetcarId },
            title: `Atlanta Streetcar · ${streetcar.carNumber}`,
          }}
        />
      }
    >
      <div className="px-4 pb-3 pt-1 md:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-cyan-400 px-2.5 py-1.5 font-sign text-sm font-bold leading-none tracking-wide text-cyan-950">
              <TramFront className="size-3.5" aria-hidden />
              ATLSC
              <span className="font-semibold">Atlanta Streetcar</span>
            </span>
            <span
              className={`whitespace-nowrap rounded-md px-2 py-1.5 font-sign text-xs font-bold leading-none tracking-wide ${status.className}`}
            >
              {status.label}
            </span>
            <span className="hidden whitespace-nowrap rounded-md bg-white/5 px-2 py-1.5 font-sign text-xs font-bold leading-none tracking-wide text-zinc-400 md:inline">
              SIMULATED LOOP
            </span>
          </div>
          <PanelCloseButton label="Close streetcar details" onClose={onClose} />
        </div>

        <h2 className="mt-2.5 font-sign text-2xl font-bold leading-none tabular-nums text-white md:mt-4 md:text-3xl">
          {streetcar.carNumber}
        </h2>
        <p className="mt-1 text-sm text-zinc-300 md:mt-1.5 md:text-[15px]">
          Siemens S70 · 3-section tram
          <span className="md:hidden"> · Simulated loop</span>
        </p>

        <StopCard streetcar={streetcar} />

        <dl className="mt-2.5 grid grid-cols-2 gap-4 md:mt-5">
          <div>
            <dt className="text-[13px] text-zinc-300">Current speed</dt>
            <dd className="mt-1 font-sign text-2xl font-bold leading-none tabular-nums text-white">
              {Math.round(streetcar.speedMps * MPH_PER_MPS)}{' '}
              <span className="text-sm font-semibold text-zinc-400">mph</span>
            </dd>
          </div>
          <div>
            <dt className="text-[13px] text-zinc-300">Loop progress</dt>
            <dd className="mt-1 font-sign text-2xl font-bold leading-none tabular-nums text-white">
              {loopPercent}
              <span className="text-sm font-semibold text-zinc-400">%</span>
            </dd>
          </div>
        </dl>

        {/* Decorative: the percentage above says the same thing. */}
        <div aria-hidden className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/10">
          <div
            className="h-full rounded-full bg-cyan-400/80"
            style={{ width: `${Math.min(1, Math.max(0, streetcar.loopProgress)) * 100}%` }}
          />
        </div>
        <p className="mt-2 text-[13px] text-zinc-400">2.7-mile Downtown / Sweet Auburn loop</p>
      </div>
    </MobileSheet>
  );
}

function StopCard({ streetcar }: { streetcar: StreetcarInfo }) {
  const isBoarding = streetcar.status === 'BOARDING';
  const label = isBoarding ? 'Boarding at' : 'Next Stop';
  const stopName = isBoarding ? (streetcar.currentStopName ?? streetcar.nextStopName) : streetcar.nextStopName;

  return (
    <section aria-label={label} className="mt-2.5 flex items-center gap-3 rounded-xl bg-white/5 px-3 py-2 md:mt-5 md:p-3.5">
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-cyan-400/10 text-cyan-300">
        <MapPin className="size-4.5" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] text-zinc-300">{label}</p>
        <p className="mt-0.5 text-pretty break-words text-[17px] font-semibold leading-snug text-white">{stopName}</p>
      </div>
      <span
        className={`shrink-0 whitespace-nowrap rounded-md px-2 py-1.5 font-sign text-sm font-bold leading-none tabular-nums ${
          isBoarding ? 'bg-emerald-400/15 text-emerald-200' : 'bg-cyan-400/15 text-cyan-200'
        }`}
      >
        {isBoarding ? 'Boarding' : formatEta(streetcar.etaSeconds)}
      </span>
    </section>
  );
}

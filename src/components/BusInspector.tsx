import { BusFront, MapPin } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { describeFeedWait, useNow, type FeedReach } from '../hooks/useTransitFeed';
import { busEtaSeconds, formatBusEta } from '../shared/busEta';
import type { BusNextStop, BusVehicle, CardinalDirection } from '../shared/types';
import { FollowButton } from './FollowButton';
import { MobileSheet } from './MobileSheet';
import { DIRECTION_LABELS, PanelCloseButton } from './TrainInspector';

const MPH_PER_MPS = 2.23694;
const COMPASS: CardinalDirection[] = ['N', 'E', 'S', 'W'];

function describeHeading(bearing: number): { label: string; degrees: number } {
  const degrees = ((Math.round(bearing) % 360) + 360) % 360;
  return { label: DIRECTION_LABELS[COMPASS[Math.round(degrees / 90) % 4]], degrees };
}

function formatAge(updatedAt: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(updatedAt)) / 1_000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  return `${Math.floor(seconds / 60)}m ago`;
}

interface BusInspectorProps {
  busId: string;
  /** Null when the selected bus has dropped out of the feed. */
  bus: BusVehicle | null;
  feedReach: FeedReach;
  /** Meters from where the map draws the bus to its next stop. */
  metersToNextStop: (bus: BusVehicle) => number;
  isFollowing: boolean;
  onToggleFollow: () => void;
  onClose: () => void;
}

/** Mount with `key={busId}`, so the remembered fleet number never outlives its bus. */
export function BusInspector({
  busId,
  bus,
  feedReach,
  metersToNextStop,
  isFollowing,
  onToggleFollow,
  onClose,
}: BusInspectorProps) {
  // Feed ids differ from the fleet number painted on the bus. Remember the number for when the bus drops out.
  // A shared link can name a bus that was never seen here, which leaves the number unknown.
  const [fleetNumber, setFleetNumber] = useState(bus?.label ?? null);
  if (bus && bus.label !== fleetNumber) setFleetNumber(bus.label);
  const [showMore, setShowMore] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  // The footer button that opens the extra stats sits below them, so bring them into view.
  useEffect(() => {
    if (showMore) moreRef.current?.scrollIntoView({ block: 'nearest' });
  }, [showMore]);

  if (!bus) {
    const name = fleetNumber === null ? 'Bus' : `Bus #${fleetNumber}`;
    return (
      <MobileSheet label={name} onClose={onClose}>
        <div className="px-4 pb-4 pt-1 md:p-5">
          <div className="flex items-start justify-between gap-3">
            <h2 className="font-sign text-2xl font-bold leading-none text-white">{name}</h2>
            <PanelCloseButton label="Close bus details" onClose={onClose} />
          </div>
          <p className="mt-3 text-sm leading-relaxed text-zinc-300">
            {describeFeedWait(feedReach, 'bus') ??
              'Bus no longer reporting. It will reappear here if MARTA reports it again.'}
          </p>
        </div>
      </MobileSheet>
    );
  }

  const heading = describeHeading(bus.bearing);

  return (
    <MobileSheet
      label={`Bus ${bus.label}`}
      onClose={onClose}
      footer={
        <FollowButton
          subject="Bus"
          isFollowing={isFollowing}
          onToggle={onToggleFollow}
          share={{
            target: { kind: 'bus', id: bus.id },
            title: bus.routeId ? `Bus ${bus.label} on Route ${bus.routeId}` : `Bus ${bus.label}`,
          }}
          details={{ isOpen: showMore, onToggle: () => setShowMore((open) => !open) }}
        />
      }
    >
      <div className="px-4 pb-3 pt-1 md:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-cyan-400 px-2.5 py-1.5 font-sign text-sm font-bold leading-none tracking-wide text-cyan-950">
              <BusFront className="size-3.5" aria-hidden />
              {bus.routeId ? `Route ${bus.routeId}` : 'No route'}
            </span>
            <span
              className={`whitespace-nowrap rounded-md px-2 py-1.5 font-sign text-xs font-bold leading-none tracking-wide ${
                bus.isRealtime ? 'bg-emerald-400/15 text-emerald-300' : 'bg-amber-400/15 text-amber-300'
              }`}
            >
              {bus.isRealtime ? 'LIVE GTFS-RT' : 'SIMULATED'}
            </span>
          </div>
          <PanelCloseButton label="Close bus details" onClose={onClose} />
        </div>

        <h2 className="mt-2.5 font-sign text-2xl font-bold leading-none tabular-nums text-white md:mt-4 md:text-3xl">
          Bus #{bus.label}
        </h2>

        {bus.nextStop && (
          <NextStopCard stop={bus.nextStop} getMeters={() => metersToNextStop(bus)} />
        )}

        <div ref={moreRef} className={`md:block ${showMore ? 'block' : 'hidden'}`}>
          <dl className="mt-3 grid grid-cols-2 gap-4 md:mt-5">
            <div>
              <dt className="text-[13px] text-zinc-300">Current speed</dt>
              <dd className="mt-1 font-sign text-2xl font-bold leading-none tabular-nums text-white">
                {Math.round(bus.speedMps * MPH_PER_MPS)}{' '}
                <span className="text-sm font-semibold text-zinc-400">mph</span>
              </dd>
            </div>
            <div>
              <dt className="text-[13px] text-zinc-300">Heading</dt>
              <dd className="mt-1 font-sign text-2xl font-bold leading-none tabular-nums text-white">
                {heading.label}{' '}
                <span className="whitespace-nowrap text-sm font-semibold text-zinc-400">· {heading.degrees}°</span>
              </dd>
            </div>
          </dl>

          <div className="mt-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[13px] text-zinc-400 md:mt-4">
            <span className="font-mono tabular-nums">
              <span className="sr-only">GPS position </span>
              {bus.lat.toFixed(5)}, {bus.lng.toFixed(5)}
            </span>
            <UpdatedAge updatedAt={bus.updatedAt} />
          </div>
        </div>

        {!bus.isRealtime && <p className="mt-4 hidden text-xs text-zinc-400 md:block">Simulated position, not a real bus.</p>}
      </div>
    </MobileSheet>
  );
}

function NextStopCard({ stop, getMeters }: { stop: BusNextStop; getMeters: () => number }) {
  return (
    <section aria-label="Next stop" className="mt-2.5 flex items-center gap-3 rounded-xl bg-white/5 px-3 py-2 md:mt-5 md:p-3.5">
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-cyan-400/10 text-cyan-300">
        <MapPin className="size-4.5" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] text-zinc-300">Next Stop</p>
        <p className="mt-0.5 text-pretty break-words text-[17px] font-semibold leading-snug text-white">{stop.name}</p>
        <p className="mt-1 hidden text-[13px] text-cyan-300/80 md:block">Highlighted on map</p>
      </div>
      {stop.etaSeconds !== undefined && (
        <span className="shrink-0 whitespace-nowrap rounded-md bg-cyan-400/15 px-2 py-1.5 font-sign text-sm font-bold leading-none tabular-nums text-cyan-200">
          <StopEta stop={stop} getMeters={getMeters} />
        </span>
      )}
    </section>
  );
}

/** Its own component, so that following the bus as it moves re-renders only this. */
function StopEta({ stop, getMeters }: { stop: BusNextStop; getMeters: () => number }) {
  const eta = busEtaSeconds(stop, useNow());
  return eta === undefined ? null : formatBusEta(eta, getMeters());
}

/** Its own component, so the one-second clock re-renders only this line. */
function UpdatedAge({ updatedAt }: { updatedAt: string }) {
  const now = useNow();
  return <span className="tabular-nums">Updated {formatAge(updatedAt, now)}</span>;
}

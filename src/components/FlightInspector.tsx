import { ArrowDown, ArrowUp, Plane, PlaneLanding, PlaneTakeoff, Video, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import type { CardinalDirection, FlightVehicle } from '../shared/types';
import { MobileSheet } from './MobileSheet';
import { DIRECTION_LABELS, PanelCloseButton, PulseDot } from './TrainInspector';

const FEET_PER_METER = 3.28084;
const KNOTS_PER_MPS = 1.94384;
const MPH_PER_MPS = 2.23694;
const FPM_PER_MPS = 196.85;
/** Lower than this is a plane on the ground with an imprecise altitude. */
const GROUND_BELOW_M = 10;
/** Slower climbs and descents than this are sensor noise. */
const LEVEL_BELOW_FPM = 50;

const COMPASS: CardinalDirection[] = ['N', 'E', 'S', 'W'];
const PHASE_ICONS: Record<FlightVehicle['phase'], LucideIcon> = {
  APPROACH: PlaneLanding,
  DEPARTURE: PlaneTakeoff,
  CRUISE: Plane,
  TAXI: Plane,
};

const VALUE_CLASS = 'mt-1 font-sign text-xl font-bold leading-none tabular-nums text-white';
const UNIT_CLASS = 'whitespace-nowrap text-sm font-semibold text-zinc-400';

interface FlightInspectorProps {
  flightId: string;
  /** Null when the selected flight has dropped out of the feed. */
  flight: FlightVehicle | null;
  isFollowing: boolean;
  onToggleFollow: () => void;
  onClose: () => void;
}

/** Mount with `key={flightId}`, so the remembered callsign never outlives its flight. */
export function FlightInspector({
  flightId,
  flight,
  isFollowing,
  onToggleFollow,
  onClose,
}: FlightInspectorProps) {
  // The id is only a transponder code. Remember the callsign for when the flight drops out.
  const [callsign, setCallsign] = useState(flight?.callsign ?? flightId);
  if (flight && flight.callsign !== callsign) setCallsign(flight.callsign);

  if (!flight) {
    return (
      <MobileSheet label={`Flight ${callsign}`} onClose={onClose}>
        <div className="px-4 pb-4 pt-1 md:p-5">
          <div className="flex items-start justify-between gap-3">
            <h2 className="min-w-0 break-words font-sign text-2xl font-bold leading-none text-white">{callsign}</h2>
            <PanelCloseButton label="Close flight details" onClose={onClose} />
          </div>
          <p className="mt-3 text-sm font-semibold text-zinc-100">Aircraft left ATL airspace</p>
          <p className="mt-1 text-sm leading-relaxed text-zinc-300">
            It is no longer in the flight feed. It will reappear here if it is reported again.
          </p>
        </div>
      </MobileSheet>
    );
  }

  const PhaseIcon = PHASE_ICONS[flight.phase];
  const isGrounded = flight.onGround || flight.altitudeMeters < GROUND_BELOW_M;
  const degrees = ((Math.round(flight.bearing) % 360) + 360) % 360;

  return (
    <MobileSheet
      label={`Flight ${flight.callsign}`}
      onClose={onClose}
      footer={<FollowButton subject="Flight" isFollowing={isFollowing} onToggle={onToggleFollow} />}
    >
      <div className="px-4 pb-3 pt-1 md:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="inline-flex shrink-0 items-center rounded-md bg-sky-400 px-2.5 py-1.5 font-sign text-sm font-bold leading-none tracking-wide text-sky-950">
              {flight.airline}
            </span>
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-indigo-400/20 px-2 py-1.5 font-sign text-xs font-bold leading-none tracking-wide text-indigo-200">
              <PhaseIcon className="size-3.5" aria-hidden />
              {flight.phase}
            </span>
            <span
              className={`whitespace-nowrap rounded-md px-2 py-1.5 font-sign text-xs font-bold leading-none tracking-wide ${
                flight.isRealtime ? 'bg-emerald-400/15 text-emerald-300' : 'bg-amber-400/15 text-amber-300'
              }`}
            >
              {flight.isRealtime ? 'LIVE ADS-B' : 'SIMULATED'}
            </span>
          </div>
          <PanelCloseButton label="Close flight details" onClose={onClose} />
        </div>

        <h2 className="mt-2.5 break-words font-sign text-2xl font-bold leading-none tabular-nums text-white md:mt-4 md:text-3xl">
          {flight.callsign}
        </h2>
        <p className="mt-1 text-[13px] text-zinc-400 md:mt-1.5">
          {flight.isRealtime ? 'ICAO24' : 'ID'} <span className="font-mono">{flight.id}</span>
        </p>

        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 md:mt-5 md:gap-y-5">
          <div>
            <dt className="text-[13px] text-zinc-300">Altitude</dt>
            <dd className={VALUE_CLASS}>
              {isGrounded ? (
                'Ground'
              ) : (
                <>
                  {Math.round(flight.altitudeMeters * FEET_PER_METER).toLocaleString()}{' '}
                  <span className={UNIT_CLASS}>ft AGL</span>
                </>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-[13px] text-zinc-300">Ground speed</dt>
            <dd className={VALUE_CLASS}>
              {Math.round(flight.speedMps * KNOTS_PER_MPS)}{' '}
              <span className={UNIT_CLASS}>kts ({Math.round(flight.speedMps * MPH_PER_MPS)} mph)</span>
            </dd>
          </div>
          <div>
            <dt className="text-[13px] text-zinc-300">Vertical rate</dt>
            <dd className={VALUE_CLASS}>
              <VerticalRate fpm={Math.round(flight.verticalRateMps * FPM_PER_MPS)} />
            </dd>
          </div>
          <div>
            <dt className="text-[13px] text-zinc-300">Heading</dt>
            <dd className={VALUE_CLASS}>
              {DIRECTION_LABELS[COMPASS[Math.round(degrees / 90) % 4]]}{' '}
              <span className={UNIT_CLASS}>· {degrees}°</span>
            </dd>
          </div>
        </dl>

        {!flight.isRealtime && (
          <p className="mt-4 hidden text-xs text-zinc-400 md:block">Simulated position, not a real aircraft.</p>
        )}
      </div>
    </MobileSheet>
  );
}

function VerticalRate({ fpm }: { fpm: number }) {
  if (Math.abs(fpm) < LEVEL_BELOW_FPM) return 'Level';
  const isClimbing = fpm > 0;
  const Arrow = isClimbing ? ArrowUp : ArrowDown;
  return (
    <span
      className={`inline-flex items-center gap-1 whitespace-nowrap ${isClimbing ? 'text-emerald-300' : 'text-amber-300'}`}
    >
      <Arrow className="size-4 shrink-0" aria-hidden />
      <span>
        {isClimbing && '+'}
        {fpm.toLocaleString()} <span className="text-sm font-semibold opacity-80">fpm</span>
      </span>
    </span>
  );
}

interface FollowButtonProps {
  /** What the chase cam would follow, e.g. "Flight". */
  subject: string;
  isFollowing: boolean;
  onToggle: () => void;
}

/** Panel footer that starts and stops the chase cam. Shared with the streetcar inspector. */
export function FollowButton({ subject, isFollowing, onToggle }: FollowButtonProps) {
  return (
    <div className="border-t border-white/10 px-4 py-2 md:p-3">
      <button
        type="button"
        aria-pressed={isFollowing}
        onClick={onToggle}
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
            Follow {subject} (3D Chase Cam)
          </>
        )}
      </button>
    </div>
  );
}

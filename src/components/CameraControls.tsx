import { Box, LocateFixed, Minus, Navigation, Plus, type LucideIcon } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { useSheetInset } from '../sheetInset';

export type CameraCommandType = 'reset' | 'zoomIn' | 'zoomOut' | 'togglePitch';

const CONTROLS: { type: CameraCommandType; label: string; icon: LucideIcon }[] = [
  { type: 'zoomIn', label: 'Zoom in', icon: Plus },
  { type: 'zoomOut', label: 'Zoom out', icon: Minus },
  { type: 'togglePitch', label: 'Toggle 3D tilt / 2D top-down', icon: Box },
  { type: 'reset', label: 'Reset Atlanta view', icon: LocateFixed },
];

/** Height of the group: three stacked buttons on phones, a single row from `sm` up. */
const GROUP_PX = { phone: 134, wide: 54 };
/** Where the top bar and the "Following" pill under it end, with the gaps the group keeps. */
const TOP_BAR_PX = 76;
const FOLLOW_PILL_PX = 134;
const GAP_ABOVE_SHEET_PX = 12;

function subscribeToResize(onChange: () => void): () => void {
  window.addEventListener('resize', onChange);
  return () => window.removeEventListener('resize', onChange);
}
const getViewportHeight = () => window.innerHeight;
const getIsWide = () => window.matchMedia('(width >= 40rem)').matches;

/** One button of the group. Joined to its neighbors on phones, a separate rounded key from `sm` up. */
const BUTTON_CLASS =
  'size-11 place-items-center transition-colors sm:size-10 sm:rounded-xl pointer-coarse:sm:size-11';

interface CameraControlsProps {
  /** The "Following" pill is on screen, so the group has to stay below it. */
  isFollowPillShown?: boolean;
  locationStatus?: 'idle' | 'locating' | 'active' | 'error';
  onLocateUser?: () => void;
  onCommand: (type: CameraCommandType) => void;
}

export function CameraControls({
  isFollowPillShown = false,
  locationStatus = 'idle',
  onLocateUser,
  onCommand,
}: CameraControlsProps) {
  const locateTitle =
    locationStatus === 'locating'
      ? 'Finding your location…'
      : locationStatus === 'active'
        ? 'Center on my location'
        : locationStatus === 'error'
          ? 'Location unavailable. Try again'
          : 'Show my location';

  // On phones the group rides just above an open sheet, and steps aside when the sheet leaves no room.
  // From `sm` up it is a row centered over the layer dock, clear of the side panels, so it stays put.
  const sheetInset = useSheetInset();
  const viewportHeight = useSyncExternalStore(subscribeToResize, getViewportHeight);
  const isWide = useSyncExternalStore(subscribeToResize, getIsWide);
  const needed =
    (isFollowPillShown ? FOLLOW_PILL_PX : TOP_BAR_PX) +
    (isWide ? GROUP_PX.wide : GROUP_PX.phone) +
    GAP_ABOVE_SHEET_PX;
  const hasRoom = sheetInset === 0 || viewportHeight - sheetInset >= needed;

  return (
    <div
      role="group"
      aria-label="Camera"
      className={`glass fixed bottom-[max(calc(82px_+_env(safe-area-inset-bottom)),calc(var(--sheet-h)_+_12px))] right-3 z-10 flex-col rounded-2xl transition-[bottom] duration-200 ease-out [--btn-group-radius:15px] max-sm:btn-group-col sm:inset-x-0 sm:bottom-[max(calc(80px_+_env(safe-area-inset-bottom)),calc(var(--sheet-h)_+_12px))] sm:mx-auto sm:w-fit sm:flex-row sm:gap-1 sm:p-1 ${
        hasRoom ? 'flex' : 'hidden'
      }`}
    >
      {onLocateUser && (
        <button
          type="button"
          title={locateTitle}
          aria-label={locateTitle}
          onClick={onLocateUser}
          className={`grid ${BUTTON_CLASS} ${
            locationStatus === 'active'
              ? 'bg-sky-500/20 text-sky-400 hover:bg-sky-500/30 active:bg-sky-500/40'
              : locationStatus === 'locating'
                ? 'animate-pulse text-sky-300 hover:bg-white/10'
                : locationStatus === 'error'
                  ? 'text-rose-400 hover:bg-white/10 active:bg-white/15'
                  : 'text-zinc-300 hover:bg-white/10 hover:text-white active:bg-white/15'
          }`}
        >
          <Navigation className="size-4 sm:size-4.5" aria-hidden />
        </button>
      )}
      {CONTROLS.map(({ type, label, icon: Icon }) => {
        const hideOnMobile = type === 'zoomIn' || type === 'zoomOut';
        return (
          <button
            key={type}
            type="button"
            title={label}
            aria-label={label}
            onClick={() => onCommand(type)}
            className={`${
              hideOnMobile ? 'hidden sm:grid' : 'grid'
            } ${BUTTON_CLASS} text-zinc-300 hover:bg-white/10 hover:text-white active:bg-white/15`}
          >
            <Icon className="size-4 sm:size-4.5" aria-hidden />
          </button>
        );
      })}
    </div>
  );
}

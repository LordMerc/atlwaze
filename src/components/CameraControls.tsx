import { Box, LocateFixed, Minus, Navigation, Plus, type LucideIcon } from 'lucide-react';

export type CameraCommandType = 'reset' | 'zoomIn' | 'zoomOut' | 'togglePitch';

const CONTROLS: { type: CameraCommandType; label: string; icon: LucideIcon }[] = [
  { type: 'zoomIn', label: 'Zoom in', icon: Plus },
  { type: 'zoomOut', label: 'Zoom out', icon: Minus },
  { type: 'togglePitch', label: 'Toggle 3D tilt / 2D top-down', icon: Box },
  { type: 'reset', label: 'Reset Atlanta view', icon: LocateFixed },
];

interface CameraControlsProps {
  /** True while a right-side panel is open, so the stack moves out from under it. */
  isPanelOpen: boolean;
  locationStatus?: 'idle' | 'locating' | 'active' | 'error';
  onLocateUser?: () => void;
  onCommand: (type: CameraCommandType) => void;
}

export function CameraControls({
  isPanelOpen,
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
          ? 'Location unavailable (HTTPS required on mobile)'
          : 'Show my location';

  return (
    <div
      role="group"
      aria-label="Camera"
      className={`glass fixed bottom-[calc(82px+env(safe-area-inset-bottom))] z-10 flex-col rounded-2xl p-1 transition-[right] duration-300 ease-out sm:bottom-28 ${
        isPanelOpen ? 'right-[392px] hidden md:flex' : 'right-3 flex sm:right-4 min-[84rem]:bottom-12'
      }`}
    >
      {onLocateUser && (
        <button
          type="button"
          title={locateTitle}
          aria-label={locateTitle}
          onClick={onLocateUser}
          className={`grid size-9 place-items-center rounded-xl transition-colors pointer-coarse:size-11 sm:size-10 ${
            locationStatus === 'active'
              ? 'bg-sky-500/20 text-sky-400 hover:bg-sky-500/30'
              : locationStatus === 'locating'
                ? 'animate-pulse text-sky-300 hover:bg-white/10'
                : locationStatus === 'error'
                  ? 'text-rose-400 hover:bg-white/10'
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
            } size-9 place-items-center rounded-xl text-zinc-300 transition-colors hover:bg-white/10 hover:text-white active:bg-white/15 pointer-coarse:size-11 sm:size-10`}
          >
            <Icon className="size-4 sm:size-4.5" aria-hidden />
          </button>
        );
      })}
    </div>
  );
}

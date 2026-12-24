import type { ReactNode } from 'react';
import type { TrainStyleId } from '../shared/types';

const TRAIN_STYLES: { id: TrainStyleId; label: string; swatch: ReactNode }[] = [
  {
    id: 'neon-bullet',
    label: 'Neon Bullet',
    swatch: (
      <Swatch glow="#ff3d7f">
        <path d="M2.5 4.5H9C12 4.5 14.5 6.5 15 8c-.5 1.5-3 3.5-6 3.5H2.5a1.5 1.5 0 0 1-1.5-1.5V6a1.5 1.5 0 0 1 1.5-1.5Z" fill="#ff3d7f" />
        <path d="M3.5 8H11" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" />
      </Swatch>
    ),
  },
  {
    id: 'blueprint-token',
    label: 'Map Token',
    swatch: (
      <Swatch>
        <circle cx="8" cy="8" r="6.5" fill="#2f7df6" />
        <circle cx="8" cy="8" r="3.5" fill="none" stroke="#fff" strokeWidth="1.75" />
      </Swatch>
    ),
  },
  {
    id: 'minimal-pill',
    label: 'Radar Pill',
    swatch: (
      <Swatch>
        <rect x="0.75" y="3.25" width="14.5" height="9.5" rx="4.75" fill="none" stroke="#10b981" strokeOpacity="0.55" strokeWidth="1.5" />
        <rect x="3.5" y="6" width="9" height="4" rx="2" fill="#10b981" />
      </Swatch>
    ),
  },
  {
    id: 'subwaze',
    label: '3D Classic',
    swatch: (
      <Swatch>
        <path d="M8 1.5 14 5 8 8.5 2 5Z" fill="#fcd34d" />
        <path d="M2 5 8 8.5v6L2 11Z" fill="#f59e0b" />
        <path d="M14 5 8 8.5v6l6-3.5Z" fill="#b45309" />
      </Swatch>
    ),
  },
];

export interface TrainStylePickerProps {
  value: TrainStyleId;
  onChange: (style: TrainStyleId) => void;
  /** True while any side panel or bottom sheet is open. The pill fades out to leave them the space. */
  isPanelOpen: boolean;
}

/**
 * Sits above the dock on phones and beside the top bar from md up. The buttons never change size
 * when the style changes, so flipping back and forth keeps every target under the pointer.
 */
export function TrainStylePicker({ value, onChange, isPanelOpen }: TrainStylePickerProps) {
  const activeLabel = TRAIN_STYLES.find(({ id }) => id === value)?.label;

  return (
    <div
      role="group"
      aria-label="Train style"
      className={`glass fixed bottom-[calc(62px+env(safe-area-inset-bottom))] left-2.5 z-20 flex items-center gap-0.5 rounded-2xl p-1 transition-[opacity,visibility] duration-200 ease-out sm:bottom-[calc(80px+env(safe-area-inset-bottom))] sm:left-4 md:bottom-auto md:left-auto md:right-4 md:top-4 ${
        isPanelOpen ? 'invisible opacity-0' : 'visible opacity-100'
      }`}
    >
      {TRAIN_STYLES.map(({ id, label, swatch }) => {
        const isActive = id === value;
        return (
          <button
            key={id}
            type="button"
            aria-pressed={isActive}
            aria-label={label}
            title={label}
            onClick={() => onChange(id)}
            className={`flex h-9 min-w-9 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl text-xs font-semibold active:scale-95 min-[68rem]:px-2.5 ${
              isActive ? 'bg-white text-zinc-950 shadow-sm' : 'text-zinc-400 hover:bg-white/10 hover:text-zinc-100'
            }`}
          >
            {swatch}
            <span className="hidden min-[68rem]:inline">{label}</span>
          </button>
        );
      })}
      {/* Phones have no hover titles, so the active style is named once, after the buttons. */}
      <span aria-hidden className="whitespace-nowrap pl-1.5 pr-2 text-xs font-semibold text-zinc-200 md:hidden">
        {activeLabel}
      </span>
    </div>
  );
}

function Swatch({ glow, children }: { glow?: string; children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden
      className="size-4 shrink-0"
      style={glow ? { filter: `drop-shadow(0 0 3px ${glow})` } : undefined}
    >
      {children}
    </svg>
  );
}

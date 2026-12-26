import { Activity, ChevronRight, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { LINES, RAIL_LINES } from '../data';
import { analyzeHeadways, type HeadwayAlert, type LineHealth } from '../shared/headways';
import type { TrainVehicle } from '../shared/types';
import { LineBadge } from './LineFilterBar';

const LINE_STATUS: Record<LineHealth['status'], { label: string; dot: string; text: string }> = {
  good: { label: 'Normal', dot: 'bg-emerald-400', text: 'text-emerald-300' },
  bunched: { label: 'Bunched', dot: 'bg-amber-400', text: 'text-amber-300' },
  gap: { label: 'Gap', dot: 'bg-rose-400', text: 'text-rose-300' },
};

export interface HeadwayBannerProps {
  trains: readonly TrainVehicle[];
  /** Temporarily steps aside while the left-side Trip Planner is open so they never overlap. */
  suppressed?: boolean;
  /** Smoothly slides down below the ATLWAZE status popover when hovered/opened. */
  shiftDown?: boolean;
  /**
   * Where the panel is drawn. It cannot sit beside its pill: the chip row fades out at its right
   * edge on phones, and that mask hides everything outside the row, the panel included.
   */
  panelHost: HTMLElement | null;
  onFocusTrain: (trainId: string) => void;
}

/** Headway status pill + persistent panel (open by default on desktop until explicitly hidden). */
export function HeadwayBanner({
  trains,
  suppressed = false,
  shiftDown = false,
  panelHost,
  onFocusTrain,
}: HeadwayBannerProps) {
  const health = useMemo(() => analyzeHeadways(trains), [trains]);
  const [isOpen, setIsOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : false,
  );

  const panelId = useId();
  const isShown = isOpen && !suppressed && panelHost !== null;

  const focusAlert = (alert: HeadwayAlert) => {
    if (window.innerWidth < 768) setIsOpen(false);
    onFocusTrain(alert.trainIds[0]);
  };

  return (
    <div className="pointer-events-auto shrink-0">
      <button
        type="button"
        aria-expanded={isShown}
        // The panel is drawn elsewhere in the page, so the pill has to point at it.
        aria-controls={isShown ? panelId : undefined}
        onClick={() => setIsOpen((open) => !open)}
        className={`flex h-9 items-center gap-2 whitespace-nowrap rounded-full border bg-zinc-950/92 px-3.5 text-sm font-semibold tabular-nums transition-colors hover:bg-zinc-900/90 pointer-coarse:h-10 ${
          health.totalAlerts > 0
            ? 'border-amber-400/30 text-amber-200 hover:border-amber-400/50'
            : trains.length > 0
              ? 'border-emerald-400/25 text-emerald-300 hover:border-emerald-400/45'
              : 'border-white/10 text-zinc-400 hover:border-white/25'
        }`}
      >
        {health.totalAlerts > 0 ? (
          <>
            <span aria-hidden className="relative flex size-2 shrink-0">
              <span className="absolute inset-0 animate-ping rounded-full bg-amber-400 opacity-60" />
              <span className="relative size-2 rounded-full bg-amber-400" />
            </span>
            {health.totalAlerts} Bunching / Gap {health.totalAlerts === 1 ? 'Alert' : 'Alerts'}
          </>
        ) : (
          <>
            <Activity className="size-3.5 shrink-0" aria-hidden />
            {/* An empty feed says nothing about spacing, so it must not read as normal. */}
            {trains.length > 0 ? 'Headways Normal' : 'No Headway Data'}
          </>
        )}
      </button>

      {isShown &&
        createPortal(
          // On phones the panel stops short of the camera buttons in the bottom right corner.
          <aside
            id={panelId}
            aria-label="Headway health"
            className={`glass animate-drop pointer-events-auto fixed left-3 right-3 top-[calc(7.25rem+env(safe-area-inset-top))] z-10 max-h-[calc(100dvh-21.25rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] overflow-y-auto overscroll-contain rounded-2xl p-4 text-sm text-zinc-100 transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] sm:left-4 sm:right-auto sm:top-[116px] sm:max-h-[calc(100dvh-16rem-env(safe-area-inset-bottom))] lg:max-h-[calc(100dvh-14rem)] sm:w-[340px] ${
              shiftDown ? 'translate-y-[216px]' : 'translate-y-0'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="font-sign text-xl font-bold leading-none text-white">Headways</h2>
                <p className="mt-1 text-[13px] text-zinc-300">
                  Avg. time between trains, live from positions
                </p>
              </div>
              <button
                type="button"
                aria-label="Hide headways"
                onClick={() => setIsOpen(false)}
                className="-mr-1 -mt-1 grid size-8 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-white/10 hover:text-white active:bg-white/15 pointer-coarse:size-10"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>

            <ul className="mt-3 space-y-0.5">
              {RAIL_LINES.map((line) => (
                <LineHealthRow key={line} health={health.byLine[line]} />
              ))}
            </ul>

            {/* Shown in the panel, not a tooltip: phones have no hover. */}
            {RAIL_LINES.some((line) => isUnmeasured(health.byLine[line])) && (
              <p className="mt-2 text-[13px] leading-snug text-zinc-400">
                Too few: spacing needs two trains in service heading the same way.
              </p>
            )}

            {health.alerts.length > 0 && (
              <div className="mt-3 border-t border-white/10 pt-3">
                <h3 className="font-sign text-lg font-bold leading-none text-white">Alerts</h3>
                <ul className="-mx-2 mt-2">
                  {health.alerts.map((alert) => (
                    <li key={alert.id}>
                      <AlertRow alert={alert} onSelect={() => focusAlert(alert)} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </aside>,
          panelHost,
        )}
    </div>
  );
}

/**
 * Spacing needs two trains heading the same way. A short line (Green) usually runs one each
 * way, so it has trains but nothing to measure: that is not a missing feed.
 */
function isUnmeasured({ avgHeadwayMin, activeTrains }: LineHealth): boolean {
  return avgHeadwayMin === null && activeTrains > 0;
}

function LineHealthRow({ health }: { health: LineHealth }) {
  const { line, activeTrains, avgHeadwayMin } = health;
  const unmeasured = isUnmeasured(health);
  const status =
    avgHeadwayMin === null
      ? { label: unmeasured ? 'Too few' : 'No data', dot: 'bg-zinc-500', text: 'text-zinc-400' }
      : LINE_STATUS[health.status];

  return (
    <li className="flex h-9 items-center gap-2.5 text-[15px]">
      <span aria-hidden className="h-4 w-1.5 rounded-full" style={{ backgroundColor: LINES[line].color }} />
      <span className="font-semibold text-zinc-100">{LINES[line].shortName}</span>
      <span className="text-[13px] tabular-nums text-zinc-400">
        {activeTrains} {activeTrains === 1 ? 'train' : 'trains'}
      </span>
      <span className="ml-auto font-sign text-lg font-bold tabular-nums text-white">
        {avgHeadwayMin === null ? '–' : `${avgHeadwayMin} min`}
      </span>
      <span className={`flex w-[4.75rem] items-center gap-1.5 text-[13px] font-semibold ${status.text}`}>
        <span aria-hidden className={`size-2 rounded-full ${status.dot}`} />
        {status.label}
      </span>
    </li>
  );
}

function AlertRow({ alert, onSelect }: { alert: HeadwayAlert; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className="group flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-white/10 active:bg-white/15"
    >
      <LineBadge line={alert.line} />
      <span className="min-w-0 flex-1 leading-snug text-zinc-200">{alert.summary}</span>
      <ChevronRight
        className="size-4 shrink-0 text-zinc-500 transition-transform group-hover:translate-x-0.5"
        aria-hidden
      />
    </button>
  );
}

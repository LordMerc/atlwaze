import { Activity, ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef } from 'react';
import { LINES, RAIL_LINES } from '../data';
import { analyzeHeadways, type HeadwayAlert, type LineHealth } from '../shared/headways';
import type { TrainVehicle } from '../shared/types';
import { LineBadge } from './LineFilterBar';

const VIEWPORT_MARGIN = 12;
const POPOVER_GAP = 8;

const LINE_STATUS: Record<LineHealth['status'], { label: string; dot: string; text: string }> = {
  good: { label: 'Normal', dot: 'bg-emerald-400', text: 'text-emerald-300' },
  bunched: { label: 'Bunched', dot: 'bg-amber-400', text: 'text-amber-300' },
  gap: { label: 'Gap', dot: 'bg-rose-400', text: 'text-rose-300' },
};

export interface HeadwayBannerProps {
  trains: readonly TrainVehicle[];
  onFocusTrain: (trainId: string) => void;
}

/** Headway status pill. Its popover opens in the top layer, so no parent can clip it. */
export function HeadwayBanner({ trains, onFocusTrain }: HeadwayBannerProps) {
  const health = useMemo(() => analyzeHeadways(trains), [trains]);
  const popoverId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  /** Keeps the popover on screen, and opens it upward when the pill sits low on the page. */
  const placePopover = useCallback(() => {
    const button = buttonRef.current;
    const popover = popoverRef.current;
    if (!button || !popover) return;
    const pill = button.getBoundingClientRect();
    const width = Math.min(352, window.innerWidth - VIEWPORT_MARGIN * 2);
    const left = Math.max(VIEWPORT_MARGIN, Math.min(pill.left, window.innerWidth - width - VIEWPORT_MARGIN));
    const opensUp = pill.top > window.innerHeight / 2;
    const room = opensUp ? pill.top : window.innerHeight - pill.bottom;
    Object.assign(popover.style, {
      width: `${width}px`,
      left: `${left}px`,
      right: 'auto',
      top: opensUp ? 'auto' : `${pill.bottom + POPOVER_GAP}px`,
      bottom: opensUp ? `${window.innerHeight - pill.top + POPOVER_GAP}px` : 'auto',
      maxHeight: `${room - POPOVER_GAP - VIEWPORT_MARGIN}px`,
    });
  }, []);

  useEffect(() => {
    window.addEventListener('resize', placePopover);
    return () => window.removeEventListener('resize', placePopover);
  }, [placePopover]);

  const focusAlert = (alert: HeadwayAlert) => {
    popoverRef.current?.hidePopover();
    onFocusTrain(alert.trainIds[0]);
  };

  return (
    <div
      className="pointer-events-auto shrink-0"
      onKeyDown={(event) => {
        // Escape belongs to the open popover first, then to the app-level panels.
        if (event.key === 'Escape' && popoverRef.current?.matches(':popover-open')) event.stopPropagation();
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        popoverTarget={popoverId}
        className={`flex h-8 items-center gap-2 whitespace-nowrap rounded-full border bg-zinc-950/80 px-3 text-[13px] font-semibold tabular-nums backdrop-blur-xl transition-colors hover:bg-zinc-900/90 pointer-coarse:h-10 ${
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

      <div
        ref={popoverRef}
        id={popoverId}
        popover="auto"
        role="dialog"
        aria-label="Headway health"
        onBeforeToggle={(event) => event.newState === 'open' && placePopover()}
        className="glass animate-drop overflow-y-auto rounded-2xl p-4 text-sm text-zinc-100"
      >
        <h2 className="font-sign text-lg font-bold leading-none text-white">Headways</h2>
        <p className="mt-1.5 text-xs text-zinc-400">Average time between trains, estimated from their positions</p>

        <ul className="mt-3 space-y-0.5">
          {RAIL_LINES.map((line) => (
            <LineHealthRow key={line} health={health.byLine[line]} />
          ))}
        </ul>

        {health.alerts.length > 0 && (
          <div className="mt-3 border-t border-white/10 pt-3">
            <h3 className="text-xs text-zinc-400">Alerts</h3>
            <ul className="-mx-2 mt-1">
              {health.alerts.map((alert) => (
                <li key={alert.id}>
                  <AlertRow alert={alert} onSelect={() => focusAlert(alert)} />
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function LineHealthRow({ health }: { health: LineHealth }) {
  const { line, activeTrains, avgHeadwayMin } = health;
  const status =
    avgHeadwayMin === null ? { label: 'No data', dot: 'bg-zinc-500', text: 'text-zinc-400' } : LINE_STATUS[health.status];

  return (
    <li className="flex h-9 items-center gap-2.5">
      <span aria-hidden className="h-4 w-1.5 rounded-full" style={{ backgroundColor: LINES[line].color }} />
      <span className="font-semibold text-zinc-100">{LINES[line].shortName}</span>
      <span className="text-xs tabular-nums text-zinc-400">
        {activeTrains} {activeTrains === 1 ? 'train' : 'trains'}
      </span>
      <span className="ml-auto font-sign text-base font-bold tabular-nums text-white">
        {avgHeadwayMin === null ? '–' : `${avgHeadwayMin} min`}
      </span>
      <span className={`flex w-[4.5rem] items-center gap-1.5 text-xs font-semibold ${status.text}`}>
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
      className="group flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-white/10"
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

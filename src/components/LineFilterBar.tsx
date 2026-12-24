import {
  Building2,
  BusFront,
  Moon,
  Plane,
  SlidersHorizontal,
  Sun,
  Sunset,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { LINES } from '../data';
import { MAP_THEMES } from '../map/themes';
import type { MapThemeId, TransitLineId } from '../shared/types';

const RAIL_DOCK_LINES: TransitLineId[] = ['RED', 'GOLD', 'BLUE', 'GREEN'];
const DOCK_LINES: TransitLineId[] = ['RED', 'GOLD', 'BLUE', 'GREEN', 'STREETCAR'];
const THEME_ORDER: MapThemeId[] = ['midnight', 'dusk', 'golden'];
const THEME_ICONS: Record<MapThemeId, LucideIcon> = { midnight: Moon, dusk: Sunset, golden: Sun };

/** Solid line-colored pill, used wherever a line is named. */
export function LineBadge({ line, size = 'sm' }: { line: TransitLineId; size?: 'sm' | 'lg' }) {
  const { color, textColor, shortName } = LINES[line];
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded-md font-sign font-bold uppercase leading-none tracking-wide ${
        size === 'lg' ? 'px-2.5 py-1.5 text-[15px]' : 'px-2 py-1 text-xs'
      }`}
      style={{ backgroundColor: color, color: textColor }}
    >
      {shortName}
    </span>
  );
}

interface LineFilterBarProps {
  visibleLines: Record<TransitLineId, boolean>;
  trainCounts: Partial<Record<TransitLineId, number>>;
  showBuses: boolean;
  showFlights: boolean;
  show3DBuildings: boolean;
  theme: MapThemeId;
  /** Hides the dock on phones while a bottom sheet is open so sheets sit flush at the bottom. */
  hiddenOnMobile?: boolean;
  onToggleLine: (line: TransitLineId) => void;
  onToggleBuses: () => void;
  onToggleFlights: () => void;
  onToggle3DBuildings: () => void;
  onCycleTheme: () => void;
  onSelectTheme: (theme: MapThemeId) => void;
}

export function LineFilterBar({
  visibleLines,
  trainCounts,
  showBuses,
  showFlights,
  show3DBuildings,
  theme,
  hiddenOnMobile = false,
  onToggleLine,
  onToggleBuses,
  onToggleFlights,
  onToggle3DBuildings,
  onCycleTheme,
  onSelectTheme,
}: LineFilterBarProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const mobileWrapRef = useRef<HTMLDivElement>(null);

  const themeMeta = MAP_THEMES[theme];
  const ThemeIcon = THEME_ICONS[theme];
  const nextTheme = THEME_ORDER[(THEME_ORDER.indexOf(theme) + 1) % THEME_ORDER.length];

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onDown = (event: PointerEvent) => {
      if (!mobileWrapRef.current?.contains(event.target as Node)) setMobileMenuOpen(false);
    };
    window.addEventListener('pointerdown', onDown);
    return () => window.removeEventListener('pointerdown', onDown);
  }, [mobileMenuOpen]);

  return (
    <div
      className={`pointer-events-none fixed inset-x-2 bottom-2.5 z-20 justify-center pb-[env(safe-area-inset-bottom)] sm:bottom-4 ${
        hiddenOnMobile ? 'hidden md:flex' : 'flex'
      }`}
    >
      {/* Mobile compact dock: fits 100% on a phone screen with zero horizontal scrolling */}
      <div ref={mobileWrapRef} className="pointer-events-auto relative sm:hidden">
        {mobileMenuOpen && (
          <div className="glass-menu animate-panel-up absolute bottom-full right-0 mb-2 w-64 rounded-2xl p-2">
            <p className="px-2 pb-1.5 pt-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Layers &amp; Sky
            </p>
            <div className="grid grid-cols-2 gap-1.5">
              <LineToggle
                line="STREETCAR"
                isOn={visibleLines.STREETCAR}
                trainCount={undefined}
                onToggle={() => onToggleLine('STREETCAR')}
              />
              <LayerToggle
                isOn={showBuses}
                onToggle={onToggleBuses}
                icon={<BusFront className="size-4" aria-hidden />}
                label="Buses"
              />
              <LayerToggle
                isOn={showFlights}
                onToggle={onToggleFlights}
                icon={<Plane className="size-4" aria-hidden />}
                label="Flights"
              />
              <LayerToggle
                isOn={show3DBuildings}
                onToggle={onToggle3DBuildings}
                icon={<Building2 className="size-4" aria-hidden />}
                label="3D"
              />
            </div>
            <div role="group" aria-label="Sky theme" className="btn-group mt-1.5 flex">
              {THEME_ORDER.map((id) => {
                const Icon = THEME_ICONS[id];
                const isActive = id === theme;
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => onSelectTheme(id)}
                    className={`flex h-10 min-w-0 flex-1 items-center justify-center gap-1 text-xs font-semibold transition-colors ${
                      isActive ? 'bg-white text-zinc-950' : 'bg-white/10 text-zinc-200 active:bg-white/20'
                    }`}
                  >
                    <Icon
                      className="size-3.5 shrink-0"
                      style={isActive ? undefined : { color: MAP_THEMES[id].accent }}
                      aria-hidden
                    />
                    {MAP_THEMES[id].shortLabel}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="glass flex items-center gap-1 rounded-2xl p-1">
          <div role="group" aria-label="Rail lines" className="btn-group flex rounded-xl bg-white/5">
            {RAIL_DOCK_LINES.map((line) => {
              const { color, shortName } = LINES[line];
              const isOn = visibleLines[line];
              const count = trainCounts[line] ?? 0;
              return (
                <button
                  key={line}
                  type="button"
                  aria-pressed={isOn}
                  aria-label={`${shortName} line, ${count} trains`}
                  onClick={() => onToggleLine(line)}
                  className={`flex h-9 items-center gap-1.5 px-2.5 text-xs font-semibold transition-[color,background-color,filter] pointer-coarse:h-11 ${
                    isOn ? 'text-zinc-50 active:brightness-150' : 'text-zinc-500 active:bg-white/10'
                  }`}
                  style={
                    isOn ? { backgroundColor: `color-mix(in oklab, ${color} 24%, transparent)` } : undefined
                  }
                >
                  <span
                    aria-hidden
                    className="size-2.5 rounded-full"
                    style={{
                      backgroundColor: isOn ? color : 'transparent',
                      boxShadow: isOn ? `0 0 8px ${color}` : 'inset 0 0 0 1.5px currentColor',
                    }}
                  />
                  <span className="font-sign tabular-nums">{count}</span>
                </button>
              );
            })}
          </div>
          <button
            type="button"
            aria-expanded={mobileMenuOpen}
            onClick={() => setMobileMenuOpen((open) => !open)}
            className={`flex h-9 items-center gap-1.5 rounded-xl px-2.5 text-xs font-semibold transition-colors pointer-coarse:h-11 ${
              mobileMenuOpen ? 'bg-white text-zinc-950' : 'bg-white/10 text-zinc-100 active:bg-white/20'
            }`}
          >
            <SlidersHorizontal className="size-3.5" aria-hidden />
            Layers
          </button>
        </div>
      </div>

      {/* Desktop full dock */}
      <div
        role="group"
        aria-label="Map layers"
        className="glass scrollbar-none pointer-events-auto hidden max-w-full items-center gap-1 overflow-x-auto rounded-2xl p-1.5 sm:flex"
      >
        {DOCK_LINES.map((line) => (
          <LineToggle
            key={line}
            line={line}
            isOn={visibleLines[line]}
            trainCount={line === 'STREETCAR' ? undefined : (trainCounts[line] ?? 0)}
            onToggle={() => onToggleLine(line)}
          />
        ))}
        <span aria-hidden className="mx-1 h-6 w-px shrink-0 bg-white/10" />
        <LayerToggle
          isOn={showBuses}
          onToggle={onToggleBuses}
          icon={<BusFront className="size-4" aria-hidden />}
          label="Buses"
        />
        <LayerToggle
          isOn={showFlights}
          onToggle={onToggleFlights}
          icon={<Plane className="size-4" aria-hidden />}
          label="ATL Flights"
        />
        <LayerToggle
          isOn={show3DBuildings}
          onToggle={onToggle3DBuildings}
          icon={<Building2 className="size-4" aria-hidden />}
          label="3D"
        />
        <span aria-hidden className="mx-0.5 h-6 w-px shrink-0 bg-white/10" />
        <button
          type="button"
          onClick={onCycleTheme}
          title={`Switch sky theme to ${MAP_THEMES[nextTheme].label}`}
          aria-label={`Sky theme: ${themeMeta.label}. Click to switch to ${MAP_THEMES[nextTheme].label}`}
          className="flex h-10 shrink-0 items-center gap-2 whitespace-nowrap rounded-xl bg-white/10 px-3.5 text-[15px] font-semibold text-zinc-100 transition-colors hover:bg-white/15"
        >
          <ThemeIcon className="size-4" style={{ color: themeMeta.accent }} aria-hidden />
          {themeMeta.shortLabel}
        </button>
      </div>
    </div>
  );
}

interface LineToggleProps {
  line: TransitLineId;
  isOn: boolean;
  trainCount: number | undefined;
  onToggle: () => void;
}

function LineToggle({ line, isOn, trainCount, onToggle }: LineToggleProps) {
  const { color, shortName } = LINES[line];
  const countText =
    trainCount === undefined ? '' : `, ${trainCount} active ${trainCount === 1 ? 'train' : 'trains'}`;

  return (
    <button
      type="button"
      aria-pressed={isOn}
      aria-label={`${shortName} line${countText}`}
      onClick={onToggle}
      className={`flex h-9 shrink-0 items-center gap-1.5 rounded-xl px-2.5 text-[13px] font-semibold transition-colors sm:h-10 sm:gap-2 sm:px-3.5 sm:text-[15px] ${
        isOn
          ? 'text-zinc-50 hover:brightness-125 active:brightness-150'
          : 'text-zinc-500 hover:bg-white/5 hover:text-zinc-300 active:bg-white/10'
      }`}
      style={isOn ? { backgroundColor: `color-mix(in oklab, ${color} 24%, transparent)` } : undefined}
    >
      <span
        aria-hidden
        className="h-4 w-1.5 rounded-full transition-colors"
        style={{
          backgroundColor: isOn ? color : 'transparent',
          boxShadow: isOn ? `0 0 10px ${color}` : 'inset 0 0 0 1.5px currentColor',
        }}
      />
      {shortName}
      {trainCount !== undefined && (
        <span
          className={`min-w-4 text-center font-sign tabular-nums ${isOn ? 'text-zinc-300' : 'text-zinc-600'}`}
        >
          {trainCount}
        </span>
      )}
    </button>
  );
}

interface LayerToggleProps {
  isOn: boolean;
  onToggle: () => void;
  icon: ReactNode;
  label: string;
}

function LayerToggle({ isOn, onToggle, icon, label }: LayerToggleProps) {
  return (
    <button
      type="button"
      aria-pressed={isOn}
      onClick={onToggle}
      className={`flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 text-[13px] font-semibold transition-colors sm:h-10 sm:gap-2 sm:px-3.5 sm:text-[15px] ${
        isOn
          ? 'bg-white/10 text-zinc-50 hover:bg-white/15 active:bg-white/20'
          : 'text-zinc-500 hover:bg-white/5 hover:text-zinc-300 active:bg-white/10'
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

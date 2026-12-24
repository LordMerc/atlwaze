import { ExternalLink, RefreshCw, Route, Search } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { CAMERA_PRESETS, LINES, STATIONS } from '../data';
import type { TransitFeed } from '../hooks/useTransitFeed';
import type { CameraPreset, StationInfo } from '../shared/types';
import { HeadwayBanner } from './HeadwayBanner';

/* ---------------------------------- Station search ---------------------------------- */

interface StationMatch {
  station: StationInfo;
  /** What the query hit, so a "Mercedes-Benz" search explains why a station came back. */
  context: string;
}

const STATIONS_BY_NAME = [...STATIONS].sort((a, b) => a.name.localeCompare(b.name));

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Matches with or without word breaks, so "belt line" finds "BeltLine". */
function includesText(haystack: string, query: string): boolean {
  const text = normalize(haystack);
  return text.includes(query) || text.replaceAll(' ', '').includes(query.replaceAll(' ', ''));
}

function searchStations(rawQuery: string): StationMatch[] {
  const query = normalize(rawQuery);
  if (!query) {
    return STATIONS_BY_NAME.map((station) => ({ station, context: station.neighborhood }));
  }

  const ranked: (StationMatch & { rank: number })[] = [];
  for (const station of STATIONS_BY_NAME) {
    const landmark = station.landmarks?.find((name) => includesText(name, query));
    const everything = normalize(
      [station.name, station.code, station.neighborhood, ...(station.landmarks ?? [])].join(' '),
    );

    let rank: number;
    if (normalize(station.name).startsWith(query)) rank = 0;
    else if (includesText(station.name, query) || normalize(station.code) === query) rank = 1;
    else if (landmark) rank = 2;
    else if (includesText(station.neighborhood, query)) rank = 3;
    else if (query.split(' ').every((word) => everything.includes(word))) rank = 4;
    else continue;

    ranked.push({ station, rank, context: rank === 2 && landmark ? landmark : station.neighborhood });
  }
  return ranked.sort((a, b) => a.rank - b.rank);
}

interface StationComboboxProps {
  label: string;
  placeholder: string;
  /** Shown while the field is not being edited. */
  selectedName?: string;
  onPick: (stationId: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  /** For fields inside a bottom sheet, where there is no room below. */
  opensUpOnPhones?: boolean;
  /** Anchors the dropdown to the full-width parent bar on phones so it never clips off the right edge. */
  fullBarOnPhones?: boolean;
  className?: string;
}

/** Type-ahead station field, shared by the top bar search and the trip planner. */
export function StationCombobox({
  label,
  placeholder,
  selectedName = '',
  onPick,
  inputRef,
  opensUpOnPhones = false,
  fullBarOnPhones = false,
  className = '',
}: StationComboboxProps) {
  const listId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const localInputRef = useRef<HTMLInputElement>(null);
  const resolvedInputRef = inputRef ?? localInputRef;
  const listRef = useRef<HTMLUListElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const matches = useMemo(() => (isOpen ? searchStations(query) : []), [isOpen, query]);

  useEffect(() => {
    listRef.current?.children[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, isOpen]);

  // Dismiss dropdown and mobile keyboard when tapping outside (including the MapLibre canvas).
  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) {
        setIsOpen(false);
        setQuery('');
        resolvedInputRef.current?.blur();
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    return () => window.removeEventListener('pointerdown', handlePointerDown);
  }, [isOpen, resolvedInputRef]);

  const open = () => {
    if (isOpen) return;
    setQuery('');
    setActiveIndex(0);
    setIsOpen(true);
  };

  const close = () => {
    setIsOpen(false);
    setQuery('');
  };

  const pick = (stationId: string) => {
    close();
    onPick(stationId);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) {
        open();
      } else if (matches.length > 0) {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setActiveIndex((index) => (index + step + matches.length) % matches.length);
      }
    } else if (event.key === 'Enter') {
      const match = matches[activeIndex];
      if (match) {
        event.preventDefault();
        event.currentTarget.blur();
        pick(match.station.id);
      }
    } else if (event.key === 'Escape') {
      // Escape belongs to the open list first, then to the app-level panels.
      event.stopPropagation();
      close();
      event.currentTarget.blur();
    }
  };

  return (
    <div ref={wrapperRef} className={`${fullBarOnPhones ? 'sm:relative' : 'relative'} ${className}`}>
      <input
        ref={resolvedInputRef}
        type="text"
        inputMode="search"
        enterKeyHint="search"
        autoCapitalize="off"
        role="combobox"
        aria-label={label}
        aria-expanded={isOpen}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={isOpen && matches.length > 0 ? `${listId}-${activeIndex}` : undefined}
        autoComplete="off"
        spellCheck={false}
        placeholder={isOpen && selectedName ? selectedName : placeholder}
        value={isOpen ? query : selectedName}
        onFocus={open}
        onClick={open}
        onBlur={close}
        onChange={(event) => {
          setIsOpen(true);
          setQuery(event.target.value);
          setActiveIndex(0);
        }}
        onKeyDown={handleKeyDown}
        className="h-10 w-full truncate bg-transparent text-base font-medium text-zinc-100 outline-none placeholder:text-zinc-400 sm:text-[15px]"
      />
      {isOpen && (
        <div
          className={`glass-menu animate-drop absolute left-0 top-full z-50 mt-2 overflow-hidden rounded-xl ${
            fullBarOnPhones
              ? 'max-sm:inset-x-0 max-sm:w-auto max-sm:min-w-0 sm:w-full sm:min-w-72'
              : 'w-full min-w-72'
          } ${opensUpOnPhones ? 'max-md:bottom-full max-md:top-auto max-md:mb-2 max-md:mt-0' : ''}`}
        >
          {matches.length === 0 && (
            <p className="px-3 py-4 text-sm text-zinc-400">
              No station matches “{query.trim()}”. Try a neighborhood or a landmark.
            </p>
          )}
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label="Stations"
            className={`max-h-[min(20rem,45dvh)] overflow-y-auto overscroll-contain ${opensUpOnPhones ? 'max-md:max-h-[25dvh]' : ''}`}
          >
            {matches.map(({ station, context }, index) => (
              <li
                key={station.id}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === activeIndex}
                // Keep focus in the input so blur does not close the list before the click lands.
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setActiveIndex(index)}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  resolvedInputRef.current?.blur();
                  pick(station.id);
                }}
                className={`flex cursor-pointer items-center gap-3 px-3 py-2.5 ${
                  index === activeIndex ? 'bg-white/10' : ''
                }`}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] font-semibold text-zinc-100">{station.name}</span>
                  <span className="block truncate text-[13px] text-zinc-400">{context}</span>
                </span>
                <span className="flex gap-1" aria-hidden>
                  {station.lines.map((line) => (
                    <span
                      key={line}
                      className="h-4 w-1.5 rounded-full"
                      style={{ backgroundColor: LINES[line].color }}
                    />
                  ))}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/* ---------------------------------- Live status ---------------------------------- */

const STATUS_STYLES = {
  live: { label: 'LIVE RAIL', text: 'text-emerald-300', dot: 'bg-emerald-400', pulses: true },
  simulated: { label: 'SIM RAIL', text: 'text-amber-300', dot: 'bg-amber-400', pulses: true },
  connecting: { label: 'CONNECTING', text: 'text-zinc-300', dot: 'bg-zinc-400', pulses: true },
  offline: { label: 'OFFLINE', text: 'text-rose-300', dot: 'bg-rose-400', pulses: false },
} as const;

const REFRESH_COOLDOWN_SECONDS = 5;

function BrandStatus({
  feed,
  showBuses,
  onOpenChange,
}: {
  feed: TransitFeed;
  showBuses: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const popoverId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [isHovered, setIsHovered] = useState(false);
  const [isPinned, setIsPinned] = useState(false);
  // Kept here rather than in the popover, so closing and reopening it does not reset the cooldown.
  const [cooldown, setCooldown] = useState(0);
  const isOpen = isHovered || isPinned;
  const isCoolingDown = cooldown > 0;

  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  const status = feed.error !== null ? 'offline' : (feed.railSource ?? 'connecting');
  const style = STATUS_STYLES[status];

  useEffect(() => {
    if (cooldown === 0) return;
    const timer = window.setTimeout(() => setCooldown(cooldown - 1), 1_000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const refresh = () => {
    if (isCoolingDown) return;
    setCooldown(REFRESH_COOLDOWN_SECONDS);
    feed.refresh();
  };

  useEffect(() => {
    if (!isPinned) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrapperRef.current?.contains(event.target)) setIsPinned(false);
    };
    window.addEventListener('pointerdown', handlePointerDown);
    return () => window.removeEventListener('pointerdown', handlePointerDown);
  }, [isPinned]);

  return (
    <div
      ref={wrapperRef}
      className="relative"
      onPointerEnter={(event) => event.pointerType === 'mouse' && setIsHovered(true)}
      onPointerLeave={() => setIsHovered(false)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !isOpen) return;
        event.stopPropagation();
        setIsPinned(false);
        setIsHovered(false);
      }}
    >
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls={popoverId}
        aria-label={`ATLWAZE, ${style.label.toLowerCase()}. Show feed details`}
        onClick={() => setIsPinned((pinned) => !pinned)}
        className="flex h-10 shrink-0 items-center gap-2.5 rounded-xl pl-1.5 pr-2.5 transition-colors hover:bg-white/5 active:bg-white/10"
      >
        <BrandMark />
        <span className="hidden font-sign text-xl font-bold tracking-wide text-white sm:block">
          ATLWAZE
        </span>
        <span className={`flex items-center gap-1.5 font-sign text-[13px] font-bold tracking-wide ${style.text}`}>
          <span className="relative flex size-2">
            {style.pulses && (
              <span className={`absolute inset-0 animate-ping rounded-full opacity-60 ${style.dot}`} />
            )}
            <span className={`relative size-2 rounded-full ${style.dot}`} />
          </span>
          {/* Phones show only the dot, except when trains are down: that must not be missed. */}
          <span className={feed.isRailOffline ? '' : 'hidden sm:block'}>{style.label}</span>
        </span>
      </button>

      {isOpen && (
        // Top padding bridges the gap, so the pointer can travel into the popover.
        <div id={popoverId} className="absolute left-0 top-full z-50 pt-2">
          <div className="glass-menu animate-drop w-80 max-w-[calc(100vw-2rem)] rounded-2xl p-4 text-sm">
            <div className="grid grid-cols-2 gap-4">
              <FeedCount
                count={feed.trains.length}
                noun="trains"
                detail={feed.railSource === 'live' ? 'Live from MARTA' : 'Simulated'}
              />
              <FeedCount
                count={showBuses ? feed.buses.length : null}
                noun="buses"
                detail={
                  !showBuses ? 'Layer is off' : feed.busSource === 'live' ? 'Live from MARTA' : 'Simulated'
                }
              />
            </div>

            <div className="mt-4 border-t border-white/10 pt-3 leading-relaxed text-zinc-300">
              {status === 'offline' && <OfflineHelp error={feed.error} />}
              {status === 'connecting' && <p>Connecting to the transit feed…</p>}
              {status === 'live' && <p>{feed.railNotice ?? 'Trains are placed from MARTA’s real-time rail feed.'}</p>}
              {status === 'simulated' && <ApiKeyHelp notice={feed.railNotice} />}
            </div>

            <button
              type="button"
              // Not `disabled`: that drops keyboard focus, and Escape would stop closing the popover.
              aria-disabled={isCoolingDown}
              onClick={refresh}
              className={`mt-3 flex h-9 w-full items-center justify-center gap-2 rounded-lg font-semibold tabular-nums transition-colors ${
                isCoolingDown
                  ? 'cursor-not-allowed bg-white/5 text-zinc-400'
                  : 'bg-white/10 text-zinc-100 hover:bg-white/15 active:bg-white/20'
              }`}
            >
              <RefreshCw
                className={`size-3.5 ${isCoolingDown ? 'animate-spin motion-reduce:animate-none' : ''}`}
                aria-hidden
              />
              {isCoolingDown ? `Refreshed (${cooldown}s)` : 'Refresh now'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function FeedCount({ count, noun, detail }: { count: number | null; noun: string; detail: string }) {
  return (
    <div>
      <p className="flex items-baseline gap-1.5">
        <span className="font-sign text-2xl font-bold leading-none tabular-nums text-white">{count ?? '–'}</span>
        <span className="font-medium text-zinc-300">{noun}</span>
      </p>
      <p className="mt-1 text-xs text-zinc-400">{detail}</p>
    </div>
  );
}

function OfflineHelp({ error }: { error: string | null }) {
  return (
    <>
      <p>The transit feed stopped answering. The map shows the last positions received and keeps retrying.</p>
      <p className="mt-2 break-words text-xs text-zinc-400">{error}</p>
    </>
  );
}

function ApiKeyHelp({ notice }: { notice: string | null }) {
  return (
    <>
      <p>{notice ?? 'Train positions are simulated. Add a free MARTA key to see real trains.'}</p>
      <ol className="mt-2 list-decimal space-y-1.5 pl-4 marker:text-zinc-500">
        <li>
          <a
            href="https://developerservices.itsmarta.com/"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 font-semibold text-amber-300 hover:text-amber-200"
          >
            Request a key from MARTA
            <ExternalLink className="size-3" aria-hidden />
          </a>
        </li>
        <li>
          Add it to <code className="text-zinc-100">.env</code>
          <code className="mt-1 block select-all rounded-md bg-black/50 px-2 py-1.5 text-xs text-zinc-100">
            MARTA_API_KEY=your_key
          </code>
        </li>
        <li>Restart the dev server</li>
      </ol>
    </>
  );
}

/** MARTA's rail cross: Red and Gold run north-south, Blue and Green east-west, meeting at Five Points. */
function BrandMark() {
  const strokes = { fill: 'none', strokeWidth: 2.6, strokeLinecap: 'round' } as const;
  return (
    <svg viewBox="0 0 28 28" className="size-7 shrink-0" aria-hidden>
      <path d="M12.4 3 V25" stroke={LINES.RED.color} {...strokes} />
      <path d="M15.6 3 V25" stroke={LINES.GOLD.color} {...strokes} />
      <path d="M3 12.4 H25" stroke={LINES.BLUE.color} {...strokes} />
      <path d="M3 15.6 H25" stroke={LINES.GREEN.color} {...strokes} />
      <circle cx="14" cy="14" r="4.6" fill="#fff" stroke="#09090b" strokeWidth="2" />
    </svg>
  );
}

/* ---------------------------------- Top bar ---------------------------------- */

interface TopBarProps {
  feed: TransitFeed;
  showBuses: boolean;
  isPlannerOpen: boolean;
  /** True while a right-side panel is open, so the camera views scroll instead of running under it. */
  isPanelOpen: boolean;
  hasRoute: boolean;
  onPickStation: (stationId: string) => void;
  onFocusTrain: (trainId: string) => void;
  onTogglePlanner: () => void;
  onPickPreset: (preset: CameraPreset) => void;
}

export function TopBar({
  feed,
  showBuses,
  isPlannerOpen,
  isPanelOpen,
  hasRoute,
  onPickStation,
  onFocusTrain,
  onTogglePlanner,
  onPickPreset,
}: TopBarProps) {
  const searchRef = useRef<HTMLInputElement>(null);
  const [brandOpen, setBrandOpen] = useState(false);
  const [headwayPanelHost, setHeadwayPanelHost] = useState<HTMLDivElement | null>(null);

  // "/" jumps to search from anywhere on the map.
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.target instanceof HTMLInputElement) return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  return (
    <header className="pointer-events-none fixed inset-x-3 top-[calc(0.75rem+env(safe-area-inset-top))] z-40 flex flex-col items-start gap-2 sm:left-4 sm:right-auto sm:top-4">
      {/* Raised, so its menus open over the camera views and headways panel below. */}
      <div className="glass pointer-events-auto relative z-30 flex w-full items-center gap-1 rounded-2xl p-1.5 sm:w-auto">
        <BrandStatus feed={feed} showBuses={showBuses} onOpenChange={setBrandOpen} />
        <span aria-hidden className="h-6 w-px shrink-0 bg-white/10" />
        <div className="flex min-w-0 flex-1 items-center gap-2 pl-2 sm:w-60 sm:flex-none">
          <Search
            className="size-4 shrink-0 text-zinc-400"
            aria-hidden
            onClick={() => searchRef.current?.focus()}
          />
          <StationCombobox
            label="Search stations, neighborhoods and landmarks"
            placeholder="Find a station or landmark"
            onPick={onPickStation}
            inputRef={searchRef}
            fullBarOnPhones
            className="min-w-0 flex-1"
          />
        </div>
        <button
          type="button"
          aria-pressed={isPlannerOpen}
          aria-label="Plan trip"
          onClick={onTogglePlanner}
          className={`relative flex h-10 shrink-0 items-center gap-2 rounded-xl px-3.5 text-[15px] font-semibold transition-colors ${
            isPlannerOpen
              ? 'bg-white text-zinc-950 hover:bg-zinc-200 active:bg-zinc-300'
              : 'bg-white/10 text-white hover:bg-white/15 active:bg-white/20'
          }`}
        >
          <Route className="size-4" aria-hidden />
          <span className="hidden sm:block">Plan Trip</span>
          {hasRoute && !isPlannerOpen && (
            <span className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full border-2 border-zinc-950 bg-amber-300">
              <span className="sr-only">Route on map</span>
            </span>
          )}
        </button>
      </div>

      <nav
        aria-label="Camera views"
        className={`scrollbar-none pointer-events-auto max-w-full items-center gap-1.5 overflow-x-auto rounded-full pr-6 [mask-image:linear-gradient(to_right,black_88%,transparent)] sm:pr-0 sm:[mask-image:none] ${
          isPanelOpen || isPlannerOpen ? 'hidden md:flex' : 'flex'
        } ${isPanelOpen ? 'lg:max-w-[calc(100vw-408px)]' : ''}`}
      >
        <HeadwayBanner
          trains={feed.trains}
          suppressed={isPlannerOpen}
          shiftDown={brandOpen}
          panelHost={headwayPanelHost}
          onFocusTrain={onFocusTrain}
        />
        <ul className="flex gap-1.5">
          {CAMERA_PRESETS.map((preset) => (
            <li key={preset.id}>
              <button
                type="button"
                onClick={() => onPickPreset(preset)}
                className="h-9 whitespace-nowrap rounded-full border border-white/10 bg-zinc-950/80 px-3.5 text-sm font-medium text-zinc-200 backdrop-blur-xl transition-colors hover:border-white/25 hover:text-white active:bg-zinc-800 pointer-coarse:h-10 pointer-coarse:px-4"
              >
                {preset.label}
              </button>
            </li>
          ))}
        </ul>
      </nav>
      {/* The headways panel is drawn here, outside the chip row and its fade. Hidden with the row. */}
      <div
        ref={setHeadwayPanelHost}
        className={isPanelOpen || isPlannerOpen ? 'hidden md:contents' : 'contents'}
      />
    </header>
  );
}

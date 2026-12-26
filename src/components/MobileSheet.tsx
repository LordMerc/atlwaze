import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { reportSheetHeight } from '../sheetInset';

export interface MobileSheetProps {
  /** Desktop side. The trip planner sits on the left, everything else on the right. */
  side?: 'left' | 'right';
  label: string;
  onClose: () => void;
  /** Fixed content above the scrollable body, e.g. the trip planner's station fields. */
  header?: ReactNode;
  /** Pinned below the scrollable body, e.g. the chase cam button. */
  footer?: ReactNode;
  /** Keeps the sheet above the on-screen keyboard. */
  liftForKeyboard?: boolean;
  children: ReactNode;
}

/**
 * Snap heights are ceilings: a card shorter than its snap height stays as short as its content.
 * The 20rem floor keeps a vehicle's speed in view on short phones.
 */
const COMPACT_HEIGHT = 'max(44dvh, min(20rem, 64dvh)) + env(safe-area-inset-bottom)';
const EXPANDED_HEIGHT = '78dvh + env(safe-area-inset-bottom)';
/** While typing, leaves room above the sheet for the station list, which opens upward (25dvh tall). */
const KEYBOARD_HEIGHT = '75dvh - var(--kb, 0px) + 3.5rem';

const DRAG_SLOP_PX = 4;
const EXPAND_DISTANCE_PX = 45;
const COLLAPSE_DISTANCE_PX = 65;
const FLICK_PX_PER_MS = 0.45;
/** A finger that rests this long before lifting is not flicking. */
const FLICK_STALE_MS = 80;
const OVERDRAG_RESISTANCE = 0.2;
const SETTLE_MS = 200;

const DESKTOP_CLASS = {
  right:
    'md:right-4 md:max-h-[calc(100dvh-264px-env(safe-area-inset-bottom))] md:animate-panel-right lg:top-4 lg:max-h-[calc(100dvh-7.5rem)]',
  left: 'md:left-4 md:max-h-[calc(100dvh-264px-env(safe-area-inset-bottom))] lg:max-h-[calc(100dvh-220px)] md:animate-panel-left',
} as const;

interface Drag {
  pointerId: number;
  startY: number;
  lastY: number;
  lastTime: number;
  /** Downward speed in px/ms. */
  velocity: number;
  /** Null until the finger has moved far enough to count as a drag. */
  sheet: Snaps | null;
}

interface Snaps {
  /** How much of the sheet was showing when it was grabbed. */
  visible: number;
  compact: number;
  expanded: number;
}

const canExpand = ({ compact, expanded }: Snaps) => expanded > compact + 1;

const PHONE_QUERY = '(width < 48rem)';

/** Tells the rest of the HUD how much of the screen this sheet covers. Nothing, from `md` up. */
function reportHeight(sheet: HTMLElement, height = sheet.offsetHeight) {
  reportSheetHeight(sheet, window.matchMedia(PHONE_QUERY).matches ? height : 0);
}

/** Sheets on screen. When one replaces another, the new one appears in place instead of sliding in again. */
let mountedSheets = 0;

const SheetDismissContext = createContext<(() => void) | null>(null);

/** Closes the surrounding sheet, sliding it away on phones. Null outside a sheet. */
export function useSheetDismiss(): (() => void) | null {
  return useContext(SheetDismissContext);
}

/** Swipeable bottom sheet on phones, floating glass card from `md` up. */
export function MobileSheet({
  side = 'right',
  label,
  onClose,
  header,
  footer,
  liftForKeyboard = false,
  children,
}: MobileSheetProps) {
  const sheetRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const didDragRef = useRef(false);
  const isClosingRef = useRef(false);
  /** True from a grab until the sheet has settled. Its height is reported once, where it lands. */
  const isMovingRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);
  const [isExpanded, setIsExpanded] = useState(false);
  const [slidesIn] = useState(() => mountedSheets === 0);

  const fitHeight = (height: string) =>
    liftForKeyboard ? `min(${height}, ${KEYBOARD_HEIGHT})` : `calc(${height})`;

  useEffect(() => {
    mountedSheets += 1;
    return () => {
      mountedSheets -= 1;
      window.clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    const report = () => {
      if (!isClosingRef.current && !isMovingRef.current) reportHeight(sheet);
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(sheet);
    const phone = window.matchMedia(PHONE_QUERY);
    phone.addEventListener('change', report);
    return () => {
      observer.disconnect();
      phone.removeEventListener('change', report);
      reportSheetHeight(sheet, null);
    };
  }, []);

  // Drags write straight to the element, so following the finger never waits on a React render.

  /** Stops any motion where it is, measures both snap heights, and hands the height to inline styles. */
  const grab = (sheet: HTMLElement): Snaps => {
    window.clearTimeout(timerRef.current);
    isMovingRef.current = true;
    const offset = new DOMMatrixReadOnly(getComputedStyle(sheet).transform).m42;
    const height = sheet.offsetHeight;
    const scrollTop = bodyRef.current?.scrollTop ?? 0;

    sheet.style.transition = 'none';
    const measure = (maxHeight: string) => {
      sheet.style.height = 'auto';
      sheet.style.maxHeight = maxHeight;
      return sheet.offsetHeight;
    };
    const compact = measure(fitHeight(COMPACT_HEIGHT));
    const expanded = measure(fitHeight(EXPANDED_HEIGHT));

    sheet.style.maxHeight = 'none';
    sheet.style.height = `${height}px`;
    // Measuring at full height can clamp the scroll position.
    if (bodyRef.current) bodyRef.current.scrollTop = scrollTop;
    return { visible: height - offset, compact, expanded };
  };

  /** Glides to a snap height, then hands the height back to the stylesheet so content can resize it. */
  const settle = (sheet: HTMLElement, snaps: Snaps, expand: boolean) => {
    void sheet.offsetHeight; // Commits the current position as the start of the transition.
    sheet.style.transition = `height ${SETTLE_MS}ms ease-out, transform ${SETTLE_MS}ms ease-out`;
    sheet.style.height = `${expand ? snaps.expanded : snaps.compact}px`;
    sheet.style.transform = 'translateY(0px)';
    setIsExpanded(expand);
    reportHeight(sheet, expand ? snaps.expanded : snaps.compact);
    timerRef.current = window.setTimeout(() => {
      for (const property of ['transition', 'height', 'max-height', 'transform']) {
        sheet.style.removeProperty(property);
      }
      isMovingRef.current = false;
      reportHeight(sheet);
    }, SETTLE_MS + 20);
  };

  const dismiss = useCallback(() => {
    const sheet = sheetRef.current;
    if (!sheet || window.matchMedia('(width >= 48rem)').matches) {
      onClose();
      return;
    }
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    window.clearTimeout(timerRef.current);
    void sheet.offsetHeight;
    sheet.style.pointerEvents = 'none';
    sheet.style.transition = `transform ${SETTLE_MS}ms ease-out`;
    sheet.style.transform = 'translateY(100%)';
    // Already out of the way as far as the rest of the HUD is concerned.
    reportSheetHeight(sheet, 0);
    timerRef.current = window.setTimeout(onClose, SETTLE_MS);
  }, [onClose]);

  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (dragRef.current || isClosingRef.current || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    didDragRef.current = false;
    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      lastY: event.clientY,
      lastTime: event.timeStamp,
      velocity: 0,
      sheet: null,
    };
  };

  const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    const sheet = sheetRef.current;
    if (!drag || !sheet || event.pointerId !== drag.pointerId) return;

    const elapsed = event.timeStamp - drag.lastTime;
    if (elapsed > 0) {
      drag.velocity = 0.3 * drag.velocity + 0.7 * ((event.clientY - drag.lastY) / elapsed);
      drag.lastY = event.clientY;
      drag.lastTime = event.timeStamp;
    }

    const distance = event.clientY - drag.startY;
    if (!drag.sheet) {
      if (Math.abs(distance) < DRAG_SLOP_PX) return;
      didDragRef.current = true;
      drag.sheet = grab(sheet);
    }

    // Between the snap heights the sheet resizes, so its footer stays put. Below compact it slides away.
    const { visible: startVisible, compact, expanded } = drag.sheet;
    const visible = startVisible - distance;
    const height =
      visible > expanded
        ? expanded + (visible - expanded) * OVERDRAG_RESISTANCE
        : Math.max(visible, compact);
    sheet.style.height = `${height}px`;
    sheet.style.transform = `translateY(${Math.max(0, compact - visible)}px)`;
  };

  const handlePointerEnd = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    const sheet = sheetRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    if (!sheet || !drag.sheet) return;

    const wasExpanded = isExpanded && canExpand(drag.sheet);
    if (event.type === 'pointercancel') {
      settle(sheet, drag.sheet, wasExpanded);
      return;
    }

    const distance = event.clientY - drag.startY;
    const velocity = event.timeStamp - drag.lastTime > FLICK_STALE_MS ? 0 : drag.velocity;
    // A flick beats distance, so a last-moment change of direction is honored.
    const flick = Math.abs(velocity) > FLICK_PX_PER_MS ? Math.sign(velocity) : 0;
    const isUp = flick < 0 || (flick === 0 && distance < -EXPAND_DISTANCE_PX);
    const isDown = flick > 0 || (flick === 0 && distance > COLLAPSE_DISTANCE_PX);

    if (isDown && !wasExpanded) dismiss();
    else settle(sheet, drag.sheet, isUp ? canExpand(drag.sheet) : wasExpanded && !isDown);
  };

  const handleToggle = (event: MouseEvent<HTMLButtonElement>) => {
    const sheet = sheetRef.current;
    // A mouse drag ends in a click. Keyboard clicks have no detail count and always toggle.
    if (!sheet || isClosingRef.current || (event.detail !== 0 && didDragRef.current)) return;
    const snaps = grab(sheet);
    settle(sheet, snaps, !isExpanded && canExpand(snaps));
  };

  return (
    <aside
      ref={sheetRef}
      aria-label={label}
      style={
        { '--sheet-max': fitHeight(isExpanded ? EXPANDED_HEIGHT : COMPACT_HEIGHT) } as CSSProperties
      }
      className={`glass fixed inset-x-0 z-30 flex flex-col overscroll-contain rounded-t-3xl pb-[env(safe-area-inset-bottom)] max-md:max-h-(--sheet-max) max-md:border-x-0 max-md:border-b-0 max-md:transition-transform max-md:duration-300 max-md:ease-[cubic-bezier(0.32,0.72,0,1)] md:inset-x-auto md:bottom-auto md:top-[124px] md:w-[360px] md:rounded-2xl md:pb-0 ${
        liftForKeyboard ? 'bottom-[var(--kb,0px)]' : 'bottom-0'
      } ${slidesIn ? 'max-md:starting:translate-y-full' : ''} ${DESKTOP_CLASS[side]}`}
    >
      <SheetDismissContext value={dismiss}>
        <button
          type="button"
          aria-label={isExpanded ? 'Shrink panel' : 'Expand panel'}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          onClick={handleToggle}
          className="group grid h-8 w-full shrink-0 cursor-grab touch-none select-none place-items-center rounded-t-3xl active:cursor-grabbing md:hidden"
        >
          <span
            aria-hidden
            className="h-1 w-10 rounded-full bg-white/25 transition-colors group-active:bg-white/50"
          />
        </button>
        {/* Outside the scroll area, so menus that open from the header are not clipped. */}
        {header && <div className="relative z-10 shrink-0">{header}</div>}
        <div ref={bodyRef} className="min-h-0 grow overflow-y-auto overscroll-contain">
          {children}
        </div>
        {footer && <div className="shrink-0">{footer}</div>}
      </SheetDismissContext>
    </aside>
  );
}

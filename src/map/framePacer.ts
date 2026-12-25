import type { Map as MapLibreMap, MercatorCoordinate } from 'maplibre-gl';
import type { Matrix4 } from 'three';

/** Zoom from which vehicles cross enough pixels per second for 30 fps to look uneven. */
const CLOSE_ZOOM = 15;
const CALM_INTERVAL_MS = 1000 / 30;
const SMOOTH_INTERVAL_MS = 1000 / 60;
/** Displays rarely tick at an exact multiple of the interval, so a frame may come this early. */
const EARLY_MS = 4;

/** Slower than any display mode (24 Hz) or battery-saver cap, so it can only mean overload. */
const SLOW_FRAME_MS = 55;
/** A longer gap is a hidden tab or a one-off stall, not the frame rate. */
const STALL_MS = 500;
const SLOW_WINDOW_FRAMES = 60;
/** The first tiles, shaders and models always stutter; judge the steady state after them. */
const SETTLE_MS = 6000;

const INPUT_EVENTS = ['pointerdown', 'pointermove', 'touchmove', 'wheel', 'keydown'] as const;

export interface FramePacerOptions {
  /** Whether the camera is riding along, which needs a smooth frame rate at any zoom. */
  isFollowing?: () => boolean;
  /** Most frames have been slow for a while. Called again only after another settling period. */
  onOverload?: () => void;
}

/** How long after a touch, drag or wheel notch repaints stay immediate, so gestures never lag. */
const INPUT_HOLD_MS = 250;

/**
 * One frame clock for everything that animates on the map. Each repaint redraws the whole map, so
 * layers that asked for one on every display refresh kept the GPU busy at 120+ fps for motion of a
 * few pixels a second. Here they all step, and so repaint, on the same few frames.
 *
 * It also takes over the map's `triggerRepaint`. MapLibre asks for another frame whenever it draws
 * one within a label fade of the last label placement, so with vehicles always moving it would
 * otherwise repaint nonstop by itself. A moving camera is exempt and always gets every frame.
 */
export class FramePacer {
  private timestamp = -1;
  private due = false;
  private lastStep = 0;
  private measureFrom = 0;
  private frames = 0;
  private slowFrames = 0;
  private lastInputAt = -Infinity;
  /** 0 unless a repaint is waiting for its turn. */
  private frameHandle = 0;
  /** Repaints on the next display frame, whatever the pace. */
  readonly repaint: () => void;

  constructor(
    private readonly map: MapLibreMap,
    private readonly options: FramePacerOptions = {},
  ) {
    this.repaint = map.triggerRepaint.bind(map);
    map.triggerRepaint = () => {
      if (map.isMoving() || performance.now() - this.lastInputAt < INPUT_HOLD_MS) this.repaint();
      else this.frameHandle ||= requestAnimationFrame(this.tick);
    };
    // `jumpTo` moves the camera without the map ever counting as moving.
    map.on('move', this.repaint);
    const container = map.getContainer();
    for (const type of INPUT_EVENTS) {
      container.addEventListener(type, this.onInput, { capture: true, passive: true });
    }
    map.once('remove', () => {
      cancelAnimationFrame(this.frameHandle);
      for (const type of INPUT_EVENTS) {
        container.removeEventListener(type, this.onInput, { capture: true });
      }
    });
  }

  private readonly onInput = (event: Event): void => {
    // A mouse only hovering over the map does not move it.
    if (event.type === 'pointermove' && (event as PointerEvent).buttons === 0) return;
    this.lastInputAt = performance.now();
  };

  private readonly tick = (timestamp: number): void => {
    this.frameHandle = 0;
    if (this.isDue(timestamp)) this.repaint();
    else this.frameHandle = requestAnimationFrame(this.tick);
  };

  /** Whether layers should step on this frame. Same answer for every caller in one frame. */
  isDue(timestamp: number): boolean {
    if (timestamp === this.timestamp) return this.due;
    this.watchLoad(timestamp, timestamp - this.timestamp);
    this.timestamp = timestamp;
    const smooth = this.options.isFollowing?.() || this.map.getZoom() >= CLOSE_ZOOM;
    const interval = smooth ? SMOOTH_INTERVAL_MS : CALM_INTERVAL_MS;
    this.due = timestamp - this.lastStep >= interval - EARLY_MS;
    if (this.due) this.lastStep = timestamp;
    return this.due;
  }

  private watchLoad(timestamp: number, gap: number): void {
    if (gap > STALL_MS) {
      this.measureFrom = timestamp + SETTLE_MS;
      this.frames = 0;
      this.slowFrames = 0;
    }
    if (timestamp < this.measureFrom) return;
    this.frames++;
    if (gap > SLOW_FRAME_MS) this.slowFrames++;
    if (this.frames < SLOW_WINDOW_FRAMES) return;
    const overloaded = this.slowFrames > this.frames / 2;
    this.frames = 0;
    this.slowFrames = 0;
    if (!overloaded) return;
    this.measureFrom = timestamp + SETTLE_MS;
    this.options.onOverload?.();
  }
}

/**
 * Whether something at this spot could show on screen, given the last frame's camera. `marginPx`
 * is how far the thing reaches from the spot.
 */
export function isNearScreen(
  map: MapLibreMap,
  viewProjection: Matrix4,
  { x, y, z }: MercatorCoordinate,
  marginPx: number,
): boolean {
  const e = viewProjection.elements;
  const w = e[3] * x + e[7] * y + e[11] * z + e[15];
  if (w <= 0) return false;
  const { clientWidth, clientHeight } = map.getCanvas();
  const clipX = Math.abs(e[0] * x + e[4] * y + e[8] * z + e[12]);
  const clipY = Math.abs(e[1] * x + e[5] * y + e[9] * z + e[13]);
  return (
    clipX <= w * (1 + (2 * marginPx) / clientWidth) &&
    clipY <= w * (1 + (2 * marginPx) / clientHeight)
  );
}

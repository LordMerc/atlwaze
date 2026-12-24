import { useSyncExternalStore } from 'react';

/**
 * How far phone bottom sheets reach up from the bottom of the screen, in CSS pixels. Zero when no
 * sheet is open, and from `md` up, where panels float beside the map instead of covering its lower
 * part. Mirrored in the `--sheet-h` custom property for stylesheets.
 */
const heights = new Map<HTMLElement, number>();
const listeners = new Set<() => void>();
let inset = 0;
let isFlushQueued = false;

function flush() {
  isFlushQueued = false;
  const next = Math.max(0, ...heights.values());
  if (next === inset) return;
  inset = next;
  document.documentElement.style.setProperty('--sheet-h', `${next}px`);
  for (const listener of listeners) listener();
}

/** Reports how much of the screen one sheet covers. Pass null when it unmounts. */
export function reportSheetHeight(sheet: HTMLElement, height: number | null): void {
  if (height === null) heights.delete(sheet);
  else heights.set(sheet, Math.round(height));
  // Deferred, so one sheet replacing another never reads as "no sheet" in between.
  if (isFlushQueued) return;
  isFlushQueued = true;
  queueMicrotask(flush);
}

export function getSheetInset(): number {
  return inset;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSheetInset(): number {
  return useSyncExternalStore(subscribe, getSheetInset);
}

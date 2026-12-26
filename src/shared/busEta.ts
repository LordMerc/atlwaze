import { toServerTime } from './serverClock';
import type { BusNextStop } from './types';

/** A prediction this close counts as arriving. */
const ARRIVING_WITHIN_S = 45;

/**
 * Highway speed. The server drops arrival times that would take a faster bus, and the map moves a bus
 * due at its stop at up to this speed, so one that is due can always be drawn there.
 */
export const MAX_BUS_SPEED_MPS = 30;

/** Seconds left until a bus is due at its next stop. `nowMs` is this device's clock. */
export function busEtaSeconds(stop: BusNextStop, nowMs: number): number | undefined {
  if (!stop.arrivalTime) return stop.etaSeconds;
  return Math.max(0, Math.round((Date.parse(stop.arrivalTime) - toServerTime(nowMs)) / 1000));
}

export function formatBusEta(etaSeconds: number): string {
  if (etaSeconds <= ARRIVING_WITHIN_S) return 'Arriving';
  return `${Math.max(1, Math.round(etaSeconds / 60))} min`;
}

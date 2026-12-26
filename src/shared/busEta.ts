import type { BusNextStop } from './types';

/** A prediction this close counts as arriving, once the bus is near its stop. */
const ARRIVING_WITHIN_S = 45;
/** About a city block. A bus farther from its stop than this is never called "Arriving". */
const ARRIVING_WITHIN_M = 150;

/** Seconds left until a bus is due at its next stop, counted down between reports. */
export function busEtaSeconds(stop: BusNextStop, nowMs: number): number | undefined {
  if (!stop.arrivalTime) return stop.etaSeconds;
  return Math.max(0, Math.round((Date.parse(stop.arrivalTime) - nowMs) / 1000));
}

/**
 * What to say about a bus's next stop. `metersToStop` is measured from where the map draws the bus,
 * which trails its last report while it glides there, so the words match what the rider sees.
 */
export function formatBusEta(etaSeconds: number, metersToStop: number): string {
  if (etaSeconds <= ARRIVING_WITHIN_S && metersToStop <= ARRIVING_WITHIN_M) return 'Arriving';
  return `${Math.max(1, Math.round(etaSeconds / 60))} min`;
}

/**
 * Carries the server's time in epoch ms. The standard Date header will not do: some CDNs keep the
 * original one on a cached response and others send their own.
 */
export const SERVER_TIME_HEADER = 'X-Server-Time';

/**
 * Clocks this close agree. It covers a cached response whose Age got lost on the way, which would
 * otherwise shift a clock that is right.
 */
const TOLERANCE_MS = 30_000;

let offsetMs = 0;

/** Notes how far this device's clock is off, going by a response that has just arrived. */
export function syncServerClock(headers: Headers): void {
  const sentAt = Number(headers.get(SERVER_TIME_HEADER));
  if (!(sentAt > 0)) return;
  // A response from a cache keeps the time it was first sent, and says how long ago that was.
  const ageMs = (Number(headers.get('age')) || 0) * 1_000;
  const offset = sentAt + ageMs - Date.now();
  offsetMs = Math.abs(offset) > TOLERANCE_MS ? offset : 0;
}

/** Epoch ms as the feeds count it, also on a device whose clock is wrong. */
export function toServerTime(deviceMs: number): number {
  return deviceMs + offsetMs;
}

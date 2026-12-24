export type LngLatTuple = [number, number];

export interface TrackSample {
  lng: number;
  lat: number;
  /** Degrees clockwise from north (0..360), pointing along increasing progress. */
  bearing: number;
}

/** A polyline with pre-computed cumulative lengths, so per-frame sampling is cheap. */
export interface MeasuredPolyline {
  coords: LngLatTuple[];
  /** cumulative[i] = meters from the start of the polyline to coords[i]. */
  cumulative: number[];
  length: number;
}

const EARTH_RADIUS_M = 6_371_008.8;
const DEG = Math.PI / 180;

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Frame-rate independent smoothing factor for `current += (target - current) * factor`. */
export function dampFactor(ratePerSecond: number, dtSeconds: number): number {
  return 1 - Math.exp(-ratePerSecond * dtSeconds);
}

export function normalizeBearing(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** Interpolates between two bearings along the shortest arc. */
export function lerpAngle(from: number, to: number, t: number): number {
  const delta = ((((to - from) % 360) + 540) % 360) - 180;
  return normalizeBearing(from + delta * t);
}

export function haversineMeters(a: LngLatTuple, b: LngLatTuple): number {
  const dLat = (b[1] - a[1]) * DEG;
  const dLng = (b[0] - a[0]) * DEG;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a[1] * DEG) * Math.cos(b[1] * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingBetween(a: LngLatTuple, b: LngLatTuple): number {
  const lat1 = a[1] * DEG;
  const lat2 = b[1] * DEG;
  const dLng = (b[0] - a[0]) * DEG;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return normalizeBearing(Math.atan2(y, x) / DEG);
}

/** Moves a point by `meters` towards `bearing` (flat-earth; exact enough for track offsets). */
export function offsetLngLat(
  lng: number,
  lat: number,
  bearing: number,
  meters: number,
): LngLatTuple {
  const rad = bearing * DEG;
  const dLat = (Math.cos(rad) * meters) / EARTH_RADIUS_M / DEG;
  const dLng = (Math.sin(rad) * meters) / (EARTH_RADIUS_M * Math.cos(lat * DEG)) / DEG;
  return [lng + dLng, lat + dLat];
}

export function cumulativeLengths(coords: readonly LngLatTuple[]): number[] {
  const out: number[] = [];
  let total = 0;
  for (let i = 0; i < coords.length; i++) {
    if (i > 0) total += haversineMeters(coords[i - 1], coords[i]);
    out.push(total);
  }
  return out;
}

export function measurePolyline(coords: readonly LngLatTuple[]): MeasuredPolyline {
  // Zero-length segments have no bearing, so drop repeated vertices.
  const clean = coords.filter(
    (c, i) => i === 0 || c[0] !== coords[i - 1][0] || c[1] !== coords[i - 1][1],
  );
  const cumulative = cumulativeLengths(clean);
  return { coords: clean, cumulative, length: cumulative[cumulative.length - 1] ?? 0 };
}

/** Samples a measured polyline at a distance in meters from its start (clamped to its ends). */
export function sampleAtDistance(line: MeasuredPolyline, distance: number): TrackSample {
  const { coords, cumulative, length } = line;
  if (coords.length === 0) return { lng: 0, lat: 0, bearing: 0 };
  if (coords.length === 1) return { lng: coords[0][0], lat: coords[0][1], bearing: 0 };

  const d = clamp(Number.isFinite(distance) ? distance : 0, 0, length);
  let lo = 0;
  let hi = cumulative.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cumulative[mid] <= d) lo = mid;
    else hi = mid;
  }
  const a = coords[lo];
  const b = coords[hi];
  const segment = cumulative[hi] - cumulative[lo];
  const t = segment > 0 ? (d - cumulative[lo]) / segment : 0;
  return { lng: lerp(a[0], b[0], t), lat: lerp(a[1], b[1], t), bearing: bearingBetween(a, b) };
}

const measuredCache = new WeakMap<readonly LngLatTuple[], MeasuredPolyline>();

/** Samples a raw polyline at 0..1 progress. Measurements are cached per coordinate array. */
export function samplePolylineAtProgress(
  coords: readonly LngLatTuple[],
  progress: number,
): TrackSample {
  let measured = measuredCache.get(coords);
  if (!measured) {
    measured = measurePolyline(coords);
    measuredCache.set(coords, measured);
  }
  return sampleAtDistance(measured, progress * measured.length);
}

/** Distance along the polyline (meters) of the point closest to `point`. */
export function projectOntoPolyline(line: MeasuredPolyline, point: LngLatTuple): number {
  const { coords, cumulative } = line;
  const kx = Math.cos(point[1] * DEG);
  let best = 0;
  let bestSq = Infinity;
  for (let i = 1; i < coords.length; i++) {
    const ax = (coords[i - 1][0] - point[0]) * kx;
    const ay = coords[i - 1][1] - point[1];
    const dx = (coords[i][0] - coords[i - 1][0]) * kx;
    const dy = coords[i][1] - coords[i - 1][1];
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 0 ? clamp(-(ax * dx + ay * dy) / lenSq, 0, 1) : 0;
    const distSq = (ax + dx * t) ** 2 + (ay + dy * t) ** 2;
    if (distSq < bestSq) {
      bestSq = distSq;
      best = lerp(cumulative[i - 1], cumulative[i], t);
    }
  }
  return best;
}

export interface DeadReckoningAnchor {
  /** Last reported distance along the line, meters. */
  distance: number;
  /** Signed velocity along the line, meters/second. */
  velocity: number;
  /** Seconds timestamp (performance clock) at which the report was received. */
  time: number;
  /** The train is never extrapolated past this distance (its next station), if known. */
  limit: number | null;
}

/** Give up extrapolating if the feed goes quiet for this long. */
const MAX_EXTRAPOLATION_S = 45;

/** Where the last report says the vehicle should be at `now`. */
export function predictDistance(anchor: DeadReckoningAnchor, now: number): number {
  const dt = clamp(now - anchor.time, 0, MAX_EXTRAPOLATION_S);
  const predicted = anchor.distance + anchor.velocity * dt;
  const { limit, velocity, distance } = anchor;
  if (limit === null) return predicted;
  // A limit already behind the report is stale; ignore it.
  if (velocity > 0 && limit >= distance) return Math.min(predicted, limit);
  if (velocity < 0 && limit <= distance) return Math.max(predicted, limit);
  return predicted;
}

/**
 * Advances the displayed distance one frame towards the dead-reckoned one.
 *
 * Corrections from a new report are absorbed as a change of speed, never as a jump: a
 * train that is behind speeds up, and one that is slightly ahead slows or waits instead of
 * reversing. Only a large overshoot glides backwards.
 */
export function advanceDistance(
  displayed: number,
  anchor: DeadReckoningAnchor,
  heading: 1 | -1,
  now: number,
  dt: number,
): number {
  const target = predictDistance(anchor, now);
  // After a background-tab pause there is no motion to preserve.
  if (dt > 2) return target;

  const error = (target - displayed) * heading; // > 0: we are behind the prediction
  const cruising = target === anchor.limit ? 0 : Math.abs(anchor.velocity);
  let speed: number;
  if (error >= 0) {
    // Cap visual catch-up speed to realistic MARTA rail speed (~75 mph / 34 m/s) so a sudden
    // live-API ETA correction never launches a train at 100+ mph.
    speed = Math.min(cruising + error / 5, 34);
    // Never overshoot the target within a single frame.
    speed = Math.min(speed, cruising + error / Math.max(dt, 1e-3));
  } else if (error > -400) {
    speed = Math.max(0, cruising + error / 3);
  } else {
    speed = error / 5;
  }
  return displayed + speed * heading * dt;
}

import { MAX_BUS_SPEED_MPS } from '../shared/busEta';
import {
  bearingBetween,
  clamp,
  cumulativeLengths,
  dampFactor,
  haversineMeters,
  lerp,
  lerpAngle,
  normalizeBearing,
  offsetLngLat,
  sampleAtDistance,
  type LngLatTuple,
  type MeasuredPolyline,
} from './trackMath';

// Where a bus is between reports. A report is 10 to 40 s old by the time it is shown, so a bus on its
// road is drawn where it should be by now: carried on from the report at the pace it has been keeping,
// up to its next stop, and standing there once it is due. Nothing here touches the map or the GPU, so
// the same code can be run over recorded feed data to check where buses end up.

/** The road a trip follows, in the direction of travel. */
export type BusPath = MeasuredPolyline;

export interface BusDueStop {
  at: LngLatTuple;
  /** When the bus is predicted there, in seconds on the animation clock. */
  dueAt: number;
}

export interface BusReport {
  lng: number;
  lat: number;
  /** Degrees clockwise from north; null when the bus has no heading. */
  bearing: number | null;
  /** False when the heading is a guess. A guess turns the bus, but is not followed between reports. */
  bearingIsMeasured: boolean;
  speedMps: number;
  /** Epoch seconds. */
  reportedAt: number;
  /** When the report was made, in seconds on the animation clock (the `now` passed in here). */
  madeAt: number;
  nextStop: BusDueStop | null;
  /** The road path the bus is on and where on it (see `BusVehicle`); null when it is off its route. */
  shapeKey: string | null;
  shapePos: number | null;
}

export interface BusMotion {
  /** Displayed pose. */
  lng: number;
  lat: number;
  bearing: number;
  /** The current hop, from where the bus was shown to where it last reported. */
  from: LngLatTuple;
  target: LngLatTuple;
  glideStart: number;
  glideDuration: number;
  /** Direction of a straight hop; null when it is too short to tell. */
  travelBearing: number | null;
  /** null when the feed has no heading for this bus. */
  reportedBearing: number | null;
  /** Whether a bus with no path may creep straight ahead once it reaches its report. */
  canDeadReckon: boolean;
  speedMps: number;
  reportedAt: number;
  shapeKey: string | null;
  shapePos: number | null;
  /**
   * Set while the hop runs along the road; the bus then moves in meters along the path. null means
   * the hop is a straight line: the bus is off its route, or its path has not arrived yet.
   */
  path: BusPath | null;
  /** Where on the path the bus reported. */
  toDist: number;
  /** Where on the path its next stop is; null when that is unknown or not ahead of the report. */
  stopDist: number | null;
  /** Meters from where the bus should be by now to where it was shown when the hop began. */
  gap: number;
  madeAt: number;
  nextStop: BusDueStop | null;
  /** Average speed between the last two reports, stops and lights included. */
  paceMps: number;
  /** Displayed distance along the path. */
  dist: number;
  /** Which way along the path the bus points: 1 with it, -1 against it. */
  facing: 1 | -1;
  /**
   * Set while the bus catches up to a path it has just joined, facing the way it drives. That says
   * nothing about how it stands at the end, so there it turns to face the way it reported.
   */
  arrivalFacing: 1 | -1 | null;
  /** The bus was shown a little too far on, and waits there for the real bus to catch up. */
  holding: boolean;
  /** Meters from the path to the displayed bus, left over from joining the path. It fades out. */
  offsetEast: number;
  offsetNorth: number;
}

/** Buses report about every 30 s. */
const DEFAULT_REPORT_GAP_S = 30;
/** A new report corrects where the bus is shown over this long: quickly, as the report is already old. */
const MIN_GLIDE_S = 3;
const MAX_GLIDE_S = 10;
/** The speed a correction is driven at, where that fits within the times above. */
const GLIDE_SPEED_MPS = 30;
/** The fastest a bus is ever moved along its road, however far it has to catch up. */
const MAX_SHOWN_SPEED_MPS = 40;
/** A bus is carried on from its report for this long. After that nothing says it is still going. */
const MAX_AHEAD_S = 45;
/** The pace assumed between reports: at most this, and this share of the reported speed for a new bus. */
const MAX_PACE_MPS = 20;
const NEW_BUS_PACE_SCALE = 0.55;
/** A bus due this soon is brought up to its stop in time. */
const DUE_SOON_S = 45;
/** A bus this little past its next stop is still standing at it. */
const AT_STOP_M = 40;
/** Longer jumps are a vehicle being reassigned or a GPS fault, not driving. */
const MAX_GLIDE_M = 3000;
/** Hops shorter than this may be GPS drift, so they say nothing about where the bus points. */
const MIN_TRAVEL_M = 25;
/**
 * Dead reckoning for a bus with no path to follow. It is kept short, as the bus runs straight ahead.
 * Below the minimum speed (~5 mph) buses stay parked.
 */
const DEAD_RECKON_MIN_SPEED_MPS = 2.2;
const DEAD_RECKON_MAX_S = 8;
const DEAD_RECKON_MAX_M = 45;
const DEAD_RECKON_SPEED_SCALE = 0.55;

/**
 * A road hop may be this much longer than the straight line between its ends: that line times the
 * ratio, plus as far as the bus could have driven at the speeds it reported, within the slack
 * limits. Anything longer is the feed moving the bus to another pass of a route that doubles back
 * on itself, not the bus driving the long way round. A parked bus gets little slack: GPS drift
 * beside a hairpin would otherwise send it round the loop and back. The price is that a bus which
 * reports standing still on both sides of a tight loop steps across it instead of driving round.
 * A bus with no earlier report to judge by gets the flat slack.
 */
const DETOUR_RATIO = 2;
const MIN_DETOUR_SLACK_M = 10;
const MAX_DETOUR_SLACK_M = 400;
const DETOUR_SLACK_M = 150;
/** A bus this far from its path glides straight to its report and joins the path on the next hop. */
const JOIN_MAX_M = 35;
/** How quickly a bus that joined its path from beside it slides onto it, per second, and its top speed. */
const JOIN_RATE = 1.6;
const JOIN_MAX_SPEED_MPS = 10;
/** Below this speed the feed's heading is the direction of the path, not of the bus (see the server's snap). */
const HEADING_MIN_SPEED_MPS = 1;
/**
 * A bus shown at most this far ahead of the real one waits for it. Further, or once the real one has
 * not moved for a whole report, it eases back.
 */
const HOLD_M = 400;
/** As far as a bus can be carried past its report. Beyond this a report behind it is not an overshoot. */
const MAX_OVERSHOOT_M = MAX_PACE_MPS * MAX_AHEAD_S;
/** The bus heading is that of a chord this long, which rounds off the path's corners. */
const HEADING_CHORD_M = 12;
/** The fastest a bus on its path is turned. */
const MAX_TURN_DEG_PER_S = 240;
/** How far ahead on its path a bus looks for a stop, and how far from the path the stop may be. */
const STOP_SEARCH_M = 4000;
const STOP_MAX_OFFSET_M = 45;
/**
 * Where a route passes one spot twice, each meter along the road from the bus counts as this much
 * extra distance from the road, so the pass nearer to the bus wins.
 */
const SAME_PASS_COST = 0.05;

const MICRODEGREES = 1e6;
const DEG = Math.PI / 180;
const METERS_PER_DEGREE = 111_195;

// --- Paths ----------------------------------------------------------------------------------

/**
 * Reads a path sent as [lng, lat, dLng, dLat, ...] in millionths of a degree. Every point is kept,
 * repeats included: `shapePos` counts the server's points. Returns null for anything malformed.
 */
export function decodeBusPath(points: unknown): BusPath | null {
  if (!Array.isArray(points) || points.length < 4 || points.length % 2 !== 0) return null;
  const coords: LngLatTuple[] = [];
  let lng = 0;
  let lat = 0;
  for (let i = 0; i < points.length; i += 2) {
    lng += points[i];
    lat += points[i + 1];
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
    coords.push([lng / MICRODEGREES, lat / MICRODEGREES]);
  }
  const cumulative = cumulativeLengths(coords);
  const length = cumulative[cumulative.length - 1];
  return length > 0 ? { coords, cumulative, length } : null;
}

/** Meters along the path of a `shapePos`: a point index plus the fraction of the way to the next. */
function distanceAtPos(path: BusPath, pos: number): number {
  const index = clamp(Math.floor(pos), 0, path.coords.length - 2);
  const t = clamp(pos - index, 0, 1);
  return lerp(path.cumulative[index], path.cumulative[index + 1], t);
}

function metersBetween(from: LngLatTuple, to: LngLatTuple): [east: number, north: number] {
  return [
    (to[0] - from[0]) * METERS_PER_DEGREE * Math.cos(from[1] * DEG),
    (to[1] - from[1]) * METERS_PER_DEGREE,
  ];
}

interface PathMatch {
  /** Meters along the path. */
  dist: number;
  /** Meters from the path to the point. */
  offset: number;
}

/**
 * The point of the path nearest to `point`, looking only between two distances along it. A route
 * that doubles back passes the same spot twice, so callers say which part of it they mean.
 * `costPerMeter` makes each meter along the path from `anchor` count as that much extra offset.
 */
function projectNear(
  path: BusPath,
  point: LngLatTuple,
  lo: number,
  hi: number,
  anchor = 0,
  costPerMeter = 0,
): PathMatch | null {
  const { coords, cumulative, length } = path;
  lo = Math.max(0, lo);
  hi = Math.min(length, hi);
  if (!(lo <= hi)) return null;

  // First segment that ends at or after `lo`.
  let first = 1;
  let last = coords.length - 1;
  while (first < last) {
    const mid = (first + last) >> 1;
    if (cumulative[mid] < lo) first = mid + 1;
    else last = mid;
  }

  const metersPerLng = METERS_PER_DEGREE * Math.cos(point[1] * DEG);
  let best: PathMatch | null = null;
  let bestCost = Infinity;
  for (let i = first; i < coords.length && cumulative[i - 1] <= hi; i++) {
    const segment = cumulative[i] - cumulative[i - 1];
    const ax = (coords[i - 1][0] - point[0]) * metersPerLng;
    const ay = (coords[i - 1][1] - point[1]) * METERS_PER_DEGREE;
    const dx = (coords[i][0] - coords[i - 1][0]) * metersPerLng;
    const dy = (coords[i][1] - coords[i - 1][1]) * METERS_PER_DEGREE;
    const lengthSq = dx * dx + dy * dy;
    // Only the part of the segment between `lo` and `hi` counts.
    const tLo = segment > 0 ? clamp((lo - cumulative[i - 1]) / segment, 0, 1) : 0;
    const tHi = segment > 0 ? clamp((hi - cumulative[i - 1]) / segment, 0, 1) : 0;
    const t = lengthSq > 0 ? clamp(-(ax * dx + ay * dy) / lengthSq, tLo, tHi) : 0;
    const dist = cumulative[i - 1] + segment * t;
    const offset = Math.hypot(ax + dx * t, ay + dy * t);
    const cost = offset + Math.abs(dist - anchor) * costPerMeter;
    if (cost < bestCost) {
      best = { dist, offset };
      bestCost = cost;
    }
  }
  return best;
}

/** The direction of the path at a distance along it, averaged over about a bus length. */
function pathBearing(path: BusPath, dist: number): number {
  const half = HEADING_CHORD_M / 2;
  const back = sampleAtDistance(path, dist - half);
  const front = sampleAtDistance(path, dist + half);
  // Where the route turns back on itself the two ends of the chord meet, and say nothing.
  if (haversineMeters([back.lng, back.lat], [front.lng, front.lat]) < half) {
    return sampleAtDistance(path, dist).bearing;
  }
  return bearingBetween([back.lng, back.lat], [front.lng, front.lat]);
}

/** Whether a heading points with the path (1) or against it (-1). */
function facingOf(heading: number, pathHeading: number): 1 | -1 {
  return Math.cos((heading - pathHeading) * DEG) >= 0 ? 1 : -1;
}

function headingOnPath(motion: BusMotion, path: BusPath): number {
  return normalizeBearing(pathBearing(path, motion.dist) + (motion.facing < 0 ? 180 : 0));
}

/** Puts the displayed bus at its distance along the path, plus whatever is left of its join offset. */
function placeOnPath(motion: BusMotion, path: BusPath): void {
  const { lng, lat } = sampleAtDistance(path, motion.dist);
  motion.lng = lng + motion.offsetEast / (METERS_PER_DEGREE * Math.cos(lat * DEG));
  motion.lat = lat + motion.offsetNorth / METERS_PER_DEGREE;
}

// --- Where the bus is now -------------------------------------------------------------------

/** Finds the next stop on the path, from the report on. Only for a bus that drives with its path. */
function locateStop(motion: BusMotion, path: BusPath): void {
  motion.stopDist = null;
  if (!motion.nextStop || motion.facing < 0) return;
  const { toDist } = motion;
  const match = projectNear(
    path,
    motion.nextStop.at,
    toDist - AT_STOP_M,
    toDist + STOP_SEARCH_M,
    toDist,
    SAME_PASS_COST,
  );
  if (match && match.offset <= STOP_MAX_OFFSET_M) motion.stopDist = Math.max(match.dist, toDist);
}

/** Where on its path the bus should be by now, going by its last report. */
function liveDist(motion: BusMotion, path: BusPath, now: number): number {
  const { toDist, stopDist, nextStop, madeAt, facing } = motion;
  const age = clamp(now - madeAt, 0, MAX_AHEAD_S);
  let ahead = motion.paceMps * age;
  if (stopDist !== null && nextStop) {
    const toStop = stopDist - toDist;
    const left = nextStop.dueAt - now;
    if (left <= DUE_SOON_S) {
      const share = left <= 0 ? 1 : age / (age + left);
      ahead = Math.max(ahead, Math.min(toStop * share, MAX_BUS_SPEED_MPS * age));
    }
    // It has not been reported past the stop, so it is not shown past it.
    ahead = Math.min(ahead, toStop);
  }
  return clamp(toDist + facing * ahead, 0, path.length);
}

/** Starts closing the gap between where the bus is shown and where it should be. */
function startCorrection(motion: BusMotion, path: BusPath, now: number): void {
  motion.gap = motion.dist - liveDist(motion, path, now);
  motion.glideStart = now;
  motion.glideDuration = clamp(Math.abs(motion.gap) / GLIDE_SPEED_MPS, MIN_GLIDE_S, MAX_GLIDE_S);
  const isAhead = motion.gap * motion.facing > 0;
  // A bus shown past a stop that is still ahead of its report goes back to it.
  const isPastStop =
    motion.stopDist !== null &&
    (motion.stopDist - motion.toDist) * motion.facing > 0 &&
    (motion.dist - motion.stopDist) * motion.facing > AT_STOP_M;
  motion.holding =
    isAhead && !isPastStop && Math.abs(motion.gap) <= HOLD_M && motion.paceMps > 0;
}

/** The average speed from the last report to this one. */
function measurePace(motion: BusMotion, report: BusReport, path: BusPath | null): number {
  const elapsed = report.reportedAt - motion.reportedAt;
  if (!(elapsed > 0)) return motion.paceMps;
  const straight = haversineMeters(motion.target, [report.lng, report.lat]);
  let meters = straight;
  if (
    path &&
    motion.shapeKey === report.shapeKey &&
    motion.shapePos !== null &&
    report.shapePos !== null
  ) {
    const along = distanceAtPos(path, report.shapePos) - distanceAtPos(path, motion.shapePos);
    // More than this is a jump to another pass of the route, not a drive along it.
    if (Math.abs(along) <= straight * DETOUR_RATIO + DETOUR_SLACK_M) meters = Math.abs(along);
  }
  // A parked bus drifts a little.
  return meters < MIN_TRAVEL_M ? 0 : Math.min(meters / elapsed, MAX_PACE_MPS);
}

// --- Hops -----------------------------------------------------------------------------------

/**
 * Starts a hop along the road, from wherever the bus is shown to where a report at `toDist` puts it
 * now. Returns false, changing nothing, when the bus is not near the part of the path that leads there.
 */
function startPathHop(
  motion: BusMotion,
  path: BusPath,
  toDist: number,
  now: number,
  slack: number,
): boolean {
  const pose: LngLatTuple = [motion.lng, motion.lat];
  const end = sampleAtDistance(path, toDist);
  const gap = haversineMeters(pose, [end.lng, end.lat]);
  const reach = gap * DETOUR_RATIO + slack;
  const samePath = motion.path === path;
  // The bus was carried this far along the road by dead reckoning, so it may be brought back as far.
  const carried = samePath ? Math.abs(motion.dist - motion.toDist) : 0;
  const reportedFacing =
    motion.reportedBearing === null
      ? null
      : facingOf(motion.reportedBearing, pathBearing(path, toDist));

  let fromDist: number;
  let facing: 1 | -1;
  // Whether the way the bus stands is still to be taken from its report.
  let unsettled = motion.arrivalFacing !== null;
  let offsetEast = motion.offsetEast;
  let offsetNorth = motion.offsetNorth;
  if (samePath && Math.abs(toDist - motion.dist) <= reach + carried) {
    fromDist = motion.dist;
    facing = motion.facing;
  } else {
    // New to this path, or the report is on another pass of it: start from the nearest point of
    // the part that leads to the report. Where two passes are as near, the one the report is on.
    const near = projectNear(path, pose, toDist - reach, toDist + reach, toDist, SAME_PASS_COST);
    if (!near || near.offset > JOIN_MAX_M) return false;
    // Moving to another pass of its own path, the bus steps across to it. It is not driven most of
    // the way round to it instead.
    if (samePath && Math.abs(toDist - near.dist) > gap + slack) return false;
    fromDist = near.dist;
    const start = sampleAtDistance(path, fromDist);
    [offsetEast, offsetNorth] = metersBetween([start.lng, start.lat], pose);
    // A bus new to a path faces the way it reports. A parked bus that only changes pass has not
    // turned round: its report gives the direction of the new pass, not its own.
    const reported =
      samePath && motion.paceMps === 0 && motion.speedMps < HEADING_MIN_SPEED_MPS
        ? null
        : reportedFacing;
    facing = reported ?? facingOf(motion.bearing, pathBearing(path, fromDist));
    unsettled = reported !== null;
  }

  const travel = toDist - fromDist;
  // A report behind a bus that still faces the same way is one it was carried past. It keeps facing
  // forward: it waits for the real bus to catch up, or eases back to where that is.
  const overshot =
    travel * facing < 0 && Math.abs(travel) <= MAX_OVERSHOOT_M && reportedFacing !== -facing;
  // Only driving turns a bus round. The heading of a parked bus wanders, and would spin it.
  if (!overshot && Math.abs(travel) > MIN_TRAVEL_M) facing = travel > 0 ? 1 : -1;
  const arrivalFacing =
    unsettled && reportedFacing !== null && reportedFacing !== facing ? reportedFacing : null;

  motion.path = path;
  motion.toDist = toDist;
  motion.dist = fromDist;
  motion.facing = facing;
  motion.arrivalFacing = arrivalFacing;
  motion.offsetEast = offsetEast;
  motion.offsetNorth = offsetNorth;
  motion.travelBearing = null;
  locateStop(motion, path);
  startCorrection(motion, path, now);
  return true;
}

function startStraightHop(motion: BusMotion, now: number): void {
  const from: LngLatTuple = [motion.lng, motion.lat];
  motion.path = null;
  motion.arrivalFacing = null;
  motion.holding = false;
  motion.offsetEast = 0;
  motion.offsetNorth = 0;
  motion.from = from;
  motion.glideStart = now;
  const hop = haversineMeters(from, motion.target);
  motion.glideDuration = clamp(hop / GLIDE_SPEED_MPS, MIN_GLIDE_S, MAX_GLIDE_S);
  motion.travelBearing =
    hop > MIN_TRAVEL_M ? bearingBetween(from, motion.target) : null;
}

function startHop(
  motion: BusMotion,
  path: BusPath | null,
  now: number,
  slack: number,
): void {
  if (
    path !== null &&
    motion.shapePos !== null &&
    startPathHop(motion, path, distanceAtPos(path, motion.shapePos), now, slack)
  ) {
    return;
  }
  // A bus that starts a new trip is often still on the last stretch of its old one. While its
  // reports lie on the road it was following it stays on that road, and joins the new one later.
  const previous = motion.path;
  if (previous && previous !== path) {
    const reach = haversineMeters([motion.lng, motion.lat], motion.target) * DETOUR_RATIO + slack;
    const near = projectNear(
      previous,
      motion.target,
      motion.dist - reach,
      motion.dist + reach,
      motion.dist,
      SAME_PASS_COST,
    );
    if (
      near &&
      near.offset <= JOIN_MAX_M &&
      startPathHop(motion, previous, near.dist, now, slack)
    ) {
      return;
    }
  }
  startStraightHop(motion, now);
}

function adoptReport(motion: BusMotion, report: BusReport): void {
  motion.target = [report.lng, report.lat];
  motion.reportedBearing = report.bearing;
  motion.canDeadReckon = report.bearing !== null && report.bearingIsMeasured;
  motion.speedMps = Number.isFinite(report.speedMps) ? Math.max(0, report.speedMps) : 0;
  motion.reportedAt = report.reportedAt;
  motion.madeAt = report.madeAt;
  motion.nextStop = report.nextStop;
  motion.shapeKey = report.shapeKey;
  motion.shapePos = report.shapePos;
}

/** A bus seen for the first time, placed where it should be by now. `path` is its road, if loaded. */
export function createBusMotion(report: BusReport, path: BusPath | null, now: number): BusMotion {
  const target: LngLatTuple = [report.lng, report.lat];
  const motion: BusMotion = {
    lng: report.lng,
    lat: report.lat,
    bearing: report.bearing ?? 0,
    from: target,
    target,
    glideStart: now,
    glideDuration: 0,
    travelBearing: null,
    reportedBearing: null,
    canDeadReckon: false,
    speedMps: 0,
    reportedAt: report.reportedAt,
    shapeKey: null,
    shapePos: null,
    path: null,
    toDist: 0,
    stopDist: null,
    gap: 0,
    madeAt: report.madeAt,
    nextStop: null,
    paceMps: 0,
    dist: 0,
    facing: 1,
    arrivalFacing: null,
    holding: false,
    offsetEast: 0,
    offsetNorth: 0,
  };
  adoptReport(motion, report);
  motion.paceMps = Math.min(motion.speedMps * NEW_BUS_PACE_SCALE, MAX_PACE_MPS);
  startHop(motion, path, now, DETOUR_SLACK_M);
  settleBus(motion, now);
  return motion;
}

/** Sends the bus from where it is shown towards a new report. `path` is the road for the report's shape. */
export function applyBusReport(
  motion: BusMotion,
  report: BusReport,
  path: BusPath | null,
  now: number,
): void {
  const elapsed = report.reportedAt - motion.reportedAt;
  const hop = haversineMeters([motion.lng, motion.lat], [report.lng, report.lat]);
  const previousSpeed = motion.speedMps;
  motion.paceMps = measurePace(motion, report, path);
  adoptReport(motion, report);
  if (hop > MAX_GLIDE_M) {
    // Too far to have been driven: the bus reappears at its report.
    motion.lng = report.lng;
    motion.lat = report.lat;
    motion.path = null;
    if (report.bearing !== null) motion.bearing = report.bearing;
    motion.paceMps = Math.min(motion.speedMps * NEW_BUS_PACE_SCALE, MAX_PACE_MPS);
    startHop(motion, path, now, DETOUR_SLACK_M);
    settleBus(motion, now);
    return;
  }
  const driven = Math.max(previousSpeed, motion.speedMps) * (elapsed > 0 ? elapsed : DEFAULT_REPORT_GAP_S);
  startHop(motion, path, now, Math.min(MIN_DETOUR_SLACK_M + driven, MAX_DETOUR_SLACK_M));
}

/** A new prediction for the next stop, or a new next stop, with no new report. */
export function retimeBus(motion: BusMotion, nextStop: BusDueStop | null, now: number): void {
  motion.nextStop = nextStop;
  if (!motion.path) return;
  locateStop(motion, motion.path);
  startCorrection(motion, motion.path, now);
}

/** Moves a bus onto its road once the path arrives. */
export function attachBusPath(motion: BusMotion, path: BusPath, now: number): void {
  if (motion.path === path || motion.shapePos === null) return;
  startPathHop(motion, path, distanceAtPos(path, motion.shapePos), now, DETOUR_SLACK_M);
}

/** At the end of a hop, faces a bus the way it reported. */
function turnToReport(motion: BusMotion, path: BusPath): void {
  if (motion.arrivalFacing === null) return;
  motion.facing = motion.arrivalFacing;
  motion.arrivalFacing = null;
  locateStop(motion, path);
}

/** Puts a bus straight where it should be by now, facing the way it last reported. */
export function settleBus(motion: BusMotion, now: number): void {
  const { path } = motion;
  if (path) {
    turnToReport(motion, path);
    motion.dist = liveDist(motion, path, now);
    motion.gap = 0;
    motion.holding = false;
    motion.offsetEast = 0;
    motion.offsetNorth = 0;
    placeOnPath(motion, path);
    motion.bearing = headingOnPath(motion, path);
  } else {
    [motion.lng, motion.lat] = motion.target;
    motion.bearing = motion.reportedBearing ?? motion.travelBearing ?? motion.bearing;
  }
  motion.glideDuration = 0;
}

/**
 * How far past its report a bus has crept, and whether it is still creeping. Smooth and asymptotic,
 * so the bus eases forward and gently slows if the next report is late.
 */
function deadReckoning(motion: BusMotion, now: number): { meters: number; active: boolean } {
  if (motion.speedMps < DEAD_RECKON_MIN_SPEED_MPS) return { meters: 0, active: false };
  const sinceArrival = Math.max(0, now - (motion.glideStart + motion.glideDuration));
  const time = DEAD_RECKON_MAX_S * (1 - Math.exp(-sinceArrival / DEAD_RECKON_MAX_S));
  const meters = Math.min(motion.speedMps * DEAD_RECKON_SPEED_SCALE * time, DEAD_RECKON_MAX_M);
  if (meters <= 0.2) return { meters: 0, active: false };
  return { meters, active: sinceArrival < DEAD_RECKON_MAX_S * 3 };
}

function advanceOnPath(motion: BusMotion, path: BusPath, now: number, dt: number): boolean {
  const progress =
    motion.glideDuration > 0 ? clamp((now - motion.glideStart) / motion.glideDuration, 0, 1) : 1;
  if (progress >= 1) turnToReport(motion, path);
  let goal = liveDist(motion, path, now) + motion.gap * (1 - progress);
  // Still going, or due to pull up to its stop.
  const isDue = motion.stopDist !== null && motion.nextStop !== null && now < motion.nextStop.dueAt;
  const reckoning = isDue || (now - motion.madeAt < MAX_AHEAD_S && motion.paceMps > 0);
  if (motion.holding) {
    goal = motion.facing > 0 ? Math.max(goal, motion.dist) : Math.min(goal, motion.dist);
  }

  // Damping towards the goal rounds off the starts and stops.
  const step = (goal - motion.dist) * dampFactor(2.2, dt);
  const maxStep = MAX_SHOWN_SPEED_MPS * dt;
  motion.dist += clamp(step, -maxStep, maxStep);
  const beside = Math.hypot(motion.offsetEast, motion.offsetNorth);
  const fade =
    beside > 0
      ? Math.max(1 - dampFactor(JOIN_RATE, dt), 1 - (JOIN_MAX_SPEED_MPS * dt) / beside, 0)
      : 0;
  motion.offsetEast *= fade;
  motion.offsetNorth *= fade;
  placeOnPath(motion, path);

  // Damped like the position, but never faster than a bus can swing round: a bus that turns to face
  // the other way does it over most of a second, not in a few frames.
  const heading = headingOnPath(motion, path);
  const off = normalizeBearing(heading - motion.bearing + 180) - 180;
  const swing = MAX_TURN_DEG_PER_S * dt;
  motion.bearing = normalizeBearing(
    motion.bearing + clamp(off * dampFactor(4, dt), -swing, swing),
  );

  const remaining = Math.abs(goal - motion.dist);
  const offset = beside * fade;
  const turn = Math.abs(normalizeBearing(heading - motion.bearing + 180) - 180);
  if (progress < 1 || reckoning || remaining > 0.2 || offset > 0.2 || turn > 0.2) return true;
  motion.dist = goal;
  motion.offsetEast = 0;
  motion.offsetNorth = 0;
  placeOnPath(motion, path);
  // At the tip of a hairpin the last step can swing the heading far round. The bus is left to turn
  // to it over the next frames instead of snapping.
  const resting = headingOnPath(motion, path);
  if (Math.abs(normalizeBearing(resting - motion.bearing + 180) - 180) > 0.2) return true;
  motion.bearing = resting;
  return false;
}

function advanceStraight(motion: BusMotion, now: number, dt: number): boolean {
  const progress =
    motion.glideDuration > 0 ? clamp((now - motion.glideStart) / motion.glideDuration, 0, 1) : 1;
  let goalLng = lerp(motion.from[0], motion.target[0], progress);
  let goalLat = lerp(motion.from[1], motion.target[1], progress);

  // With no road to follow, a bus creeps straight ahead, and only on a heading its GPS measured.
  let reckoning = false;
  if (progress >= 1 && motion.canDeadReckon && motion.reportedBearing !== null) {
    const { meters, active } = deadReckoning(motion, now);
    if (meters > 0) {
      [goalLng, goalLat] = offsetLngLat(
        motion.target[0],
        motion.target[1],
        motion.reportedBearing,
        meters,
      );
      reckoning = active;
    }
  }

  // The goal moves at a steady speed; damping towards it rounds off the starts and stops.
  const follow = dampFactor(2.2, dt);
  motion.lng = lerp(motion.lng, goalLng, follow);
  motion.lat = lerp(motion.lat, goalLat, follow);

  // Face the way the bus moves during a hop. Once it arrives, the reported bearing is that of the
  // road it is on, which is also the direction dead reckoning takes.
  const remaining = haversineMeters([motion.lng, motion.lat], [goalLng, goalLat]);
  const heading =
    (progress < 1
      ? (motion.travelBearing ?? motion.reportedBearing)
      : (motion.reportedBearing ?? motion.travelBearing)) ?? motion.bearing;
  motion.bearing = lerpAngle(motion.bearing, heading, dampFactor(2.5, dt));

  const turn = Math.abs(normalizeBearing(heading - motion.bearing + 180) - 180);
  if (progress < 1 || reckoning || remaining > 0.2 || turn > 0.2) return true;
  // Rest at the goal, not the target, or a dead-reckoned bus would jump back to its last report.
  motion.lng = goalLng;
  motion.lat = goalLat;
  motion.bearing = heading;
  return false;
}

/** Moves the displayed pose one frame. Returns false once the bus has come to rest. */
export function advanceBus(motion: BusMotion, now: number, dt: number): boolean {
  return motion.path
    ? advanceOnPath(motion, motion.path, now, dt)
    : advanceStraight(motion, now, dt);
}

/**
 * The road from the displayed bus to a stop ahead of it, ending at the stop. null when the bus is
 * not on a path, or the stop is not on the stretch ahead.
 */
export function busRouteToStop(motion: BusMotion, stop: LngLatTuple): LngLatTuple[] | null {
  const { path, dist, facing } = motion;
  if (!path) return null;
  const lo = facing > 0 ? dist : dist - STOP_SEARCH_M;
  const hi = facing > 0 ? dist + STOP_SEARCH_M : dist;
  // A loop can pass the stop twice: take the pass the bus reaches first.
  const match = projectNear(path, stop, lo, hi, dist, SAME_PASS_COST);
  if (!match || match.offset > STOP_MAX_OFFSET_M) return null;

  const route: LngLatTuple[] = [[motion.lng, motion.lat]];
  const { coords, cumulative } = path;
  if (facing > 0) {
    for (let i = 0; i < coords.length; i++) {
      if (cumulative[i] > dist && cumulative[i] < match.dist) route.push(coords[i]);
    }
  } else {
    for (let i = coords.length - 1; i >= 0; i--) {
      if (cumulative[i] < dist && cumulative[i] > match.dist) route.push(coords[i]);
    }
  }
  const curb = sampleAtDistance(path, match.dist);
  route.push([curb.lng, curb.lat], stop);
  return route;
}

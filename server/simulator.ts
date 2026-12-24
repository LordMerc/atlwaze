/**
 * Clock-driven MARTA simulator plus the track geometry shared with the live feed.
 *
 * Everything here is a pure function of time: a given instant always yields the same
 * trains, so polls, restarts and multiple clients all agree with each other.
 */
import { LINES, RAIL_LINES, STATIONS, STATIONS_BY_ID, getStationTrackProgress } from '../src/data/index';
import type {
  BusVehicle,
  CardinalDirection,
  MartaRailLine,
  TrainArrivalPrediction,
  TrainVehicle,
} from '../src/shared/types';

type LngLat = [number, number];

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

const EARTH_RADIUS_M = 6_371_000;
const RAD = Math.PI / 180;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const modulo = (value: number, size: number) => ((value % size) + size) % size;

function distanceM([lng1, lat1]: LngLat, [lng2, lat2]: LngLat): number {
  const a =
    Math.sin(((lat2 - lat1) * RAD) / 2) ** 2 +
    Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(((lng2 - lng1) * RAD) / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
}

function bearingDeg([lng1, lat1]: LngLat, [lng2, lat2]: LngLat): number {
  const dLng = (lng2 - lng1) * RAD;
  const y = Math.sin(dLng) * Math.cos(lat2 * RAD);
  const x =
    Math.cos(lat1 * RAD) * Math.sin(lat2 * RAD) -
    Math.sin(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.cos(dLng);
  return modulo(Math.atan2(y, x) / RAD, 360);
}

interface Track {
  points: LngLat[];
  /** Distance from the first point to each point, in meters. */
  cumulative: number[];
  length: number;
}

function buildTrack(points: LngLat[]): Track {
  const cumulative = [0];
  for (let i = 1; i < points.length; i++) {
    cumulative.push(cumulative[i - 1] + distanceM(points[i - 1], points[i]));
  }
  return { points, cumulative, length: cumulative[cumulative.length - 1] };
}

function pointAt(track: Track, meters: number): LngLat {
  const { points, cumulative, length } = track;
  const target = clamp(meters, 0, length);
  let low = 0;
  let high = points.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (cumulative[middle] <= target) low = middle;
    else high = middle;
  }
  const span = cumulative[high] - cumulative[low];
  const t = span > 0 ? (target - cumulative[low]) / span : 0;
  return [
    points[low][0] + (points[high][0] - points[low][0]) * t,
    points[low][1] + (points[high][1] - points[low][1]) * t,
  ];
}

/** Position and heading; the heading uses a short chord so it eases through curves. */
function placeOnTrack(track: Track, meters: number, forward: boolean) {
  const [lng, lat] = pointAt(track, meters);
  const chordM = 30;
  const behind = pointAt(track, meters - chordM);
  const ahead = pointAt(track, meters + chordM);
  const bearing = forward ? bearingDeg(behind, ahead) : bearingDeg(ahead, behind);
  return { lng, lat, bearing: Math.round(bearing * 10) / 10 };
}

// ---------------------------------------------------------------------------
// Line schedules
// ---------------------------------------------------------------------------

const ACCELERATION = 1; // m/s^2
const CRUISE_MPS = 27; // ~60 mph, before a line is calibrated to its timetable
const HEADWAY_S = 12 * 60;
const HUB_DWELL_S = 35;
const DWELL_S = 24;

const BOARDING_WITHIN_S = 15;
const ARRIVING_WITHIN_S = 35;

interface LineService {
  trains: number;
  firstTrainId: number;
  firstDirection: CardinalDirection;
  /** Scheduled end-to-end time, from MARTA's static GTFS timetable. */
  runMinutes: number;
  /** When the first train starts its cycle. */
  offsetMinutes: number;
  /** When, within the cycle, a train leaves on its return trip. */
  returnMinutes: number;
}

/**
 * A train's cycle is trains x headway: out, layover, back, layover. The offsets keep
 * lines that share a trunk (Red/Gold, Blue/Green) a few minutes apart. Every
 * layover must exceed MAX_JITTER_S + MAX_HOLD_S.
 */
const SERVICE: Record<MartaRailLine, LineService> = {
  RED: { trains: 9, firstTrainId: 401, firstDirection: 'N', runMinutes: 46, offsetMinutes: 0, returnMinutes: 55 },
  GOLD: { trains: 8, firstTrainId: 301, firstDirection: 'N', runMinutes: 43.5, offsetMinutes: 6, returnMinutes: 46.5 },
  BLUE: { trains: 6, firstTrainId: 101, firstDirection: 'W', runMinutes: 32, offsetMinutes: 0, returnMinutes: 34.5 },
  GREEN: { trains: 3, firstTrainId: 201, firstDirection: 'W', runMinutes: 15, offsetMinutes: 10.75, returnMinutes: 18 },
};

const MAX_JITTER_S = 30;
const MAX_HOLD_S = 75;
const HOLD_PROBABILITY = 0.08;

interface Run {
  line: MartaRailLine;
  direction: CardinalDirection;
  forward: boolean;
  track: Track;
  /** Station ids in travel order, with their distance along the track. */
  stationIds: string[];
  stationMeters: number[];
  /** Travel time from station i to station i + 1. */
  segmentSeconds: number[];
  dwellSeconds: number[];
}

/** Whether a direction runs with the line's coordinates (terminusA to terminusB). */
export function isForward(line: MartaRailLine, direction: CardinalDirection): boolean {
  const ids = LINES[line].stationIds;
  const first = STATIONS_BY_ID[ids[0]];
  const last = STATIONS_BY_ID[ids[ids.length - 1]];
  const forwardDirection =
    line === 'RED' || line === 'GOLD'
      ? last.lat > first.lat ? 'N' : 'S'
      : last.lng > first.lng ? 'E' : 'W';
  return direction === forwardDirection;
}

function buildRun(line: MartaRailLine, direction: CardinalDirection): Run {
  const track = buildTrack(LINES[line].coordinates);
  const forward = isForward(line, direction);
  const stationIds = forward ? [...LINES[line].stationIds] : [...LINES[line].stationIds].reverse();
  const stationMeters = stationIds.map((id) => getStationTrackProgress(line, id) * track.length);
  const dwellSeconds = stationIds.map((id) => (STATIONS_BY_ID[id].isTransferHub ? HUB_DWELL_S : DWELL_S));

  const fastest = stationMeters.slice(1).map((meters, i) => {
    const distance = Math.abs(meters - stationMeters[i]);
    return distance > CRUISE_MPS ** 2 / ACCELERATION
      ? distance / CRUISE_MPS + CRUISE_MPS / ACCELERATION
      : 2 * Math.sqrt(distance / ACCELERATION);
  });

  // Stretch the ideal times so the whole trip matches the timetable.
  const intermediateDwell = dwellSeconds.slice(1, -1).reduce((sum, s) => sum + s, 0);
  const scheduled = SERVICE[line].runMinutes * 60 - intermediateDwell;
  const stretch = Math.max(1, scheduled / fastest.reduce((sum, s) => sum + s, 0));

  return {
    line,
    direction,
    forward,
    track,
    stationIds,
    stationMeters,
    segmentSeconds: fastest.map((s) => s * stretch),
    dwellSeconds,
  };
}

const runs = new Map<string, Run>();

function getRun(line: MartaRailLine, direction: CardinalDirection): Run {
  const key = `${line}-${direction}`;
  let run = runs.get(key);
  if (!run) {
    run = buildRun(line, direction);
    runs.set(key, run);
  }
  return run;
}

export function isLineDirection(line: MartaRailLine, direction: string): direction is CardinalDirection {
  return line === 'RED' || line === 'GOLD'
    ? direction === 'N' || direction === 'S'
    : direction === 'E' || direction === 'W';
}

const OPPOSITE: Record<CardinalDirection, CardinalDirection> = { N: 'S', S: 'N', E: 'W', W: 'E' };

/** Distance and speed `elapsed` seconds into a segment: accelerate, cruise, brake. */
function travel(distance: number, duration: number, elapsed: number): { meters: number; speed: number } {
  if (duration <= 0) return { meters: distance, speed: 0 };
  const t = clamp(elapsed, 0, duration);
  const accel = Math.max(ACCELERATION, (4 * distance) / duration ** 2);
  const discriminant = Math.max(0, (accel * duration) ** 2 - 4 * accel * distance);
  const cruise = (accel * duration - Math.sqrt(discriminant)) / 2;
  const ramp = cruise / accel;
  if (t < ramp) return { meters: (accel * t * t) / 2, speed: accel * t };
  if (t > duration - ramp) {
    const left = duration - t;
    return { meters: distance - (accel * left * left) / 2, speed: accel * left };
  }
  return { meters: (cruise * ramp) / 2 + cruise * (t - ramp), speed: cruise };
}

export interface TrackPosition {
  lat: number;
  lng: number;
  bearing: number;
  speedMps: number;
  progress: number;
}

function toPosition(run: Run, meters: number, speed: number): TrackPosition {
  return {
    ...placeOnTrack(run.track, meters, run.forward),
    speedMps: Math.round(speed * 10) / 10,
    progress: clamp(meters / run.track.length, 0, 1),
  };
}

function positionInSegment(run: Run, segment: number, elapsed: number): TrackPosition {
  const from = run.stationMeters[segment];
  const to = run.stationMeters[segment + 1];
  const { meters, speed } = travel(Math.abs(to - from), run.segmentSeconds[segment], elapsed);
  return toPosition(run, from + Math.sign(to - from) * meters, speed);
}

/** Position for a progress value that is already known, e.g. one held steady between polls. */
export function positionAtProgress(
  line: MartaRailLine,
  direction: CardinalDirection,
  progress: number,
  speedMps: number,
): TrackPosition {
  const run = getRun(line, direction);
  return toPosition(run, progress * run.track.length, speedMps);
}

export interface Approach extends TrackPosition {
  /** Seconds beyond the normal run time from the previous station (0 when under way). */
  excessSeconds: number;
  /** True when the station is the first of the trip, so the train is waiting to depart. */
  atOrigin: boolean;
}

/** Where a train must be if it reaches `stationId` in `waitingSeconds`. */
export function locateApproachingTrain(
  line: MartaRailLine,
  direction: CardinalDirection,
  stationId: string,
  waitingSeconds: number,
): Approach | undefined {
  const run = getRun(line, direction);
  const index = run.stationIds.indexOf(stationId);
  if (index === -1) return undefined;
  const wait = Math.max(0, waitingSeconds);
  if (index === 0) {
    return { ...toPosition(run, run.stationMeters[0], 0), excessSeconds: wait, atOrigin: true };
  }
  const duration = run.segmentSeconds[index - 1];
  return {
    ...positionInSegment(run, index - 1, duration - wait),
    excessSeconds: Math.max(0, wait - duration),
    atOrigin: false,
  };
}

export function lineLengthM(line: MartaRailLine): number {
  return getRun(line, line === 'RED' || line === 'GOLD' ? 'N' : 'E').track.length;
}

// ---------------------------------------------------------------------------
// Presentation helpers shared with the live feed
// ---------------------------------------------------------------------------

/** Stable pseudo-random number in [0, 1) for a key (FNV-1a with a final mix). */
function hash01(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 2 ** 32;
}

/** Neither source reports consist length, so pick a typical one per train and keep it. */
export function carCountFor(line: MartaRailLine, trainId: string): number {
  if (line === 'GREEN') return 2;
  return hash01(`cars-${line}-${trainId}`) < 0.65 ? 6 : 4;
}

export function statusFor(waitingSeconds: number): 'BOARDING' | 'ARRIVING' | 'IN_TRANSIT' {
  if (waitingSeconds <= BOARDING_WITHIN_S) return 'BOARDING';
  return waitingSeconds <= ARRIVING_WITHIN_S ? 'ARRIVING' : 'IN_TRANSIT';
}

export function waitingText(waitingSeconds: number): string {
  if (waitingSeconds <= BOARDING_WITHIN_S) return 'Boarding';
  if (waitingSeconds <= ARRIVING_WITHIN_S) return 'Arriving';
  return `${Math.max(1, Math.round(waitingSeconds / 60))} min`;
}

/** Sorts predictions into a board per station; every station gets an entry. */
export function groupArrivals(predictions: TrainArrivalPrediction[]): Record<string, TrainArrivalPrediction[]> {
  const board: Record<string, TrainArrivalPrediction[]> = Object.fromEntries(
    STATIONS.map((station) => [station.id, []]),
  );
  for (const prediction of predictions) board[prediction.stationId]?.push(prediction);
  for (const rows of Object.values(board)) rows.sort((a, b) => a.waitingSeconds - b.waitingSeconds);
  return board;
}

// ---------------------------------------------------------------------------
// Rail simulation
// ---------------------------------------------------------------------------

const PREDICTION_HORIZON_S = 45 * 60;
const PREDICTIONS_PER_DIRECTION = 4;

interface Trip {
  run: Run;
  /** Absolute seconds. The origin's arrival is its departure. */
  arrivals: number[];
  departures: number[];
  /** Station where the train is held for traffic, or -1. */
  heldAt: number;
}

/** Trips are numbered from the epoch: even trips run out, odd trips run back. */
function getTrip(line: MartaRailLine, train: number, tripNumber: number): Trip {
  const service = SERVICE[line];
  const cycle = Math.floor(tripNumber / 2);
  const returning = modulo(tripNumber, 2) === 1;
  const run = getRun(line, returning ? OPPOSITE[service.firstDirection] : service.firstDirection);

  const key = `${line}-${train}-${tripNumber}`;
  const jitter = hash01(`jitter-${key}`) * MAX_JITTER_S;
  const intermediateStops = run.stationIds.length - 2;
  const heldAt =
    hash01(`hold-${key}`) < HOLD_PROBABILITY
      ? 1 + Math.floor(hash01(`where-${key}`) * intermediateStops)
      : -1;
  const hold = MAX_HOLD_S * (0.6 + 0.4 * hash01(`long-${key}`));

  const cycleStart =
    service.offsetMinutes * 60 + train * HEADWAY_S + cycle * service.trains * HEADWAY_S;
  const start = cycleStart + (returning ? service.returnMinutes * 60 : 0) + jitter;

  const arrivals = [start];
  const departures = [start];
  run.segmentSeconds.forEach((seconds, i) => {
    const arrival = departures[i] + seconds;
    const stop = i + 1;
    arrivals.push(arrival);
    departures.push(arrival + run.dwellSeconds[stop] + (stop === heldAt ? hold : 0));
  });
  return { run, arrivals, departures, heldAt };
}

/** The trip a train is running at `now`, or the next one if it is laying over. */
function currentTripNumber(line: MartaRailLine, train: number, now: number): number {
  const service = SERVICE[line];
  const elapsed = now - service.offsetMinutes * 60 - train * HEADWAY_S;
  let tripNumber = Math.floor(elapsed / (service.trains * HEADWAY_S)) * 2;
  // Trips run back to back, so at most two steps are needed.
  for (;;) {
    const { arrivals } = getTrip(line, train, tripNumber);
    if (now < arrivals[arrivals.length - 1]) return tripNumber;
    tripNumber++;
  }
}

function terminalName(run: Run): string {
  return STATIONS_BY_ID[run.stationIds[run.stationIds.length - 1]].name;
}

function describeTrain(trip: Trip, trainId: string, now: number, updatedAt: string): TrainVehicle {
  const { run, arrivals, departures } = trip;
  // First stop the train has not left yet.
  const next = departures.findIndex((departure, i) => now < departure || i === departures.length - 1);
  const atStation = next === 0 || now >= arrivals[next];
  const waitingSeconds = Math.max(0, Math.round(arrivals[next] - now));

  let status: TrainVehicle['status'] = atStation ? 'BOARDING' : statusFor(waitingSeconds);
  if (atStation && next === trip.heldAt && now > arrivals[next] + run.dwellSeconds[next]) status = 'DELAYED';

  const position = atStation
    ? toPosition(run, run.stationMeters[next], 0)
    : positionInSegment(run, next - 1, now - departures[next - 1]);

  return {
    id: trainId,
    line: run.line,
    direction: run.direction,
    destination: terminalName(run),
    ...position,
    nextStationId: run.stationIds[next],
    nextStationName: STATIONS_BY_ID[run.stationIds[next]].name,
    waitingSeconds,
    status,
    isRealtime: false,
    carCount: carCountFor(run.line, trainId),
    updatedAt,
  };
}

/** Boardable stops of one trip. The last stop is omitted: riders there want the return trip. */
function predictTrip(trip: Trip, trainId: string, now: number): TrainArrivalPrediction[] {
  const { run, arrivals, departures } = trip;
  const predictions: TrainArrivalPrediction[] = [];
  for (let i = 0; i < run.stationIds.length - 1; i++) {
    if (departures[i] <= now) continue;
    if (arrivals[i] - now > PREDICTION_HORIZON_S) break;
    const waitingSeconds = Math.max(0, Math.round(arrivals[i] - now));
    predictions.push({
      stationId: run.stationIds[i],
      stationName: STATIONS_BY_ID[run.stationIds[i]].name,
      line: run.line,
      direction: run.direction,
      destination: terminalName(run),
      waitingSeconds,
      waitingTimeText: waitingText(waitingSeconds),
      nextArrivalTime: new Date((now + waitingSeconds) * 1000).toISOString(),
      trainId,
      isRealtime: false,
    });
  }
  return predictions;
}

export function getSimulatedRail(nowMs = Date.now()): {
  trains: TrainVehicle[];
  arrivalsByStation: Record<string, TrainArrivalPrediction[]>;
} {
  const now = nowMs / 1000;
  const updatedAt = new Date(nowMs).toISOString();
  const trains: TrainVehicle[] = [];
  const predictions: TrainArrivalPrediction[] = [];

  for (const line of RAIL_LINES) {
    const service = SERVICE[line];
    for (let train = 0; train < service.trains; train++) {
      const trainId = String(service.firstTrainId + train);
      const tripNumber = currentTripNumber(line, train, now);
      trains.push(describeTrain(getTrip(line, train, tripNumber), trainId, now, updatedAt));
      // Green's trips are short enough that a train laps itself within the horizon.
      for (let ahead = 0; ahead < 4; ahead++) {
        predictions.push(...predictTrip(getTrip(line, train, tripNumber + ahead), trainId, now));
      }
    }
  }

  const arrivalsByStation = groupArrivals(predictions);
  for (const [stationId, rows] of Object.entries(arrivalsByStation)) {
    const shown = new Map<string, number>();
    arrivalsByStation[stationId] = rows.filter((row) => {
      const key = `${row.line}-${row.direction}`;
      const count = (shown.get(key) ?? 0) + 1;
      shown.set(key, count);
      return count <= PREDICTIONS_PER_DIRECTION;
    });
  }
  return { trains, arrivalsByStation };
}

// ---------------------------------------------------------------------------
// Bus simulation
// ---------------------------------------------------------------------------

interface BusCorridor {
  routeId: string;
  buses: number;
  firstBusId: number;
  /** Simplified from MARTA's static GTFS shapes. */
  path: LngLat[];
}

const BUS_CORRIDORS: BusCorridor[] = [
  {
    // Peachtree Rd / Peachtree St: Lenox - Buckhead - Arts Center
    routeId: '23',
    buses: 4,
    firstBusId: 1701,
    path: [
      [-84.36197, 33.85052], [-84.36331, 33.84939], [-84.3643, 33.84902], [-84.36573, 33.84895],
      [-84.36643, 33.8486], [-84.36809, 33.84684], [-84.36899, 33.84512], [-84.37187, 33.84353],
      [-84.37526, 33.84124], [-84.377, 33.84044], [-84.37878, 33.84012], [-84.38019, 33.83909],
      [-84.38102, 33.83797], [-84.38297, 33.8339], [-84.38739, 33.82953], [-84.38749, 33.82284],
      [-84.38907, 33.81781], [-84.39018, 33.8164], [-84.39149, 33.81525], [-84.39216, 33.814],
      [-84.39246, 33.81306], [-84.39227, 33.81161], [-84.3935, 33.80853], [-84.39382, 33.80711],
      [-84.39391, 33.80571], [-84.39288, 33.80267], [-84.39237, 33.79985], [-84.39127, 33.79853],
      [-84.38981, 33.79756], [-84.38792, 33.79672], [-84.38763, 33.79454], [-84.38516, 33.79066],
    ],
  },
  {
    // Donald Lee Hollowell Pkwy - North Ave - Ponce de Leon Ave
    routeId: '2',
    buses: 4,
    firstBusId: 1801,
    path: [
      [-84.423, 33.77318], [-84.41441, 33.77303], [-84.40942, 33.77318], [-84.40394, 33.77003],
      [-84.40157, 33.77016], [-84.39899, 33.77122], [-84.3981, 33.77137], [-84.38741, 33.77124],
      [-84.37176, 33.77118], [-84.37091, 33.77365], [-84.37019, 33.77383], [-84.36486, 33.77333],
      [-84.36292, 33.77381], [-84.35255, 33.77382], [-84.35252, 33.76906], [-84.35044, 33.76987],
      [-84.34902, 33.76992], [-84.34923, 33.76224],
    ],
  },
  {
    // Virginia-Highland - 10th St - Northside Dr - Collier Rd
    routeId: '11',
    buses: 4,
    firstBusId: 1901,
    path: [
      [-84.33898, 33.7914], [-84.33953, 33.79312], [-84.34135, 33.79313], [-84.34456, 33.79516],
      [-84.34711, 33.79568], [-84.35002, 33.79682], [-84.35169, 33.79301], [-84.35305, 33.79215],
      [-84.35504, 33.79152], [-84.35541, 33.79098], [-84.35565, 33.78934], [-84.35432, 33.78238],
      [-84.3668, 33.78151], [-84.36905, 33.78051], [-84.36939, 33.77952], [-84.37281, 33.7795],
      [-84.37278, 33.78178], [-84.384, 33.78172], [-84.40749, 33.78155], [-84.40746, 33.78712],
      [-84.40788, 33.79062], [-84.40782, 33.80028], [-84.41799, 33.80062], [-84.42024, 33.80216],
      [-84.4219, 33.80467], [-84.4236, 33.80482], [-84.42435, 33.80539], [-84.42491, 33.80667],
      [-84.42515, 33.80821], [-84.42693, 33.81016],
    ],
  },
  {
    // Boulevard - Monroe Dr, beside the Eastside BeltLine
    routeId: '7',
    buses: 4,
    firstBusId: 2001,
    path: [
      [-84.36823, 33.7341], [-84.3681, 33.74391], [-84.37226, 33.7435], [-84.37479, 33.74349],
      [-84.37772, 33.74365], [-84.3793, 33.74395], [-84.37952, 33.74976], [-84.37357, 33.75068],
      [-84.37429, 33.75286], [-84.37429, 33.75876], [-84.37207, 33.75934], [-84.37172, 33.77141],
      [-84.37091, 33.77365], [-84.37082, 33.77524], [-84.36724, 33.78651], [-84.36695, 33.79216],
      [-84.36742, 33.79522], [-84.36902, 33.79703], [-84.36824, 33.79819], [-84.36757, 33.80085],
      [-84.36715, 33.80311], [-84.36745, 33.80511], [-84.36599, 33.80774], [-84.36581, 33.80934],
      [-84.36677, 33.81145], [-84.36662, 33.8159], [-84.36755, 33.8204], [-84.36725, 33.82358],
    ],
  },
];

const busTracks = BUS_CORRIDORS.map((corridor) => buildTrack(corridor.path));

const BUS_HOP_M = 420;
const BUS_MOVE_S = 55;
const BUS_STOP_S = 17;

/** Buses shuttle along their corridor, hopping from stop to stop. */
export function getSimulatedBuses(nowMs = Date.now()): BusVehicle[] {
  const now = nowMs / 1000;
  const updatedAt = new Date(nowMs).toISOString();

  return BUS_CORRIDORS.flatMap((corridor, corridorIndex) => {
    const track = busTracks[corridorIndex];
    const hops = Math.round(track.length / BUS_HOP_M);
    const hopMeters = track.length / hops;
    const hopSeconds = BUS_MOVE_S + BUS_STOP_S;
    const roundTrip = 2 * hops * hopSeconds;

    return Array.from({ length: corridor.buses }, (_, index): BusVehicle => {
      const id = String(corridor.firstBusId + index);
      const spacing = (index + hash01(`bus-${id}`) * 0.4) / corridor.buses;
      const phase = modulo(now + spacing * roundTrip, roundTrip);
      const hop = Math.floor(phase / hopSeconds);
      const { meters, speed } = travel(hopMeters, BUS_MOVE_S, phase - hop * hopSeconds);
      const travelled = hop * hopMeters + meters;
      const outbound = hop < hops;
      return {
        id,
        routeId: corridor.routeId,
        label: id,
        ...placeOnTrack(track, outbound ? travelled : 2 * track.length - travelled, outbound),
        speedMps: Math.round(speed * 10) / 10,
        isRealtime: false,
        updatedAt,
      };
    });
  });
}

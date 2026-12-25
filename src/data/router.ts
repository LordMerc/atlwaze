import type {
  CardinalDirection,
  MartaRailLine,
  PlannedTrip,
  TrainArrivalPrediction,
  TrainVehicle,
  TripLeg,
} from '../shared/types';
import { getStationTrackProgress, getStationVertexIndex, LINES, RAIL_LINES } from './lines';
import { STATIONS_BY_ID } from './stations';

const TRANSFER_MINUTES = 5;
const DEFAULT_RUN_MINUTES = 2.5;

/** Scheduled minutes between adjacent stations, from MARTA's GTFS timetable (avg ~2.4). */
const RUN_MINUTES: Record<string, number> = {
  // Red Line, north branch
  'NORTH_SPRINGS>SANDY_SPRINGS': 2,
  'SANDY_SPRINGS>DUNWOODY': 2,
  'DUNWOODY>MEDICAL_CENTER': 2,
  'MEDICAL_CENTER>BUCKHEAD': 5,
  'BUCKHEAD>LINDBERGH_CENTER': 4,
  // Gold Line, northeast branch
  'DORAVILLE>CHAMBLEE': 3,
  'CHAMBLEE>BROOKHAVEN_OGLETHORPE': 4,
  'BROOKHAVEN_OGLETHORPE>LENOX': 3,
  'LENOX>LINDBERGH_CENTER': 3,
  // Red + Gold trunk
  'LINDBERGH_CENTER>ARTS_CENTER': 4,
  'ARTS_CENTER>MIDTOWN': 2,
  'MIDTOWN>NORTH_AVENUE': 1,
  'NORTH_AVENUE>CIVIC_CENTER': 1,
  'CIVIC_CENTER>PEACHTREE_CENTER': 1,
  'PEACHTREE_CENTER>FIVE_POINTS': 2,
  'FIVE_POINTS>GARNETT': 2,
  'GARNETT>WEST_END': 3,
  'WEST_END>OAKLAND_CITY': 2,
  'OAKLAND_CITY>LAKEWOOD_FT_MCPHERSON': 2,
  'LAKEWOOD_FT_MCPHERSON>EAST_POINT': 3,
  'EAST_POINT>COLLEGE_PARK': 3,
  'COLLEGE_PARK>AIRPORT': 2,
  // Blue Line, west branch
  'HAMILTON_E_HOLMES>WEST_LAKE': 3,
  'WEST_LAKE>ASHBY': 3,
  // Green Line, Proctor Creek branch
  'BANKHEAD>ASHBY': 4,
  // Blue + Green core
  'ASHBY>VINE_CITY': 1,
  'VINE_CITY>GWCC_CNN_CENTER': 1,
  'GWCC_CNN_CENTER>FIVE_POINTS': 1,
  'FIVE_POINTS>GEORGIA_STATE': 1,
  'GEORGIA_STATE>KING_MEMORIAL': 2,
  'KING_MEMORIAL>INMAN_PARK_REYNOLDSTOWN': 3,
  'INMAN_PARK_REYNOLDSTOWN>EDGEWOOD_CANDLER_PARK': 2,
  // Blue Line, east branch
  'EDGEWOOD_CANDLER_PARK>EAST_LAKE': 3,
  'EAST_LAKE>DECATUR': 3,
  'DECATUR>AVONDALE': 4,
  'AVONDALE>KENSINGTON': 3,
  'KENSINGTON>INDIAN_CREEK': 2,
};

/**
 * Tiny per-stop cost that only breaks ties on shared track. Some Red and Green trains stop
 * short of their full route, so Gold and Blue are the safer pick when both work.
 */
const TIE_BREAK: Record<MartaRailLine, number> = { RED: 0.001, GOLD: 0, BLUE: 0, GREEN: 0.001 };

function runMinutes(a: string, b: string): number {
  return RUN_MINUTES[`${a}>${b}`] ?? RUN_MINUTES[`${b}>${a}`] ?? DEFAULT_RUN_MINUTES;
}

/** Being at a station on (or waiting for) a given line. */
interface RouteNode {
  stationId: string;
  line: MartaRailLine;
}

interface Visit {
  node: RouteNode;
  cost: number;
  previous: Visit | null;
}

const nodeKey = ({ stationId, line }: RouteNode): string => `${line}:${stationId}`;

function neighbors({ stationId, line }: RouteNode): { node: RouteNode; cost: number }[] {
  const { stationIds } = LINES[line];
  const index = stationIds.indexOf(stationId);
  const result = [stationIds[index - 1], stationIds[index + 1]]
    .filter((id) => id !== undefined)
    .map((id) => ({
      node: { stationId: id, line },
      cost: runMinutes(stationId, id) + TIE_BREAK[line],
    }));

  const station = STATIONS_BY_ID[stationId];
  if (station.isTransferHub) {
    for (const other of station.lines) {
      if (other !== line) {
        result.push({ node: { stationId, line: other }, cost: TRANSFER_MINUTES });
      }
    }
  }
  return result;
}

/** Dijkstra over (station, line) nodes. Boarding any line at the origin is free. */
function findFastestPath(fromStationId: string, toStationId: string): RouteNode[] | null {
  const best = new Map<string, number>();
  const settled = new Set<string>();
  const queue: Visit[] = [];

  const visit = (node: RouteNode, cost: number, previous: Visit | null): void => {
    const key = nodeKey(node);
    if (cost < (best.get(key) ?? Infinity)) {
      best.set(key, cost);
      queue.push({ node, cost, previous });
    }
  };

  for (const line of RAIL_LINES) {
    if (STATIONS_BY_ID[fromStationId].lines.includes(line)) {
      visit({ stationId: fromStationId, line }, 0, null);
    }
  }

  while (queue.length > 0) {
    // The graph has ~60 nodes, so sorting is simpler than a heap and plenty fast.
    queue.sort((a, b) => a.cost - b.cost);
    const current = queue.shift()!;
    const key = nodeKey(current.node);
    if (settled.has(key)) continue;
    settled.add(key);

    if (current.node.stationId === toStationId) {
      const path: RouteNode[] = [];
      for (let step: Visit | null = current; step; step = step.previous) path.unshift(step.node);
      return path;
    }
    for (const { node, cost } of neighbors(current.node)) {
      visit(node, current.cost + cost, current);
    }
  }
  return null;
}

function buildLeg(line: MartaRailLine, stationIds: string[]): TripLeg {
  const { stationIds: lineStations, terminusA, terminusB } = LINES[line];
  const fromStationId = stationIds[0];
  const toStationId = stationIds[stationIds.length - 1];
  const towardB = lineStations.indexOf(toStationId) > lineStations.indexOf(fromStationId);
  const [directionA, directionB]: [CardinalDirection, CardinalDirection] =
    line === 'RED' || line === 'GOLD' ? ['N', 'S'] : ['W', 'E'];

  let estimatedMinutes = 0;
  for (let i = 1; i < stationIds.length; i++) {
    estimatedMinutes += runMinutes(stationIds[i - 1], stationIds[i]);
  }

  return {
    line,
    fromStationId,
    toStationId,
    stationIds,
    stopsCount: stationIds.length - 1,
    estimatedMinutes,
    direction: towardB ? directionB : directionA,
    headsign: towardB ? terminusB : terminusA,
  };
}

/** Track geometry ([lng, lat][]) covered by one leg, in travel order. */
export function getLegCoordinates(
  leg: Pick<TripLeg, 'line' | 'fromStationId' | 'toStationId'>,
): [number, number][] {
  const from = getStationVertexIndex(leg.line, leg.fromStationId);
  const to = getStationVertexIndex(leg.line, leg.toStationId);
  if (from < 0 || to < 0) return [];
  const section = LINES[leg.line].coordinates.slice(Math.min(from, to), Math.max(from, to) + 1);
  return from <= to ? section : section.reverse();
}

/**
 * Fastest MARTA rail trip between two stations. `totalMinutes` includes transfer time but not
 * the initial wait. Returns null for unknown stations or when origin and destination match.
 */
export function planMartaTrip(fromStationId: string, toStationId: string): PlannedTrip | null {
  if (!STATIONS_BY_ID[fromStationId] || !STATIONS_BY_ID[toStationId]) return null;
  if (fromStationId === toStationId) return null;

  const path = findFastestPath(fromStationId, toStationId);
  if (!path) return null;

  // A transfer repeats the station on a new line, which starts a new run.
  const runs: { line: MartaRailLine; stationIds: string[] }[] = [];
  for (const { line, stationId } of path) {
    const run = runs[runs.length - 1];
    if (run?.line === line) run.stationIds.push(stationId);
    else runs.push({ line, stationIds: [stationId] });
  }

  const legs = runs.map(({ line, stationIds }) => buildLeg(line, stationIds));
  const transfers = legs.length - 1;
  return {
    fromStationId,
    toStationId,
    totalMinutes:
      legs.reduce((sum, leg) => sum + leg.estimatedMinutes, 0) + transfers * TRANSFER_MINUTES,
    totalStops: legs.reduce((sum, leg) => sum + leg.stopsCount, 0),
    transfers,
    legs,
    // Legs meet at the same station vertex, so drop the repeat.
    pathCoordinates: legs.flatMap((leg, index) => getLegCoordinates(leg).slice(index === 0 ? 0 : 1)),
  };
}

export interface BoardingTrainMatch {
  trainId: string;
  line: MartaRailLine;
  waitingSeconds: number;
  waitingTimeText: string;
  isTracked: boolean;
}

function oppositeDirection(dir: CardinalDirection): CardinalDirection {
  switch (dir) {
    case 'N':
      return 'S';
    case 'S':
      return 'N';
    case 'E':
      return 'W';
    case 'W':
      return 'E';
  }
}

/** True when a leg boards at the terminus where trains turn around to start this direction. */
function isStartingTerminus(leg: TripLeg): boolean {
  const stationIds = LINES[leg.line].stationIds;
  const forward = leg.direction === 'S' || leg.direction === 'E';
  return forward
    ? leg.fromStationId === stationIds[0]
    : leg.fromStationId === stationIds[stationIds.length - 1];
}

/** Estimates seconds for a train to reach `targetStationId` from its current `nextStationId`. */
function estimateSecondsToStation(train: TrainVehicle, targetStationId: string): number {
  const stationIds = LINES[train.line].stationIds;
  const nextIdx = stationIds.indexOf(train.nextStationId);
  const targetIdx = stationIds.indexOf(targetStationId);
  if (nextIdx < 0 || targetIdx < 0 || nextIdx === targetIdx) return train.waitingSeconds;

  const step = targetIdx > nextIdx ? 1 : -1;
  let extraMinutes = 0;
  for (let i = nextIdx; i !== targetIdx; i += step) {
    extraMinutes += runMinutes(stationIds[i], stationIds[i + step]);
  }
  return train.waitingSeconds + Math.round(extraMinutes * 60);
}

/**
 * Finds the next incoming train for Leg 1 of a planned trip, preferring live station
 * arrival predictions and falling back to terminus turnarounds or the closest approaching
 * train on the track.
 */
export function findNextBoardingTrain(
  trip: PlannedTrip | null,
  originArrivals: readonly TrainArrivalPrediction[],
  trains: readonly TrainVehicle[],
): BoardingTrainMatch | null {
  const firstLeg = trip?.legs[0];
  if (!firstLeg) return null;

  const atTerminus = isStartingTerminus(firstLeg);
  const inboundDir = oppositeDirection(firstLeg.direction);

  const matchingArrivals = originArrivals
    .filter((a) => a.line === firstLeg.line && a.direction === firstLeg.direction)
    .sort((a, b) => a.waitingSeconds - b.waitingSeconds);

  if (matchingArrivals.length > 0) {
    const next = matchingArrivals[0];
    return {
      trainId: next.trainId,
      line: firstLeg.line,
      waitingSeconds: next.waitingSeconds,
      waitingTimeText: next.waitingTimeText,
      isTracked: trains.some((t) => t.id === next.trainId),
    };
  }

  // At a terminus (e.g. Airport heading North), MARTA often reports the inbound train
  // arriving into the terminus before flipping it to the outbound direction.
  if (atTerminus) {
    const inboundArrivals = originArrivals
      .filter((a) => a.line === firstLeg.line && a.direction === inboundDir)
      .sort((a, b) => a.waitingSeconds - b.waitingSeconds);

    if (inboundArrivals.length > 0) {
      const next = inboundArrivals[0];
      return {
        trainId: next.trainId,
        line: firstLeg.line,
        waitingSeconds: next.waitingSeconds,
        waitingTimeText: next.waitingTimeText,
        isTracked: trains.some((t) => t.id === next.trainId),
      };
    }
  }

  const fromProg = getStationTrackProgress(firstLeg.line, firstLeg.fromStationId);
  const findClosestOnTrack = (dir: CardinalDirection): TrainVehicle | null => {
    const forward = dir === 'S' || dir === 'E';
    let closest: TrainVehicle | null = null;
    let closestGap = Infinity;

    for (const train of trains) {
      if (train.line !== firstLeg.line || train.direction !== dir) continue;
      // Once a train the feed has dropped is due, nothing says where it is or when it leaves.
      if (train.held && train.waitingSeconds <= 0) continue;
      const approaching = forward
        ? train.progress <= fromProg + 0.015
        : train.progress >= fromProg - 0.015;
      if (!approaching) continue;
      const gap = Math.abs(fromProg - train.progress);
      if (gap < closestGap) {
        closestGap = gap;
        closest = train;
      }
    }
    return closest;
  };

  const closest =
    findClosestOnTrack(firstLeg.direction) ?? (atTerminus ? findClosestOnTrack(inboundDir) : null);
  if (!closest) return null;

  const estimatedSeconds = estimateSecondsToStation(closest, firstLeg.fromStationId);
  return {
    trainId: closest.id,
    line: firstLeg.line,
    waitingSeconds: estimatedSeconds,
    waitingTimeText:
      closest.nextStationId === firstLeg.fromStationId && closest.status === 'BOARDING'
        ? 'BRD'
        : '',
    isTracked: true,
  };
}

/** Formats a unix timestamp (ms) into a concise local clock time like "9:12 PM". */
export function formatClockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

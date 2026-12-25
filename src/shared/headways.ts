import { LINES, RAIL_LINES } from '../data/lines';
import type { CardinalDirection, MartaRailLine, TrainVehicle } from './types';

export interface HeadwayAlert {
  id: string;
  line: MartaRailLine;
  direction: CardinalDirection;
  kind: 'bunched' | 'gap';
  minutesApart: number;
  /** The leading train, then the one following it. */
  trainIds: string[];
  summary: string;
  /** The following train's next stop. */
  stationName: string;
}

export interface LineHealth {
  line: MartaRailLine;
  activeTrains: number;
  /** Mean spacing over both directions; null when no direction has two trains to compare. */
  avgHeadwayMin: number | null;
  /** A line with both problems reports 'gap', the one that keeps riders waiting. */
  status: 'good' | 'bunched' | 'gap';
  alerts: HeadwayAlert[];
}

export interface SystemHealthSummary {
  status: 'good' | 'attention';
  totalAlerts: number;
  bunchedCount: number;
  gapCount: number;
  byLine: Record<MartaRailLine, LineHealth>;
  alerts: HeadwayAlert[];
}

const BUNCHED_BELOW_MIN = 2.5;
const GAP_ABOVE_MIN = 18;
/** A train standing longer than this before it leaves is not the next one out: others leave first. */
const LEAVES_WITHIN_MIN = 10;

/** Approximate end-to-end running time. */
const LINE_RUNTIME_MIN: Record<MartaRailLine, number> = { RED: 38, GOLD: 38, BLUE: 30, GREEN: 14 };

const DIRECTIONS: Record<MartaRailLine, readonly CardinalDirection[]> = {
  RED: ['N', 'S'],
  GOLD: ['N', 'S'],
  BLUE: ['E', 'W'],
  GREEN: ['E', 'W'],
};

const DIRECTION_LABEL: Record<CardinalDirection, string> = {
  N: 'Northbound',
  S: 'Southbound',
  E: 'Eastbound',
  W: 'Westbound',
};

const roundToTenth = (value: number): number => Math.round(value * 10) / 10;

/**
 * Estimated minutes since a train left its first station. It is negative for a train still
 * waiting to depart, so a layover beside a train that just left is not mistaken for bunching.
 */
function minutesIntoTrip(train: TrainVehicle): number {
  // Progress runs from terminus A to B: southbound on Red/Gold, eastbound on Blue/Green.
  const forward = train.direction === 'S' || train.direction === 'E';
  const origin = LINES[train.line].stationIds.at(forward ? 0 : -1);
  const waiting = Math.max(0, train.waitingSeconds) / 60;
  if (train.nextStationId === origin) return -waiting;
  const travelled = (forward ? train.progress : 1 - train.progress) * LINE_RUNTIME_MIN[train.line];
  // A trip can also start partway along the line; a train standing there has yet to leave.
  const standing = train.status === 'BOARDING' && train.speedMps === 0;
  return standing ? travelled - waiting : travelled;
}

function createAlert(
  kind: HeadwayAlert['kind'],
  leader: TrainVehicle,
  follower: TrainVehicle,
  minutes: number,
): HeadwayAlert {
  const { line, direction, nextStationName: stationName } = follower;
  const minutesApart = roundToTenth(minutes);
  const service = `${LINES[line].shortName} ${DIRECTION_LABEL[direction]}`;
  return {
    id: `${kind}-${line}-${direction}-${leader.id}-${follower.id}`,
    line,
    direction,
    kind,
    minutesApart,
    trainIds: [leader.id, follower.id],
    summary:
      kind === 'bunched'
        ? `${service}: 2 trains bunched ~${minutesApart} min apart near ${stationName}`
        : `${service}: ~${Math.round(minutes)} min gap before the next train near ${stationName}`,
    stationName,
  };
}

function analyzeLine(line: MartaRailLine, trains: readonly TrainVehicle[]): LineHealth {
  const active = trains.filter((train) => train.line === line && Number.isFinite(train.progress));
  const headways: number[] = [];
  const alerts: HeadwayAlert[] = [];

  for (const direction of DIRECTIONS[line]) {
    // Once a train the feed has dropped is due, it is on the map but has no known place in the spacing.
    const inOrder = active
      .filter((train) => train.direction === direction && !(train.held && train.waitingSeconds <= 0))
      .map((train) => ({ train, minutes: minutesIntoTrip(train) }))
      .filter(({ minutes }) => minutes >= -LEAVES_WITHIN_MIN)
      .sort((a, b) => b.minutes - a.minutes);

    for (let i = 1; i < inOrder.length; i++) {
      const leader = inOrder[i - 1];
      const follower = inOrder[i];
      const headway = leader.minutes - follower.minutes;
      headways.push(headway);
      if (headway < BUNCHED_BELOW_MIN) {
        alerts.push(createAlert('bunched', leader.train, follower.train, headway));
      } else if (headway > GAP_ABOVE_MIN) {
        alerts.push(createAlert('gap', leader.train, follower.train, headway));
      }
    }
  }

  const total = headways.reduce((sum, headway) => sum + headway, 0);
  return {
    line,
    activeTrains: active.length,
    avgHeadwayMin: headways.length > 0 ? roundToTenth(total / headways.length) : null,
    status: alerts.some(({ kind }) => kind === 'gap') ? 'gap' : alerts.length > 0 ? 'bunched' : 'good',
    alerts,
  };
}

/** Estimates the spacing between consecutive trains on each line and flags bunches and gaps. */
export function analyzeHeadways(trains: readonly TrainVehicle[]): SystemHealthSummary {
  const byLine: Record<MartaRailLine, LineHealth> = {
    RED: analyzeLine('RED', trains),
    GOLD: analyzeLine('GOLD', trains),
    BLUE: analyzeLine('BLUE', trains),
    GREEN: analyzeLine('GREEN', trains),
  };
  const alerts = RAIL_LINES.flatMap((line) => byLine[line].alerts);
  const bunchedCount = alerts.filter(({ kind }) => kind === 'bunched').length;
  return {
    status: alerts.length > 0 ? 'attention' : 'good',
    totalAlerts: alerts.length,
    bunchedCount,
    gapCount: alerts.length - bunchedCount,
    byLine,
    alerts,
  };
}

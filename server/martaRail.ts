import { LINES, RAIL_LINES, STATIONS_BY_ID, findStationByApiName } from '../src/data/index';
import type {
  CardinalDirection,
  MartaRailLine,
  StationInfo,
  TrainArrivalPrediction,
  TrainVehicle,
  TrainsApiResponse,
} from '../src/shared/types';
import {
  carCountFor,
  getSimulatedRail,
  groupArrivals,
  isForward,
  isLineDirection,
  lineLengthM,
  locateApproachingTrain,
  positionAtProgress,
  statusFor,
  waitingText,
} from './simulator';

const FEED_URL =
  'https://developerservices.itsmarta.com/mcsmrail/itsmarta/railrealtimearrivals/developerservices/traindata';
const CACHE_MS = 10_000;
const TIMEOUT_MS = 6_000;

/** Rows this far past due are trains that have already left. */
const DEPARTED_AFTER_S = 45;
/** A train waiting at its first station appears on the map this long before departure. */
const SHOW_BEFORE_DEPARTURE_S = 10 * 60;
/** Slack before a scheduled-only train is considered not to be running yet. */
const SCHEDULED_SLACK_S = 2 * 60;
/** Prediction noise smaller than this must not move a train backwards. */
const MAX_BACKTRACK_M = 1_200;
const FORGET_POSITION_AFTER_MS = 2 * 60_000;

interface Arrival {
  station: StationInfo;
  line: MartaRailLine;
  direction: CardinalDirection;
  destination: string;
  trainId: string;
  /** As of the moment the feed was fetched. */
  waitingSeconds: number;
  isRealtime: boolean;
}

type LiveResult = { arrivals: Arrival[]; fetchedAt: number } | { failure: string };

export function hasMartaApiKey(): boolean {
  return Boolean(process.env.MARTA_API_KEY?.trim());
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

const warnedStations = new Set<string>();

function parseRow(row: unknown): Arrival | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const fields = row as Record<string, unknown>;
  const text = (name: string) => String(fields[name] ?? '').trim();

  const line = RAIL_LINES.find((id) => id === text('LINE').toUpperCase());
  const direction = text('DIRECTION').toUpperCase();
  const trainId = text('TRAIN_ID');
  const waitingSeconds = Number.parseInt(text('WAITING_SECONDS'), 10);
  if (!line || !isLineDirection(line, direction) || !trainId || !Number.isFinite(waitingSeconds)) {
    return undefined;
  }

  const stationName = text('STATION');
  const station = findStationByApiName(stationName);
  if (!station) {
    if (!warnedStations.has(stationName)) {
      warnedStations.add(stationName);
      console.warn(`[rail] ignoring unknown station "${stationName}"`);
    }
    return undefined;
  }

  return {
    station,
    line,
    direction,
    destination: text('DESTINATION'),
    trainId,
    waitingSeconds,
    isRealtime: text('IS_REALTIME').toLowerCase() !== 'false',
  };
}

async function loadLive(key: string): Promise<LiveResult> {
  try {
    const response = await fetch(`${FEED_URL}?apiKey=${encodeURIComponent(key)}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      console.warn(`[rail] live feed returned HTTP ${response.status}`);
      // MARTA answers 400 "Invalid API Key" for a bad key.
      return {
        failure: [400, 401, 403].includes(response.status)
          ? 'MARTA rejected the request; check MARTA_API_KEY'
          : `MARTA's rail feed returned HTTP ${response.status}`,
      };
    }
    const body: unknown = await response.json();
    if (!Array.isArray(body)) {
      console.warn('[rail] live feed returned an unexpected response');
      return { failure: "MARTA's rail feed returned an unexpected response" };
    }
    const arrivals = body.map(parseRow).filter((row) => row !== undefined);
    if (arrivals.length === 0) return { failure: "MARTA's rail feed listed no trains" };
    return { arrivals, fetchedAt: Date.now() };
  } catch (error) {
    // Log the message only: the request URL contains the key.
    console.warn(`[rail] live feed failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    return { failure: "MARTA's rail feed is unreachable" };
  }
}

let cached: { result: Promise<LiveResult>; expiresAt: number } | undefined;

// ---------------------------------------------------------------------------
// Turning arrival rows into trains
// ---------------------------------------------------------------------------

const lastProgress = new Map<string, { progress: number; at: number }>();

/** Holds a train in place when a revised prediction would nudge it backwards. */
function steadyProgress(line: MartaRailLine, key: string, progress: number, forward: boolean, now: number): number {
  const previous = lastProgress.get(key);
  let steady = progress;
  if (previous && now - previous.at < FORGET_POSITION_AFTER_MS) {
    const backtrack = (forward ? previous.progress - progress : progress - previous.progress) * lineLengthM(line);
    if (backtrack > 0 && backtrack < MAX_BACKTRACK_M) steady = previous.progress;
  }
  lastProgress.set(key, { progress: steady, at: now });
  return steady;
}

function terminalNameFor(line: MartaRailLine, forward: boolean): string {
  const ids = LINES[line].stationIds;
  return STATIONS_BY_ID[forward ? ids[ids.length - 1] : ids[0]].name;
}

function buildTrain(arrivals: Arrival[], now: number, updatedAt: string): TrainVehicle | undefined {
  // Stations off this line's map cannot place a train.
  const next = arrivals
    .filter(({ station, line }) => LINES[line].stationIds.includes(station.id))
    .reduce<Arrival | undefined>((a, b) => (a && a.waitingSeconds <= b.waitingSeconds ? a : b), undefined);
  if (!next) return undefined;

  const { line, direction, station, trainId } = next;
  const waitingSeconds = Math.max(0, Math.round(next.waitingSeconds));
  const approach = locateApproachingTrain(line, direction, station.id, waitingSeconds);
  if (!approach) return undefined;

  if (approach.atOrigin && waitingSeconds > SHOW_BEFORE_DEPARTURE_S) return undefined;
  if (!approach.atOrigin && !next.isRealtime && approach.excessSeconds > SCHEDULED_SLACK_S) return undefined;

  const forward = isForward(line, direction);
  const progress = steadyProgress(line, `${line}-${trainId}-${direction}`, approach.progress, forward, now);

  return {
    id: trainId,
    line,
    direction,
    destination: next.destination || terminalNameFor(line, forward),
    ...positionAtProgress(line, direction, progress, approach.speedMps),
    nextStationId: station.id,
    nextStationName: station.name,
    waitingSeconds,
    status: approach.atOrigin ? 'BOARDING' : statusFor(waitingSeconds),
    isRealtime: next.isRealtime,
    carCount: carCountFor(line, trainId),
    updatedAt,
  };
}

function buildLiveResponse(arrivals: Arrival[], fetchedAt: number): TrainsApiResponse {
  const now = Date.now();
  // Count down since the fetch, so trains keep moving while the feed is cached.
  const elapsed = (now - fetchedAt) / 1000;
  const updatedAt = new Date(fetchedAt).toISOString();
  const current = arrivals
    .map((row) => ({ ...row, waitingSeconds: row.waitingSeconds - elapsed }))
    .filter((row) => row.waitingSeconds > -DEPARTED_AFTER_S);

  const groups = new Map<string, Arrival[]>();
  for (const row of current) {
    const key = `${row.trainId}-${row.line}-${row.direction}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }

  // The feed can list a train's return trip too; only its earliest group is where it is now.
  const earliest = new Map<string, { rows: Arrival[]; soonest: number }>();
  for (const rows of groups.values()) {
    const soonest = Math.min(...rows.map((row) => row.waitingSeconds));
    const best = earliest.get(rows[0].trainId);
    if (!best || soonest < best.soonest) earliest.set(rows[0].trainId, { rows, soonest });
  }

  const trains = [...earliest.values()]
    .map(({ rows }) => buildTrain(rows, now, updatedAt))
    .filter((train) => train !== undefined);
  for (const [key, { at }] of lastProgress) {
    if (now - at > FORGET_POSITION_AFTER_MS) lastProgress.delete(key);
  }

  const predictions = current.map((row): TrainArrivalPrediction => {
    const waitingSeconds = Math.max(0, Math.round(row.waitingSeconds));
    return {
      stationId: row.station.id,
      stationName: row.station.name,
      line: row.line,
      direction: row.direction,
      destination: row.destination || terminalNameFor(row.line, isForward(row.line, row.direction)),
      waitingSeconds,
      waitingTimeText: waitingText(waitingSeconds),
      nextArrivalTime: new Date(now + waitingSeconds * 1000).toISOString(),
      trainId: row.trainId,
      isRealtime: row.isRealtime,
    };
  });

  return { source: 'live', updatedAt, trains, arrivalsByStation: groupArrivals(predictions) };
}

export async function getTrains(): Promise<TrainsApiResponse> {
  const key = process.env.MARTA_API_KEY?.trim();
  let notice = 'Showing simulated trains. Set MARTA_API_KEY in .env to see live MARTA rail data.';

  if (key) {
    // Caching the promise shares one request between callers, and failures back off too.
    if (!cached || Date.now() >= cached.expiresAt) {
      cached = { result: loadLive(key), expiresAt: Date.now() + CACHE_MS };
    }
    const live = await cached.result;
    if ('arrivals' in live) return buildLiveResponse(live.arrivals, live.fetchedAt);
    notice = `Showing simulated trains: ${live.failure}.`;
  }

  return { source: 'simulated', updatedAt: new Date().toISOString(), ...getSimulatedRail(), notice };
}

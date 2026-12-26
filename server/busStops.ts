import { createHash } from 'node:crypto';
import { createInflateRaw, inflateRawSync } from 'node:zlib';

const GTFS_URL = 'https://itsmarta.com/google_transit_feed/google_transit.zip';
/** The archive is about 24 MB, so it gets far longer than the live feeds do. */
const DOWNLOAD_TIMEOUT_MS = 60_000;
const REFRESH_MS = 24 * 60 * 60 * 1000;
const MIN_RETRY_MS = 60_000;
const MAX_RETRY_MS = 30 * 60_000;

export interface BusStop {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

// --- ZIP -------------------------------------------------------------------

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_FILE_HEADER = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;

interface ZipEntry {
  deflated: boolean;
  data: Buffer;
}

function findZipEntry(zip: Buffer, fileName: string): ZipEntry {
  // The end record is 22 bytes plus an optional comment, so search backwards for it.
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== END_OF_CENTRAL_DIRECTORY) end--;
  if (end < 0) throw new Error('not a ZIP archive');

  const entryCount = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < entryCount; i++) {
    if (zip.readUInt32LE(at) !== CENTRAL_FILE_HEADER) throw new Error('corrupt ZIP directory');
    const method = zip.readUInt16LE(at + 10);
    const compressedSize = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const localHeader = zip.readUInt32LE(at + 42);

    if (zip.toString('utf8', at + 46, at + 46 + nameLength) === fileName) {
      if (method !== 0 && method !== 8) throw new Error(`${fileName}: unsupported ZIP method ${method}`);
      if (zip.readUInt32LE(localHeader) !== LOCAL_FILE_HEADER) throw new Error('corrupt ZIP entry');
      // The local header has its own name and extra lengths, which can differ from the directory's.
      const start =
        localHeader + 30 + zip.readUInt16LE(localHeader + 26) + zip.readUInt16LE(localHeader + 28);
      return { deflated: method === 8, data: zip.subarray(start, start + compressedSize) };
    }
    at += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error(`${fileName} is missing from the archive`);
}

// --- CSV -------------------------------------------------------------------

function splitCsvLine(line: string): string[] {
  if (!line.includes('"')) return line.split(',');
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (char === ',' && !quoted) {
      fields.push(field);
      field = '';
    } else {
      field += char;
    }
  }
  fields.push(field);
  return fields;
}

function findColumns(headerLine: string, names: string[]): number[] {
  const header = splitCsvLine(headerLine.replace(/^\uFEFF/, '').trimEnd());
  return names.map((name) => {
    const index = header.indexOf(name);
    if (index < 0) throw new Error(`missing column ${name}`);
    return index;
  });
}

// --- Stop names ------------------------------------------------------------

const KEEP_UPPERCASE = new Set([
  'NE', 'NW', 'SE', 'SW', 'MLK', 'MARTA', 'SR', 'US', 'GA', 'VA', 'CDC', 'CNN', 'GPTC', 'GSU', 'HQ', 'UPS', 'VFW',
]);

function formatWord(word: string): string {
  if (KEEP_UPPERCASE.has(word)) return word;
  if (/^\d/.test(word)) return word.toLowerCase(); // 10TH -> 10th
  if (word === 'DEKALB') return 'DeKalb';
  const mc = /^MC([A-Z])([A-Z]{2,})$/.exec(word);
  if (mc) return `Mc${mc[1]}${mc[2].toLowerCase()}`;
  return word[0] + word.slice(1).toLowerCase();
}

/** "PEACHTREE ST NE @ 10TH ST NE" -> "Peachtree St NE @ 10th St NE". Mixed-case names are kept. */
function formatStopName(raw: string): string {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (/[a-z]/.test(name)) return name;
  return name.replace(/[A-Z0-9][A-Z0-9']*/g, formatWord).replace(/\bPonce De Leon\b/g, 'Ponce de Leon');
}

// --- Loading ---------------------------------------------------------------

function parseStops(zip: Buffer): Map<string, BusStop> {
  const { deflated, data } = findZipEntry(zip, 'stops.txt');
  const lines = (deflated ? inflateRawSync(data) : data).toString('utf8').split(/\r?\n/);
  const [idCol, nameCol, latCol, lngCol] = findColumns(lines[0], [
    'stop_id', 'stop_name', 'stop_lat', 'stop_lon',
  ]);
  const parsed = new Map<string, BusStop>();
  for (const line of lines.slice(1)) {
    const fields = splitCsvLine(line);
    const id = fields[idCol];
    const lat = Number(fields[latCol]);
    const lng = Number(fields[lngCol]);
    if (!id || !lat || !lng) continue;
    parsed.set(id, { id, name: formatStopName(fields[nameCol]), lat, lng });
  }
  if (parsed.size === 0) throw new Error('stops.txt lists no stops');
  return parsed;
}

/**
 * Calls `onRow` with the named columns of each row. Files are inflated and read a chunk at a time,
 * which keeps the event loop free: stop_times.txt alone inflates to over 140 MB.
 */
async function streamCsv(
  zip: Buffer,
  fileName: string,
  columnNames: string[],
  onRow: (values: string[]) => void,
): Promise<void> {
  const { deflated, data } = findZipEntry(zip, fileName);
  if (!deflated) throw new Error(`${fileName} is not compressed`);
  const inflate = createInflateRaw({ chunkSize: 256 * 1024 });
  inflate.setEncoding('utf8');
  inflate.end(data);

  let columns: number[] | undefined;
  const readLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!columns) {
      columns = findColumns(line, columnNames);
    } else if (line) {
      const fields = splitCsvLine(line);
      onRow(columns.map((column) => fields[column] ?? ''));
    }
  };

  let partial = '';
  for await (const chunk of inflate) {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop() ?? '';
    for (const line of lines) readLine(line);
  }
  if (partial) readLine(partial);
}

/** Reads the stops of every trip, in order. Trips that share a stop pattern share one array. */
async function parseTripStops(zip: Buffer): Promise<Map<string, string[]>> {
  const patterns = new Map<string, string[]>();
  const trips = new Map<string, string[]>();
  let tripId = '';
  let stopIds: string[] = [];

  const finishTrip = () => {
    if (!tripId) return;
    const key = stopIds.join();
    const pattern = patterns.get(key) ?? stopIds;
    patterns.set(key, pattern);
    trips.set(tripId, pattern);
  };
  await streamCsv(zip, 'stop_times.txt', ['trip_id', 'stop_id'], ([rowTripId, stopId]) => {
    if (!rowTripId) return;
    // MARTA groups rows by trip and sorts them by stop_sequence.
    if (rowTripId !== tripId) {
      finishTrip();
      tripId = rowTripId;
      stopIds = [];
    }
    stopIds.push(stopId);
  });
  finishTrip();
  return trips;
}

/**
 * A road path in the direction of travel, as [lng, lat, lng, lat, ...] in millionths of a degree.
 * That is the feed's own precision; a Float32Array is the same size but rounds Atlanta's longitudes
 * to steps of 0.7 m, enough to skew the direction of short segments.
 */
type ShapePoints = Int32Array;
const MICRODEGREES = 1e6;
const METERS_PER_DEGREE = 111_195;
const DEG = Math.PI / 180;
/** Points that bend the path by less than this are dropped: well inside a lane, and a third the data. */
const SIMPLIFY_TOLERANCE_M = 1;

interface RouteShape {
  /** Names these exact points, so the map can keep a path for as long as it likes. */
  key: string;
  points: ShapePoints;
}

/**
 * Drops repeated points, which have no direction, and points that sit on the line between their
 * neighbours (Douglas-Peucker). Buses are snapped to what is left, and the map draws the same points.
 */
function simplifyShape(points: ShapePoints): ShapePoints {
  const count = points.length / 2;
  if (count < 3) return points;
  const metersPerLng = METERS_PER_DEGREE * Math.cos((points[1] / MICRODEGREES) * DEG);
  const x = (i: number) => (points[i * 2] / MICRODEGREES) * metersPerLng;
  const y = (i: number) => (points[i * 2 + 1] / MICRODEGREES) * METERS_PER_DEGREE;

  const keep = new Uint8Array(count);
  keep[0] = keep[count - 1] = 1;
  const pending: [first: number, last: number][] = [[0, count - 1]];
  for (let span = pending.pop(); span; span = pending.pop()) {
    const [first, last] = span;
    const runX = x(last) - x(first);
    const runY = y(last) - y(first);
    const lengthSq = runX * runX + runY * runY;
    let farthest = -1;
    let farthestSq = SIMPLIFY_TOLERANCE_M ** 2;
    for (let i = first + 1; i < last; i++) {
      const offX = x(i) - x(first);
      const offY = y(i) - y(first);
      // A path that returns to where it began has no line to measure from, only that point.
      const t = lengthSq > 0 ? Math.min(1, Math.max(0, (offX * runX + offY * runY) / lengthSq)) : 0;
      const distanceSq = (offX - runX * t) ** 2 + (offY - runY * t) ** 2;
      if (distanceSq > farthestSq) {
        farthest = i;
        farthestSq = distanceSq;
      }
    }
    if (farthest < 0) continue;
    keep[farthest] = 1;
    pending.push([first, farthest], [farthest, last]);
  }

  const kept: number[] = [];
  for (let i = 0; i < count; i++) {
    const lng = points[i * 2];
    const lat = points[i * 2 + 1];
    const repeated =
      kept.length > 0 && kept[kept.length - 2] === lng && kept[kept.length - 1] === lat;
    if (keep[i] && !repeated) kept.push(lng, lat);
  }
  return Int32Array.from(kept);
}

async function parseShapes(zip: Buffer): Promise<Map<string, RouteShape>> {
  const rows = new Map<string, { sequence: number; lng: number; lat: number }[]>();
  const columns = ['shape_id', 'shape_pt_lon', 'shape_pt_lat', 'shape_pt_sequence'];
  await streamCsv(zip, 'shapes.txt', columns, ([shapeId, lngText, latText, sequence]) => {
    const lng = Number(lngText);
    const lat = Number(latText);
    if (!shapeId || !lng || !lat) return;
    let points = rows.get(shapeId);
    if (!points) rows.set(shapeId, (points = []));
    points.push({ sequence: Number(sequence), lng, lat });
  });

  const shapes = new Map<string, RouteShape>();
  for (const [shapeId, rowPoints] of rows) {
    rowPoints.sort((a, b) => a.sequence - b.sequence);
    const raw = new Int32Array(rowPoints.length * 2);
    rowPoints.forEach(({ lng, lat }, i) => {
      raw[i * 2] = Math.round(lng * MICRODEGREES);
      raw[i * 2 + 1] = Math.round(lat * MICRODEGREES);
    });
    const points = simplifyShape(raw);
    const bytes = new Uint8Array(points.buffer, points.byteOffset, points.byteLength);
    const key = createHash('sha1').update(bytes).digest('hex').slice(0, 16);
    shapes.set(shapeId, { key, points });
  }
  if (shapes.size === 0) throw new Error('shapes.txt lists no shapes');
  return shapes;
}

/** Maps each trip straight to its shape. The few hundred shapes are shared by all 60,000 trips. */
async function parseTripShapes(zip: Buffer): Promise<Map<string, RouteShape>> {
  const shapes = await parseShapes(zip);
  const trips = new Map<string, RouteShape>();
  await streamCsv(zip, 'trips.txt', ['trip_id', 'shape_id'], ([tripId, shapeId]) => {
    const shape = shapes.get(shapeId);
    if (tripId && shape) trips.set(tripId, shape);
  });
  return trips;
}

let stops = new Map<string, BusStop>();
let tripStops = new Map<string, string[]>();
let tripShapes = new Map<string, RouteShape>();
let shapesByKey = new Map<string, RouteShape>();
let loading: Promise<void> | undefined;
let nextLoadAt = 0;
let failures = 0;

async function load(): Promise<void> {
  try {
    const response = await fetch(GTFS_URL, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const zip = Buffer.from(await response.arrayBuffer());
    const newStops = parseStops(zip);
    const newTripStops = await parseTripStops(zip);
    stops = newStops;
    tripStops = newTripStops;
    // Last, so that a problem with the shapes does not cost riders their stops.
    const newTripShapes = await parseTripShapes(zip);
    const newShapesByKey = new Map<string, RouteShape>();
    for (const shape of newTripShapes.values()) newShapesByKey.set(shape.key, shape);
    tripShapes = newTripShapes;
    shapesByKey = newShapesByKey;
    failures = 0;
    nextLoadAt = Date.now() + REFRESH_MS;
  } catch (error) {
    // Whatever loaded last time stays in use.
    const retryMs = Math.min(MIN_RETRY_MS * 2 ** failures, MAX_RETRY_MS);
    failures++;
    nextLoadAt = Date.now() + retryMs;
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[bus] static GTFS failed: ${reason}; retrying in ${Math.round(retryMs / 1000)}s`);
  }
}

/**
 * Loads the stop list if it is missing or a day old. Never rejects: the map is empty until a
 * download succeeds. A refresh runs in the background while callers keep the old list.
 */
export async function ensureBusStopsLoaded(): Promise<Map<string, BusStop>> {
  if (!loading && Date.now() >= nextLoadAt) {
    loading = load().finally(() => {
      loading = undefined;
    });
  }
  if (stops.size === 0) await loading;
  return stops;
}

export function getStopById(stopId: string): BusStop | undefined {
  return stops.get(stopId);
}

/** The stop ids a trip is scheduled to serve, in order. */
export function getTripStopIds(tripId: string): readonly string[] | undefined {
  return tripStops.get(tripId);
}

// --- Road snapping ---------------------------------------------------------

/** Buses farther than this from their route are on a detour or deadheading, so they stay put. */
const MAX_SNAP_M = 65;
/**
 * Where a route runs both ways along one street, its two passes lie almost on top of each other. Of
 * passes this close to the nearest, the one that agrees with the reported heading wins.
 */
const SAME_ROAD_M = 15;
/** cos(120 degrees): a heading this far from the road's direction means the bus is driving against it. */
const AGAINST_SHAPE_COS = -0.5;
/** The heading of a bus slower than this is left over from when it last moved, and proves nothing. */
const MIN_HEADING_SPEED_MPS = 1;

export interface SnappedPosition {
  lat: number;
  lng: number;
  /** Degrees clockwise from north. A snapped bus heading due north gets 360, as 0 means unknown. */
  bearing: number;
  snapped: boolean;
  /** The road path the bus was moved onto, for `getBusShape`. */
  shapeKey?: string;
  /** Where on that path: the index of the point behind the bus plus the fraction of the way to the next. */
  shapePos?: number;
  /** The bus is driving the path backwards. */
  againstShape?: boolean;
}

/**
 * Moves a bus onto the road its trip follows, facing the way it drives along it. Positions are
 * returned unchanged when the trip has no shape, or the shapes have not loaded yet.
 */
export function snapBusToRoad(
  tripId: string,
  lat: number,
  lng: number,
  reportedBearing: number,
  speedMps: number,
): SnappedPosition {
  const unsnapped = { lat, lng, bearing: reportedBearing, snapped: false };
  const shape = tripShapes.get(tripId);
  if (!shape) return unsnapped;
  const { points } = shape;

  // Work in meters east and north of the bus, which puts the bus at the origin.
  const metersPerLat = METERS_PER_DEGREE;
  const metersPerLng = METERS_PER_DEGREE * Math.cos(lat * DEG);
  const eastOf = (i: number) => (points[i] / MICRODEGREES - lng) * metersPerLng;
  const northOf = (i: number) => (points[i + 1] / MICRODEGREES - lat) * metersPerLat;

  const hasHeading = Number.isFinite(reportedBearing) && reportedBearing !== 0;
  const headingEast = Math.sin(reportedBearing * DEG);
  const headingNorth = Math.cos(reportedBearing * DEG);

  interface Match {
    distance: number;
    east: number;
    north: number;
    /** Index of the segment's first point, and how far along the segment the bus is (0..1). */
    segment: number;
    t: number;
  }
  let nearest: Match | undefined;
  let nearestAligned: Match | undefined;
  for (let i = 0; i + 3 < points.length; i += 2) {
    const startEast = eastOf(i);
    const startNorth = northOf(i);
    const runEast = eastOf(i + 2) - startEast;
    const runNorth = northOf(i + 2) - startNorth;
    const lengthSq = runEast * runEast + runNorth * runNorth;
    if (lengthSq === 0) continue; // a repeated point has no direction

    const along = -(startEast * runEast + startNorth * runNorth) / lengthSq;
    const t = Math.min(1, Math.max(0, along));
    const east = startEast + runEast * t;
    const north = startNorth + runNorth * t;
    const distance = Math.sqrt(east * east + north * north);
    if (distance > MAX_SNAP_M) continue;

    if (!nearest || distance < nearest.distance) {
      nearest = { distance, east, north, segment: i, t };
    }
    const aligned = hasHeading && runEast * headingEast + runNorth * headingNorth > 0;
    if (aligned && (!nearestAligned || distance < nearestAligned.distance)) {
      nearestAligned = { distance, east, north, segment: i, t };
    }
  }
  if (!nearest) return unsnapped;

  const { east, north, segment, t } =
    nearestAligned && nearestAligned.distance <= nearest.distance + SAME_ROAD_M
      ? nearestAligned
      : nearest;
  const runEast = eastOf(segment + 2) - eastOf(segment);
  const runNorth = northOf(segment + 2) - northOf(segment);
  // A bus heading back the way its trip came (deadheading, or logged on to the wrong trip) keeps to
  // the road but faces the way it is really going.
  const againstShape =
    hasHeading &&
    speedMps >= MIN_HEADING_SPEED_MPS &&
    runEast * headingEast + runNorth * headingNorth <
      AGAINST_SHAPE_COS * Math.hypot(runEast, runNorth);
  const bearing = Math.atan2(runEast, runNorth) / DEG + (againstShape ? 180 : 0);
  return {
    lat: lat + north / metersPerLat,
    lng: lng + east / metersPerLng,
    bearing: bearing > 0 ? bearing : bearing + 360,
    snapped: true,
    againstShape,
    shapeKey: shape.key,
    shapePos: Math.round((segment / 2 + t) * 1e4) / 1e4,
  };
}

/** A stop this far behind a bus on its road has been served. Less may be the bus still standing at it. */
const PASSED_STOP_M = 40;
/** How far behind a bus to look for a stop it has passed, and how far from the road a stop may be. */
const PASSED_SEARCH_M = 1_500;
const STOP_MAX_OFFSET_M = 45;

/**
 * Whether a bus at `shapePos` on a road path has already driven past a stop. False when unsure, and
 * where the road leads past it again: a route may pass a stop on the way in and serve it on the way out.
 */
export function hasPassedStop(shapeKey: string, shapePos: number, stop: BusStop): boolean {
  const points = shapesByKey.get(shapeKey)?.points;
  if (!points) return false;
  const metersPerLng = METERS_PER_DEGREE * Math.cos(stop.lat * DEG);
  // In meters east and north of the stop.
  const eastOf = (i: number) => (points[i] / MICRODEGREES - stop.lng) * metersPerLng;
  const northOf = (i: number) => (points[i + 1] / MICRODEGREES - stop.lat) * METERS_PER_DEGREE;

  const lengthOf = (segment: number) => {
    const i = segment * 2;
    return Math.hypot(eastOf(i + 2) - eastOf(i), northOf(i + 2) - northOf(i));
  };
  const busSegment = Math.floor(shapePos);
  const lastSegment = points.length / 2 - 2;
  if (busSegment > lastSegment) return false;

  // Walks along the road from behind the bus to ahead of it. `startAhead` is how far ahead of the bus
  // a segment starts.
  let segment = busSegment;
  let startAhead = -(shapePos - busSegment) * lengthOf(busSegment);
  while (segment > 0 && startAhead > -PASSED_SEARCH_M) startAhead -= lengthOf(--segment);

  let isBehind = false;
  /** The nearest point of the pass being walked, from where the road nears the stop to where it leaves. */
  let pass: { offset: number; ahead: number } | null = null;
  for (; segment <= lastSegment && startAhead < PASSED_SEARCH_M; segment++) {
    const i = segment * 2;
    const length = lengthOf(segment);
    const runEast = eastOf(i + 2) - eastOf(i);
    const runNorth = northOf(i + 2) - northOf(i);
    const along =
      length > 0 ? -(eastOf(i) * runEast + northOf(i) * runNorth) / (length * length) : 0;
    const t = Math.min(1, Math.max(0, along));
    const offset = Math.hypot(eastOf(i) + runEast * t, northOf(i) + runNorth * t);
    if (offset > STOP_MAX_OFFSET_M) {
      if (pass && pass.ahead >= -PASSED_STOP_M) return false;
      if (pass) isBehind = true;
      pass = null;
    } else if (!pass || offset < pass.offset) {
      pass = { offset, ahead: startAhead + length * t };
    }
    startAhead += length;
  }
  if (pass) return pass.ahead < -PASSED_STOP_M;
  return isBehind;
}

/** False until the first download has been parsed. Until then no key is known, old ones included. */
export function hasBusShapes(): boolean {
  return shapesByKey.size > 0;
}

/**
 * The points of a road path as [lng, lat, dLng, dLat, ...] in millionths of a degree: the first point,
 * then each point's step from the one before. Undefined for a key from an older timetable.
 */
export function getBusShape(key: string): number[] | undefined {
  const points = shapesByKey.get(key)?.points;
  if (!points) return undefined;
  const encoded = Array.from(points);
  for (let i = encoded.length - 1; i >= 2; i--) encoded[i] -= encoded[i - 2];
  return encoded;
}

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
type Shape = Int32Array;
const MICRODEGREES = 1e6;

async function parseShapes(zip: Buffer): Promise<Map<string, Shape>> {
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

  const shapes = new Map<string, Shape>();
  for (const [shapeId, points] of rows) {
    points.sort((a, b) => a.sequence - b.sequence);
    const shape = new Int32Array(points.length * 2);
    points.forEach(({ lng, lat }, i) => {
      shape[i * 2] = Math.round(lng * MICRODEGREES);
      shape[i * 2 + 1] = Math.round(lat * MICRODEGREES);
    });
    shapes.set(shapeId, shape);
  }
  if (shapes.size === 0) throw new Error('shapes.txt lists no shapes');
  return shapes;
}

/** Maps each trip straight to its shape. The few hundred shapes are shared by all 60,000 trips. */
async function parseTripShapes(zip: Buffer): Promise<Map<string, Shape>> {
  const shapes = await parseShapes(zip);
  const trips = new Map<string, Shape>();
  await streamCsv(zip, 'trips.txt', ['trip_id', 'shape_id'], ([tripId, shapeId]) => {
    const shape = shapes.get(shapeId);
    if (tripId && shape) trips.set(tripId, shape);
  });
  return trips;
}

let stops = new Map<string, BusStop>();
let tripStops = new Map<string, string[]>();
let tripShapes = new Map<string, Shape>();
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
    tripShapes = await parseTripShapes(zip);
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
const METERS_PER_DEGREE = 111_195;
const DEG = Math.PI / 180;

export interface SnappedPosition {
  lat: number;
  lng: number;
  /** Degrees clockwise from north. A snapped bus heading due north gets 360, as 0 means unknown. */
  bearing: number;
  snapped: boolean;
}

/**
 * Moves a bus onto the road its trip follows, facing the way the trip drives it. Positions are
 * returned unchanged when the trip has no shape, or the shapes have not loaded yet.
 */
export function snapBusToRoad(
  tripId: string,
  lat: number,
  lng: number,
  reportedBearing: number,
): SnappedPosition {
  const unsnapped = { lat, lng, bearing: reportedBearing, snapped: false };
  const shape = tripShapes.get(tripId);
  if (!shape) return unsnapped;

  // Work in meters east and north of the bus, which puts the bus at the origin.
  const metersPerLat = METERS_PER_DEGREE;
  const metersPerLng = METERS_PER_DEGREE * Math.cos(lat * DEG);
  const eastOf = (i: number) => (shape[i] / MICRODEGREES - lng) * metersPerLng;
  const northOf = (i: number) => (shape[i + 1] / MICRODEGREES - lat) * metersPerLat;

  const hasHeading = Number.isFinite(reportedBearing) && reportedBearing !== 0;
  const headingEast = Math.sin(reportedBearing * DEG);
  const headingNorth = Math.cos(reportedBearing * DEG);

  interface Match {
    distance: number;
    east: number;
    north: number;
    /** Index of the segment's first point. */
    segment: number;
  }
  let nearest: Match | undefined;
  let nearestAligned: Match | undefined;
  for (let i = 0; i + 3 < shape.length; i += 2) {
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
      nearest = { distance, east, north, segment: i };
    }
    const aligned = hasHeading && runEast * headingEast + runNorth * headingNorth > 0;
    if (aligned && (!nearestAligned || distance < nearestAligned.distance)) {
      nearestAligned = { distance, east, north, segment: i };
    }
  }
  if (!nearest) return unsnapped;

  const { east, north, segment } =
    nearestAligned && nearestAligned.distance <= nearest.distance + SAME_ROAD_M
      ? nearestAligned
      : nearest;
  const bearing =
    Math.atan2(eastOf(segment + 2) - eastOf(segment), northOf(segment + 2) - northOf(segment)) / DEG;
  return {
    lat: lat + north / metersPerLat,
    lng: lng + east / metersPerLng,
    bearing: bearing > 0 ? bearing : bearing + 360,
    snapped: true,
  };
}

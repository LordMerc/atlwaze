import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
import { MAX_BUS_SPEED_MPS } from '../src/shared/busEta';
import { isInBox, METRO_BOUNDS } from '../src/shared/metro';
import type { BusNextStop, BusVehicle, BusesApiResponse } from '../src/shared/types';
import {
  ensureBusStopsLoaded,
  getStopById,
  getTripStopIds,
  hasPassedStop,
  snapBusToRoad,
  type BusStop,
} from './busStops';
import { getSimulatedBuses } from './simulator';

// The bare /vehicle URL redirects to plain HTTP, which times out. This is the file behind it.
const VEHICLES_URL = 'https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/vehicle/vehiclepositions.pb';
const TRIP_UPDATES_URL = 'https://gtfs-rt.itsmarta.com/TMGTFSRealTimeWebService/tripupdate/tripupdates.pb';
const CACHE_MS = 12_000;
const TIMEOUT_MS = 6_000;
/** Buses that stopped reporting linger in the feed; drop them after this long. */
const STALE_AFTER_S = 10 * 60;
/** A bus still counts as heading to a stop this long after its predicted arrival. */
const ARRIVAL_GRACE_S = 30;
/** How far off a prediction may be before it is dropped: a fixed allowance plus highway speed. */
const MAX_STOP_ERROR_M = 2_000;

/**
 * The feed uses internal route ids; riders know the short name on the bus.
 * From routes.txt in MARTA's static GTFS (December 2026). Unlisted ids pass through as is.
 */
const ROUTE_NAMES: Record<string, string> = {
  30053: '1', 30054: '2', 30055: '3', 30056: '4', 30057: '5', 30058: '7', 30059: '10', 30060: '11',
  30061: '12', 30062: '14', 30063: '15', 30064: '17', 30065: '20', 30066: '21', 30067: '22', 30068: '23',
  30069: '26', 30070: '32', 30071: '34', 30072: '39', 30073: '42', 30074: '46', 30075: '48', 30076: '49',
  30077: '51', 30078: '52', 30079: '55', 30080: '66', 30081: '67', 30082: '68', 30083: '71', 30084: '73',
  30085: '74', 30086: '75', 30087: '78', 30088: '79', 30089: '80', 30090: '81', 30091: '83', 30092: '84',
  30093: '85', 30094: '87', 30095: '88', 30096: '89', 30097: '95', 30098: '96', 30099: '104', 30100: '109',
  30101: '111', 30102: '114', 30103: '115', 30104: '116', 30106: '118', 30107: '119', 30108: '120',
  30110: '125', 30111: '127', 30112: '128', 30113: '132', 30114: '140', 30115: '162', 30116: '165',
  30117: '178', 30118: '180', 30119: '182', 30120: '184', 30121: '185', 30122: '187', 30123: '189',
  30124: '191', 30125: '192', 30126: '193', 30127: '194', 30128: '195', 30129: '196', 30130: '197',
  30131: '198', 30144: '800', 30145: 'A', 30472: '117', 30473: '121',
};

const { FeedMessage, TripUpdate } = GtfsRealtimeBindings.transit_realtime;
const { SKIPPED } = TripUpdate.StopTimeUpdate.ScheduleRelationship;

type Feed = GtfsRealtimeBindings.transit_realtime.FeedMessage;
type TripUpdateMessage = GtfsRealtimeBindings.transit_realtime.ITripUpdate;
type StopTimeUpdate = GtfsRealtimeBindings.transit_realtime.TripUpdate.IStopTimeUpdate;

async function fetchFeed(url: string): Promise<Feed> {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return FeedMessage.decode(new Uint8Array(await response.arrayBuffer()));
}

/** Predicted time in epoch seconds, or 0 if there is none. */
function stopTime(update: StopTimeUpdate): number {
  return Number(update.arrival?.time ?? 0) || Number(update.departure?.time ?? 0);
}

function findUpcomingStop(updates: StopTimeUpdate[], nowSec: number): StopTimeUpdate | undefined {
  const served = updates.filter((update) => update.scheduleRelationship !== SKIPPED);
  if (!served.some(stopTime)) return served[0];
  return served.find((update) => stopTime(update) >= nowSec - ARRIVAL_GRACE_S);
}

/**
 * Finds the stop an update refers to. About 60% of the live feed's stop ids are internal ones that
 * stops.txt does not list. Those are found by their position in the trip's schedule instead. The live
 * positions can be off by a few where MARTA added or dropped a stop, so the closest stops with a
 * public id on either side say how far off they are.
 */
function resolveStop(trip: TripUpdateMessage, target: StopTimeUpdate): BusStop | undefined {
  const listed = getStopById(target.stopId ?? '');
  if (listed) return listed;

  const scheduled = getTripStopIds(trip.trip.tripId ?? '');
  if (!scheduled || !target.stopSequence) return undefined;

  const updates = trip.stopTimeUpdate ?? [];
  const targetIndex = updates.indexOf(target);
  const findShift = (step: 1 | -1): number | undefined => {
    for (let i = targetIndex + step; i >= 0 && i < updates.length; i += step) {
      const { stopId, stopSequence } = updates[i];
      const scheduledIndex = stopId ? scheduled.indexOf(stopId) : -1;
      // Loop trips serve some stops twice; those cannot say which position they mean.
      if (scheduledIndex < 0 || !stopSequence || scheduled.lastIndexOf(stopId!) !== scheduledIndex) continue;
      return scheduledIndex - (stopSequence - 1);
    }
    return undefined;
  };
  const before = findShift(-1);
  const after = findShift(1);
  // The stop was added or dropped somewhere between the two, so its position is a guess.
  if (before !== undefined && after !== undefined && before !== after) return undefined;
  return getStopById(scheduled[target.stopSequence - 1 + (before ?? after ?? 0)] ?? '');
}

function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const northM = (lat2 - lat1) * 111_000;
  const eastM = (lng2 - lng1) * 111_000 * Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot(northM, eastM);
}

/**
 * The feed sometimes predicts an arrival within seconds for a bus that is miles away, mostly when the
 * bus is still on a trip the feed considers over. A bus is also not said to arrive before it could
 * get there from where it reported. That counts from the report, so asking again does not delay it.
 */
function sanitizeNextStop(
  lat: number,
  lng: number,
  reportedAt: number,
  stop: BusNextStop,
): BusNextStop | undefined {
  const distM = distanceMeters(lat, lng, stop.lat, stop.lng);
  const eta = stop.etaSeconds;
  // Drop implausible stale stops (> 900m away claiming <= 30s arrival, or physically unreachable).
  if (eta !== undefined) {
    if (eta <= 30 && distM > 900) return undefined;
    if (distM > 1_000 + eta * MAX_BUS_SPEED_MPS) return undefined;
    const predicted = Date.parse(stop.arrivalTime ?? '') / 1000;
    const earliest = Math.round(reportedAt + distM / MAX_BUS_SPEED_MPS);
    if (predicted < earliest) {
      return {
        ...stop,
        etaSeconds: Math.max(0, eta + earliest - predicted),
        arrivalTime: new Date(earliest * 1000).toISOString(),
      };
    }
  }
  return stop;
}

type NextStopLookup = (
  tripId: string,
  vehicleId: string,
  hasPassed: (stop: BusStop) => boolean,
) => BusNextStop | undefined;

function buildNextStopLookup(feed: Feed): NextStopLookup {
  // As with positions, the feed's own clock is used rather than the local one.
  const nowSec = Number(feed.header.timestamp ?? 0) || Math.floor(Date.now() / 1000);
  interface Upcoming {
    trip: TripUpdateMessage;
    stop: StopTimeUpdate;
  }
  const byTrip = new Map<string, Upcoming>();
  const byVehicle = new Map<string, Upcoming>();
  for (const { tripUpdate: trip } of feed.entity) {
    const stop = trip && findUpcomingStop(trip.stopTimeUpdate ?? [], nowSec);
    if (!stop) continue;
    const upcoming = { trip, stop };
    if (trip.trip.tripId) byTrip.set(trip.trip.tripId, upcoming);

    // A bus is listed with its later trips too, so keep whichever comes first.
    const vehicleId = trip.vehicle?.id;
    if (!vehicleId) continue;
    const other = byVehicle.get(vehicleId);
    if (!other || (stopTime(stop) || Infinity) < (stopTime(other.stop) || Infinity)) {
      byVehicle.set(vehicleId, upcoming);
    }
  }

  return (tripId, vehicleId, hasPassed) => {
    // The vehicle match covers buses between trips, whose reported trip has no stops left.
    const onTrip = byTrip.get(tripId);
    const upcoming = onTrip ?? byVehicle.get(vehicleId);
    if (!upcoming) return undefined;
    let update = upcoming.stop;
    let stop = resolveStop(upcoming.trip, update);
    if (onTrip && stop && hasPassed(stop)) {
      // The prediction lags the bus: name the first stop it has not driven past yet.
      const updates = onTrip.trip.stopTimeUpdate ?? [];
      const later = updates
        .slice(updates.indexOf(update) + 1)
        .filter(({ scheduleRelationship }) => scheduleRelationship !== SKIPPED);
      stop = undefined;
      for (const candidate of later) {
        const next = resolveStop(onTrip.trip, candidate);
        if (!next) break;
        if (hasPassed(next)) continue;
        update = candidate;
        stop = next;
        break;
      }
    }
    if (!stop) return undefined;
    const nextStop: BusNextStop = { stopId: stop.id, name: stop.name, lat: stop.lat, lng: stop.lng };
    const time = stopTime(update);
    if (time) {
      nextStop.arrivalTime = new Date(time * 1000).toISOString();
      nextStop.etaSeconds = Math.max(0, time - nowSec);
    }
    return nextStop;
  };
}

// The stop list takes a few seconds to load, so start before the first request.
void ensureBusStopsLoaded();

async function fetchLiveBuses(): Promise<BusVehicle[]> {
  // Not awaited: until it is in, buses show without next stops and at their raw GPS positions.
  void ensureBusStopsLoaded();
  const [vehicles, tripUpdates] = await Promise.allSettled([
    fetchFeed(VEHICLES_URL),
    fetchFeed(TRIP_UPDATES_URL),
  ]);
  if (vehicles.status === 'rejected') throw vehicles.reason;
  const feed = vehicles.value;
  let findNextStop: NextStopLookup = () => undefined;
  if (tripUpdates.status === 'fulfilled') {
    findNextStop = buildNextStopLookup(tripUpdates.value);
  } else {
    console.warn(`[bus] trip updates failed: ${tripUpdates.reason}`);
  }
  // Compare against the feed's own clock, so a wrong local clock cannot empty the map.
  const feedTime = Number(feed.header.timestamp ?? 0);

  const buses: BusVehicle[] = [];
  for (const entity of feed.entity) {
    const { position, vehicle, trip, timestamp } = entity.vehicle ?? {};
    if (!position) continue;
    const { latitude, longitude } = position;
    if (!isInBox(METRO_BOUNDS, longitude, latitude)) continue;

    const reportedAt = Number(timestamp ?? 0) || feedTime;
    if (feedTime - reportedAt > STALE_AFTER_S) continue;

    const id = vehicle?.id || entity.id;
    const routeId = trip?.routeId ?? '';
    const tripId = trip?.tripId ?? '';
    const { lat, lng, bearing, shapeKey, shapePos, againstShape } = snapBusToRoad(
      tripId,
      latitude,
      longitude,
      position.bearing ?? 0,
      position.speed ?? 0,
    );
    // Driving against its trip's direction, a bus has not passed what lies behind it on the path.
    const nextStop = findNextStop(
      tripId,
      id,
      (stop) =>
        shapeKey !== undefined && shapePos !== undefined && !againstShape &&
        hasPassedStop(shapeKey, shapePos, stop),
    );
    buses.push({
      id,
      routeId: ROUTE_NAMES[routeId] ?? routeId,
      label: vehicle?.label || id,
      lat,
      lng,
      bearing,
      speedMps: Math.round((position.speed ?? 0) * 10) / 10,
      isRealtime: true,
      updatedAt: new Date(reportedAt ? reportedAt * 1000 : Date.now()).toISOString(),
      nextStop: nextStop ? sanitizeNextStop(lat, lng, reportedAt, nextStop) : undefined,
      shapeKey,
      shapePos,
    });
  }
  return buses;
}

type LiveResult = { buses: BusVehicle[]; updatedAt: string } | { failure: string };

async function loadLive(): Promise<LiveResult> {
  try {
    const buses = await fetchLiveBuses();
    if (buses.length === 0) return { failure: 'the feed listed no active buses' };
    return { buses, updatedAt: new Date().toISOString() };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[bus] live feed failed: ${reason}`);
    return { failure: 'the feed is unreachable' };
  }
}

let cached: { result: Promise<LiveResult>; expiresAt: number } | undefined;

export async function getBuses(): Promise<BusesApiResponse> {
  // Caching the promise shares one request between callers, and failures back off too.
  if (!cached || Date.now() >= cached.expiresAt) {
    cached = { result: loadLive(), expiresAt: Date.now() + CACHE_MS };
  }
  const live = await cached.result;
  if ('buses' in live) return { source: 'live', ...live };
  return {
    source: 'simulated',
    updatedAt: new Date().toISOString(),
    buses: getSimulatedBuses(),
    notice: `Showing simulated buses: MARTA's live bus data is unavailable (${live.failure}).`,
  };
}

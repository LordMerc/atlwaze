import { clamp, haversineMeters, lerp, lerpAngle, offsetLngLat } from '../src/map/trackMath';
import type { FlightVehicle, FlightsApiResponse } from '../src/shared/types';

const FEED_URL =
  'https://opensky-network.org/api/states/all?lamin=33.42&lomin=-84.78&lamax=33.92&lomax=-84.02';
const CACHE_MS = 15_000;
const TIMEOUT_MS = 5_000;
/** One dropped request should not swap every real plane for a simulated one. */
const KEEP_LAST_GOOD_MS = 60_000;
/** A plane whose position is older than this has left coverage. Parked ones report rarely. */
const STALE_AIRBORNE_S = 60;
const STALE_GROUND_S = 300;

/**
 * Height of the airfield, so that altitudes come out as height above the map's ground (z = 0).
 * GPS altitude is measured from the WGS84 ellipsoid, which lies about 30 m above sea level here.
 */
const FIELD_ELEVATION_M = 305;
const FIELD_ELLIPSOID_M = 275;

const AIRLINES: Record<string, string> = {
  DAL: 'Delta',
  SWA: 'Southwest',
  AAL: 'American',
  UAL: 'United',
  FFT: 'Frontier',
  NKS: 'Spirit',
  SKW: 'Delta Connection',
  EDV: 'Endeavor Air',
  RPA: 'Republic Airways',
  ENY: 'Envoy Air',
  JIA: 'PSA Airlines',
  PDT: 'Piedmont Airlines',
  ASH: 'Mesa Airlines',
  GJS: 'GoJet Airlines',
  JBU: 'JetBlue',
  ASA: 'Alaska',
  VXP: 'Avelo',
  MXY: 'Breeze',
  SCX: 'Sun Country',
  FDX: 'FedEx',
  UPS: 'UPS',
  GTI: 'Atlas Air',
  EJA: 'NetJets',
  ACA: 'Air Canada',
  WJA: 'WestJet',
  AMX: 'Aeromexico',
  BAW: 'British Airways',
  VIR: 'Virgin Atlantic',
  AFR: 'Air France',
  KLM: 'KLM',
  DLH: 'Lufthansa',
  SAS: 'SAS',
  THY: 'Turkish Airlines',
  QTR: 'Qatar Airways',
  ETH: 'Ethiopian',
  KAL: 'Korean Air',
};

function airlineOf(callsign: string): string {
  if (/^[A-Z]{3}\d/.test(callsign)) {
    const prefix = callsign.slice(0, 3);
    if (Object.hasOwn(AIRLINES, prefix)) return AIRLINES[prefix];
  }
  return /^N\d/.test(callsign) ? 'Private' : 'Other';
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// --- Live feed ------------------------------------------------------------------------------

/** Above this, traffic is overflying rather than working its way in or out of Atlanta. */
const CRUISE_ABOVE_M = 5_500;
const LEVEL_RATE_MPS = 1;
/** Level, low and slow this close in means being vectored to a runway. */
const LEVEL_APPROACH_BELOW_M = 1_500;
const LEVEL_APPROACH_MAX_MPS = 130;

function phaseOf(
  onGround: boolean,
  altitude: number,
  verticalRate: number,
  speed: number,
): FlightVehicle['phase'] {
  if (onGround) return 'TAXI';
  if (altitude > CRUISE_ABOVE_M) return 'CRUISE';
  if (verticalRate > LEVEL_RATE_MPS) return 'DEPARTURE';
  if (verticalRate < -LEVEL_RATE_MPS) return 'APPROACH';
  return altitude < LEVEL_APPROACH_BELOW_M && speed < LEVEL_APPROACH_MAX_MPS
    ? 'APPROACH'
    : 'CRUISE';
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** State vectors are positional arrays: https://openskynetwork.github.io/opensky-api/rest.html */
function parseState(state: unknown, feedTime: number): FlightVehicle | null {
  if (!Array.isArray(state) || typeof state[0] !== 'string') return null;
  const lng = finite(state[5]);
  const lat = finite(state[6]);
  if (lng === null || lat === null) return null;

  const onGround = state[8] === true;
  const reportedAt = Math.min(finite(state[3]) ?? finite(state[4]) ?? feedTime, feedTime);
  if (feedTime - reportedAt > (onGround ? STALE_GROUND_S : STALE_AIRBORNE_S)) return null;

  const barometric = finite(state[7]);
  const geometric = finite(state[13]);
  let altitude = 0;
  if (!onGround) {
    if (geometric !== null) altitude = geometric - FIELD_ELLIPSOID_M;
    else if (barometric !== null) altitude = barometric - FIELD_ELEVATION_M;
    else return null; // airborne at an unknown height cannot be placed in 3D
  }
  altitude = Math.max(0, altitude);

  const speed = Math.max(0, finite(state[9]) ?? 0);
  const verticalRate = onGround ? 0 : (finite(state[11]) ?? 0);
  const callsign = (typeof state[1] === 'string' && state[1].trim()) || state[0].toUpperCase();
  return {
    id: state[0],
    callsign,
    airline: airlineOf(callsign),
    lat,
    lng,
    altitudeMeters: Math.round(altitude),
    bearing: round(finite(state[10]) ?? 0, 1),
    speedMps: round(speed, 1),
    verticalRateMps: round(verticalRate, 1),
    onGround,
    phase: phaseOf(onGround, altitude, verticalRate, speed),
    isRealtime: true,
    updatedAt: new Date(reportedAt * 1000).toISOString(),
  };
}

type LiveFlights = { flights: FlightVehicle[]; updatedAt: string };
type LiveResult = LiveFlights | { failure: string };

let nextFetchAt = 0;
let pending: Promise<LiveResult> | undefined;
let lastGood: { result: LiveFlights; at: number } | undefined;

async function loadLive(): Promise<LiveResult> {
  try {
    const response = await fetch(FEED_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.status === 429) {
      await response.body?.cancel();
      // The daily quota can be hours from resetting; asking again sooner only gets refused.
      const retryAfter = Number(response.headers.get('x-rate-limit-retry-after-seconds'));
      if (retryAfter > 0) nextFetchAt = Math.max(nextFetchAt, Date.now() + retryAfter * 1000);
      console.warn(`[flights] OpenSky rate limit reached (retry in ${retryAfter || '?'} s)`);
      return { failure: 'the OpenSky request limit was reached' };
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const body = (await response.json()) as { time?: unknown; states?: unknown } | null;
    const feedTime = finite(body?.time) ?? Date.now() / 1000;
    const states: unknown[] = Array.isArray(body?.states) ? body.states : [];
    const flights = states.flatMap((state) => parseState(state, feedTime) ?? []);
    if (flights.length === 0) return { failure: 'the feed listed no aircraft' };

    const result = { flights, updatedAt: new Date(feedTime * 1000).toISOString() };
    lastGood = { result, at: Date.now() };
    return result;
  } catch (error) {
    console.warn(
      `[flights] live feed failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { failure: 'the feed is unreachable' };
  }
}

export async function getFlights(): Promise<FlightsApiResponse> {
  // Keeping the promise shares one request between callers, and failures back off too.
  if (!pending || Date.now() >= nextFetchAt) {
    nextFetchAt = Date.now() + CACHE_MS;
    pending = loadLive();
  }
  let live = await pending;
  if ('failure' in live && lastGood && Date.now() - lastGood.at < KEEP_LAST_GOOD_MS) {
    live = lastGood.result;
  }
  if ('flights' in live) return { source: 'live', ...live };

  const now = Date.now();
  return {
    source: 'simulated',
    updatedAt: new Date(now).toISOString(),
    flights: getSimulatedFlights(now),
    notice: `Showing simulated flights: live aircraft data is unavailable (${live.failure}).`,
  };
}

// --- Simulator ------------------------------------------------------------------------------
// ATL in east flow: arrivals over College Park and East Point onto the outer runways, departures
// eastbound off the inner ones. Each route is flown once, at start-up, into a table of one-second
// samples. A flight is then only a start time on a route, so traffic depends on the clock alone.

interface Runway {
  name: string;
  /** Western end, where eastbound traffic lands and starts its takeoff roll. */
  west: [lng: number, lat: number];
}

const RUNWAY_8L: Runway = { name: '8L', west: [-84.439, 33.6495] };
const RUNWAY_8R: Runway = { name: '8R', west: [-84.4384, 33.6468] };
const RUNWAY_9L: Runway = { name: '9L', west: [-84.448, 33.6347] };
const RUNWAY_9R: Runway = { name: '9R', west: [-84.448, 33.6318] };
const RUNWAY_10: Runway = { name: '10', west: [-84.4479, 33.6203] };
const EASTBOUND = 90;

type Sample = Pick<
  FlightVehicle,
  'lng' | 'lat' | 'altitudeMeters' | 'bearing' | 'speedMps' | 'verticalRateMps' | 'onGround' | 'phase'
>;

const GLIDE_SLOPE = Math.tan((3 * Math.PI) / 180);
const FINAL_LENGTH_M = 24_000;
const TOUCHDOWN_PAST_THRESHOLD_M = 450;
const FLARE_HEIGHT_M = 12;
const TAXI_SPEED_MPS = 14;

/** Straight-in 3° final, flare, rollout, and a high-speed exit towards the terminals. */
function flyArrival(runway: Runway, exitBearing: number): Sample[] {
  const track: (Omit<Sample, 'lng' | 'lat'> & { along: number })[] = [];
  let along = 0;
  let altitude = FINAL_LENGTH_M * GLIDE_SLOPE;
  let touchdown = 0;

  while (altitude > 0) {
    const toGo = altitude / GLIDE_SLOPE;
    const speed = lerp(69, 115, clamp((toGo - 8_000) / 16_000, 0, 1));
    const verticalRate =
      altitude > FLARE_HEIGHT_M
        ? -speed * GLIDE_SLOPE
        : lerp(-0.7, -speed * GLIDE_SLOPE, altitude / FLARE_HEIGHT_M);
    track.push({
      along,
      altitudeMeters: altitude,
      bearing: EASTBOUND,
      speedMps: speed,
      verticalRateMps: verticalRate,
      onGround: false,
      phase: 'APPROACH',
    });
    along += speed;
    altitude += verticalRate;
    touchdown = along;
  }
  for (let speed = 67; speed > TAXI_SPEED_MPS; speed -= 1.9) {
    track.push({
      along,
      altitudeMeters: 0,
      bearing: EASTBOUND,
      speedMps: speed,
      verticalRateMps: 0,
      onGround: true,
      phase: 'TAXI',
    });
    along += speed - 0.95;
  }

  const samples = track.map(({ along: distance, ...rest }): Sample => {
    const [lng, lat] = offsetLngLat(
      ...runway.west,
      EASTBOUND,
      distance - touchdown + TOUCHDOWN_PAST_THRESHOLD_M,
    );
    return { lng, lat, ...rest };
  });

  let [lng, lat] = offsetLngLat(
    ...runway.west,
    EASTBOUND,
    along - touchdown + TOUCHDOWN_PAST_THRESHOLD_M,
  );
  for (let second = 0; second <= 14; second++) {
    const bearing = lerpAngle(EASTBOUND, exitBearing, clamp(second / 5, 0, 1));
    samples.push({
      lng,
      lat,
      altitudeMeters: 0,
      bearing,
      speedMps: TAXI_SPEED_MPS,
      verticalRateMps: 0,
      onGround: true,
      phase: 'TAXI',
    });
    [lng, lat] = offsetLngLat(lng, lat, bearing, TAXI_SPEED_MPS);
  }
  return samples;
}

const LINE_UP_S = 12;
const ROTATE_SPEED_MPS = 78;
const TURN_ABOVE_M = 450;
const TURN_RATE_DEG_S = 1.5;
const DEPARTURE_RANGE_M = 24_000;

/** Line up, takeoff roll, climb straight ahead, then a turn onto the outbound heading. */
function flyDeparture(runway: Runway, outboundBearing: number): Sample[] {
  const samples: Sample[] = [];
  let [lng, lat] = offsetLngLat(...runway.west, EASTBOUND, 60);
  let altitude = 0;
  let speed = 0;
  let verticalRate = 0;
  let bearing = EASTBOUND;

  while (haversineMeters(runway.west, [lng, lat]) < DEPARTURE_RANGE_M) {
    const rolling = samples.length >= LINE_UP_S;
    samples.push({
      lng,
      lat,
      altitudeMeters: altitude,
      bearing,
      speedMps: speed,
      verticalRateMps: verticalRate,
      onGround: altitude === 0,
      phase: rolling ? 'DEPARTURE' : 'TAXI',
    });
    if (!rolling) continue;

    const acceleration = altitude === 0 ? 2.1 : speed < 128 ? 0.45 : 0;
    [lng, lat] = offsetLngLat(lng, lat, bearing, speed + acceleration / 2);
    altitude += verticalRate;
    speed += acceleration;
    if (speed >= ROTATE_SPEED_MPS) {
      // Steep initial climb, easing off as the plane trades climb for speed.
      verticalRate = Math.min(verticalRate + 2.5, altitude < 900 ? 13 : 10);
    }
    if (altitude > TURN_ABOVE_M) {
      const turn = outboundBearing - bearing;
      bearing += clamp(turn, -TURN_RATE_DEG_S, TURN_RATE_DEG_S);
    }
  }
  return samples;
}

interface Lane {
  runway: Runway;
  /** Seconds between flights on this runway, and a shift so runways are not in step. */
  headway: number;
  offset: number;
  routes: Sample[][];
}

const LANES: Lane[] = [
  { runway: RUNWAY_8L, headway: 104, offset: 0, routes: [flyArrival(RUNWAY_8L, 120)] },
  { runway: RUNWAY_9R, headway: 110, offset: 41, routes: [flyArrival(RUNWAY_9R, 60)] },
  { runway: RUNWAY_10, headway: 118, offset: 77, routes: [flyArrival(RUNWAY_10, 60)] },
  {
    runway: RUNWAY_8R,
    headway: 88,
    offset: 23,
    routes: [80, 55, 25].map((bearing) => flyDeparture(RUNWAY_8R, bearing)),
  },
  {
    runway: RUNWAY_9L,
    headway: 94,
    offset: 60,
    routes: [100, 125, 160].map((bearing) => flyDeparture(RUNWAY_9L, bearing)),
  },
];

/** Repeats stand for each airline's rough share of ATL traffic. */
const SIM_AIRLINES = [
  'DAL', 'DAL', 'DAL', 'DAL', 'DAL', 'DAL', 'DAL', 'DAL',
  'SWA', 'SWA', 'SWA', 'EDV', 'EDV', 'SKW', 'AAL', 'AAL', 'UAL', 'UAL', 'FFT', 'NKS',
];

/** Well-mixed 32-bit hash, so consecutive flights have unrelated airlines and numbers. */
function hash(lane: number, flight: number): number {
  let h = Math.imul(flight ^ Math.imul(lane + 1, 0x9e3779b1), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

function getSimulatedFlights(nowMs: number): FlightVehicle[] {
  const updatedAt = new Date(nowMs).toISOString();
  const flights: FlightVehicle[] = [];

  LANES.forEach(({ runway, headway, offset, routes }, laneIndex) => {
    const time = nowMs / 1000 + offset;
    const longest = Math.max(...routes.map((route) => route.length));
    const newest = Math.floor(time / headway);

    for (let flight = newest; time - flight * headway < longest; flight--) {
      const seed = hash(laneIndex, flight);
      const route = routes[flight % routes.length];
      const elapsed = time - flight * headway;
      const index = Math.floor(elapsed);
      if (index + 1 >= route.length) continue;

      const [a, b, t] = [route[index], route[index + 1], elapsed - index];
      const prefix = SIM_AIRLINES[seed % SIM_AIRLINES.length];
      flights.push({
        id: `SIM-${runway.name}-${flight}`,
        callsign: `${prefix}${100 + ((seed >>> 8) % 2800)}`,
        airline: AIRLINES[prefix],
        lat: round(lerp(a.lat, b.lat, t), 6),
        lng: round(lerp(a.lng, b.lng, t), 6),
        altitudeMeters: round(lerp(a.altitudeMeters, b.altitudeMeters, t), 1),
        bearing: round(lerpAngle(a.bearing, b.bearing, t), 2),
        speedMps: round(lerp(a.speedMps, b.speedMps, t), 1),
        verticalRateMps: round(lerp(a.verticalRateMps, b.verticalRateMps, t), 2),
        onGround: a.onGround,
        phase: a.phase,
        isRealtime: false,
        updatedAt,
      });
    }
  });
  return flights;
}

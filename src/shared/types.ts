export type MartaRailLine = 'RED' | 'GOLD' | 'BLUE' | 'GREEN';
export type TransitLineId = MartaRailLine | 'STREETCAR';
export type CardinalDirection = 'N' | 'S' | 'E' | 'W';

export interface StationInfo {
  id: string; // e.g. 'FIVE_POINTS'
  code: string; // e.g. 'S1' / 'N1' / 'E1' / 'W1' / 'FIVE'
  name: string; // e.g. 'Five Points'
  martaApiName: string; // e.g. 'FIVE POINTS STATION'
  lat: number;
  lng: number;
  lines: MartaRailLine[];
  isTransferHub: boolean;
  elevation: 'underground' | 'at-grade' | 'elevated';
  address: string;
  neighborhood: string;
  parkingSpaces?: number;
  landmarks?: string[];
}

export interface LineDefinition {
  id: TransitLineId;
  name: string;
  shortName: string;
  color: string;
  glowColor: string;
  textColor: string;
  terminusA: string; // e.g. 'North Springs'
  terminusB: string; // e.g. 'Airport'
  stationIds: string[]; // ordered from terminusA -> terminusB
  coordinates: [number, number][]; // [lng, lat][]
}

export interface TrainArrivalPrediction {
  stationId: string;
  stationName: string;
  line: MartaRailLine;
  direction: CardinalDirection;
  destination: string;
  waitingSeconds: number;
  waitingTimeText: string;
  nextArrivalTime: string;
  trainId: string;
  isRealtime: boolean;
}

export interface TrainVehicle {
  id: string; // e.g. '401'
  line: MartaRailLine;
  direction: CardinalDirection;
  destination: string;
  lat: number;
  lng: number;
  bearing: number; // degrees clockwise from north (0..360)
  speedMps: number; // estimated speed in meters/sec
  progress: number; // 0..1 along line polyline (from terminusA -> terminusB)
  nextStationId: string;
  nextStationName: string;
  waitingSeconds: number;
  status: 'IN_TRANSIT' | 'ARRIVING' | 'BOARDING' | 'DELAYED';
  /** Not in the feed right now: shown running on to, then standing at, the station it was headed for. */
  held?: boolean;
  /** Standing at the last stop of a finished trip, until the feed reports its next trip. */
  tripEnded?: boolean;
  isRealtime: boolean;
  carCount: number; // 2, 4, or 6 cars
  updatedAt: string;
}

export interface BusNextStop {
  stopId: string;
  name: string;
  lat: number;
  lng: number;
  arrivalTime?: string;
  etaSeconds?: number;
}

export interface BusVehicle {
  id: string;
  routeId: string;
  label: string;
  lat: number;
  lng: number;
  bearing: number;
  speedMps: number;
  isRealtime: boolean;
  updatedAt: string;
  nextStop?: BusNextStop;
  /** The road path the bus is on, served by /api/bus-shapes/:shapeKey. Absent when it is off its route. */
  shapeKey?: string;
  /** Where on that path: the index of the point behind the bus plus the fraction of the way to the next. */
  shapePos?: number;
}

/** [lng, lat, dLng, dLat, ...] in millionths of a degree: the first point, then each step from the last. */
export interface BusShapeResponse {
  points: number[];
}

export interface TrainsApiResponse {
  source: 'live' | 'simulated';
  updatedAt: string;
  trains: TrainVehicle[];
  arrivalsByStation: Record<string, TrainArrivalPrediction[]>;
  notice?: string;
}

export interface BusesApiResponse {
  source: 'live' | 'simulated';
  updatedAt: string;
  buses: BusVehicle[];
  notice?: string;
}

export interface ServiceStatusResponse {
  railSource: 'live' | 'simulated';
  busSource: 'live' | 'simulated';
  hasApiKey: boolean;
  activeTrains: number;
  activeBuses: number;
  updatedAt: string;
}

export interface TripLeg {
  line: MartaRailLine;
  fromStationId: string;
  toStationId: string;
  stationIds: string[];
  stopsCount: number;
  estimatedMinutes: number;
  direction: CardinalDirection;
  headsign: string;
}

export interface PlannedTrip {
  fromStationId: string;
  toStationId: string;
  totalMinutes: number;
  totalStops: number;
  transfers: number;
  legs: TripLeg[];
  pathCoordinates: [number, number][]; // [lng, lat][]
}

export interface CameraPreset {
  id: string;
  label: string;
  lng: number;
  lat: number;
  zoom: number;
  pitch: number;
  bearing: number;
}

export type MapThemeId = 'midnight' | 'dusk' | 'golden';
export type TrainStyleId = 'subwaze' | 'minimal-pill' | 'neon-bullet' | 'blueprint-token';

export interface FlightVehicle {
  id: string; // ICAO24 hex or sim ID
  callsign: string; // e.g. 'DAL1422'
  airline: string; // e.g. 'Delta'
  lat: number;
  lng: number;
  altitudeMeters: number;
  bearing: number; // degrees clockwise from north
  speedMps: number;
  verticalRateMps: number;
  onGround: boolean;
  phase: 'APPROACH' | 'DEPARTURE' | 'CRUISE' | 'TAXI';
  isRealtime: boolean;
  updatedAt: string;
}

export interface FlightsApiResponse {
  source: 'live' | 'simulated';
  updatedAt: string;
  flights: FlightVehicle[];
  notice?: string;
}

export interface StreetcarInfo {
  id: string; // 'ATLSC-1' | 'ATLSC-2'
  carNumber: string; // 'Car #1001' | 'Car #1002'
  status: 'IN_TRANSIT' | 'BOARDING';
  nextStopName: string;
  currentStopName: string | null;
  etaSeconds: number;
  speedMps: number;
  bearing: number;
  loopProgress: number; // 0..1
  lng: number;
  lat: number;
}

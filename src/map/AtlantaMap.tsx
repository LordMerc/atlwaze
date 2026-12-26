import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef, useState, type RefObject } from 'react';
import {
  AttributionControl,
  LngLat,
  LngLatBounds,
  Map as MapLibreMap,
  Marker,
  type ExpressionSpecification,
  type FilterSpecification,
  type GeoJSONSource,
  type MapMouseEvent,
  type PaddingOptions,
} from 'maplibre-gl';
import {
  formatClockTime,
  getLegCoordinates,
  getStationTrackProgress,
  LINES,
  STATIONS,
  STATIONS_BY_ID,
  type BoardingTrainMatch,
} from '../data';
import { secondsRemaining } from '../hooks/useTransitFeed';
import { getSheetInset } from '../sheetInset';
import type {
  BusVehicle,
  CameraPreset,
  FlightVehicle,
  MapThemeId,
  PlannedTrip,
  TrainStyleId,
  TrainVehicle,
  TransitLineId,
} from '../shared/types';
import { busEtaSeconds, formatBusEta } from '../shared/busEta';
import { CAMERA_BOUNDS } from '../shared/metro';
import { BusLayer3D } from './BusLayer3D';
import { attachCameraRig } from './cameraRig';
import { FramePacer } from './framePacer';
import { LANDMARK_BUILDING_FILTER, LandmarkLayer3D } from './LandmarkLayer3D';
import { PlaneLayer3D } from './PlaneLayer3D';
import { buildStreetcarStopsGeoJSON, StreetcarLayer3D } from './StreetcarLayer3D';
import { applyMapTheme } from './themes';
import {
  add3DBuildings,
  BUILDINGS_LAYER_ID,
  FONT_BOLD,
  FONT_REGULAR,
  getLineOffsetSign,
  LINE_OFFSET_PX,
  loadAtlantaStyle,
  set3DBuildingsVisible,
  zoomExpression,
  type ZoomStops,
} from './mapStyles';
import {
  clamp,
  dampFactor,
  haversineMeters,
  lerp,
  lerpAngle,
  offsetLngLat,
  samplePolylineAtProgress,
} from './trackMath';
import { BADGE_FADE_ZOOM, DEFAULT_TRAIN_STYLE, TrainLayer3D } from './TrainLayer3D';

export interface AtlantaMapProps {
  trains: TrainVehicle[];
  buses: BusVehicle[];
  flights?: FlightVehicle[];
  visibleLines: Record<TransitLineId, boolean>;
  showBuses: boolean;
  showFlights?: boolean;
  show3DBuildings: boolean;
  theme?: MapThemeId;
  /** How trains are drawn; can change at any time. Defaults to 'neon-bullet'. */
  trainStyle?: TrainStyleId;
  selectedTrainId: string | null;
  followTrainId: string | null;
  selectedStationId: string | null;
  plannedTrip: PlannedTrip | null;
  boardingTrain?: BoardingTrainMatch | null;
  lastUpdated?: number | null;
  cameraPresetTarget: CameraPreset | null;
  cameraCommand: { type: 'reset' | 'zoomIn' | 'zoomOut' | 'togglePitch'; nonce: number } | null;
  selectedBusId?: string | null;
  /** Ignored while a train is being followed. */
  followBusId?: string | null;
  onSelectBus?: (busId: string | null) => void;
  /** Set to the bus layer while the map is up, for asking where buses are drawn. */
  busLayerRef?: RefObject<BusLayer3D | null>;
  selectedFlightId?: string | null;
  /** Ignored while a train or bus is being followed. */
  followFlightId?: string | null;
  onSelectFlight?: (flightId: string | null) => void;
  selectedStreetcarId?: string | null;
  /** Ignored while any other vehicle is being followed. */
  followStreetcarId?: string | null;
  onSelectStreetcar?: (streetcarId: string | null) => void;
  onSelectTrain: (trainId: string | null) => void;
  onSelectStation: (stationId: string | null) => void;
  userLocation?: { lng: number; lat: number; accuracy?: number } | null;
  onStopFollow: () => void;
}

const DEG = Math.PI / 180;
const HOME = {
  center: [-84.388, 33.768] as [number, number],
  zoom: 13.2,
  pitch: 56,
  bearing: -14,
};
const MAX_ZOOM = 18.5;
/** Past this a sharper canvas costs far more than it shows. Slow devices step down from it. */
const MAX_PIXEL_RATIO = 1.5;

/**
 * The zoom at which the screen's short side shows about 90 km: all of metro Atlanta and little
 * else. Phones keep a floor low enough to fit a trip along a whole line above the bottom sheet.
 */
function minZoomFor(container: HTMLElement): number {
  const side = Math.min(container.clientWidth, container.clientHeight) || 1;
  const metersPerPixelAtZoom0 = (40_075_016.686 * Math.cos(HOME.center[1] * DEG)) / 512;
  return clamp(Math.log2((metersPerPixelAtZoom0 * side) / 90_000), 8.5, 10);
}

type VehicleKind = 'train' | 'bus' | 'flight' | 'streetcar';
const CHASE: Record<VehicleKind, { zoom: number; pitch: number }> = {
  train: { zoom: 15.6, pitch: 64 },
  bus: { zoom: 16, pitch: 64 },
  flight: { zoom: 14.2, pitch: 58 },
  streetcar: { zoom: 16.4, pitch: 64 },
};
/**
 * How long a followed vehicle may be absent from the feed before the camera lets go.
 * Buses and flights are polled less often, so missing one update takes longer to recover from.
 * Streetcars run to a timetable and are only ever absent when hidden.
 */
const FOLLOW_GRACE_S: Record<VehicleKind, number> = { train: 12, bus: 30, flight: 35, streetcar: 2 };

const SOURCE = {
  rail: 'atl-rail',
  stations: 'atl-stations',
  streetcarStops: 'atl-streetcar-stops',
  trainBadges: 'atl-train-badges',
  buses: 'atl-buses',
  busNextStop: 'atl-bus-next-stop',
  trip: 'atl-trip',
  tripApproach: 'atl-trip-approach',
} as const;

/** The slice of GeoJSON this map uses; the ambient `GeoJSON` types are not a direct dependency. */
interface FeatureCollection {
  type: 'FeatureCollection';
  features: {
    type: 'Feature';
    properties: Record<string, string | number | boolean>;
    geometry:
      | { type: 'Point'; coordinates: [number, number] }
      | { type: 'LineString'; coordinates: [number, number][] };
  }[];
}

const RAIL_LAYERS = ['atl-rail-glow', 'atl-rail-halo', 'atl-rail-core'];
const STATION_LAYERS = [
  'atl-station-hub-ring',
  'atl-station-ring',
  'atl-station-core',
  'atl-station-label',
];
const STATION_SELECTED_LAYERS = ['atl-station-selected-glow', 'atl-station-selected'];
const BUS_LABEL_LAYER = 'atl-bus-label';
const BUS_LABEL_MIN_ZOOM = 13.5;
/** Labels trail the 3D buses in small steps; re-tiling the source every frame would be wasteful. */
const BUS_LABEL_INTERVAL_S = 0.1;

const TRIP_COLOR = '#ffe9ae';
/** Offsets of one dash cycle; stepping through them makes the dashes travel along the route. */
const TRIP_DASHES: number[][] = [
  [0, 4, 3],
  [0.5, 4, 2.5],
  [1, 4, 2],
  [1.5, 4, 1.5],
  [2, 4, 1],
  [2.5, 4, 0.5],
  [3, 4, 0],
  [0, 0.5, 3, 3.5],
  [0, 1, 3, 3],
  [0, 1.5, 3, 2.5],
  [0, 2, 3, 2],
  [0, 2.5, 3, 1.5],
  [0, 3, 3, 1],
  [0, 3.5, 3, 0.5],
];
const TRIP_DASH_INTERVAL_S = 0.07;

function railData(): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: Object.values(LINES).map((line) => ({
      type: 'Feature',
      properties: {
        id: line.id,
        color: line.color,
        glow: line.glowColor,
        offset: getLineOffsetSign(line),
        weight: line.id === 'STREETCAR' ? 0.65 : 1,
      },
      geometry: { type: 'LineString', coordinates: line.coordinates },
    })),
  };
}

const TERMINUS_IDS = new Set([
  'NORTH_SPRINGS',
  'DORAVILLE',
  'AIRPORT',
  'HAMILTON_E_HOLMES',
  'INDIAN_CREEK',
  'BANKHEAD',
]);

function stationData(): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: STATIONS.map((station) => ({
      type: 'Feature',
      properties: {
        id: station.id,
        name: station.name,
        lines: station.lines.join(','),
        hub: station.isTransferHub,
        terminus: TERMINUS_IDS.has(station.id),
        color: station.isTransferHub ? '#ffffff' : (LINES[station.lines[0]]?.color ?? '#ffffff'),
      },
      geometry: { type: 'Point', coordinates: [station.lng, station.lat] },
    })),
  };
}

const TRAIN_BADGE_LAYERS = [
  'atl-train-badge-glow',
  'atl-train-badge-circle',
  'atl-train-badge-arrow',
] as const;
const TRAIN_ARROW_IMAGE = 'atl-train-arrow';
const TRAIN_BADGE_INTERVAL_S = 0.1;

interface TrainBadgeLook {
  /** Zooms over which the badge gives way to the 3D cars. */
  fade: readonly [number, number];
  fill: string | ExpressionSpecification;
  radius: ZoomStops;
  ringWidth: number;
  selectedRingWidth: number;
  arrowColor: string;
  arrowSize: ZoomStops;
  /** Strength of the soft line-colored glow around the ring. */
  glow: number;
}

/** Styles that are absent here have no badges: the 3D train is the marker. */
const TRAIN_BADGES: Partial<Record<TrainStyleId, TrainBadgeLook>> = {
  'minimal-pill': {
    fade: BADGE_FADE_ZOOM['minimal-pill'],
    fill: ['case', ['get', 'selected'], ['get', 'color'], '#090d16'],
    radius: [[9, 10], [13, 11], [15, 12]],
    ringWidth: 2.8,
    selectedRingWidth: 4,
    arrowColor: '#ffffff',
    arrowSize: [[9, 0.72], [15, 0.88]],
    glow: 0,
  },
  'blueprint-token': {
    fade: BADGE_FADE_ZOOM['blueprint-token'],
    fill: '#ffffff',
    radius: [[9, 9.5], [12, 11.5], [15, 14]],
    ringWidth: 3,
    selectedRingWidth: 5,
    arrowColor: '#09090b',
    arrowSize: [[9, 0.84], [12, 1], [15, 1.2]],
    glow: 0.75,
  },
};

type RailOpacity = Record<'core' | 'halo' | 'glow', number>;
const RAIL_OPACITY: Record<TrainStyleId, RailOpacity> = {
  subwaze: { core: 0.78, halo: 0.25, glow: 0.12 },
  'neon-bullet': { core: 0.45, halo: 0.14, glow: 0.06 },
  'minimal-pill': { core: 0.66, halo: 0.1, glow: 0.04 },
  'blueprint-token': { core: 0.74, halo: 0.2, glow: 0.1 },
};
/** With a trip planned, every style dims the network so the route pops. */
const RAIL_OPACITY_TRIP: RailOpacity = { core: 0.2, halo: 0.08, glow: 0.04 };

/**
 * A navigation arrow pointing up, as a signed distance field so that it can be recolored and
 * stays sharp at any size. MapLibre puts the shape's edge at 0.75 and spreads 8px across the range.
 */
function createArrowImage(): { width: number; height: number; data: Uint8ClampedArray } {
  const size = 48;
  const outline = [
    [24, 9],
    [36, 36],
    [24, 30],
    [12, 36],
  ];
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      let distance = Infinity;
      let inside = false;
      outline.forEach(([ax, ay], i) => {
        const [bx, by] = outline[(i + 1) % outline.length];
        const dx = bx - ax;
        const dy = by - ay;
        const t = clamp(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy), 0, 1);
        distance = Math.min(distance, Math.hypot(ax + dx * t - px, ay + dy * t - py));
        if (ay > py !== by > py && px < ax + ((py - ay) / dy) * dx) inside = !inside;
      });
      data[(y * size + x) * 4 + 3] = 255 * (0.75 + (inside ? distance : -distance) / 8);
    }
  }
  return { width: size, height: size, data };
}

/** Where to draw each train's badge, and which way its arrow points. */
function trainBadgeData(
  trains: TrainVehicle[],
  visibleLines: Record<TransitLineId, boolean>,
  layer: TrainLayer3D,
  selectedTrainId: string | null,
): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: trains.flatMap((train): FeatureCollection['features'] => {
      if (visibleLines[train.line] === false) return [];
      const pose = layer.getInterpolatedTrainPosition(train.id);
      const lng = pose?.lng ?? train.lng;
      const lat = pose?.lat ?? train.lat;
      return [
        {
          type: 'Feature',
          properties: {
            id: train.id,
            color: LINES[train.line].color,
            bearing: pose?.bearing ?? train.bearing,
            selected: train.id === selectedTrainId,
          },
          geometry: { type: 'Point', coordinates: [lng, lat] },
        },
      ];
    }),
  };
}

/** True when a train is on one of the trip's legs, heading the right way, and hasn't passed the boarding station yet. */
function isTrainCatchableForTrip(train: TrainVehicle, trip: PlannedTrip): boolean {
  // A train standing at the end of its trip goes no further in this direction.
  if (train.tripEnded) return false;
  for (const leg of trip.legs) {
    if (train.line !== leg.line || train.direction !== leg.direction) continue;
    const fromProg = getStationTrackProgress(leg.line, leg.fromStationId);
    // Forward along line polyline = 'S' on Red/Gold, 'E' on Blue/Green
    const forward = leg.direction === 'S' || leg.direction === 'E';
    // Keep trains approaching from behind (or currently boarding within ~1.5% tolerance)
    if (forward ? train.progress <= fromProg + 0.015 : train.progress >= fromProg - 0.015) {
      return true;
    }
  }
  return false;
}

/** True when a bus is approaching or right near the trip's destination (or origin) station. */
function isBusRelevantToTrip(bus: BusVehicle, trip: PlannedTrip): boolean {
  const targets = [STATIONS_BY_ID[trip.toStationId], STATIONS_BY_ID[trip.fromStationId]].filter(
    (s): s is NonNullable<typeof s> => Boolean(s),
  );
  for (const station of targets) {
    const cosLat = Math.cos((station.lat * Math.PI) / 180);
    const busDist = Math.hypot(
      (bus.lat - station.lat) * 111_320,
      (bus.lng - station.lng) * 111_320 * cosLat,
    );
    if (busDist <= 500) return true;
    if (bus.nextStop) {
      const stopDist = Math.hypot(
        (bus.nextStop.lat - station.lat) * 111_320,
        (bus.nextStop.lng - station.lng) * 111_320 * cosLat,
      );
      if (stopDist <= 550) return true;
    }
  }
  return false;
}

/** Route numbers, placed on the interpolated 3D buses rather than on the raw reports. */
function busLabelData(
  buses: BusVehicle[],
  layer: BusLayer3D,
  selectedBusId: string | null,
): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: buses.flatMap((bus): FeatureCollection['features'] => {
      const position = layer.getInterpolatedBusPosition(bus.id);
      if (!position) return [];
      return [
        {
          type: 'Feature',
          // `bus.label` is the fleet number; riders look for the route.
          properties: { route: bus.routeId, selected: bus.id === selectedBusId },
          geometry: { type: 'Point', coordinates: [position.lng, position.lat] },
        },
      ];
    }),
  };
}

function tripData(trip: PlannedTrip | null): FeatureCollection {
  if (!trip) return { type: 'FeatureCollection', features: [] };
  const legFeatures = trip.legs.flatMap((leg): FeatureCollection['features'] => {
    const coords = getLegCoordinates(leg);
    if (coords.length < 2) return [];
    const def = LINES[leg.line];
    return [
      {
        type: 'Feature',
        properties: { color: def.color, glow: def.glowColor },
        geometry: { type: 'LineString', coordinates: coords },
      },
    ];
  });
  if (legFeatures.length > 0) return { type: 'FeatureCollection', features: legFeatures };
  return {
    type: 'FeatureCollection',
    features:
      trip.pathCoordinates.length > 1
        ? [
            {
              type: 'Feature',
              properties: { color: '#e9a820', glow: '#ffc94d' },
              geometry: { type: 'LineString', coordinates: trip.pathCoordinates },
            },
          ]
        : [],
  };
}

/** Restyles the badge and rail layers in place. */
function applyTrainStyle(map: MapLibreMap, style: TrainStyleId, hasTrip: boolean): void {
  const rail = hasTrip ? RAIL_OPACITY_TRIP : RAIL_OPACITY[style];
  map.setPaintProperty('atl-rail-core', 'line-opacity', rail.core);
  map.setPaintProperty('atl-rail-halo', 'line-opacity', rail.halo);
  map.setPaintProperty('atl-rail-glow', 'line-opacity', rail.glow);

  const badge = TRAIN_BADGES[style];
  for (const id of TRAIN_BADGE_LAYERS) {
    const shown = badge && (id !== 'atl-train-badge-glow' || badge.glow > 0);
    map.setLayoutProperty(id, 'visibility', shown ? 'visible' : 'none');
  }
  if (!badge) return;

  const opacity = (value: number) =>
    zoomExpression([
      [badge.fade[0], value],
      [badge.fade[1], 0],
    ]);
  map.setPaintProperty('atl-train-badge-glow', 'circle-opacity', opacity(badge.glow));

  const circle = 'atl-train-badge-circle';
  map.setPaintProperty(circle, 'circle-color', badge.fill);
  map.setPaintProperty(circle, 'circle-radius', zoomExpression(badge.radius));
  map.setPaintProperty(circle, 'circle-stroke-width', [
    'case',
    ['get', 'selected'],
    badge.selectedRingWidth,
    badge.ringWidth,
  ]);
  map.setPaintProperty(circle, 'circle-opacity', opacity(1));
  map.setPaintProperty(circle, 'circle-stroke-opacity', opacity(1));

  const arrow = 'atl-train-badge-arrow';
  map.setLayoutProperty(arrow, 'icon-size', zoomExpression(badge.arrowSize));
  map.setPaintProperty(arrow, 'icon-color', badge.arrowColor);
  map.setPaintProperty(arrow, 'icon-opacity', opacity(1));
}

function setSourceData(map: MapLibreMap, id: string, data: FeatureCollection): void {
  map.getSource<GeoJSONSource>(id)?.setData(data);
}

function createPin(
  label: string,
  color: string,
  options?: { stemHeight?: number; badge?: string },
): { element: HTMLElement; badgeEl: HTMLElement | null } {
  const pin = document.createElement('div');
  pin.style.cssText =
    'display:flex;flex-direction:column;align-items:center;pointer-events:none;' +
    'filter:drop-shadow(0 4px 12px rgb(0 0 0 / .65))';
  const tag = document.createElement('div');
  tag.style.cssText =
    `display:inline-flex;align-items:center;gap:6px;background:${color};color:#14120b;` +
    "font:700 13px/1 'Barlow Semi Condensed',system-ui,sans-serif;" +
    'padding:6px 10px;border-radius:9px;white-space:nowrap';
  const text = document.createElement('span');
  text.textContent = label;
  tag.append(text);

  let badgeEl: HTMLElement | null = null;
  if (options?.badge !== undefined) {
    badgeEl = document.createElement('span');
    badgeEl.textContent = options.badge;
    badgeEl.style.cssText =
      'background:rgba(9,13,22,0.86);color:#ecfdf5;font-variant-numeric:tabular-nums;' +
      'padding:3px 6px;border-radius:6px;font-size:12px;line-height:1';
    if (!options.badge) badgeEl.style.display = 'none';
    tag.append(badgeEl);
  }

  const stem = document.createElement('div');
  stem.style.cssText = `width:2px;height:${options?.stemHeight ?? 16}px;background:${color}`;
  const foot = document.createElement('div');
  foot.style.cssText =
    `width:12px;height:12px;margin-bottom:-6px;border-radius:50%;background:${color};` +
    'border:3px solid #14120b;box-sizing:border-box';
  pin.append(tag, stem, foot);
  return { element: pin, badgeEl };
}

function createBoardingPill(
  color: string,
  onClick: () => void,
): { element: HTMLElement; etaEl: HTMLElement } {
  const pill = document.createElement('button');
  pill.type = 'button';
  pill.style.cssText =
    `display:inline-flex;align-items:center;gap:6px;pointer-events:auto;cursor:pointer;` +
    `background:rgba(9,13,22,0.92);color:#f8fafc;border:1.5px solid ${color};` +
    `box-shadow:0 4px 16px rgba(0,0,0,0.65),0 0 14px ${color}55;` +
    "font:700 13px/1 'Barlow Semi Condensed',system-ui,sans-serif;" +
    'padding:6px 10px;border-radius:999px;white-space:nowrap;' +
    'font-variant-numeric:tabular-nums';
  pill.addEventListener('click', (event) => {
    event.stopPropagation();
    onClick();
  });

  const dot = document.createElement('span');
  dot.style.cssText = `width:8px;height:8px;border-radius:999px;background:${color};box-shadow:0 0 8px ${color};flex-shrink:0`;

  const prefix = document.createElement('span');
  prefix.textContent = 'Your train';
  prefix.style.cssText = 'color:#cbd5e1;font-weight:600';

  const sep = document.createElement('span');
  sep.textContent = '·';
  sep.style.cssText = 'color:#64748b';

  const etaEl = document.createElement('span');
  etaEl.style.cssText = 'color:#6ee7b7;font-weight:700';

  pill.append(dot, prefix, sep, etaEl);
  return { element: pill, etaEl };
}

function formatBoardingPillEta(
  boarding: BoardingTrainMatch,
  lastUpdated: number | null,
  nowMs: number,
): string | null {
  if (/^(brd|board|arr)/i.test(boarding.waitingTimeText)) return null;
  const remaining = secondsRemaining(boarding.waitingSeconds, lastUpdated, nowMs);
  if (remaining <= 30) return null;
  if (remaining < 60) return `${remaining}s`;
  return `${Math.round(remaining / 60)} min`;
}

function tripApproachData(
  trip: PlannedTrip | null,
  boarding: BoardingTrainMatch | null,
  trains: readonly TrainVehicle[],
  trainLayer: TrainLayer3D | null,
): FeatureCollection {
  const firstLeg = trip?.legs[0];
  if (!trip || !firstLeg || !boarding) return { type: 'FeatureCollection', features: [] };

  const train = trains.find((t) => t.id === boarding.trainId);
  const origin = STATIONS_BY_ID[firstLeg.fromStationId];
  if (!train || !origin) return { type: 'FeatureCollection', features: [] };

  const fromProg = getStationTrackProgress(firstLeg.line, firstLeg.fromStationId);
  const trainForward = train.direction === 'S' || train.direction === 'E';
  // Hide trail once the train is right at or past the boarding platform.
  if (Math.abs(fromProg - train.progress) < 0.004) {
    return { type: 'FeatureCollection', features: [] };
  }
  if (trainForward ? train.progress > fromProg + 0.005 : train.progress < fromProg - 0.005) {
    return { type: 'FeatureCollection', features: [] };
  }

  const lineCoords = LINES[firstLeg.line].coordinates;
  const pose = trainLayer?.getInterpolatedTrainPosition(train.id);
  const steps = 20;
  const coords: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    if (i === 0 && pose) {
      coords.push([pose.lng, pose.lat]);
    } else if (i === steps) {
      coords.push([origin.lng, origin.lat]);
    } else {
      const sample = samplePolylineAtProgress(lineCoords, lerp(train.progress, fromProg, i / steps));
      coords.push([sample.lng, sample.lat]);
    }
  }

  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { color: LINES[firstLeg.line].color },
        geometry: { type: 'LineString', coordinates: coords },
      },
    ],
  };
}

function addTransitLayers(map: MapLibreMap): void {
  map.addSource(SOURCE.rail, { type: 'geojson', data: railData() });
  map.addSource(SOURCE.stations, { type: 'geojson', data: stationData() });
  map.addSource(SOURCE.buses, {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
    maxzoom: 14, // fewer tiles to rebuild each time the labels move
  });
  map.addSource(SOURCE.trainBadges, {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
    maxzoom: 15,
  });
  map.addSource(SOURCE.trip, { type: 'geojson', data: tripData(null) });
  map.addSource(SOURCE.tripApproach, {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });
  map.addSource(SOURCE.streetcarStops, {
    type: 'geojson',
    data: buildStreetcarStopsGeoJSON() as never,
  });
  map.addSource(SOURCE.busNextStop, {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] },
  });

  const roundLine = { 'line-cap': 'round', 'line-join': 'round' } as const;
  const lineOffset = zoomExpression(LINE_OFFSET_PX, 1, 'offset');

  map.addLayer({
    id: 'atl-rail-glow',
    type: 'line',
    source: SOURCE.rail,
    layout: roundLine,
    paint: {
      'line-color': ['get', 'glow'],
      'line-width': zoomExpression([[9, 9], [12, 18], [15, 34], [18, 64]], 1, 'weight'),
      'line-blur': zoomExpression([[9, 8], [12, 16], [15, 30], [18, 56]]),
      'line-opacity': 0.12,
      'line-offset': lineOffset,
    },
  });
  map.addLayer({
    id: 'atl-rail-halo',
    type: 'line',
    source: SOURCE.rail,
    layout: roundLine,
    paint: {
      'line-color': ['get', 'color'],
      'line-width': zoomExpression([[9, 4], [12, 8], [15, 14], [18, 28]], 1, 'weight'),
      'line-blur': zoomExpression([[9, 3], [12, 5], [15, 9], [18, 18]]),
      'line-opacity': 0.22,
      'line-offset': lineOffset,
    },
  });
  map.addLayer({
    id: 'atl-rail-core',
    type: 'line',
    source: SOURCE.rail,
    layout: roundLine,
    paint: {
      'line-color': ['get', 'color'],
      'line-width': zoomExpression([[9, 1.8], [12, 3.4], [15, 5], [18, 9]], 1, 'weight'),
      'line-opacity': 0.74,
      'line-offset': lineOffset,
    },
  });

  map.addLayer({
    id: 'atl-trip-approach-line',
    type: 'line',
    source: SOURCE.tripApproach,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['coalesce', ['get', 'color'], '#60a5fa'],
      'line-width': zoomExpression([[9, 2.5], [12, 4.5], [15, 7], [18, 11]]),
      'line-dasharray': [1.8, 2.2],
      'line-opacity': 0.72,
    },
  });

  map.addLayer({
    id: 'atl-trip-glow',
    type: 'line',
    source: SOURCE.trip,
    layout: roundLine,
    paint: {
      'line-color': ['coalesce', ['get', 'glow'], '#ffc94d'],
      'line-width': zoomExpression([[9, 16], [12, 30], [15, 52], [18, 90]]),
      'line-blur': zoomExpression([[9, 12], [12, 22], [15, 40], [18, 70]]),
      'line-opacity': 0.65,
    },
  });
  map.addLayer({
    id: 'atl-trip-core',
    type: 'line',
    source: SOURCE.trip,
    layout: roundLine,
    paint: {
      'line-color': ['coalesce', ['get', 'color'], '#e9a820'],
      'line-width': zoomExpression([[9, 4], [12, 7], [15, 11], [18, 18]]),
    },
  });
  map.addLayer({
    id: 'atl-trip-flow',
    type: 'line',
    source: SOURCE.trip,
    layout: { 'line-join': 'round' },
    paint: {
      'line-color': '#fffbee',
      'line-width': zoomExpression([[9, 2.4], [12, 4], [15, 6], [18, 10]]),
      'line-dasharray': TRIP_DASHES[0],
    },
  });

  // Selected bus next-stop connector & target ring
  map.addLayer({
    id: 'atl-bus-next-glow',
    type: 'line',
    source: SOURCE.busNextStop,
    filter: ['==', ['geometry-type'], 'LineString'],
    layout: roundLine,
    paint: {
      'line-color': '#22d3ee',
      'line-width': zoomExpression([[11, 6], [14, 10], [17, 16]]),
      'line-blur': 6,
      'line-opacity': 0.5,
    },
  });
  map.addLayer({
    id: 'atl-bus-next-line',
    type: 'line',
    source: SOURCE.busNextStop,
    filter: ['==', ['geometry-type'], 'LineString'],
    layout: { 'line-join': 'round' },
    paint: {
      'line-color': '#cffafe',
      'line-width': zoomExpression([[11, 2], [14, 3], [17, 4.5]]),
      'line-dasharray': [2, 2],
    },
  });
  map.addLayer({
    id: 'atl-bus-next-ring',
    type: 'circle',
    source: SOURCE.busNextStop,
    filter: ['==', ['geometry-type'], 'Point'],
    paint: {
      'circle-color': '#083344',
      'circle-radius': zoomExpression([[11, 6], [14, 9], [17, 14]]),
      'circle-stroke-color': '#22d3ee',
      'circle-stroke-width': 2.5,
    },
  });
  map.addLayer({
    id: 'atl-bus-next-label',
    type: 'symbol',
    source: SOURCE.busNextStop,
    filter: ['==', ['geometry-type'], 'Point'],
    layout: {
      'text-field': ['get', 'label'],
      'text-font': FONT_BOLD,
      'text-size': zoomExpression([[11, 11], [15, 13.5]]),
      'text-offset': [0, -1.5],
      'text-anchor': 'bottom',
      'text-allow-overlap': true,
    },
    paint: {
      'text-color': '#ecfeff',
      'text-halo-color': '#041318',
      'text-halo-width': 1.8,
    },
  });

  // Atlanta Streetcar stop dots & labels
  map.addLayer({
    id: 'atl-streetcar-stop-dot',
    type: 'circle',
    source: SOURCE.streetcarStops,
    minzoom: 12.8,
    paint: {
      'circle-color': '#042f2e',
      'circle-radius': zoomExpression([[13, 3], [16, 5.5]]),
      'circle-stroke-color': '#22d3ee',
      'circle-stroke-width': 1.5,
    },
  });
  map.addLayer({
    id: 'atl-streetcar-stop-label',
    type: 'symbol',
    source: SOURCE.streetcarStops,
    minzoom: 14.0,
    layout: {
      'text-field': ['get', 'name'],
      'text-font': FONT_REGULAR,
      'text-size': zoomExpression([[14, 10], [16.5, 12.5]]),
      'text-variable-anchor': ['top', 'bottom', 'left', 'right'],
      'text-radial-offset': 0.85,
      'text-max-width': 10,
    },
    paint: {
      'text-color': '#a5f3fc',
      'text-halo-color': 'rgba(4, 19, 24, 0.92)',
      'text-halo-width': 1.5,
    },
  });

  map.addLayer({
    id: 'atl-station-selected-glow',
    type: 'circle',
    source: SOURCE.stations,
    filter: ['==', ['get', 'id'], ''],
    paint: {
      'circle-color': '#ffffff',
      'circle-radius': zoomExpression([[9, 16], [12, 26], [15, 42], [18, 64]]),
      'circle-blur': 1,
      'circle-opacity': 0.5,
    },
  });
  const hubOr = (hub: number, other: number): ExpressionSpecification => [
    'case',
    ['get', 'hub'],
    hub,
    other,
  ];
  map.addLayer({
    id: 'atl-station-hub-ring',
    type: 'circle',
    source: SOURCE.stations,
    filter: ['get', 'hub'],
    paint: {
      'circle-color': '#0b101b',
      'circle-opacity': 0.55,
      'circle-radius': zoomExpression([[9, 5.5], [12, 11], [15, 18], [18, 34]]),
      'circle-stroke-color': '#ffffff',
      'circle-stroke-opacity': 0.75,
      'circle-stroke-width': zoomExpression([[9, 1], [12, 1.4], [16, 2.2]]),
    },
  });
  map.addLayer({
    id: 'atl-station-terminus-ring',
    type: 'circle',
    source: SOURCE.stations,
    filter: ['get', 'terminus'],
    paint: {
      'circle-color': '#0b101b',
      'circle-opacity': 0.45,
      'circle-radius': zoomExpression([[9, 5], [12, 9.5], [15, 16], [18, 30]]),
      'circle-stroke-color': ['get', 'color'],
      'circle-stroke-opacity': 0.9,
      'circle-stroke-width': zoomExpression([[9, 1.2], [12, 1.8], [16, 2.6]]),
    },
  });
  map.addLayer({
    id: 'atl-station-ring',
    type: 'circle',
    source: SOURCE.stations,
    layout: { 'circle-sort-key': hubOr(1, 0) },
    paint: {
      'circle-color': '#0b101b',
      'circle-radius': [
        'interpolate',
        ['linear'],
        ['zoom'],
        9,
        hubOr(3.2, 2),
        12,
        hubOr(6.5, 4.6),
        15,
        hubOr(11, 8.5),
        18,
        hubOr(21, 17),
      ],
      'circle-stroke-color': '#f4f7fc',
      'circle-stroke-width': zoomExpression([[9, 0.9], [12, 1.8], [16, 3]]),
    },
  });
  map.addLayer({
    id: 'atl-station-core',
    type: 'circle',
    source: SOURCE.stations,
    paint: {
      'circle-color': ['get', 'color'],
      'circle-radius': [
        'interpolate',
        ['linear'],
        ['zoom'],
        10,
        0,
        12,
        hubOr(3, 1.9),
        15,
        hubOr(5.5, 4),
        18,
        hubOr(11, 8),
      ],
    },
  });
  map.addLayer({
    id: 'atl-station-selected',
    type: 'circle',
    source: SOURCE.stations,
    filter: ['==', ['get', 'id'], ''],
    paint: {
      'circle-color': 'rgba(0,0,0,0)',
      'circle-radius': zoomExpression([[9, 9], [12, 16], [15, 25], [18, 44]]),
      'circle-stroke-color': TRIP_COLOR,
      'circle-stroke-width': 3,
    },
  });
}

/** Labels go above the 3D vehicles, so they are added after the bus and train layers. */
function addLabelLayers(map: MapLibreMap): void {
  map.addLayer({
    id: BUS_LABEL_LAYER,
    type: 'symbol',
    source: SOURCE.buses,
    minzoom: BUS_LABEL_MIN_ZOOM,
    layout: {
      visibility: 'none',
      'text-field': ['get', 'route'],
      'text-font': FONT_BOLD,
      'text-size': zoomExpression([[13.5, 11], [16, 13], [18, 16]]),
      'text-anchor': 'bottom',
      // Clears the roof as the bus grows with zoom.
      'text-offset': [
        'interpolate',
        ['linear'],
        ['zoom'],
        13.5,
        ['literal', [0, -0.9]],
        16,
        ['literal', [0, -1.6]],
        18,
        ['literal', [0, -2.9]],
      ],
      'text-padding': 1,
      'symbol-sort-key': ['case', ['get', 'selected'], 0, 1],
    },
    paint: {
      'text-color': ['case', ['get', 'selected'], '#ffffff', '#8ff0f4'],
      'text-halo-color': '#041318',
      'text-halo-width': 1.6,
    },
  });
  map.addLayer({
    id: 'atl-station-label',
    type: 'symbol',
    source: SOURCE.stations,
    minzoom: 10.4,
    layout: {
      // Hubs and end-of-line termini are labelled at every zoom; other names arrive as space allows.
      'text-field': [
        'step',
        ['zoom'],
        ['case', ['any', ['get', 'hub'], ['get', 'terminus']], ['get', 'name'], ''],
        11.4,
        ['get', 'name'],
      ],
      'text-font': FONT_BOLD,
      'text-size': [
        'interpolate',
        ['linear'],
        ['zoom'],
        11,
        ['case', ['any', ['get', 'hub'], ['get', 'terminus']], 13, 11.5],
        16,
        ['case', ['any', ['get', 'hub'], ['get', 'terminus']], 18, 15.5],
      ],
      'text-letter-spacing': 0.02,
      'text-variable-anchor': ['left', 'right', 'top', 'bottom'],
      'text-radial-offset': 1.25,
      'text-justify': 'auto',
      'text-max-width': 9,
      'text-padding': 2,
      'symbol-sort-key': ['case', ['get', 'hub'], 0, 1],
    },
    paint: {
      'text-color': ['case', ['get', 'hub'], '#ffffff', '#f8fafc'],
      'text-halo-color': 'rgba(4, 7, 13, 0.98)',
      'text-halo-width': 2.6,
      'text-halo-blur': 0.25,
    },
  });

  // Train badges, last so that no name covers a train. `applyTrainStyle` shows, colors and
  // sizes them to suit the current train style.
  map.addImage(TRAIN_ARROW_IMAGE, createArrowImage(), { sdf: true, pixelRatio: 2 });
  const selectedOnTop: ExpressionSpecification = ['case', ['get', 'selected'], 1, 0];
  map.addLayer({
    id: 'atl-train-badge-glow',
    type: 'circle',
    source: SOURCE.trainBadges,
    layout: { visibility: 'none' },
    paint: {
      'circle-color': ['get', 'color'],
      'circle-radius': zoomExpression([[9, 21], [12, 26], [15, 32]]),
      'circle-blur': 0.75,
      'circle-pitch-scale': 'viewport',
    },
  });
  map.addLayer({
    id: 'atl-train-badge-circle',
    type: 'circle',
    source: SOURCE.trainBadges,
    layout: { visibility: 'none', 'circle-sort-key': selectedOnTop },
    paint: {
      'circle-stroke-color': ['get', 'color'],
      'circle-pitch-scale': 'viewport',
    },
  });
  map.addLayer({
    id: 'atl-train-badge-arrow',
    type: 'symbol',
    source: SOURCE.trainBadges,
    layout: {
      visibility: 'none',
      'icon-image': TRAIN_ARROW_IMAGE,
      // Points along the track as seen on screen, however the map is turned.
      'icon-rotate': ['get', 'bearing'],
      'icon-rotation-alignment': 'map',
      'icon-pitch-alignment': 'viewport',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'symbol-sort-key': selectedOnTop,
    },
  });
}

/** Height of the top bar and follow pill on phones: the map under them is not really visible. */
const PHONE_HUD_TOP = 96;

/**
 * How much of the bottom of a phone screen the sheet for a new selection will cover; 0 where
 * panels float beside the map. An estimate (the sheet's compact height limit, see MobileSheet)
 * because the camera moves before that sheet has been laid out.
 */
function phoneSheetInset(map: MapLibreMap): number {
  const { clientWidth: width, clientHeight: height } = map.getContainer();
  if (width >= 768) return 0;
  return Math.round(Math.min(Math.max(height * 0.44, Math.min(320, height * 0.64)), height * 0.6));
}

/** A flyTo/easeTo `offset` that puts the target mid-way between the top bar and the sheet. */
function aboveSheetOffset(map: MapLibreMap): [number, number] {
  const inset = phoneSheetInset(map);
  return inset > 0 ? [0, Math.round((PHONE_HUD_TOP - inset) / 2)] : [0, 0];
}

/** Whether a spot on the ground is on screen and, on phones, clear of the top bar and sheet. */
function isInClearView(map: MapLibreMap, lngLat: [number, number]): boolean {
  const inset = phoneSheetInset(map);
  // The bounds rule out a spot behind a tilted camera, which can project to anywhere. They are a
  // box around the tilted view though, so they also hold ground that is off screen.
  if (!map.getBounds().contains(lngLat)) return false;
  const { clientWidth: width, clientHeight: height } = map.getContainer();
  const { x, y } = map.project(lngLat);
  if (inset === 0) return x >= 0 && x <= width && y >= 0 && y <= height;
  return x >= 24 && x <= width - 24 && y >= PHONE_HUD_TOP && y <= height - inset - 24;
}

/** Leaves room for the HUD: a left panel on desktop, a bottom sheet on phones. */
function tripPadding(map: MapLibreMap): PaddingOptions {
  const { clientWidth: width, clientHeight: height } = map.getContainer();
  return width >= 1024
    ? { top: 110, bottom: 110, left: 440, right: 110 }
    : width >= 768
      ? { top: 110, bottom: 110, left: Math.min(400, width * 0.45), right: 60 }
      : {
          top: height * 0.14,
          bottom: Math.max(height * 0.5, phoneSheetInset(map) + 24),
          left: 36,
          right: 36,
        };
}

/** Nearest station under the pointer, among the ones currently drawn. */
function pickStation(
  map: MapLibreMap,
  x: number,
  y: number,
): { id: string; distance: number } | null {
  const reach = 9;
  const hits = map.queryRenderedFeatures(
    [
      [x - reach, y - reach],
      [x + reach, y + reach],
    ],
    { layers: ['atl-station-hub-ring', 'atl-station-ring', 'atl-station-label'] },
  );
  let best: { id: string; distance: number } | null = null;
  for (const hit of hits) {
    const station = STATIONS_BY_ID[String(hit.properties.id)];
    if (!station) continue;
    const point = map.project([station.lng, station.lat]);
    const distance = Math.hypot(point.x - x, point.y - y);
    if (!best || distance < best.distance) best = { id: station.id, distance };
  }
  return best;
}

interface PickLayers {
  trains: TrainLayer3D;
  buses: BusLayer3D;
  planes: PlaneLayer3D;
  streetcars: StreetcarLayer3D;
}
type Pick = { kind: VehicleKind | 'station'; id: string; distance: number };

function pickAt(map: MapLibreMap, layers: PickLayers, x: number, y: number): Pick | null {
  const flight = layers.planes.pickPlane(map, x, y);
  const train = layers.trains.pickTrain(map, x, y);
  const streetcar = layers.streetcars.pickStreetcar(map, x, y);
  const bus = layers.buses.pickBus(map, x, y);
  const station = pickStation(map, x, y);
  let best: Pick | null = null;
  // Moving targets come first and win unless something after them was clearly aimed at.
  // Without that margin, the buses crowding a station would make it impossible to click.
  // Planes lead because they are drawn over everything else.
  for (const candidate of [
    flight && { kind: 'flight' as const, ...flight },
    train && { kind: 'train' as const, ...train },
    streetcar && { kind: 'streetcar' as const, ...streetcar },
    bus && { kind: 'bus' as const, ...bus },
    station && { kind: 'station' as const, ...station },
  ]) {
    if (candidate && (!best || candidate.distance + 6 < best.distance)) best = candidate;
  }
  return best;
}

interface ChaseTarget {
  lng: number;
  lat: number;
  bearing: number;
  altitudeMeters?: number;
}

/**
 * The map center and zoom that put a vehicle mid-screen, as large as `zoom` shows things on the
 * ground. The map center is always at ground level, so for a plane it is the spot hidden behind
 * the plane, and the camera has to be as much further from it as the plane is above it.
 */
function chaseView(
  map: MapLibreMap,
  { lng, lat, altitudeMeters = 0 }: ChaseTarget,
  zoom: number,
  pitch: number,
  bearing: number,
): { center: [number, number]; zoom: number } {
  if (altitudeMeters <= 0) return { center: [lng, lat], zoom };
  const metersPerPixel = (40_075_016.686 * Math.cos(lat * DEG)) / (512 * 2 ** zoom);
  const halfHeight = map.getCanvas().clientHeight / 2;
  const eyeToPlane =
    (halfHeight / Math.tan((map.getVerticalFieldOfView() * DEG) / 2)) * metersPerPixel;
  const planeToGround = altitudeMeters / Math.cos(pitch * DEG);
  return {
    center: offsetLngLat(lng, lat, bearing, altitudeMeters * Math.tan(pitch * DEG)),
    zoom: zoom - Math.log2(1 + planeToGround / eyeToPlane),
  };
}

/**
 * How far behind a chased vehicle the map center has to sit for the vehicle to show mid-way
 * between the top bar and the open bottom sheet instead of at the middle of the screen. Zero
 * when no sheet covers the map. `zoom` is the zoom the vehicle itself is seen at.
 */
function chaseLiftMeters(
  map: MapLibreMap,
  lat: number,
  zoom: number,
  pitch: number,
  isAirborne: boolean,
): number {
  const height = map.getContainer().clientHeight;
  const inset = Math.min(getSheetInset(), height * 0.6);
  const lift = (inset - PHONE_HUD_TOP) / 2;
  if (lift <= 0) return 0;
  const metersPerPixel = (40_075_016.686 * Math.cos(lat * DEG)) / (512 * 2 ** zoom);
  // A plane hangs on the line of sight, so sliding the camera back moves it straight up the
  // screen by the part of that slide that is square to the view.
  if (isAirborne) return (lift * metersPerPixel) / Math.cos(Math.min(pitch, 75) * DEG);
  const eyeToCenter = height / 2 / Math.tan((map.getVerticalFieldOfView() * DEG) / 2);
  // The ray through a pixel `lift` above the middle meets the ground this far past the center.
  const rayTilt = Math.atan(lift / eyeToCenter);
  const rayPitch = Math.min(pitch * DEG + rayTilt, 80 * DEG);
  return ((eyeToCenter * Math.sin(rayTilt)) / Math.cos(rayPitch)) * metersPerPixel;
}

/**
 * Where to put the map center, and how far to zoom out, so that a plane is drawn `offsetY` pixels
 * from the middle of the screen. A plane hangs in the sky in front of ground further on, so the
 * center is the ground met by the line of sight through that pixel, not the ground under the plane.
 */
function planeReveal(
  map: MapLibreMap,
  { lng, lat, altitudeMeters = 0 }: ChaseTarget,
  offsetY: number,
): { center: [number, number]; zoom: number } {
  const zoom = map.getZoom();
  const pitch = Math.min(map.getPitch(), 75) * DEG;
  const eyeToCenter =
    map.getContainer().clientHeight / 2 / Math.tan((map.getVerticalFieldOfView() * DEG) / 2);
  const rayPitch = Math.min(pitch + Math.atan(-offsetY / eyeToCenter), 80 * DEG);
  const metersPerPixel = (40_075_016.686 * Math.cos(lat * DEG)) / (512 * 2 ** zoom);
  // A plane near the camera's own height cannot be framed: back off until it is half-way down.
  const ceiling = eyeToCenter * metersPerPixel * Math.cos(pitch) * 0.5;
  return {
    center: offsetLngLat(lng, lat, map.getBearing(), altitudeMeters * Math.tan(rayPitch)),
    zoom: altitudeMeters > ceiling ? zoom - Math.log2(altitudeMeters / ceiling) : zoom,
  };
}

interface ChaseState {
  /** Vehicle being chased; null once the user takes over, even before the prop clears. */
  target: { kind: VehicleKind; id: string } | null;
  elapsed: number;
  missing: number;
  zoom: number;
  pitch: number;
}

export function AtlantaMap(props: AtlantaMapProps) {
  const {
    trains,
    buses,
    flights = [],
    visibleLines,
    showBuses,
    showFlights = true,
    show3DBuildings,
    theme = 'midnight',
    trainStyle = DEFAULT_TRAIN_STYLE,
    selectedTrainId,
    followTrainId,
    selectedStationId,
    plannedTrip,
    boardingTrain = null,
    lastUpdated = null,
    cameraPresetTarget,
    cameraCommand,
    selectedBusId = null,
    followBusId = null,
    selectedFlightId = null,
    followFlightId = null,
    selectedStreetcarId = null,
    followStreetcarId = null,
    userLocation = null,
  } = props;

  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const userMarkerRef = useRef<Marker | null>(null);
  const boardingMarkerRef = useRef<{
    marker: Marker;
    etaEl: HTMLElement;
    trainId: string;
    line: string;
  } | null>(null);
  const arriveBadgeElRef = useRef<HTMLElement | null>(null);
  const landmarkLayerRef = useRef<LandmarkLayer3D | null>(null);
  const streetcarLayerRef = useRef<StreetcarLayer3D | null>(null);
  const planeLayerRef = useRef<PlaneLayer3D | null>(null);
  const trainLayerRef = useRef<TrainLayer3D | null>(null);
  const busLayerRef = useRef<BusLayer3D | null>(null);
  const chaseRef = useRef<ChaseState>({ target: null, elapsed: 0, missing: 0, ...CHASE.train });
  const zoomGoalRef = useRef<{ target: number; until: number } | null>(null);
  const nextStopEmptyRef = useRef(true);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  // Map listeners outlive renders, so they read the current props from here.
  const propsRef = useRef(props);
  useEffect(() => {
    propsRef.current = props;
  });

  // Reported even with nothing to release: moving the map also calls off a follow that is still
  // waiting for its vehicle to turn up.
  const releaseChase = () => {
    chaseRef.current.target = null;
    propsRef.current.onStopFollow();
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const isMobile = window.innerWidth < 768;
    const isTouch = window.matchMedia('(pointer: coarse)').matches;
    // Kept, because the camera is constrained several times a frame and measuring can force a layout.
    let minZoom = minZoomFor(container);
    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container,
        ...HOME,
        zoom: isMobile ? 12.6 : HOME.zoom,
        pitch: isMobile ? 42 : HOME.pitch,
        minZoom,
        maxZoom: MAX_ZOOM,
        maxPitch: 75,
        renderWorldCopies: false,
        transformConstrain: (center, zoom) => ({
          center: new LngLat(
            clamp(center.lng, CAMERA_BOUNDS.west, CAMERA_BOUNDS.east),
            clamp(center.lat, CAMERA_BOUNDS.south, CAMERA_BOUNDS.north),
          ),
          zoom: clamp(zoom, minZoom, MAX_ZOOM),
        }),
        pixelRatio: Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO),
        attributionControl: false,
        canvasContextAttributes: { antialias: true, contextType: 'webgl2' },
        locale: { 'Map.Title': 'Live 3D map of MARTA trains in Atlanta' },
      });
    } catch (error) {
      console.error('The map could not start.', error);
      setFailed(true);
      return;
    }
    mapRef.current = map;
    // Consistent, predictable zoom speed across mouse wheels and trackpads.
    map.scrollZoom.setWheelZoomRate(1 / 360);
    map.scrollZoom.setZoomRate(1 / 90);
    map.addControl(new AttributionControl({ compact: true }), 'bottom-right');
    // MapLibre expands the compact attribution pill on load; keep it collapsed into the "i" icon.
    const collapseAttribution = () => {
      container
        .querySelectorAll('.maplibregl-ctrl-attrib.maplibregl-compact-show')
        .forEach((el) => el.classList.remove('maplibregl-compact-show'));
    };
    collapseAttribution();
    map.on('load', collapseAttribution);
    map.on('styledata', collapseAttribution);
    map.on('resize', () => {
      minZoom = minZoomFor(container);
      map.setMinZoom(minZoom);
    });
    const detachCameraRig = attachCameraRig(map, { onUserTakeover: releaseChase });

    const abort = new AbortController();
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const activePointers = new Set<number>();
    const isPointerDown = () => activePointers.size > 0;
    let dashTimer = 0;
    let dashStep = 0;
    let labelTimer = 0;
    let labelsMoved = false;
    let hasBusLabels = false;
    let trainBadgeTimer = 0;
    let boardingEtaTimer = 0;
    let lastCameraMoveAt = 0;
    const markCameraMoved = () => {
      lastCameraMoveAt = performance.now();
    };
    map.on('move', markCameraMoved);
    map.on('moveend', markCameraMoved);
    const isCameraSettling = () =>
      map.isMoving() || map.isZooming() || performance.now() - lastCameraMoveAt < 450;

    const moveTrainBadges = (dt: number) => {
      trainBadgeTimer += dt;
      if (trainBadgeTimer < TRAIN_BADGE_INTERVAL_S) return;
      if (isCameraSettling()) {
        trainBadgeTimer = 0;
        return;
      }
      const badge = TRAIN_BADGES[propsRef.current.trainStyle ?? DEFAULT_TRAIN_STYLE];
      if (!badge || map.getZoom() > badge.fade[1]) return;
      trainBadgeTimer = 0;
      const { trains: current, visibleLines: lines, selectedTrainId: selected } = propsRef.current;
      setSourceData(map, SOURCE.trainBadges, trainBadgeData(current, lines, trainLayer, selected));
    };

    const animateTrip = (dt: number) => {
      if (!propsRef.current.plannedTrip || reducedMotion.matches || isCameraSettling()) return;
      dashTimer += dt;
      if (dashTimer < TRIP_DASH_INTERVAL_S * 1.8) return;
      dashTimer = 0;
      dashStep = (dashStep + 1) % TRIP_DASHES.length;
      map.setPaintProperty('atl-trip-flow', 'line-dasharray', TRIP_DASHES[dashStep]);
    };

    const moveBusLabels = (dt: number) => {
      labelTimer += dt;
      if (!labelsMoved || labelTimer < BUS_LABEL_INTERVAL_S * 2.5) return;
      // Avoid GeoJSON worker tile rebuilds while zooming/panning or between scroll wheel notches.
      if (isCameraSettling()) {
        labelTimer = 0;
        return;
      }
      // Start just before the labels appear, so they are in place when they do.
      if (!propsRef.current.showBuses || map.getZoom() < BUS_LABEL_MIN_ZOOM - 0.3) return;
      labelTimer = 0;
      // Each upload makes MapLibre place labels again and repaint until they have faded in.
      // With no bus in view, clear them once so none is left hanging where a bus used to be.
      if (!busLayer.hasBusOnScreen()) {
        if (hasBusLabels) setSourceData(map, SOURCE.buses, { type: 'FeatureCollection', features: [] });
        hasBusLabels = false;
        return;
      }
      labelsMoved = false;
      hasBusLabels = true;
      const { buses: current, selectedBusId: selected = null } = propsRef.current;
      setSourceData(map, SOURCE.buses, busLabelData(current, busLayer, selected));
    };

    const locateVehicle = ({ kind, id }: { kind: VehicleKind; id: string }): ChaseTarget | null => {
      switch (kind) {
        case 'train':
          return trainLayer.getInterpolatedTrainPosition(id);
        case 'bus':
          return busLayer.getInterpolatedBusPosition(id);
        case 'flight':
          return planeLayer.getInterpolatedPlanePosition(id);
        case 'streetcar':
          return streetcarLayer.getInterpolatedStreetcarPosition(id);
      }
    };

    const chaseVehicle = (dt: number) => {
      const chase = chaseRef.current;
      // Moving the camera cancels gestures, so hold still while a press may become a drag.
      if (!chase.target || isPointerDown()) return;
      const vehicle = locateVehicle(chase.target);
      if (!vehicle) {
        chase.missing += dt;
        if (chase.missing > FOLLOW_GRACE_S[chase.target.kind]) releaseChase();
        return;
      }
      chase.missing = 0;
      chase.elapsed += dt;

      // The camera eases away from where it was, then tightens its grip on the vehicle.
      const grip = dampFactor(lerp(0.6, 5, clamp(chase.elapsed / 1.6, 0, 1)), dt);
      const turn = dampFactor(lerp(0.5, 1.8, clamp(chase.elapsed / 1.6, 0, 1)), dt);
      const pitch = lerp(map.getPitch(), chase.pitch, turn);
      const bearing = lerpAngle(map.getBearing(), vehicle.bearing, turn);
      const view = chaseView(map, vehicle, chase.zoom, pitch, bearing);
      const zoom = lerp(map.getZoom(), view.zoom, turn);
      // Keep the vehicle clear of an open bottom sheet by centering on a spot behind it.
      const isAirborne = (vehicle.altitudeMeters ?? 0) > 0;
      const lift = chaseLiftMeters(
        map,
        vehicle.lat,
        // chaseView zooms out to fit a plane's height; the plane itself is seen at the chase zoom.
        zoom + (chase.zoom - view.zoom),
        pitch,
        isAirborne,
      );
      const goal =
        lift > 0 ? offsetLngLat(view.center[0], view.center[1], bearing, -lift) : view.center;
      const center = map.getCenter();
      map.jumpTo({
        center: [lerp(center.lng, goal[0], grip), lerp(center.lat, goal[1], grip)],
        zoom,
        pitch,
        bearing,
      });
    };

    const updateBoardingMarker = (dt: number) => {
      const active = boardingMarkerRef.current;
      const { boardingTrain: current, lastUpdated: updated = null } = propsRef.current;
      if (!active || !current) return;

      const pose = trainLayer.getInterpolatedTrainPosition(active.trainId);
      if (pose) {
        active.marker.setLngLat([pose.lng, pose.lat]);
      }

      boardingEtaTimer += dt;
      if (boardingEtaTimer >= 1) {
        boardingEtaTimer = 0;
        const etaText = formatBoardingPillEta(current, updated, Date.now());
        if (etaText) {
          active.etaEl.textContent = etaText;
          active.marker.getElement().style.display = 'inline-flex';
        } else {
          active.marker.getElement().style.display = 'none';
        }
      }
    };

    const pacer = new FramePacer(map, {
      isFollowing: () => chaseRef.current.target !== null,
      onOverload: () => {
        const ratio = map.getPixelRatio();
        if (ratio > 1) map.setPixelRatio(Math.max(1, ratio - 0.25));
      },
    });
    const landmarkLayer = new LandmarkLayer3D({ visible: propsRef.current.show3DBuildings });
    const streetcarLayer = new StreetcarLayer3D(pacer, { visible: propsRef.current.visibleLines.STREETCAR });
    const planeLayer = new PlaneLayer3D(pacer);
    const busLayer = new BusLayer3D(pacer, {
      onFrame: () => {
        labelsMoved = true;
      },
    });
    // The train layer's loop never pauses, so it drives everything else that animates.
    const trainLayer = new TrainLayer3D(pacer, {
      onFrame: (dt) => {
        const step = Math.min(dt, 0.1);
        animateTrip(step);
        chaseVehicle(step);
        moveBusLabels(step);
        moveTrainBadges(step);
        updateBoardingMarker(step);
      },
    });

    const pickLayers: PickLayers = {
      trains: trainLayer,
      buses: busLayer,
      planes: planeLayer,
      streetcars: streetcarLayer,
    };

    const onPointerDown = (event: PointerEvent) => {
      activePointers.add(event.pointerId);
    };
    const onPointerUp = (event: PointerEvent) => {
      activePointers.delete(event.pointerId);
    };
    const onWindowBlur = () => {
      activePointers.clear();
    };
    container.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('blur', onWindowBlur);

    map.on('dragstart', releaseChase);
    map.on('wheel', () => {
      zoomGoalRef.current = null;
      releaseChase();
    });
    // Any other gesture (pinch, rotate, keyboard) carries the DOM event that caused it.
    map.on('movestart', (event) => {
      if (event.originalEvent) releaseChase();
    });

    map.once('style.load', () => {
      add3DBuildings(map, propsRef.current.show3DBuildings);
      if (propsRef.current.show3DBuildings && map.getLayer(BUILDINGS_LAYER_ID)) {
        map.setFilter(BUILDINGS_LAYER_ID, [
          'all',
          ['!=', ['get', 'hide_3d'], true],
          LANDMARK_BUILDING_FILTER as ExpressionSpecification,
        ]);
      }
      addTransitLayers(map);
      map.addLayer(landmarkLayer);
      map.addLayer(streetcarLayer);
      map.addLayer(busLayer);
      map.addLayer(trainLayer);
      map.addLayer(planeLayer);
      addLabelLayers(map);
      if (propsRef.current.theme && propsRef.current.theme !== 'midnight') {
        applyMapTheme(map, propsRef.current.theme);
      }
      landmarkLayerRef.current = landmarkLayer;
      streetcarLayerRef.current = streetcarLayer;
      planeLayerRef.current = planeLayer;
      busLayerRef.current = busLayer;
      if (propsRef.current.busLayerRef) propsRef.current.busLayerRef.current = busLayer;
      trainLayerRef.current = trainLayer;

      map.on('click', (event: MapMouseEvent) => {
        const {
          onSelectTrain,
          onSelectBus,
          onSelectFlight,
          onSelectStreetcar,
          onSelectStation,
          ...current
        } = propsRef.current;
        const pick = pickAt(map, pickLayers, event.point.x, event.point.y);
        if (pick?.kind === 'train') onSelectTrain(pick.id);
        else if (pick?.kind === 'bus') onSelectBus?.(pick.id);
        else if (pick?.kind === 'flight') onSelectFlight?.(pick.id);
        else if (pick?.kind === 'streetcar') onSelectStreetcar?.(pick.id);
        else if (pick?.kind === 'station') onSelectStation(pick.id);
        else {
          if (current.selectedTrainId) onSelectTrain(null);
          if (current.selectedBusId) onSelectBus?.(null);
          if (current.selectedFlightId) onSelectFlight?.(null);
          if (current.selectedStreetcarId) onSelectStreetcar?.(null);
          if (current.selectedStationId) onSelectStation(null);
        }
      });
      let lastHoverAt = 0;
      if (!isTouch) {
        map.on('mousemove', (event: MapMouseEvent) => {
          if (isPointerDown() || map.isMoving() || map.isZooming()) return;
          const now = performance.now();
          if (now - lastHoverAt < 80) return;
          lastHoverAt = now;
          const pick = pickAt(map, pickLayers, event.point.x, event.point.y);
          map.getCanvas().style.cursor = pick ? 'pointer' : '';
        });
      }
      setReady(true);
    });

    void loadAtlantaStyle(abort.signal).then((style) => {
      if (!abort.signal.aborted) map.setStyle(style);
    });

    return () => {
      abort.abort();
      detachCameraRig();
      container.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('blur', onWindowBlur);
      // Free Three.js resources while the shared WebGL context is still alive.
      landmarkLayer.dispose();
      streetcarLayer.dispose();
      planeLayer.dispose();
      busLayer.dispose();
      trainLayer.dispose();
      boardingMarkerRef.current?.marker.remove();
      boardingMarkerRef.current = null;
      arriveBadgeElRef.current = null;
      map.remove();
      mapRef.current = null;
      landmarkLayerRef.current = null;
      streetcarLayerRef.current = null;
      planeLayerRef.current = null;
      busLayerRef.current = null;
      if (propsRef.current.busLayerRef) propsRef.current.busLayerRef.current = null;
      trainLayerRef.current = null;
      setReady(false);
    };
    // The map is created once; `releaseChase` only touches refs.
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const isMobile = map.getContainer().clientWidth < 768;
    // Smart Trip Focus: when planning a trip, only show upcoming catchable trains for the trip's legs
    // (always including the matched Leg 1 boarding train, e.g. an inbound turnaround at a terminus).
    let displayedTrains = plannedTrip
      ? trains.filter(
          (t) =>
            t.id === selectedTrainId ||
            t.id === boardingTrain?.trainId ||
            isTrainCatchableForTrip(t, plannedTrip),
        )
      : trains;
    // Mobile focus mode: hide other trains when one train or bus is selected so the map stays clean.
    if (isMobile && selectedBusId) {
      displayedTrains = [];
    } else if (isMobile && selectedTrainId) {
      displayedTrains = displayedTrains.filter((t) => t.id === selectedTrainId);
    }
    trainLayerRef.current?.updateData(displayedTrains, visibleLines);
  }, [ready, trains, visibleLines, selectedTrainId, selectedBusId, plannedTrip, boardingTrain?.trainId]);

  useEffect(() => {
    if (ready) trainLayerRef.current?.setSelectedTrain(selectedTrainId);
  }, [ready, selectedTrainId]);

  const hasTrip = plannedTrip !== null;
  useEffect(() => {
    const map = mapRef.current;
    const layer = trainLayerRef.current;
    if (!ready || !map || !layer) return;
    layer.setTrainStyle(trainStyle);
    applyTrainStyle(map, trainStyle, hasTrip);
    if (TRAIN_BADGES[trainStyle]) {
      // Badges are not kept up to date while hidden, so place them before they appear.
      const { trains: current, visibleLines: lines, selectedTrainId: selected } = propsRef.current;
      setSourceData(map, SOURCE.trainBadges, trainBadgeData(current, lines, layer, selected));
    }
  }, [ready, trainStyle, hasTrip]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const isMobile = map.getContainer().clientWidth < 768;
    // Smart Trip Focus: when planning a trip, only show buses near the trip's origin/destination.
    let displayedBuses = plannedTrip
      ? buses.filter((b) => b.id === selectedBusId || isBusRelevantToTrip(b, plannedTrip))
      : buses;
    // Mobile focus mode: hide other buses when a single bus or train is selected.
    if (isMobile && selectedTrainId) {
      displayedBuses = [];
    } else if (isMobile && selectedBusId) {
      displayedBuses = displayedBuses.filter((b) => b.id === selectedBusId);
    }
    const busVisible = showBuses && !(isMobile && selectedTrainId);
    busLayerRef.current?.updateData(displayedBuses, busVisible, selectedBusId);
  }, [ready, buses, showBuses, selectedBusId, selectedTrainId, plannedTrip]);

  useEffect(() => {
    if (ready) planeLayerRef.current?.updateData(flights, showFlights, selectedFlightId);
  }, [ready, flights, showFlights, selectedFlightId]);

  useEffect(() => {
    if (ready) streetcarLayerRef.current?.setSelectedStreetcar(selectedStreetcarId);
  }, [ready, selectedStreetcarId]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const showStreetcar = visibleLines.STREETCAR && !plannedTrip;
    streetcarLayerRef.current?.setVisible(showStreetcar);
    const vis = showStreetcar ? 'visible' : 'none';
    if (map.getLayer('atl-streetcar-stop-dot')) {
      map.setLayoutProperty('atl-streetcar-stop-dot', 'visibility', vis);
    }
    if (map.getLayer('atl-streetcar-stop-label')) {
      map.setLayoutProperty('atl-streetcar-stop-label', 'visibility', vis);
    }
  }, [ready, visibleLines.STREETCAR, plannedTrip]);

  useEffect(() => {
    const map = mapRef.current;
    if (ready && map) applyMapTheme(map, theme);
  }, [ready, theme]);

  // Highlight selected bus's OR train's next stop with a glowing dashed connector & stop pin
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;

    const selectedBus =
      showBuses && selectedBusId ? buses.find((b) => b.id === selectedBusId) : undefined;
    if (selectedBus?.nextStop) {
      nextStopEmptyRef.current = false;
      const { nextStop } = selectedBus;
      const stop: [number, number] = [nextStop.lng, nextStop.lat];
      const draw = () => {
        const layer = busLayerRef.current;
        const pose = layer?.getInterpolatedBusPosition(selectedBus.id) ?? selectedBus;
        const start: [number, number] = [pose.lng, pose.lat];
        // Along the road when the bus is following one; otherwise straight to the stop.
        const route = layer?.getBusRouteToStop(selectedBus.id, stop) ?? [start, stop];
        const meters =
          layer?.getBusMetersToStop(selectedBus.id, stop) ?? haversineMeters(start, stop);
        const eta = busEtaSeconds(nextStop, Date.now());
        const etaText = eta === undefined ? '' : ` · ${formatBusEta(eta, meters)}`;
        setSourceData(map, SOURCE.busNextStop, {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: { type: 'LineString', coordinates: route },
              properties: {},
            },
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: stop },
              properties: { label: `NEXT STOP · ${nextStop.name}${etaText}` },
            },
          ],
        });
      };
      draw();
      // The bus keeps moving between reports, so its line and the wording follow it.
      const timer = window.setInterval(draw, 1_000);
      return () => window.clearInterval(timer);
    }

    const selectedTrain = selectedTrainId ? trains.find((t) => t.id === selectedTrainId) : undefined;
    const nextStation = selectedTrain ? STATIONS_BY_ID[selectedTrain.nextStationId] : undefined;
    if (selectedTrain && nextStation) {
      nextStopEmptyRef.current = false;
      const pose = trainLayerRef.current?.getInterpolatedTrainPosition(selectedTrain.id);
      const startLng = pose?.lng ?? selectedTrain.lng;
      const startLat = pose?.lat ?? selectedTrain.lat;
      const etaText =
        selectedTrain.waitingSeconds <= 30
          ? ' · Arriving'
          : ` · ${Math.max(1, Math.round(selectedTrain.waitingSeconds / 60))} min`;
      setSourceData(map, SOURCE.busNextStop, {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: {
              type: 'LineString',
              coordinates: [
                [startLng, startLat],
                [nextStation.lng, nextStation.lat],
              ],
            },
            properties: {},
          },
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [nextStation.lng, nextStation.lat] },
            properties: {
              label: selectedTrain.tripEnded
                ? `LAST STOP · ${nextStation.name}`
                : `NEXT STOP · ${nextStation.name}${etaText}`,
            },
          },
        ],
      });
      return;
    }

    if (!nextStopEmptyRef.current) {
      nextStopEmptyRef.current = true;
      setSourceData(map, SOURCE.busNextStop, { type: 'FeatureCollection', features: [] });
    }
  }, [ready, showBuses, selectedBusId, buses, selectedTrainId, trains]);

  // On phones, frame both the selected train/bus AND its next stop at a comfortable zoomed-out
  // view above the bottom sheet so riders see the bigger picture. Planes and streetcars are only
  // moved when the sheet that just opened would cover them.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || chaseRef.current.target) return;
    const inset = phoneSheetInset(map);
    if (inset === 0) return;

    const containerH = map.getContainer().clientHeight;
    const pad: PaddingOptions = {
      top: Math.min(PHONE_HUD_TOP, Math.round(containerH * 0.14)),
      bottom: inset + 16,
      left: 44,
      right: 44,
    };
    const offset = aboveSheetOffset(map);

    if (selectedTrainId) {
      const train = propsRef.current.trains.find((t) => t.id === selectedTrainId);
      if (!train) return;
      const pose = trainLayerRef.current?.getInterpolatedTrainPosition(train.id);
      const start: [number, number] = [pose?.lng ?? train.lng, pose?.lat ?? train.lat];
      const nextStation = STATIONS_BY_ID[train.nextStationId];
      if (nextStation) {
        const bounds = new LngLatBounds(start, start).extend([nextStation.lng, nextStation.lat]);
        map.fitBounds(bounds, { padding: pad, maxZoom: 13.8, pitch: 38, duration: 1100 });
      } else {
        map.flyTo({
          center: start,
          zoom: Math.min(map.getZoom(), 13.6),
          pitch: 38,
          offset,
          duration: 1000,
        });
      }
      return;
    }

    if (selectedBusId) {
      const bus = propsRef.current.buses.find((b) => b.id === selectedBusId);
      if (!bus) return;
      const pose = busLayerRef.current?.getInterpolatedBusPosition(bus.id);
      const start: [number, number] = [pose?.lng ?? bus.lng, pose?.lat ?? bus.lat];
      if (bus.nextStop) {
        const bounds = new LngLatBounds(start, start).extend([bus.nextStop.lng, bus.nextStop.lat]);
        map.fitBounds(bounds, { padding: pad, maxZoom: 14.0, pitch: 38, duration: 1100 });
      } else {
        map.flyTo({
          center: start,
          zoom: Math.min(map.getZoom(), 13.8),
          pitch: 38,
          offset,
          duration: 1000,
        });
      }
      return;
    }

    if (selectedFlightId) {
      const planes = planeLayerRef.current;
      const pose = planes?.getInterpolatedPlanePosition(selectedFlightId);
      if (!planes || !pose) return;
      // Tested where the plane is drawn, up in the sky, not at the ground beneath it.
      const at = planes.getPlaneScreenPosition(map, selectedFlightId);
      const containerW = map.getContainer().clientWidth;
      const isClear =
        at !== null &&
        at.x >= 24 &&
        at.x <= containerW - 24 &&
        at.y >= PHONE_HUD_TOP &&
        at.y <= containerH - inset - 24;
      if (!isClear) map.easeTo({ ...planeReveal(map, pose, offset[1]), offset, duration: 700 });
      return;
    }

    const pose = selectedStreetcarId
      ? streetcarLayerRef.current?.getInterpolatedStreetcarPosition(selectedStreetcarId)
      : null;
    if (!pose) return;
    const spot: [number, number] = [pose.lng, pose.lat];
    if (!isInClearView(map, spot)) map.easeTo({ center: spot, offset, duration: 700 });
  }, [ready, selectedTrainId, selectedBusId, selectedFlightId, selectedStreetcarId]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    // When planning a trip, hide all unused rail lines and non-trip stations so only the trip shines.
    const tripLines = plannedTrip
      ? [...new Set(plannedTrip.legs.map((leg) => leg.line as TransitLineId))]
      : null;
    const shown =
      tripLines ?? (Object.keys(LINES) as TransitLineId[]).filter((id) => visibleLines[id]);
    const railFilter: FilterSpecification = ['in', ['get', 'id'], ['literal', shown]];
    RAIL_LAYERS.forEach((id) => map.setFilter(id, railFilter));

    const pinned = [
      selectedStationId,
      ...(plannedTrip?.legs.flatMap((leg) => leg.stationIds) ?? []),
    ].filter((id): id is string => id !== null);
    const stationVisible: ExpressionSpecification = plannedTrip
      ? ['in', ['get', 'id'], ['literal', pinned]]
      : [
          'any',
          ['in', ['get', 'id'], ['literal', pinned]],
          ...shown.map((id): ExpressionSpecification => ['in', id, ['get', 'lines']]),
        ];
    STATION_LAYERS.forEach((id) =>
      map.setFilter(
        id,
        id === 'atl-station-hub-ring' ? ['all', ['get', 'hub'], stationVisible] : stationVisible,
      ),
    );
  }, [ready, visibleLines, selectedStationId, plannedTrip]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    set3DBuildingsVisible(map, show3DBuildings);
    landmarkLayerRef.current?.setVisible(show3DBuildings);
    if (map.getLayer(BUILDINGS_LAYER_ID)) {
      map.setFilter(
        BUILDINGS_LAYER_ID,
        show3DBuildings
          ? [
              'all',
              ['!=', ['get', 'hide_3d'], true],
              LANDMARK_BUILDING_FILTER as ExpressionSpecification,
            ]
          : ['!=', ['get', 'hide_3d'], true],
      );
    }
  }, [ready, show3DBuildings]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    map.setLayoutProperty(BUS_LABEL_LAYER, 'visibility', showBuses ? 'visible' : 'none');
  }, [ready, showBuses]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    STATION_SELECTED_LAYERS.forEach((id) =>
      map.setFilter(id, ['==', ['get', 'id'], selectedStationId ?? '']),
    );

    // Stations picked from a list may be off screen, and on phones one tapped low on the map
    // ends up under the sheet it opens.
    const station = selectedStationId ? STATIONS_BY_ID[selectedStationId] : undefined;
    if (!station || chaseRef.current.target) return;
    const spot: [number, number] = [station.lng, station.lat];
    if (isInClearView(map, spot)) return;
    const offset = aboveSheetOffset(map);
    // The bounds are a box around the tilted view, so they also hold ground that is off screen.
    const { clientWidth: width, clientHeight: height } = map.getContainer();
    const at = map.project(spot);
    const isOnScreen =
      map.getBounds().contains(spot) && at.x >= 0 && at.x <= width && at.y >= 0 && at.y <= height;
    if (isOnScreen) {
      // A station tapped on the map only slides clear of the sheet; the zoom stays as it was.
      map.easeTo({ center: spot, offset, duration: 800 });
    } else {
      map.flyTo({ center: spot, zoom: Math.max(map.getZoom(), 13.8), offset, duration: 1600 });
    }
  }, [ready, selectedStationId]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    setSourceData(map, SOURCE.trip, tripData(plannedTrip));

    if (!plannedTrip) return;

    const path = plannedTrip.pathCoordinates;
    const origin = STATIONS_BY_ID[plannedTrip.fromStationId];
    const destination = STATIONS_BY_ID[plannedTrip.toStationId];
    const markers: Marker[] = [];
    if (origin) {
      const startPin = createPin(`Start · ${origin.name}`, '#ffffff');
      markers.push(
        new Marker({ element: startPin.element, anchor: 'bottom' }).setLngLat([
          origin.lng,
          origin.lat,
        ]),
      );
    }
    // Add Transfer pins between legs so riders can see exactly where to switch trains.
    // Raise the stem when close to Start or Arrive so labels never collide (e.g. Vine City <-> Five Points).
    for (let i = 0; i < plannedTrip.legs.length - 1; i++) {
      const transferStation = STATIONS_BY_ID[plannedTrip.legs[i].toStationId];
      if (transferStation) {
        const nearOrigin =
          origin &&
          haversineMeters([origin.lng, origin.lat], [transferStation.lng, transferStation.lat]) <
            2400;
        const nearDest =
          destination &&
          haversineMeters(
            [destination.lng, destination.lat],
            [transferStation.lng, transferStation.lat],
          ) < 2400;
        const transferPin = createPin(`Transfer · ${transferStation.name}`, '#fbbf24', {
          stemHeight: nearOrigin || nearDest ? 50 : 16,
        });
        markers.push(
          new Marker({
            element: transferPin.element,
            anchor: 'bottom',
          }).setLngLat([transferStation.lng, transferStation.lat]),
        );
      }
    }
    arriveBadgeElRef.current = null;
    if (destination) {
      const currentBoarding = propsRef.current.boardingTrain ?? null;
      const currentUpdated = propsRef.current.lastUpdated ?? null;
      const waitSeconds = currentBoarding
        ? secondsRemaining(currentBoarding.waitingSeconds, currentUpdated, Date.now())
        : 0;
      const arriveTime = formatClockTime(Date.now() + (waitSeconds + plannedTrip.totalMinutes * 60) * 1000);
      const arrivePin = createPin(`Arrive · ${destination.name}`, '#34d399', {
        badge: arriveTime,
      });
      arriveBadgeElRef.current = arrivePin.badgeEl;
      markers.push(
        new Marker({ element: arrivePin.element, anchor: 'bottom' }).setLngLat([
          destination.lng,
          destination.lat,
        ]),
      );
    }
    markers.forEach((marker) => marker.addTo(map));

    if (path.length > 0) {
      releaseChase();
      const bounds = path.reduce((box, point) => box.extend(point), new LngLatBounds());
      const camera = map.cameraForBounds(bounds, {
        padding: tripPadding(map),
        bearing: 0,
        maxZoom: 14.6,
      });
      if (camera) {
        // The fit assumes a flat view; back off a little to allow for the tilt.
        map.flyTo({
          ...camera,
          zoom: (camera.zoom ?? HOME.zoom) - 0.3,
          pitch: 42,
          duration: 1800,
        });
      }
    }
    return () => {
      arriveBadgeElRef.current = null;
      markers.forEach((marker) => marker.remove());
    };
  }, [ready, plannedTrip]);

  // Keep the Arrive pin's clock time fresh, plus sync the Leg 1 boarding train pill & approach trail.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;

    if (plannedTrip && arriveBadgeElRef.current) {
      const waitSeconds = boardingTrain
        ? secondsRemaining(boardingTrain.waitingSeconds, lastUpdated, Date.now())
        : 0;
      const arriveTime = formatClockTime(
        Date.now() + (waitSeconds + plannedTrip.totalMinutes * 60) * 1000,
      );
      arriveBadgeElRef.current.textContent = arriveTime;
      arriveBadgeElRef.current.style.display = '';
    }

    setSourceData(
      map,
      SOURCE.tripApproach,
      tripApproachData(plannedTrip, boardingTrain, trains, trainLayerRef.current),
    );

    const train =
      plannedTrip && boardingTrain ? trains.find((t) => t.id === boardingTrain.trainId) : undefined;
    if (!plannedTrip || !boardingTrain || !train) {
      boardingMarkerRef.current?.marker.remove();
      boardingMarkerRef.current = null;
      return;
    }

    const pose = trainLayerRef.current?.getInterpolatedTrainPosition(train.id);
    const lng = pose?.lng ?? train.lng;
    const lat = pose?.lat ?? train.lat;
    const etaText = formatBoardingPillEta(boardingTrain, lastUpdated, Date.now());

    if (
      !boardingMarkerRef.current ||
      boardingMarkerRef.current.trainId !== boardingTrain.trainId ||
      boardingMarkerRef.current.line !== boardingTrain.line
    ) {
      boardingMarkerRef.current?.marker.remove();
      const color = LINES[boardingTrain.line].color;
      const { element, etaEl } = createBoardingPill(color, () => {
        propsRef.current.onSelectTrain(boardingTrain.trainId);
      });
      const marker = new Marker({ element, anchor: 'bottom', offset: [0, -18] })
        .setLngLat([lng, lat])
        .addTo(map);
      boardingMarkerRef.current = {
        marker,
        etaEl,
        trainId: boardingTrain.trainId,
        line: boardingTrain.line,
      };
    } else {
      boardingMarkerRef.current.marker.setLngLat([lng, lat]);
    }

    if (etaText) {
      boardingMarkerRef.current.etaEl.textContent = etaText;
      boardingMarkerRef.current.marker.getElement().style.display = 'inline-flex';
    } else {
      boardingMarkerRef.current.marker.getElement().style.display = 'none';
    }
  }, [ready, plannedTrip, boardingTrain, trains, lastUpdated]);

  const followKind: VehicleKind = followTrainId
    ? 'train'
    : followBusId
      ? 'bus'
      : followFlightId
        ? 'flight'
        : 'streetcar';
  const followId = followTrainId || followBusId || followFlightId || followStreetcarId;
  useEffect(() => {
    if (!ready) return;
    chaseRef.current = {
      target: followId ? { kind: followKind, id: followId } : null,
      elapsed: 0,
      missing: 0,
      ...CHASE[followKind],
    };
  }, [ready, followKind, followId]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    if (!userLocation) {
      userMarkerRef.current?.remove();
      userMarkerRef.current = null;
      return;
    }
    if (!userMarkerRef.current) {
      const el = document.createElement('div');
      el.setAttribute('aria-label', 'Your location');
      el.style.cssText =
        'position:relative;width:18px;height:18px;display:flex;align-items:center;justify-content:center;pointer-events:none';
      const pulse = document.createElement('span');
      pulse.style.cssText =
        'position:absolute;inset:-10px;border-radius:9999px;background:rgba(56,189,248,0.28);border:1.5px solid rgba(56,189,248,0.65);animation:ping 2s cubic-bezier(0,0,0.2,1) infinite';
      const dot = document.createElement('span');
      dot.style.cssText =
        'position:relative;width:14px;height:14px;border-radius:9999px;background:#38bdf8;border:2.5px solid #ffffff;box-shadow:0 0 14px rgba(56,189,248,0.9)';
      el.append(pulse, dot);
      userMarkerRef.current = new Marker({ element: el, anchor: 'center' })
        .setLngLat([userLocation.lng, userLocation.lat])
        .addTo(map);
    } else {
      userMarkerRef.current.setLngLat([userLocation.lng, userLocation.lat]);
    }
  }, [ready, userLocation]);

  useEffect(() => {
    return () => {
      userMarkerRef.current?.remove();
      userMarkerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !cameraPresetTarget) return;
    releaseChase();
    const { lng, lat, zoom, pitch, bearing } = cameraPresetTarget;
    // On phones, shift station/vehicle targets up above the bottom sheet so they aren't hidden behind it.
    const isTargetItem =
      cameraPresetTarget.id.startsWith('station-') ||
      cameraPresetTarget.id.startsWith('train-') ||
      cameraPresetTarget.id.startsWith('bus-');
    map.flyTo({
      center: [lng, lat],
      zoom,
      pitch,
      bearing,
      offset: isTargetItem ? aboveSheetOffset(map) : [0, 0],
      duration: 2000,
    });
  }, [ready, cameraPresetTarget]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !cameraCommand) return;
    const chase = chaseRef.current;

    switch (cameraCommand.type) {
      case 'reset':
        releaseChase();
        map.flyTo({ ...HOME, duration: 1800 });
        break;
      // While chasing, the buttons adjust the chase view instead of fighting it.
      case 'zoomIn':
      case 'zoomOut': {
        const step = cameraCommand.type === 'zoomIn' ? 0.9 : -0.9;
        if (chase.target) {
          chase.zoom = clamp(chase.zoom + step * 0.85, 11, 18);
        } else {
          const now = performance.now();
          const base =
            zoomGoalRef.current && now < zoomGoalRef.current.until
              ? zoomGoalRef.current.target
              : map.getZoom();
          const nextZoom = clamp(base + step, map.getMinZoom(), MAX_ZOOM);
          zoomGoalRef.current = { target: nextZoom, until: now + 380 };
          map.easeTo({
            zoom: nextZoom,
            duration: 280,
            easing: (t) => 1 - (1 - t) ** 3,
          });
        }
        break;
      }
      case 'togglePitch':
        if (chase.target) chase.pitch = chase.pitch > 20 ? 0 : CHASE[chase.target.kind].pitch;
        else map.easeTo({ pitch: map.getPitch() > 20 ? 0 : HOME.pitch, duration: 700 });
        break;
    }
  }, [ready, cameraCommand]);

  // MapLibre's stylesheet sets `position: relative` on its own container, so the element that
  // fills the parent has to be a separate one.
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        overflow: 'hidden',
        background: '#090d16',
        touchAction: 'none',
      }}
    >
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
      {failed && (
        <p
          role="alert"
          style={{
            position: 'absolute',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            padding: 24,
            textAlign: 'center',
            color: '#cdd8ea',
          }}
        >
          The 3D map needs WebGL 2. Turn on hardware acceleration in your browser, then reload.
        </p>
      )}
    </div>
  );
}

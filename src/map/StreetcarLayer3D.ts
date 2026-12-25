import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  MercatorCoordinate,
  type CustomLayerInterface,
  type CustomRenderMethodInput,
  type Map as MapLibreMap,
} from 'maplibre-gl';
import { LINES, STREETCAR_STOPS } from '../data';
import type { StreetcarInfo } from '../shared/types';
import { evaluateStops, type ZoomStops } from './mapStyles';
import { clamp, measurePolyline, normalizeBearing, projectOntoPolyline } from './trackMath';
import { isNearScreen, type FramePacer } from './framePacer';

export const STREETCAR_LAYER_ID = 'atl-streetcar-3d';

/** The slice of GeoJSON used here; the ambient `GeoJSON` types are not a direct dependency. */
export type StreetcarStopsGeoJSON = {
  type: 'FeatureCollection';
  features: {
    type: 'Feature';
    properties: { id: string; name: string };
    geometry: { type: 'Point'; coordinates: [number, number] };
  }[];
};

export function buildStreetcarStopsGeoJSON(): StreetcarStopsGeoJSON {
  return {
    type: 'FeatureCollection',
    features: STREETCAR_STOPS.map(({ id, name, lng, lat }) => ({
      type: 'Feature',
      properties: { id, name },
      geometry: { type: 'Point', coordinates: [lng, lat] },
    })),
  };
}

export interface InterpolatedStreetcarPosition {
  lng: number;
  lat: number;
  bearing: number;
}

export interface StreetcarLayer3DOptions {
  /** Whether the streetcars start out shown. Defaults to true. */
  visible?: boolean;
}

/** Half a tram at the closest zoom, plus its glow and selection halo. */
const OFFSCREEN_MARGIN_PX = 400;

/** On-screen tram size, nose to tail. Real trams are a few pixels long at city zoom. */
const TRAM_LENGTH_PX: ZoomStops = [
  [9, 3],
  [12, 11],
  [14, 25],
  [15.6, 46],
  [17, 80],
  [19, 180],
];
const TRAM_WIDTH_PX: ZoomStops = [
  [9, 1.8],
  [12, 3.4],
  [14, 6],
  [15.6, 9.5],
  [17, 13.5],
  [19, 24],
];
const REAL_TRAM_LENGTH_M = 24.2;
const REAL_TRAM_WIDTH_M = 2.65;
const HEIGHT_TO_WIDTH = 1.2;
/** An S70 has two long cab sections joined by a short middle one. */
const CAB_SHARE = 0.38;
const MIDDLE_SHARE = 1 - 2 * CAB_SHARE;
/** Trams drawn up to the first length have rigid sections; from the second, elastic ones. */
const RIGID_LENGTH_M = 26;
const ELASTIC_LENGTH_M = 52;

/** Evenly spaced around the loop, in this order. */
const TRAMS = [
  { id: 'ATLSC-1', carNumber: 'Car #1001' },
  { id: 'ATLSC-2', carNumber: 'Car #1002' },
] as const;
const TRAM_COUNT = TRAMS.length;
const LAP_S = 16 * 60;
const DWELL_S = 12;
/** Time taken to reach cruising speed, and again to brake for the next stop. */
const RAMP_S = 6.5;
const FADE_S = 0.45;
const PICK_RADIUS_PX = 26;
const MIN_HALO_RADIUS_PX = 17;

const CYAN = '#06B6D4';
const HALO_CYAN = new THREE.Color('#22d3ee');
const WHITE = new THREE.Color('#ffffff');
const UP = new THREE.Vector3(0, 0, 1);

// --- Track and timetable --------------------------------------------------------------------

interface Point {
  x: number;
  y: number;
}

/** One stop and the run to the next. Times are seconds into the lap. */
interface Leg {
  stopName: string;
  arrival: number;
  from: number;
  distance: number;
  runTime: number;
}

/** Where the timetable puts a tram at one moment. */
interface TimetableEntry {
  distance: number;
  speed: number;
  boarding: boolean;
  stopName: string;
  nextStopName: string;
  secondsToNextStop: number;
}

/** The loop in meters (x east, y north) around a fixed origin, so nothing is reprojected per frame. */
class StreetcarLoop {
  readonly origin: MercatorCoordinate;
  readonly unitsPerMeter: number;
  private readonly points: Point[];
  private readonly cumulative: number[];
  readonly length: number;
  private readonly legs: Leg[];

  constructor() {
    const { coordinates } = LINES.STREETCAR;
    // Repeating the first vertex guarantees a closed loop; duplicates are dropped.
    const line = measurePolyline([...coordinates, coordinates[0]]);
    this.cumulative = line.cumulative;
    this.length = line.length;

    const lngs = coordinates.map(([lng]) => lng);
    const lats = coordinates.map(([, lat]) => lat);
    this.origin = MercatorCoordinate.fromLngLat([
      (Math.min(...lngs) + Math.max(...lngs)) / 2,
      (Math.min(...lats) + Math.max(...lats)) / 2,
    ]);
    this.unitsPerMeter = this.origin.meterInMercatorCoordinateUnits();
    this.points = line.coords.map((coord) => {
      const { x, y } = MercatorCoordinate.fromLngLat(coord);
      return {
        x: (x - this.origin.x) / this.unitsPerMeter,
        y: (this.origin.y - y) / this.unitsPerMeter,
      };
    });

    const stops = STREETCAR_STOPS.map(({ name, lng, lat }) => ({
      name,
      from: projectOntoPolyline(line, [lng, lat]),
    })).sort((a, b) => a.from - b.from);
    // Every leg costs its distance at cruising speed plus one ramp; solve for the lap time.
    const cruise = this.length / (LAP_S - stops.length * (DWELL_S + RAMP_S));
    let arrival = 0;
    this.legs = stops.map(({ name, from }, i) => {
      const next = stops[i + 1]?.from ?? stops[0].from + this.length;
      const distance = next - from;
      const leg = { stopName: name, arrival, from, distance, runTime: distance / cruise + RAMP_S };
      arrival += DWELL_S + leg.runTime;
      return leg;
    });
  }

  /** Looks up a tram, by its index in `TRAMS`, in the endlessly repeating timetable. */
  entryAt(tram: number, seconds: number): TimetableEntry {
    const time = (((seconds + (tram * LAP_S) / TRAM_COUNT) % LAP_S) + LAP_S) % LAP_S;
    const { legs } = this;
    let index = 0;
    while (index + 1 < legs.length && legs[index + 1].arrival <= time) index++;
    const { stopName, arrival, from, distance, runTime } = legs[index];
    const sinceArrival = time - arrival;
    const t = clamp(sinceArrival - DWELL_S, 0, runTime);
    const ramp = Math.min(RAMP_S, runTime / 2);
    const cruise = distance / (runTime - ramp);

    let travelled = cruise * (t - ramp / 2);
    if (t < ramp) travelled = (cruise * t * t) / (2 * ramp);
    else if (t > runTime - ramp) travelled = distance - (cruise * (runTime - t) ** 2) / (2 * ramp);

    return {
      distance: from + travelled,
      speed: cruise * clamp(Math.min(t, runTime - t) / ramp, 0, 1),
      boarding: sinceArrival < DWELL_S,
      stopName,
      nextStopName: legs[(index + 1) % legs.length].stopName,
      secondsToNextStop: Math.max(0, DWELL_S + runTime - sinceArrival),
    };
  }

  /** Map position of a tram, facing along the track it covers so that it turns corners smoothly. */
  poseAt(distance: number): InterpolatedStreetcarPosition {
    const back = this.pointAt(distance - REAL_TRAM_LENGTH_M / 2, { x: 0, y: 0 });
    const front = this.pointAt(distance + REAL_TRAM_LENGTH_M / 2, { x: 0, y: 0 });
    const bearing = Math.atan2(front.x - back.x, front.y - back.y) * (180 / Math.PI);
    const { lng, lat } = this.toMercator(this.pointAt(distance, { x: 0, y: 0 })).toLngLat();
    return { lng, lat, bearing: normalizeBearing(bearing) };
  }

  toMercator({ x, y }: Point): MercatorCoordinate {
    const { origin, unitsPerMeter } = this;
    return new MercatorCoordinate(origin.x + x * unitsPerMeter, origin.y - y * unitsPerMeter);
  }

  pointAt(distance: number, out: Point): Point {
    const { points, cumulative, length } = this;
    const d = ((distance % length) + length) % length;
    let lo = 0;
    let hi = cumulative.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid] <= d) lo = mid;
      else hi = mid;
    }
    const t = (d - cumulative[lo]) / (cumulative[hi] - cumulative[lo]);
    out.x = points[lo].x + (points[hi].x - points[lo].x) * t;
    out.y = points[lo].y + (points[hi].y - points[lo].y) * t;
    return out;
  }

  /**
   * Finds the track point where a section `span` meters long and coupled at `anchor` ends, writes
   * it to `out`, and returns its distance along the loop.
   *
   * At `slack` 0 the section is rigid: around a corner it reaches further along the track, so that
   * it is `span` meters long in a straight line. That is right for a tram near its real size, but
   * one drawn as long as a city block would lurch around the sharpest corners. At `slack` 1 it
   * covers `span` meters of track instead, shortening a little in corners and always moving evenly.
   */
  reach(
    anchor: Point,
    anchorDistance: number,
    span: number,
    slack: number,
    direction: 1 | -1,
    out: Point,
  ): number {
    let near = span;
    let far = span * 1.6;
    for (let i = 0; i < 14; i++) {
      const mid = (near + far) / 2;
      this.pointAt(anchorDistance + mid * direction, out);
      if (Math.hypot(out.x - anchor.x, out.y - anchor.y) < span) near = mid;
      else far = mid;
    }
    const distance = anchorDistance + (near + (span - near) * slack) * direction;
    this.pointAt(distance, out);
    return distance;
  }
}

let sharedLoop: StreetcarLoop | null = null;

/** The loop never changes, so the layer and the snapshots share one, measured on first use. */
function getLoop(): StreetcarLoop {
  sharedLoop ??= new StreetcarLoop();
  return sharedLoop;
}

/** Wall-clock milliseconds in sub-millisecond steps: a reload finds the trams where they were. */
function wallClockMs(): number {
  return performance.timeOrigin + performance.now();
}

/** What a tram is doing at a moment, from the same timetable that moves it on the map. */
export function getStreetcarSnapshotAt(
  id: string,
  nowMs: number = wallClockMs(),
): StreetcarInfo | null {
  const index = TRAMS.findIndex((tram) => tram.id === id);
  if (index < 0) return null;
  const loop = getLoop();
  const entry = loop.entryAt(index, nowMs / 1000);
  return {
    ...TRAMS[index],
    status: entry.boarding ? 'BOARDING' : 'IN_TRANSIT',
    nextStopName: entry.nextStopName,
    currentStopName: entry.boarding ? entry.stopName : null,
    etaSeconds: entry.secondsToNextStop,
    speedMps: entry.speed,
    loopProgress: (entry.distance % loop.length) / loop.length,
    ...loop.poseAt(entry.distance),
  };
}

// --- Geometry -------------------------------------------------------------------------------
// Sections are modelled in a unit box: x = right (-0.5..0.5), y = forward (-0.5..0.5), z = up
// (0..1, with rooftop equipment above). Each instance scales the box to its on-screen size.

type Vec3 = [number, number, number];
type Range = [min: number, max: number];

/** Slices per unit of length, so long parts can follow the curve of the nose. */
const SLICES = 16;
const BODY_BOTTOM = 0.08;
const BODY_TOP = 0.97;

function paint(
  geometry: THREE.BufferGeometry,
  color: THREE.ColorRepresentation,
): THREE.BufferGeometry {
  const flat = geometry.index ? geometry.toNonIndexed() : geometry;
  if (flat !== geometry) geometry.dispose();
  flat.deleteAttribute('uv');
  const c = new THREE.Color(color);
  const count = flat.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) c.toArray(colors, i * 3);
  flat.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return flat;
}

function box(size: Vec3, center: Vec3, color: THREE.ColorRepresentation = '#ffffff') {
  const slices = Math.max(1, Math.ceil(size[1] * SLICES));
  return paint(new THREE.BoxGeometry(...size, 1, slices, 1).translate(...center), color);
}

/** Box centered on x, given by its extents: a band drawn around both flanks at once. */
function band(width: number, [y0, y1]: Range, [z0, z1]: Range, color: string) {
  return box([width, y1 - y0, z1 - z0], [0, (y0 + y1) / 2, (z0 + z1) / 2], color);
}

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(parts);
  parts.forEach((part) => part.dispose());
  return merged;
}

/** Body cross-section with rounded roof edges, extruded along the direction of travel. */
function shell([y0, y1]: Range, color: string): THREE.BufferGeometry {
  const round = 0.14;
  const profile = new THREE.Shape();
  profile.moveTo(-0.5, BODY_BOTTOM);
  profile.lineTo(0.5, BODY_BOTTOM);
  profile.lineTo(0.5, BODY_TOP - round);
  profile.quadraticCurveTo(0.5, BODY_TOP, 0.5 - round, BODY_TOP);
  profile.lineTo(-0.5 + round, BODY_TOP);
  profile.quadraticCurveTo(-0.5, BODY_TOP, -0.5, BODY_TOP - round);
  profile.closePath();
  const geometry = new THREE.ExtrudeGeometry(profile, {
    depth: y1 - y0,
    steps: Math.ceil((y1 - y0) * SLICES),
    bevelEnabled: false,
    curveSegments: 5,
  });
  // Extrusion runs along +z; turn it so the profile stands upright and length runs along y.
  geometry.rotateX(Math.PI / 2).translate(0, y1, 0);
  return paint(geometry, color);
}

/**
 * Bends a straight-sided cab into the S70's streamlined nose: narrower, lower and raked back
 * towards the front. The bend is linear in z, so parts of any height stay flush with the body.
 */
function streamline(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  const noseStart = 0.1;
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i++) {
    const y = position.getY(i);
    const t = clamp((y - noseStart) / (0.5 - noseStart), 0, 1);
    if (t === 0) continue;
    const rise = position.getZ(i) - BODY_BOTTOM;
    position.setXYZ(
      i,
      position.getX(i) * (1 - 0.3 * t ** 2.4),
      y - 0.15 * t * t * rise,
      BODY_BOTTOM + rise * (1 - 0.14 * t * t),
    );
  }
  geometry.computeVertexNormals();
  return geometry;
}

const SILVER = '#e4eaf1';
const GLASS = '#0a121c';
const PILLAR = '#465364';
const WINDOWS: Range = [0.47, 0.82];
const WAISTLINE: Range = [0.32, 0.44];
const CANT_RAIL: Range = [0.835, 0.865];

/** End section with its cab at +y. The rear of the tram is the same section turned around. */
function createCabGeometry(): THREE.BufferGeometry {
  const parts = [
    band(0.84, [-0.46, 0.4], [0.01, 0.12], '#12161d'),
    shell([-0.47, 0.5], SILVER),
    band(1.006, [-0.465, 0.502], [BODY_BOTTOM, 0.17], '#aab6c4'),
    // One band of glass wraps the flanks and becomes the windshield.
    band(1.01, [-0.45, 0.505], WINDOWS, GLASS),
    // Bogie covers.
    band(1.016, [-0.42, -0.31], [0.05, 0.19], '#1b2129'),
    band(1.016, [0.12, 0.27], [0.05, 0.19], '#1b2129'),
    // Rooftop HVAC fairing with its fans.
    band(0.6, [-0.36, 0.08], [0.95, 1.05], '#c3cdd8'),
    band(0.46, [-0.33, 0.05], [1.05, 1.075], '#93a0af'),
    band(0.3, [-0.28, -0.18], [1.075, 1.085], '#333d4a'),
    band(0.3, [-0.1, 0], [1.075, 1.085], '#333d4a'),
  ];
  for (const y of [-0.34, 0.03, 0.17]) {
    parts.push(band(1.014, [y - 0.005, y + 0.005], WINDOWS, PILLAR));
  }
  // Double doors, on both sides like the real ones.
  parts.push(band(1.018, [-0.27, -0.06], [0.1, 0.85], '#8b98a8'));
  for (const y of [-0.215, -0.115]) {
    parts.push(band(1.024, [y - 0.042, y + 0.042], [0.16, 0.81], GLASS));
  }
  return streamline(merge(parts));
}

/** Unlit, so the cyan holds at night and from any angle. */
function createCabLiveryGeometry(): THREE.BufferGeometry {
  const parts = [
    band(1.013, [-0.465, -0.27], WAISTLINE, CYAN),
    band(1.013, [-0.06, 0.507], WAISTLINE, CYAN),
    band(1.01, [-0.465, 0.4], CANT_RAIL, CYAN),
    // Destination sign above the windshield.
    band(0.5, [0.49, 0.506], [0.85, 0.9], '#ffb52e'),
  ];
  // Roof stripes, which are most of what the camera sees.
  for (const side of [-1, 1]) {
    parts.push(box([0.055, 0.86, 0.012], [side * 0.335, -0.035, BODY_TOP], CYAN));
  }
  return streamline(merge(parts));
}

/** A bar between two points in the plane x = `x`. */
function strut(x: number, [y0, z0]: Range, [y1, z1]: Range, thickness: number, color: string) {
  const geometry = new THREE.BoxGeometry(thickness, Math.hypot(y1 - y0, z1 - z0), thickness)
    .rotateX(Math.atan2(z1 - z0, y1 - y0))
    .translate(x, (y0 + y1) / 2, (z0 + z1) / 2);
  return paint(geometry, color);
}

function createMiddleGeometry(): THREE.BufferGeometry {
  const metal = '#5b6878';
  const parts = [
    band(0.84, [-0.46, 0.46], [0.01, 0.12], '#12161d'),
    shell([-0.45, 0.45], SILVER),
    band(1.006, [-0.445, 0.445], [BODY_BOTTOM, 0.17], '#aab6c4'),
    band(1.01, [-0.41, 0.41], WINDOWS, GLASS),
    band(1.014, [-0.01, 0.01], WINDOWS, PILLAR),
    band(1.016, [-0.25, 0.25], [0.05, 0.19], '#1b2129'),
    // Pantograph: insulated base, jointed arm, and the collector shoe that rides the wire.
    band(0.52, [-0.3, 0.26], [0.96, 1.01], '#77859a'),
    strut(-0.13, [-0.24, 1.02], [0.24, 1.2], 0.045, metal),
    strut(0.13, [-0.24, 1.02], [0.24, 1.2], 0.045, metal),
    box([0.32, 0.03, 0.04], [0, 0.24, 1.2], metal),
    strut(-0.09, [0.24, 1.2], [-0.1, 1.42], 0.035, metal),
    strut(0.09, [0.24, 1.2], [-0.1, 1.42], 0.035, metal),
    box([0.78, 0.035, 0.03], [0, -0.13, 1.43], '#aeb9c6'),
    box([0.78, 0.035, 0.03], [0, -0.05, 1.43], '#aeb9c6'),
  ];
  return merge(parts);
}

function createMiddleLiveryGeometry(): THREE.BufferGeometry {
  return merge([
    band(1.013, [-0.445, 0.445], WAISTLINE, CYAN),
    band(1.01, [-0.445, 0.445], CANT_RAIL, CYAN),
    box([0.055, 0.88, 0.012], [-0.335, 0, BODY_TOP], CYAN),
    box([0.055, 0.88, 0.012], [0.335, 0, BODY_TOP], CYAN),
  ]);
}

/** Round, so it fills the joint however far the tram bends. */
function createBellowsGeometry(): THREE.BufferGeometry {
  return paint(
    new THREE.CylinderGeometry(0.43, 0.43, 0.8, 20).rotateX(Math.PI / 2).translate(0, 0, 0.5),
    '#1c222c',
  );
}

/** Flat disc in the XY plane, white at the center and fading to black (nothing, when additive). */
function createGlowDisc(segments = 24): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const rings: [radius: number, value: number][] = [
    [0, 1],
    [0.35, 0.55],
    [0.68, 0.16],
    [1, 0],
  ];
  const push = ([radius, value]: [number, number], angle: number) => {
    positions.push(Math.cos(angle) * radius, Math.sin(angle) * radius, 0);
    colors.push(value, value, value);
  };
  for (let r = 1; r < rings.length; r++) {
    const inner = rings[r - 1];
    const outer = rings[r];
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * Math.PI * 2;
      const a1 = ((i + 1) / segments) * Math.PI * 2;
      push(inner, a0);
      push(outer, a0);
      push(outer, a1);
      push(inner, a0);
      push(outer, a1);
      push(inner, a1);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  return geometry;
}

/** A pair of lamps with soft glows on the nose of a cab: white leading, red trailing. */
function createLampGeometry(): THREE.BufferGeometry {
  return streamline(
    merge(
      [-0.36, 0.36].flatMap((x) => [
        box([0.22, 0.016, 0.06], [x, 0.504, 0.245]),
        createGlowDisc(16)
          .rotateX(Math.PI / 2)
          .scale(0.36, 1, 0.24)
          .translate(x, 0.52, 0.245),
      ]),
    ),
  );
}

/** Turns fade-to-black vertex colors into alpha, for glows that must tint a bright surface. */
function fadeToAlpha(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  const color = geometry.getAttribute('color');
  const rgba: number[] = [];
  for (let i = 0; i < color.count; i++) rgba.push(1, 1, 1, color.getX(i));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(rgba, 4));
  return geometry;
}

/** Pool of light thrown on the street ahead of the tram, feathered at its sides and far end. */
function createBeamGeometry(rows = 8, columns = 8): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const push = (row: number, column: number) => {
    const along = row / rows;
    const across = (column / columns) * 2 - 1;
    const value = (1 - along) ** 2 * (1 - across * across) ** 1.5;
    positions.push(across * (0.45 + 0.75 * along), 0.5 + along * 1.1, 0.03);
    colors.push(value, value, value);
  };
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      push(row, column);
      push(row, column + 1);
      push(row + 1, column + 1);
      push(row, column);
      push(row + 1, column + 1);
      push(row + 1, column);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geometry;
}

function additive(params: THREE.MeshBasicMaterialParameters): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
    ...params,
  });
}

// --- Scene ----------------------------------------------------------------------------------

/** Everything that lives on the GPU; exists only while the layer is on a map. */
class StreetcarScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.Camera();
  /** A steady ring and an expanding one, under the selected tram. */
  readonly halos: THREE.InstancedMesh;
  readonly underglow: THREE.InstancedMesh;
  readonly silhouettes: THREE.InstancedMesh;
  readonly bellows: THREE.InstancedMesh;
  /** Parts that share one transform per cab, or per middle section. */
  readonly cabs: THREE.InstancedMesh[];
  readonly middles: THREE.InstancedMesh[];
  /** Fitted to the leading cab only, and to the trailing cab only. */
  readonly leading: THREE.InstancedMesh[];
  readonly trailing: THREE.InstancedMesh[];
  private readonly meshes: THREE.InstancedMesh[] = [];

  constructor(readonly renderer: THREE.WebGLRenderer) {
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;

    const key = new THREE.DirectionalLight('#fff4e2', 2.4);
    key.position.set(-0.5, -0.7, 1);
    const rim = new THREE.DirectionalLight('#8fb4ff', 1.4);
    rim.position.set(0.8, 0.6, 0.5);
    const ambient = new THREE.HemisphereLight('#dbe7ff', '#2a3448', 2.1);
    ambient.position.copy(UP);
    this.scene.add(ambient, key, rim);

    const body = () =>
      new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.3, roughness: 0.36 });
    const livery = () => new THREE.MeshBasicMaterial({ vertexColors: true });

    // These three draw before the bodies. Leaving `transparent` off keeps them in the opaque queue,
    // where renderOrder can put them first.
    this.halos = this.add(
      new THREE.RingGeometry(0.91, 1, 64),
      additive({ depthTest: false }),
      2,
      -3,
    );
    this.halos.visible = false;
    this.underglow = this.add(
      createGlowDisc(),
      additive({ color: CYAN, vertexColors: true, opacity: 0.45, depthTest: false }),
      TRAM_COUNT * 3,
      -2,
    );
    // Drawn only where a building is in front, so trams stay readable between the towers.
    this.silhouettes = this.add(
      new THREE.BoxGeometry(1, 0.96, 0.95).translate(0, 0, 0.475),
      additive({
        color: CYAN,
        opacity: 0.4,
        depthFunc: THREE.GreaterDepth,
        side: THREE.FrontSide,
      }),
      TRAM_COUNT * 3,
      -1,
    );
    this.bellows = this.add(createBellowsGeometry(), body(), TRAM_COUNT * 2);
    this.cabs = [
      this.add(createCabGeometry(), body(), TRAM_COUNT * 2),
      this.add(createCabLiveryGeometry(), livery(), TRAM_COUNT * 2),
    ];
    this.middles = [
      this.add(createMiddleGeometry(), body(), TRAM_COUNT),
      this.add(createMiddleLiveryGeometry(), livery(), TRAM_COUNT),
    ];
    this.leading = [
      this.add(
        createBeamGeometry(),
        additive({ color: '#ffedc9', vertexColors: true, opacity: 0.32, transparent: true }),
        TRAM_COUNT,
        1,
      ),
      this.add(
        createLampGeometry(),
        additive({ color: '#fff3d6', vertexColors: true, transparent: true }),
        TRAM_COUNT,
        2,
      ),
    ];
    this.trailing = [
      this.add(
        // Blended normally: additive red over the white nose would wash out to white.
        fadeToAlpha(createLampGeometry()),
        additive({
          color: '#ff1f1f',
          vertexColors: true,
          transparent: true,
          blending: THREE.NormalBlending,
        }),
        TRAM_COUNT,
        2,
      ),
    ];
  }

  private add(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    count: number,
    renderOrder = 0,
  ): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.renderOrder = renderOrder;
    this.scene.add(mesh);
    this.meshes.push(mesh);
    return mesh;
  }

  /** Uploads the instance matrices written this frame. */
  commit(): void {
    for (const mesh of this.meshes) mesh.instanceMatrix.needsUpdate = true;
    if (this.halos.instanceColor) this.halos.instanceColor.needsUpdate = true;
  }

  dispose(): void {
    for (const mesh of this.meshes) {
      this.scene.remove(mesh);
      mesh.dispose();
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    // The WebGL context belongs to MapLibre: free our resources, never force a context loss.
    this.renderer.dispose();
  }
}

// --- Layer ----------------------------------------------------------------------------------

/**
 * The Atlanta Streetcar has no live feed, so its trams run to a timetable: half a lap apart in
 * time, each position a pure function of the clock.
 */
export class StreetcarLayer3D implements CustomLayerInterface {
  readonly id = STREETCAR_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private readonly loop = getLoop();
  private map: MapLibreMap | null = null;
  private gpu: StreetcarScene | null = null;
  private visible: boolean;
  private selectedId: string | null = null;
  /** 0..1 scale used to ease trams in and out. */
  private presence = 0;
  /** 0 while the animation loop is paused. */
  private frameHandle = 0;
  private lastFrame = 0;
  private viewportWidth = 0;
  private viewportHeight = 0;

  // Scratch objects, reused so the render loop does not allocate per tram.
  private readonly viewProjection = new THREE.Matrix4();
  private readonly localToMercator = new THREE.Matrix4();
  private readonly eyeTranslation = new THREE.Matrix4();
  private readonly instance = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly scale = new THREE.Vector3();
  private readonly color = new THREE.Color();
  private readonly nose: Point = { x: 0, y: 0 };
  private readonly frontJoint: Point = { x: 0, y: 0 };
  private readonly rearJoint: Point = { x: 0, y: 0 };
  private readonly tail: Point = { x: 0, y: 0 };

  constructor(
    private readonly pacer: FramePacer,
    options: StreetcarLayer3DOptions = {},
  ) {
    this.visible = options.visible ?? true;
  }

  /** Hiding fades the trams out, then stops the animation loop until they are shown again. */
  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.wake();
  }

  isVisible(): boolean {
    return this.visible;
  }

  setSelectedStreetcar(id: string | null): void {
    this.selectedId = id;
    this.wake();
  }

  // --- Queries ------------------------------------------------------------------------------

  getInterpolatedStreetcarPosition(id: string): InterpolatedStreetcarPosition | null {
    const index = TRAMS.findIndex((tram) => tram.id === id);
    if (!this.map || !this.visible || index < 0) return null;
    return this.loop.poseAt(this.loop.entryAt(index, wallClockMs() / 1000).distance);
  }

  /** Nearest tram within ~26px of a screen point, with its distance in pixels. */
  pickStreetcar(map: MapLibreMap, x: number, y: number): { id: string; distance: number } | null {
    if (!this.visible || !this.gpu || this.presence < 0.5) return null;
    const length = this.lengthAt(map.getZoom());
    const seconds = wallClockMs() / 1000;
    let best: { id: string; distance: number } | null = null;

    TRAMS.forEach(({ id }, i) => {
      this.layOut(i, seconds, length);
      // Sections can point different ways in a corner, so each is tested on its own.
      const joints = [this.tail, this.rearJoint, this.frontJoint, this.nose].map((point) =>
        this.toScreen(map, point),
      );
      for (let j = 1; j < joints.length; j++) {
        const a = joints[j - 1];
        const b = joints[j];
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const lengthSq = dx * dx + dy * dy;
        const t = lengthSq > 0 ? clamp(((x - a.x) * dx + (y - a.y) * dy) / lengthSq, 0, 1) : 0;
        const distance = Math.hypot(a.x + dx * t - x, a.y + dy * t - y);
        if (distance <= PICK_RADIUS_PX && (!best || distance < best.distance)) {
          best = { id, distance };
        }
      }
    });
    return best;
  }

  /** At steep pitch, `map.project` mirrors points behind the camera back onto the screen. */
  private toScreen(map: MapLibreMap, point: Point): Point | null {
    const mercator = this.loop.toMercator(point);
    const e = this.viewProjection.elements;
    if (e[3] * mercator.x + e[7] * mercator.y + e[15] <= 0) return null;
    return map.project(mercator.toLngLat());
  }

  // --- Animation ----------------------------------------------------------------------------

  private wake(): void {
    if (!this.gpu || this.frameHandle) return;
    if (!this.visible && this.presence === 0) return;
    this.lastFrame = 0;
    this.frameHandle = requestAnimationFrame(this.tick);
  }

  private readonly tick = (timestamp: number): void => {
    this.frameHandle = 0;
    if (!this.map) return;
    // Not this frame: keep waiting, and let the next step cover the whole time since the last one.
    if (!this.pacer.isDue(timestamp)) {
      this.frameHandle = requestAnimationFrame(this.tick);
      return;
    }
    const dt = this.lastFrame ? Math.max(0, (timestamp - this.lastFrame) / 1000) : 0;
    this.lastFrame = timestamp;
    this.presence = clamp(this.presence + (this.visible ? dt : -dt) / FADE_S, 0, 1);
    if (this.visible || this.presence > 0) this.frameHandle = requestAnimationFrame(this.tick);
    if (this.isOnScreen(this.map)) this.pacer.repaint();
  };

  private isOnScreen(map: MapLibreMap): boolean {
    const seconds = wallClockMs() / 1000;
    return TRAMS.some((_, index) => {
      const { lng, lat } = this.loop.poseAt(this.loop.entryAt(index, seconds).distance);
      const spot = MercatorCoordinate.fromLngLat([lng, lat]);
      return isNearScreen(map, this.viewProjection, spot, OFFSCREEN_MARGIN_PX);
    });
  }

  // --- CustomLayerInterface -----------------------------------------------------------------

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    try {
      const renderer = new THREE.WebGLRenderer({
        canvas: map.getCanvas(),
        context: gl as WebGL2RenderingContext,
        antialias: true,
      });
      renderer.autoClear = false;
      this.gpu = new StreetcarScene(renderer);
    } catch (error) {
      console.error('3D streetcars need WebGL 2 and are unavailable.', error);
    }
    this.wake();
  }

  onRemove(): void {
    this.dispose();
  }

  dispose(): void {
    cancelAnimationFrame(this.frameHandle);
    this.frameHandle = 0;
    this.map = null;
    this.gpu?.dispose();
    this.gpu = null;
    this.presence = 0;
    // A later `onAdd` brings a new renderer, which needs its viewport set again.
    this.viewportWidth = 0;
    this.viewportHeight = 0;
  }

  render(
    _gl: WebGLRenderingContext | WebGL2RenderingContext,
    args: CustomRenderMethodInput,
  ): void {
    const { map, gpu, loop } = this;
    // Kept current even with nothing to draw: `isOnScreen` needs it to ask for the next frame.
    this.viewProjection.fromArray(Array.from(args.defaultProjectionData.mainMatrix));
    if (!map || !gpu || this.presence <= 0) return;

    const { renderer, camera, scene } = gpu;
    const canvas = map.getCanvas();
    if (canvas.width !== this.viewportWidth || canvas.height !== this.viewportHeight) {
      // MapLibre owns the canvas size. Only the viewport follows it; setSize would clear the map.
      this.viewportWidth = canvas.width;
      this.viewportHeight = canvas.height;
      renderer.setViewport(0, 0, canvas.width, canvas.height);
    }

    // Work in the loop's own meters. It is only 2 km across, so 32-bit values on the GPU stay
    // accurate to well under a millimeter and trams do not jitter at street level.
    const { origin, unitsPerMeter } = loop;
    this.localToMercator
      .makeScale(unitsPerMeter, -unitsPerMeter, unitsPerMeter)
      .setPosition(origin.x, origin.y, 0);
    camera.projectionMatrix.multiplyMatrices(this.viewProjection, this.localToMercator);

    // The eye is the point that projects to x = y = w = 0. Giving Three.js a real camera position
    // makes highlights on the bodywork move correctly with the view.
    const inverse = camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert().elements;
    this.position.set(inverse[8], inverse[9], inverse[10]).divideScalar(inverse[11]);
    this.eyeTranslation.makeTranslation(this.position);
    camera.projectionMatrix.multiply(this.eyeTranslation);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    camera.matrixWorld.copy(this.eyeTranslation);
    camera.matrixWorldInverse.copy(this.eyeTranslation).invert();

    this.placeTrams(gpu, map.getZoom());

    renderer.resetState();
    renderer.render(scene, camera);
  }

  private metersPerPixelAt(zoom: number): number {
    return 1 / (512 * 2 ** zoom * this.loop.unitsPerMeter);
  }

  /** Drawn length of a tram, in meters. */
  private lengthAt(zoom: number): number {
    const shown = evaluateStops(TRAM_LENGTH_PX, zoom) * this.metersPerPixelAt(zoom);
    return Math.max(REAL_TRAM_LENGTH_M, shown);
  }

  /** Puts a tram on the track, leaving its ends and couplings in the scratch points. */
  private layOut(tram: number, seconds: number, length: number): void {
    const { loop, nose, frontJoint, rearJoint, tail } = this;
    const slack = clamp((length - RIGID_LENGTH_M) / (ELASTIC_LENGTH_M - RIGID_LENGTH_M), 0, 1);
    // Couplings ride on the track; each section is the straight line between two of them.
    const middle = length * MIDDLE_SHARE;
    const cab = length * CAB_SHARE;
    const front = loop.entryAt(tram, seconds).distance + middle / 2;
    loop.pointAt(front, frontJoint);
    const rear = loop.reach(frontJoint, front, middle, slack, -1, rearJoint);
    loop.reach(frontJoint, front, cab, slack, 1, nose);
    loop.reach(rearJoint, rear, cab, slack, -1, tail);
  }

  private placeTrams(gpu: StreetcarScene, zoom: number): void {
    const { nose, frontJoint, rearJoint, tail } = this;
    const metersPerPixel = this.metersPerPixelAt(zoom);
    const length = this.lengthAt(zoom);
    // Ease-out, so trams settle into size instead of popping.
    const presence = 1 - (1 - this.presence) ** 3;
    const width =
      Math.max(REAL_TRAM_WIDTH_M, evaluateStops(TRAM_WIDTH_PX, zoom) * metersPerPixel) * presence;
    const seconds = wallClockMs() / 1000;
    gpu.halos.visible = false;

    for (let i = 0; i < TRAM_COUNT; i++) {
      this.layOut(i, seconds, length);
      if (TRAMS[i].id === this.selectedId) {
        const radius = Math.max(length * 0.66, MIN_HALO_RADIUS_PX * metersPerPixel) * presence;
        this.placeHalo(gpu, radius, seconds);
      }

      const lead = i * 2;
      const trail = lead + 1;
      this.placeSection(gpu, i * 3, frontJoint, nose, width);
      for (const mesh of gpu.cabs) mesh.setMatrixAt(lead, this.instance);
      for (const mesh of gpu.leading) mesh.setMatrixAt(i, this.instance);

      this.placeSection(gpu, i * 3 + 1, rearJoint, frontJoint, width);
      for (const mesh of gpu.middles) mesh.setMatrixAt(i, this.instance);

      this.placeSection(gpu, i * 3 + 2, rearJoint, tail, width);
      for (const mesh of gpu.cabs) mesh.setMatrixAt(trail, this.instance);
      for (const mesh of gpu.trailing) mesh.setMatrixAt(i, this.instance);

      this.compose(frontJoint, 0, 0.1, width, width, width * HEIGHT_TO_WIDTH);
      gpu.bellows.setMatrixAt(lead, this.instance);
      this.compose(rearJoint, 0, 0.1, width, width, width * HEIGHT_TO_WIDTH);
      gpu.bellows.setMatrixAt(trail, this.instance);
    }
    gpu.commit();
  }

  /** Rings the tram that was last laid out. */
  private placeHalo(gpu: StreetcarScene, radius: number, seconds: number): void {
    const { frontJoint, rearJoint } = this;
    const center = {
      x: (frontJoint.x + rearJoint.x) / 2,
      y: (frontJoint.y + rearJoint.y) / 2,
    };
    const breathe = radius * (1 + Math.sin(seconds * 2.6) * 0.04);
    this.compose(center, 0, 0.05, breathe, breathe, 1);
    gpu.halos.setMatrixAt(0, this.instance);
    gpu.halos.setColorAt(0, this.color.copy(HALO_CYAN).lerp(WHITE, 0.25));

    // A second ring expands and fades: with additive blending, darker means more transparent.
    const pulse = (seconds % 2) / 2;
    const pulseRadius = radius * (1 + pulse * 0.6);
    this.compose(center, 0, 0.05, pulseRadius, pulseRadius, 1);
    gpu.halos.setMatrixAt(1, this.instance);
    gpu.halos.setColorAt(1, this.color.copy(HALO_CYAN).multiplyScalar((1 - pulse) ** 2));
    gpu.halos.visible = true;
  }

  /** Lays a section from `back` to `front`, leaving its transform in `this.instance`. */
  private placeSection(
    gpu: StreetcarScene,
    index: number,
    back: Point,
    front: Point,
    width: number,
  ): void {
    const dx = front.x - back.x;
    const dy = front.y - back.y;
    const length = Math.hypot(dx, dy);
    const angle = Math.atan2(-dx, dy);
    const center = { x: (back.x + front.x) / 2, y: (back.y + front.y) / 2 };

    this.compose(center, angle, 0, width * 1.8, length * 0.5 + width * 0.6, 1);
    gpu.underglow.setMatrixAt(index, this.instance);
    this.compose(center, angle, 0.1, width, length, width * HEIGHT_TO_WIDTH);
    gpu.silhouettes.setMatrixAt(index, this.instance);
  }

  private compose(
    { x, y }: Point,
    angle: number,
    elevation: number,
    sx: number,
    sy: number,
    sz: number,
  ): void {
    this.instance.compose(
      this.position.set(x, y, elevation),
      this.rotation.setFromAxisAngle(UP, angle),
      this.scale.set(sx, sy, sz),
    );
  }
}

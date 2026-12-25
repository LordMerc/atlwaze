import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  MercatorCoordinate,
  type CustomLayerInterface,
  type CustomRenderMethodInput,
  type Map as MapLibreMap,
} from 'maplibre-gl';
import { LINES, STATIONS_BY_ID } from '../data';
import type {
  CardinalDirection,
  TrainStyleId,
  TrainVehicle,
  TransitLineId,
} from '../shared/types';
import { evaluateStops, getLineOffsetSign, LINE_OFFSET_PX, type ZoomStops } from './mapStyles';
import {
  advanceDistance,
  bearingBetween,
  clamp,
  dampFactor,
  lerp,
  measurePolyline,
  normalizeBearing,
  offsetLngLat,
  projectOntoPolyline,
  sampleAtDistance,
  type DeadReckoningAnchor,
  type MeasuredPolyline,
} from './trackMath';
import { isNearScreen, type FramePacer } from './framePacer';

export const TRAIN_LAYER_ID = 'atl-trains-3d';
export const DEFAULT_TRAIN_STYLE: TrainStyleId = 'neon-bullet';

/** Zooms over which a style's flat badges fade out and its 3D cars take over. */
export const BADGE_FADE_ZOOM = {
  'minimal-pill': [16.2, 16.9],
  'blueprint-token': [15.5, 16.3],
} as const satisfies Partial<Record<TrainStyleId, readonly [number, number]>>;

export interface InterpolatedTrainPosition {
  lng: number;
  lat: number;
  bearing: number;
}

export interface TrainLayer3DOptions {
  /** Runs once per animation frame, after trains have moved. */
  onFrame?: (dtSeconds: number) => void;
}

/** Half the longest train at the closest zoom, plus its headlight beams. */
const OFFSCREEN_MARGIN_PX = 900;

/** On-screen car size. Real cars are 23 m, about two pixels at city zoom, so they are exaggerated. */
const CAR_LENGTH_PX: ZoomStops = [
  [9, 7.5],
  [12, 13.5],
  [14, 23],
  [15.6, 42],
  [17, 74],
  [19, 150],
];
const CAR_WIDTH_PX: ZoomStops = [
  [9, 6],
  [12, 8.5],
  [14, 11.5],
  [15.6, 14.5],
  [17, 20],
  [19, 34],
];
const REAL_CAR_LENGTH_M = 23;
const REAL_CAR_WIDTH_M = 3.2;
const HEIGHT_TO_WIDTH = 1.12;
const MAX_SPEED_MPS = 36;
const PICK_RADIUS_PX = 26;
const MAX_HALO_RADIUS_PX = 90;
const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 0, 1);
const WHITE = new THREE.Color('#ffffff');
const CASING = new THREE.Color('#04060b');

/** How the 3D cars are dressed. Widths are multiples of the car width; strengths are 0..1 or so. */
interface TrainLook {
  /** Body tint over the silver shell; null paints the whole car in its line color. */
  body: THREE.Color | null;
  emissive: number;
  metalness: number;
  roughness: number;
  /** Roof stripe color; null is the line color. */
  roof: THREE.Color | null;
  roofWidth: number;
  sideStripes: boolean;
  /** White cap on the front of the lead car. */
  nose: boolean;
  casingWidth: number;
  /** Line-colored edge showing around the casing; 0 for none. */
  rimWidth: number;
  glow: number;
  beam: number;
  lamps: number;
  silhouette: number;
  tailSegments: number;
  /** Makes cars without a badge easier to spot from afar; eases back to 1 at street level. */
  cityBoost: number;
  /** While badges are showing: car size (0 leaves only the badge) and brightness. */
  underBadge: { size: number; brightness: number };
  badgeFade: readonly [number, number] | null;
}

const LOOKS: Record<TrainStyleId, TrainLook> = {
  subwaze: {
    body: WHITE,
    emissive: 0.32,
    metalness: 0.35,
    roughness: 0.28,
    roof: null,
    roofWidth: 1.7,
    sideStripes: true,
    nose: false,
    casingWidth: 1.6,
    rimWidth: 0,
    glow: 0.12,
    beam: 1.5,
    lamps: 1.2,
    silhouette: 1,
    tailSegments: 0,
    cityBoost: 1.2,
    underBadge: { size: 1, brightness: 1 },
    badgeFade: null,
  },
  'neon-bullet': {
    body: null,
    emissive: 0.85,
    metalness: 0,
    roughness: 0.4,
    roof: WHITE,
    roofWidth: 1.1,
    sideStripes: false,
    nose: true,
    casingWidth: 1.4,
    rimWidth: 1.8,
    glow: 1,
    beam: 0.6,
    lamps: 1,
    silhouette: 1.4,
    tailSegments: 8,
    cityBoost: 1.2,
    underBadge: { size: 1, brightness: 1 },
    badgeFade: null,
  },
  'minimal-pill': {
    body: new THREE.Color('#5b6880'),
    emissive: 0.25,
    metalness: 0.2,
    roughness: 0.5,
    roof: null,
    roofWidth: 0.7,
    sideStripes: true,
    nose: false,
    casingWidth: 1.3,
    rimWidth: 1.5,
    glow: 0,
    beam: 0,
    lamps: 0.5,
    silhouette: 0.5,
    tailSegments: 0,
    cityBoost: 1,
    underBadge: { size: 0.6, brightness: 0.45 },
    badgeFade: BADGE_FADE_ZOOM['minimal-pill'],
  },
  'blueprint-token': {
    body: WHITE,
    emissive: 0.9,
    metalness: 0,
    roughness: 0.6,
    roof: null,
    roofWidth: 3,
    sideStripes: true,
    nose: false,
    casingWidth: 1.25,
    rimWidth: 1.7,
    glow: 0.4,
    beam: 0.4,
    lamps: 0.8,
    silhouette: 1,
    tailSegments: 0,
    cityBoost: 1,
    underBadge: { size: 0, brightness: 1 },
    badgeFade: BADGE_FADE_ZOOM['blueprint-token'],
  },
};

interface LineTrack {
  polyline: MeasuredPolyline;
  offsetSign: number;
  stationDistances: Map<string, number>;
  color: THREE.Color;
  /** The line color at full saturation, for bodies that should look lit from inside. */
  neon: THREE.Color;
}

interface TrainState {
  id: string;
  line: TransitLineId;
  track: LineTrack;
  cars: number;
  /** +1 when travelling towards increasing progress. */
  heading: 1 | -1;
  /** Follows `heading` smoothly, so a train turning back crosses over instead of jumping. */
  side: number;
  anchor: DeadReckoningAnchor;
  /** Displayed distance along the line, meters. */
  distance: number;
  /** 0..1 scale used to ease trains in and out. */
  presence: number;
  /** 0..1, eased, so the comet tail grows and fades as a train departs and stops. */
  motion: number;
  leaving: boolean;
  reportKey: string;
}

interface TrainScale {
  metersPerPixel: number;
  length: number;
  width: number;
  lineOffset: number;
}

function electric(color: THREE.Color): THREE.Color {
  const { h, l } = color.getHSL({ h: 0, s: 0, l: 0 }, THREE.SRGBColorSpace);
  return new THREE.Color().setHSL(h, 1, clamp(l, 0.46, 0.55), THREE.SRGBColorSpace);
}

const trackCache = new Map<TransitLineId, LineTrack | null>();

function getTrack(lineId: TransitLineId): LineTrack | null {
  const cached = trackCache.get(lineId);
  if (cached !== undefined) return cached;

  const line = LINES[lineId];
  let track: LineTrack | null = null;
  if (line && line.coordinates.length > 1) {
    const polyline = measurePolyline(line.coordinates);
    const stationDistances = new Map<string, number>();
    for (const id of line.stationIds) {
      const station = STATIONS_BY_ID[id];
      if (station) {
        stationDistances.set(id, projectOntoPolyline(polyline, [station.lng, station.lat]));
      }
    }
    const color = new THREE.Color(line.color);
    track = {
      polyline,
      offsetSign: getLineOffsetSign(line),
      stationDistances,
      color,
      neon: electric(color),
    };
  }
  trackCache.set(lineId, track);
  return track;
}

/** Whether travelling in `direction` increases progress along the line. */
function headingFor(track: LineTrack, direction: CardinalDirection): 1 | -1 {
  const { coords } = track.polyline;
  const start = coords[0];
  const end = coords[coords.length - 1];
  switch (direction) {
    case 'N':
      return end[1] > start[1] ? 1 : -1;
    case 'S':
      return end[1] < start[1] ? 1 : -1;
    case 'E':
      return end[0] > start[0] ? 1 : -1;
    case 'W':
      return end[0] < start[0] ? 1 : -1;
  }
}

function trainScaleAt(zoom: number, latitude: number, cityBoost: number): TrainScale {
  const metersPerPixel = (40_075_016.686 * Math.cos(latitude * DEG)) / (512 * 2 ** zoom);
  return {
    metersPerPixel,
    length: Math.max(REAL_CAR_LENGTH_M, evaluateStops(CAR_LENGTH_PX, zoom) * metersPerPixel),
    width: Math.max(
      REAL_CAR_WIDTH_M,
      evaluateStops(CAR_WIDTH_PX, zoom) *
        lerp(cityBoost, 1, clamp((zoom - 14) / 2, 0, 1)) *
        metersPerPixel,
    ),
    lineOffset: evaluateStops(LINE_OFFSET_PX, zoom) * metersPerPixel,
  };
}

// --- Geometry -------------------------------------------------------------------------------
// Cars are modelled in a unit box: x = right (-0.5..0.5), y = forward (-0.5..0.5), z = up (0..1).
// Each instance scales the box to its on-screen size.

type Vec3 = [number, number, number];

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
  return paint(new THREE.BoxGeometry(...size).translate(...center), color);
}

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(parts);
  parts.forEach((part) => part.dispose());
  return merged;
}

/** Rounded car cross-section extruded along the direction of travel. */
function shell(halfWidth: number, bottom: number, top: number, length: number, color: string) {
  const round = 0.2;
  const profile = new THREE.Shape();
  profile.moveTo(-halfWidth, bottom);
  profile.lineTo(halfWidth, bottom);
  profile.lineTo(halfWidth, top - round);
  profile.quadraticCurveTo(halfWidth, top, halfWidth - round, top);
  profile.lineTo(-halfWidth + round, top);
  profile.quadraticCurveTo(-halfWidth, top, -halfWidth, top - round);
  profile.closePath();
  const geometry = new THREE.ExtrudeGeometry(profile, {
    depth: length,
    bevelEnabled: false,
    curveSegments: 5,
  });
  // Extrusion runs along +z; turn it so the profile stands upright and length runs along y.
  geometry.rotateX(Math.PI / 2).translate(0, length / 2, 0);
  return paint(geometry, color);
}

function createBodyGeometry(): THREE.BufferGeometry {
  const glass = '#0a1018';
  const parts = [
    box([0.84, 0.86, 0.2], [0, 0, 0.12], '#151a22'),
    shell(0.5, 0.18, 1, 0.95, '#c6d0dc'),
    // Gangway bellows, visible in the gap between articulated cars.
    box([0.6, 1.02, 0.6], [0, 0, 0.5], '#1c222c'),
    box([0.42, 0.16, 0.07], [0, 0.27, 1.02], '#77828f'),
    box([0.42, 0.16, 0.07], [0, -0.27, 1.02], '#77828f'),
    // Windshields at both ends.
    box([0.74, 0.012, 0.3], [0, 0.478, 0.67], glass),
    box([0.74, 0.012, 0.3], [0, -0.478, 0.67], glass),
  ];
  for (const side of [-1, 1]) {
    for (const y of [-0.375, -0.125, 0.125, 0.375]) {
      parts.push(box([0.02, 0.17, 0.22], [side * 0.5, y, 0.66], glass));
    }
    for (const y of [-0.25, 0, 0.25]) {
      parts.push(box([0.016, 0.055, 0.6], [side * 0.5, y, 0.52], '#8d99a8'));
    }
  }
  return merge(parts);
}

function createRoofGeometry(): THREE.BufferGeometry {
  return box([0.2, 0.94, 0.1], [0, 0, 1.02]);
}

/** Cap over the front edge of the roof, with a band across the face below the windshield. */
function createNoseGeometry(): THREE.BufferGeometry {
  return merge([
    box([0.92, 0.13, 0.12], [0, 0.425, 0.99]),
    box([0.94, 0.02, 0.14], [0, 0.48, 0.44]),
  ]);
}

function createSideStripeGeometry(): THREE.BufferGeometry {
  return merge([
    box([0.03, 0.952, 0.1], [0.5, 0, 0.42]),
    box([0.03, 0.952, 0.1], [-0.5, 0, 0.42]),
  ]);
}

/** Flat disc in the XY plane, white at the center and fading to black (nothing, when additive). */
function createGlowDisc(segments = 28): THREE.BufferGeometry {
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

/** Pool of light thrown on the track ahead of the lead car, fading with distance and at the sides. */
function createBeamGeometry(): THREE.BufferGeometry {
  const rows = 8;
  const columns = 8;
  const positions: number[] = [];
  const colors: number[] = [];
  const push = (row: number, column: number) => {
    const along = row / rows;
    const across = (column / columns) * 2 - 1;
    const value = (1 - along) ** 1.5 * (1 - across * across);
    positions.push(across * lerp(0.5, 1.8, along), 0.5 + along * 1.8, 0.03);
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

/** A pair of lamps with soft glows, on the front (1) or rear (-1) of a car. */
function createLampGeometry(end: 1 | -1): THREE.BufferGeometry {
  return merge(
    [-0.3, 0.3].flatMap((x) => [
      box([0.2, 0.02, 0.12], [x, end * 0.48, 0.32]),
      createGlowDisc(16)
        .rotateX(Math.PI / 2)
        .scale(0.36, 1, 0.34)
        .translate(x, end * 0.5, 0.32),
    ]),
  );
}

function additive(params: THREE.MeshBasicMaterialParameters): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
    forceSinglePass: true,
    ...params,
  });
}

/** An InstancedMesh refilled every frame, growing when it runs out of room. */
class InstanceBatch {
  private mesh: THREE.InstancedMesh;
  private capacity = 128;
  private count = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly geometry: THREE.BufferGeometry,
    private readonly material: THREE.Material,
    private readonly renderOrder = 0,
  ) {
    this.mesh = this.createMesh();
  }

  private createMesh(): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(this.geometry, this.material, this.capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.renderOrder = this.renderOrder;
    this.scene.add(mesh);
    return mesh;
  }

  private grow(): void {
    const previous = this.mesh;
    this.capacity *= 2;
    this.mesh = this.createMesh();
    this.mesh.instanceMatrix.array.set(previous.instanceMatrix.array);
    if (previous.instanceColor) {
      this.mesh.setColorAt(0, WHITE); // allocates the color buffer
      this.mesh.instanceColor?.array.set(previous.instanceColor.array);
    }
    this.scene.remove(previous);
    previous.dispose();
  }

  begin(): void {
    this.count = 0;
  }

  push(matrix: THREE.Matrix4, color: THREE.Color): void {
    if (this.count === this.capacity) this.grow();
    this.mesh.setMatrixAt(this.count, matrix);
    this.mesh.setColorAt(this.count, color);
    this.count++;
  }

  end(): void {
    this.mesh.count = this.count;
    this.mesh.visible = this.count > 0;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  dispose(): void {
    this.scene.remove(this.mesh);
    this.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
}

/** Everything that lives on the GPU; exists only while the layer is on a map. */
class TrainScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.Camera();
  readonly halos: InstanceBatch;
  readonly groundGlow: InstanceBatch;
  readonly casings: InstanceBatch;
  readonly silhouettes: InstanceBatch;
  readonly bodyMaterial: THREE.MeshStandardMaterial;
  readonly bodies: InstanceBatch;
  readonly roofs: InstanceBatch;
  readonly sideStripes: InstanceBatch;
  readonly noses: InstanceBatch;
  readonly beams: InstanceBatch;
  readonly headlights: InstanceBatch;
  readonly taillights: InstanceBatch;
  readonly beacons: InstanceBatch;
  readonly batches: InstanceBatch[];

  constructor(readonly renderer: THREE.WebGLRenderer) {
    const { scene } = this;
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;

    const key = new THREE.DirectionalLight('#fff4e2', 2.6);
    key.position.set(-0.5, -0.7, 1);
    const rim = new THREE.DirectionalLight('#8fb4ff', 1.5);
    rim.position.set(0.8, 0.6, 0.5);
    const ambient = new THREE.HemisphereLight('#dbe7ff', '#2a3448', 2.4);
    ambient.position.copy(UP);
    scene.add(ambient, key, rim);

    // The first three draw before the cars. Leaving `transparent` off keeps them in the opaque
    // queue, where renderOrder can put them ahead of the bodies.
    this.halos = new InstanceBatch(
      scene,
      new THREE.RingGeometry(0.93, 1, 72),
      additive({ depthTest: false }),
      -3,
    );
    this.groundGlow = new InstanceBatch(
      scene,
      createGlowDisc(),
      additive({ vertexColors: true, opacity: 0.65, depthTest: false }),
      -2,
    );
    // Dark casing under each car, and its colored rim, lift the train off the track.
    this.casings = new InstanceBatch(
      scene,
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0.92,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
      -1,
    );
    // Drawn only where a building is in front, so trains stay readable through the skyline.
    this.silhouettes = new InstanceBatch(
      scene,
      new THREE.BoxGeometry(1, 0.95, 1).translate(0, 0, 0.5),
      additive({ opacity: 0.5, depthFunc: THREE.GreaterDepth, side: THREE.FrontSide }),
      -1,
    );
    this.bodyMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, emissive: '#ffffff' });
    // Glow in the surface's own color: a plain emissive would wash out the glass and the tint.
    this.bodyMaterial.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance *= diffuseColor.rgb;',
      );
    };
    this.bodies = new InstanceBatch(scene, createBodyGeometry(), this.bodyMaterial);
    const flatPaint = () => new THREE.MeshBasicMaterial({ vertexColors: true });
    this.roofs = new InstanceBatch(scene, createRoofGeometry(), flatPaint());
    this.sideStripes = new InstanceBatch(scene, createSideStripeGeometry(), flatPaint());
    this.noses = new InstanceBatch(scene, createNoseGeometry(), flatPaint());
    this.beams = new InstanceBatch(
      scene,
      createBeamGeometry(),
      additive({ color: '#ffd78f', vertexColors: true, opacity: 0.8, transparent: true }),
      1,
    );
    this.headlights = new InstanceBatch(
      scene,
      createLampGeometry(1),
      additive({ color: '#fff0cc', vertexColors: true, transparent: true }),
      2,
    );
    this.taillights = new InstanceBatch(
      scene,
      createLampGeometry(-1),
      additive({ color: '#ff2a2a', vertexColors: true, transparent: true }),
      2,
    );
    this.beacons = new InstanceBatch(
      scene,
      new THREE.OctahedronGeometry(1, 0),
      new THREE.MeshStandardMaterial({ flatShading: true, metalness: 0, roughness: 0.4 }),
    );
    this.batches = [
      this.halos,
      this.groundGlow,
      this.casings,
      this.silhouettes,
      this.bodies,
      this.roofs,
      this.sideStripes,
      this.noses,
      this.beams,
      this.headlights,
      this.taillights,
      this.beacons,
    ];
  }

  dispose(): void {
    this.batches.forEach((batch) => batch.dispose());
    // The WebGL context belongs to MapLibre: free our resources, never force a context loss.
    this.renderer.dispose();
  }
}

export class TrainLayer3D implements CustomLayerInterface {
  readonly id = TRAIN_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MapLibreMap | null = null;
  private gpu: TrainScene | null = null;
  private readonly states = new Map<string, TrainState>();
  private visibleLines: Partial<Record<TransitLineId, boolean>> = {};
  private selectedTrainId: string | null = null;
  private look = LOOKS[DEFAULT_TRAIN_STYLE];
  private frameHandle = 0;
  private lastFrame = 0;
  private viewportWidth = 0;
  private viewportHeight = 0;

  // Scratch objects, reused so the render loop does not allocate matrices per car.
  private readonly viewProjection = new THREE.Matrix4();
  private readonly localToMercator = new THREE.Matrix4();
  private readonly eyeTranslation = new THREE.Matrix4();
  private readonly instance = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly scale = new THREE.Vector3();
  private readonly color = new THREE.Color();
  /** Something was in view on the last step. If it then jumps away, its old spot is still redrawn. */
  private wasOnScreen = false;

  constructor(
    private readonly pacer: FramePacer,
    private readonly options: TrainLayer3DOptions = {},
  ) {}

  // --- Data ---------------------------------------------------------------------------------

  updateData(trains: readonly TrainVehicle[], visibleLines: Record<TransitLineId, boolean>): void {
    this.visibleLines = visibleLines;
    const now = performance.now() / 1000;
    const seen = new Set<string>();

    for (const train of trains) {
      const track = getTrack(train.line);
      if (!track) continue;
      seen.add(train.id);

      const heading = headingFor(track, train.direction);
      const cars = clamp(Math.round(train.carCount) || 4, 1, 8);
      const reportKey = [
        train.updatedAt,
        train.progress,
        train.status,
        train.nextStationId,
        train.direction,
      ].join('|');
      const state = this.states.get(train.id);

      if (state && state.line === train.line) {
        state.leaving = false;
        state.cars = cars;
        // The same report again (a filter was toggled, say) must not restart extrapolation.
        if (state.reportKey === reportKey) continue;
        state.heading = heading;
        state.reportKey = reportKey;
        state.anchor = this.createAnchor(train, track, heading, now);
      } else {
        const anchor = this.createAnchor(train, track, heading, now);
        this.states.set(train.id, {
          id: train.id,
          line: train.line,
          track,
          cars,
          heading,
          side: heading,
          anchor,
          distance: anchor.distance,
          presence: 0,
          motion: 0,
          leaving: false,
          reportKey,
        });
      }
    }

    for (const state of this.states.values()) {
      if (!seen.has(state.id)) state.leaving = true;
    }
  }

  setSelectedTrain(trainId: string | null): void {
    this.selectedTrainId = trainId;
    this.map?.triggerRepaint();
  }

  /** Takes effect on the next frame; nothing is rebuilt. */
  setTrainStyle(style: TrainStyleId): void {
    this.look = LOOKS[style];
    this.map?.triggerRepaint();
  }

  private createAnchor(
    train: TrainVehicle,
    track: LineTrack,
    heading: 1 | -1,
    now: number,
  ): DeadReckoningAnchor {
    const distance = Number.isFinite(train.progress)
      ? clamp(train.progress, 0, 1) * track.polyline.length
      : projectOntoPolyline(track.polyline, [train.lng, train.lat]);
    const speed =
      train.status === 'BOARDING' || !Number.isFinite(train.speedMps)
        ? 0
        : clamp(train.speedMps, 0, MAX_SPEED_MPS);
    return {
      distance,
      velocity: speed * heading,
      time: now,
      limit: track.stationDistances.get(train.nextStationId) ?? null,
    };
  }

  // --- Queries ------------------------------------------------------------------------------

  getInterpolatedTrainPosition(trainId: string): InterpolatedTrainPosition | null {
    const state = this.states.get(trainId);
    if (!this.map || !state || state.leaving) return null;
    const scale = this.currentScale(this.map);
    return this.poseAt(state, this.centerDistance(state, scale), scale);
  }

  /** Nearest visible train within ~26px of a screen point, with its distance in pixels. */
  pickTrain(map: MapLibreMap, x: number, y: number): { id: string; distance: number } | null {
    const scale = this.currentScale(map);
    let best: { id: string; distance: number } | null = null;

    for (const state of this.states.values()) {
      if (state.presence < 0.5 || state.leaving) continue;
      const points = this.carPoses(state, scale)
        .filter((pose) => this.isInFrontOfCamera(pose))
        .map((pose) => map.project([pose.lng, pose.lat]));
      for (let i = 0; i < points.length; i++) {
        const a = points[i];
        const b = points[Math.min(i + 1, points.length - 1)];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const lengthSq = dx * dx + dy * dy;
        const t = lengthSq > 0 ? clamp(((x - a.x) * dx + (y - a.y) * dy) / lengthSq, 0, 1) : 0;
        const distance = Math.hypot(a.x + dx * t - x, a.y + dy * t - y);
        if (distance <= PICK_RADIUS_PX && (!best || distance < best.distance)) {
          best = { id: state.id, distance };
        }
      }
    }
    return best;
  }

  pickTrainAtScreenPoint(map: MapLibreMap, x: number, y: number): string | null {
    return this.pickTrain(map, x, y)?.id ?? null;
  }

  /** At steep pitch, `map.project` mirrors points behind the camera back onto the screen. */
  private isInFrontOfCamera(pose: InterpolatedTrainPosition): boolean {
    const e = this.viewProjection.elements;
    const { x, y } = MercatorCoordinate.fromLngLat([pose.lng, pose.lat]);
    return e[3] * x + e[7] * y + e[15] > 0;
  }

  // --- Placement ----------------------------------------------------------------------------

  private currentScale(map: MapLibreMap): TrainScale {
    return trainScaleAt(map.getZoom(), map.getCenter().lat, this.look.cityBoost);
  }

  /** Keeps the whole train on the track at the ends of the line. */
  private centerDistance(state: TrainState, scale: TrainScale): number {
    const { length } = state.track.polyline;
    const half = Math.min((state.cars * scale.length) / 2, length / 2);
    return clamp(state.distance, half, length - half);
  }

  private poseAt(
    state: TrainState,
    distance: number,
    scale: TrainScale,
  ): InterpolatedTrainPosition {
    const { polyline, offsetSign } = state.track;
    // A car spans the chord between its bogies, which also rounds off polyline corners.
    const reach = Math.min(scale.length * 0.35, polyline.length / 2);
    const center = clamp(distance, reach, polyline.length - reach);
    const back = sampleAtDistance(polyline, center - reach);
    const front = sampleAtDistance(polyline, center + reach);
    const along = bearingBetween([back.lng, back.lat], [front.lng, front.lat]);
    // Sit on the line's painted offset, then keep right so opposing trains pass side by side.
    const lateral = offsetSign * scale.lineOffset + state.side * scale.width * 0.5;
    const [lng, lat] = offsetLngLat(
      (back.lng + front.lng) / 2,
      (back.lat + front.lat) / 2,
      along + 90,
      lateral,
    );
    return { lng, lat, bearing: state.heading === 1 ? along : normalizeBearing(along + 180) };
  }

  /** Car poses, lead car first. */
  private carPoses(state: TrainState, scale: TrainScale): InterpolatedTrainPosition[] {
    const center = this.centerDistance(state, scale);
    const lead = (state.cars - 1) / 2;
    return Array.from({ length: state.cars }, (_, i) =>
      this.poseAt(state, center + (lead - i) * scale.length * state.heading, scale),
    );
  }

  // --- Animation ----------------------------------------------------------------------------

  private readonly tick = (timestamp: number): void => {
    if (!this.map) return;
    this.frameHandle = requestAnimationFrame(this.tick);
    // The next step covers the whole time since the last one, however many frames that was.
    if (!this.pacer.isDue(timestamp)) return;
    const dt = this.lastFrame ? Math.max(0, (timestamp - this.lastFrame) / 1000) : 0;
    this.lastFrame = timestamp;

    const now = performance.now() / 1000;
    const { map } = this;
    let anyOnScreen = false;
    for (const state of this.states.values()) {
      const next = advanceDistance(state.distance, state.anchor, state.heading, now, dt);
      state.distance = clamp(next, 0, state.track.polyline.length);
      state.side += (state.heading - state.side) * dampFactor(2.5, dt);

      const moving = Math.abs(state.anchor.velocity) > 1.5;
      state.motion += ((moving ? 1 : 0) - state.motion) * dampFactor(2, dt);

      const shown = !state.leaving && this.visibleLines[state.line] !== false;
      const wasDrawn = state.presence > 0;
      state.presence = clamp(state.presence + (shown ? dt : -dt) / 0.45, 0, 1);
      anyOnScreen ||= (wasDrawn || state.presence > 0) && this.isOnScreen(map, state);
      if (state.leaving && state.presence === 0) this.states.delete(state.id);
    }

    this.options.onFrame?.(dt);
    if (anyOnScreen || this.wasOnScreen) this.pacer.repaint();
    this.wasOnScreen = anyOnScreen;
  };

  private isOnScreen(map: MapLibreMap, state: TrainState): boolean {
    const { lng, lat } = sampleAtDistance(state.track.polyline, state.distance);
    const spot = MercatorCoordinate.fromLngLat([lng, lat]);
    return isNearScreen(map, this.viewProjection, spot, OFFSCREEN_MARGIN_PX);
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
      this.gpu = new TrainScene(renderer);
    } catch (error) {
      console.error('3D trains need WebGL 2 and are unavailable.', error);
    }
    this.lastFrame = 0;
    this.frameHandle = requestAnimationFrame(this.tick);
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
    this.states.clear();
  }

  render(
    _gl: WebGLRenderingContext | WebGL2RenderingContext,
    args: CustomRenderMethodInput,
  ): void {
    const { map, gpu } = this;
    if (!map) return;
    this.viewProjection.fromArray(Array.from(args.defaultProjectionData.mainMatrix));
    if (!gpu || this.states.size === 0) return;

    const { renderer, camera, scene } = gpu;
    const canvas = map.getCanvas();
    if (canvas.width !== this.viewportWidth || canvas.height !== this.viewportHeight) {
      // MapLibre owns the canvas size. Only the viewport follows it; setSize would clear the map.
      this.viewportWidth = canvas.width;
      this.viewportHeight = canvas.height;
      renderer.setViewport(0, 0, canvas.width, canvas.height);
    }

    // Work in meters (x east, y north, z up) around the map center, so the 32-bit values sent
    // to the GPU stay small and trains do not jitter at street level.
    const origin = MercatorCoordinate.fromLngLat(map.getCenter());
    const unitsPerMeter = origin.meterInMercatorCoordinateUnits();
    this.localToMercator
      .makeScale(unitsPerMeter, -unitsPerMeter, unitsPerMeter)
      .setPosition(origin.x, origin.y, 0);
    camera.projectionMatrix.multiplyMatrices(this.viewProjection, this.localToMercator);

    // The eye is the point that projects to x = y = w = 0. Giving Three.js a real camera position
    // makes highlights on the metal move correctly with the view.
    const inverse = camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert().elements;
    this.position.set(inverse[8], inverse[9], inverse[10]).divideScalar(inverse[11]);
    this.eyeTranslation.makeTranslation(this.position);
    camera.projectionMatrix.multiply(this.eyeTranslation);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    camera.matrixWorld.copy(this.eyeTranslation);
    camera.matrixWorldInverse.copy(this.eyeTranslation).invert();

    this.fillInstances(gpu, this.currentScale(map), map.getZoom(), origin, unitsPerMeter);

    renderer.resetState();
    renderer.render(scene, camera);
  }

  private fillInstances(
    gpu: TrainScene,
    scale: TrainScale,
    zoom: number,
    origin: MercatorCoordinate,
    unitsPerMeter: number,
  ): void {
    const seconds = performance.now() / 1000;
    const place = (
      pose: InterpolatedTrainPosition,
      elevation: number,
      sx: number,
      sy: number,
      sz: number,
    ): THREE.Matrix4 => {
      const point = MercatorCoordinate.fromLngLat([pose.lng, pose.lat]);
      this.position.set(
        (point.x - origin.x) / unitsPerMeter,
        (origin.y - point.y) / unitsPerMeter,
        elevation,
      );
      this.rotation.setFromAxisAngle(UP, -pose.bearing * DEG);
      return this.instance.compose(this.position, this.rotation, this.scale.set(sx, sy, sz));
    };

    // `color` scaled by `strength`: with additive blending, darker means more transparent.
    const tint = (color: THREE.Color, strength: number): THREE.Color =>
      this.color.copy(color).multiplyScalar(strength);

    const { look } = this;
    gpu.bodyMaterial.emissiveIntensity = look.emissive;
    gpu.bodyMaterial.metalness = look.metalness;
    gpu.bodyMaterial.roughness = look.roughness;
    // 0 while badges stand in for the trains, 1 once the cars have taken over.
    const [fadeStart, fadeEnd] = look.badgeFade ?? [0, 1];
    const reveal = clamp((zoom - fadeStart) / (fadeEnd - fadeStart), 0, 1);
    const carSize = lerp(look.underBadge.size, 1, reveal);
    const brightness = lerp(look.underBadge.brightness, 1, reveal);

    gpu.batches.forEach((batch) => batch.begin());

    for (const state of this.states.values()) {
      if (state.presence <= 0) continue;
      // Ease-out, so trains settle into size instead of popping.
      const presence = 1 - (1 - state.presence) ** 3;
      const { length } = scale;
      const width = scale.width * presence;
      const height = width * HEIGHT_TO_WIDTH;
      const { color, neon } = state.track;

      if (carSize > 0) {
        const poses = this.carPoses(state, scale);
        const carWidth = width * carSize;
        const carHeight = height * carSize;
        const paintColor = look.body ? color : neon;

        // All rims go first, so no car's rim lands on its neighbor's casing.
        if (look.rimWidth > 0) {
          const rimLength = length * 1.08 + (look.rimWidth - look.casingWidth) * carWidth;
          for (const pose of poses) {
            gpu.casings.push(
              place(pose, 0.06, carWidth * look.rimWidth, rimLength, 1),
              tint(paintColor, brightness),
            );
          }
        }

        poses.forEach((pose, i) => {
          if (look.glow > 0) {
            gpu.groundGlow.push(
              place(pose, 0, carWidth * 3, length * 1.05, 1),
              tint(paintColor, look.glow * brightness),
            );
          }
          gpu.casings.push(
            place(pose, 0.08, carWidth * look.casingWidth, length * 1.08, 1),
            CASING,
          );
          gpu.roofs.push(
            place(pose, 0.25, carWidth * look.roofWidth, length, carHeight),
            tint(look.roof ?? color, brightness),
          );
          const car = place(pose, 0.25, carWidth, length, carHeight);
          gpu.silhouettes.push(car, tint(paintColor, look.silhouette * brightness));
          gpu.bodies.push(car, tint(look.body ?? neon, brightness));
          if (look.sideStripes) gpu.sideStripes.push(car, tint(color, brightness));
          if (i === 0) {
            if (look.nose) gpu.noses.push(car, WHITE);
            gpu.headlights.push(car, tint(WHITE, look.lamps * brightness));
            if (look.beam > 0) gpu.beams.push(car, tint(WHITE, look.beam * brightness));
          }
          if (i === poses.length - 1) {
            gpu.taillights.push(car, tint(WHITE, look.lamps * brightness));
          }
        });
      }

      // Comet tail: a wide colored glow around a hot, narrowing core, laid along the track curve.
      if (look.tailSegments > 0 && state.motion > 0.02) {
        const rear =
          this.centerDistance(state, scale) - state.cars * 0.5 * length * state.heading;
        for (let k = 1; k <= look.tailSegments; k++) {
          const distance = rear - k * length * 0.85 * state.heading;
          if (distance < 0 || distance > state.track.polyline.length) break;
          const along = k / (look.tailSegments + 1);
          const fade = (1 - along) ** 1.4 * state.motion * presence;
          const pose = this.poseAt(state, distance, scale);
          gpu.groundGlow.push(
            place(pose, 0.02, width * (2.8 - 1.8 * along), length * 1.2, 1),
            tint(neon, 0.95 * fade),
          );
          gpu.groundGlow.push(
            place(pose, 0.03, width * (0.95 - 0.65 * along), length * 1.1, 1),
            this.color
              .copy(neon)
              .lerp(WHITE, 0.55 * (1 - along))
              .multiplyScalar(0.8 * fade),
          );
        }
      }

      if (state.id !== this.selectedTrainId) continue;

      const pose = this.poseAt(state, this.centerDistance(state, scale), scale);
      const maxRadius = MAX_HALO_RADIUS_PX * scale.metersPerPixel;
      const radius = Math.min(state.cars * length * 0.6, maxRadius) * presence;
      const breathe = radius * (1 + Math.sin(seconds * 2.6) * 0.03);
      gpu.halos.push(
        place(pose, 0.1, breathe, breathe, 1),
        this.color.copy(WHITE).lerp(color, 0.25),
      );

      // A second ring expands and fades.
      const pulse = (seconds % 2) / 2;
      const pulseRadius = radius * (1 + pulse * 0.45);
      gpu.halos.push(
        place(pose, 0.1, pulseRadius, pulseRadius, 1),
        this.color.copy(color).multiplyScalar((1 - pulse) ** 2),
      );

      const size = Math.max(width * 0.42, 4.5 * scale.metersPerPixel * presence);
      const lift = height + size * (2.6 + Math.sin(seconds * 2.6) * 0.35);
      gpu.beacons.push(
        place({ ...pose, bearing: seconds * 70 }, lift, size, size, size * 1.5),
        this.color.copy(WHITE).lerp(color, 0.35),
      );
    }

    gpu.batches.forEach((batch) => batch.end());
  }
}

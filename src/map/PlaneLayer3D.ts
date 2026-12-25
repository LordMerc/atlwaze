import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  MercatorCoordinate,
  type CustomLayerInterface,
  type CustomRenderMethodInput,
  type Map as MapLibreMap,
} from 'maplibre-gl';
import type { FlightVehicle } from '../shared/types';
import { evaluateStops, type ZoomStops } from './mapStyles';
import {
  clamp,
  dampFactor,
  haversineMeters,
  lerp,
  lerpAngle,
  normalizeBearing,
  offsetLngLat,
} from './trackMath';
import { isNearScreen, type FramePacer } from './framePacer';

export const PLANE_LAYER_ID = 'atl-planes-3d';

/** A plane passing close to the camera, plus its glow and selection halo. */
const OFFSCREEN_MARGIN_PX = 1200;

export interface InterpolatedPlanePosition {
  lng: number;
  lat: number;
  bearing: number;
  altitudeMeters: number;
}

/** On-screen plane length. A real airliner is a pixel or two at city zoom, so it is exaggerated. */
const PLANE_LENGTH_PX: ZoomStops = [
  [9, 13],
  [11, 21],
  [13, 34],
  [15, 56],
  [17, 100],
  [19, 210],
];
const REAL_PLANE_LENGTH_M = 40;
/** Taxiing planes are exaggerated less, so a busy ramp does not become one white blob. */
const GROUND_SIZE = 0.7;
const FULL_SIZE_ABOVE_M = 250;
/** Planes nearer the camera than this share of the distance to the map center stop growing. */
const NEAR_SIZE_LIMIT = 0.45;
const FADE_S = 0.6;
const PICK_RADIUS_PX = 28;
const MIN_HALO_RADIUS_PX = 18;

/** How long a report is trusted. Taxiing planes turn often, so theirs expires sooner. */
const MAX_EXTRAPOLATION_S = 60;
const MAX_TAXI_EXTRAPOLATION_S = 15;
/** Braking after touchdown, for landings that happen between two reports. */
const ROLLOUT_DECELERATION = 1.9;
/** The gap between a prediction and the next report is closed over this long. */
const CORRECTION_S = 6;
/** Larger gaps are a feed glitch or a switch of data source, not flying. */
const MAX_CORRECTION_M = 5000;
/** A turn seen between two reports is assumed to carry on this long. */
const TURN_HOLD_S = 12;
const MIN_TURN_RATE = 0.12;
const MAX_TURN_RATE = 3.5;
const MAX_BANK = 28;

const GEAR_BELOW_M = 650;
const SHADOW_BELOW_M = 1400;

const DEG = Math.PI / 180;
const GRAVITY = 9.81;
const UP = new THREE.Vector3(0, 0, 1);
const PORT_RED = new THREE.Color('#ff2a2a');
const STARBOARD_GREEN = new THREE.Color('#19ff6a');
const STROBE_WHITE = new THREE.Color('#eaf3ff');
const LANDING_WHITE = new THREE.Color('#ffe9c2');
const SKY_BLUE = new THREE.Color('#38bdf8');

interface Pose {
  lng: number;
  lat: number;
  altitude: number;
  bearing: number;
}

interface PlaneState {
  id: string;
  /** The last report, and the `performance` clock second it was true at. */
  report: Pose & { speed: number; verticalRate: number; onGround: boolean };
  reportTime: number;
  reportedAt: number;
  reportKey: string;
  /** Degrees per second, positive to the right. */
  turnRate: number;
  /** Shown pose minus predicted pose when the last report came in; fades to nothing. */
  correction: { east: number; north: number; up: number; bearing: number; start: number };
  /** Displayed pose. */
  pose: Pose;
  pitch: number;
  bank: number;
  approaching: boolean;
  /** 0..1 brightness of the landing lights. */
  landingLight: number;
  /** Keeps strobes out of step with each other. */
  strobeOffset: number;
  /** 0..1 scale used to ease planes in and out. */
  presence: number;
  leaving: boolean;
}

// --- Motion ---------------------------------------------------------------------------------

function shortestTurn(from: number, to: number): number {
  return normalizeBearing(to - from + 180) - 180;
}

/** Where the last report says the plane is at `now`. */
function predict({ report, reportTime, turnRate }: PlaneState, now: number): Pose {
  const { speed, verticalRate, onGround } = report;
  const age = clamp(now - reportTime, 0, onGround ? MAX_TAXI_EXTRAPOLATION_S : MAX_EXTRAPOLATION_S);

  let distance = speed * age;
  if (!onGround && verticalRate < 0) {
    const rolling = age - report.altitude / -verticalRate;
    if (rolling > 0) {
      const braking = Math.min(rolling, speed / ROLLOUT_DECELERATION);
      distance += speed * (braking - rolling) - (ROLLOUT_DECELERATION * braking * braking) / 2;
    }
  }

  // An arc for as long as the turn is trusted, flown as its chord, then straight ahead.
  const turning = turnRate === 0 ? 0 : Math.min(age, TURN_HOLD_S);
  const halfTurn = (turnRate * turning) / 2;
  const arc = Math.min(distance, speed * turning);
  const chord = halfTurn === 0 ? arc : (arc * Math.sin(halfTurn * DEG)) / (halfTurn * DEG);
  const bearing = report.bearing + halfTurn * 2;
  const [arcLng, arcLat] = offsetLngLat(report.lng, report.lat, report.bearing + halfTurn, chord);
  const [lng, lat] = offsetLngLat(arcLng, arcLat, bearing, distance - arc);

  return {
    lng,
    lat,
    altitude: onGround ? 0 : Math.max(0, report.altitude + verticalRate * age),
    bearing: normalizeBearing(bearing),
  };
}

/** Moves the displayed pose to `now`. */
function advance(state: PlaneState, now: number, dt: number): void {
  const { correction, report, pose } = state;
  const predicted = predict(state, now);

  const t = clamp((now - correction.start) / CORRECTION_S, 0, 1);
  const remaining = 1 - t * t * (3 - 2 * t);
  const [lng, lat] = offsetLngLat(predicted.lng, predicted.lat, 90, correction.east * remaining);
  [pose.lng, pose.lat] = offsetLngLat(lng, lat, 0, correction.north * remaining);
  pose.altitude = Math.max(0, predicted.altitude + correction.up * remaining);
  pose.bearing = normalizeBearing(predicted.bearing + correction.bearing * remaining);

  const airborne = pose.altitude > 1;
  // Airliners fly slightly nose-up, which leaves them about level on a 3° final.
  const pitch = airborne
    ? clamp(Math.atan2(report.verticalRate, Math.max(report.speed, 40)) / DEG + 4, -4, 14)
    : 0;
  const turning = airborne && now - state.reportTime < TURN_HOLD_S;
  const bank = turning
    ? clamp(Math.atan((report.speed * state.turnRate * DEG) / GRAVITY) / DEG, -MAX_BANK, MAX_BANK)
    : 0;
  const ease = dampFactor(1.2, dt);
  state.pitch = lerp(state.pitch, pitch, ease);
  state.bank = lerp(state.bank, bank, ease);
  state.landingLight = lerp(state.landingLight, state.approaching ? 1 : 0, ease);
}

/** Two soft flashes in quick succession, a little under once a second. */
function strobeAt(seconds: number): number {
  const t = seconds % 1.3;
  return Math.exp(-(((t - 0.12) / 0.05) ** 2)) + 0.7 * Math.exp(-(((t - 0.32) / 0.05) ** 2));
}

// --- Geometry -------------------------------------------------------------------------------
// Planes are modelled one unit long: x = right, y = forward (-0.5..0.5), z = up from the wheels.
// Each instance scales the model uniformly to its on-screen length.

type Vec3 = [number, number, number];

const FUSELAGE_Z = 0.118;
const FUSELAGE_RADIUS = 0.053;
const ENGINE: Vec3 = [0.155, 0.065, 0.062];
const WING_TIP: Vec3 = [0.462, -0.125, 0.128];

const PAINT = {
  white: '#f7f9fc',
  silver: '#b9c4d1',
  dark: '#10151d',
  glass: '#0b1526',
  navy: '#12439b',
  red: '#e0162f',
};

function setColors(
  geometry: THREE.BufferGeometry,
  colorOf: (triangle: number, center: THREE.Vector3) => string,
): THREE.BufferGeometry {
  const flat = geometry.index ? geometry.toNonIndexed() : geometry;
  if (flat !== geometry) geometry.dispose();
  flat.deleteAttribute('uv');
  const position = flat.getAttribute('position');
  const colors = new Float32Array(position.count * 3);
  const color = new THREE.Color();
  const center = new THREE.Vector3();
  const vertex = new THREE.Vector3();
  for (let i = 0; i < position.count; i += 3) {
    center.set(0, 0, 0);
    for (let k = 0; k < 3; k++) center.add(vertex.fromBufferAttribute(position, i + k));
    color.set(colorOf(i / 3, center.divideScalar(3)));
    for (let k = 0; k < 3; k++) color.toArray(colors, (i + k) * 3);
  }
  flat.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return flat;
}

function box(size: Vec3, center: Vec3, color: string): THREE.BufferGeometry {
  return setColors(new THREE.BoxGeometry(...size).translate(...center), () => color);
}

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(parts);
  parts.forEach((part) => part.dispose());
  return merged;
}

/** Turns a [y, radius] outline, listed from tail to nose, around the direction of travel. */
function revolve(
  outline: readonly (readonly [y: number, radius: number])[],
  segments: number,
  colorOf: (band: number, center: THREE.Vector3) => string,
): THREE.BufferGeometry {
  const points = outline.map(([y, radius]) => new THREE.Vector2(radius, y));
  const bands = points.length - 1;
  return setColors(new THREE.LatheGeometry(points, segments), (triangle, center) =>
    colorOf(Math.floor(triangle / 2) % bands, center),
  );
}

/** A slice through a wing or fin: leading and trailing edge, and half its thickness. */
interface Section {
  lead: Vec3;
  trail: Vec3;
  half: Vec3;
}

/** The solid between two sections, with a thin diamond profile. */
function foil(a: Section, b: Section, color: string): THREE.BufferGeometry {
  const corners = [a, b].flatMap(({ lead, trail, half }) => {
    const front = new THREE.Vector3(...lead);
    const back = new THREE.Vector3(...trail);
    const thickest = front.clone().lerp(back, 0.35);
    const offset = new THREE.Vector3(...half);
    return [front, thickest.clone().add(offset), back, thickest.clone().sub(offset)];
  });
  const middle = corners.reduce((sum, p) => sum.add(p), new THREE.Vector3()).divideScalar(8);
  const quads = [
    [0, 1, 2, 3],
    [4, 5, 6, 7],
    ...[0, 1, 2, 3].map((i) => [i, (i + 1) % 4, ((i + 1) % 4) + 4, i + 4]),
  ];
  const positions: number[] = [];
  const normal = new THREE.Vector3();
  for (const [i, j, k, l] of quads) {
    for (const [p, q, r] of [
      [corners[i], corners[j], corners[k]],
      [corners[i], corners[k], corners[l]],
    ]) {
      // The solid is convex, so a face is wound correctly when it looks away from the middle.
      normal.copy(q).sub(p).cross(r.clone().sub(p));
      const outward = normal.dot(p.clone().sub(middle)) >= 0;
      for (const v of outward ? [p, q, r] : [p, r, q]) positions.push(v.x, v.y, v.z);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  return setColors(geometry, () => color);
}

function createFuselage(): THREE.BufferGeometry {
  const geometry = revolve(
    [
      [-0.5, 0.004],
      [-0.485, 0.012],
      [-0.44, 0.023],
      [-0.36, 0.039],
      [-0.28, 0.049],
      [-0.2, FUSELAGE_RADIUS],
      [0.345, FUSELAGE_RADIUS],
      [0.4, 0.0505],
      [0.432, 0.045],
      [0.462, 0.0345],
      [0.484, 0.022],
      [0.496, 0.01],
      [0.5, 0],
    ],
    24,
    (band, { x, z }) => {
      const angle = Math.atan2(z, Math.abs(x)) / DEG;
      if (band === 8 && angle > 18 && angle < 82) return PAINT.glass; // flight deck windows
      return angle < -38 ? PAINT.navy : PAINT.white;
    },
  );
  // The tail cone sweeps up and the nose droops a little.
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i++) {
    const y = position.getY(i);
    const taper = FUSELAGE_RADIUS - radiusAt(y);
    position.setZ(i, position.getZ(i) + FUSELAGE_Z + taper * (y < 0 ? 0.75 : -0.25));
  }
  return geometry;

  /** Close to the outline above; only the shape of the taper matters here. */
  function radiusAt(y: number): number {
    if (y < -0.2) return FUSELAGE_RADIUS * (1 - ((-0.2 - y) / 0.3) ** 1.6);
    if (y > 0.345) return FUSELAGE_RADIUS * (1 - ((y - 0.345) / 0.155) ** 2);
    return FUSELAGE_RADIUS;
  }
}

function createEngine(side: 1 | -1): THREE.BufferGeometry[] {
  const [x, y, z] = ENGINE;
  const nacelle = revolve(
    [
      [-0.085, 0],
      [-0.06, 0.013],
      [-0.055, 0.022],
      [-0.025, 0.029],
      [0.02, 0.032],
      [0.045, 0.031],
      [0.056, 0.028],
      [0.053, 0.025],
      [0.03, 0.023],
      [0.034, 0],
    ],
    16,
    (band) => {
      if (band < 2 || band > 6) return PAINT.dark;
      return band > 4 ? PAINT.silver : PAINT.white;
    },
  ).translate(side * x, y, z);
  return [nacelle, box([0.009, 0.085, 0.024], [side * x, y - 0.03, z + 0.036], PAINT.silver)];
}

function createAirframeGeometry(): THREE.BufferGeometry {
  const parts = [createFuselage()];
  // Cabin windows go straight through the body, so one row serves both sides.
  for (let y = -0.27; y <= 0.375; y += 0.0215) {
    parts.push(box([0.1072, 0.0105, 0.011], [0, y, FUSELAGE_Z + 0.012], PAINT.glass));
  }
  // Wing box fairing under the belly.
  parts.push(box([0.082, 0.23, 0.03], [0, 0.01, FUSELAGE_Z - 0.043], PAINT.silver));

  const wingRoot = FUSELAGE_Z - 0.032;
  for (const side of [1, -1] as const) {
    const section = (
      x: number,
      lead: number,
      trail: number,
      z: number,
      half: number,
    ): Section => ({
      lead: [side * x, lead, z],
      trail: [side * x, trail, z],
      half: [0, 0, half],
    });
    const kink = section(0.17, 0.052, -0.068, wingRoot + 0.013, 0.0085);
    parts.push(
      foil(section(0.03, 0.128, -0.078, wingRoot, 0.014), kink, PAINT.silver),
      foil(kink, section(WING_TIP[0], -0.1, -0.15, WING_TIP[2], 0.003), PAINT.silver),
      foil(
        section(0.012, -0.385, -0.47, FUSELAGE_Z + 0.03, 0.006),
        section(0.175, -0.462, -0.505, FUSELAGE_Z + 0.044, 0.002),
        PAINT.silver,
      ),
      ...createEngine(side),
    );
  }
  return merge(parts);
}

/** Unlit tailfin and winglets, so the livery stays crisp at night and from any angle. */
function createLiveryGeometry(): THREE.BufferGeometry {
  // Fin bands slant, so each cut meets the leading and trailing edge at different heights (0..1).
  const cut = (lead: number, trail: number): Section => ({
    lead: [0, lerp(-0.325, -0.463, lead), lerp(FUSELAGE_Z + 0.045, FUSELAGE_Z + 0.215, lead)],
    trail: [0, lerp(-0.468, -0.52, trail), lerp(FUSELAGE_Z + 0.036, FUSELAGE_Z + 0.215, trail)],
    half: [lerp(0.0085, 0.003, (lead + trail) / 2), 0, 0],
  });
  const cuts = [cut(0, 0), cut(0.34, 0.62), cut(0.68, 0.86), cut(1, 1)];
  const parts = [PAINT.navy, PAINT.red, PAINT.navy].map((color, i) =>
    foil(cuts[i], cuts[i + 1], color),
  );
  const [x, , z] = WING_TIP;
  for (const side of [1, -1]) {
    parts.push(
      foil(
        { lead: [side * x, -0.1, z], trail: [side * x, -0.15, z], half: [0.003, 0, 0] },
        {
          lead: [side * (x + 0.018), -0.14, z + 0.058],
          trail: [side * (x + 0.018), -0.166, z + 0.058],
          half: [0.0015, 0, 0],
        },
        PAINT.navy,
      ),
    );
  }
  return merge(parts);
}

function createGearGeometry(): THREE.BufferGeometry {
  const leg = (x: number, y: number, radius: number) => [
    box([0.006, 0.006, 0.075], [x, y, 0.045], PAINT.silver),
    setColors(
      new THREE.CylinderGeometry(radius, radius, 0.022, 10)
        .rotateZ(Math.PI / 2)
        .translate(x, y, radius),
      () => PAINT.dark,
    ),
  ];
  return merge([...leg(0, 0.375, 0.012), ...leg(-0.055, -0.035, 0.017), ...leg(0.055, -0.035, 0.017)]);
}

/** Vertex colors are linear light; this makes a fade look even once it reaches the screen. */
function linearLight(brightness: number): number {
  return brightness ** 2.2;
}

/** Flat unit disc in the XY plane, bright at the center and fading to black at the rim. */
function createSoftDisc(rings: readonly (readonly [radius: number, value: number])[]) {
  const segments = 28;
  const positions: number[] = [];
  const colors: number[] = [];
  const push = ([radius, value]: readonly [number, number], step: number) => {
    const angle = (step / segments) * Math.PI * 2;
    const light = linearLight(value);
    positions.push(Math.cos(angle) * radius, Math.sin(angle) * radius, 0);
    colors.push(light, light, light);
  };
  for (let r = 1; r < rings.length; r++) {
    const [inner, outer] = [rings[r - 1], rings[r]];
    for (let i = 0; i < segments; i++) {
      push(inner, i);
      push(outer, i);
      push(outer, i + 1);
      push(inner, i);
      push(outer, i + 1);
      push(inner, i + 1);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geometry;
}

/** Landing light beams: a flat fan ahead of the wing roots, crossed with an upright one. */
function createBeamGeometry(): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const steps = 6;
  /** A strip widening from the `near` edge to the `far` edge, where the light runs out. */
  const fan = (near: [Vec3, Vec3], far: [Vec3, Vec3]) => {
    const push = (edge: 0 | 1, step: number) => {
      const t = step / steps;
      const light = linearLight(1 - t);
      for (let axis = 0; axis < 3; axis++) positions.push(lerp(near[edge][axis], far[edge][axis], t));
      colors.push(light, light, light);
    };
    for (let i = 0; i < steps; i++) {
      push(0, i);
      push(1, i);
      push(1, i + 1);
      push(0, i);
      push(1, i + 1);
      push(0, i + 1);
    }
  };
  for (const x of [-0.06, 0.06]) {
    const end = x * 1.6;
    fan(
      [[x - 0.01, 0.12, 0.09], [x + 0.01, 0.12, 0.09]],
      [[end - 0.14, 1.1, 0.02], [end + 0.14, 1.1, 0.02]],
    );
    fan([[x, 0.12, 0.08], [x, 0.12, 0.1]], [[end, 1.1, -0.09], [end, 1.1, 0.13]]);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geometry;
}

// --- GPU ------------------------------------------------------------------------------------

/** An InstancedMesh refilled every frame, growing when it runs out of room. */
class InstanceBatch {
  private mesh: THREE.InstancedMesh;
  private count = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly geometry: THREE.BufferGeometry,
    private readonly material: THREE.Material,
    private readonly renderOrder = 0,
    private capacity = 64,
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
      this.mesh.setColorAt(0, STROBE_WHITE); // allocates the color buffer
      this.mesh.instanceColor?.array.set(previous.instanceColor.array);
    }
    this.scene.remove(previous);
    previous.dispose();
  }

  begin(): void {
    this.count = 0;
  }

  push(matrix: THREE.Matrix4, color?: THREE.Color): void {
    if (this.count === this.capacity) this.grow();
    this.mesh.setMatrixAt(this.count, matrix);
    if (color) this.mesh.setColorAt(this.count, color);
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
class PlaneScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.Camera();
  readonly shadows: InstanceBatch;
  readonly halos: InstanceBatch;
  readonly airframes: InstanceBatch;
  readonly livery: InstanceBatch;
  readonly gear: InstanceBatch;
  readonly beams: InstanceBatch;
  readonly glows: InstanceBatch;
  readonly batches: InstanceBatch[];

  constructor(readonly renderer: THREE.WebGLRenderer) {
    const { scene } = this;
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;

    const key = new THREE.DirectionalLight('#fff4e2', 2.2);
    key.position.set(-0.5, -0.7, 1);
    const rim = new THREE.DirectionalLight('#8fb4ff', 1.3);
    rim.position.set(0.8, 0.6, 0.5);
    const ambient = new THREE.HemisphereLight('#dbe7ff', '#2a3448', 1.9);
    ambient.position.copy(UP);
    scene.add(ambient, key, rim);

    this.shadows = new InstanceBatch(
      scene,
      createSoftDisc([
        [0, 1],
        [0.35, 0.8],
        [0.7, 0.25],
        [1, 0],
      ]),
      // Darkens the map by the disc's brightness, so each instance color sets its own strength.
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        blending: THREE.CustomBlending,
        blendSrc: THREE.ZeroFactor,
        blendDst: THREE.OneMinusSrcColorFactor,
        blendSrcAlpha: THREE.ZeroFactor,
        blendDstAlpha: THREE.OneFactor,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
      -2,
    );
    // Leaving `transparent` off keeps the halo in the opaque queue, where renderOrder can draw it
    // over the shadows and under the planes.
    this.halos = new InstanceBatch(
      scene,
      new THREE.RingGeometry(0.92, 1, 64),
      new THREE.MeshBasicMaterial({
        blending: THREE.AdditiveBlending,
        depthTest: false,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
      -1,
      4,
    );
    this.airframes = new InstanceBatch(
      scene,
      createAirframeGeometry(),
      new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.2, roughness: 0.4 }),
    );
    this.livery = new InstanceBatch(
      scene,
      createLiveryGeometry(),
      new THREE.MeshBasicMaterial({ vertexColors: true }),
    );
    this.gear = new InstanceBatch(
      scene,
      createGearGeometry(),
      new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.2, roughness: 0.6 }),
    );
    const light: THREE.MeshBasicMaterialParameters = {
      vertexColors: true,
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    };
    this.beams = new InstanceBatch(
      scene,
      createBeamGeometry(),
      new THREE.MeshBasicMaterial({ ...light, opacity: 0.35 }),
      1,
    );
    this.glows = new InstanceBatch(
      scene,
      createSoftDisc([
        [0, 1],
        [0.16, 0.9],
        [0.3, 0.34],
        [0.6, 0.08],
        [1, 0],
      ]),
      new THREE.MeshBasicMaterial(light),
      2,
      256,
    );
    this.batches = [
      this.shadows,
      this.halos,
      this.airframes,
      this.livery,
      this.gear,
      this.beams,
      this.glows,
    ];
  }

  dispose(): void {
    this.batches.forEach((batch) => batch.dispose());
    // The WebGL context belongs to MapLibre: free our resources, never force a context loss.
    this.renderer.dispose();
  }
}

// --- Layer ----------------------------------------------------------------------------------

interface MapScale {
  /** At the map center. */
  metersPerPixel: number;
  /** Exaggerated plane length in meters at this zoom. */
  planeLength: number;
  centerDepth: number;
}

export class PlaneLayer3D implements CustomLayerInterface {
  readonly id = PLANE_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MapLibreMap | null = null;
  private gpu: PlaneScene | null = null;
  private readonly states = new Map<string, PlaneState>();
  private visible = false;
  private selectedFlightId: string | null = null;
  /**
   * Smallest delay seen between a report's timestamp and this computer's clock. Ages are measured
   * from it, so a clock that is minutes off does not send planes minutes down the road.
   */
  private clockLag = Infinity;
  /** 0 while the animation loop is paused. */
  private frameHandle = 0;
  private lastFrame = 0;
  private viewportWidth = 0;
  private viewportHeight = 0;

  // Scratch objects, reused so the render loop does not allocate matrices per plane.
  private readonly viewProjection = new THREE.Matrix4();
  private readonly localToMercator = new THREE.Matrix4();
  private readonly eyeTranslation = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  private readonly airframe = new THREE.Matrix4();
  private readonly instance = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  private readonly toEye = new THREE.Vector3();
  private readonly attitude = new THREE.Euler();
  private readonly rotation = new THREE.Quaternion();
  private readonly billboard = new THREE.Quaternion();
  private readonly scale = new THREE.Vector3();
  private readonly color = new THREE.Color();

  /** Something was in view on the last step. If it then jumps away, its old spot is still redrawn. */
  private wasOnScreen = false;

  constructor(private readonly pacer: FramePacer) {}

  // --- Data ---------------------------------------------------------------------------------

  updateData(
    flights: readonly FlightVehicle[],
    visible: boolean,
    selectedFlightId: string | null = null,
  ): void {
    this.visible = visible;
    this.selectedFlightId = selectedFlightId;
    const now = performance.now() / 1000;
    const wallClock = Date.now() / 1000;
    const reportedAtOf = (flight: FlightVehicle) => Date.parse(flight.updatedAt) / 1000 || wallClock;
    for (const flight of flights) {
      this.clockLag = Math.min(this.clockLag, wallClock - reportedAtOf(flight));
    }

    const seen = new Set<string>();
    for (const flight of flights) {
      const { id, lng, lat, altitudeMeters, bearing, speedMps, verticalRateMps, onGround } = flight;
      if (![lng, lat, altitudeMeters, bearing, speedMps, verticalRateMps].every(Number.isFinite)) {
        continue;
      }
      seen.add(id);

      const existing = this.states.get(id);
      if (existing) {
        existing.leaving = false;
        existing.approaching = flight.phase === 'APPROACH';
      }
      // The same report again (a cached response, or only `visible` changed) is not news.
      const reportKey = [flight.updatedAt, lng, lat, altitudeMeters, bearing, speedMps].join('|');
      if (existing?.reportKey === reportKey) continue;

      const reportedAt = reportedAtOf(flight);
      const report: PlaneState['report'] = {
        lng,
        lat,
        altitude: onGround ? 0 : Math.max(0, altitudeMeters),
        bearing: normalizeBearing(bearing),
        speed: Math.max(0, speedMps),
        verticalRate: onGround ? 0 : verticalRateMps,
        onGround,
      };
      const reportTime = now - Math.max(0, wallClock - reportedAt - this.clockLag);

      if (!existing) {
        const state: PlaneState = {
          id,
          report,
          reportTime,
          reportedAt,
          reportKey,
          turnRate: 0,
          correction: { east: 0, north: 0, up: 0, bearing: 0, start: now },
          pose: { lng, lat, altitude: report.altitude, bearing: report.bearing },
          pitch: 0,
          bank: 0,
          approaching: flight.phase === 'APPROACH',
          landingLight: 0,
          strobeOffset: Math.random() * 10,
          presence: 0,
          leaving: false,
        };
        // Starts in its flying attitude rather than easing into it.
        advance(state, now, Infinity);
        this.states.set(id, state);
        continue;
      }

      // Bring the shown pose up to date before measuring how far off the new report it is.
      advance(existing, now, 0);
      const elapsed = reportedAt - existing.reportedAt;
      const turnRate =
        elapsed > 0 ? shortestTurn(existing.report.bearing, report.bearing) / elapsed : 0;
      const turning =
        !onGround &&
        !existing.report.onGround &&
        elapsed <= MAX_EXTRAPOLATION_S &&
        Math.abs(turnRate) >= MIN_TURN_RATE &&
        Math.abs(turnRate) <= MAX_TURN_RATE;
      Object.assign(existing, {
        report,
        reportTime,
        reportedAt,
        reportKey,
        turnRate: turning ? turnRate : 0,
      });

      const shown = existing.pose;
      const expected = predict(existing, now);
      const jumped =
        haversineMeters([shown.lng, shown.lat], [expected.lng, expected.lat]) > MAX_CORRECTION_M;
      const metersPerDegree = haversineMeters([0, 0], [0, 1]);
      existing.correction = jumped
        ? { east: 0, north: 0, up: 0, bearing: 0, start: now }
        : {
            east: (shown.lng - expected.lng) * metersPerDegree * Math.cos(expected.lat * DEG),
            north: (shown.lat - expected.lat) * metersPerDegree,
            up: shown.altitude - expected.altitude,
            bearing: shortestTurn(expected.bearing, shown.bearing),
            start: now,
          };
    }

    for (const state of this.states.values()) {
      if (!seen.has(state.id)) state.leaving = true;
    }
    this.wake();
  }

  // --- Queries ------------------------------------------------------------------------------

  /** The pose currently on screen, or null while the plane is hidden or gone from the feed. */
  getInterpolatedPlanePosition(flightId: string): InterpolatedPlanePosition | null {
    const state = this.states.get(flightId);
    if (!this.map || !this.visible || !state || state.leaving) return null;
    const { lng, lat, bearing, altitude } = state.pose;
    return { lng, lat, bearing, altitudeMeters: altitude };
  }

  /** Where a plane is drawn right now, in CSS pixels. Null while hidden, gone or behind the camera. */
  getPlaneScreenPosition(map: MapLibreMap, flightId: string): { x: number; y: number } | null {
    const state = this.states.get(flightId);
    if (!this.visible || !this.gpu || !state || state.leaving) return null;
    const { lng, lat, altitude } = state.pose;
    return this.toScreen(map, MercatorCoordinate.fromLngLat([lng, lat], altitude));
  }

  /**
   * Nearest visible plane within ~28px of a screen point, with its distance in pixels. Planes are
   * tested where they are drawn, up in the sky, and from nose to tail.
   */
  pickPlane(map: MapLibreMap, x: number, y: number): { id: string; distance: number } | null {
    if (!this.visible || !this.gpu) return null;
    const mapScale = this.currentScale(map);
    let best: { id: string; distance: number } | null = null;

    for (const state of this.states.values()) {
      if (state.presence < 0.5 || state.leaving) continue;
      const { lng, lat, altitude, bearing } = state.pose;
      const middle = MercatorCoordinate.fromLngLat([lng, lat], altitude);
      if (this.depthOf(middle) <= 0) continue;
      const reach = this.lengthOf(state, middle, mapScale) * 0.42;
      const end = (meters: number) =>
        this.toScreen(
          map,
          MercatorCoordinate.fromLngLat(offsetLngLat(lng, lat, bearing, meters), altitude),
        );
      const a = end(-reach);
      const b = end(reach);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lengthSq = dx * dx + dy * dy;
      const t = lengthSq > 0 ? clamp(((x - a.x) * dx + (y - a.y) * dy) / lengthSq, 0, 1) : 0;
      const distance = Math.hypot(a.x + dx * t - x, a.y + dy * t - y);
      if (distance <= PICK_RADIUS_PX && (!best || distance < best.distance)) {
        best = { id: state.id, distance };
      }
    }
    return best;
  }

  /**
   * Where a point in the air appears, in CSS pixels like MapLibre's mouse events; the canvas's own
   * width and height are in device pixels. Null when it is behind the camera.
   */
  private toScreen(map: MapLibreMap, point: MercatorCoordinate): { x: number; y: number } | null {
    const w = this.depthOf(point);
    if (w <= 0) return null;
    const { x, y, z } = point;
    const e = this.viewProjection.elements;
    const ndcX = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w;
    const ndcY = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w;
    const { clientWidth, clientHeight } = map.getCanvas();
    return { x: ((ndcX + 1) / 2) * clientWidth, y: ((1 - ndcY) / 2) * clientHeight };
  }

  // --- Animation ----------------------------------------------------------------------------

  private wake(): void {
    if (!this.map || this.frameHandle) return;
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

    const now = performance.now() / 1000;
    const { map } = this;
    let animating = false;
    let anyOnScreen = false;
    for (const state of this.states.values()) {
      const wasDrawn = state.presence > 0;
      const shown = this.visible && !state.leaving;
      state.presence = clamp(state.presence + (shown ? dt : -dt) / FADE_S, 0, 1);
      if (shown || state.presence > 0) {
        advance(state, now, dt);
        animating = true;
      } else if (state.leaving) {
        this.states.delete(state.id);
      }
      anyOnScreen ||= (wasDrawn || state.presence > 0) && this.isOnScreen(map, state);
    }

    // Nothing in the sky, or all hidden: sleep until `updateData` brings something new.
    if (animating) this.frameHandle = requestAnimationFrame(this.tick);
    if (anyOnScreen || this.wasOnScreen) this.pacer.repaint();
    this.wasOnScreen = anyOnScreen;
  };

  /** Checks the ground below too, which shows the plane's shadow and halo. */
  private isOnScreen(map: MapLibreMap, { pose }: PlaneState): boolean {
    return [pose.altitude, 0].some((altitude) => {
      const spot = MercatorCoordinate.fromLngLat([pose.lng, pose.lat], altitude);
      return isNearScreen(map, this.viewProjection, spot, OFFSCREEN_MARGIN_PX);
    });
  }

  private hasVisiblePlanes(): boolean {
    for (const state of this.states.values()) if (state.presence > 0) return true;
    return false;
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
      this.gpu = new PlaneScene(renderer);
    } catch (error) {
      console.error('3D planes need WebGL 2 and are unavailable.', error);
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
    this.viewportWidth = 0;
    this.viewportHeight = 0;
    this.states.clear();
  }

  render(
    _gl: WebGLRenderingContext | WebGL2RenderingContext,
    args: CustomRenderMethodInput,
  ): void {
    const { map, gpu } = this;
    // Kept current even with nothing to draw: `isOnScreen` needs it to ask for the next frame.
    this.viewProjection.fromArray(Array.from(args.defaultProjectionData.mainMatrix));
    if (!map || !gpu || !this.hasVisiblePlanes()) return;

    const { renderer, camera, scene } = gpu;
    const canvas = map.getCanvas();
    if (canvas.width !== this.viewportWidth || canvas.height !== this.viewportHeight) {
      // MapLibre owns the canvas size. Only the viewport follows it; setSize would clear the map.
      this.viewportWidth = canvas.width;
      this.viewportHeight = canvas.height;
      renderer.setViewport(0, 0, canvas.width, canvas.height);
    }

    // Work in meters (x east, y north, z up) around the map center, so the 32-bit values sent
    // to the GPU stay small and planes do not jitter up close.
    const origin = MercatorCoordinate.fromLngLat(map.getCenter());
    const unitsPerMeter = origin.meterInMercatorCoordinateUnits();
    this.localToMercator
      .makeScale(unitsPerMeter, -unitsPerMeter, unitsPerMeter)
      .setPosition(origin.x, origin.y, 0);
    camera.projectionMatrix.multiplyMatrices(this.viewProjection, this.localToMercator);

    // The eye is the point that projects to x = y = w = 0. Giving Three.js a real camera position
    // makes highlights move correctly with the view, and lets the lights face the viewer.
    const inverse = camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert().elements;
    this.eye.set(inverse[8], inverse[9], inverse[10]).divideScalar(inverse[11]);
    this.eyeTranslation.makeTranslation(this.eye);
    camera.projectionMatrix.multiply(this.eyeTranslation);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    camera.matrixWorld.copy(this.eyeTranslation);
    camera.matrixWorldInverse.copy(this.eyeTranslation).invert();

    this.fillInstances(gpu, map, origin, unitsPerMeter);

    renderer.resetState();
    renderer.render(scene, camera);
  }

  /** Distance from the camera along its line of sight, up to a constant factor. */
  private depthOf({ x, y, z }: MercatorCoordinate): number {
    const e = this.viewProjection.elements;
    return e[3] * x + e[7] * y + e[11] * z + e[15];
  }

  private currentScale(map: MapLibreMap): MapScale {
    const center = map.getCenter();
    const zoom = map.getZoom();
    const metersPerPixel = (40_075_016.686 * Math.cos(center.lat * DEG)) / (512 * 2 ** zoom);
    return {
      metersPerPixel,
      planeLength: evaluateStops(PLANE_LENGTH_PX, zoom) * metersPerPixel,
      centerDepth: this.depthOf(MercatorCoordinate.fromLngLat(center)),
    };
  }

  /** Drawn length in meters of a plane at `point`, fully faded in. */
  private lengthOf(state: PlaneState, point: MercatorCoordinate, mapScale: MapScale): number {
    // A plane passing close to a low camera would otherwise fill the screen.
    const closeness = clamp(this.depthOf(point) / mapScale.centerDepth / NEAR_SIZE_LIMIT, 0, 1);
    const groundSize = lerp(GROUND_SIZE, 1, clamp(state.pose.altitude / FULL_SIZE_ABOVE_M, 0, 1));
    return Math.max(REAL_PLANE_LENGTH_M, mapScale.planeLength * closeness * groundSize);
  }

  private fillInstances(
    gpu: PlaneScene,
    map: MapLibreMap,
    origin: MercatorCoordinate,
    unitsPerMeter: number,
  ): void {
    const seconds = performance.now() / 1000;
    const mapScale = this.currentScale(map);

    gpu.batches.forEach((batch) => batch.begin());

    for (const state of this.states.values()) {
      if (state.presence <= 0) continue;
      const { lng, lat, altitude, bearing } = state.pose;
      const point = MercatorCoordinate.fromLngLat([lng, lat], altitude);
      const east = (point.x - origin.x) / unitsPerMeter;
      const north = (origin.y - point.y) / unitsPerMeter;
      const up = point.z / unitsPerMeter;

      // Ease-out, so planes settle into size instead of popping.
      const presence = 1 - (1 - state.presence) ** 3;
      const length = this.lengthOf(state, point, mapScale) * presence;

      const height = altitude / SHADOW_BELOW_M;
      if (height < 1) {
        // Higher planes cast a wider, fainter shadow.
        const radius = length * (0.52 + height * 0.35);
        this.rotation.identity();
        this.instance.compose(
          this.position.set(east, north, 0),
          this.rotation,
          this.scale.setScalar(radius),
        );
        gpu.shadows.push(
          this.instance,
          this.color.setScalar(0.75 * (1 - height) ** 1.3 * presence),
        );
      }

      if (state.id === this.selectedFlightId) {
        // Pixels cover less ground the nearer they are to the camera.
        const nearness = Math.max(0, this.depthOf(point) / mapScale.centerDepth);
        const minRadius = MIN_HALO_RADIUS_PX * mapScale.metersPerPixel * nearness;
        const radius = Math.max(length * 0.72, minRadius * presence);
        const ring = (elevation: number, size: number, strength: number) => {
          this.instance.compose(
            this.position.set(east, north, elevation),
            this.rotation.identity(),
            this.scale.setScalar(size),
          );
          // With additive blending, darker means more transparent.
          gpu.halos.push(this.instance, this.color.copy(SKY_BLUE).multiplyScalar(strength));
        };
        ring(up, radius * (1 + Math.sin(seconds * 2.6) * 0.04), 0.9);
        // A second ring expands and fades.
        const pulse = (seconds % 2) / 2;
        ring(up, radius * (1 + pulse * 0.6), 0.8 * (1 - pulse) ** 2);
        // A faint one on the ground shows what the plane is flying over.
        if (up > radius) ring(0, radius, 0.3);
      }

      this.attitude.set(state.pitch * DEG, state.bank * DEG, -bearing * DEG, 'ZXY');
      this.rotation.setFromEuler(this.attitude);
      this.airframe.compose(
        this.position.set(east, north, up),
        this.rotation,
        this.scale.setScalar(length),
      );
      gpu.airframes.push(this.airframe);
      gpu.livery.push(this.airframe);
      if (altitude < GEAR_BELOW_M) gpu.gear.push(this.airframe);

      // Lights are discs that face the viewer.
      this.toEye.copy(this.eye).sub(this.position).normalize();
      this.instance.lookAt(this.toEye, this.position.set(0, 0, 0), UP);
      this.billboard.setFromRotationMatrix(this.instance);
      const glow = (x: number, y: number, z: number, radius: number, color: THREE.Color) => {
        this.position.set(x, y, z).applyMatrix4(this.airframe);
        // Nudged forward, so the airframe right behind a light does not cut its disc in half.
        this.position.addScaledVector(this.toEye, radius * length * 0.5);
        this.instance.compose(
          this.position,
          this.billboard,
          this.scale.setScalar(radius * length),
        );
        gpu.glows.push(this.instance, color);
      };

      const [tipX, tipY, tipZ] = WING_TIP;
      this.color.copy(PORT_RED).multiplyScalar(presence);
      glow(-tipX, tipY, tipZ, 0.075, this.color);
      this.color.copy(STARBOARD_GREEN).multiplyScalar(presence);
      glow(tipX, tipY, tipZ, 0.075, this.color);

      const strobe = strobeAt(seconds + state.strobeOffset) * presence;
      if (strobe > 0.02) {
        this.color.copy(STROBE_WHITE).multiplyScalar(strobe * 0.6);
        glow(-tipX - 0.01, tipY - 0.03, tipZ, 0.1, this.color);
        glow(tipX + 0.01, tipY - 0.03, tipZ, 0.1, this.color);
        glow(0, -0.505, FUSELAGE_Z + 0.04, 0.08, this.color);
      }

      const landing = state.landingLight * presence;
      if (landing > 0.02) {
        gpu.beams.push(this.airframe, this.color.copy(LANDING_WHITE).multiplyScalar(landing));
        // The lamps point ahead: dazzling head-on, only a glimmer from behind.
        const facing =
          this.toEye.x * Math.sin(bearing * DEG) + this.toEye.y * Math.cos(bearing * DEG);
        const brightness = landing * lerp(0.3, 1, clamp(facing, 0, 1));
        this.color.copy(LANDING_WHITE).multiplyScalar(brightness);
        glow(-0.06, 0.125, 0.09, 0.11, this.color);
        glow(0.06, 0.125, 0.09, 0.11, this.color);
        glow(0, 0.38, 0.06, 0.07, this.color);
      }
    }

    gpu.batches.forEach((batch) => batch.end());
  }
}

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  MercatorCoordinate,
  type CustomLayerInterface,
  type CustomRenderMethodInput,
  type Map as MapLibreMap,
} from 'maplibre-gl';
import { toServerTime } from '../shared/serverClock';
import type { BusVehicle } from '../shared/types';
import { evaluateStops, type ZoomStops } from './mapStyles';
import {
  advanceBus,
  applyBusReport,
  attachBusPath,
  busRouteToStop,
  createBusMotion,
  retimeBus,
  settleBus,
  type BusMotion,
  type BusPath,
  type BusReport,
} from './busMotion';
import { BusShapeStore } from './busShapes';
import {
  bearingBetween,
  clamp,
  haversineMeters,
  normalizeBearing,
  offsetLngLat,
  type LngLatTuple,
} from './trackMath';
import { isNearScreen, type FramePacer } from './framePacer';

export const BUS_LAYER_ID = 'atl-buses-3d';

export interface InterpolatedBusPosition {
  lng: number;
  lat: number;
  bearing: number;
}

export interface BusLayer3DOptions {
  /** Runs after buses have moved, but only on frames where something is animating. */
  onFrame?: (dtSeconds: number) => void;
}

/** Half a bus at the closest zoom, plus its glow and selection halo. */
const OFFSCREEN_MARGIN_PX = 300;

/** On-screen bus size. A real 40-foot bus is under a pixel at city zoom, so it is exaggerated. */
const BUS_LENGTH_PX: ZoomStops = [
  [9, 5.5],
  [12, 12],
  [14, 22],
  [15.5, 38],
  [17, 68],
  [19, 140],
];
const BUS_WIDTH_PX: ZoomStops = [
  [9, 3],
  [12, 5],
  [14, 7],
  [15.5, 10],
  [17, 16.5],
  [19, 33],
];
const REAL_BUS_LENGTH_M = 12.2;
const REAL_BUS_WIDTH_M = 2.6;
const HEIGHT_TO_WIDTH = 1.15;
const PICK_RADIUS_PX = 24;
const MIN_HALO_RADIUS_PX = 17;
const FADE_S = 0.45;
/**
 * Buses on screen follow their roads from this zoom in. Further out a block is a pixel or two wide,
 * so the road paths are not worth downloading. The selected bus always follows its road.
 */
const FOLLOW_ROADS_ZOOM = 11.5;

const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 0, 1);
const WHITE = new THREE.Color('#ffffff');
const CYAN = new THREE.Color('#22d3ee');

interface BusState extends BusMotion {
  id: string;
  reportKey: string;
  /** The next stop and its predicted time, which change between reports too. */
  stopKey: string;
  /** 0..1 scale used to ease buses in and out. */
  presence: number;
  leaving: boolean;
}

interface BusScale {
  metersPerPixel: number;
  length: number;
  width: number;
}

function busScaleAt(zoom: number, latitude: number): BusScale {
  const metersPerPixel = (40_075_016.686 * Math.cos(latitude * DEG)) / (512 * 2 ** zoom);
  return {
    metersPerPixel,
    length: Math.max(REAL_BUS_LENGTH_M, evaluateStops(BUS_LENGTH_PX, zoom) * metersPerPixel),
    width: Math.max(REAL_BUS_WIDTH_M, evaluateStops(BUS_WIDTH_PX, zoom) * metersPerPixel),
  };
}

// --- Geometry -------------------------------------------------------------------------------
// Buses are modelled in a unit box: x = right (-0.5..0.5), y = forward (-0.5..0.5), z = up (0..1).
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

/** Bus cross-section with softened roof edges, extruded along the direction of travel. */
function shell(halfWidth: number, bottom: number, top: number, length: number, color: string) {
  const round = 0.12;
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
    curveSegments: 4,
  });
  // Extrusion runs along +z; turn it so the profile stands upright and length runs along y.
  geometry.rotateX(Math.PI / 2).translate(0, length / 2, 0);
  return paint(geometry, color);
}

/** Upright disc with its axle across the bus. Radii differ because the unit box is not a cube. */
function wheel(x: number, y: number, size: number, thickness: number, color: string) {
  const geometry = new THREE.CylinderGeometry(1, 1, thickness, 14)
    .rotateZ(Math.PI / 2)
    .scale(1, 0.042 * size, 0.155 * size)
    .translate(x, y, 0.155);
  return paint(geometry, color);
}

function createBodyGeometry(): THREE.BufferGeometry {
  const glass = '#0b1420';
  const trim = '#1a212c';
  const silver = '#e9eff6';
  const parts = [
    box([0.9, 0.94, 0.1], [0, 0, 0.13], '#12161d'),
    shell(0.5, 0.14, 0.93, 0.965, silver),
    // Slightly smaller end cap, so the front and rear corners read as rounded.
    shell(0.465, 0.15, 0.915, 0.99, silver),
    // Panoramic side windows: one band through the body, visible on both flanks.
    box([1.008, 0.83, 0.27], [0, -0.03, 0.645], glass),
    // Windshield, destination sign housing and bumper.
    box([0.86, 0.012, 0.32], [0, 0.495, 0.65], glass),
    box([0.8, 0.012, 0.09], [0, 0.495, 0.86], '#05070b'),
    box([0.98, 0.024, 0.08], [0, 0.49, 0.18], trim),
    // Rear window, engine grille and bumper.
    box([0.66, 0.012, 0.16], [0, -0.495, 0.74], glass),
    box([0.7, 0.012, 0.12], [0, -0.495, 0.28], trim),
    box([0.98, 0.024, 0.07], [0, -0.49, 0.175], trim),
    // Rooftop battery fairing and HVAC pod with its two fans.
    box([0.6, 0.26, 0.05], [0, 0.03, 0.945], '#cbd5e0'),
    box([0.66, 0.17, 0.09], [0, -0.32, 0.965], '#94a1b1'),
    box([0.24, 0.055, 0.012], [0, -0.28, 1.012], '#3a4452'),
    box([0.24, 0.055, 0.012], [0, -0.36, 1.012], '#3a4452'),
  ];
  // Window pillars.
  for (const y of [-0.36, -0.26, -0.16, -0.06, 0.06, 0.16, 0.26]) {
    parts.push(box([1.011, 0.007, 0.27], [0, y, 0.645], '#4b5767'));
  }
  // Curb-side doors, on the right.
  for (const y of [0.41, 0]) {
    parts.push(box([0.014, 0.078, 0.66], [0.503, y, 0.49], '#5d6a7b'));
    parts.push(box([0.018, 0.03, 0.58], [0.503, y - 0.018, 0.49], glass));
    parts.push(box([0.018, 0.03, 0.58], [0.503, y + 0.018, 0.49], glass));
  }
  for (const side of [-1, 1]) {
    // Mirrors.
    parts.push(box([0.07, 0.012, 0.15], [side * 0.55, 0.488, 0.68], trim));
    for (const y of [0.29, -0.25]) {
      parts.push(box([0.02, 0.108, 0.2], [side * 0.494, y, 0.235], '#0a0d12'));
      parts.push(wheel(side * 0.48, y, 1, 0.06, '#1b1f26'));
      parts.push(wheel(side * 0.485, y, 0.52, 0.062, '#a7b2c0'));
    }
  }
  return merge(parts);
}

/** Unlit livery and destination sign, so the colors hold at night and from any angle. */
function createLiveryGeometry(): THREE.BufferGeometry {
  const [blue, gold, orange] = ['#0092D0', '#F59E0B', '#F97316'];
  return merge([
    // Waistline stripes wrap all four sides.
    box([1.012, 1, 0.08], [0, 0, 0.455], blue),
    box([1.012, 1, 0.034], [0, 0, 0.394], gold),
    box([1.012, 1, 0.034], [0, 0, 0.356], orange),
    // The same bands cross the roof, which is most of what the camera sees.
    box([0.76, 0.06, 0.012], [0, 0.4, 0.93], blue),
    box([0.76, 0.026, 0.012], [0, 0.352, 0.93], gold),
    box([0.76, 0.026, 0.012], [0, 0.322, 0.93], orange),
    // Destination sign.
    box([0.64, 0.012, 0.05], [0, 0.4975, 0.86], '#ffb52e'),
  ]);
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

/** A pair of lamps with soft glows, on the front (1) or rear (-1) of the bus. */
function createLampGeometry(end: 1 | -1, height: number): THREE.BufferGeometry {
  return merge(
    [-0.36, 0.36].flatMap((x) => [
      box([0.17, 0.02, 0.075], [x, end * 0.495, height]),
      createGlowDisc(14)
        .rotateX(Math.PI / 2)
        .scale(0.3, 1, 0.26)
        .translate(x, end * 0.51, height),
    ]),
  );
}

/** Pool of light thrown on the street ahead of the bus. */
function createBeamGeometry(): THREE.BufferGeometry {
  // [x, y, brightness], near edge at the headlights and far edge faded out.
  const nearLeft = [-0.42, 0.5, 1];
  const nearRight = [0.42, 0.5, 1];
  const farRight = [1.1, 1.25, 0];
  const farLeft = [-1.1, 1.25, 0];
  const triangles = [nearLeft, nearRight, farRight, nearLeft, farRight, farLeft];
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      triangles.flatMap(([x, y]) => [x, y, 0.03]),
      3,
    ),
  );
  geometry.setAttribute(
    'color',
    new THREE.Float32BufferAttribute(
      triangles.flatMap(([, , v]) => [v, v, v]),
      3,
    ),
  );
  return geometry;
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
  private count = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly geometry: THREE.BufferGeometry,
    private readonly material: THREE.Material,
    private readonly renderOrder = 0,
    private capacity = 256,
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
class BusScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.Camera();
  readonly halos: InstanceBatch;
  readonly groundGlow: InstanceBatch;
  /** Batches that share one transform per bus, so they are filled together. */
  readonly parts: InstanceBatch[];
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

    // The first three draw before the bodies. Leaving `transparent` off keeps them in the opaque
    // queue, where renderOrder can put them first.
    this.halos = new InstanceBatch(
      scene,
      new THREE.RingGeometry(0.91, 1, 64),
      additive({ depthTest: false }),
      -3,
      4,
    );
    this.groundGlow = new InstanceBatch(
      scene,
      createGlowDisc(),
      additive({ color: CYAN, vertexColors: true, opacity: 0.4, depthTest: false }),
      -2,
    );
    // Drawn only where a building is in front, so buses stay readable through the skyline.
    const silhouettes = new InstanceBatch(
      scene,
      new THREE.BoxGeometry(1, 0.97, 0.95).translate(0, 0, 0.475),
      additive({
        color: CYAN,
        opacity: 0.3,
        depthFunc: THREE.GreaterDepth,
        side: THREE.FrontSide,
      }),
      -1,
    );
    const bodies = new InstanceBatch(
      scene,
      createBodyGeometry(),
      new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.25, roughness: 0.38 }),
    );
    const livery = new InstanceBatch(
      scene,
      createLiveryGeometry(),
      new THREE.MeshBasicMaterial({ vertexColors: true }),
    );
    const beams = new InstanceBatch(
      scene,
      createBeamGeometry(),
      additive({ color: '#ffedc9', vertexColors: true, opacity: 0.28, transparent: true }),
      1,
    );
    const headlights = new InstanceBatch(
      scene,
      createLampGeometry(1, 0.27),
      additive({ color: '#fff3d6', vertexColors: true, transparent: true }),
      2,
    );
    const taillights = new InstanceBatch(
      scene,
      createLampGeometry(-1, 0.28),
      additive({ color: '#ff2a2a', vertexColors: true, transparent: true }),
      2,
    );
    this.parts = [silhouettes, bodies, livery, beams, headlights, taillights];
    this.batches = [this.halos, this.groundGlow, ...this.parts];
  }

  dispose(): void {
    this.batches.forEach((batch) => batch.dispose());
    // The WebGL context belongs to MapLibre: free our resources, never force a context loss.
    this.renderer.dispose();
  }
}

export class BusLayer3D implements CustomLayerInterface {
  readonly id = BUS_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MapLibreMap | null = null;
  private gpu: BusScene | null = null;
  private readonly states = new Map<string, BusState>();
  private readonly shapes = new BusShapeStore((key, path) => this.onShapeLoaded(key, path));
  private showBuses = false;
  private selectedBusId: string | null = null;
  /** 0 while the animation loop is paused. */
  private frameHandle = 0;
  private lastFrame = 0;
  private viewportWidth = 0;
  private viewportHeight = 0;

  // Scratch objects, reused so the render loop does not allocate matrices per bus.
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
    private readonly options: BusLayer3DOptions = {},
  ) {}

  // --- Data ---------------------------------------------------------------------------------

  updateData(
    buses: readonly BusVehicle[],
    showBuses: boolean,
    selectedBusId: string | null,
  ): void {
    this.showBuses = showBuses;
    this.selectedBusId = selectedBusId;
    const now = performance.now() / 1000;
    const epoch = toServerTime(Date.now()) / 1000;
    const seen = new Set<string>();

    for (const bus of buses) {
      if (!Number.isFinite(bus.lat) || !Number.isFinite(bus.lng)) continue;
      seen.add(bus.id);

      const target: LngLatTuple = [bus.lng, bus.lat];
      // The feed sends exactly 0 when a bus has no heading. It then points at its next stop, if
      // that is near; such a guess turns the bus but is never driven along.
      let bearing =
        Number.isFinite(bus.bearing) && bus.bearing !== 0 ? normalizeBearing(bus.bearing) : null;
      const bearingIsMeasured = bearing !== null;
      if (bearing === null && bus.nextStop) {
        const toStopDist = haversineMeters(target, [bus.nextStop.lng, bus.nextStop.lat]);
        if (toStopDist > 15 && toStopDist < 2000) {
          bearing = bearingBetween(target, [bus.nextStop.lng, bus.nextStop.lat]);
        }
      }
      const onRoad = typeof bus.shapeKey === 'string' && Number.isFinite(bus.shapePos);
      const reportedAt = Date.parse(bus.updatedAt) / 1000;
      const dueAt = Date.parse(bus.nextStop?.arrivalTime ?? '') / 1000;
      const report: BusReport = {
        lng: bus.lng,
        lat: bus.lat,
        bearing,
        bearingIsMeasured,
        speedMps: bus.speedMps,
        reportedAt,
        // Both on the clock the bus is animated by.
        madeAt: now - Math.max(0, epoch - reportedAt),
        nextStop:
          bus.nextStop && Number.isFinite(dueAt)
            ? { at: [bus.nextStop.lng, bus.nextStop.lat], dueAt: now + dueAt - epoch }
            : null,
        shapeKey: onRoad ? bus.shapeKey! : null,
        shapePos: onRoad ? bus.shapePos! : null,
      };
      if (report.shapeKey && bus.id === selectedBusId) this.shapes.request(report.shapeKey, true);
      const path = this.shapes.get(report.shapeKey);
      const reportKey = [bus.updatedAt, bus.lng, bus.lat, bus.bearing, bus.shapeKey].join('|');
      const stopKey = [bus.nextStop?.stopId, bus.nextStop?.arrivalTime].join('|');
      const state = this.states.get(bus.id);

      if (!state) {
        this.states.set(bus.id, {
          ...createBusMotion(report, path, now),
          id: bus.id,
          reportKey,
          stopKey,
          presence: 0,
          leaving: false,
        });
        continue;
      }

      state.leaving = false;
      // The same report again (another bus was selected, say) must not restart the glide.
      if (state.reportKey === reportKey) {
        if (state.stopKey !== stopKey) retimeBus(state, report.nextStop, now);
        state.stopKey = stopKey;
        continue;
      }
      state.reportKey = reportKey;
      state.stopKey = stopKey;
      applyBusReport(state, report, path, now);
    }

    for (const state of this.states.values()) {
      if (!seen.has(state.id)) state.leaving = true;
    }
    // A bus selected between reports still needs its road.
    const selectedShape = selectedBusId ? this.states.get(selectedBusId)?.shapeKey : null;
    if (selectedShape) this.shapes.request(selectedShape, true);
    this.wake();
  }

  /** A road path arrived: buses that were waiting for it move onto it. */
  private onShapeLoaded(key: string, path: BusPath): void {
    const now = performance.now() / 1000;
    for (const state of this.states.values()) {
      if (state.shapeKey === key) attachBusPath(state, path, now);
    }
    this.wake();
  }

  // --- Queries ------------------------------------------------------------------------------

  getInterpolatedBusPosition(busId: string): InterpolatedBusPosition | null {
    const state = this.states.get(busId);
    if (!this.map || !this.showBuses || !state || state.leaving) return null;
    return { lng: state.lng, lat: state.lat, bearing: state.bearing };
  }

  /**
   * The road from a bus to a stop ahead of it, starting at the bus. null when the bus is not
   * following a road, or the stop is not on the road ahead.
   */
  getBusRouteToStop(busId: string, stop: LngLatTuple): LngLatTuple[] | null {
    const state = this.states.get(busId);
    if (!this.map || !this.showBuses || !state || state.leaving) return null;
    return busRouteToStop(state, stop);
  }

  /** Nearest visible bus within ~24px of a screen point, with its distance in pixels. */
  pickBus(map: MapLibreMap, x: number, y: number): { id: string; distance: number } | null {
    if (!this.showBuses) return null;
    const reach = this.currentScale(map).length * 0.4;
    let best: { id: string; distance: number } | null = null;

    for (const state of this.states.values()) {
      if (state.presence < 0.5 || state.leaving) continue;
      const back = offsetLngLat(state.lng, state.lat, state.bearing, -reach);
      const front = offsetLngLat(state.lng, state.lat, state.bearing, reach);
      if (!this.isInFrontOfCamera(back) || !this.isInFrontOfCamera(front)) continue;
      const a = map.project(back);
      const b = map.project(front);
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

  pickBusAtScreenPoint(map: MapLibreMap, x: number, y: number): string | null {
    return this.pickBus(map, x, y)?.id ?? null;
  }

  /** At steep pitch, `map.project` mirrors points behind the camera back onto the screen. */
  private isInFrontOfCamera(point: LngLatTuple): boolean {
    const e = this.viewProjection.elements;
    const { x, y } = MercatorCoordinate.fromLngLat(point);
    return e[3] * x + e[7] * y + e[15] > 0;
  }

  private currentScale(map: MapLibreMap): BusScale {
    return busScaleAt(map.getZoom(), map.getCenter().lat);
  }

  /** Checked live, because the camera can reach a parked bus while the loop sleeps. */
  hasBusOnScreen(): boolean {
    const { map } = this;
    if (!map) return false;
    for (const state of this.states.values()) {
      if (state.presence > 0 && this.isOnScreen(map, state)) return true;
    }
    return false;
  }

  private hasVisibleBuses(): boolean {
    for (const state of this.states.values()) if (state.presence > 0) return true;
    return false;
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
      const shown = !state.leaving && this.showBuses;
      const wasDrawn = state.presence > 0;
      // An unseen bus, or one returning from a background tab, has no motion to preserve.
      if (dt > 2 || state.presence === 0) settleBus(state, now);
      else if (advanceBus(state, now, dt)) animating = true;

      state.presence = clamp(state.presence + (shown ? dt : -dt) / FADE_S, 0, 1);
      if (state.presence !== (shown ? 1 : 0)) animating = true;
      anyOnScreen ||= (wasDrawn || state.presence > 0) && this.isOnScreen(map, state);
      // The selection halo never stops pulsing.
      if (shown && state.id === this.selectedBusId) animating = true;
      if (state.leaving && state.presence === 0) this.states.delete(state.id);
    }

    // Everything is parked or hidden: sleep until `updateData` brings something new.
    if (animating) this.frameHandle = requestAnimationFrame(this.tick);
    if (anyOnScreen || this.wasOnScreen) this.pacer.repaint();
    this.wasOnScreen = anyOnScreen;
    this.options.onFrame?.(dt);
  };

  private isOnScreen(map: MapLibreMap, { lng, lat }: BusState): boolean {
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
      this.gpu = new BusScene(renderer);
    } catch (error) {
      console.error('3D buses need WebGL 2 and are unavailable.', error);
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
    this.states.clear();
    this.shapes.cancelQueued();
  }

  render(
    _gl: WebGLRenderingContext | WebGL2RenderingContext,
    args: CustomRenderMethodInput,
  ): void {
    const { map, gpu } = this;
    if (!map) return;
    this.viewProjection.fromArray(Array.from(args.defaultProjectionData.mainMatrix));
    if (!gpu || !this.hasVisibleBuses()) return;

    const { renderer, camera, scene } = gpu;
    const canvas = map.getCanvas();
    if (canvas.width !== this.viewportWidth || canvas.height !== this.viewportHeight) {
      // MapLibre owns the canvas size. Only the viewport follows it; setSize would clear the map.
      this.viewportWidth = canvas.width;
      this.viewportHeight = canvas.height;
      renderer.setViewport(0, 0, canvas.width, canvas.height);
    }

    // Work in meters (x east, y north, z up) around the map center, so the 32-bit values sent
    // to the GPU stay small and buses do not jitter at street level.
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

    this.fillInstances(
      gpu,
      this.currentScale(map),
      origin,
      unitsPerMeter,
      map.getZoom() >= FOLLOW_ROADS_ZOOM,
    );

    renderer.resetState();
    renderer.render(scene, camera);
  }

  private fillInstances(
    gpu: BusScene,
    scale: BusScale,
    origin: MercatorCoordinate,
    unitsPerMeter: number,
    followRoads: boolean,
  ): void {
    const seconds = performance.now() / 1000;
    const place = (
      pose: InterpolatedBusPosition,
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

    gpu.batches.forEach((batch) => batch.begin());

    const clipTest = new THREE.Vector4();
    const mvp = new THREE.Matrix4().multiplyMatrices(
      gpu.camera.projectionMatrix,
      gpu.camera.matrixWorldInverse,
    );

    for (const state of this.states.values()) {
      if (state.presence <= 0) continue;
      // Frustum-cull off-screen buses (always keep selected bus) to slash GPU vertex load while zoomed in.
      if (state.id !== this.selectedBusId) {
        const pt = MercatorCoordinate.fromLngLat([state.lng, state.lat]);
        clipTest
          .set((pt.x - origin.x) / unitsPerMeter, (origin.y - pt.y) / unitsPerMeter, 0, 1)
          .applyMatrix4(mvp);
        const w = clipTest.w;
        if (w <= 0 || Math.abs(clipTest.x) > w * 1.18 || Math.abs(clipTest.y) > w * 1.18) {
          continue;
        }
      }
      if (followRoads && state.shapeKey) this.shapes.request(state.shapeKey);
      // Ease-out, so buses settle into size instead of popping.
      const presence = 1 - (1 - state.presence) ** 3;
      const width = scale.width * presence;
      const length = scale.length * presence;

      gpu.groundGlow.push(place(state, 0, width * 1.9, length * 0.85, 1));
      const bus = place(state, 0.1, width, length, width * HEIGHT_TO_WIDTH);
      for (const part of gpu.parts) part.push(bus);

      if (state.id !== this.selectedBusId) continue;

      const minRadius = MIN_HALO_RADIUS_PX * scale.metersPerPixel;
      const radius = Math.max(scale.length * 0.72, minRadius) * presence;
      const breathe = radius * (1 + Math.sin(seconds * 2.6) * 0.04);
      gpu.halos.push(
        place(state, 0.05, breathe, breathe, 1),
        this.color.copy(CYAN).lerp(WHITE, 0.25),
      );

      // A second ring expands and fades: with additive blending, darker means more transparent.
      const pulse = (seconds % 2) / 2;
      const pulseRadius = radius * (1 + pulse * 0.6);
      gpu.halos.push(
        place(state, 0.05, pulseRadius, pulseRadius, 1),
        this.color.copy(CYAN).multiplyScalar((1 - pulse) ** 2),
      );
    }

    gpu.batches.forEach((batch) => batch.end());
  }
}

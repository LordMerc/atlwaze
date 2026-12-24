import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  MercatorCoordinate,
  type CustomLayerInterface,
  type CustomRenderMethodInput,
  type ExpressionSpecification,
  type FilterSpecification,
  type Map as MapLibreMap,
} from 'maplibre-gl';

export const LANDMARK_LAYER_ID = 'atl-landmarks-3d';

export type LandmarkId =
  | 'mercedes-benz-stadium'
  | 'bank-of-america-plaza'
  | 'westin-peachtree-plaza'
  | 'skyview-atlanta'
  | 'king-tower'
  | 'queen-tower'
  | 'hartsfield-jackson-atc';

export interface AtlantaLandmark {
  id: LandmarkId;
  name: string;
  subtitle: string;
  lng: number;
  lat: number;
  heightMeters: number;
  /** Radius of ground the model occupies, measured from its center. */
  radiusMeters: number;
}

/** Positions are OpenStreetMap footprint centers, so each model replaces its basemap building. */
export const ATLANTA_LANDMARKS: readonly AtlantaLandmark[] = [
  {
    id: 'mercedes-benz-stadium',
    name: 'Mercedes-Benz Stadium',
    subtitle: 'Home of the Falcons and Atlanta United',
    lng: -84.40085,
    lat: 33.75542,
    heightMeters: 93,
    radiusMeters: 130,
  },
  {
    id: 'bank-of-america-plaza',
    name: 'Bank of America Plaza',
    subtitle: 'Tallest building in Atlanta',
    lng: -84.38614,
    lat: 33.77086,
    heightMeters: 312,
    radiusMeters: 40,
  },
  {
    id: 'westin-peachtree-plaza',
    name: 'Westin Peachtree Plaza',
    subtitle: '73-story glass cylinder and The Sun Dial',
    lng: -84.38857,
    lat: 33.75943,
    heightMeters: 220,
    radiusMeters: 38,
  },
  {
    id: 'skyview-atlanta',
    name: 'SkyView Atlanta',
    subtitle: 'Ferris wheel at Centennial Olympic Park',
    lng: -84.39185,
    lat: 33.75883,
    heightMeters: 61,
    radiusMeters: 30,
  },
  {
    id: 'king-tower',
    name: 'King Tower',
    subtitle: 'Concourse at Perimeter Center',
    lng: -84.35456,
    lat: 33.91703,
    heightMeters: 174,
    radiusMeters: 30,
  },
  {
    id: 'queen-tower',
    name: 'Queen Tower',
    subtitle: 'Concourse at Perimeter Center',
    lng: -84.35582,
    lat: 33.91705,
    heightMeters: 169,
    radiusMeters: 30,
  },
  {
    id: 'hartsfield-jackson-atc',
    name: 'Hartsfield-Jackson ATC Tower',
    subtitle: 'Tallest control tower in North America',
    lng: -84.42169,
    lat: 33.64171,
    heightMeters: 121,
    radiusMeters: 22,
  },
];

/**
 * Drops basemap buildings standing where a landmark is modelled. Combine it with the extrusion
 * layer's own filter while landmarks are shown, or the plain blocks poke through the models.
 */
export const LANDMARK_BUILDING_FILTER: FilterSpecification = [
  'all',
  ...ATLANTA_LANDMARKS.map(
    ({ lng, lat }): ExpressionSpecification => [
      '>',
      ['distance', { type: 'Point', coordinates: [lng, lat] }],
      8,
    ],
  ),
];

export interface LandmarkLayer3DOptions {
  /** Initial visibility; defaults to true. */
  visible?: boolean;
}

/** Below this zoom even the stadium is only a few pixels wide. */
const MIN_ZOOM = 10;
/** Below this zoom the animation is too small to see, so it does not keep the map repainting. */
const MIN_ANIMATED_ZOOM = 12;
const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 0, 1);
const FORWARD = new THREE.Vector3(0, 1, 0);

// --- Geometry kit -----------------------------------------------------------------------------
// Models are built in meters: x = east, y = north, z = up, origin at the ground center.
// Rings run counter-clockwise seen from above, so lofted walls face outwards.

type Vec3 = [number, number, number];
type Color = THREE.ColorRepresentation;
type Surface = 'metal' | 'glow' | 'facade' | 'pulse';

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
const mix3 = (a: Vec3, b: Vec3, t: number): Vec3 => [
  mix(a[0], b[0], t),
  mix(a[1], b[1], t),
  mix(a[2], b[2], t),
];

/** Collects painted geometry and merges it into one mesh per surface. */
class ModelKit {
  private readonly parts: Record<Surface, THREE.BufferGeometry[]> = {
    metal: [],
    glow: [],
    facade: [],
    pulse: [],
  };

  add(surface: Surface, geometry: THREE.BufferGeometry, color: Color): void {
    const flat = geometry.index ? geometry.toNonIndexed() : geometry;
    if (flat !== geometry) geometry.dispose();
    const c = new THREE.Color(color);
    const { count } = flat.getAttribute('position');
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) c.toArray(colors, i * 3);
    flat.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.parts[surface].push(flat);
  }

  /** Flat convex polygon, counter-clockwise seen from its front. */
  polygon(surface: Surface, points: Vec3[], color: Color): void {
    const positions: number[] = [];
    for (let i = 1; i < points.length - 1; i++) {
      positions.push(...points[0], ...points[i], ...points[i + 1]);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute(
      'uv',
      new THREE.Float32BufferAttribute(new Float32Array((positions.length / 3) * 2), 2),
    );
    geometry.computeVertexNormals();
    this.add(surface, geometry, color);
  }

  box(surface: Surface, size: Vec3, center: Vec3, color: Color): void {
    this.add(surface, new THREE.BoxGeometry(...size).translate(...center), color);
  }

  /** Square bar between two points. */
  beam(surface: Surface, from: Vec3, to: Vec3, width: number, color: Color): void {
    const start = new THREE.Vector3(...from);
    const direction = new THREE.Vector3(...to).sub(start);
    const length = direction.length();
    if (length === 0) return;
    const geometry = new THREE.BoxGeometry(width, length, width)
      .translate(0, length / 2, 0)
      .applyQuaternion(
        new THREE.Quaternion().setFromUnitVectors(FORWARD, direction.divideScalar(length)),
      )
      .translate(...from);
    this.add(surface, geometry, color);
  }

  /** Bars joining every point of a closed ring. */
  hoop(surface: Surface, ring: Vec3[], width: number, color: Color): void {
    ring.forEach((point, i) =>
      this.beam(surface, point, ring[(i + 1) % ring.length], width, color),
    );
  }

  /**
   * Skins a stack of rings that share a point count. UVs are in meters (distance around, height)
   * so window textures keep their real size on every tower.
   */
  loft(
    surface: Surface,
    rings: Vec3[][],
    color: Color,
    { smooth = false, cap = false }: { smooth?: boolean; cap?: boolean } = {},
  ): void {
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const count = rings[0].length;
    for (let level = 1; level < rings.length; level++) {
      const lower = rings[level - 1];
      const upper = rings[level];
      let around = 0;
      for (let i = 0; i < count; i++) {
        const j = (i + 1) % count;
        const span = Math.hypot(rings[0][j][0] - rings[0][i][0], rings[0][j][1] - rings[0][i][1]);
        const corners: [Vec3, number][] = [
          [lower[i], around],
          [lower[j], around + span],
          [upper[j], around + span],
          [lower[i], around],
          [upper[j], around + span],
          [upper[i], around],
        ];
        for (const [point, u] of corners) {
          positions.push(...point);
          uvs.push(u, point[2]);
          const radius = Math.hypot(point[0], point[1]) || 1;
          normals.push(point[0] / radius, point[1] / radius, 0);
        }
        around += span;
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    if (!smooth) geometry.computeVertexNormals();
    this.add(surface, geometry, color);

    if (cap) {
      const top = rings[rings.length - 1];
      const middle: Vec3 = [0, 0, top[0][2]];
      top.forEach((point, i) =>
        this.polygon(
          surface === 'facade' ? 'metal' : surface,
          [middle, point, top[(i + 1) % count]],
          color,
        ),
      );
    }
  }

  build(materials: Partial<Record<Surface, THREE.Material>>): THREE.Group {
    const group = new THREE.Group();
    for (const surface of Object.keys(this.parts) as Surface[]) {
      const parts = this.parts[surface];
      const material = materials[surface];
      if (parts.length > 0 && material) {
        group.add(new THREE.Mesh(mergeGeometries(parts), material));
      }
      parts.forEach((part) => part.dispose());
      parts.length = 0;
    }
    return group;
  }
}

function circle(radius: number, z: number, segments = 48): Vec3[] {
  return Array.from({ length: segments }, (_, i): Vec3 => {
    const angle = (i / segments) * TAU;
    return [Math.cos(angle) * radius, Math.sin(angle) * radius, z];
  });
}

function square(half: number, z: number): Vec3[] {
  return [
    [half, -half, z],
    [half, half, z],
    [-half, half, z],
    [-half, -half, z],
  ];
}

/** Square with its corners cut away: chamfered, or notched into a stepped re-entrant corner. */
function cutSquare(half: number, cut: number, z: number, notched = false): Vec3[] {
  const inner = half - cut;
  const corners: [sx: number, sy: number][] = [
    [1, 1],
    [-1, 1],
    [-1, -1],
    [1, -1],
  ];
  return corners.flatMap(([sx, sy]): Vec3[] => {
    const onX: Vec3 = [sx * half, sy * inner, z];
    const onY: Vec3 = [sx * inner, sy * half, z];
    const notch: Vec3[] = notched ? [[sx * inner, sy * inner, z]] : [];
    return sx === sy ? [onX, ...notch, onY] : [onY, ...notch, onX];
  });
}

/** Disc in the XY plane, white at the center and fading to black (nothing, when additive). */
function createAuraGeometry(segments = 40): THREE.BufferGeometry {
  // Colors are linear light, so the falloff has to be steep to look soft once encoded to sRGB.
  const stops = [0, 0.06, 0.13, 0.22, 0.33, 0.46, 0.6, 0.75, 0.88, 1].map(
    (radius): [radius: number, value: number] => [radius, (1 - radius) ** 3.6],
  );
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  for (const [radius, value] of stops) {
    for (let i = 0; i < segments; i++) {
      const angle = (i / segments) * TAU;
      positions.push(Math.cos(angle) * radius, Math.sin(angle) * radius, 0);
      colors.push(value, value, value);
    }
  }
  for (let ring = 1; ring < stops.length; ring++) {
    for (let i = 0; i < segments; i++) {
      const j = (i + 1) % segments;
      const inner = (ring - 1) * segments;
      const outer = ring * segments;
      indices.push(inner + i, outer + i, outer + j, inner + i, outer + j, inner + j);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  return geometry;
}

// --- Materials --------------------------------------------------------------------------------

const WINDOW_COLUMNS = 16;
const WINDOW_FLOORS = 32;
const WINDOW_PITCH_M = 2.6;
const FLOOR_HEIGHT_M = 4;

/** Tiling office windows: some floors busy, some dark. Seeded, so towers look the same each load. */
function createWindowTexture(): THREE.DataTexture {
  const cell = 8;
  const width = WINDOW_COLUMNS * cell;
  const height = WINDOW_FLOORS * cell;
  const data = new Uint8Array(width * height * 4);
  let seed = 1996;
  const random = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  for (let floor = 0; floor < WINDOW_FLOORS; floor++) {
    const occupancy = 0.18 + random() * 0.5;
    for (let column = 0; column < WINDOW_COLUMNS; column++) {
      const level = random() < occupancy ? 0.45 + random() * 0.55 : 0.08 + random() * 0.08;
      const warmth = 0.78 + random() * 0.22;
      for (let y = 0; y < cell; y++) {
        for (let x = 0; x < cell; x++) {
          const glass = x >= 1 && x < 7 && y >= 2 && y < 7;
          const value = glass ? level * 255 : 0;
          const i = ((floor * cell + y) * width + column * cell + x) * 4;
          data[i] = value;
          data[i + 1] = value * mix(warmth, 1, 0.5);
          data[i + 2] = value * warmth;
          data[i + 3] = 255;
        }
      }
    }
  }
  const texture = new THREE.DataTexture(data, width, height);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1 / (WINDOW_COLUMNS * WINDOW_PITCH_M), 1 / (WINDOW_FLOORS * FLOOR_HEIGHT_M));
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 8;
  texture.needsUpdate = true;
  return texture;
}

/** Materials and geometry shared by every landmark. */
class LandmarkAssets {
  readonly auraGeometry = createAuraGeometry();
  readonly windows = createWindowTexture();
  /** Double-sided because lattices, roof petals and the stadium bowl are seen from both sides. */
  readonly metal = new THREE.MeshStandardMaterial({
    vertexColors: true,
    metalness: 0.35,
    roughness: 0.52,
    side: THREE.DoubleSide,
  });
  readonly glow = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });

  facade(windowColor: Color, intensity: number, metalness = 0.5): THREE.MeshStandardMaterial {
    return new THREE.MeshStandardMaterial({
      vertexColors: true,
      metalness,
      roughness: 0.3,
      emissive: windowColor,
      emissiveIntensity: intensity,
      emissiveMap: this.windows,
    });
  }

  dispose(): void {
    this.auraGeometry.dispose();
    this.windows.dispose();
    this.metal.dispose();
    this.glow.dispose();
  }
}

// --- Models -----------------------------------------------------------------------------------

type AuraMesh = THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;

/** One placed landmark: an oriented body, plus soft glows that always face the viewer. */
class LandmarkModel {
  readonly root = new THREE.Group();
  readonly auras: AuraMesh[] = [];
  /** Set only on models that move; receives seconds. */
  animate: ((seconds: number) => void) | null = null;

  constructor(
    private readonly assets: LandmarkAssets,
    readonly body: THREE.Group,
    /** Clockwise from north, as on a compass. */
    bearing = 0,
  ) {
    body.rotation.z = -bearing * DEG;
    this.root.add(body);
  }

  aura(color: Color, opacity: number, radius: number, z: number): AuraMesh {
    const mesh = new THREE.Mesh(
      this.assets.auraGeometry,
      new THREE.MeshBasicMaterial({
        color,
        opacity,
        vertexColors: true,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    mesh.position.z = z;
    mesh.scale.setScalar(radius);
    this.auras.push(mesh);
    this.root.add(mesh);
    return mesh;
  }

  dispose(): void {
    const { assets } = this;
    this.root.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      if (object instanceof THREE.InstancedMesh) object.dispose();
      if (object.geometry !== assets.auraGeometry) object.geometry.dispose();
      const material = object.material as THREE.Material;
      if (material !== assets.metal && material !== assets.glow) material.dispose();
    });
    this.root.removeFromParent();
  }
}

/** Gentle 0..1 oscillation. */
const breathe = (seconds: number, period: number): number =>
  0.5 + 0.5 * Math.sin((seconds / period) * TAU);

function buildStadium(assets: LandmarkAssets): LandmarkModel {
  const kit = new ModelKit();
  const PETALS = 8;
  const SECTOR = TAU / PETALS;

  /** Rounded-rectangle outline, 240 m by 200 m once the prows are included. */
  const outline = (angle: number, scale: number, z: number): Vec3 => {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const radius = (Math.abs(c / 114) ** 3 + Math.abs(s / 95) ** 3) ** (-1 / 3) * scale;
    return [c * radius, s * radius, z];
  };
  const oculus = (angle: number, scale: number, z: number): Vec3 => [
    Math.cos(angle) * 37 * scale,
    Math.sin(angle) * 32 * scale,
    z,
  ];
  /** Outline whose sector centers push out further than the seams, giving the faceted plan. */
  const tier = (seam: number, prow: number, seamZ: number, prowZ = seamZ): Vec3[] =>
    Array.from({ length: PETALS * 2 }, (_, i) =>
      i % 2 === 0
        ? outline((i / 2 - 0.5) * SECTOR, seam, seamZ)
        : outline((i / 2 - 0.5) * SECTOR, prow, prowZ),
    );

  // Plinth, then a recessed concourse glowing behind its glass.
  kit.loft('metal', [tier(1, 1.03, 0), tier(0.99, 1.02, 5)], '#39424f', { cap: true });
  kit.loft('glow', [tier(0.93, 0.95, 5), tier(0.93, 0.95, 15)], '#a8582c');
  tier(0.935, 0.955, 5).forEach((from, i, ring) => {
    const to = ring[(i + 1) % ring.length];
    for (let k = 0; k < 7; k++) {
      const [x, y] = mix3(from, to, k / 7);
      kit.box('metal', [1.3, 1.3, 10], [x, y, 10], '#2a313c');
    }
  });

  // Leaning steel wings, sliced into strips so the light slits follow the facets.
  const foot = tier(0.95, 0.98, 15);
  const crest = tier(1, 1.05, 56, 70);
  const STRIPS = 11;
  for (let i = 0; i < foot.length; i++) {
    const j = (i + 1) % foot.length;
    const risingToProw = i % 2 === 0;
    const windowToTheCity = i < 2; // The glazed end faces downtown, to the east.
    kit.polygon('metal', [foot[i], foot[j], crest[j]], risingToProw ? '#8b97a8' : '#6f7b8c');
    kit.polygon('metal', [foot[i], crest[j], crest[i]], risingToProw ? '#a3afbf' : '#7f8b9c');

    for (let k = 0; k < STRIPS; k++) {
      const toProw = risingToProw ? (k + 0.5) / STRIPS : 1 - (k + 0.5) / STRIPS;
      const low = windowToTheCity ? 0.04 : 0.07 + 0.38 * (1 - toProw);
      const high = windowToTheCity ? 0.95 : 0.5 + 0.42 * toProw;
      const half = windowToTheCity ? 0.4 : 0.17;
      const [a, b] = [(k + 0.5 - half) / STRIPS, (k + 0.5 + half) / STRIPS];
      const at = (u: number, v: number): Vec3 => {
        const [x, y, z] = mix3(mix3(foot[i], foot[j], u), mix3(crest[i], crest[j], u), v);
        return [x * 1.012, y * 1.012, z];
      };
      const color = windowToTheCity
        ? ['#ffb066', '#e8894a', '#ffc98a'][k % 3]
        : ['#ff3b30', '#fff0dc', '#ff5a3c'][k % 3];
      const panes = windowToTheCity ? 5 : 1;
      for (let p = 0; p < panes; p++) {
        const v0 = mix(low, high, p / panes);
        const v1 = mix(low, high, (p + (panes > 1 ? 0.86 : 1)) / panes);
        kit.polygon('glow', [at(a, v0), at(b, v0), at(b, v1), at(a, v1)], color);
      }
    }
  }
  kit.hoop('glow', crest, 1.1, '#ff8a5c');

  // Eight folded petals. The inner edge is turned relative to the outer one, so the valleys
  // between petals spiral into the oculus like a camera aperture.
  const TWIST = SECTOR * 0.62;
  for (let k = 0; k < PETALS; k++) {
    const start = (k - 0.5) * SECTOR;
    const end = start + SECTOR;
    const seam0 = crest[k * 2];
    const prow = crest[k * 2 + 1];
    const seam1 = crest[(k * 2 + 2) % crest.length];
    const tip0 = oculus(start + TWIST, 1, 89);
    const tip1 = oculus(end + TWIST, 1, 89);
    const peak = outline(start + SECTOR * 0.74, 0.62, 92);
    kit.polygon('metal', [seam0, prow, peak], '#8d98a8');
    kit.polygon('metal', [prow, seam1, peak], '#6c7789');
    kit.polygon('metal', [seam1, tip1, peak], '#4f596a');
    kit.polygon('metal', [tip1, tip0, peak], '#98a3b3');
    kit.polygon('metal', [tip0, seam0, peak], '#7b8697');
    // Standing seams fan out from each fold's peak.
    for (const [from, to] of [
      [seam0, prow],
      [prow, seam1],
      [tip0, seam0],
    ]) {
      for (let rib = 1; rib < 6; rib++) {
        kit.beam('metal', mix3(from, to, rib / 6), peak, 0.45, '#c2ccd9');
      }
    }
    kit.beam('glow', [seam0[0], seam0[1], seam0[2] + 0.4], tip0, 1.1, '#ffd9b8');
    kit.beam('metal', prow, peak, 1.1, '#eef3f8');
    kit.beam('metal', peak, tip0, 1, '#eef3f8');
    kit.beam('metal', peak, tip1, 0.8, '#eef3f8');
    // Translucent panel at the blade's tip, lit from the bowl below.
    const heart = mix3(mix3(tip0, tip1, 0.5), peak, 0.36);
    const pane = [tip0, tip1, peak].map((point): Vec3 => {
      const [x, y, z] = mix3(heart, point, 0.72);
      return [x, y, z + 0.5];
    });
    kit.polygon('pulse', pane, '#a8261f');
    // Lip of the oculus.
    kit.beam('pulse', tip0, tip1, 1.7, '#ff4a33');
    kit.polygon(
      'metal',
      [tip0, tip1, oculus(end + TWIST, 1.04, 81), oculus(start + TWIST, 1.04, 81)],
      '#252b35',
    );
  }

  // Halo board, hanging just below the opening.
  const ellipse = (scale: number, z: number): Vec3[] =>
    Array.from({ length: 48 }, (_, i) => oculus((i / 48) * TAU, scale, z));
  kit.loft('pulse', [ellipse(1.2, 65), ellipse(1.2, 68)], '#ffae42');
  kit.loft('pulse', [ellipse(1.2, 68), ellipse(1.2, 76)], '#e3142b');
  kit.loft('pulse', [ellipse(1.2, 76), ellipse(1.2, 78.5)], '#ffae42');

  // Seating bowl and pitch, seen through the opening.
  kit.loft('metal', [ellipse(1.75, 3), ellipse(2.15, 24), ellipse(2.3, 30)], '#8f1d2a');
  kit.loft('glow', [ellipse(2.3, 30), ellipse(2.3, 32.5)], '#ffb27a');
  kit.loft('metal', [ellipse(2.35, 34), ellipse(2.7, 58)], '#6d1722');
  kit.box('glow', [118, 62, 0.6], [0, 0, 5.4], '#1b6b38');
  for (let yard = -5; yard <= 5; yard++) {
    kit.box('glow', [0.7, 49, 0.3], [yard * 9.14, 0, 5.9], '#b9d8bf');
  }
  kit.box('glow', [100, 0.7, 0.3], [0, 24.4, 5.9], '#b9d8bf');
  kit.box('glow', [100, 0.7, 0.3], [0, -24.4, 5.9], '#b9d8bf');

  const halo = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
  const model = new LandmarkModel(
    assets,
    kit.build({ metal: assets.metal, glow: assets.glow, pulse: halo }),
  );
  const bloom = model.aura('#ff3a24', 0.5, 110, 90);
  model.animate = (seconds) => {
    const pulse = breathe(seconds, 5);
    halo.color.setScalar(0.78 + 0.22 * pulse);
    bloom.material.opacity = 0.32 + 0.2 * pulse;
  };
  return model;
}

function buildBankOfAmericaPlaza(assets: LandmarkAssets): LandmarkModel {
  const kit = new ModelKit();
  const granite = '#4a3a3a';
  const amber = '#ffb347';
  const gold = '#ffc24d';

  kit.loft('metal', [cutSquare(29, 6, 0, true), cutSquare(29, 6, 9, true)], '#3a3032', {
    cap: true,
  });
  kit.hoop('glow', cutSquare(29.1, 6, 9, true), 0.7, '#c9803a');

  // Each setback: half width, base and top.
  const tiers: [half: number, bottom: number, top: number][] = [
    [23.5, 9, 218],
    [20.5, 218, 229],
    [17.5, 229, 239],
    [14.5, 239, 248],
  ];
  tiers.forEach(([half, bottom, top], level) => {
    const notch = half * 0.24;
    kit.loft(
      'facade',
      [cutSquare(half, notch, bottom, true), cutSquare(half, notch, top, true)],
      granite,
      { cap: true },
    );
    // Granite piers run the full height; the re-entrant corners carry the amber light.
    const flat = half - notch;
    for (let i = 0; i <= 4; i++) {
      const across = mix(-flat, flat, i / 4);
      for (const side of [-1, 1]) {
        const size = top - bottom + 1.5;
        const z = bottom + size / 2;
        kit.box('metal', [1.1, 1.1, size], [across, side * half, z], '#6b5350');
        kit.box('metal', [1.1, 1.1, size], [side * half, across, z], '#6b5350');
      }
    }
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        const from = level === 0 ? 120 : bottom;
        kit.box(
          'glow',
          [1.5, 1.5, top - from],
          [sx * (flat + 0.7), sy * (flat + 0.7), (from + top) / 2],
          amber,
        );
        if (level === 0) {
          kit.box(
            'glow',
            [0.8, 0.8, from - bottom],
            [sx * (flat + 0.5), sy * (flat + 0.5), (from + bottom) / 2],
            '#8a5524',
          );
        }
      }
    }
    kit.hoop('glow', cutSquare(half + 0.2, notch, top, true), 0.9, amber);
  });

  // Open-lattice pyramid over a glowing core, then the gilded spire.
  const [base, apex] = [248, 293];
  const LEVELS = 9;
  const ringAt = (t: number) => square(mix(13.2, 0.9, t), mix(base, apex, t));
  for (let i = 0; i < LEVELS; i++) {
    const lower = ringAt(i / LEVELS);
    const upper = ringAt((i + 1) / LEVELS);
    kit.hoop('glow', lower, 0.8, gold);
    for (let side = 0; side < 4; side++) {
      const next = (side + 1) % 4;
      kit.beam('glow', lower[side], upper[side], 1.3, '#ffd884');
      if (i > 5) continue;
      const middle = mix3(lower[side], lower[next], 0.5);
      kit.beam('glow', lower[side], mix3(upper[side], upper[next], 0.5), 0.5, '#e09a35');
      kit.beam('glow', middle, upper[side], 0.5, '#e09a35');
      kit.beam('glow', middle, upper[next], 0.5, '#e09a35');
    }
  }
  kit.loft('glow', [square(8, base), square(0.4, 284)], '#a35f1a');
  kit.beam('glow', [0, 0, apex - 1], [0, 0, 303], 1.7, '#ffe3a1');
  kit.beam('glow', [0, 0, 303], [0, 0, 312], 0.8, '#fff2cf');

  const model = new LandmarkModel(
    assets,
    kit.build({
      metal: assets.metal,
      glow: assets.glow,
      facade: assets.facade('#ffcf96', 0.5, 0.35),
    }),
    45, // The tower stands diagonally on the Midtown street grid.
  );
  model.aura('#ff9d2e', 0.42, 62, 268);
  return model;
}

function buildWestin(assets: LandmarkAssets): LandmarkModel {
  const kit = new ModelKit();
  const R = 18;

  kit.loft('facade', [cutSquare(28, 3, 0), cutSquare(28, 3, 20)], '#3a4454', { cap: true });
  kit.hoop('glow', cutSquare(28.1, 3, 20), 0.6, '#c99a5e');
  kit.loft('metal', [circle(21, 20), circle(21, 25)], '#4d5a6e', { smooth: true, cap: true });

  // Dark glass shaft with faint mechanical floors.
  kit.loft('facade', [circle(R, 25), circle(R, 201)], '#27405c', { smooth: true });
  for (const z of [27, 84, 143, 199]) {
    kit.loft('metal', [circle(R + 0.25, z), circle(R + 0.25, z + 2.2)], '#6d819b', {
      smooth: true,
    });
  }

  // The Sun Dial: overhanging restaurant drum between two rings of light.
  kit.loft('metal', [circle(R, 201), circle(20.4, 204)], '#7b8da5', { cap: true });
  kit.loft('glow', [circle(20.4, 204), circle(20.4, 205.6)], '#fff0cf');
  kit.loft('glow', [circle(19.6, 205.6), circle(19.6, 211)], '#ffab4d');
  circle(19.8, 208.3, 32).forEach((point) =>
    kit.box('metal', [0.7, 0.7, 5.6], point, '#223044'),
  );
  kit.loft('glow', [circle(20.4, 211), circle(20.4, 212.4)], '#fff0cf');
  kit.loft('metal', [circle(20.4, 212.4), circle(17.5, 215)], '#5a6b82', { cap: true });
  kit.loft('metal', [circle(9, 215), circle(8.5, 220)], '#6d7f97', { smooth: true, cap: true });

  // Exterior elevator shaft: glass tube with a bright spine, taller than the restaurant.
  const shaft = (radius: number, z: number): Vec3[] =>
    circle(radius, z, 20).map(([x, y]): Vec3 => [x, y - R - 2.4, z]);
  kit.loft('metal', [shaft(3.9, 0), shaft(3.9, 217)], '#53708f');
  kit.polygon('metal', shaft(3.9, 217), '#8fa5bf');
  for (const x of [-1.9, 1.9]) {
    kit.box('glow', [1, 0.8, 194], [x, -R - 2.4 - 3.4, 118], '#cfe9ff');
  }
  for (let z = 24; z < 216; z += 12) kit.hoop('metal', shaft(4.1, z), 0.6, '#a9bdd4');
  kit.box('glow', [3, 1, 4.5], [0, -R - 2.4 - 3.8, 152], '#ffd089');
  kit.box('glow', [3, 1, 4.5], [0, -R - 2.4 - 3.8, 71], '#ffd089');

  const model = new LandmarkModel(
    assets,
    kit.build({
      metal: assets.metal,
      glow: assets.glow,
      facade: assets.facade('#ffdcae', 0.36, 0.6),
    }),
    -40, // Shaft on the southeast face.
  );
  model.aura('#ffae52', 0.36, 48, 208);
  return model;
}

function buildSkyView(assets: LandmarkAssets): LandmarkModel {
  const GONDOLAS = 42;
  const HUB_Z = 32.5;
  const R = 26;
  const SECONDS_PER_TURN = 75;

  // The wheel stands in the local XZ plane and turns about Y.
  const rimPoint = (index: number, radius: number, y: number): Vec3 => {
    const angle = (index / GONDOLAS) * TAU;
    return [Math.cos(angle) * radius, y, Math.sin(angle) * radius];
  };

  const frame = new ModelKit();
  frame.box('metal', [44, 17, 1.6], [0, 0, 0.8], '#3a4556');
  frame.hoop(
    'glow',
    [
      [22, -8.5, 1.7],
      [22, 8.5, 1.7],
      [-22, 8.5, 1.7],
      [-22, -8.5, 1.7],
    ],
    0.5,
    '#6fb7ff',
  );
  for (const side of [-1, 1]) {
    const hub: Vec3 = [0, side * 3.6, HUB_Z];
    for (const x of [-15, 15]) {
      const foot: Vec3 = [x, side * 7.4, 1.6];
      frame.beam('metal', foot, hub, 1.5, '#e4ebf4');
      // LED strip along the outer face of the leg.
      const lift = side * 0.85;
      frame.beam(
        'glow',
        [foot[0], foot[1] + lift, foot[2]],
        [hub[0], hub[1] + lift, hub[2]],
        0.35,
        '#9fd0ff',
      );
    }
    frame.beam('metal', [-8.2, side * 5.7, 15.5], [8.2, side * 5.7, 15.5], 0.9, '#c7d2e0');
  }
  frame.beam('metal', [0, -4.6, HUB_Z], [0, 4.6, HUB_Z], 3.2, '#f2f6fb');

  const wheel = new ModelKit();
  for (const side of [-1, 1]) {
    const y = side * 1.7;
    for (let i = 0; i < GONDOLAS; i++) {
      wheel.beam('metal', rimPoint(i, R, y), rimPoint(i + 1, R, y), 0.7, '#e8eef6');
      wheel.beam('pulse', rimPoint(i, R - 1.3, y), rimPoint(i + 1, R - 1.3, y), 0.65, '#ffffff');
      wheel.beam('metal', rimPoint(i, R * 0.62, y), rimPoint(i + 1, R * 0.62, y), 0.3, '#aebccd');
      if (i % 2 === 0) {
        wheel.beam('metal', [0, side * 2.6, 0], rimPoint(i, R, y), 0.32, '#dfe7f1');
        wheel.beam('pulse', rimPoint(i, 3, y * 1.4), rimPoint(i, 12, y * 1.25), 0.3, '#7f93b5');
      }
    }
  }
  for (let i = 0; i < GONDOLAS; i++) {
    wheel.beam('metal', rimPoint(i, R, -1.7), rimPoint(i, R, 1.7), 0.35, '#c7d2e0');
  }

  const leds = new THREE.MeshBasicMaterial({ vertexColors: true });
  const materials = { metal: assets.metal, glow: assets.glow, pulse: leds };
  const body = frame.build(materials);
  const rotor = wheel.build(materials);
  rotor.position.z = HUB_Z;
  body.add(rotor);

  // Cabins hang level while the wheel turns, so they are placed separately from the rotor.
  const cabin = new ModelKit();
  cabin.box('metal', [2.1, 2.3, 0.9], [0, 0, -1.9], '#f4f7fb');
  cabin.box('metal', [2.2, 2.4, 0.35], [0, 0, -0.1], '#f4f7fb');
  cabin.box('glow', [1.9, 2.1, 1.3], [0, 0, -0.85], '#ffd9a0');
  const prototype = cabin.build(materials);
  const cabins = (prototype.children as THREE.Mesh[]).map((part) => {
    const mesh = new THREE.InstancedMesh(part.geometry, part.material, GONDOLAS);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    body.add(mesh);
    return mesh;
  });

  const model = new LandmarkModel(assets, body, 35); // Broad side to the park.
  const bloom = model.aura('#5aa8ff', 0.3, 46, HUB_Z);
  const matrix = new THREE.Matrix4();
  model.animate = (seconds) => {
    const turn = ((seconds % SECONDS_PER_TURN) / SECONDS_PER_TURN) * TAU;
    // Rotating about +Y takes +X towards -Z, hence the minus sign for the cabins.
    rotor.rotation.y = turn;
    for (let i = 0; i < GONDOLAS; i++) {
      const angle = (i / GONDOLAS) * TAU - turn;
      matrix.makeTranslation(Math.cos(angle) * R, 0, HUB_Z + Math.sin(angle) * R);
      cabins.forEach((mesh) => mesh.setMatrixAt(i, matrix));
    }
    cabins.forEach((mesh) => {
      mesh.instanceMatrix.needsUpdate = true;
    });
    // LEDs drift between ice blue and violet.
    leds.color.setHSL(mix(0.55, 0.76, breathe(seconds, 24)), 1, 0.68);
    bloom.material.color.copy(leds.color);
  };
  return model;
}

/** Shared shaft of the Concourse towers: chamfered, with bright piers and a stepped shoulder. */
function addConcourseShaft(kit: ModelKit, shoulder: number): void {
  const stone = '#8796ab';
  kit.loft('metal', [cutSquare(25, 7, 0), cutSquare(25, 7, 10)], '#5b6778', { cap: true });
  kit.loft('facade', [cutSquare(21, 7, 10), cutSquare(21, 7, shoulder)], '#41536b', {
    cap: true,
  });
  kit.loft('facade', [cutSquare(18, 6.5, shoulder), cutSquare(18, 6.5, shoulder + 9)], '#41536b', {
    cap: true,
  });
  const pier = (x: number, y: number, top: number) =>
    kit.box('metal', [1.5, 1.5, top - 10], [x, y, (top + 10) / 2], stone);
  for (const side of [-1, 1]) {
    for (const across of [-14, -4.7, 4.7, 14]) {
      pier(across, side * 21, shoulder + 2);
      pier(side * 21, across, shoulder + 2);
    }
  }
  kit.hoop('glow', cutSquare(21.2, 7, shoulder), 0.8, '#ffe9c4');
  kit.hoop('glow', cutSquare(18.2, 6.5, shoulder + 9), 0.8, '#ffe9c4');
}

function finishConcourseTower(
  assets: LandmarkAssets,
  kit: ModelKit,
  crownZ: number,
): LandmarkModel {
  const model = new LandmarkModel(
    assets,
    kit.build({
      metal: assets.metal,
      glow: assets.glow,
      facade: assets.facade('#ffe4bd', 0.5),
    }),
  );
  model.aura('#ffe2b0', 0.4, 46, crownZ);
  return model;
}

function buildKingTower(assets: LandmarkAssets): LandmarkModel {
  const kit = new ModelKit();
  const white = '#fff6e4';
  const dim = '#d9b98a';
  addConcourseShaft(kit, 136);

  // Square, flaring crown: crossed diagonals between posts that end in points.
  const [bottom, top] = [145, 163];
  const PER_SIDE = 4;
  const edge = (half: number, z: number): Vec3[] =>
    square(half, z).flatMap((corner, i, ring) =>
      Array.from({ length: PER_SIDE }, (_, k) => mix3(corner, ring[(i + 1) % 4], k / PER_SIDE)),
    );
  const lower = edge(14, bottom);
  const waist = edge(14.6, (bottom + top) / 2);
  const upper = edge(17.5, top);
  kit.hoop('glow', lower, 1, white);
  kit.hoop('glow', waist, 0.6, dim);
  kit.hoop('glow', upper, 1.1, white);
  for (let i = 0; i < lower.length; i++) {
    const j = (i + 1) % lower.length;
    const corner = i % PER_SIDE === 0;
    kit.beam('glow', lower[i], waist[i], corner ? 1.7 : 0.9, white);
    kit.beam('glow', waist[i], upper[i], corner ? 1.7 : 0.9, white);
    for (const [from, to] of [
      [lower, waist],
      [waist, upper],
    ]) {
      kit.beam('glow', from[i], to[j], 0.55, dim);
      kit.beam('glow', from[j], to[i], 0.55, dim);
    }
    // Battlements: tall at the corners, lower between them.
    const [x, y] = upper[i];
    const reach = corner ? 1.07 : 1.03;
    const tip: Vec3 = [x * reach, y * reach, top + (corner ? 9.5 : 5)];
    const previous = mix3(upper[(i + lower.length - 1) % lower.length], upper[i], 0.5);
    kit.beam('glow', previous, tip, 0.8, white);
    kit.beam('glow', mix3(upper[i], upper[j], 0.5), tip, 0.8, white);
  }
  // Lantern rising through the middle.
  kit.loft('metal', [square(8.5, bottom), square(8.5, 156)], '#7f8ca0', { cap: true });
  kit.loft('glow', [square(8.7, 151), square(8.7, 154)], '#ffcf8a');
  for (const corner of square(8.5, 156)) kit.beam('glow', corner, [0, 0, 170], 0.9, white);
  kit.beam('glow', [0, 0, 169], [0, 0, 174], 1, white);
  return finishConcourseTower(assets, kit, 158);
}

function buildQueenTower(assets: LandmarkAssets): LandmarkModel {
  const kit = new ModelKit();
  const white = '#fff6e4';
  const dim = '#d9b98a';
  addConcourseShaft(kit, 134);

  // Round crown: ribs curve outwards, joined by arches and capped with pearls.
  const RIBS = 16;
  const STEPS = 6;
  const [bottom, top] = [143, 161];
  const flare = (t: number) => 13.2 + 4.6 * t ** 2.2;
  const ring = (t: number) => circle(flare(t), mix(bottom, top, t));
  kit.hoop('glow', ring(0), 1, white);
  kit.hoop('glow', ring(0.5), 0.6, dim);
  kit.hoop('glow', ring(1), 1.1, white);
  for (let i = 0; i < RIBS; i++) {
    const point = (offset: number, t: number, lift = 0): Vec3 => {
      const angle = ((i + offset) / RIBS) * TAU;
      return [Math.cos(angle) * flare(t), Math.sin(angle) * flare(t), mix(bottom, top, t) + lift];
    };
    const arch = (t: number) => Math.sin(t * Math.PI) * 5;
    for (let s = 0; s < STEPS; s++) {
      const [t0, t1] = [s / STEPS, (s + 1) / STEPS];
      kit.beam('glow', point(0, t0), point(0, t1), 0.95, white);
      // Counter-wound helices weave the circular lattice.
      kit.beam('glow', point(t0, t0), point(t1, t1), 0.45, dim);
      kit.beam('glow', point(-t0, t0), point(-t1, t1), 0.45, dim);
      // Scalloped arches along the top edge.
      kit.beam('glow', point(t0, 1, arch(t0)), point(t1, 1, arch(t1)), 0.75, white);
    }
    const pearl = new THREE.OctahedronGeometry(1.1).translate(...point(0.5, 1, 5.9));
    kit.add('glow', pearl, white);
  }
  // Domed lantern.
  kit.loft('metal', [circle(8.5, bottom), circle(8.5, 153)], '#7f8ca0', {
    smooth: true,
    cap: true,
  });
  kit.loft('glow', [circle(8.7, 148.5), circle(8.7, 151.5)], '#ffcf8a');
  for (let i = 0; i < 10; i++) {
    const angle = (i / 10) * TAU;
    const dome = (t: number): Vec3 => [
      Math.cos(angle) * 8.5 * Math.cos((t * Math.PI) / 2),
      Math.sin(angle) * 8.5 * Math.cos((t * Math.PI) / 2),
      153 + 11 * Math.sin((t * Math.PI) / 2),
    ];
    for (let s = 0; s < 5; s++) kit.beam('glow', dome(s / 5), dome((s + 1) / 5), 0.7, white);
  }
  kit.beam('glow', [0, 0, 164], [0, 0, 169], 0.9, white);
  return finishConcourseTower(assets, kit, 155);
}

function buildControlTower(assets: LandmarkAssets): LandmarkModel {
  const kit = new ModelKit();

  kit.loft('facade', [cutSquare(17, 3, 0), cutSquare(17, 3, 11)], '#4b5768', { cap: true });
  kit.hoop('glow', cutSquare(17.1, 3, 11), 0.5, '#7fb4e8');

  // Tapered shaft flaring into the collar below the cab.
  kit.loft(
    'metal',
    [circle(7.6, 0), circle(6.2, 30), circle(5.3, 62), circle(5.1, 86), circle(6, 91)],
    '#a4afbe',
    { smooth: true },
  );
  kit.loft('metal', [circle(6, 91), circle(9.4, 97), circle(9.8, 101)], '#c3ccd8', { cap: true });
  for (let i = 0; i < 4; i++) {
    const angle = (i / 4 + 0.125) * TAU;
    const at = (radius: number, z: number): Vec3 => [
      Math.cos(angle) * radius,
      Math.sin(angle) * radius,
      z,
    ];
    const steps = [at(7.2, 12), at(6.3, 30), at(5.4, 62), at(5.2, 86), at(6.1, 91)];
    for (let s = 1; s < steps.length; s++) {
      kit.beam('glow', steps[s - 1], steps[s], 0.7, '#8fc4f5');
    }
  }
  kit.loft('glow', [circle(9.65, 97.6), circle(9.8, 99.2)], '#ffd08a');

  // Observation cab: outward-leaning glass, lit from within, under an overhanging roof.
  const CAB = 16;
  kit.loft('metal', [circle(10.2, 101, CAB), circle(10.2, 102.6, CAB)], '#5d6a7c', { cap: true });
  kit.loft('glow', [circle(9.6, 102.6, CAB), circle(11.4, 108.4, CAB)], '#ffb85c');
  const sill = circle(9.8, 102.6, CAB);
  circle(11.6, 108.4, CAB).forEach((head, i) => kit.beam('metal', sill[i], head, 0.45, '#1c2430'));
  kit.hoop('glow', circle(12.5, 109, CAB), 0.45, '#ffe6bd');
  kit.loft(
    'metal',
    [circle(11.4, 108.4, CAB), circle(12.6, 108.8, CAB), circle(12.2, 110.2, CAB)],
    '#d3dae4',
    { cap: true },
  );
  kit.loft('metal', [circle(4.2, 110.2), circle(3.6, 113)], '#8c98a9', { smooth: true, cap: true });
  kit.beam('metal', [0, 0, 113], [0, 0, 120], 0.6, '#d3dae4');
  for (const x of [-2.6, 2.6]) kit.beam('metal', [x, 0, 112], [x, 0, 116.5], 0.3, '#d3dae4');
  kit.add('pulse', new THREE.OctahedronGeometry(1, 1).translate(0, 0, 120), '#ffffff');

  const lamp = new THREE.MeshBasicMaterial({ vertexColors: true });
  const model = new LandmarkModel(
    assets,
    kit.build({
      metal: assets.metal,
      glow: assets.glow,
      facade: assets.facade('#ffe0b0', 0.8),
      pulse: lamp,
    }),
  );
  model.aura('#ffab4a', 0.3, 26, 105.5);
  const flare = model.aura('#ff2414', 0.8, 18, 120);
  model.animate = (seconds) => {
    // Sharpened sine: a slow swell and fade, like a real obstruction light.
    const pulse = breathe(seconds, 2.4) ** 3;
    lamp.color.setRGB(0.3 + 0.7 * pulse, 0.02 + 0.1 * pulse, 0.02 + 0.06 * pulse);
    flare.material.opacity = 0.08 + 0.85 * pulse;
  };
  return model;
}

const BUILDERS: Record<LandmarkId, (assets: LandmarkAssets) => LandmarkModel> = {
  'mercedes-benz-stadium': buildStadium,
  'bank-of-america-plaza': buildBankOfAmericaPlaza,
  'westin-peachtree-plaza': buildWestin,
  'skyview-atlanta': buildSkyView,
  'king-tower': buildKingTower,
  'queen-tower': buildQueenTower,
  'hartsfield-jackson-atc': buildControlTower,
};

// --- Layer ------------------------------------------------------------------------------------

interface PlacedLandmark {
  model: LandmarkModel;
  mercator: MercatorCoordinate;
  unitsPerMeter: number;
  bounds: THREE.Sphere;
  height: number;
}

/** Everything that lives on the GPU; exists only while the layer is on a map. */
class LandmarkScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.Camera();
  readonly landmarks: PlacedLandmark[];
  private readonly assets = new LandmarkAssets();

  constructor(readonly renderer: THREE.WebGLRenderer) {
    const { scene, camera, assets } = this;
    camera.matrixAutoUpdate = false;
    camera.matrixWorldAutoUpdate = false;

    // Same rig as the trains, dimmed so the towers' own lights carry the scene.
    const key = new THREE.DirectionalLight('#fff0dc', 1.9);
    key.position.set(-0.5, -0.7, 1);
    const rim = new THREE.DirectionalLight('#9db8ec', 1.1);
    rim.position.set(0.8, 0.6, 0.5);
    const ambient = new THREE.HemisphereLight('#b9ccf5', '#2a3040', 1.5);
    ambient.position.copy(UP);
    scene.add(ambient, key, rim);

    this.landmarks = ATLANTA_LANDMARKS.map((landmark) => {
      const model = BUILDERS[landmark.id](assets);
      scene.add(model.root);
      const mercator = MercatorCoordinate.fromLngLat([landmark.lng, landmark.lat], 0);
      const reach = Math.hypot(landmark.radiusMeters, landmark.heightMeters / 2);
      return {
        model,
        mercator,
        unitsPerMeter: mercator.meterInMercatorCoordinateUnits(),
        bounds: new THREE.Sphere(new THREE.Vector3(), reach + 40), // room for the glow
        height: landmark.heightMeters,
      };
    });
  }

  dispose(): void {
    this.landmarks.forEach(({ model }) => model.dispose());
    this.assets.dispose();
    // The WebGL context belongs to MapLibre: free our resources, never force a context loss.
    this.renderer.dispose();
  }
}

export class LandmarkLayer3D implements CustomLayerInterface {
  readonly id = LANDMARK_LAYER_ID;
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MapLibreMap | null = null;
  private gpu: LandmarkScene | null = null;
  private visible: boolean;
  private reducedMotion = false;
  private viewportWidth = 0;
  private viewportHeight = 0;

  // Scratch objects, reused so the render path does not allocate matrices.
  private readonly localToMercator = new THREE.Matrix4();
  private readonly eyeTranslation = new THREE.Matrix4();
  private readonly frustum = new THREE.Frustum();
  private readonly eye = new THREE.Vector3();
  private readonly toEye = new THREE.Vector3();

  constructor(options: LandmarkLayer3DOptions = {}) {
    this.visible = options.visible ?? true;
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.map?.triggerRepaint();
  }

  isVisible(): boolean {
    return this.visible;
  }

  // --- CustomLayerInterface -----------------------------------------------------------------

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.viewportWidth = 0;
    this.viewportHeight = 0;
    this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    try {
      const renderer = new THREE.WebGLRenderer({
        canvas: map.getCanvas(),
        context: gl as WebGL2RenderingContext,
        antialias: true,
      });
      renderer.autoClear = false;
      this.gpu = new LandmarkScene(renderer);
    } catch (error) {
      console.error('3D landmarks need WebGL 2 and are unavailable.', error);
    }
  }

  onRemove(): void {
    this.dispose();
  }

  dispose(): void {
    this.map = null;
    this.gpu?.dispose();
    this.gpu = null;
  }

  render(
    _gl: WebGLRenderingContext | WebGL2RenderingContext,
    args: CustomRenderMethodInput,
  ): void {
    const { map, gpu, eye } = this;
    if (!map || !gpu || !this.visible || map.getZoom() < MIN_ZOOM) return;

    const { renderer, camera, scene } = gpu;
    // Meters (x east, y north, z up) around the map center keep the 32-bit GPU values small.
    const origin = MercatorCoordinate.fromLngLat(map.getCenter());
    const unitsPerMeter = origin.meterInMercatorCoordinateUnits();
    this.localToMercator
      .makeScale(unitsPerMeter, -unitsPerMeter, unitsPerMeter)
      .setPosition(origin.x, origin.y, 0);
    camera.projectionMatrix
      .fromArray(Array.from(args.defaultProjectionData.mainMatrix))
      .multiply(this.localToMercator);
    this.frustum.setFromProjectionMatrix(camera.projectionMatrix);

    // The eye is the point that projects to x = y = w = 0. Giving Three.js a real camera position
    // makes highlights move correctly with the view.
    const inverse = camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert().elements;
    eye.set(inverse[8], inverse[9], inverse[10]).divideScalar(inverse[11]);
    this.eyeTranslation.makeTranslation(eye);
    camera.projectionMatrix.multiply(this.eyeTranslation);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    camera.matrixWorld.copy(this.eyeTranslation);
    camera.matrixWorldInverse.copy(this.eyeTranslation).invert();

    const seconds = this.reducedMotion ? 0 : performance.now() / 1000;
    let anyVisible = false;
    let anyMoving = false;

    for (const landmark of gpu.landmarks) {
      const { model, mercator, bounds } = landmark;
      const { root } = model;
      // Mercator stretches with latitude, so each landmark carries its own meter.
      const scale = landmark.unitsPerMeter / unitsPerMeter;
      root.position.set(
        (mercator.x - origin.x) / unitsPerMeter,
        (origin.y - mercator.y) / unitsPerMeter,
        0,
      );
      root.scale.setScalar(scale);
      bounds.center.copy(root.position).setZ((landmark.height / 2) * scale);
      root.visible = this.frustum.intersectsSphere(bounds);
      if (!root.visible) continue;

      anyVisible = true;
      if (model.animate) {
        model.animate(seconds);
        anyMoving = true;
      }
      for (const aura of model.auras) {
        this.toEye.copy(eye).sub(root.position);
        this.toEye.z -= aura.position.z * scale;
        aura.quaternion.setFromUnitVectors(UP, this.toEye.normalize());
      }
    }
    if (!anyVisible) return;

    const canvas = map.getCanvas();
    if (canvas.width !== this.viewportWidth || canvas.height !== this.viewportHeight) {
      // MapLibre owns the canvas size. Only the viewport follows it; setSize would clear the map.
      this.viewportWidth = canvas.width;
      this.viewportHeight = canvas.height;
      renderer.setViewport(0, 0, canvas.width, canvas.height);
    }
    renderer.resetState();
    renderer.render(scene, camera);

    // Ask for another frame only while something on screen is moving; there is no loop to leak.
    if (anyMoving && !this.reducedMotion && map.getZoom() >= MIN_ANIMATED_ZOOM) {
      map.triggerRepaint();
    }
  }
}

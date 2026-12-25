import type {
  ExpressionSpecification,
  LayerSpecification,
  Map as MapLibreMap,
  StyleSpecification,
} from 'maplibre-gl';
import type { LineDefinition, TransitLineId } from '../shared/types';
import { BASEMAP_BOUNDS } from '../shared/metro';
import { clamp, lerp } from './trackMath';

export const DARK_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';
const GLYPHS_URL = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf';
const VECTOR_SOURCE_ID = 'openmaptiles';

export const BUILDINGS_LAYER_ID = 'atl-3d-buildings';
export const FONT_REGULAR = ['Noto Sans Regular'];
export const FONT_BOLD = ['Noto Sans Bold'];

const INK = '#090d16';

const SKY: NonNullable<StyleSpecification['sky']> = {
  'sky-color': '#070a12',
  'horizon-color': '#1a2740',
  'fog-color': '#0b111d',
  'sky-horizon-blend': 0.7,
  'horizon-fog-blend': 0.6,
  'fog-ground-blend': 0.75,
  'atmosphere-blend': 0,
};

const LIGHT: NonNullable<StyleSpecification['light']> = {
  anchor: 'map',
  color: '#cfdcff',
  intensity: 0.38,
  position: [1.3, 215, 38],
};

/** Paint overrides that shift OpenFreeMap's neutral dark style to a deep slate blue. */
const PAINT_OVERRIDES: Record<string, Record<string, unknown>> = {
  background: { 'background-color': INK },
  water: { 'fill-color': '#0c1c30' },
  waterway: { 'line-color': '#0c1c30' },
  landuse_residential: { 'fill-color': '#0c111c', 'fill-opacity': 0.6 },
  landcover_wood: { 'fill-color': '#0d1a1c', 'fill-opacity': 0.7 },
  landuse_park: { 'fill-color': '#0d1c1d' },
  building: { 'fill-color': '#111826', 'fill-outline-color': '#1a2436' },
  'aeroway-area': { 'fill-color': '#0d1320' },
  'aeroway-taxiway': { 'line-color': '#192233' },
  'aeroway-runway-casing': { 'line-color': '#233047' },
  'aeroway-runway': { 'line-color': '#141c2b' },
  road_area_pier: { 'fill-color': INK },
  road_pier: { 'line-color': INK },
  highway_path: { 'line-color': '#161f2e' },
  highway_minor: { 'line-color': '#151d2b' },
  highway_major_casing: { 'line-color': '#0c121e' },
  highway_major_inner: { 'line-color': '#1c273a' },
  highway_major_subtle: { 'line-color': '#1c273a' },
  highway_motorway_casing: { 'line-color': '#0b111c' },
  highway_motorway_inner: { 'line-color': '#26344c' },
  highway_motorway_subtle: { 'line-color': '#1c273a' },
  boundary_state: { 'line-color': '#2b3a54' },
};

const RAILWAY_LAYER = /^railway/;

function restyleLayer(layer: LayerSpecification): LayerSpecification {
  if (layer.type === 'symbol') {
    const paint = { ...layer.paint };
    paint['text-color'] = layer.id.startsWith('place') ? '#8494b0' : '#56647d';
    paint['text-halo-color'] = INK;
    paint['text-halo-width'] = 1.2;
    return { ...layer, paint };
  }
  let overrides = PAINT_OVERRIDES[layer.id];
  // Freight track would compete with the MARTA corridors.
  if (!overrides && RAILWAY_LAYER.test(layer.id)) {
    overrides = { 'line-color': layer.id.endsWith('dashline') ? INK : '#1a2334' };
  }
  if (!overrides) return layer;

  const paint: Record<string, unknown> = { ...layer.paint, ...overrides };
  if ('fill-color' in overrides) delete paint['fill-pattern'];
  return { ...layer, paint } as LayerSpecification;
}

/** Only the metro area's tiles are ever requested, however far the view reaches. */
function clipSources(sources: StyleSpecification['sources']): StyleSpecification['sources'] {
  const { west, south, east, north } = BASEMAP_BOUNDS;
  return Object.fromEntries(
    Object.entries(sources).map(([id, source]) => [
      id,
      source.type === 'vector' || source.type === 'raster'
        ? { ...source, bounds: [west, south, east, north] as [number, number, number, number] }
        : source,
    ]),
  );
}

export function createAtlantaStyle(base: StyleSpecification): StyleSpecification {
  return { ...base, sources: clipSources(base.sources), sky: SKY, light: LIGHT, layers: base.layers.map(restyleLayer) };
}

/** Plain dark canvas, so the transit network still works if the basemap is unreachable. */
export function createFallbackStyle(): StyleSpecification {
  return {
    version: 8,
    glyphs: GLYPHS_URL,
    sources: {},
    sky: SKY,
    light: LIGHT,
    layers: [{ id: 'background', type: 'background', paint: { 'background-color': INK } }],
  };
}

export async function loadAtlantaStyle(signal?: AbortSignal): Promise<StyleSpecification> {
  try {
    const response = await fetch(DARK_STYLE_URL, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return createAtlantaStyle((await response.json()) as StyleSpecification);
  } catch (error) {
    if (!signal?.aborted) console.warn('Basemap style unavailable, using a plain one.', error);
    return createFallbackStyle();
  }
}

/** Adds extruded buildings beneath the basemap's street and place labels. */
export function add3DBuildings(map: MapLibreMap, visible: boolean): void {
  if (!map.getSource(VECTOR_SOURCE_ID) || map.getLayer(BUILDINGS_LAYER_ID)) return;

  const firstLabel = map
    .getStyle()
    .layers.find((l) => l.type === 'symbol' && /^(highway_name|place)/.test(l.id))?.id;

  const height: ExpressionSpecification = ['coalesce', ['get', 'render_height'], 6];
  const base: ExpressionSpecification = ['coalesce', ['get', 'render_min_height'], 0];

  map.addLayer(
    {
      id: BUILDINGS_LAYER_ID,
      type: 'fill-extrusion',
      source: VECTOR_SOURCE_ID,
      'source-layer': 'building',
      minzoom: 13,
      filter: ['!=', ['get', 'hide_3d'], true],
      layout: { visibility: visible ? 'visible' : 'none' },
      paint: {
        // Low-rise fabric recedes into the ground; towers catch the light.
        'fill-extrusion-color': [
          'interpolate',
          ['linear'],
          height,
          0,
          '#131b2a',
          20,
          '#1a2539',
          60,
          '#263653',
          120,
          '#354b72',
          200,
          '#4a6695',
          310,
          '#6686b8',
        ],
        'fill-extrusion-height': [
          'interpolate',
          ['linear'],
          ['zoom'],
          13,
          base,
          13.6,
          height,
        ],
        'fill-extrusion-base': base,
        // Opaque 1.0 avoids MapLibre's 2-pass transparent depth+color building render (2x faster).
        'fill-extrusion-opacity': 1,
        'fill-extrusion-vertical-gradient': true,
      },
    },
    firstLabel,
  );
}

export function set3DBuildingsVisible(map: MapLibreMap, visible: boolean): void {
  if (map.getLayer(BUILDINGS_LAYER_ID)) {
    map.setLayoutProperty(BUILDINGS_LAYER_ID, 'visibility', visible ? 'visible' : 'none');
  }
}

/** [zoom, value] pairs, interpolated linearly. */
export type ZoomStops = readonly (readonly [number, number])[];

export function evaluateStops(stops: ZoomStops, zoom: number): number {
  for (let i = 1; i < stops.length; i++) {
    const [z0, v0] = stops[i - 1];
    const [z1, v1] = stops[i];
    if (zoom <= z1) return lerp(v0, v1, clamp((zoom - z0) / (z1 - z0), 0, 1));
  }
  return stops[stops.length - 1][1];
}

/**
 * Half the gap (px) between lines sharing a trunk. The same stops drive both the painted
 * `line-offset` and the 3D trains, so trains always sit on their own colored line.
 */
export const LINE_OFFSET_PX: ZoomStops = [
  [9, 1.6],
  [12, 3.2],
  [14, 6],
  [16, 12],
  [18, 24],
];

/** Which side of a shared trunk each line takes, looking south (Red/Gold) or east (Blue/Green). */
const TRUNK_SIDE: Record<TransitLineId, number> = {
  RED: 1,
  GOLD: -1,
  BLUE: 1,
  GREEN: -1,
  STREETCAR: 0,
};

/** Multiplier for LINE_OFFSET_PX; positive is to the right of the line's coordinate order. */
export function getLineOffsetSign(line: LineDefinition): number {
  const start = line.coordinates[0];
  const end = line.coordinates[line.coordinates.length - 1];
  if (!start || !end) return 0;
  const isNorthSouth = line.id === 'RED' || line.id === 'GOLD';
  const followsReference = isNorthSouth ? end[1] < start[1] : end[0] > start[0];
  return TRUNK_SIDE[line.id] * (followsReference ? 1 : -1);
}

/** `interpolate` over zoom, optionally scaled by a numeric feature property. */
export function zoomExpression(stops: ZoomStops, scale = 1, property?: string): ExpressionSpecification {
  const args = stops.flatMap(([zoom, value]) => [
    zoom,
    property ? ['*', ['get', property], value * scale] : value * scale,
  ]);
  return ['interpolate', ['linear'], ['zoom'], ...args] as unknown as ExpressionSpecification;
}

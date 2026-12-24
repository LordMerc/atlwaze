import type {
  ExpressionSpecification,
  LightSpecification,
  Map as MapLibreMap,
  SkySpecification,
} from 'maplibre-gl';
import type { MapThemeId } from '../shared/types';
import { BUILDINGS_LAYER_ID } from './mapStyles';

export interface MapTheme {
  id: MapThemeId;
  label: string;
  shortLabel: string;
  accent: string;
}

export const MAP_THEMES: Record<MapThemeId, MapTheme> = {
  midnight: { id: 'midnight', label: 'Neon Midnight', shortLabel: 'Midnight', accent: '#5b9dff' },
  dusk: { id: 'dusk', label: 'Peachtree Dusk', shortLabel: 'Dusk', accent: '#a78bfa' },
  golden: { id: 'golden', label: 'Golden Hour ATL', shortLabel: 'Golden', accent: '#ffb066' },
};

/** Building heights (m) at which each color of a theme's `towers` ramp applies. */
const TOWER_HEIGHTS = [0, 20, 60, 120, 200, 310] as const;

interface Palette {
  ground: string;
  residential: string;
  wood: string;
  park: string;
  water: string;
  footprint: string;
  footprintEdge: string;
  airfield: string;
  taxiway: string;
  runway: string;
  runwayEdge: string;
  path: string;
  minorRoad: string;
  majorRoad: string;
  majorRoadEdge: string;
  motorway: string;
  motorwayEdge: string;
  freightRail: string;
  boundary: string;
  placeLabel: string;
  streetLabel: string;
}

interface Atmosphere {
  sky: SkySpecification;
  light: LightSpecification;
  palette: Palette;
  /** Low-rise to skyscraper, one color per entry in `TOWER_HEIGHTS`. */
  towers: Record<(typeof TOWER_HEIGHTS)[number], string>;
}

const ATMOSPHERES: Record<MapThemeId, Atmosphere> = {
  // The look the style loads with: keep in step with `mapStyles.ts`.
  midnight: {
    sky: {
      'sky-color': '#070a12',
      'horizon-color': '#1a2740',
      'fog-color': '#0b111d',
      'sky-horizon-blend': 0.7,
      'horizon-fog-blend': 0.6,
      'fog-ground-blend': 0.75,
      'atmosphere-blend': 0,
    },
    light: { anchor: 'map', color: '#cfdcff', intensity: 0.38, position: [1.3, 215, 38] },
    palette: {
      ground: '#090d16',
      residential: '#0c111c',
      wood: '#0d1a1c',
      park: '#0d1c1d',
      water: '#0c1c30',
      footprint: '#111826',
      footprintEdge: '#1a2436',
      airfield: '#0d1320',
      taxiway: '#192233',
      runway: '#141c2b',
      runwayEdge: '#233047',
      path: '#161f2e',
      minorRoad: '#151d2b',
      majorRoad: '#1c273a',
      majorRoadEdge: '#0c121e',
      motorway: '#26344c',
      motorwayEdge: '#0b111c',
      freightRail: '#1a2334',
      boundary: '#2b3a54',
      placeLabel: '#8494b0',
      streetLabel: '#56647d',
    },
    towers: {
      0: '#131b2a',
      20: '#1a2539',
      60: '#263653',
      120: '#354b72',
      200: '#4a6695',
      310: '#6686b8',
    },
  },

  // Just after sunset: violet overhead, with the last amber light low in the west-northwest.
  dusk: {
    sky: {
      'sky-color': '#17123a',
      'horizon-color': '#8a5a9e',
      'fog-color': '#2a1f47',
      'sky-horizon-blend': 0.55,
      'horizon-fog-blend': 0.55,
      'fog-ground-blend': 0.7,
      'atmosphere-blend': 0,
    },
    light: { anchor: 'map', color: '#ffd9b8', intensity: 0.5, position: [1.3, 285, 58] },
    palette: {
      ground: '#110e20',
      residential: '#151126',
      wood: '#141a28',
      park: '#151d2b',
      water: '#1d1a45',
      footprint: '#1c1730',
      footprintEdge: '#2a2344',
      airfield: '#171329',
      taxiway: '#272040',
      runway: '#201a36',
      runwayEdge: '#372e57',
      path: '#221c39',
      minorRoad: '#211b37',
      majorRoad: '#2c254a',
      majorRoadEdge: '#151127',
      motorway: '#3c3160',
      motorwayEdge: '#141025',
      freightRail: '#282142',
      boundary: '#443868',
      placeLabel: '#a195c4',
      streetLabel: '#70668f',
    },
    towers: {
      0: '#211f48',
      20: '#2c295e',
      60: '#40397f',
      120: '#5c4f9f',
      200: '#836fbf',
      310: '#b796d2',
    },
  },

  // A low western sun: lit facades turn gold while the far sides fall into cool shadow.
  golden: {
    sky: {
      'sky-color': '#5a4a6e',
      'horizon-color': '#ffab6e',
      'fog-color': '#6b4650',
      'sky-horizon-blend': 0.6,
      'horizon-fog-blend': 0.5,
      'fog-ground-blend': 0.65,
      'atmosphere-blend': 0,
    },
    light: { anchor: 'map', color: '#ffd4a0', intensity: 0.62, position: [1.3, 262, 60] },
    palette: {
      ground: '#1e1a23',
      residential: '#231e28',
      wood: '#202524',
      park: '#222924',
      water: '#2b2f48',
      footprint: '#2d2630',
      footprintEdge: '#3b2f34',
      airfield: '#262029',
      taxiway: '#372c30',
      runway: '#2e252a',
      runwayEdge: '#4a3b3d',
      path: '#30272b',
      minorRoad: '#2f262b',
      majorRoad: '#3e3235',
      majorRoadEdge: '#221d26',
      motorway: '#524140',
      motorwayEdge: '#201b25',
      freightRail: '#372c30',
      boundary: '#5b4846',
      placeLabel: '#c4aa9b',
      streetLabel: '#8a766e',
    },
    towers: {
      0: '#322d3a',
      20: '#443c47',
      60: '#675755',
      120: '#917767',
      200: '#bd9c7e',
      310: '#e6c69c',
    },
  },
};

/** Basemap layers a theme recolors, as [layer, color property, palette entry]. */
const BASEMAP_COLORS: readonly (readonly [string, string, keyof Palette])[] = [
  ['background', 'background-color', 'ground'],
  ['landuse_residential', 'fill-color', 'residential'],
  ['landcover_wood', 'fill-color', 'wood'],
  ['landuse_park', 'fill-color', 'park'],
  ['water', 'fill-color', 'water'],
  ['waterway', 'line-color', 'water'],
  ['building', 'fill-color', 'footprint'],
  ['building', 'fill-outline-color', 'footprintEdge'],
  ['aeroway-area', 'fill-color', 'airfield'],
  ['aeroway-taxiway', 'line-color', 'taxiway'],
  ['aeroway-runway-casing', 'line-color', 'runwayEdge'],
  ['aeroway-runway', 'line-color', 'runway'],
  ['road_area_pier', 'fill-color', 'ground'],
  ['road_pier', 'line-color', 'ground'],
  ['highway_path', 'line-color', 'path'],
  ['highway_minor', 'line-color', 'minorRoad'],
  ['highway_major_casing', 'line-color', 'majorRoadEdge'],
  ['highway_major_inner', 'line-color', 'majorRoad'],
  ['highway_major_subtle', 'line-color', 'majorRoad'],
  ['highway_motorway_casing', 'line-color', 'motorwayEdge'],
  ['highway_motorway_inner', 'line-color', 'motorway'],
  ['highway_motorway_subtle', 'line-color', 'majorRoad'],
  ['railway', 'line-color', 'freightRail'],
  ['railway_dashline', 'line-color', 'ground'],
  ['railway_minor', 'line-color', 'freightRail'],
  ['railway_minor_dashline', 'line-color', 'ground'],
  ['railway_transit', 'line-color', 'freightRail'],
  ['railway_transit_dashline', 'line-color', 'ground'],
  ['boundary_state', 'line-color', 'boundary'],
  ...['water_name', 'highway_name_other', 'highway_name_motorway'].flatMap((id) => labelColors(id, 'streetLabel')),
  ...[
    'place_other',
    'place_suburb',
    'place_village',
    'place_town',
    'place_city',
    'place_city_large',
    'place_state',
    'place_country_other',
    'place_country_minor',
    'place_country_major',
  ].flatMap((id) => labelColors(id, 'placeLabel')),
];

function labelColors(layerId: string, text: keyof Palette): [string, string, keyof Palette][] {
  return [
    [layerId, 'text-color', text],
    [layerId, 'text-halo-color', 'ground'],
  ];
}

function towerColor(towers: Atmosphere['towers']): ExpressionSpecification {
  const stops = TOWER_HEIGHTS.flatMap((height) => [height, towers[height]]);
  return [
    'interpolate',
    ['linear'],
    ['coalesce', ['get', 'render_height'], 6],
    ...stops,
  ] as unknown as ExpressionSpecification;
}

function setColor(map: MapLibreMap, layerId: string, property: string, value: unknown): void {
  if (map.getLayer(layerId)) map.setPaintProperty(layerId, property, value);
}

/**
 * Relights and recolors the loaded style in place, leaving its layers, sources and the custom
 * 3D layers alone. Layers the style lacks are skipped. Before the style has loaded, the theme
 * is applied as soon as it does.
 */
export function applyMapTheme(map: MapLibreMap, themeId: MapThemeId): void {
  // `getStyle` is typed as always returning a style, but gives undefined until one has loaded.
  if (!map.getStyle()) {
    map.once('style.load', () => applyMapTheme(map, themeId));
    return;
  }

  const { sky, light, palette, towers } = ATMOSPHERES[themeId];
  map.setSky(sky);
  map.setLight(light);
  for (const [layerId, property, color] of BASEMAP_COLORS) {
    setColor(map, layerId, property, palette[color]);
  }
  setColor(map, BUILDINGS_LAYER_ID, 'fill-extrusion-color', towerColor(towers));
}

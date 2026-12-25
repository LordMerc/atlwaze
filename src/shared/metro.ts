/** The area ATLWAZE covers: every MARTA line and bus route, with the suburbs around them. */
export interface GeoBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** Vehicles reported outside this box are bad fixes. */
export const METRO_BOUNDS: GeoBox = { west: -84.8, south: 33.4, east: -84.0, north: 34.2 };

const grow = (box: GeoBox, degrees: number): GeoBox => ({
  west: box.west - degrees,
  south: box.south - degrees,
  east: box.east + degrees,
  north: box.north + degrees,
});

/** Where the map center may go. The margin leaves room to frame a plane from behind. */
export const CAMERA_BOUNDS: GeoBox = grow(METRO_BOUNDS, 0.15);

/**
 * Where basemap tiles are loaded. It reaches past the camera's box so that a tilted view from its
 * edge still has ground out to the haze.
 */
export const BASEMAP_BOUNDS: GeoBox = grow(METRO_BOUNDS, 0.75);

export function isInBox(box: GeoBox, lng: number, lat: number): boolean {
  return lng >= box.west && lng <= box.east && lat >= box.south && lat <= box.north;
}

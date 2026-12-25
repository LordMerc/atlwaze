import { STATIONS_BY_ID } from './data';

export type VehicleShareKind = 'train' | 'bus' | 'flight' | 'streetcar';

/** What a shared link opens: one vehicle to follow, or a planned trip. */
export type ShareTarget =
  | { kind: VehicleShareKind; id: string }
  | { kind: 'trip'; fromId: string; toId: string };

const VEHICLE_KINDS: VehicleShareKind[] = ['train', 'bus', 'flight', 'streetcar'];
const PARAMS = [...VEHICLE_KINDS, 'from', 'to'];

/** Feed ids are short codes. The id is shown on the page, so a link cannot put a sentence there. */
const VEHICLE_ID = /^[\w.:-]{1,40}$/;

/** Reads a link's query string. Anything a link could not have been built with gives null. */
export function parseShareLink(search: string): ShareTarget | null {
  const params = new URLSearchParams(search);
  for (const kind of VEHICLE_KINDS) {
    const id = params.get(kind);
    if (id !== null && VEHICLE_ID.test(id)) return { kind, id };
  }
  const fromId = params.get('from');
  const toId = params.get('to');
  if (fromId === null || toId === null || fromId === toId) return null;
  if (!Object.hasOwn(STATIONS_BY_ID, fromId) || !Object.hasOwn(STATIONS_BY_ID, toId)) return null;
  return { kind: 'trip', fromId, toId };
}

/** The address that opens the app on `target`. `pageUrl` is any address the app is served from. */
export function buildShareLink(target: ShareTarget, pageUrl: string): string {
  const url = new URL(pageUrl);
  url.search = '';
  url.hash = '';
  if (target.kind === 'trip') {
    url.searchParams.set('from', target.fromId);
    url.searchParams.set('to', target.toId);
  } else {
    url.searchParams.set(target.kind, target.id);
  }
  return url.href;
}

/** Takes the link out of the address bar, leaving the history entry and other parameters alone. */
export function clearShareLink(): void {
  const url = new URL(window.location.href);
  if (!PARAMS.some((name) => url.searchParams.has(name))) return;
  PARAMS.forEach((name) => url.searchParams.delete(name));
  window.history.replaceState(window.history.state, '', url);
}

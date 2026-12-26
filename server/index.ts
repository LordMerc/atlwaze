import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { STATIONS_BY_ID } from '../src/data/index';
import { SERVER_TIME_HEADER } from '../src/shared/serverClock';
import type { ServiceStatusResponse } from '../src/shared/types';
import { getBusShape, hasBusShapes } from './busStops';
import { getBuses } from './martaBus';
import { getFlights } from './flights';
import { getTrains, hasMartaApiKey } from './martaRail';

const PORT = Number(process.env.PORT) || 3001;

// Resolves to the project's dist/ from both server/index.ts and the bundled dist-server/index.mjs.
const DIST_DIR = fileURLToPath(new URL('../dist', import.meta.url));
const HAS_WEB_BUILD = existsSync(path.join(DIST_DIR, 'index.html'));

/** Lets a CDN such as Cloudflare answer most feed requests from its edge. */
const FEED_CACHE_CONTROL = 'public, max-age=5, s-maxage=10, stale-while-revalidate=15';
/** A road path is named by a hash of its points, so a response can never go out of date. */
const SHAPE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

function sendFeed(res: Response, body: unknown): void {
  res.set('Cache-Control', FEED_CACHE_CONTROL);
  res.set(SERVER_TIME_HEADER, String(Date.now())).json(body);
}

const app = express();
app.use(compression());
app.use(cors());
// The default for /api. Only successful feed responses opt in to caching, so errors never stick at the edge.
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() });
});

app.get('/api/trains', async (_req, res) => {
  sendFeed(res, await getTrains());
});

app.get('/api/buses', async (_req, res) => {
  sendFeed(res, await getBuses());
});

app.get('/api/bus-shapes/:key', (req, res) => {
  const points = getBusShape(req.params.key);
  if (!points) {
    // Just after a restart the shapes are still loading, and a client may ask for a key it was given
    // before it. That key is probably still good, so it is told to ask again, not that it is gone.
    if (hasBusShapes()) res.status(404).json({ error: `Unknown bus shape: ${req.params.key}` });
    else res.status(503).json({ error: 'Bus shapes are still loading' });
    return;
  }
  res.set('Cache-Control', SHAPE_CACHE_CONTROL).json({ points });
});

app.get('/api/flights', async (_req, res) => {
  sendFeed(res, await getFlights());
});

app.get('/api/stations/:id/arrivals', async (req, res) => {
  const stationId = req.params.id.toUpperCase();
  if (!Object.hasOwn(STATIONS_BY_ID, stationId)) {
    res.status(404).json({ error: `Unknown station: ${req.params.id}` });
    return;
  }
  const { source, updatedAt, arrivalsByStation } = await getTrains();
  sendFeed(res, { stationId, source, updatedAt, arrivals: arrivalsByStation[stationId] ?? [] });
});

app.get('/api/status', async (_req, res) => {
  const [rail, bus] = await Promise.all([getTrains(), getBuses()]);
  const status: ServiceStatusResponse = {
    railSource: rail.source,
    busSource: bus.source,
    hasApiKey: hasMartaApiKey(),
    activeTrains: rail.trains.length,
    activeBuses: bus.buses.length,
    updatedAt: new Date().toISOString(),
  };
  res.json(status);
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

if (HAS_WEB_BUILD) {
  const indexHtml = readFileSync(path.join(DIST_DIR, 'index.html'), 'utf8');
  // Vite puts a content hash in these names, so a cached copy can never be out of date.
  app.use('/assets', express.static(path.join(DIST_DIR, 'assets'), { maxAge: '1y', immutable: true }));
  app.use(
    express.static(DIST_DIR, {
      index: false,
      maxAge: '1d',
      immutable: false,
    }),
  );
  // SPA fallback with dynamic absolute OpenGraph/Discord image URLs (works behind Cloudflare Tunnel).
  app.get(/^(?!\/assets\/)/, (req, res) => {
    const rawProto = req.headers['x-forwarded-proto'];
    const proto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0]?.trim() || req.protocol;
    const rawHost = req.headers['x-forwarded-host'] ?? req.get('host');
    const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.split(',')[0]?.trim();
    const html = host
      ? indexHtml.replaceAll('content="/og-card.png"', `content="${proto}://${host}/og-card.png"`)
      : indexHtml;
    res.set('Cache-Control', 'no-cache').type('html').send(html);
  });
}

// Express identifies error handlers by their four parameters.
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[api]', error);
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, (error?: Error) => {
  if (error) {
    console.error(`ATLWAZE API could not start on port ${PORT}: ${error.message}`);
    process.exit(1);
  }
  console.log(`ATLWAZE ${HAS_WEB_BUILD ? 'app and API' : 'API'} listening on http://localhost:${PORT}`);
  console.log(
    hasMartaApiKey()
      ? '  Rail: live (MARTA_API_KEY is set)'
      : '  Rail: simulated (set MARTA_API_KEY in .env for live trains)',
  );
  console.log('  Bus:  live GTFS-Realtime (no key needed)');
});

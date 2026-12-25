import type { BusShapeResponse } from '../shared/types';
import { decodeBusPath, type BusPath } from './busMotion';

const MAX_PARALLEL = 4;
const TIMEOUT_MS = 10_000;
/** A path that failed to load is left alone for this long. */
const RETRY_MS = 30_000;
/** The server no longer has it, so the bus list will name a newer one soon. */
const MISSING_RETRY_MS = 10 * 60_000;

/**
 * Fetches and keeps the road paths buses follow. A path never changes under its key, so each is
 * downloaded once; only paths that are asked for are loaded.
 */
export class BusShapeStore {
  private readonly paths = new Map<string, BusPath>();
  private readonly retryAt = new Map<string, number>();
  private readonly loading = new Set<string>();
  private queue: string[] = [];

  constructor(private readonly onLoad: (key: string, path: BusPath) => void) {}

  get(key: string | null | undefined): BusPath | null {
    return (key && this.paths.get(key)) || null;
  }

  /** Loads a path unless it is loaded, loading or recently failed. `urgent` skips the queue. */
  request(key: string, urgent = false): void {
    if (this.paths.has(key) || this.loading.has(key)) return;
    if ((this.retryAt.get(key) ?? 0) > Date.now()) return;
    const queued = this.queue.indexOf(key);
    if (queued >= 0) {
      if (!urgent) return;
      this.queue.splice(queued, 1);
    }
    if (urgent) this.queue.unshift(key);
    else this.queue.push(key);
    this.pump();
  }

  /** Forgets the paths waiting to be fetched. Loaded paths are kept, as they never change. */
  cancelQueued(): void {
    this.queue = [];
  }

  private pump(): void {
    while (this.loading.size < MAX_PARALLEL && this.queue.length > 0) {
      const key = this.queue.shift()!;
      this.loading.add(key);
      void this.load(key);
    }
  }

  private async load(key: string): Promise<void> {
    let retryMs = RETRY_MS;
    let path: BusPath | null = null;
    try {
      const response = await fetch(`/api/bus-shapes/${encodeURIComponent(key)}`, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 404) retryMs = MISSING_RETRY_MS;
      if (response.ok) path = decodeBusPath(((await response.json()) as BusShapeResponse).points);
    } catch {
      // Offline or timed out. The bus keeps gliding in straight lines until a retry works.
    }
    this.loading.delete(key);
    if (path) {
      this.paths.set(key, path);
      this.retryAt.delete(key);
      this.onLoad(key, path);
    } else {
      this.retryAt.set(key, Date.now() + retryMs);
    }
    this.pump();
  }
}

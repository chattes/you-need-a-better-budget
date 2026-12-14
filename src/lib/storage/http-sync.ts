// Sync client that talks to the YNBB server over HTTP (/api/sync/*).
import { apiJson, ApiError, type Fetcher } from './api';
import type { Change } from './repository';
import type { PullPage, PushPage, PushResult, SyncClient } from './sync';

/** Server limit for one push request (plan section 5.2). */
export const PUSH_BATCH_SIZE = 500;
/** Rows per pull page. The server allows up to 1000. */
export const PULL_LIMIT = 500;

export interface HealthInfo {
  ok: boolean;
  schema_version: number;
  server_time: string;
}

/** GET /api/health. Throws NetworkError when the server is not reachable. */
export function getHealth(fetcher?: Fetcher): Promise<HealthInfo> {
  return apiJson<HealthInfo>('/health', {}, fetcher);
}

export class HttpSyncClient implements SyncClient {
  constructor(private readonly fetcher?: Fetcher) {}

  async pull(sinceRev: number, cursor: string | null = null): Promise<PullPage> {
    const params = new URLSearchParams({ since_rev: String(sinceRev), limit: String(PULL_LIMIT) });
    if (cursor) params.set('cursor', cursor);
    // Unique URL on every pull. public/sw.js no longer caches /api/, but an old service worker
    // (ynbb-v1) can still answer a repeated since_rev from its cache until it is replaced.
    // The server ignores this value.
    params.set('nonce', crypto.randomUUID());
    const body = await apiJson<PullPage>(`/sync/pull?${params.toString()}`, {}, this.fetcher);
    // Without a revision the client cannot tell where to resume, so refuse the page.
    if (!Number.isSafeInteger(body.server_rev)) {
      throw new ApiError(200, 'bad_response', 'Server sent no sync revision.');
    }
    return {
      changes: body.changes ?? [],
      next_cursor: body.next_cursor ?? null,
      server_rev: body.server_rev
    };
  }

  async push(deviceId: string, changes: Change[]): Promise<PushPage> {
    const results: PushResult[] = [];
    let serverTime: string | null = null;
    for (let start = 0; start < changes.length; start += PUSH_BATCH_SIZE) {
      const batch = changes.slice(start, start + PUSH_BATCH_SIZE);
      const body = await apiJson<PushPage>(
        '/sync/push',
        { method: 'POST', body: JSON.stringify({ device_id: deviceId, changes: batch }) },
        this.fetcher
      );
      // Results must line up with the changes sent, one for one, or the outbox would be marked wrongly.
      if (!Array.isArray(body.results) || body.results.length !== batch.length) {
        throw new ApiError(200, 'bad_response', 'Server sent the wrong number of push results.');
      }
      results.push(...body.results);
      serverTime = body.server_time;
    }
    return { results, server_time: serverTime };
  }
}

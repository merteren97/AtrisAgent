import { apiRequest, getApiOrigin } from '@/lib/api-client';
import { planApi } from '@/stores/planning-store';

interface CachedGrant {
  url: string;
  expiresAtMs: number;
}

const GRANT_SAFETY_MARGIN_MS = 15_000;
const MAX_CACHED_GRANTS = 512;

const grantCache = new Map<string, CachedGrant>();
const inflight = new Map<string, Promise<CachedGrant>>();

function cacheKey(workspaceId: string, planId: string, path: string): string {
  return `${workspaceId}\0${planId}\0${path}`;
}

export function invalidatePlanningMediaGrant(workspaceId: string, planId: string, path: string): void {
  grantCache.delete(cacheKey(workspaceId, planId, path));
}

export async function getPlanningMediaGrant(
  workspaceId: string,
  planId: string,
  path: string,
  forceRefresh = false,
): Promise<CachedGrant> {
  const key = cacheKey(workspaceId, planId, path);
  const now = Date.now();
  if (!forceRefresh) {
    const cached = grantCache.get(key);
    if (cached && cached.expiresAtMs - now > GRANT_SAFETY_MARGIN_MS) {
      return cached;
    }
    const existing = inflight.get(key);
    if (existing) return existing;
  }

  const request = apiRequest<{ url: string; expiresAt?: string }>(
    `${planApi(workspaceId, planId)}/media-grant`,
    { method: 'POST', body: JSON.stringify({ path }) },
  )
    .then((grant) => {
      const parsed = grant.expiresAt ? Date.parse(grant.expiresAt) : NaN;
      const entry: CachedGrant = {
        url: new URL(grant.url, getApiOrigin()).href,
        expiresAtMs: Number.isFinite(parsed) ? parsed : Date.now() + 240_000,
      };
      if (grantCache.size >= MAX_CACHED_GRANTS) {
        const oldest = grantCache.keys().next().value;
        if (oldest !== undefined) grantCache.delete(oldest);
      }
      grantCache.set(key, entry);
      return entry;
    })
    .finally(() => {
      if (inflight.get(key) === request) inflight.delete(key);
    });

  inflight.set(key, request);
  return request;
}

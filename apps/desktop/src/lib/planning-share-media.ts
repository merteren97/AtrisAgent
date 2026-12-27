import { getApiBaseUrl, runtimeHeaders } from '@/lib/api-client';
import { getAuthToken } from '@/lib/token-provider';
import { t as translateGlobal } from '@/stores/language-store';
import type { PlanningFile } from '@/stores/planning-store';

async function mediaRequest(endpoint: string, init?: RequestInit, options?: { notFoundMessage?: string }) {
  const headers = runtimeHeaders(init?.headers);
  const token = getAuthToken();
  if (token) headers.set('Authorization', 'Bearer ' + token);
  const response = await fetch(getApiBaseUrl() + endpoint, { ...init, headers });
  if (!response.ok) {
    if (response.status === 404 && options?.notFoundMessage) {
      throw new Error(options.notFoundMessage);
    }
    const error = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(error?.error || 'Attachment unavailable (' + response.status + ').');
  }
  return response;
}

const shareAssetEndpoint = (planId: string, path: string) =>
  '/planning-shares/asset/' + encodeURIComponent(planId) + '?' + new URLSearchParams({ path });
const inFlightMedia = new Map<string, { token: string | null; request: Promise<Blob> }>();

export function sharedPlanningMedia(planId: string, path: string) {
  const endpoint = shareAssetEndpoint(planId, path);
  const token = getAuthToken();
  const current = inFlightMedia.get(endpoint);
  if (current && current.token === token) return current.request;
  const request = mediaRequest(endpoint, undefined, {
    notFoundMessage: translateGlobal('This image has not been synced to the shared plan yet.'),
  }).then(response => response.blob()).finally(() => {
    if (inFlightMedia.get(endpoint)?.request === request) inFlightMedia.delete(endpoint);
  });
  inFlightMedia.set(endpoint, { token, request });
  return request;
}

export async function publishPlanningMedia(planId: string, path: string, localPlanEndpoint: string, token: string | null) {
  if (!token || getAuthToken() !== token) throw new Error('Your AtrisHub session changed.');
  const response = await mediaRequest(localPlanEndpoint + '/content?' + new URLSearchParams({ path }));
  if (Number(response.headers.get('content-length')) > 8 * 1024 * 1024) throw new Error('Each shared attachment can be up to 8 MiB.');
  const file = await response.blob();
  if (getAuthToken() !== token) throw new Error('Your AtrisHub session changed.');
  return uploadPlanningMedia(shareAssetEndpoint(planId, path), file, 'PUT');
}

export async function uploadPlanningMedia(endpoint: string, file: Blob, method = 'POST') {
  if (file.size > 8 * 1024 * 1024) throw new Error('Each shared attachment can be up to 8 MiB.');
  const response = await mediaRequest(endpoint, { method, headers: { 'Content-Type': 'application/octet-stream' }, body: file });
  return response.json() as Promise<PlanningFile>;
}

import { apiBaseUrl, normalizeApiOrigin } from '@/lib/api-base';
import { getAuthToken, notifyUnauthorized } from '@/lib/token-provider';
import type { ManualChatSnapshot, ManualSwarmBoardResponse } from '@/stores/manual-store';

const configuredBase = import.meta.env?.VITE_ATRIS_API_URL as string | undefined;
let apiOrigin = normalizeApiOrigin(configuredBase);
let runtimeTransportToken: string | null = null;
const API_REQUEST_TIMEOUT_MS = 60_000;
const HEALTH_REQUEST_TIMEOUT_MS = 5_000;

export interface ApiRuntimeConfig {
  origin: string;
  runtimeToken?: string | null;
}

export function configureApiRuntime(config: ApiRuntimeConfig): void {
  apiOrigin = normalizeApiOrigin(config.origin);
  runtimeTransportToken = config.runtimeToken?.trim() || null;
}

export function getApiOrigin(): string {
  return apiOrigin;
}

export function getApiBaseUrl(): string {
  return apiBaseUrl(apiOrigin);
}

export function getRuntimeTransportToken(): string | null {
  return runtimeTransportToken;
}

export function runtimeHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  if (runtimeTransportToken && !headers.has('X-Atris-Runtime-Token')) {
    headers.set('X-Atris-Runtime-Token', runtimeTransportToken);
  }
  return headers;
}

export class ApiError extends Error {
  constructor(message: string, public status: number, public details?: unknown) {
    super(message);
    this.name = 'ApiError';
  }
}

export function isAccountSessionRejection(status: number, payload: unknown): boolean {
  return status === 401 && typeof payload === 'object' && payload !== null
    && 'code' in payload && payload.code === 'AUTH_INVALID';
}

export class ApiRequestTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms.`);
    this.name = 'ApiRequestTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export function isApiRequestTimeout(error: unknown): error is ApiRequestTimeoutError {
  return error instanceof ApiRequestTimeoutError
    || (error instanceof Error && error.name === 'ApiRequestTimeoutError')
    || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'API_REQUEST_TIMEOUT');
}

export interface ApiRequestInit extends RequestInit {
  /** Auth endpoints can opt out when there is a stale token in memory. */
  skipAuth?: boolean;
  /** Logout handles cleanup itself and should not race the session-expired callback. */
  suppressUnauthorized?: boolean;
  /** Override the desktop request deadline, or set to 0 to disable it. */
  timeoutMs?: number;
}

async function fetchWithDeadline<T>(input: RequestInfo | URL, init: RequestInit, timeoutMs: number, consume: (response: Response) => Promise<T>): Promise<T> {
  if (timeoutMs <= 0) return consume(await fetch(input, init));

  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort(init.signal?.reason);
  if (init.signal?.aborted) abort();
  else init.signal?.addEventListener('abort', abort, { once: true });
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    const result = await consume(response);
    if (timedOut) throw new ApiRequestTimeoutError(timeoutMs);
    if (controller.signal.aborted) throw controller.signal.reason;
    return result;
  } catch (error) {
    if (timedOut) throw new ApiRequestTimeoutError(timeoutMs);
    throw error;
  } finally {
    globalThis.clearTimeout(timer);
    init.signal?.removeEventListener('abort', abort);
  }
}

export async function apiRequestWithHeaders<T>(pathname: string, init: ApiRequestInit = {}): Promise<{ data: T; headers: Headers; status: number }> {
  const { skipAuth = false, suppressUnauthorized = false, timeoutMs = API_REQUEST_TIMEOUT_MS, ...requestInit } = init;
  const headers = runtimeHeaders(requestInit.headers);
  if (requestInit.body && !(requestInit.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  const token = getAuthToken();
  if (!skipAuth && token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
  const { response, payload } = await fetchWithDeadline(`${getApiBaseUrl()}${pathname.startsWith('/') ? pathname : `/${pathname}`}`, {
    ...requestInit,
    headers,
  }, timeoutMs, async (response) => {
    const contentType = response.headers.get('content-type') || '';
    const payload = contentType.includes('application/json')
      ? await response.json().catch(() => null)
      : await response.text().catch(() => '');
    return { response, payload };
  });
  if (!response.ok) {
    if (!suppressUnauthorized && token && getAuthToken() === token
      && headers.get('Authorization') === `Bearer ${token}`
      && isAccountSessionRejection(response.status, payload)) notifyUnauthorized();
    const errorRecord = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
    const rawMessage = errorRecord?.error || errorRecord?.instructions || errorRecord?.message;
    const message = rawMessage ? String(rawMessage) : `Request failed with ${response.status}`;
    throw new ApiError(message, response.status, payload);
  }
  return { data: payload as T, headers: response.headers, status: response.status };
}

export async function apiRequest<T>(pathname: string, init: ApiRequestInit = {}): Promise<T> {
  return (await apiRequestWithHeaders<T>(pathname, init)).data;
}

export async function checkApiHealth(): Promise<{ status: string; version?: string; connectedAccounts?: number }> {
  // Health is intentionally public: it reports local process availability,
  // not AtrisHub identity or Premium entitlement.
  return fetchWithDeadline(`${getApiOrigin()}/health`, { headers: runtimeHeaders() }, HEALTH_REQUEST_TIMEOUT_MS, async (response) => {
    if (!response.ok) throw new ApiError(`Local service returned ${response.status}`, response.status);
    return response.json();
  });
}

export async function fetchSwarmBoard(
  agentId: string,
  beforeSeq?: number,
  limit = 50,
  base = `/manual/agents/${encodeURIComponent(agentId)}`,
): Promise<ManualSwarmBoardResponse> {
  const query = new URLSearchParams({ limit: String(limit) });
  if (beforeSeq !== undefined) query.set('beforeSeq', String(beforeSeq));
  return apiRequest<ManualSwarmBoardResponse>(
    `${base}/swarm/board?${query}`,
    { cache: 'no-store' },
  );
}

export async function fetchSubagentMessages(
  agentId: string,
  conversationId: string,
  params: { base?: string; anchor?: string; older?: boolean; known?: string; signal?: AbortSignal } = {},
): Promise<ManualChatSnapshot | { revision: string; messages?: never }> {
  const query = new URLSearchParams({ view: 'chat' });
  if (params.anchor) query.set('anchor', params.anchor);
  if (params.older && params.anchor) query.set('older', '1');
  if (params.known && !params.older) query.set('known', params.known);
  return apiRequest<ManualChatSnapshot | { revision: string; messages?: never }>(
    `${params.base ?? `/manual/agents/${encodeURIComponent(agentId)}`}/subagents/${encodeURIComponent(conversationId)}/messages?${query}`,
    { signal: params.signal, cache: 'no-store' },
  );
}

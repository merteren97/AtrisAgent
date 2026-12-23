import { invoke } from '@tauri-apps/api/core';
import {
  decodePairing,
  hasMobileCapability,
  RemoteClient,
  type MobileCapability,
  type MobileChangeDiff,
  type MobileChangesSummary,
  type MobileChatSnapshot,
  type MobileCreateManualResult,
  type MobileCreateOptionsResult,
  type MobileCreatePlanResult,
  type MobileEffectivePermissionV1,
  type MobileMarkdownPreviewResponse,
  type MobileStartMissionResult,
  type MobileThreadActivityV1,
  type MobileTrustProfile,
  type MobileWorkerApprovalBindingV1,
  type MobileWorkerApprovalDecisionResultV1,
  type MobileWorkerApprovalsV1,
  type MobileWorkersSummaryV1,
  type MobileWorkMode,
  type MobileMessage,
  type MobileMissionGraph,
  type MobilePlanBoardResponse,
  type MobilePlanChatState,
  type MobilePlanDocumentResponse,
  type MobilePlanMediaResponse,
  type MobilePlanningBoardSection,
  type MobileSwarmSummary,
  type RemoteMessageDelivery,
  type RemoteMessageResult,
} from '@atris-agent-code/remote';
import { hubToken } from './hub-auth';

export type AgentStatus = 'working' | 'waiting' | 'idle' | 'offline' | 'error' | 'unknown';
export interface WorkspacePlanSummary {
  totalItems: number;
  doneItems: number;
  inProgressItems: number;
  blockedItems: number;
}
export interface WorkspaceItem {
  id: string;
  title: string;
  status: string;
  updatedAt?: string;
  pinned?: boolean;
  boardSummary?: WorkspacePlanSummary;
}
export interface Workspace { id: string; name: string; path?: string; pinned?: boolean; orderIndex?: number; agents: Agent[]; plans?: WorkspaceItem[] | null; missions?: WorkspaceItem[] | null }
export interface PlanDetail { content: string; truncated: boolean }
export interface MissionDetail { description: string; tasks: Array<{ id: string; title: string; status: string; description: string }> }
export interface Agent { id: string; conversationId: string; name: string; model: string; modelId?: string; reasoning?: string; runtime: string; status: AgentStatus; summary?: string; updatedAt?: string; lastActivityAt?: string; createdAt?: string }
export interface Message { id: string; role: 'user' | 'assistant' | 'tool'; text: string; time?: string }
export interface Model { id: string; name: string; runtime: string; reasoning: string[]; available: boolean; selected?: boolean }
export interface Session { connected: boolean; pendingApproval?: boolean; desktopName?: string; accountName?: string; lastSeen?: string; capabilities?: string[] }
export interface Question { id: string; questions: Array<{ header: string; question: string; options: Array<{ label: string; description?: string }>; multiple?: boolean; custom?: boolean }> }
export interface AgentControls { questions: Question[]; autoApprove?: { available: boolean; enabled: boolean }; permissions?: { available: boolean; mode?: string; runtimeId?: string; threadId?: string; revision?: number; applying?: boolean; reason?: string }; preferredMode: string | null; memory: { nodes: Array<{ id: string; title: string; summary: string }>; unavailable?: boolean } }

interface StoredPairing {
  code: string;
  deviceId: string;
}

export const relay = import.meta.env.VITE_ATRIS_RELAY_URL || 'wss://agent.atrishub.com/remote/v1/ws';
const DEVICE_ID_KEY = 'atris.mobile.device-id.v1';
const PAIRING_STORAGE_KEY = 'atris.mobile.desktop-pairing.v1';

let paired = false;
let reconnecting: Promise<Session> | null = null;
let cachedPairing: string | null = null;
let cachedDeviceId: string | null = null;
let pairingHydrated = false;
let pairingHydration: Promise<void> | null = null;
let negotiatedCapabilities: string[] = [];

export function isNativeTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const client = new RemoteClient(undefined, () => {
  paired = false;
  negotiatedCapabilities = [];
  window.dispatchEvent(new Event('desktop-disconnected'));
});

export function setNegotiatedCapabilities(capabilities?: readonly string[]): void {
  negotiatedCapabilities = Array.isArray(capabilities) ? [...capabilities] : [];
}

export function hasCapability(cap: MobileCapability): boolean {
  return hasMobileCapability(negotiatedCapabilities, cap);
}

function safeLocalStorageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalStorageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

function safeLocalStorageRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

function parseStoredPairing(raw: string | null): StoredPairing | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredPairing> | null;
    if (parsed && typeof parsed === 'object' && typeof parsed.code === 'string' && parsed.code.trim()) {
      return {
        code: parsed.code,
        deviceId: typeof parsed.deviceId === 'string' && parsed.deviceId.trim() ? parsed.deviceId : crypto.randomUUID(),
      };
    }
  } catch {
    /* ignore malformed stored pairing */
  }
  return null;
}

export async function initPairing(): Promise<void> {
  if (pairingHydrated) return;
  if (!pairingHydration) {
    pairingHydration = (async () => {
      if (isNativeTauri()) {
        try {
          const raw = await invoke<string | null>('load_mobile_pairing');
          const parsed = parseStoredPairing(raw);
          if (parsed) {
            cachedPairing = parsed.code;
            cachedDeviceId = parsed.deviceId;
          } else {
            const legacyCode = safeLocalStorageGet(PAIRING_STORAGE_KEY);
            const legacyDeviceId = safeLocalStorageGet(DEVICE_ID_KEY);
            if (legacyCode && legacyCode.trim()) {
              const deviceId = legacyDeviceId && legacyDeviceId.trim() ? legacyDeviceId : crypto.randomUUID();
              cachedPairing = legacyCode;
              cachedDeviceId = deviceId;
              try {
                await invoke('save_mobile_pairing', { pairing: JSON.stringify({ code: legacyCode, deviceId }) });
                safeLocalStorageRemove(PAIRING_STORAGE_KEY);
                safeLocalStorageRemove(DEVICE_ID_KEY);
              } catch {
                /* Keep in-memory pairing usable even if keyring write fails. */
              }
            } else if (legacyDeviceId && legacyDeviceId.trim()) {
              cachedDeviceId = legacyDeviceId;
            }
          }
        } catch {
          const legacyCode = safeLocalStorageGet(PAIRING_STORAGE_KEY);
          const legacyDeviceId = safeLocalStorageGet(DEVICE_ID_KEY);
          if (legacyCode) cachedPairing = legacyCode;
          if (legacyDeviceId) cachedDeviceId = legacyDeviceId;
        }
      } else {
        cachedPairing = safeLocalStorageGet(PAIRING_STORAGE_KEY);
        cachedDeviceId = safeLocalStorageGet(DEVICE_ID_KEY);
      }
      pairingHydrated = true;
    })().finally(() => {
      pairingHydration = null;
    });
  }
  await pairingHydration;
}

function getDeviceId(): string {
  if (cachedDeviceId) return cachedDeviceId;
  if (!isNativeTauri()) {
    const existing = safeLocalStorageGet(DEVICE_ID_KEY);
    if (existing) {
      cachedDeviceId = existing;
      return existing;
    }
    const created = crypto.randomUUID();
    cachedDeviceId = created;
    safeLocalStorageSet(DEVICE_ID_KEY, created);
    return created;
  }
  const created = crypto.randomUUID();
  cachedDeviceId = created;
  return created;
}

function readSavedPairing(): string | null {
  if (cachedPairing) return cachedPairing;
  if (!pairingHydrated && !isNativeTauri()) {
    cachedPairing = safeLocalStorageGet(PAIRING_STORAGE_KEY);
    return cachedPairing;
  }
  return cachedPairing;
}

async function writeSavedPairing(code: string): Promise<void> {
  cachedPairing = code;
  const deviceId = getDeviceId();
  if (isNativeTauri()) {
    try {
      await invoke('save_mobile_pairing', { pairing: JSON.stringify({ code, deviceId }) });
    } catch {
      /* ignore */
    }
  } else {
    safeLocalStorageSet(PAIRING_STORAGE_KEY, code);
    safeLocalStorageSet(DEVICE_ID_KEY, deviceId);
  }
}

function clearSavedPairing(): void {
  cachedPairing = null;
  if (isNativeTauri()) {
    void invoke('delete_mobile_pairing').catch(() => {});
  }
  safeLocalStorageRemove(PAIRING_STORAGE_KEY);
}

export function hasSavedPairing(): boolean {
  return Boolean(readSavedPairing());
}

export function isPaired(): boolean {
  return paired;
}

export function isSocketOpen(): boolean {
  return client.isSocketOpen();
}

export function closeClient(): void {
  paired = false;
  negotiatedCapabilities = [];
  client.close();
}

export async function probeSession(timeoutMs = 5000): Promise<Session> {
  const status = await client.request<Session>('session', undefined, { timeoutMs });
  setNegotiatedCapabilities(status.capabilities);
  return status;
}

async function establishConnection(code: string, allowExpired: boolean): Promise<Session> {
  const token = hubToken();
  if (!token) throw new Error('Sign in to AtrisHub first.');
  const trimmed = code.trim();
  const pairing = decodePairing(trimmed, relay, allowExpired ? { allowExpired: true } : undefined);
  paired = false;
  negotiatedCapabilities = [];
  try {
    await client.connect(pairing, token, getDeviceId());
    const status = await probeSession(5000);
    if (!status.connected && !status.pendingApproval) throw new Error('Desktop could not verify this pairing.');
    paired = true;
    await writeSavedPairing(trimmed);
    return status;
  } catch (cause) {
    negotiatedCapabilities = [];
    client.close();
    throw cause;
  }
}

export async function connectDesktop(code: string): Promise<void> {
  await initPairing();
  await establishConnection(code, false);
}

export function disconnectDesktop(): void {
  paired = false;
  negotiatedCapabilities = [];
  clearSavedPairing();
  client.close();
}

export async function reconnectSavedPairing(): Promise<Session> {
  await initPairing();
  const saved = readSavedPairing();
  if (!saved || !hubToken()) {
    negotiatedCapabilities = [];
    return { connected: false };
  }
  if (!reconnecting) {
    reconnecting = establishConnection(saved, true).finally(() => {
      reconnecting = null;
    });
  }
  return reconnecting;
}

async function ensureSession(): Promise<Session> {
  await initPairing();
  if (paired) return probeSession(5000);
  return reconnectSavedPairing();
}

export const api = {
  initPairing,
  session: () => ensureSession(),
  workspaces: () => client.request<Workspace[]>('workspaces'),
  planDetail: (workspaceId: string, planId: string) => client.request<PlanDetail>('planDetail', { workspaceId, planId }),
  missionDetail: (workspaceId: string, missionId: string) => client.request<MissionDetail>('missionDetail', { workspaceId, missionId }),
  messages: (id: string) => client.request<Message[]>('messages', { agentId: id }),
  models: (id: string) => client.request<Model[]>('models', { agentId: id }),
  controls: (id: string) => client.request<AgentControls>('controls', { agentId: id }),
  replyQuestion: (agentId: string, questionId: string, answers: string[][]) => client.request('replyQuestion', { agentId, questionId, answers }),
  autoApprove: (agentId: string, enabled: boolean, expectedEnabled: boolean) => client.request('setAutoApprove', { agentId, enabled, expectedEnabled }),
  permissions: (agentId: string, mode: string, current: AgentControls, fullAccessConfirmed: boolean) => client.request('setPermissions', { agentId, ...current.permissions, mode, expectedMode: current.preferredMode, fullAccessConfirmed }),
  send: (workspaceId: string, agent: Agent, text: string, id: string, delivery?: RemoteMessageDelivery) =>
    client.request<RemoteMessageResult>('send', {
      agentId: agent.id,
      id,
      workspaceId,
      conversationId: agent.conversationId,
      text,
      ...(delivery ? { delivery } : {}),
    }),
  setModel: (agent: Agent, modelId: string, reasoning?: string) => client.request<Agent>('setModel', { agentId: agent.id, expectedModelId: agent.modelId, modelId, reasoning }),

  // Create-conversation RPC methods (capability: createConversation)
  createOptions: () => client.request<MobileCreateOptionsResult>('createOptions', {}),
  createManual: (params: {
    workspaceId: string;
    catalogId: string;
    conversationId?: string;
    agentId?: string;
    title?: string;
    reasoning?: string;
    isolated?: boolean;
    initialPrompt?: string;
  }) => client.request<MobileCreateManualResult>('createManual', params),
  startMission: (params: {
    workspaceId: string;
    request: string;
    clientMessageId?: string;
    teamTemplate?: string;
    trustProfile?: MobileTrustProfile;
    workMode?: MobileWorkMode;
  }) => client.request<MobileStartMissionResult>('startMission', params),
  createPlan: (params: { workspaceId: string; title: string; id?: string; initialPrompt?: string }) =>
    client.request<MobileCreatePlanResult>('createPlan', params),

  // Phase 4 typed remote RPC methods
  chatSnapshot: (agentId: string, options?: { anchor?: string; older?: boolean; limit?: number }) =>
    client.request<MobileChatSnapshot>('chatSnapshot', { agentId, ...(options ?? {}) }),
  markdownPreview: (params: { path: string; agentId?: string; workspaceId?: string }) =>
    client.request<MobileMarkdownPreviewResponse>('markdownPreview', params),
  steerInbox: (agentId: string, inboxId: string) =>
    client.request<{ ok: boolean }>('steerInbox', { agentId, inboxId }),
  cancelInbox: (agentId: string, inboxId: string) =>
    client.request<{ ok: boolean }>('cancelInbox', { agentId, inboxId }),
  swarmBoard: (agentId: string) =>
    client.request<MobileSwarmSummary>('swarmBoard', { agentId }),
  subagentMessages: (agentId: string, conversationId: string) =>
    client.request<MobileMessage[] | { messages: MobileMessage[] }>('subagentMessages', { agentId, conversationId }).then(
      (res) => (Array.isArray(res) ? res : res?.messages ?? []),
    ),
  changesSummary: (agentId: string) =>
    client.request<MobileChangesSummary>('changesSummary', { agentId }),
  changeFileDiff: (agentId: string, path: string) =>
    client.request<MobileChangeDiff>('changeFileDiff', { agentId, path }),
  resolveChange: (agentId: string, path: string, action: 'approve' | 'undo' | 'apply' | 'discard' | 'revert') =>
    client.request<{ ok: boolean }>('resolveChange', { agentId, path, action }),
  missionGraph: (workspaceId: string, missionId: string) =>
    client.request<MobileMissionGraph>('missionGraph', { workspaceId, missionId }),
  missionSend: (workspaceId: string, missionId: string, text: string, agentId?: string) =>
    client.request<{ ok: boolean }>('missionSend', { workspaceId, missionId, text, ...(agentId ? { agentId } : {}) }),
  replyMissionQuestion: (workspaceId: string, missionId: string, questionId: string, answers: string[][]) =>
    client.request<{ ok: boolean }>('replyMissionQuestion', { workspaceId, missionId, questionId, answers }),
  decideApproval: (
    workspaceId: string,
    missionId: string,
    approvalId: string,
    decision: 'approve' | 'reject' | boolean,
    note?: string,
  ) =>
    client.request<{ ok: boolean }>('decideApproval', {
      workspaceId,
      missionId,
      approvalId,
      decision: typeof decision === 'boolean' ? (decision ? 'approve' : 'reject') : decision,
      approved: decision === true || decision === 'approve',
      ...(note ? { note } : {}),
    }),
  usageLimits: () =>
    client.request<Record<string, unknown>>('usageLimits'),
  planBoard: (workspaceId: string, planId: string) =>
    client.request<MobilePlanBoardResponse>('planBoard', { workspaceId, planId }),
  planBoardSection: (workspaceId: string, planId: string, sectionId: string) =>
    client.request<MobilePlanningBoardSection>('planBoardSection', { workspaceId, planId, sectionId }),
  planDocument: (workspaceId: string, planId: string, path?: string, offset?: number, limit?: number) =>
    client.request<MobilePlanDocumentResponse>('planDocument', {
      workspaceId,
      planId,
      ...(path ? { path } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    }),
  planBoardUpdate: (workspaceId: string, planId: string, expectedRevision: string, op: Record<string, unknown>) =>
    client.request<MobilePlanBoardResponse>('planBoardUpdate', { workspaceId, planId, expectedRevision, op }),
  planMedia: (workspaceId: string, planId: string, path: string) =>
    client.request<MobilePlanMediaResponse>('planMedia', { workspaceId, planId, path }),
  planChatState: (workspaceId: string, planId: string, conversationId?: string) =>
    client.request<MobilePlanChatState>('planChatState', {
      workspaceId,
      planId,
      ...(conversationId ? { conversationId } : {}),
    }),
  planChatSend: (
    workspaceId: string,
    planId: string,
    text: string,
    options?: { conversationId?: string; delivery?: string },
  ) =>
    client.request<MobilePlanChatState>('planChatSend', {
      workspaceId,
      planId,
      text,
      ...(options?.conversationId ? { conversationId: options.conversationId } : {}),
      ...(options?.delivery ? { delivery: options.delivery } : {}),
    }),
  planChatApply: (workspaceId: string, planId: string, conversationId: string | undefined, proposalId: string) =>
    client.request<MobilePlanChatState>('planChatApply', {
      workspaceId,
      planId,
      ...(conversationId ? { conversationId } : {}),
      proposalId,
    }),
  planChatStop: (workspaceId: string, planId: string, conversationId?: string) =>
    client.request<{ ok: boolean }>('planChatStop', {
      workspaceId,
      planId,
      ...(conversationId ? { conversationId } : {}),
    }),
  planHandoff: (
    workspaceId: string,
    planId: string,
    target: 'manual' | 'orchestrator',
    options?: { catalogId?: string; reasoning?: string; idempotencyKey?: string },
  ) =>
    client.request<{ ok: boolean; conversationId?: string; targetId?: string }>('planHandoff', {
      workspaceId,
      planId,
      target,
      ...(options?.catalogId ? { catalogId: options.catalogId } : {}),
      ...(options?.reasoning ? { reasoning: options.reasoning } : {}),
      ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    }),
  hasCapability,
  getThreadActivityV1,
  getWorkersSummaryV1,
  getEffectivePermissionV1,
  getWorkerApprovalsV1,
  decideWorkerApprovalV1,
};

export async function getThreadActivityV1(params: {
  scope: 'manual' | 'mission';
  workspaceId: string;
  agentId?: string;
  missionId?: string;
  limit?: number;
}): Promise<MobileThreadActivityV1 | null> {
  if (!hasCapability('thread.activity.v1')) return null;
  return client.request<MobileThreadActivityV1>('threadActivityV1', params);
}

export async function getWorkersSummaryV1(params: {
  scope: 'manual' | 'mission';
  workspaceId: string;
  agentId?: string;
  missionId?: string;
}): Promise<MobileWorkersSummaryV1 | null> {
  if (!hasCapability('workers.summary.v1')) return null;
  return client.request<MobileWorkersSummaryV1>('workersSummaryV1', params);
}

export async function getEffectivePermissionV1(params: {
  scopeKey: string;
  runtimeType: string;
  role?: string;
  requestedMode?: string;
  workspaceId?: string;
  sessionId?: string;
}): Promise<MobileEffectivePermissionV1 | null> {
  if (!hasCapability('permissions.effective.v1')) return null;
  return client.request<MobileEffectivePermissionV1>('permissionsEffectiveV1', params);
}

export async function getWorkerApprovalsV1(params: {
  workspaceId: string;
  agentId: string;
}): Promise<MobileWorkerApprovalsV1 | null> {
  if (!hasCapability('workers.approval.v1')) return null;
  return client.request<MobileWorkerApprovalsV1>('workerApprovalsV1', params);
}

export async function decideWorkerApprovalV1(params: {
  workspaceId: string;
  agentId: string;
  approvalId: string;
  decision: 'approved' | 'rejected';
  expectedBinding: MobileWorkerApprovalBindingV1;
}): Promise<MobileWorkerApprovalDecisionResultV1> {
  if (!hasCapability('workers.approval.v1')) {
    throw new Error('Desktop host does not support remote worker approvals (workers.approval.v1).');
  }
  return client.request<MobileWorkerApprovalDecisionResultV1>('decideWorkerApprovalV1', params);
}

import { invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { createPairing, encodePairing, RemoteHost, type DeviceConnection, type MobileCapability, type SocketFactory } from '@atris-agent-code/remote';
import { apiRequest } from './api-client';
import { RemoteAgentCommands } from './remote-agent-commands';
import { createRemoteAgentHost } from './remote-agent-host';
import { CREATE_MUTATING_METHODS, handleCreateMobileRpc } from './mobile-rpc-create';
import { handleManualMobileRpc, MANUAL_MUTATING_METHODS } from './mobile-rpc-manual';
import { handleOrchestratorMobileRpc, ORCHESTRATOR_MUTATING_METHODS } from './mobile-rpc-orchestrator';
import { handlePlanningMobileRpc, PLANNING_MUTATING_METHODS, summarizeWorkspacePlans } from './mobile-rpc-planning';
import type { ManualAgent, ManualConversation, ManualMessage } from '@/stores/manual-store';
import { useManualStore } from '@/stores/manual-store';
import { useAccountStore } from '@/stores/account-store';
import { orderWorkspaces, useWorkspaceStore } from '@/stores/workspace-store';
import { isTauriRuntime } from './secure-storage';

export const MOBILE_CAPABILITIES: MobileCapability[] = [
  'chatSnapshot',
  'steer',
  'swarm',
  'changes',
  'missionGraph',
  'planningBoard',
  'planChat',
  'planHandoff',
  'createConversation',
  'markdownPreview',
  'thread.activity.v1',
  'workers.summary.v1',
  'permissions.effective.v1',
  'workers.approval.v1',
];

const defaultRelay = import.meta.env?.VITE_ATRIS_RELAY_URL || 'wss://agent.atrishub.com/remote/v1/ws';
const MOBILE_HOST_SECRET_REF = 'session:mobile-host-v1';
const LEGACY_STORAGE_KEY = 'atris.desktop.mobile-host.v1';
const RECONNECT_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
const HOST_REPLACED_CLOSE_CODE = 4009;
interface PersistedMobileHost { hostId: string; secret: string; relay: string; approvedDevices: DeviceConnection[] }
export type MobileHostStatus = 'disabled' | 'connecting' | 'reconnecting' | 'online' | 'error';
interface MobileHostState { status: MobileHostStatus; code: string; error: string; devices: DeviceConnection[]; expiresAt: number; reconnectAttempt: number }
export interface StartMobileHostOptions { resetPairing?: boolean; openPairingWindow?: boolean; socketFactory?: SocketFactory }
export const useMobileHost = create<MobileHostState>(() => ({ status: 'disabled', code: '', error: '', devices: [], expiresAt: 0, reconnectAttempt: 0 }));
let host: RemoteHost | undefined;
let generation = 0;
let activeToken = '';
let activeRelay = defaultRelay;
let activeSocketFactory: SocketFactory | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectAttempt = 0;
let wakeListenersCleanup: (() => void) | undefined;
let cachedPersistedHost: PersistedMobileHost | null = null;

function getReconnectDelayMs(attempt: number): number {
  const base = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
  const jitter = 0.85 + Math.random() * 0.3;
  return Math.round(base * jitter);
}

function clearReconnectTimer(): void {
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
}

function markDevicesOffline(devices: DeviceConnection[]): DeviceConnection[] {
  return devices
    .filter(device => device.approved)
    .map(device => ({ ...device, online: false }));
}

function parsePersistedHost(raw: string | null | undefined): PersistedMobileHost | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedMobileHost>;
    if (!parsed || typeof parsed.hostId !== 'string' || !/^[0-9a-f-]{36}$/i.test(parsed.hostId) || typeof parsed.secret !== 'string' || !parsed.secret || typeof parsed.relay !== 'string' || !parsed.relay) return null;
    const approvedDevices = Array.isArray(parsed.approvedDevices)
      ? parsed.approvedDevices
          .filter((d): d is DeviceConnection => Boolean(d && typeof d.id === 'string' && typeof d.username === 'string' && d.approved === true))
          .map(d => ({ id: d.id, username: d.username, approved: true, online: false, ...(typeof d.deviceId === 'string' && d.deviceId ? { deviceId: d.deviceId } : {}) }))
      : [];
    return { hostId: parsed.hostId, secret: parsed.secret, relay: parsed.relay, approvedDevices };
  } catch {
    return null;
  }
}

function purgeLegacyLocalStorage(): void {
  if (typeof localStorage === 'undefined') return;
  try { localStorage.removeItem(LEGACY_STORAGE_KEY); } catch { /* ignore */ }
}

async function hydratePersistedHost(): Promise<PersistedMobileHost | null> {
  if (isTauriRuntime()) {
    try {
      const stored = await invoke<string | null>('read_local_secret', { secretRef: MOBILE_HOST_SECRET_REF });
      const parsed = parsePersistedHost(stored);
      if (parsed) {
        cachedPersistedHost = parsed;
        purgeLegacyLocalStorage();
        return parsed;
      }
    } catch {
      /* fall through to legacy migration check or cached state */
    }
    // One-time migration from legacy plaintext localStorage into OS secure storage (DPAPI / keyring).
    if (typeof localStorage !== 'undefined') {
      try {
        const legacy = parsePersistedHost(localStorage.getItem(LEGACY_STORAGE_KEY));
        if (legacy) {
          purgeLegacyLocalStorage();
          writePersistedHost(legacy);
          return legacy;
        }
      } catch {
        /* ignore */
      }
    }
  }
  return cachedPersistedHost;
}

function readPersistedHost(): PersistedMobileHost | null {
  return cachedPersistedHost;
}

function writePersistedHost(data: PersistedMobileHost): void {
  cachedPersistedHost = data;
  purgeLegacyLocalStorage();
  if (isTauriRuntime()) {
    void invoke('store_local_secret', {
      secretRef: MOBILE_HOST_SECRET_REF,
      value: JSON.stringify(data),
    }).catch(() => { /* ignore secure storage errors */ });
  }
}

function syncApprovedDevices(devices: DeviceConnection[]): void {
  const current = readPersistedHost();
  if (!current) return;
  const approvedDevices = devices
    .filter(device => device.approved)
    .map(device => ({ id: device.id, username: device.username, approved: true, online: false, ...(device.deviceId ? { deviceId: device.deviceId } : {}) }));
  writePersistedHost({ ...current, approvedDevices });
}

function clearPersistedHost(): void {
  cachedPersistedHost = null;
  purgeLegacyLocalStorage();
  if (isTauriRuntime()) {
    void invoke('delete_local_secret', { secretRef: MOBILE_HOST_SECRET_REF }).catch(() => { /* ignore */ });
  }
}

async function startMobileTerminal(request: unknown, agentId: string) {
  // Even an unselected terminal must answer the CLI's cursor and device queries.
  const { ensureManualTerminal } = await import('@/components/manual/manual-terminal');
  await invoke('manual_terminal_start', { request });
  try {
    ensureManualTerminal(agentId, true);
  } catch (error) {
    await invoke('manual_terminal_close', { id: agentId }).catch(() => {});
    throw error;
  }
}

async function waitForTerminalInput(id: string) {
  // Only poll readiness. A paste with a lost acknowledgement must never be repeated.
  const deadline = Date.now() + 8000;
  for (;;) {
    const snapshot = await invoke<{status: string; inputReady?: boolean | null}>(
      'manual_terminal_snapshot', { id, after: 0, statusOnly: true },
    );
    if (snapshot.status !== 'open' || snapshot.inputReady !== false || Date.now() >= deadline) return snapshot;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

const commands = new RemoteAgentCommands(createRemoteAgentHost({
  conversations: workspaceId => apiRequest<ManualConversation[]>(`/manual/conversations?workspaceId=${encodeURIComponent(workspaceId)}`),
  terminalStatus: waitForTerminalInput,
  codexActivity: id => apiRequest(`/manual/agents/${encodeURIComponent(id)}/activity`),
  writeMessage: (id, text) => invoke('manual_terminal_write', { id, data: text, paste: true }),
  sendPrompt: (id, text, delivery, expectedTurnId) => apiRequest(`/manual/agents/${encodeURIComponent(id)}/prompt`, { method: 'POST', body: JSON.stringify({ text, delivery, expectedTurnId }) }),
}));
function required(value: unknown): string { if (typeof value !== 'string' || !value || value.length > 200) throw new Error('Invalid identifier'); return value; }
async function findAgent(id: string): Promise<{ agent: ManualAgent; workspaceId: string }> {
  const workspaces = await apiRequest<Array<{ id: string }>>('/workspaces');
  for (const workspace of workspaces) {
    const conversations = await apiRequest<ManualConversation[]>(`/manual/conversations?workspaceId=${encodeURIComponent(workspace.id)}`);
    for (const conversation of conversations) { const agent = conversation.agents.find(item => item.id === id); if (agent) return { agent, workspaceId: workspace.id }; }
  }
  throw new Error('Agent no longer exists.');
}
async function agentView(agent: ManualAgent) {
  const status = await invoke<{ status: string; inputReady?: boolean }>('manual_terminal_snapshot', { id: agent.id, after: 0, statusOnly: true });
  const activity = status.status === 'open' ? await apiRequest<{ state: string; at?: string }>(`/manual/agents/${agent.id}/activity`) : { state: 'offline', at: undefined };
  const model = useAccountStore.getState().discoveredModels.find(value => value.catalogId === agent.catalogId);
  const updatedAt = (typeof activity.at === 'string' && activity.at.trim()) || (typeof agent.createdAt === 'string' && agent.createdAt.trim()) || undefined;
  return {
    id: agent.id,
    conversationId: agent.conversationId,
    name: agent.name,
    model: model?.name || agent.model,
    modelId: agent.catalogId,
    reasoning: agent.reasoning,
    runtime: agent.runtimeType,
    status: status.status !== 'open' ? 'offline' : status.inputReady === false || activity.state === 'attention' ? 'waiting' : activity.state === 'working' ? 'working' : ['ready', 'completed'].includes(activity.state) ? 'idle' : 'unknown',
    ...(updatedAt ? { updatedAt } : {}),
  };
}

const AGENT_MUTATING_METHODS = new Set<string>(['send', 'setModel', 'replyQuestion', 'setPermissions', 'setAutoApprove', ...MANUAL_MUTATING_METHODS]);
const PLANNING_MUTATING_SET = new Set<string>(PLANNING_MUTATING_METHODS);
const ORCHESTRATOR_MUTATING_SET = new Set<string>(ORCHESTRATOR_MUTATING_METHODS);
const CREATE_MUTATING_SET = new Set<string>(CREATE_MUTATING_METHODS);

function mutationLockKey(method: string, params: Record<string, unknown>): string {
  if (CREATE_MUTATING_SET.has(method)) {
    const clientId = [params.clientMessageId, params.clientId, params.id, params.conversationId].find(value => typeof value === 'string' && value) as string | undefined;
    return `create:${method}:${required(params.workspaceId)}:${clientId ? clientId.slice(0, 200) : 'new'}`;
  }
  if (AGENT_MUTATING_METHODS.has(method)) return `agent:${required(params.agentId)}`;
  if (PLANNING_MUTATING_SET.has(method)) return `plan:${required(params.workspaceId)}:${required(params.planId)}`;
  if (ORCHESTRATOR_MUTATING_SET.has(method)) return `mission:${required(params.missionId)}`;
  return '';
}

const activeMutations = new Set<string>();
export async function handleMobileRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
  const key = mutationLockKey(method, params);
  if (key && activeMutations.has(key)) throw new Error('Another remote action is in progress for this target.');
  if (key) activeMutations.add(key);
  try { return await executeMobileRequest(method, params); }
  finally { if (key) activeMutations.delete(key); }
}
async function executeMobileRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
  if (method === 'session') return { connected: true, desktopName: 'AtrisAgent Desktop', capabilities: MOBILE_CAPABILITIES };
  if (method === 'workspaces') {
    const rawWorkspaces = await apiRequest<Array<{ id: string; name: string; path?: string }>>('/workspaces');
    const { workspaceOrder, pinnedWorkspaceIds } = useWorkspaceStore.getState();
    const pinnedSet = new Set(pinnedWorkspaceIds);
    const orderedWorkspaces = orderWorkspaces(rawWorkspaces, workspaceOrder, pinnedWorkspaceIds);
    return Promise.all(orderedWorkspaces.map(async (workspace, orderIndex) => {
      const conversations = await apiRequest<ManualConversation[]>(`/manual/conversations?workspaceId=${encodeURIComponent(workspace.id)}`);
      const [plans, missions] = await Promise.all([
        summarizeWorkspacePlans(workspace.id, apiRequest).catch(() => null),
        apiRequest<Array<{ id: string; title: string; status: string; updatedAt?: string; createdAt?: string }>>(`/missions?workspaceId=${encodeURIComponent(workspace.id)}`)
          .then(items => items.map(({ id, title, status, updatedAt, createdAt }) => {
            const stamp = (typeof updatedAt === 'string' && updatedAt.trim()) || (typeof createdAt === 'string' && createdAt.trim()) || undefined;
            return { id, title, status, ...(stamp ? { updatedAt: stamp } : {}) };
          }))
          .catch(() => null),
      ]);
      return {
        id: workspace.id,
        name: workspace.name,
        pinned: pinnedSet.has(workspace.id),
        orderIndex,
        agents: await Promise.all(conversations.flatMap(conversation => conversation.agents).map(agentView)),
        plans,
        missions,
      };
    }));
  }
  const planningResult = await handlePlanningMobileRpc(method, params, { apiRequest, required });
  if (planningResult.handled) return planningResult.result;
  const orchestratorResult = await handleOrchestratorMobileRpc(method, params, { apiRequest, required });
  if (orchestratorResult.handled) return orchestratorResult.result;
  const createResult = await handleCreateMobileRpc(method, params, {
    apiRequest,
    required,
    startTerminal: startMobileTerminal,
    sendManualPrompt: command => commands.send(command),
  });
  if (createResult.handled) {
    if (method === 'createManual') {
      const workspaceId = (createResult.result as { workspaceId: string }).workspaceId;
      await useManualStore.getState().refresh(workspaceId).catch(() => {});
    }
    return createResult.result;
  }
  const manualResult = await handleManualMobileRpc(method, params, { apiRequest, findAgent, required });
  if (manualResult.handled) return manualResult.result;
  if (method === 'planDetail') {
    const workspaceId = required(params.workspaceId); const planId = required(params.planId);
    const plans = await apiRequest<Array<{ id: string; archivedAt: string | null }>>(`/workspaces/${encodeURIComponent(workspaceId)}/plans`);
    if (!plans.some(plan => plan.id === planId && !plan.archivedAt)) throw new Error('Plan no longer exists.');
    const document = await apiRequest<{ content: string }>(`/workspaces/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(planId)}/document?path=plan.md`);
    return { content: document.content.slice(0, 100_000), truncated: document.content.length > 100_000 };
  }
  if (method === 'missionDetail') {
    const workspaceId = required(params.workspaceId); const missionId = required(params.missionId);
    const result = await apiRequest<{ mission?: { workspaceId: string; description?: string }; tasks?: Array<{ id: string; title: string; status: string; description?: string }> }>(`/missions/${encodeURIComponent(missionId)}`);
    if (!result.mission || result.mission.workspaceId !== workspaceId) throw new Error('Mission no longer exists in this workspace.');
    return { description: (result.mission.description || '').slice(0, 20_000), tasks: (result.tasks || []).slice(0, 100).map(task => ({ id: task.id, title: task.title, status: task.status, description: (task.description || '').slice(0, 2000) })) };
  }
  const { agent, workspaceId } = await findAgent(required(params.agentId));
  if (method === 'controls') {
    const transcript = await apiRequest<{ questions?: unknown[]; autoApprove?: unknown }>(`/manual/agents/${agent.id}/messages`);
    const permissions = agent.runtimeType === 'codex' ? await apiRequest(`/manual/agents/${agent.id}/permissions/live`) : undefined;
    const memory = await apiRequest<{ nodes: Array<{ id: string; title: string; summary: string }> }>(`/manual/conversations/${agent.conversationId}/memory?agentId=${agent.id}`).then(value => ({ nodes: value.nodes.slice(-30).map(node => ({ id: node.id, title: node.title, summary: node.summary.slice(0, 4000) })) })).catch(() => ({ nodes: [], unavailable: true }));
    return { questions: transcript.questions || [], autoApprove: transcript.autoApprove, permissions, preferredMode: agent.codexPermissionMode || null, memory };
  }
  if (method === 'replyQuestion') {
    if (!Array.isArray(params.answers) || params.answers.length > 20 || params.answers.some(answers => !Array.isArray(answers) || answers.length > 30 || answers.some(answer => typeof answer !== 'string' || answer.length > 4000))) throw new Error('Invalid answers.');
    return apiRequest(`/manual/agents/${agent.id}/questions/${encodeURIComponent(required(params.questionId))}/reply`, { method: 'POST', body: JSON.stringify({ answers: params.answers }) });
  }
  if (method === 'setAutoApprove') {
    if (agent.runtimeType !== 'opencode' || typeof params.enabled !== 'boolean') throw new Error('Unsupported permission mode.');
    const current = await apiRequest<{ autoApprove?: { available: boolean; enabled: boolean } }>(`/manual/agents/${agent.id}/messages`);
    if (!current.autoApprove?.available || current.autoApprove.enabled !== params.expectedEnabled) throw new Error('Permission mode changed. Refresh first.');
    return apiRequest(`/manual/agents/${agent.id}/auto-approve`, { method: 'POST', body: JSON.stringify({ enabled: params.enabled }) });
  }
  if (method === 'setPermissions') {
    if (agent.runtimeType !== 'codex' || !['ask-for-approval', 'approve-for-me', 'full-access', 'read-only'].includes(String(params.mode))) throw new Error('Unsupported permission mode.');
    return apiRequest(`/manual/agents/${agent.id}/permissions/live`, { method: 'POST', body: JSON.stringify({ mode: params.mode, runtimeId: params.runtimeId, threadId: params.threadId, revision: params.revision, expectedMode: params.expectedMode, fullAccessConfirmed: params.fullAccessConfirmed === true }) });
  }
  if (method === 'messages') {
    const result = await apiRequest<{ messages: ManualMessage[] }>(`/manual/agents/${agent.id}/messages`);
    // Bound encrypted responses to mobile-friendly pages. No raw CLI credentials.
    let remaining = 180_000;
    return result.messages.slice(-100).map(message => ({ id: message.id, role: message.role, text: message.text.length > 20_000 ? `[…earlier content omitted on mobile]\n${message.text.slice(-20_000)}` : message.text })).reverse().filter(message => { remaining -= new TextEncoder().encode(message.text).length; return remaining >= 0; }).reverse();
  }
  if (method === 'send') {
    if (params.workspaceId !== workspaceId || params.conversationId !== agent.conversationId) throw new Error('Agent context changed. Refresh the workspace.');
    return commands.send({ id: params.id, workspaceId, conversationId: agent.conversationId, agentId: agent.id, text: params.text, ...(params.delivery !== undefined ? { delivery: params.delivery } : {}) });
  }
  if (method === 'models') return useAccountStore.getState().discoveredModels.filter(model => model.accountProfileId === agent.accountProfileId && model.runtimeType === agent.runtimeType).map(model => ({ id: model.catalogId, name: model.name, runtime: model.runtimeType, reasoning: model.supportedReasoning, available: model.available, selected: model.catalogId === agent.catalogId }));
  if (method === 'setModel') {
    // Other providers require restarting the existing native session, exactly
    // as desktop controls do. Never interrupt a running or waiting turn.
    const selected = useAccountStore.getState().discoveredModels.find(model => model.catalogId === params.modelId && model.accountProfileId === agent.accountProfileId && model.runtimeType === agent.runtimeType && model.available && model.availability === 'available');
    if (!selected || agent.catalogId !== params.expectedModelId) throw new Error('Model selection changed or is unavailable. Refresh first.');
    if (params.reasoning !== undefined && !selected.supportedReasoning.includes(params.reasoning as never)) throw new Error('Unsupported reasoning level.');
    if (agent.runtimeType !== 'opencode') {
      const activity = await apiRequest<{ state: string }>(`/manual/agents/${agent.id}/activity`);
      if (!['ready', 'completed'].includes(activity.state)) throw new Error('Wait until the current turn is confirmed idle before changing this CLI model.');
      await invoke('manual_terminal_close', { id: agent.id });
      await apiRequest(`/manual/agents/${agent.id}/coordination`, { method: 'DELETE' });
    }
    const updated = await apiRequest<ManualAgent>(`/manual/agents/${agent.id}/model`, { method: 'PATCH', body: JSON.stringify({ catalogId: required(params.modelId), expectedCatalogId: required(params.expectedModelId), reasoning: params.reasoning, live: true }) });
    if (agent.runtimeType !== 'opencode') {
      const request = await apiRequest<{ codexRuntimeId?: string }>(`/manual/agents/${agent.id}/launch`, { method: 'POST' });
      try { await startMobileTerminal(request, agent.id); }
      catch (cause) {
        if (request.codexRuntimeId) await apiRequest(`/manual/agents/${agent.id}/codex-runtime`, { method: 'DELETE', body: JSON.stringify({ runtimeId: request.codexRuntimeId }) }).catch(() => {});
        await apiRequest(`/manual/agents/${agent.id}/coordination`, { method: 'DELETE' }).catch(() => {});
        throw cause;
      }
    }
    await useManualStore.getState().refresh(workspaceId);
    return agentView(updated);
  }
  throw new Error('Unsupported remote operation.');
}

function scheduleReconnect(expectedGeneration: number, delayMs: number): void {
  clearReconnectTimer();
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    if (expectedGeneration !== generation || !activeToken || !readPersistedHost()) return;
    void connectMobileHost(expectedGeneration, { openPairingWindow: false });
  }, delayMs);
}

function triggerImmediateReconnect(): void {
  const state = useMobileHost.getState();
  if (!activeToken || !readPersistedHost()) return;
  if (state.status !== 'reconnecting') return;
  clearReconnectTimer();
  reconnectAttempt = 0;
  void connectMobileHost(generation, { openPairingWindow: false });
}

function installWakeListeners(): void {
  if (wakeListenersCleanup) return;
  const cleanups: Array<() => void> = [];
  const onWake = () => { triggerImmediateReconnect(); };
  const onVisibility = () => {
    if (typeof document !== 'undefined' && !document.hidden) {
      triggerImmediateReconnect();
    }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', onWake);
    window.addEventListener('focus', onWake);
    cleanups.push(() => {
      window.removeEventListener('online', onWake);
      window.removeEventListener('focus', onWake);
    });
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibility);
    cleanups.push(() => {
      document.removeEventListener('visibilitychange', onVisibility);
    });
  }
  wakeListenersCleanup = () => {
    for (const fn of cleanups) fn();
  };
}

async function connectMobileHost(current: number, options?: { resetPairing?: boolean; openPairingWindow?: boolean }): Promise<void> {
  if (current !== generation || !activeToken) return;
  const existing = options?.resetPairing ? null : await hydratePersistedHost();
  if (current !== generation || !activeToken) return;
  const base = existing && existing.relay === activeRelay
    ? {
        version: 1 as const,
        relay: existing.relay,
        hostId: existing.hostId,
        secret: existing.secret,
        expiresAt: options?.openPairingWindow ? Date.now() + 10 * 60_000 : 0,
      }
    : createPairing(activeRelay);
  const initialApproved = existing && existing.relay === activeRelay ? existing.approvedDevices : [];
  if (!existing || existing.relay !== activeRelay || options?.resetPairing) {
    writePersistedHost({ hostId: base.hostId, secret: base.secret, relay: base.relay, approvedDevices: initialApproved });
  }
  useMobileHost.setState(prev => ({
    status: prev.status === 'reconnecting' ? 'reconnecting' : 'connecting',
    error: prev.status === 'reconnecting' ? prev.error : '',
    devices: initialApproved,
    expiresAt: base.expiresAt,
  }));
  const next = new RemoteHost(
    base,
    handleMobileRequest,
    devices => {
      if (current !== generation || host !== next) return;
      useMobileHost.setState({ devices });
      if (useMobileHost.getState().status === 'online') syncApprovedDevices(devices);
    },
    activeSocketFactory,
    (code, reason) => {
      if (current !== generation || host !== next) return;
      host = undefined;
      if (code === HOST_REPLACED_CLOSE_CODE) {
        clearReconnectTimer();
        reconnectAttempt = 0;
        useMobileHost.setState(prev => ({
          status: 'error',
          error: 'Connected in another window. Close the other window or reconnect here.',
          code: '',
          expiresAt: 0,
          reconnectAttempt: 0,
          devices: markDevicesOffline(prev.devices),
        }));
        return;
      }
      if (!activeToken || !readPersistedHost()) {
        useMobileHost.setState(prev => ({
          status: 'disabled',
          error: '',
          code: '',
          expiresAt: 0,
          reconnectAttempt: 0,
          devices: markDevicesOffline(prev.devices),
        }));
        return;
      }
      const delay = getReconnectDelayMs(reconnectAttempt);
      reconnectAttempt++;
      useMobileHost.setState(prev => ({
        status: 'reconnecting',
        error: reason ? `Relay disconnected (${reason}). Reconnecting…` : 'Relay disconnected. Reconnecting…',
        code: '',
        expiresAt: 0,
        reconnectAttempt,
        devices: markDevicesOffline(prev.devices),
      }));
      scheduleReconnect(current, delay);
    },
    initialApproved,
  );
  host = next;
  try {
    await next.connect(activeToken);
    if (current === generation && host === next) {
      reconnectAttempt = 0;
      useMobileHost.setState({
        status: 'online',
        code: base.expiresAt > 0 ? encodePairing(base) : '',
        error: '',
        expiresAt: base.expiresAt,
        reconnectAttempt: 0,
      });
    }
  } catch (cause) {
    if (current !== generation || host !== next) return;
    host = undefined;
    next.close();
    if (!activeToken || !readPersistedHost()) {
      useMobileHost.setState({
        status: 'error',
        error: cause instanceof Error ? cause.message : 'Could not connect to relay.',
        code: '',
        expiresAt: 0,
        reconnectAttempt: 0,
        devices: initialApproved,
      });
      return;
    }
    const delay = getReconnectDelayMs(reconnectAttempt);
    reconnectAttempt++;
    useMobileHost.setState({
      status: 'reconnecting',
      error: cause instanceof Error ? cause.message : 'Could not connect to relay.',
      code: '',
      expiresAt: 0,
      reconnectAttempt,
      devices: initialApproved,
    });
    scheduleReconnect(current, delay);
  }
}

export async function startMobileHost(token: string, relay = defaultRelay, options?: StartMobileHostOptions): Promise<void> {
  if (!isTauriRuntime()) { useMobileHost.setState({ status: 'error', error: 'Mobile access requires the installed desktop app.' }); return; }
  clearReconnectTimer();
  generation++;
  host?.close();
  host = undefined;
  reconnectAttempt = 0;
  activeToken = token;
  activeRelay = relay;
  activeSocketFactory = options?.socketFactory;
  installWakeListeners();
  await connectMobileHost(generation, {
    resetPairing: options?.resetPairing,
    openPairingWindow: options?.openPairingWindow,
  });
}

export async function restoreMobileHost(token: string, relay = defaultRelay, options?: { socketFactory?: SocketFactory }): Promise<void> {
  if (!isTauriRuntime()) return;
  const existing = await hydratePersistedHost();
  if (!existing) return;
  const status = useMobileHost.getState().status;
  if (host && (status === 'online' || status === 'connecting')) return;
  await startMobileHost(token, existing.relay || relay, {
    openPairingWindow: false,
    socketFactory: options?.socketFactory,
  });
}

export async function reconnectMobileHost(): Promise<void> {
  if (!isTauriRuntime() || !activeToken || !readPersistedHost()) return;
  clearReconnectTimer();
  generation++;
  host?.close();
  host = undefined;
  reconnectAttempt = 0;
  await connectMobileHost(generation, { openPairingWindow: false });
}

export function approveMobile(id: string): void { host?.approve(id); }

export function revokeMobile(id: string): void {
  const current = readPersistedHost();
  if (current) {
    writePersistedHost({
      ...current,
      approvedDevices: current.approvedDevices.filter(device => device.id !== id),
    });
  }
  useMobileHost.setState(prev => ({
    devices: prev.devices.filter(device => device.id !== id),
  }));
  host?.disconnectDevice(id);
}

export function disconnectMobileHost(): void {
  generation++;
  clearReconnectTimer();
  reconnectAttempt = 0;
  activeToken = '';
  activeSocketFactory = undefined;
  wakeListenersCleanup?.();
  wakeListenersCleanup = undefined;
  host?.close();
  host = undefined;
  useMobileHost.setState({ status: 'disabled', code: '', error: '', devices: [], expiresAt: 0, reconnectAttempt: 0 });
}

export function stopMobileHost(): void { clearPersistedHost(); disconnectMobileHost(); }

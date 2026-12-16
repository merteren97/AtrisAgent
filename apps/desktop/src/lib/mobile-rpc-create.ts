import {
  budgetJsonArray,
  isMobileTrustProfile,
  isMobileWorkMode,
  truncateUtf8,
  utf8ByteLength,
  type MobileCreateManualResult,
  type MobileCreateModelOption,
  type MobileCreateOptionsResult,
  type MobileCreatePlanResult,
  type MobileCreateRuntimeOption,
  type MobileStartMissionResult,
  type MobileTeamTemplateOption,
  type MobileTrustProfile,
} from '@atris-agent-code/remote';

export interface CreateRpcDeps {
  apiRequest: <T>(path: string, init?: RequestInit) => Promise<T>;
  required: (value: unknown) => string;
  /** Starts the native terminal for a launch request (Tauri `manual_terminal_start`). */
  startTerminal: (request: unknown, agentId: string) => Promise<unknown>;
  /** Optional best-effort sender for the first manual prompt. */
  sendManualPrompt?: (input: { id: string; workspaceId: string; conversationId: string; agentId: string; text: string }) => Promise<{ status: 'delivered' | 'rejected' | 'unknown' }>;
  randomUUID?: () => string;
}

export const CREATE_MUTATING_METHODS = ['createManual', 'startMission', 'createPlan'] as const;
const CREATE_METHODS = new Set<string>(['createOptions', ...CREATE_MUTATING_METHODS]);

const CREATE_OPTIONS_MAX_BYTES = 120_000;
const MAX_TITLE_CHARS = 200;
const MAX_PROMPT_CHARS = 32_000;
const MAX_REQUEST_CHARS = 32_000;
const MAX_MODELS = 300;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EXECUTION_MODE_BY_TRUST: Record<MobileTrustProfile, string> = {
  ask: 'candidate',
  review: 'review_driven',
  auto: 'autonomous',
};

interface RawRuntime { runtimeType?: string; name?: string; installation?: { installed?: boolean; error?: string } }
interface RawModel {
  catalogId?: string; displayName?: string; runtimeId?: string; availability?: string;
  supportedReasoning?: unknown; defaultReasoning?: string;
}
interface RawTemplate { id?: string; name?: string; description?: string; isDefault?: boolean }
interface RawWorkspace { id: string }

function str(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value ? value.slice(0, max) : undefined;
}

function boundedText(value: unknown, label: string, max: number, requiredField: boolean): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (requiredField) throw new Error(`${label} is required.`);
    return undefined;
  }
  if (typeof value !== 'string') throw new Error(`Invalid ${label}.`);
  const trimmed = value.trim();
  if (!trimmed) {
    if (requiredField) throw new Error(`${label} is required.`);
    return undefined;
  }
  if (trimmed.length > max) throw new Error(`${label} is too long.`);
  return trimmed;
}

function optionalUuid(value: unknown, label: string, deps: CreateRpcDeps): string {
  if (value === undefined || value === null || value === '') return (deps.randomUUID ?? (() => crypto.randomUUID()))();
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw new Error(`Invalid ${label}.`);
  return value;
}

async function requireWorkspace(params: Record<string, unknown>, deps: CreateRpcDeps): Promise<string> {
  const workspaceId = deps.required(params.workspaceId);
  const workspaces = await deps.apiRequest<RawWorkspace[]>('/workspaces');
  if (!Array.isArray(workspaces) || !workspaces.some(item => item && item.id === workspaceId)) {
    throw new Error('Workspace no longer exists.');
  }
  return workspaceId;
}

async function createOptions(deps: CreateRpcDeps): Promise<MobileCreateOptionsResult> {
  const [rawRuntimes, rawModels, rawTemplates] = await Promise.all([
    deps.apiRequest<RawRuntime[]>('/runtimes').catch(() => [] as RawRuntime[]),
    deps.apiRequest<RawModel[]>('/models').catch(() => [] as RawModel[]),
    deps.apiRequest<RawTemplate[]>('/team-templates').catch(() => [] as RawTemplate[]),
  ]);

  const models: MobileCreateModelOption[] = [];
  for (const model of Array.isArray(rawModels) ? rawModels : []) {
    const id = str(model?.catalogId, 300);
    const runtime = str(model?.runtimeId, 80);
    if (!id || !runtime) continue;
    const reasoning = Array.isArray(model.supportedReasoning)
      ? model.supportedReasoning.filter((r): r is string => typeof r === 'string').slice(0, 10)
      : [];
    const defaultReasoning = str(model.defaultReasoning, 40);
    models.push({
      id,
      name: str(model.displayName, 120) || id,
      runtime,
      available: model.availability === 'available',
      reasoning,
      ...(defaultReasoning ? { defaultReasoning } : {}),
    });
    if (models.length >= MAX_MODELS) break;
  }

  const connectedRuntimes = new Set(models.filter(m => m.available).map(m => m.runtime));
  const runtimes: MobileCreateRuntimeOption[] = [];
  for (const runtime of Array.isArray(rawRuntimes) ? rawRuntimes : []) {
    const id = str(runtime?.runtimeType, 80);
    if (!id) continue;
    const installed = runtime.installation?.installed !== false;
    const connected = connectedRuntimes.has(id);
    // Reasons are fixed strings: raw installation errors may contain filesystem paths.
    const reason = !installed ? 'Not installed on this computer.' : !connected ? 'No connected account.' : undefined;
    runtimes.push({ id, label: str(runtime.name, 80) || id, available: installed && connected, connected, ...(reason ? { reason } : {}) });
  }

  const teamTemplates: MobileTeamTemplateOption[] = [];
  let defaultTemplate: string | undefined;
  for (const template of Array.isArray(rawTemplates) ? rawTemplates : []) {
    const id = str(template?.id, 200);
    if (!id) continue;
    const description = str(template.description, 300);
    teamTemplates.push({ id, name: str(template.name, 120) || id, ...(description ? { description } : {}) });
    if (template.isDefault && !defaultTemplate) defaultTemplate = id;
    if (teamTemplates.length >= 50) break;
  }

  const defaultRuntime = runtimes.find(r => r.available)?.id;
  const defaultModel = models.find(m => m.available && (!defaultRuntime || m.runtime === defaultRuntime)) ?? models.find(m => m.available);
  const result: MobileCreateOptionsResult = {
    runtimes,
    models: [],
    teamTemplates,
    trustModes: ['ask', 'review', 'auto'],
    workModes: ['auto', 'research', 'plan', 'execute'],
    defaults: {
      ...(defaultRuntime ? { runtime: defaultRuntime } : {}),
      ...(defaultModel ? { modelId: defaultModel.id } : {}),
      ...(defaultTemplate ? { teamTemplate: defaultTemplate } : {}),
      trustProfile: 'review',
      workMode: 'auto',
    },
  };
  const overhead = utf8ByteLength(JSON.stringify(result));
  // Keep earliest (available-first ordering below) models when the payload is over budget.
  const ordered = [...models.filter(m => m.available), ...models.filter(m => !m.available)];
  result.models = budgetJsonArray(ordered, Math.max(0, CREATE_OPTIONS_MAX_BYTES - overhead - 64), false).items;
  return result;
}

async function createManual(params: Record<string, unknown>, deps: CreateRpcDeps): Promise<MobileCreateManualResult> {
  const workspaceId = await requireWorkspace(params, deps);
  const catalogId = deps.required(params.catalogId);
  const conversationId = optionalUuid(params.conversationId, 'conversation id', deps);
  const agentId = optionalUuid(params.agentId, 'agent id', deps);
  const title = boundedText(params.title, 'Title', MAX_TITLE_CHARS, false) ?? 'New chat';
  const initialPrompt = boundedText(params.initialPrompt, 'Prompt', MAX_PROMPT_CHARS, false);
  if (params.isolated !== undefined && typeof params.isolated !== 'boolean') throw new Error('Invalid isolated flag.');
  if (params.reasoning !== undefined && (typeof params.reasoning !== 'string' || params.reasoning.length > 40)) throw new Error('Invalid reasoning level.');

  // Resolve the model route so we never create a conversation for an unavailable model.
  const models = await deps.apiRequest<RawModel[]>('/models').catch(() => [] as RawModel[]);
  const model = (Array.isArray(models) ? models : []).find(item => item?.catalogId === catalogId);
  if (!model || model.availability !== 'available') throw new Error('Model is unavailable. Refresh and pick another.');
  if (typeof params.reasoning === 'string' && !(Array.isArray(model.supportedReasoning) && model.supportedReasoning.includes(params.reasoning))) {
    throw new Error('Unsupported reasoning level.');
  }

  await deps.apiRequest('/manual/conversations', {
    method: 'POST',
    body: JSON.stringify({ workspaceId, title, id: conversationId, isolated: params.isolated === true }),
  });
  const discard = () => deps.apiRequest(`/manual/conversations/${encodeURIComponent(conversationId)}`, { method: 'DELETE' }).catch(() => {});

  let agent: { id: string; name?: string; model?: string; runtimeType?: string };
  try {
    agent = await deps.apiRequest(`/manual/conversations/${encodeURIComponent(conversationId)}/agents`, {
      method: 'POST',
      body: JSON.stringify({ name: str(model.displayName, 80) || 'Agent', catalogId, id: agentId, ...(params.reasoning ? { reasoning: params.reasoning } : {}) }),
    });
  } catch (cause) { await discard(); throw cause; }

  const launched = await deps.apiRequest<{ codexRuntimeId?: string; openCodeRuntimeId?: string }>(
    `/manual/agents/${encodeURIComponent(agent.id)}/launch`, { method: 'POST' },
  ).catch(async cause => { await discard(); throw cause; });
  try { await deps.startTerminal(launched, agent.id); }
  catch (cause) {
    if (launched?.codexRuntimeId) await deps.apiRequest(`/manual/agents/${encodeURIComponent(agent.id)}/codex-runtime`, { method: 'DELETE', body: JSON.stringify({ runtimeId: launched.codexRuntimeId }) }).catch(() => {});
    if (launched?.openCodeRuntimeId) await deps.apiRequest(`/manual/agents/${encodeURIComponent(agent.id)}/opencode-runtime`, { method: 'DELETE', body: JSON.stringify({ runtimeId: launched.openCodeRuntimeId }) }).catch(() => {});
    await deps.apiRequest(`/manual/agents/${encodeURIComponent(agent.id)}/coordination`, { method: 'DELETE' }).catch(() => {});
    await discard();
    throw cause;
  }

  let initialPromptSent: boolean | undefined;
  if (initialPrompt) {
    initialPromptSent = await deps.sendManualPrompt?.({
      id: (deps.randomUUID ?? (() => crypto.randomUUID()))(), workspaceId, conversationId, agentId: agent.id, text: initialPrompt,
    }).then(result => result.status === 'delivered', () => false) ?? false;
  }

  return {
    workspaceId,
    conversationId,
    agentId: agent.id,
    title,
    model: str(agent.model, 120) || str(model.displayName, 120),
    runtime: str(agent.runtimeType, 80) || str(model.runtimeId, 80),
    ...(initialPromptSent !== undefined ? { initialPromptSent } : {}),
  } as MobileCreateManualResult;
}

async function startMission(params: Record<string, unknown>, deps: CreateRpcDeps): Promise<MobileStartMissionResult> {
  const workspaceId = await requireWorkspace(params, deps);
  const request = boundedText(params.request, 'Request', MAX_REQUEST_CHARS, true)!;
  const clientMessageId = params.clientMessageId === undefined ? undefined : deps.required(params.clientMessageId);
  const teamTemplate = params.teamTemplate === undefined ? undefined : deps.required(params.teamTemplate);
  if (params.trustProfile !== undefined && !isMobileTrustProfile(params.trustProfile)) throw new Error('Invalid trust profile.');
  if (params.workMode !== undefined && !isMobileWorkMode(params.workMode)) throw new Error('Invalid work mode.');
  const trust = params.trustProfile as MobileTrustProfile | undefined;

  const body = {
    request,
    title: request.slice(0, MAX_TITLE_CHARS),
    workspaceId,
    ...(teamTemplate ? { teamTemplate } : {}),
    executionMode: trust ? EXECUTION_MODE_BY_TRUST[trust] : 'balanced',
    ...(params.workMode ? { workMode: params.workMode } : {}),
    ...(clientMessageId ? { clientMessageId } : {}),
  };
  const response = await deps.apiRequest<{ missionId?: string; status?: string; planId?: string | null; message?: string; mission?: { id?: string; title?: string; status?: string; planId?: string | null } }>(
    '/missions/start',
    {
      method: 'POST',
      body: JSON.stringify(body),
      ...(clientMessageId ? { headers: { 'Idempotency-Key': clientMessageId } } : {}),
    },
  );
  const missionId = response?.missionId || response?.mission?.id;
  if (!missionId) throw new Error('The mission start response did not include a mission ID.');
  const title = str(response.mission?.title, MAX_TITLE_CHARS) || request.slice(0, MAX_TITLE_CHARS);
  const status = str(response.mission?.status, 40) || str(response.status, 40);
  const planId = str(response.planId ?? response.mission?.planId, 200);
  return { workspaceId, missionId, ...(planId ? { planId } : {}), title, ...(status ? { status } : {}) };
}

async function createPlan(params: Record<string, unknown>, deps: CreateRpcDeps): Promise<MobileCreatePlanResult> {
  const workspaceId = await requireWorkspace(params, deps);
  const title = boundedText(params.title, 'Title', MAX_TITLE_CHARS, true)!;
  const id = optionalUuid(params.id, 'plan id', deps);
  const initialPrompt = boundedText(params.initialPrompt, 'Prompt', MAX_PROMPT_CHARS, false);

  const plan = await deps.apiRequest<{ id?: string; title?: string }>(`/workspaces/${encodeURIComponent(workspaceId)}/plans`, {
    method: 'POST',
    body: JSON.stringify({ id, title }),
  });
  const planId = plan?.id || id;
  const result: MobileCreatePlanResult = { workspaceId, planId, title: str(plan?.title, MAX_TITLE_CHARS) || title };

  if (initialPrompt) {
    const chatBase = `/planning/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(planId)}/chat`;
    result.chatStarted = await (async () => {
      const state = await deps.apiRequest<{ catalogId?: string; reasoning?: string; conversation?: { catalogId?: string; reasoning?: string } }>(chatBase);
      const catalogId = state?.conversation?.catalogId || state?.catalogId;
      if (!catalogId) return false;
      const reasoning = state.conversation?.reasoning || state.reasoning;
      await deps.apiRequest(`${chatBase}/messages`, {
        method: 'POST',
        body: JSON.stringify({ id: (deps.randomUUID ?? (() => crypto.randomUUID()))(), text: truncateUtf8(initialPrompt, MAX_PROMPT_CHARS * 4).text, catalogId, ...(reasoning ? { reasoning } : {}) }),
      });
      return true;
    })().catch(() => false);
  }
  return result;
}

export async function handleCreateMobileRpc(
  method: string,
  params: Record<string, unknown>,
  deps: CreateRpcDeps,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  if (!CREATE_METHODS.has(method)) return { handled: false };
  switch (method) {
    case 'createOptions': return { handled: true, result: await createOptions(deps) };
    case 'createManual': return { handled: true, result: await createManual(params, deps) };
    case 'startMission': return { handled: true, result: await startMission(params, deps) };
    default: return { handled: true, result: await createPlan(params, deps) };
  }
}

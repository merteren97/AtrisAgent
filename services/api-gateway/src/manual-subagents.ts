import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  formatRuntimeCliLabel,
  resolveModelRouteHint,
  type AccountProfile,
  type AgentRole,
  type ModelDescriptor,
  type ModelRouteCandidate,
  type RuntimeType,
} from '@atris-agent-code/domain';
import { LocalEventBus, redactSensitiveValue } from '@atris-agent-code/event-bus';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CodexAdapter,
  OpenAICompatibleAdapter,
  OpenCodeAdapter,
  type BaseRuntimeAdapter,
  type RuntimeHost,
  type SpawnAgentOptions,
} from '@atris-agent-code/runtime-host';
import type {
  ManualSwarmBoardMessage,
  ManualSwarmBoardResponse,
  ManualSwarmMember,
  ManualSwarmSubagent,
  ManualSwarmSummary,
  ManualToolItem,
} from './manual-antigravity-bridge';
import type { ManualMessage, ManualQuestion } from './manual-conversations';

const MAX_SUBAGENTS_PER_PARENT = 16;
const MAX_CONCURRENT_PER_PARENT = 6;
const MAX_OUTPUT_CHARS = 128_000;
const MAX_BOARD_MESSAGES = 500;
const MAX_MAILBOX_MESSAGES = 200;
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60_000;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export interface ManualSubagentParent {
  agentId: string;
  cwd: string;
  name: string;
  runtimeType: string;
  model?: string;
  maxAccessMode?: 'read-only' | 'workspace-write';
  allowDelegation?: boolean;
}

export interface ManualSubagentMail {
  id: string;
  fromAgentId: string;
  fromName: string;
  runtimeType: RuntimeType;
  model: string;
  kind: 'reply' | 'error' | 'status';
  content: string;
  createdAt: string;
  read: boolean;
}

export interface ManualManagedSubagentRecord {
  id: string;
  parentAgentId: string;
  name: string;
  role: string;
  runtimeType: RuntimeType;
  modelCatalogId: string;
  runtimeModelId: string;
  modelDisplayName: string;
  reasoningLevel?: string;
  accountProfileId: string;
  cwd: string;
  instruction: string;
  accessMode: 'read-only' | 'workspace-write';
  state: 'working' | 'waiting' | 'stopped' | 'killed';
  completedSignaled?: boolean;
  failed?: boolean;
  error?: string;
  statusMessage?: string;
  providerSessionId?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  latestOutput?: string;
  messages: ManualMessage[];
}

interface PersistedParentState {
  version: 1;
  parentAgentId: string;
  parentName: string;
  parentRuntimeType: string;
  parentModel?: string;
  title?: string;
  nextBoardSeq: number;
  subagents: ManualManagedSubagentRecord[];
  board: ManualSwarmBoardMessage[];
  mailbox: ManualSubagentMail[];
}

interface ActiveSubagentRun {
  sessionId: string;
  adapter: ManualSubagentAdapter;
  unsubscribe: () => void;
  timeout?: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  cancel: (reason?: string) => Promise<void>;
}

export interface ManualSubagentAdapter extends Pick<
  BaseRuntimeAdapter,
  'configureProfile' | 'spawnAgent' | 'cancel' | 'shutdown'
>, Partial<Pick<BaseRuntimeAdapter, 'sendInput' | 'getAdapterCapabilities' | 'getSessionContinuityCapabilities' | 'respondToApproval' | 'rejectQuestion'>> {}

export interface ManualSubagentManagerOptions {
  dataDir: string;
  runtimeHost?: Pick<RuntimeHost, 'getModelCatalogService' | 'getAccountProfileManager'>;
  createAdapter?: (runtimeType: RuntimeType, bus: LocalEventBus) => ManualSubagentAdapter;
  turnTimeoutMs?: number;
}

function defaultCreateAdapter(runtimeType: RuntimeType, bus: LocalEventBus): ManualSubagentAdapter {
  switch (runtimeType) {
    case 'codex':
      return new CodexAdapter(bus);
    case 'claude_code':
      return new ClaudeCodeAdapter(bus);
    case 'antigravity':
      return new AntigravityAdapter(bus);
    case 'opencode':
      return new OpenCodeAdapter(bus);
    case 'openai_compatible':
      return new OpenAICompatibleAdapter(bus);
    default:
      throw new Error(`Unsupported CLI runtime '${String(runtimeType)}'.`);
  }
}

function cleanText(value: unknown, maxLength = 20_000): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
}

function formatSubagentModelLabel(sub: Pick<ManualManagedSubagentRecord, 'runtimeType' | 'modelDisplayName' | 'reasoningLevel'>): string {
  const cli = formatRuntimeCliLabel(sub.runtimeType);
  const base = sub.modelDisplayName || sub.runtimeType;
  const withReasoning = sub.reasoningLevel && !base.toLowerCase().includes(sub.reasoningLevel.toLowerCase())
    ? `${base} (${sub.reasoningLevel})`
    : base;
  return `${cli} · ${withReasoning}`;
}

function normalizeWorkerName(raw: string, existingNames: Set<string>): string {
  const base = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'worker';
  const safeBase = base === 'coordinator' || base === 'all' ? `${base}-worker` : base;
  if (!existingNames.has(safeBase)) return safeBase;
  for (let idx = 2; idx < 100; idx += 1) {
    const candidate = `${safeBase.slice(0, 20)}-${idx}`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `worker-${randomUUID().slice(0, 6)}`;
}

function roleForRuntime(role: string): AgentRole {
  const lower = role.toLowerCase();
  if (lower === 'researcher' || lower === 'research') return 'researcher';
  if (lower === 'reviewer' || lower === 'review') return 'reviewer';
  if (lower === 'qa' || lower === 'tester') return 'qa';
  return 'builder';
}

function resolveAccessMode(
  role: string,
  requested?: unknown,
  maxAccessMode?: 'read-only' | 'workspace-write',
): 'read-only' | 'workspace-write' {
  if (maxAccessMode === 'read-only') {
    if (requested === 'workspace-write') {
      throw Object.assign(
        new Error('Cannot spawn a workspace-write subagent from a read-only parent session.'),
        { status: 403 },
      );
    }
    return 'read-only';
  }
  if (requested === 'read-only' || requested === 'workspace-write') return requested;
  const runtimeRole = roleForRuntime(role);
  return runtimeRole === 'researcher' || runtimeRole === 'reviewer' ? 'read-only' : 'workspace-write';
}

function buildSanitizedSubagentEnv(): Record<string, string> {
  // Overwrite sensitive ATRIS_* tokens with empty strings so adapters that merge
  // `{ ...process.env, ...options.env }` never leak parent/gateway credentials.
  const env: Record<string, string> = {
    ATRIS_RUNTIME_TOKEN: '',
    ATRIS_CONTROL_PLANE_TOKEN: '',
    ATRIS_CONTROL_PLANE_URL: '',
    ATRIS_MANUAL_COORDINATION: '',
    GIT_OPTIONAL_LOCKS: '0',
  };
  for (const key of Object.keys(process.env)) {
    if (
      /^ATRIS_(?:HUB_|RUNTIME_|CONTROL_PLANE_|INTERNAL_|ADMIN_|SECRET|TOKEN|AUTH)/i.test(key)
      || /^ATRIS_.*(?:TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL)/i.test(key)
    ) {
      env[key] = '';
    }
  }
  return env;
}

function resolveVerifiedWorkspaceDir(rawCwd: string): string {
  const trimmed = cleanText(rawCwd, 4096);
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw Object.assign(new Error('Invalid workspace directory for subagent.'), { status: 400 });
  }
  let realCwd: string;
  try {
    realCwd = fs.realpathSync.native(trimmed);
  } catch {
    throw Object.assign(new Error(`Workspace directory does not exist: ${trimmed}`), { status: 400 });
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realCwd);
  } catch {
    throw Object.assign(new Error(`Workspace directory is inaccessible: ${trimmed}`), { status: 400 });
  }
  if (!stat.isDirectory()) {
    throw Object.assign(new Error(`Workspace path is not a directory: ${trimmed}`), { status: 400 });
  }
  return realCwd;
}

const SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  try {
    Atomics.wait(SYNC_SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy wait if Atomics.wait is disallowed.
    }
  }
}

function writeJsonAtomic(rootDir: string, fileName: string, value: unknown): void {
  const resolvedRoot = path.resolve(rootDir);
  const safeBaseName = path.basename(fileName);
  const targetFile = path.resolve(resolvedRoot, safeBaseName);
  if (!targetFile.startsWith(resolvedRoot + path.sep)) {
    throw Object.assign(new Error('Invalid state file path.'), { status: 400 });
  }
  fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
  const tempFile = path.resolve(resolvedRoot, `${safeBaseName}.${process.pid}.${randomUUID()}.tmp`);
  if (!tempFile.startsWith(resolvedRoot + path.sep)) {
    throw Object.assign(new Error('Invalid temporary state file path.'), { status: 400 });
  }
  fs.writeFileSync(tempFile, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.renameSync(tempFile, targetFile);
      return;
    } catch (error: any) {
      const code = error?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt === maxAttempts) {
        try { fs.rmSync(tempFile, { force: true }); } catch { /* ignore */ }
        throw error;
      }
      sleepSync(15 * attempt);
    }
  }
}

function summarizeToolStart(toolName: string, args: unknown): { summary: string; detail?: string } {
  const record = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
  const filePath = typeof record.path === 'string'
    ? record.path
    : typeof record.Path === 'string'
      ? record.Path
      : typeof record.file_path === 'string'
        ? record.file_path
        : typeof record.filePath === 'string'
          ? record.filePath
          : '';
  const base = filePath ? path.basename(filePath) : '';
  if (toolName === 'read_file' || toolName === 'view_file' || toolName === 'Read') {
    return { summary: base ? `Read ${base}` : 'Read file', detail: filePath || undefined };
  }
  if (toolName === 'edit_file' || toolName === 'write_file' || toolName === 'Edit' || toolName === 'Write') {
    return { summary: base ? `Edit ${base}` : `Run ${toolName}`, detail: filePath || undefined };
  }
  if (toolName === 'run_command' || toolName === 'Bash' || toolName === 'shell') {
    const cmd = typeof record.CommandLine === 'string'
      ? record.CommandLine
      : typeof record.command === 'string'
        ? record.command
        : '';
    return {
      summary: typeof record.toolSummary === 'string' && record.toolSummary.trim()
        ? record.toolSummary.trim().slice(0, 120)
        : cmd ? cmd.slice(0, 120) : 'Run command',
      detail: cmd ? cmd.slice(0, 240) : undefined,
    };
  }
  return { summary: toolName || 'Tool' };
}

export class ManualSubagentManager {
  private readonly storageDir: string;
  private readonly runtimeHost?: ManualSubagentManagerOptions['runtimeHost'];
  private readonly createAdapter: (runtimeType: RuntimeType, bus: LocalEventBus) => ManualSubagentAdapter;
  private readonly turnTimeoutMs: number;
  private readonly parents = new Map<string, PersistedParentState>();
  private readonly activeRuns = new Map<string, ActiveSubagentRun>();
  private readonly pendingFollowUps = new Map<string, Array<{ content: string; parent: ManualSubagentParent }>>();
  private readonly persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly inflightSpawnCounts = new Map<string, number>();
  private readonly cancelledSubagents = new Set<string>();
  private readonly pendingShutdowns = new Set<Promise<void>>();
  private closing = false;

  constructor(options: ManualSubagentManagerOptions) {
    this.storageDir = path.resolve(options.dataDir, 'manual-subagents');
    this.runtimeHost = options.runtimeHost;
    this.createAdapter = options.createAdapter ?? defaultCreateAdapter;
    this.turnTimeoutMs = Math.max(1_000, options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS);
  }

  private stateFileName(parentAgentId: string): string {
    if (!SAFE_ID_RE.test(parentAgentId)) {
      throw Object.assign(new Error('Invalid parent agent identifier.'), { status: 400 });
    }
    return `${parentAgentId}.json`;
  }

  private loadParentState(parentAgentId: string): PersistedParentState | undefined {
    const cached = this.parents.get(parentAgentId);
    if (cached) return cached;
    if (!SAFE_ID_RE.test(parentAgentId)) return undefined;
    const resolvedRoot = path.resolve(this.storageDir);
    const filename = path.resolve(resolvedRoot, this.stateFileName(parentAgentId));
    if (!filename.startsWith(resolvedRoot + path.sep)) return undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(filename, 'utf8')) as PersistedParentState;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.subagents)) return undefined;
      let dirty = false;
      for (const sub of parsed.subagents) {
        // Any worker marked working before a gateway restart is no longer alive.
        if (sub.state === 'working' && !this.activeRuns.has(sub.id)) {
          sub.state = 'stopped';
          sub.updatedAt = new Date().toISOString();
          dirty = true;
        }
      }
      this.parents.set(parentAgentId, parsed);
      if (dirty) this.persistNow(parentAgentId);
      return parsed;
    } catch {
      return undefined;
    }
  }

  private ensureParentState(parent: ManualSubagentParent): PersistedParentState {
    const existing = this.loadParentState(parent.agentId);
    if (existing) {
      if (parent.name && existing.parentName !== parent.name) existing.parentName = parent.name;
      if (parent.runtimeType && existing.parentRuntimeType !== parent.runtimeType) existing.parentRuntimeType = parent.runtimeType;
      if (parent.model && existing.parentModel !== parent.model) existing.parentModel = parent.model;
      return existing;
    }
    const created: PersistedParentState = {
      version: 1,
      parentAgentId: parent.agentId,
      parentName: parent.name || 'Coordinator',
      parentRuntimeType: parent.runtimeType || 'manual',
      ...(parent.model ? { parentModel: parent.model } : {}),
      nextBoardSeq: 1,
      subagents: [],
      board: [],
      mailbox: [],
    };
    this.parents.set(parent.agentId, created);
    return created;
  }

  private persistNow(parentAgentId: string): void {
    const existingTimer = this.persistTimers.get(parentAgentId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.persistTimers.delete(parentAgentId);
    }
    const state = this.parents.get(parentAgentId);
    if (!state) return;
    try {
      writeJsonAtomic(this.storageDir, this.stateFileName(parentAgentId), state);
    } catch (error) {
      console.warn('[ManualSubagents] Could not persist subagent state:', error instanceof Error ? error.message : error);
    }
  }

  private schedulePersist(parentAgentId: string): void {
    if (this.persistTimers.has(parentAgentId)) return;
    const timer = setTimeout(() => {
      this.persistTimers.delete(parentAgentId);
      this.persistNow(parentAgentId);
    }, 120);
    timer.unref?.();
    this.persistTimers.set(parentAgentId, timer);
  }

  private notifyWaiters(subagentId: string): void {
    const set = this.waiters.get(subagentId);
    if (!set) return;
    this.waiters.delete(subagentId);
    for (const wake of set) wake();
  }

  private appendBoard(
    state: PersistedParentState,
    entry: { agent: string; text: string; kind?: string },
  ): ManualSwarmBoardMessage {
    const message: ManualSwarmBoardMessage = {
      seq: state.nextBoardSeq++,
      agent: entry.agent,
      text: entry.text.slice(0, 8_000),
      time: new Date().toISOString(),
      ...(entry.kind ? { kind: entry.kind } : {}),
    };
    state.board.push(message);
    if (state.board.length > MAX_BOARD_MESSAGES) {
      state.board.splice(0, state.board.length - MAX_BOARD_MESSAGES);
    }
    return message;
  }

  private appendMailbox(
    state: PersistedParentState,
    sub: ManualManagedSubagentRecord,
    kind: ManualSubagentMail['kind'],
    content: string,
  ): void {
    state.mailbox.push({
      id: randomUUID(),
      fromAgentId: sub.id,
      fromName: sub.name,
      runtimeType: sub.runtimeType,
      model: formatSubagentModelLabel(sub),
      kind,
      content: content.slice(0, 16_000),
      createdAt: new Date().toISOString(),
      read: false,
    });
    if (state.mailbox.length > MAX_MAILBOX_MESSAGES) {
      state.mailbox.splice(0, state.mailbox.length - MAX_MAILBOX_MESSAGES);
    }
  }

  private async loadLiveCatalog(): Promise<{ profiles: AccountProfile[]; models: ModelDescriptor[] }> {
    if (!this.runtimeHost) {
      throw Object.assign(new Error('Runtime host is unavailable for cross-CLI subagent execution.'), { status: 503 });
    }
    const profileManager = this.runtimeHost.getAccountProfileManager();
    const catalogService = this.runtimeHost.getModelCatalogService();
    const profiles = (await profileManager.getProfiles()).filter((profile) => profile.authStatus === 'connected');
    const connectedIds = new Set(profiles.map((profile) => profile.id));
    let models = catalogService.getCachedCatalog().filter((model) => connectedIds.has(model.accountProfileId));
    const cachedProfileIds = new Set(models.map((model) => model.accountProfileId));
    if (
      profiles.length > 0
      && (
        models.length === 0
        || profiles.some((profile) => !cachedProfileIds.has(profile.id))
        || models.some((model) => model.source === 'cached' || model.availability === 'unknown')
      )
    ) {
      try {
        models = (await catalogService.discoverLiveModels(profiles)).filter((model) => connectedIds.has(model.accountProfileId));
      } catch {
        // Keep whatever cached catalog models are already available.
      }
    }
    const available = models.filter((model) => model.availability === 'available' && model.hidden !== true);
    return { profiles, models: available };
  }

  async listAvailableModels(args: Record<string, any> = {}): Promise<{
    models: Array<{
      catalogId: string;
      runtimeType: RuntimeType;
      cliLabel: string;
      runtimeModelId: string;
      displayName: string;
      routeLabel?: string;
      supportedReasoning: readonly string[];
      defaultReasoning?: string;
    }>;
  }> {
    const { models } = await this.loadLiveCatalog();
    const cliFilter = cleanText(args.cli || args.runtimeType, 80);
    const filtered = cliFilter
      ? models.filter((model) => {
          const lower = cliFilter.toLowerCase();
          return model.runtimeId.toLowerCase().includes(lower)
            || formatRuntimeCliLabel(model.runtimeId).toLowerCase().includes(lower);
        })
      : models;
    return {
      models: filtered.map((model) => ({
        catalogId: model.catalogId,
        runtimeType: model.runtimeId,
        cliLabel: formatRuntimeCliLabel(model.runtimeId),
        runtimeModelId: model.runtimeModelId,
        displayName: model.displayName,
        ...(model.routeLabel ? { routeLabel: model.routeLabel } : {}),
        supportedReasoning: model.supportedReasoning || [],
        ...(model.defaultReasoning ? { defaultReasoning: model.defaultReasoning } : {}),
      })),
    };
  }

  async spawn(parent: ManualSubagentParent, args: Record<string, any>): Promise<Record<string, unknown>> {
    if (this.closing) {
      throw Object.assign(new Error('Subagent manager is shutting down.'), { status: 503 });
    }
    if (parent.allowDelegation === false) {
      throw Object.assign(new Error('Subagent delegation is disabled for this session.'), { status: 403 });
    }
    const instruction = cleanText(args.instruction ?? args.prompt ?? args.task, 20_000);
    if (!instruction) {
      throw Object.assign(new Error('agent_spawn requires a non-empty instruction.'), { status: 400 });
    }
    const role = cleanText(args.role, 64) || 'worker';
    const accessMode = resolveAccessMode(role, args.accessMode, parent.maxAccessMode);
    const verifiedCwd = resolveVerifiedWorkspaceDir(parent.cwd);

    const state = this.ensureParentState(parent);
    const inflightBefore = this.inflightSpawnCounts.get(parent.agentId) ?? 0;
    if (state.subagents.length + inflightBefore >= MAX_SUBAGENTS_PER_PARENT) {
      throw Object.assign(new Error(`Maximum of ${MAX_SUBAGENTS_PER_PARENT} subagents reached for this manual session.`), { status: 429 });
    }
    const workingBefore = state.subagents.filter((item) => item.state === 'working').length;
    if (workingBefore + inflightBefore >= MAX_CONCURRENT_PER_PARENT) {
      throw Object.assign(new Error(`Maximum of ${MAX_CONCURRENT_PER_PARENT} concurrent working subagents reached. Wait for or stop an active subagent first.`), { status: 429 });
    }

    this.inflightSpawnCounts.set(parent.agentId, inflightBefore + 1);
    try {
      const { profiles, models } = await this.loadLiveCatalog();
      if (this.closing) {
        throw Object.assign(new Error('Subagent manager is shutting down.'), { status: 503 });
      }
      const candidates: ModelRouteCandidate[] = models.map((model) => ({
        catalogId: model.catalogId,
        accountProfileId: model.accountProfileId,
        runtimeId: model.runtimeId,
        runtimeModelId: model.runtimeModelId,
        displayName: model.displayName,
        routeLabel: model.routeLabel,
        availability: model.availability,
        supportedReasoning: model.supportedReasoning,
        defaultReasoning: model.defaultReasoning,
        supportedRoles: model.supportedRoles,
      }));

      const modelHint = cleanText(args.model, 256) || undefined;
      const modelCatalogIdHint = cleanText(args.modelCatalogId, 512) || undefined;
      const cliHint = cleanText(args.cli, 128) || undefined;
      const runtimeTypeHint = cleanText(args.runtimeType, 128) || undefined;
      const reasoningHint = cleanText(args.reasoningLevel ?? args.reasoning, 64) || undefined;
      const accountProfileHint = cleanText(args.accountProfileId, 256) || undefined;

      // If caller didn't specify a model or CLI at all, prefer the parent's runtime/model if available.
      const resolution = resolveModelRouteHint(
        {
          model: modelHint,
          modelCatalogId: modelCatalogIdHint,
          cli: cliHint,
          runtimeType: runtimeTypeHint || (!modelHint && !modelCatalogIdHint && !cliHint ? parent.runtimeType : undefined),
          reasoningLevel: reasoningHint,
          accountProfileId: accountProfileHint,
        },
        candidates,
      );

      if (!resolution.ok) {
        const suggestionText = resolution.suggestions.length
          ? ` Available connected models: ${resolution.suggestions.map((s) => `${s.displayName} [${formatRuntimeCliLabel(s.runtimeType)} | ${s.catalogId}]`).join(', ')}`
          : '';
        throw Object.assign(new Error(`${resolution.error}${suggestionText}`), { status: 400 });
      }

      const chosen = resolution.model;
      const profile = profiles.find((item) => item.id === chosen.accountProfileId);
      if (!profile || profile.authStatus !== 'connected') {
        throw Object.assign(new Error(`Account profile '${chosen.accountProfileId}' for ${chosen.displayName} is not connected.`), { status: 409 });
      }

      // Re-check caps and compute unique worker name atomically after async catalog load.
      if (state.subagents.length >= MAX_SUBAGENTS_PER_PARENT) {
        throw Object.assign(new Error(`Maximum of ${MAX_SUBAGENTS_PER_PARENT} subagents reached for this manual session.`), { status: 429 });
      }
      const workingNow = state.subagents.filter((item) => item.state === 'working').length;
      if (workingNow >= MAX_CONCURRENT_PER_PARENT) {
        throw Object.assign(new Error(`Maximum of ${MAX_CONCURRENT_PER_PARENT} concurrent working subagents reached. Wait for or stop an active subagent first.`), { status: 429 });
      }

      const rawName = cleanText(args.displayName ?? args.name, 64) || role;
      const existingNames = new Set(state.subagents.map((item) => item.name.toLowerCase()));
      const name = normalizeWorkerName(rawName, existingNames);
      const now = new Date().toISOString();
      const id = randomUUID();

      const record: ManualManagedSubagentRecord = {
        id,
        parentAgentId: parent.agentId,
        name,
        role,
        runtimeType: chosen.runtimeId,
        modelCatalogId: chosen.catalogId,
        runtimeModelId: chosen.runtimeModelId,
        modelDisplayName: chosen.displayName,
        ...(resolution.reasoningLevel ? { reasoningLevel: resolution.reasoningLevel } : {}),
        accountProfileId: profile.id,
        cwd: verifiedCwd,
        instruction,
        accessMode,
        state: 'working',
        statusMessage: 'Starting...',
        createdAt: now,
        updatedAt: now,
        messages: [
          {
            id: `${id}:user:1`,
            role: 'user',
            text: instruction,
          },
        ],
      };

      state.subagents.push(record);
      if (!state.title && typeof args.swarmTitle === 'string' && args.swarmTitle.trim()) {
        state.title = args.swarmTitle.trim().slice(0, 120);
      }
      const modelBadge = formatSubagentModelLabel(record);
      this.appendBoard(state, {
        agent: state.parentName || 'coordinator',
        kind: 'assignment',
        text: `@${record.name} [${modelBadge}] assigned:\n${instruction}`,
      });
      this.persistNow(parent.agentId);

      void this.launchTurn(state, record, profile, instruction, false);

      return {
        id: record.id,
        conversationId: record.id,
        name: record.name,
        role: record.role,
        runtimeType: record.runtimeType,
        cliLabel: formatRuntimeCliLabel(record.runtimeType),
        modelCatalogId: record.modelCatalogId,
        runtimeModelId: record.runtimeModelId,
        model: modelBadge,
        modelDisplayName: record.modelDisplayName,
        ...(record.reasoningLevel ? { reasoningLevel: record.reasoningLevel } : {}),
        accessMode: record.accessMode,
        state: record.state,
        matchedBy: resolution.matchedBy,
      };
    } finally {
      const remaining = (this.inflightSpawnCounts.get(parent.agentId) ?? 1) - 1;
      if (remaining <= 0) this.inflightSpawnCounts.delete(parent.agentId);
      else this.inflightSpawnCounts.set(parent.agentId, remaining);
    }
  }

  private buildWorkerPrompt(
    state: PersistedParentState,
    sub: ManualManagedSubagentRecord,
    prompt: string,
    isFollowUp: boolean,
    includeHistoryFallback: boolean,
  ): string {
    const header = [
      `You are cross-CLI subagent "${sub.name}" (role: ${sub.role}, runtime: ${formatRuntimeCliLabel(sub.runtimeType)}, model: ${sub.modelDisplayName}${sub.reasoningLevel ? ` ${sub.reasoningLevel}` : ''}).`,
      `You were spawned by parent session "${state.parentName}" in workspace: ${sub.cwd}.`,
      sub.accessMode === 'read-only'
        ? 'Your access mode is read-only: inspect and report findings without modifying project files.'
        : 'You may inspect and edit files in the workspace as needed to complete the assignment.',
      'Return a clear, concise, actionable response. Your final output will be delivered back to the parent session and recorded on the shared swarm board.',
    ].join('\n');

    if (!isFollowUp || !includeHistoryFallback) {
      return `${header}\n\n${isFollowUp ? 'Follow-up message from parent session' : 'Assignment'}:\n${prompt}`;
    }

    const recentHistory = sub.messages
      .slice(-8, -1)
      .map((msg) => `${msg.role === 'user' ? 'Parent' : sub.name}: ${msg.text.slice(0, 2_000)}`)
      .join('\n\n');
    return [
      header,
      recentHistory ? `Previous conversation context:\n${recentHistory}` : '',
      `Follow-up message from parent session:\n${prompt}`,
    ].filter(Boolean).join('\n\n');
  }

  private trackShutdown(promise: Promise<unknown>): Promise<void> {
    const wrapped = promise.then(() => undefined, () => undefined);
    this.pendingShutdowns.add(wrapped);
    void wrapped.finally(() => {
      this.pendingShutdowns.delete(wrapped);
    });
    return wrapped;
  }

  private async launchTurn(
    state: PersistedParentState,
    sub: ManualManagedSubagentRecord,
    profile: AccountProfile,
    userPrompt: string,
    isFollowUp: boolean,
  ): Promise<void> {
    if (this.closing || this.cancelledSubagents.has(sub.id)) {
      sub.state = 'killed';
      sub.completedSignaled = false;
      sub.statusMessage = sub.error || 'Stopped before launch.';
      sub.updatedAt = new Date().toISOString();
      this.persistNow(state.parentAgentId);
      this.notifyWaiters(sub.id);
      return;
    }

    const bus = new LocalEventBus();
    const adapter = this.createAdapter(sub.runtimeType, bus);
    adapter.configureProfile(profile);

    const turnNumber = sub.messages.filter((m) => m.role === 'assistant').length + 1;
    const assistantMsgId = `${sub.id}:assistant:${turnNumber}`;
    const assistantMessage: ManualMessage = {
      id: assistantMsgId,
      role: 'assistant',
      text: '',
      model: formatSubagentModelLabel(sub),
    };
    sub.messages.push(assistantMessage);
    sub.statusMessage = isFollowUp ? 'Processing follow-up...' : 'Starting...';
    const toolMap = new Map<string, ManualToolItem>();

    const sessionId = `manual-subagent-${sub.id}-${turnNumber}`;
    const syntheticMissionId = `manual-parent-${sub.parentAgentId}`;
    const syntheticTaskId = `manual-subagent-task-${sub.id}-${turnNumber}`;

    let settled = false;
    let streamedText = '';
    let streamedThinking = '';

    const syncAssistantTools = () => {
      assistantMessage.tools = toolMap.size ? [...toolMap.values()] : undefined;
    };

    const finalize = (outcome: {
      status: 'completed' | 'failed' | 'killed';
      resultText?: string;
      error?: string;
    }, options?: { skipShutdown?: boolean }) => {
      if (settled) return;
      settled = true;
      const active = this.activeRuns.get(sub.id);
      if (active?.sessionId === sessionId) {
        if (active.timeout) clearTimeout(active.timeout);
        active.unsubscribe();
        this.activeRuns.delete(sub.id);
      } else {
        unsubscribe();
        if (timeout) clearTimeout(timeout);
      }

      const now = new Date().toISOString();
      sub.updatedAt = now;

      let nextFollowUp: { content: string; parent: ManualSubagentParent } | undefined;
      if (outcome.status === 'completed') {
        const finalText = String(redactSensitiveValue(outcome.resultText || streamedText || '')).trim().slice(0, MAX_OUTPUT_CHARS);
        assistantMessage.text = finalText || '(Completed with no text output.)';
        sub.latestOutput = assistantMessage.text;
        sub.completedSignaled = true;
        sub.failed = false;
        sub.error = undefined;
        sub.completedAt = now;
        this.appendBoard(state, {
          agent: sub.name,
          kind: 'reply',
          text: `@coordinator [done]\n${assistantMessage.text.slice(0, 4_000)}`,
        });
        this.appendMailbox(state, sub, 'reply', assistantMessage.text);

        const queue = this.pendingFollowUps.get(sub.id);
        nextFollowUp = queue?.shift();
        if (queue && queue.length === 0) this.pendingFollowUps.delete(sub.id);
        if (nextFollowUp && !this.closing && !this.cancelledSubagents.has(sub.id)) {
          // Keep state as working synchronously so concurrent sendMessage() calls queue cleanly.
          sub.state = 'working';
          sub.completedSignaled = false;
          sub.statusMessage = 'Preparing follow-up...';
        } else {
          nextFollowUp = undefined;
          sub.state = 'waiting';
          sub.statusMessage = undefined;
        }
      } else if (outcome.status === 'killed') {
        sub.state = 'killed';
        sub.completedSignaled = false;
        sub.error = outcome.error || 'Stopped by parent session.';
        sub.statusMessage = sub.error.slice(0, 160);
        if (!assistantMessage.text.trim()) {
          assistantMessage.text = `Stopped: ${sub.error}`;
        }
        this.pendingFollowUps.delete(sub.id);
      } else {
        const safeErr = String(redactSensitiveValue(outcome.error || 'Subagent execution failed.')).slice(0, 2_000);
        sub.state = 'stopped';
        sub.completedSignaled = false;
        sub.failed = true;
        sub.error = safeErr;
        sub.statusMessage = safeErr.slice(0, 160);
        if (!assistantMessage.text.trim()) {
          assistantMessage.text = `Error: ${safeErr}`;
        }
        this.appendBoard(state, {
          agent: sub.name,
          kind: 'error',
          text: `@coordinator [failed] ${safeErr}`,
        });
        this.appendMailbox(state, sub, 'error', safeErr);
        this.pendingFollowUps.delete(sub.id);
      }

      this.persistNow(state.parentAgentId);
      if (!nextFollowUp) {
        this.notifyWaiters(sub.id);
      }
      if (!options?.skipShutdown) {
        void this.trackShutdown(adapter.shutdown());
      }

      if (nextFollowUp) {
        void this.dispatchFollowUp(state, sub, nextFollowUp.parent, nextFollowUp.content);
      }
    };

    const unsubscribe = bus.on('*', (event: AgentEvent) => {
      if (settled) return;
      const matchesSession = ('agentInstanceId' in event && event.agentInstanceId === sessionId)
        || ('taskId' in event && event.taskId === syntheticTaskId);
      if (!matchesSession) return;

      if (event.type === 'text_delta' && event.content) {
        const chunk = String(redactSensitiveValue(event.content));
        if (streamedText.length < MAX_OUTPUT_CHARS) {
          streamedText += chunk;
          assistantMessage.text = streamedText.slice(0, MAX_OUTPUT_CHARS);
          sub.statusMessage = 'Responding...';
          sub.updatedAt = new Date().toISOString();
          this.schedulePersist(state.parentAgentId);
        }
      } else if (event.type === 'agent_thought' && event.thought) {
        const thought = String(redactSensitiveValue(event.thought));
        if (streamedThinking.length < 32_000) {
          streamedThinking = streamedThinking ? `${streamedThinking}\n${thought}` : thought;
          assistantMessage.thinking = streamedThinking.slice(0, 32_000);
          if (!sub.statusMessage || sub.statusMessage === 'Starting...' || sub.statusMessage === 'Processing follow-up...') {
            sub.statusMessage = 'Thinking...';
          }
          sub.updatedAt = new Date().toISOString();
          this.schedulePersist(state.parentAgentId);
        }
      } else if (event.type === 'tool_call_started') {
        const toolId = event.toolCallId || `${sessionId}:tool:${toolMap.size + 1}`;
        const { summary, detail } = summarizeToolStart(event.toolName, event.args);
        toolMap.set(toolId, {
          id: toolId,
          name: event.toolName,
          summary,
          ...(detail ? { detail } : {}),
          status: 'running',
        });
        syncAssistantTools();
        sub.statusMessage = summary.slice(0, 160);
        sub.updatedAt = new Date().toISOString();
        this.schedulePersist(state.parentAgentId);
      } else if (event.type === 'tool_call_completed') {
        const toolId = event.toolCallId || [...toolMap.keys()].find((key) => toolMap.get(key)?.name === event.toolName && toolMap.get(key)?.status === 'running') || `${sessionId}:tool:${toolMap.size + 1}`;
        const existing = toolMap.get(toolId);
        const output = event.result ? String(redactSensitiveValue(event.result)).slice(0, 2_000) : undefined;
        toolMap.set(toolId, {
          id: toolId,
          name: existing?.name || event.toolName,
          summary: existing?.summary || event.toolName,
          ...(existing?.detail ? { detail: existing.detail } : {}),
          ...(output ? { output } : {}),
          status: event.success === false ? 'failed' : 'completed',
        });
        syncAssistantTools();
        sub.statusMessage = (event.success === false
          ? `Failed: ${existing?.summary || event.toolName}`
          : existing?.summary || event.toolName).slice(0, 160);
        sub.updatedAt = new Date().toISOString();
        this.schedulePersist(state.parentAgentId);
      } else if (event.type === 'approval_requested') {
        const desc = cleanText(
          String(redactSensitiveValue(event.description || event.toolName || event.approvalType || 'action')),
          240,
        ) || 'action';
        sub.statusMessage = `Approval declined (headless): ${desc}`.slice(0, 160);
        sub.updatedAt = new Date().toISOString();
        this.appendBoard(state, {
          agent: sub.name,
          kind: 'status',
          text: `@coordinator [approval_declined] ${desc}`,
        });
        this.appendMailbox(state, sub, 'status', `Approval requested and auto-declined for headless subagent: ${desc}`);
        this.schedulePersist(state.parentAgentId);
        if (typeof adapter.respondToApproval === 'function' && event.approvalId) {
          void adapter.respondToApproval(event.approvalId, 'rejected').catch(() => undefined);
        }
      } else if (event.type === 'question_asked') {
        const qText = cleanText(
          String(redactSensitiveValue((event.questions || []).map((q) => q.question).filter(Boolean).join(' | '))),
          1_000,
        ) || 'Clarification requested';
        sub.statusMessage = `Question asked: ${qText}`.slice(0, 160);
        sub.updatedAt = new Date().toISOString();
        this.appendBoard(state, {
          agent: sub.name,
          kind: 'status',
          text: `@coordinator [question] ${qText}`,
        });
        this.appendMailbox(state, sub, 'status', `Subagent asked a question: ${qText}`);
        this.schedulePersist(state.parentAgentId);
        if (typeof adapter.rejectQuestion === 'function' && event.requestId) {
          void adapter.rejectQuestion(sessionId, event.requestId).catch(() => undefined);
        }
      } else if (event.type === 'task_completed') {
        finalize({ status: 'completed', resultText: event.result || streamedText });
      } else if (event.type === 'task_failed') {
        finalize({ status: 'failed', error: event.error || 'Subagent task failed.' });
      }
    });

    const timeout = setTimeout(() => {
      void this.trackShutdown(Promise.allSettled([adapter.cancel(sessionId), adapter.shutdown()]));
      finalize({ status: 'failed', error: `Subagent timed out after ${Math.round(this.turnTimeoutMs / 1000)}s.` }, { skipShutdown: true });
    }, this.turnTimeoutMs);
    timeout.unref?.();

    const activeRun: ActiveSubagentRun = {
      sessionId,
      adapter,
      unsubscribe,
      timeout,
      cancelled: false,
      cancel: async (reason) => {
        activeRun.cancelled = true;
        this.cancelledSubagents.add(sub.id);
        finalize({ status: 'killed', error: reason || 'Stopped by parent session.' }, { skipShutdown: true });
        await this.trackShutdown(Promise.allSettled([adapter.cancel(sessionId), adapter.shutdown()]));
      },
    };
    this.activeRuns.set(sub.id, activeRun);

    try {
      const verifiedCwd = resolveVerifiedWorkspaceDir(sub.cwd);
      const continuityCaps = adapter.getSessionContinuityCapabilities?.();
      const canResume = Boolean(isFollowUp && sub.providerSessionId && continuityCaps?.resumeAfterRestart);
      const fullPrompt = this.buildWorkerPrompt(state, sub, userPrompt, isFollowUp, !canResume);
      const spawnOptions: SpawnAgentOptions = {
        sessionId,
        missionId: syntheticMissionId,
        taskId: syntheticTaskId,
        prompt: fullPrompt,
        role: roleForRuntime(sub.role),
        accessMode: sub.accessMode,
        model: sub.runtimeModelId,
        reasoningLevel: sub.reasoningLevel,
        cwd: verifiedCwd,
        env: buildSanitizedSubagentEnv(),
        profileId: sub.accountProfileId,
        enableCoordinationMcp: false,
        ...(canResume ? { providerSessionId: sub.providerSessionId } : {}),
      };
      const session = await adapter.spawnAgent(spawnOptions);
      if (settled || activeRun.cancelled || this.cancelledSubagents.has(sub.id) || this.closing) {
        finalize({ status: 'killed', error: 'Stopped during startup.' }, { skipShutdown: true });
        await this.trackShutdown(Promise.allSettled([
          adapter.cancel(session?.id || sessionId),
          adapter.shutdown(),
        ]));
        return;
      }
      if (session?.runtimeSessionId) {
        sub.providerSessionId = session.runtimeSessionId;
        this.schedulePersist(state.parentAgentId);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      finalize({ status: 'failed', error: msg });
    }
  }

  private async dispatchFollowUp(
    state: PersistedParentState,
    sub: ManualManagedSubagentRecord,
    parent: ManualSubagentParent,
    content: string,
  ): Promise<void> {
    try {
      const { profiles } = await this.loadLiveCatalog();
      if (this.closing || this.cancelledSubagents.has(sub.id) || sub.state === 'killed') {
        sub.state = 'killed';
        sub.completedSignaled = false;
        sub.updatedAt = new Date().toISOString();
        this.persistNow(parent.agentId);
        this.notifyWaiters(sub.id);
        return;
      }
      const profile = profiles.find((item) => item.id === sub.accountProfileId);
      if (!profile || profile.authStatus !== 'connected') {
        sub.state = 'stopped';
        sub.failed = true;
        sub.error = `Account profile '${sub.accountProfileId}' is no longer connected.`;
        sub.statusMessage = sub.error.slice(0, 160);
        this.appendBoard(state, { agent: sub.name, kind: 'error', text: `@coordinator [failed] ${sub.error}` });
        this.appendMailbox(state, sub, 'error', sub.error);
        this.persistNow(parent.agentId);
        this.notifyWaiters(sub.id);
        return;
      }
      sub.state = 'working';
      sub.completedSignaled = false;
      sub.failed = false;
      sub.error = undefined;
      sub.updatedAt = new Date().toISOString();
      this.persistNow(parent.agentId);
      void this.launchTurn(state, sub, profile, content, true);
    } catch (error) {
      sub.state = 'stopped';
      sub.failed = true;
      sub.error = error instanceof Error ? error.message : String(error);
      sub.statusMessage = sub.error.slice(0, 160);
      this.persistNow(parent.agentId);
      this.notifyWaiters(sub.id);
    }
  }

  private findSubagent(state: PersistedParentState, identifier: string): ManualManagedSubagentRecord | undefined {
    const query = identifier.trim().toLowerCase();
    if (!query) return undefined;
    return state.subagents.find((item) => item.id.toLowerCase() === query)
      || state.subagents.find((item) => item.name.toLowerCase() === query);
  }

  list(parentAgentId: string): Record<string, unknown> {
    const state = this.loadParentState(parentAgentId);
    const subagents = (state?.subagents || []).map((sub) => ({
      id: sub.id,
      conversationId: sub.id,
      name: sub.name,
      role: sub.role,
      runtimeType: sub.runtimeType,
      cliLabel: formatRuntimeCliLabel(sub.runtimeType),
      modelCatalogId: sub.modelCatalogId,
      model: formatSubagentModelLabel(sub),
      ...(sub.reasoningLevel ? { reasoningLevel: sub.reasoningLevel } : {}),
      accessMode: sub.accessMode,
      state: sub.state,
      ...(sub.completedSignaled ? { completedSignaled: true } : {}),
      ...(sub.failed ? { failed: true } : {}),
      ...(sub.error ? { error: sub.error } : {}),
      ...(sub.latestOutput ? { latestOutput: sub.latestOutput.slice(0, 4_000) } : {}),
      createdAt: sub.createdAt,
      updatedAt: sub.updatedAt,
    }));
    const unreadMessages = (state?.mailbox || []).filter((msg) => !msg.read).length;
    return { parentAgentId, subagents, unreadMessages };
  }

  private async deliverMessage(
    parent: ManualSubagentParent,
    targetRef: string,
    content: string,
    sender: 'coordinator' | 'user',
  ): Promise<Record<string, unknown>> {
    if (this.closing) {
      throw Object.assign(new Error('Subagent manager is shutting down.'), { status: 503 });
    }
    const state = this.ensureParentState(parent);
    const target = this.findSubagent(state, targetRef);
    if (!target) {
      throw Object.assign(new Error(`Subagent '${targetRef}' was not found in this manual session.`), { status: 404 });
    }
    if (target.state === 'killed') {
      throw Object.assign(new Error(`Subagent '${target.name}' was stopped/killed. Spawn a new subagent instead.`), { status: 409 });
    }

    const userMsgIdx = target.messages.filter((m) => m.role === 'user').length + 1;
    target.messages.push({
      id: `${target.id}:user:${userMsgIdx}`,
      role: 'user',
      text: content,
    });
    target.updatedAt = new Date().toISOString();
    this.appendBoard(state, {
      agent: sender === 'user' ? 'user' : (state.parentName || 'coordinator'),
      kind: 'message',
      text: `@${target.name} ${content}`,
    });

    if (target.state === 'working') {
      const active = this.activeRuns.get(target.id);
      if (active) {
        const caps = active.adapter.getAdapterCapabilities?.();
        if (caps?.liveSteer && typeof active.adapter.sendInput === 'function') {
          try {
            await active.adapter.sendInput(active.sessionId, { type: 'text', content });
            this.persistNow(parent.agentId);
            return { delivered: true, mode: 'live_steer', targetId: target.id, targetName: target.name, state: target.state };
          } catch {
            // Fall back to queued follow-up turn.
          }
        }
      }
      const queue = this.pendingFollowUps.get(target.id) || [];
      queue.push({ content, parent });
      this.pendingFollowUps.set(target.id, queue);
      this.persistNow(parent.agentId);
      return { delivered: true, mode: 'queued_follow_up', targetId: target.id, targetName: target.name, state: target.state };
    }

    // Mark working synchronously BEFORE awaiting loadLiveCatalog() so concurrent
    // follow-up messages queue cleanly instead of spawning overlapping turns.
    target.state = 'working';
    target.completedSignaled = false;
    target.failed = false;
    target.error = undefined;
    target.statusMessage = 'Preparing follow-up...';
    this.cancelledSubagents.delete(target.id);
    this.persistNow(parent.agentId);

    await this.dispatchFollowUp(state, target, parent, content);
    return { delivered: true, mode: 'follow_up_turn', targetId: target.id, targetName: target.name, state: target.state };
  }

  async sendMessage(parent: ManualSubagentParent, args: Record<string, any>): Promise<Record<string, unknown>> {
    const targetRef = cleanText(args.toAgentId ?? args.agentId ?? args.name, 256);
    const content = cleanText(args.content ?? args.message ?? args.body, 20_000);
    if (!targetRef || !content) {
      throw Object.assign(new Error('agent_send_message requires toAgentId (or worker name) and content.'), { status: 400 });
    }
    return this.deliverMessage(parent, targetRef, content, 'coordinator');
  }

  async sendUserMessage(parent: ManualSubagentParent, subagentId: string, content: string): Promise<Record<string, unknown>> {
    const cleanTarget = cleanText(subagentId, 256);
    const cleanContent = cleanText(content, 20_000);
    if (!cleanTarget || !cleanContent) {
      throw Object.assign(new Error('Subagent message requires a target subagent and non-empty content.'), { status: 400 });
    }
    return this.deliverMessage(parent, cleanTarget, cleanContent, 'user');
  }

  readMessages(parentAgentId: string, args: Record<string, any> = {}): Record<string, unknown> {
    const state = this.loadParentState(parentAgentId);
    if (!state) return { parentAgentId, messages: [] };
    const unreadOnly = args.unreadOnly !== false;
    const markRead = args.markRead !== false;
    const matched = state.mailbox.filter((msg) => !unreadOnly || !msg.read);
    const snapshot = matched.map((msg) => ({ ...msg }));
    if (markRead && matched.length > 0) {
      for (const msg of matched) msg.read = true;
      this.persistNow(parentAgentId);
    }
    return { parentAgentId, messages: snapshot };
  }

  async awaitSubagents(parentAgentId: string, args: Record<string, any> = {}): Promise<Record<string, unknown>> {
    const state = this.loadParentState(parentAgentId);
    if (!state) {
      throw Object.assign(new Error('No subagents have been spawned in this manual session yet.'), { status: 404 });
    }
    const rawIds = Array.isArray(args.agentIds)
      ? args.agentIds
      : args.agentId
        ? [args.agentId]
        : args.name
          ? [args.name]
          : [];
    const refs = [...new Set(rawIds.map((item) => String(item || '').trim()).filter(Boolean))].slice(0, 8);
    if (!refs.length) {
      throw Object.assign(new Error('agent_await requires agentId or agentIds.'), { status: 400 });
    }
    const targets = refs.map((ref) => {
      const found = this.findSubagent(state, ref);
      if (!found) throw Object.assign(new Error(`Subagent '${ref}' was not found in this manual session.`), { status: 404 });
      return found;
    });

    const timeoutMs = Math.min(20_000, Math.max(50, Number(args.timeoutMs) || 10_000));
    const waitFor = args.waitFor === 'any' ? 'any' : 'all';
    const isSettled = (sub: ManualManagedSubagentRecord) => sub.state !== 'working';
    const isDone = () => (waitFor === 'any' ? targets.some(isSettled) : targets.every(isSettled));

    const deadline = Date.now() + timeoutMs;
    while (!isDone() && Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      await new Promise<void>((resolve) => {
        let finished = false;
        const wake = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          for (const target of targets) this.waiters.get(target.id)?.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.min(remaining, 1_000));
        timer.unref?.();
        for (const target of targets) {
          let set = this.waiters.get(target.id);
          if (!set) {
            set = new Set();
            this.waiters.set(target.id, set);
          }
          set.add(wake);
        }
      });
    }

    const completed = isDone();
    return {
      completed,
      timedOut: !completed,
      states: targets.map((sub) => ({
        id: sub.id,
        conversationId: sub.id,
        name: sub.name,
        role: sub.role,
        runtimeType: sub.runtimeType,
        cliLabel: formatRuntimeCliLabel(sub.runtimeType),
        model: formatSubagentModelLabel(sub),
        state: sub.state,
        ...(sub.completedSignaled ? { completedSignaled: true } : {}),
        ...(sub.failed ? { failed: true } : {}),
        ...(sub.error ? { error: sub.error } : {}),
        ...(sub.latestOutput ? { latestOutput: sub.latestOutput.slice(0, 8_000) } : {}),
      })),
    };
  }

  stop(parentAgentId: string, args: Record<string, any> = {}): Record<string, unknown> {
    const state = this.loadParentState(parentAgentId);
    if (!state) return { stopped: [] };
    const ref = cleanText(args.agentId ?? args.name, 256);
    const targets = ref
      ? (() => {
          const found = this.findSubagent(state, ref);
          if (!found) throw Object.assign(new Error(`Subagent '${ref}' was not found in this manual session.`), { status: 404 });
          return [found];
        })()
      : state.subagents.filter((item) => item.state === 'working');

    const reason = cleanText(args.reason, 500) || 'Stopped by parent session.';
    const stopped: string[] = [];
    for (const target of targets) {
      this.cancelledSubagents.add(target.id);
      this.pendingFollowUps.delete(target.id);
      const active = this.activeRuns.get(target.id);
      if (active) {
        void active.cancel(reason);
      } else if (target.state !== 'killed') {
        target.state = 'killed';
        target.completedSignaled = false;
        target.error = reason;
        target.statusMessage = reason.slice(0, 160);
        target.updatedAt = new Date().toISOString();
      }
      this.appendBoard(state, {
        agent: state.parentName || 'coordinator',
        kind: 'status',
        text: `Stopped @${target.name}`,
      });
      stopped.push(target.id);
    }
    this.persistNow(parentAgentId);
    return { stopped };
  }

  async stopSubagent(parentAgentId: string, subagentId: string, reason?: string): Promise<Record<string, unknown>> {
    const ref = cleanText(subagentId, 256);
    if (!ref) {
      throw Object.assign(new Error('Subagent identifier is required.'), { status: 400 });
    }
    const state = this.loadParentState(parentAgentId);
    if (!state) {
      throw Object.assign(new Error(`Subagent '${ref}' was not found in this manual session.`), { status: 404 });
    }
    const target = this.findSubagent(state, ref);
    if (!target) {
      throw Object.assign(new Error(`Subagent '${ref}' was not found in this manual session.`), { status: 404 });
    }
    const stopReason = cleanText(reason, 500) || 'Stopped by user.';
    this.cancelledSubagents.add(target.id);
    this.pendingFollowUps.delete(target.id);
    const active = this.activeRuns.get(target.id);
    if (active) {
      await active.cancel(stopReason);
    } else if (target.state !== 'killed') {
      target.state = 'killed';
      target.completedSignaled = false;
      target.error = stopReason;
      target.statusMessage = stopReason.slice(0, 160);
      target.updatedAt = new Date().toISOString();
    }
    this.appendBoard(state, {
      agent: 'user',
      kind: 'status',
      text: reason ? `Stopped @${target.name}: ${stopReason}` : `Stopped @${target.name}`,
    });
    this.persistNow(parentAgentId);
    this.notifyWaiters(target.id);
    return { stopped: true, id: target.id, name: target.name, state: target.state };
  }

  readSwarmState(parent: { id: string; name: string; runtimeType: string; model?: string }): ManualSwarmSummary | undefined {
    const state = this.loadParentState(parent.id);
    if (!state || (!state.subagents.length && !state.board.length)) return undefined;

    const parentModel = [formatRuntimeCliLabel(parent.runtimeType), parent.model].filter(Boolean).join(' · ');
    const coordinator: ManualSwarmMember = {
      name: 'coordinator',
      conversationId: parent.id,
      role: 'coordinator',
      runtimeType: parent.runtimeType,
      ...(parentModel ? { model: parentModel } : {}),
      state: state.subagents.some((s) => s.state === 'working') ? 'working' : 'waiting',
    };

    const workerMembers: ManualSwarmMember[] = state.subagents.map((sub) => ({
      name: sub.name,
      conversationId: sub.id,
      role: 'worker',
      model: formatSubagentModelLabel(sub),
      runtimeType: sub.runtimeType,
      accessMode: sub.accessMode,
      workspaceMode: 'inherit',
      state: sub.state,
      ...(sub.completedSignaled ? { completedSignaled: true } : {}),
      ...(sub.failed ? { failed: true } : {}),
      ...(sub.error ? { error: sub.error } : {}),
      ...(sub.statusMessage ? { statusMessage: sub.statusMessage } : {}),
      task: sub.instruction.slice(0, 240),
    }));

    const subagents: ManualSwarmSubagent[] = state.subagents.map((sub) => ({
      conversationId: sub.id,
      role: sub.name,
      typeName: formatRuntimeCliLabel(sub.runtimeType),
      model: formatSubagentModelLabel(sub),
      state: sub.state === 'working' || sub.state === 'waiting' ? 'alive' : 'stopped',
    }));

    const latestBoardSeq = state.board.length ? state.board[state.board.length - 1].seq : 0;
    return {
      title: state.title || 'Cross-CLI Subagents',
      members: [coordinator, ...workerMembers],
      subagents,
      totalBoardCount: state.board.length,
      latestBoardSeq,
    };
  }

  readSwarmBoard(parentAgentId: string, options: { beforeSeq?: number; limit?: number } = {}): ManualSwarmBoardResponse {
    const state = this.loadParentState(parentAgentId);
    const all = state?.board || [];
    const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)));
    const filtered = options.beforeSeq !== undefined
      ? all.filter((msg) => msg.seq < options.beforeSeq!)
      : all;
    const messages = filtered.slice(-limit);
    return {
      messages,
      totalCount: all.length,
      hasMore: filtered.length > messages.length,
      ...(messages.length ? { oldestSeq: messages[0].seq } : {}),
      ...(all.length ? { latestSeq: all[all.length - 1].seq } : {}),
    };
  }

  hasSubagent(parentAgentId: string, conversationId: string): boolean {
    const state = this.loadParentState(parentAgentId);
    if (!state) return false;
    const target = conversationId.toLowerCase();
    return state.subagents.some((item) => item.id.toLowerCase() === target);
  }

  readSubagentTranscript(parentAgentId: string, conversationId: string): {
    messages: ManualMessage[];
    questions: ManualQuestion[];
    truncated: boolean;
    bound: boolean;
  } | undefined {
    const state = this.loadParentState(parentAgentId);
    if (!state) return undefined;
    const sub = this.findSubagent(state, conversationId);
    if (!sub) return undefined;
    return {
      messages: sub.messages.map((msg) => ({ ...msg, ...(msg.tools ? { tools: [...msg.tools] } : {}) })),
      questions: [],
      truncated: false,
      bound: true,
    };
  }

  buildSubagentToolItems(parentAgentId: string): ManualToolItem[] {
    const state = this.loadParentState(parentAgentId);
    if (!state || !state.subagents.length) return [];
    return state.subagents.map((sub) => {
      const modelLabel = formatSubagentModelLabel(sub);
      const stoppedWithoutCompletion = sub.state === 'killed' || (sub.state === 'stopped' && !sub.completedSignaled);
      const status: ManualToolItem['status'] = sub.failed || stoppedWithoutCompletion
        ? 'failed'
        : sub.state === 'working'
          ? 'running'
          : 'completed';
      const statusSuffix = sub.state === 'killed'
        ? ' · stopped'
        : sub.state === 'stopped' && !sub.failed && !sub.completedSignaled
          ? ' · stopped'
          : '';
      const output = sub.latestOutput
        ? sub.latestOutput.slice(0, 2_000)
        : sub.error
          ? sub.error
          : stoppedWithoutCompletion
            ? (sub.state === 'killed' ? 'Stopped by parent session.' : 'Subagent stopped before completing.')
            : undefined;
      return {
        id: `atris-subagent:${sub.id}`,
        name: 'agent_spawn',
        summary: `${sub.name} (${modelLabel})${statusSuffix}`,
        detail: sub.instruction.slice(0, 240),
        ...(output ? { output } : {}),
        status,
        mcpServer: 'atris_workspace',
        mcpTool: 'agent_spawn',
        toolCategory: 'subagent',
        subagent: {
          conversationId: sub.id,
          role: sub.name,
          typeName: formatRuntimeCliLabel(sub.runtimeType),
          model: modelLabel,
        },
      };
    });
  }

  cleanupParent(parentAgentId: string, removePersisted = false): void {
    const state = this.loadParentState(parentAgentId);
    if (state) {
      for (const sub of state.subagents) {
        this.cancelledSubagents.add(sub.id);
        this.pendingFollowUps.delete(sub.id);
        const active = this.activeRuns.get(sub.id);
        if (active) void active.cancel('Parent manual session closed.');
      }
    }
    const timer = this.persistTimers.get(parentAgentId);
    if (timer) {
      clearTimeout(timer);
      this.persistTimers.delete(parentAgentId);
    }
    if (removePersisted) {
      this.parents.delete(parentAgentId);
      try {
        const resolvedRoot = path.resolve(this.storageDir);
        const target = path.resolve(resolvedRoot, this.stateFileName(parentAgentId));
        if (target.startsWith(resolvedRoot + path.sep)) {
          fs.rmSync(target, { force: true });
        }
      } catch {
        // Ignore cleanup failure.
      }
    }
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    this.pendingFollowUps.clear();
    const runs = [...this.activeRuns.values()];
    for (const subId of this.activeRuns.keys()) {
      this.cancelledSubagents.add(subId);
    }
    await Promise.allSettled(runs.map((run) => run.cancel('Gateway shutting down.')));
    if (this.pendingShutdowns.size > 0) {
      await Promise.allSettled([...this.pendingShutdowns]);
    }
    const dirtyParents = [...this.persistTimers.keys()];
    for (const parentId of dirtyParents) {
      this.persistNow(parentId);
    }
  }
}

export function mergeSwarmSummaries(
  nativeSwarm: ManualSwarmSummary | undefined,
  managedSwarm: ManualSwarmSummary | undefined,
): ManualSwarmSummary | undefined {
  if (!nativeSwarm) return managedSwarm;
  if (!managedSwarm) return nativeSwarm;

  const memberByKey = new Map<string, ManualSwarmMember>();
  for (const member of nativeSwarm.members) {
    memberByKey.set(member.role === 'coordinator' ? 'coordinator' : member.conversationId.toLowerCase() || member.name.toLowerCase(), member);
  }
  for (const member of managedSwarm.members) {
    if (member.role === 'coordinator' && memberByKey.has('coordinator')) continue;
    const key = member.conversationId.toLowerCase() || member.name.toLowerCase();
    const existing = memberByKey.get(key);
    memberByKey.set(key, existing ? { ...existing, ...member } : member);
  }

  const subagentByConv = new Map<string, ManualSwarmSubagent>();
  for (const sub of nativeSwarm.subagents) subagentByConv.set(sub.conversationId.toLowerCase(), sub);
  for (const sub of managedSwarm.subagents) subagentByConv.set(sub.conversationId.toLowerCase(), sub);

  return {
    ...(nativeSwarm.title || managedSwarm.title ? { title: nativeSwarm.title || managedSwarm.title } : {}),
    ...(nativeSwarm.goal ? { goal: nativeSwarm.goal } : {}),
    ...(nativeSwarm.threads?.length ? { threads: nativeSwarm.threads } : {}),
    members: [...memberByKey.values()],
    subagents: [...subagentByConv.values()],
    totalBoardCount: nativeSwarm.totalBoardCount + managedSwarm.totalBoardCount,
    latestBoardSeq: nativeSwarm.latestBoardSeq + managedSwarm.latestBoardSeq,
  };
}

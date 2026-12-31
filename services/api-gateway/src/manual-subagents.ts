import { execFileSync } from 'node:child_process';
import { WorkerExchange } from './worker-exchange';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateDelegationEligibility,
  extractReasoningFromModelSlug,
  formatCleanModelDisplayName,
  formatRuntimeCliLabel,
  normalizeRuntimeTypeHint,
  resolveEffectiveAccessMode,
  resolveModelRouteHint,
  stripCliPrefixFromModelLabel,
  type AccountProfile,
  type AgentRole,
  type DelegationEligibilityDecision,
  type EffectiveAccessMode,
  type ModelDescriptor,
  type ModelRouteCandidate,
  type RuntimeType,
  type UnifiedPermissionMode,
  type WorkerOutcome,
} from '@atris-agent-code/domain';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CodexAdapter,
  getRuntimeApprovalCapabilities,
  OpenAICompatibleAdapter,
  OpenCodeAdapter,
  type BaseRuntimeAdapter,
  type RuntimeHost,
  type SpawnAgentOptions,
} from '@atris-agent-code/runtime-host';
import type { ExecutionStore } from './execution-store';
import type {
  ManualSwarmBoardMessage,
  ManualSwarmBoardResponse,
  ManualSwarmMember,
  ManualSwarmSubagent,
  ManualSwarmSummary,
  ManualToolItem,
} from './manual-antigravity-bridge';
import type { ManualMessage, ManualQuestion } from './manual-conversations';
import { normalizeManualTool, sanitizePublicText } from './manual-tool-normalizer';

const MAX_SUBAGENTS_PER_PARENT = 16;
const MAX_CONCURRENT_PER_PARENT = 6;
const MAX_OUTPUT_CHARS = 128_000;
const MAX_BOARD_MESSAGES = 500;
const MAX_MAILBOX_MESSAGES = 200;
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export interface ManualSubagentParent {
  agentId: string;
  cwd: string;
  name: string;
  runtimeType: string;
  model?: string;
  maxAccessMode?: 'read-only' | 'workspace-write';
  permissionMode?: UnifiedPermissionMode;
  allowDelegation?: boolean;
  workspaceId?: string;
  policyRevision?: number;
  supportsNativeSubagents?: boolean;
}

export interface ScopedWorkerApprovalBinding {
  approvalId: string;
  workspaceId: string;
  parentAgentId: string;
  workerRunId: string;
  attemptId: string;
  providerSessionId: string;
  providerApprovalId: string;
  policyRevision: number;
  operationFingerprint: string;
  expiresAt: string;
}

export type WorkerApprovalDecisionBinding = ScopedWorkerApprovalBinding;

export interface ScopedPendingWorkerApproval extends ScopedWorkerApprovalBinding {
  summary: string;
  approvalType?: string;
  toolName?: string;
  command?: string;
  path?: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  createdAt: string;
  decidedAt?: string;
}

export interface WorktreeProvisionRequest {
  parentAgentId: string;
  workerId: string;
  name: string;
  baseCwd: string;
  canonicalRole: AgentRole;
}

export type WorktreeProvisionResult =
  | string
  | {
      worktreePath: string;
      workspaceMode?: 'share' | 'branch';
    };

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
  parentPromptId?: string;
  id: string;
  parentAgentId: string;
  name: string;
  role: string;
  canonicalRole?: AgentRole;
  runtimeType: RuntimeType;
  modelCatalogId: string;
  runtimeModelId: string;
  modelDisplayName: string;
  reasoningLevel?: string;
  accountProfileId: string;
  cwd: string;
  instruction: string;
  accessMode: 'read-only' | 'workspace-write';
  isolation?: 'shared' | 'worktree';
  workspaceMode?: 'inherit' | 'share' | 'branch';
  worktreePath?: string;
  baseCwd?: string;
  delegationDecision?: DelegationEligibilityDecision;
  workspaceId?: string;
  policyRevision?: number;
  permissionMode?: UnifiedPermissionMode;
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
  archived?: ManualManagedSubagentRecord[];
  dismissedSubagentIds?: string[];
  dismissedBackgroundTaskIds?: string[];
  board: ManualSwarmBoardMessage[];
  mailbox: ManualSubagentMail[];
}

interface ActiveSubagentRun {
  sessionId: string;
  attemptId: string;
  providerSessionId?: string;
  transport?: string;
  adapter: ManualSubagentAdapter;
  unsubscribe: () => void;
  timeout?: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  cancel: (reason?: string) => Promise<void>;
}

interface PendingApprovalEntry {
  record: ScopedPendingWorkerApproval;
  sub: ManualManagedSubagentRecord;
  state: PersistedParentState;
  adapter: ManualSubagentAdapter;
  attemptId: string;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ManualSubagentAdapter extends Pick<
  BaseRuntimeAdapter,
  'configureProfile' | 'spawnAgent' | 'cancel' | 'shutdown'
>, Partial<Pick<BaseRuntimeAdapter, 'sendInput' | 'getAdapterCapabilities' | 'getSessionContinuityCapabilities' | 'respondToApproval' | 'rejectQuestion' | 'respondToQuestion'>> {}

export interface ParentAuthoritativeContext {
  maxAccessMode?: EffectiveAccessMode;
  workspaceId?: string;
  policyRevision?: number;
  permissionMode?: UnifiedPermissionMode;
}

export interface ManualSubagentManagerOptions {
  resolveParentPrompt?: (parentId: string) => string | undefined;
  dataDir: string;
  runtimeHost?: Pick<RuntimeHost, 'getModelCatalogService' | 'getAccountProfileManager'>;
  createAdapter?: (runtimeType: RuntimeType, bus: LocalEventBus) => ManualSubagentAdapter;
  turnTimeoutMs?: number;
  approvalTimeoutMs?: number;
  resolveParentAccessById?: (agentId: string) => EffectiveAccessMode | undefined;
  resolveParentContextById?: (agentId: string) => ParentAuthoritativeContext | undefined;
  executionStore?: ExecutionStore;
  provisionWorktree?: (input: WorktreeProvisionRequest) => Promise<WorktreeProvisionResult>;
  onApprovalRequested?: (approval: ScopedPendingWorkerApproval) => void | Promise<void>;
  enableApprovalQueue?: boolean;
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

function formatCleanSubagentModel(
  sub: Pick<ManualManagedSubagentRecord, 'runtimeType' | 'runtimeModelId' | 'modelDisplayName' | 'reasoningLevel'>,
): string {
  return formatCleanModelDisplayName(sub.modelDisplayName || sub.runtimeModelId, sub.reasoningLevel)
    || stripCliPrefixFromModelLabel(sub.modelDisplayName)
    || sub.runtimeModelId
    || sub.runtimeType;
}

function managedWorkerOutcome(
  sub: Pick<ManualManagedSubagentRecord, 'state' | 'completedSignaled' | 'failed'>,
): WorkerOutcome {
  if (sub.failed) return 'failed';
  if (sub.state === 'working') return 'running';
  if (sub.completedSignaled) return 'completed';
  if (sub.state === 'waiting') return 'waiting';
  if (sub.state === 'killed') return 'killed';
  if (sub.state === 'stopped') return 'stopped';
  return 'unknown';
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
  const lower = role.trim().toLowerCase();
  if (lower === 'builder') return 'builder';
  if (lower === 'researcher' || lower === 'research') return 'researcher';
  if (lower === 'reviewer' || lower === 'review') return 'reviewer';
  if (lower === 'qa' || lower === 'tester') return 'qa';
  if (lower === 'orchestrator' || lower === 'coordinator') return 'orchestrator';
  return 'researcher';
}

function normalizeParentRuntimeTypeForEligibility(runtimeType: string): RuntimeType {
  return normalizeRuntimeTypeHint(runtimeType) || 'antigravity';
}

function computeDelegationDecisionForSubagent(input: {
  parentRuntimeType: string;
  targetRuntimeType: RuntimeType;
  canonicalRole: AgentRole;
  accessMode: 'read-only' | 'workspace-write';
  isolation: 'shared' | 'worktree';
  parentSupportsNativeSubagents?: boolean;
  requiresExactAccountOrModel?: boolean;
}): DelegationEligibilityDecision {
  return evaluateDelegationEligibility({
    parentRuntimeType: normalizeParentRuntimeTypeForEligibility(input.parentRuntimeType),
    targetRuntimeType: input.targetRuntimeType,
    canonicalRole: input.canonicalRole,
    parentSupportsNativeSubagents: Boolean(input.parentSupportsNativeSubagents),
    requiresWorktreeIsolation: input.isolation === 'worktree',
    requiresExactAccountOrModel: Boolean(input.requiresExactAccountOrModel),
    requiresIndependentApprovalControl: true,
    requiresDeterministicCancellation: true,
    requiresReviewOrQaGate: input.canonicalRole === 'reviewer' || input.canonicalRole === 'qa',
    requiresAuditableApply: input.canonicalRole === 'builder' && input.accessMode === 'workspace-write',
  });
}

function computeApprovalOperationFingerprint(
  event: Extract<AgentEvent, { type: 'approval_requested' }>,
  workerRunId: string,
  attemptId: string,
): string {
  const payload = JSON.stringify({
    workerRunId,
    attemptId,
    approvalType: event.approvalType || null,
    toolName: event.toolName || null,
    path: event.path || null,
    command: event.command || null,
    args: event.args ?? null,
    description: event.description || null,
  });
  return createHash('sha256').update(payload).digest('hex');
}

function resolveAccessMode(
  role: string,
  requested?: unknown,
  maxAccessMode?: EffectiveAccessMode,
): EffectiveAccessMode {
  const normalizedRole = role.trim().toLowerCase();
  if (requested !== undefined && requested !== null && requested !== '' && requested !== 'read-only' && requested !== 'workspace-write') {
    throw Object.assign(
      new Error(`Invalid accessMode '${String(requested)}'. Expected 'read-only' or 'workspace-write'.`),
      { status: 400 },
    );
  }
  const requestedAccessMode: EffectiveAccessMode | undefined =
    requested === 'read-only' || requested === 'workspace-write' ? requested : undefined;
  const resolved = resolveEffectiveAccessMode({
    role: normalizedRole,
    requestedAccessMode,
    parentMaxAccessMode: maxAccessMode,
  });
  if (!resolved.allowed) {
    throw Object.assign(new Error(resolved.reason), { status: resolved.status });
  }
  return resolved.accessMode;
}

function assertFollowUpAccessAllowed(
  sub: Pick<ManualManagedSubagentRecord, 'name' | 'role' | 'accessMode'>,
  parentMaxAccessMode?: EffectiveAccessMode,
): EffectiveAccessMode {
  const resolved = resolveEffectiveAccessMode({
    role: sub.role.trim().toLowerCase(),
    requestedAccessMode: sub.accessMode,
    parentMaxAccessMode,
  });
  if (!resolved.allowed) {
    const message = parentMaxAccessMode === 'read-only' && sub.accessMode === 'workspace-write'
      ? `Cannot send follow-up to workspace-write subagent '${sub.name}' from a read-only parent session.`
      : resolved.reason;
    throw Object.assign(new Error(message), { status: resolved.status });
  }
  return resolved.accessMode;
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

function isInsideDirectory(rootDir: string, candidateDir: string): boolean {
  const normRoot = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir;
  const normCandidate = process.platform === 'win32' ? candidateDir.toLowerCase() : candidateDir;
  if (normRoot === normCandidate) return true;
  const rel = path.relative(normRoot, normCandidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveGitCommonDir(dir: string): string | undefined {
  try {
    const raw = execFileSync('git', ['-C', dir, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!raw) return undefined;
    const abs = path.isAbsolute(raw) ? raw : path.resolve(dir, raw);
    return fs.realpathSync.native(abs);
  } catch {
    return undefined;
  }
}

function verifyProvisionedWorktree(rawWorktreePath: string, baseCwdReal: string): string {
  const realWorktree = resolveVerifiedWorkspaceDir(rawWorktreePath);
  if (isInsideDirectory(baseCwdReal, realWorktree)) {
    return realWorktree;
  }
  const baseGitCommon = resolveGitCommonDir(baseCwdReal);
  const worktreeGitCommon = resolveGitCommonDir(realWorktree);
  if (baseGitCommon && worktreeGitCommon) {
    const normBase = process.platform === 'win32' ? baseGitCommon.toLowerCase() : baseGitCommon;
    const normWt = process.platform === 'win32' ? worktreeGitCommon.toLowerCase() : worktreeGitCommon;
    if (normBase === normWt) {
      return realWorktree;
    }
  }
  throw Object.assign(
    new Error('Provisioned worktree path is outside the workspace boundary and lacks shared git repository ownership.'),
    { status: 403 },
  );
}

function resolveNegotiatedTransport(
  _runtimeType: RuntimeType,
  adapter: ManualSubagentAdapter,
  sessionId: string,
  session?: { runtimeSessionId?: string; transport?: string },
): string | undefined {
  const explicitTransport = (session as { transport?: unknown } | undefined)?.transport;
  if (typeof explicitTransport === 'string' && explicitTransport.trim()) {
    return explicitTransport.trim();
  }
  const transportFn = (adapter as { getSessionTransport?: (sid: string) => string | undefined }).getSessionTransport;
  if (typeof transportFn === 'function') {
    const reported = transportFn.call(adapter, sessionId);
    if (typeof reported === 'string' && reported.trim()) return reported.trim();
  }
  // Fail closed: never infer an interactive transport when neither the session nor adapter
  // explicitly negotiated/reported one.
  return undefined;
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

function summarizeToolStart(toolName: string, args: unknown): {
  toolKind: ManualToolItem['toolKind'];
  labelKey: string;
  labelParams?: Record<string, string | number>;
  summary: string;
  target?: string;
  detail?: string;
} {
  const record = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
  // Strip raw command arguments before normalizing so neither summary nor detail leaks command text.
  const {
    CommandLine: _commandLine,
    command: _command,
    cmd: _cmd,
    Command: _Command,
    ...safeRecord
  } = record;
  const normalized = normalizeManualTool(toolName, safeRecord);
  const rawDetail = normalized.toolKind === 'command'
    ? undefined
    : typeof record.path === 'string'
      ? record.path
      : typeof record.Path === 'string'
        ? record.Path
        : typeof record.file_path === 'string'
          ? record.file_path
          : typeof record.filePath === 'string'
            ? record.filePath
            : undefined;
  const detail = sanitizePublicText(rawDetail, 240);
  return {
    toolKind: normalized.toolKind,
    labelKey: normalized.labelKey,
    ...(normalized.labelParams ? { labelParams: normalized.labelParams } : {}),
    summary: normalized.summary,
    ...(normalized.target ? { target: normalized.target } : {}),
    ...(detail ? { detail } : {}),
  };
}

export class ManualSubagentManager {
  private readonly storageDir: string;
  private readonly runtimeHost?: ManualSubagentManagerOptions['runtimeHost'];
  private readonly createAdapter: (runtimeType: RuntimeType, bus: LocalEventBus) => ManualSubagentAdapter;
  private readonly turnTimeoutMs: number;
  private readonly approvalTimeoutMs: number;
  private readonly resolveParentAccessById?: (agentId: string) => EffectiveAccessMode | undefined;
  private readonly resolveParentContextById?: (agentId: string) => ParentAuthoritativeContext | undefined;
  private readonly executionStore?: ExecutionStore;
  private readonly provisionWorktree?: (input: WorktreeProvisionRequest) => Promise<WorktreeProvisionResult>;
  private readonly onApprovalRequested?: (approval: ScopedPendingWorkerApproval) => void | Promise<void>;
  private readonly enableApprovalQueue: boolean;
  private readonly parents = new Map<string, PersistedParentState>();
  private readonly activeRuns = new Map<string, ActiveSubagentRun>();
  readonly exchange = new WorkerExchange();
  private readonly pendingFollowUps = new Map<string, Array<{ content: string; parent: ManualSubagentParent }>>();
  private readonly persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly inflightSpawnCounts = new Map<string, number>();
  private readonly cancelledSubagents = new Set<string>();
  private readonly pendingShutdowns = new Set<Promise<void>>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly approvalConsumers = new Map<string, Set<(approval: ScopedPendingWorkerApproval) => void | Promise<void>>>();
  private closing = false;

  private readonly resolveParentPrompt?: ManualSubagentManagerOptions['resolveParentPrompt'];
  constructor(options: ManualSubagentManagerOptions) {
    this.resolveParentPrompt = options.resolveParentPrompt;
    this.storageDir = path.resolve(options.dataDir, 'manual-subagents');
    this.runtimeHost = options.runtimeHost;
    this.createAdapter = options.createAdapter ?? defaultCreateAdapter;
    this.turnTimeoutMs = Math.max(1_000, options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS);
    this.approvalTimeoutMs = Math.max(25, options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS);
    this.resolveParentAccessById = options.resolveParentAccessById;
    this.resolveParentContextById = options.resolveParentContextById;
    this.executionStore = options.executionStore;
    this.provisionWorktree = options.provisionWorktree;
    this.onApprovalRequested = options.onApprovalRequested;
    this.enableApprovalQueue = Boolean(options.enableApprovalQueue);
  }

  registerApprovalConsumer(
    parentAgentId: string,
    handler: (approval: ScopedPendingWorkerApproval) => void | Promise<void>,
  ): () => void {
    let set = this.approvalConsumers.get(parentAgentId);
    if (!set) {
      set = new Set();
      this.approvalConsumers.set(parentAgentId, set);
    }
    set.add(handler);
    return () => {
      const current = this.approvalConsumers.get(parentAgentId);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) this.approvalConsumers.delete(parentAgentId);
    };
  }

  private hasActiveApprovalConsumer(parentAgentId: string): boolean {
    return Boolean(
      this.onApprovalRequested
      || this.enableApprovalQueue
      || (this.approvalConsumers.get(parentAgentId)?.size ?? 0) > 0,
    );
  }

  private expirePendingApprovalEntry(entry: PendingApprovalEntry, reason: string): void {
    if (entry.record.status !== 'pending') return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.record.status = 'expired';
    entry.record.decidedAt = new Date().toISOString();
    entry.sub.statusMessage = sanitizePublicText(`Approval expired (rejected): ${entry.record.summary}`, 160);
    entry.sub.updatedAt = entry.record.decidedAt;
    this.appendBoard(entry.state, {
      agent: entry.sub.name,
      kind: 'status',
      text: `@coordinator [approval_expired] ${entry.record.summary}`,
    });
    this.appendMailbox(entry.state, entry.sub, 'status', `${reason}: ${entry.record.summary}`);
    this.schedulePersist(entry.state.parentAgentId);
    if (typeof entry.adapter.respondToApproval === 'function' && entry.record.providerApprovalId) {
      void entry.adapter.respondToApproval(entry.record.providerApprovalId, 'rejected').catch(() => undefined);
    }
  }

  private cancelPendingApprovalsForAttempt(workerRunId: string, attemptId?: string): void {
    for (const entry of this.pendingApprovals.values()) {
      if (entry.record.workerRunId !== workerRunId) continue;
      if (attemptId && entry.attemptId !== attemptId) continue;
      if (entry.record.status !== 'pending') continue;
      this.expirePendingApprovalEntry(entry, 'Pending approval closed with worker run');
    }
  }

  private sweepExpiredApprovals(parentAgentId?: string): void {
    const nowMs = Date.now();
    for (const entry of this.pendingApprovals.values()) {
      if (parentAgentId && entry.record.parentAgentId !== parentAgentId) continue;
      if (entry.record.status !== 'pending') continue;
      if (Date.parse(entry.record.expiresAt) <= nowMs) {
        this.expirePendingApprovalEntry(entry, 'Approval timed out and was rejected');
      }
    }
  }

  listPendingApprovals(parentAgentId: string): ScopedPendingWorkerApproval[] {
    this.sweepExpiredApprovals(parentAgentId);
    const result: ScopedPendingWorkerApproval[] = [];
    for (const entry of this.pendingApprovals.values()) {
      if (entry.record.parentAgentId === parentAgentId && entry.record.status === 'pending') {
        result.push({ ...entry.record });
      }
    }
    return result;
  }

  async decideWorkerApproval(
    parentAgentId: string,
    approvalId: string,
    decision: 'approved' | 'rejected',
    expectedBinding: Partial<ScopedWorkerApprovalBinding>,
  ): Promise<ScopedPendingWorkerApproval> {
    if (decision !== 'approved' && decision !== 'rejected') {
      throw Object.assign(new Error("Approval decision must be 'approved' or 'rejected'."), { status: 400 });
    }
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) {
      throw Object.assign(new Error(`Worker approval '${approvalId}' was not found.`), { status: 404 });
    }
    if (entry.record.parentAgentId !== parentAgentId) {
      throw Object.assign(new Error(`Worker approval '${approvalId}' does not belong to parent '${parentAgentId}'.`), { status: 403 });
    }
    if (entry.record.status !== 'pending') {
      throw Object.assign(
        new Error(`Worker approval '${approvalId}' has already been ${entry.record.status} and cannot be replayed.`),
        { status: 409, code: 'APPROVAL_ALREADY_DECIDED' },
      );
    }
    if (Date.parse(entry.record.expiresAt) <= Date.now()) {
      this.expirePendingApprovalEntry(entry, 'Approval expired before decision');
      throw Object.assign(
        new Error(`Worker approval '${approvalId}' has expired and was rejected.`),
        { status: 409, code: 'APPROVAL_EXPIRED' },
      );
    }

    const requiredBindingFields: Array<keyof WorkerApprovalDecisionBinding> = [
      'approvalId',
      'workspaceId',
      'parentAgentId',
      'workerRunId',
      'attemptId',
      'providerSessionId',
      'providerApprovalId',
      'policyRevision',
      'operationFingerprint',
      'expiresAt',
    ];
    if (!expectedBinding || typeof expectedBinding !== 'object') {
      throw Object.assign(new Error('Expected approval binding context is required.'), { status: 409, code: 'APPROVAL_BINDING_MISMATCH' });
    }
    if (
      !entry.record.workspaceId
      || !entry.record.providerSessionId
      || !entry.record.expiresAt
      || typeof entry.record.policyRevision !== 'number'
      || !Number.isInteger(entry.record.policyRevision)
      || entry.record.policyRevision < 1
    ) {
      throw Object.assign(
        new Error('Approval record lacks authoritative identity binding.'),
        { status: 409, code: 'APPROVAL_BINDING_MISMATCH' },
      );
    }
    for (const field of requiredBindingFields) {
      const provided = expectedBinding[field];
      if (provided === undefined || provided === '' || provided !== entry.record[field]) {
        throw Object.assign(
          new Error(`Approval binding mismatch on '${field}'.`),
          { status: 409, code: 'APPROVAL_BINDING_MISMATCH' },
        );
      }
    }

    const active = this.activeRuns.get(entry.record.workerRunId);
    if (!active || active.cancelled || active.attemptId !== entry.attemptId) {
      throw Object.assign(
        new Error(`Worker run '${entry.record.workerRunId}' is no longer active on attempt '${entry.attemptId}'.`),
        { status: 409, code: 'STALE_WORKER_ATTEMPT' },
      );
    }
    const currentProviderSessionId = active.providerSessionId || entry.sub.providerSessionId;
    if (!currentProviderSessionId || currentProviderSessionId !== entry.record.providerSessionId) {
      throw Object.assign(
        new Error(`Worker run '${entry.record.workerRunId}' provider session changed since approval was requested.`),
        { status: 409, code: 'STALE_WORKER_ATTEMPT' },
      );
    }
    const authIdentity = this.resolveAuthoritativeParentIdentity(parentAgentId, entry.sub);
    if (!authIdentity.workspaceId || authIdentity.workspaceId !== entry.record.workspaceId) {
      throw Object.assign(
        new Error(`Approval workspace binding no longer matches worker workspace identity.`),
        { status: 409, code: 'APPROVAL_BINDING_MISMATCH' },
      );
    }
    if (typeof authIdentity.policyRevision !== 'number' || authIdentity.policyRevision !== entry.record.policyRevision) {
      throw Object.assign(
        new Error(`Approval policyRevision '${entry.record.policyRevision}' is stale for current policy revision '${String(authIdentity.policyRevision)}'.`),
        { status: 409, code: 'APPROVAL_BINDING_MISMATCH' },
      );
    }
    const approvalCaps = getRuntimeApprovalCapabilities(entry.sub.runtimeType, active.transport);
    if (!approvalCaps.supportsDecision || typeof active.adapter.respondToApproval !== 'function') {
      this.expirePendingApprovalEntry(entry, 'Negotiated runtime transport cannot receive approval decisions');
      throw Object.assign(
        new Error(`Runtime adapter for '${entry.sub.runtimeType}' cannot receive approval decisions over transport '${active.transport || 'unknown'}'.`),
        { status: 409, code: 'APPROVAL_UNSUPPORTED' },
      );
    }

    const effectiveParentMax = this.resolveEffectiveParentMaxAccess(parentAgentId);
    if (decision === 'approved' && effectiveParentMax === 'read-only' && entry.sub.accessMode === 'workspace-write') {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
      entry.record.status = 'rejected';
      entry.record.decidedAt = new Date().toISOString();
      await active.adapter.respondToApproval(entry.record.providerApprovalId, 'rejected');
      this.schedulePersist(parentAgentId);
      throw Object.assign(
        new Error(`Cannot approve workspace-write action after parent '${parentAgentId}' downgraded to read-only.`),
        { status: 403, code: 'PARENT_READ_ONLY' },
      );
    }

    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.record.status = decision;
    entry.record.decidedAt = new Date().toISOString();
    entry.sub.statusMessage = sanitizePublicText(
      `Approval ${decision}: ${entry.record.summary}`,
      160,
    );
    entry.sub.updatedAt = entry.record.decidedAt;
    this.appendBoard(entry.state, {
      agent: entry.sub.name,
      kind: 'status',
      text: `@coordinator [approval_${decision}] ${entry.record.summary}`,
    });
    this.schedulePersist(parentAgentId);
    await active.adapter.respondToApproval(entry.record.providerApprovalId, decision);
    return { ...entry.record };
  }

  private syncWorkerRunToStore(
    sub: ManualManagedSubagentRecord,
    attemptId: string,
    status: string,
    outcome: WorkerOutcome,
  ): void {
    if (!this.executionStore) return;
    try {
      const canonicalRole = sub.canonicalRole ?? roleForRuntime(sub.role);
      this.executionStore.recordWorkerRun({
        id: sub.id,
        parentThreadId: sub.parentAgentId,
        attemptId,
        name: sub.name,
        canonicalRole,
        runtimeType: sub.runtimeType,
        modelId: sub.runtimeModelId,
        modelDisplayName: formatCleanSubagentModel(sub),
        origin: 'managed',
        authority: 'controlled',
        accessMode: sub.accessMode,
        isolation: sub.isolation ?? 'shared',
        worktreePath: sub.worktreePath ?? null,
        status,
        outcome,
        error: sub.error ?? null,
        legacySourceKey: `manual-subagent:${sub.parentAgentId}:${sub.id}`,
        createdAt: sub.createdAt,
        updatedAt: sub.updatedAt,
        completedAt: sub.completedAt ?? null,
      });
    } catch (error) {
      console.warn('[ManualSubagents] Could not persist worker_runs record:', error instanceof Error ? error.message : error);
    }
  }

  private updateWorkerRunStatusInStore(
    sub: ManualManagedSubagentRecord,
    status: string,
    outcome: WorkerOutcome,
    attemptId?: string,
  ): void {
    if (!this.executionStore) return;
    try {
      const isTerminal = status === 'completed' || status === 'failed' || status === 'killed' || status === 'stopped' || status === 'interrupted' || status === 'cancelled';
      const updated = this.executionStore.updateWorkerRunStatus(sub.id, {
        status,
        outcome,
        error: sub.error ?? null,
        worktreePath: sub.worktreePath ?? null,
        completedAt: sub.completedAt ?? (isTerminal ? sub.updatedAt : null),
        updatedAt: sub.updatedAt,
      });
      if (!updated) {
        this.syncWorkerRunToStore(sub, attemptId || `${sub.id}:attempt:1`, status, outcome);
      }
    } catch (error) {
      console.warn('[ManualSubagents] Could not update worker_runs status:', error instanceof Error ? error.message : error);
    }
  }

  private resolveAuthoritativeParentIdentity(
    parentAgentId: string,
    sub?: Pick<ManualManagedSubagentRecord, 'workspaceId' | 'policyRevision' | 'permissionMode'>,
    parent?: Pick<ManualSubagentParent, 'workspaceId' | 'policyRevision' | 'permissionMode'>,
  ): { workspaceId?: string; policyRevision?: number; permissionMode?: UnifiedPermissionMode } {
    const resolved = this.resolveParentContextById?.(parentAgentId);
    const workspaceId = resolved?.workspaceId || parent?.workspaceId || sub?.workspaceId;
    const policyRevision = typeof resolved?.policyRevision === 'number'
      ? resolved.policyRevision
      : typeof parent?.policyRevision === 'number'
        ? parent.policyRevision
        : sub?.policyRevision;
    const permissionMode = resolved?.permissionMode ?? parent?.permissionMode ?? sub?.permissionMode;
    return {
      ...(workspaceId ? { workspaceId } : {}),
      ...(typeof policyRevision === 'number' && Number.isInteger(policyRevision) && policyRevision >= 1
        ? { policyRevision }
        : {}),
      ...(permissionMode ? { permissionMode } : {}),
    };
  }

  private resolveEffectiveParentMaxAccess(
    agentId: string,
    grantOrParentMax?: EffectiveAccessMode,
  ): EffectiveAccessMode | undefined {
    const liveMax = this.resolveParentContextById?.(agentId)?.maxAccessMode ?? this.resolveParentAccessById?.(agentId);
    if (liveMax === 'read-only' || grantOrParentMax === 'read-only') {
      return 'read-only';
    }
    return liveMax ?? grantOrParentMax;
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
      agent: sanitizePublicText(entry.agent, 120) || 'agent',
      text: sanitizePublicText(entry.text, 8_000) || '',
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
      model: formatCleanSubagentModel(sub),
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
    const role = cleanText(args.role, 64) || 'researcher';
    const parentPromptId = this.resolveParentPrompt?.(parent.agentId);
    const effectiveParentMax = this.resolveEffectiveParentMaxAccess(parent.agentId, parent.maxAccessMode);
    const accessMode = resolveAccessMode(role, args.accessMode, effectiveParentMax);
    const verifiedCwd = resolveVerifiedWorkspaceDir(parent.cwd);

    const state = this.ensureParentState(parent);
    const inflightBefore = this.inflightSpawnCounts.get(parent.agentId) ?? 0;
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
      const workingNow = state.subagents.filter((item) => item.state === 'working').length;
      if (workingNow >= MAX_CONCURRENT_PER_PARENT) {
        throw Object.assign(new Error(`Maximum of ${MAX_CONCURRENT_PER_PARENT} concurrent working subagents reached. Wait for or stop an active subagent first.`), { status: 429 });
      }

      const rawName = cleanText(args.displayName ?? args.name, 64) || role;
      const existingNames = new Set(state.subagents.map((item) => item.name.toLowerCase()));
      const name = normalizeWorkerName(rawName, existingNames);
      const now = new Date().toISOString();
      const id = randomUUID();
      const canonicalRole = roleForRuntime(role);

      const requestedIsolated = args.isolated === true || args.isolation === 'worktree';
      const shouldProvisionWorktree = Boolean(
        this.provisionWorktree
        && ((canonicalRole === 'builder' && accessMode === 'workspace-write') || requestedIsolated),
      );
      if (requestedIsolated && !this.provisionWorktree) {
        throw Object.assign(
          new Error('Worktree isolation was requested, but no server worktree provisioner is configured.'),
          { status: 503 },
        );
      }

      let effectiveCwd = verifiedCwd;
      let isolation: 'shared' | 'worktree' = 'shared';
      let workspaceMode: 'inherit' | 'share' | 'branch' = 'inherit';
      let worktreePath: string | undefined;
      let baseCwd: string | undefined;

      if (shouldProvisionWorktree && this.provisionWorktree) {
        const provisioned = await this.provisionWorktree({
          parentAgentId: parent.agentId,
          workerId: id,
          name,
          baseCwd: verifiedCwd,
          canonicalRole,
        });
        const rawWorktreePath = typeof provisioned === 'string' ? provisioned : provisioned.worktreePath;
        effectiveCwd = verifyProvisionedWorktree(rawWorktreePath, verifiedCwd);
        isolation = 'worktree';
        workspaceMode = typeof provisioned === 'object' && provisioned.workspaceMode
          ? provisioned.workspaceMode
          : 'branch';
        worktreePath = effectiveCwd;
        baseCwd = verifiedCwd;
      }

      const delegationDecision = computeDelegationDecisionForSubagent({
        parentRuntimeType: parent.runtimeType,
        targetRuntimeType: chosen.runtimeId,
        canonicalRole,
        accessMode,
        isolation,
        parentSupportsNativeSubagents: parent.supportsNativeSubagents,
        requiresExactAccountOrModel: Boolean(
          modelHint || modelCatalogIdHint || accountProfileHint || cliHint || runtimeTypeHint,
        ),
      });

      const resolvedIdentity = this.resolveAuthoritativeParentIdentity(parent.agentId, undefined, parent);
      const record: ManualManagedSubagentRecord = {
        parentPromptId,
        id,
        parentAgentId: parent.agentId,
        name,
        role,
        canonicalRole,
        runtimeType: chosen.runtimeId,
        modelCatalogId: chosen.catalogId,
        runtimeModelId: chosen.runtimeModelId,
        modelDisplayName: chosen.displayName,
        ...(resolution.reasoningLevel ? { reasoningLevel: resolution.reasoningLevel } : {}),
        accountProfileId: profile.id,
        cwd: effectiveCwd,
        instruction,
        accessMode,
        isolation,
        workspaceMode,
        ...(worktreePath ? { worktreePath } : {}),
        ...(baseCwd ? { baseCwd } : {}),
        delegationDecision,
        ...(resolvedIdentity.workspaceId ? { workspaceId: resolvedIdentity.workspaceId } : {}),
        ...(typeof resolvedIdentity.policyRevision === 'number' ? { policyRevision: resolvedIdentity.policyRevision } : {}),
        ...(resolvedIdentity.permissionMode ? { permissionMode: resolvedIdentity.permissionMode } : {}),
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

      // Commit the roster change only after model resolution and worktree setup succeeded.
      if (state.subagents.length >= MAX_SUBAGENTS_PER_PARENT) {
        const retired = state.subagents.filter(item =>
          item.state !== 'working' && !this.activeRuns.has(item.id) && !this.pendingFollowUps.has(item.id)
          && (item.state === 'killed' || item.state === 'stopped' || item.completedSignaled || item.failed))
          .sort((a,b) => Number(a.state === 'waiting') - Number(b.state === 'waiting') || a.updatedAt.localeCompare(b.updatedAt))[0];
        if (!retired) throw Object.assign(new Error('All worker slots are busy.'), {status:429});
        this.retire(state,retired);
      }
      state.subagents.push(record);
      if (!state.title && typeof args.swarmTitle === 'string' && args.swarmTitle.trim()) {
        state.title = args.swarmTitle.trim().slice(0, 120);
      }
      const cleanModel = formatCleanSubagentModel(record);
      const boardBadge = `${formatRuntimeCliLabel(record.runtimeType)} · ${cleanModel}`;
      this.appendBoard(state, {
        agent: state.parentName || 'coordinator',
        kind: 'assignment',
        text: `@${record.name} [${boardBadge}] assigned:\n${instruction}`,
      });
      this.persistNow(parent.agentId);
      this.syncWorkerRunToStore(record, `${record.id}:attempt:1`, 'starting', 'running');

      void this.launchTurn(state, record, profile, instruction, false, effectiveParentMax, resolvedIdentity.permissionMode);

      return {
        id: record.id,
        conversationId: record.id,
        name: record.name,
        role: record.role,
        canonicalRole,
        runtimeType: record.runtimeType,
        cliLabel: formatRuntimeCliLabel(record.runtimeType),
        modelCatalogId: record.modelCatalogId,
        runtimeModelId: record.runtimeModelId,
        model: cleanModel,
        modelDisplayName: cleanModel,
        ...(record.reasoningLevel ? { reasoningLevel: record.reasoningLevel } : {}),
        accessMode: record.accessMode,
        isolation,
        workspaceMode,
        ...(worktreePath ? { worktreePath } : {}),
        delegationDecision,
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
    parentMaxAccessMode?: EffectiveAccessMode,
    fallbackParentPermissionMode?: UnifiedPermissionMode,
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
      model: formatCleanSubagentModel(sub),
    };
    sub.messages.push(assistantMessage);
    sub.statusMessage = isFollowUp ? 'Processing follow-up...' : 'Starting...';
    const toolMap = new Map<string, ManualToolItem>();

    const sessionId = `manual-subagent-${sub.id}-${turnNumber}`;
    const attemptId = `${sub.id}:attempt:${turnNumber}`;
    const syntheticMissionId = `manual-parent-${sub.parentAgentId}`;
    const syntheticTaskId = `manual-subagent-task-${sub.id}-${turnNumber}`;
    this.syncWorkerRunToStore(sub, attemptId, 'running', 'running');

    let settled = false;
    let streamedText = '';
    let streamedThinking = '';

    const syncAssistantTools = () => {
      assistantMessage.tools = toolMap.size ? [...toolMap.values()] : undefined;
    };

    const communication = this.exchange.open(state.parentAgentId, sub.id, sub.name, body => {
      const summary=sanitizePublicText(body,1000) || 'Worker update';
      sub.statusMessage=summary.slice(0,160);
      sub.updatedAt=new Date().toISOString();
      this.appendBoard(state,{agent:sub.name,kind:'status',text:'@coordinator '+summary});
      this.appendMailbox(state,sub,'status',summary);
      this.schedulePersist(state.parentAgentId);
      this.notifyWaiters(sub.id);
    });
    const nativeQuestions=new Map<string,string>();
    const finalize = (outcome: {
      status: 'completed' | 'failed' | 'killed';
      resultText?: string;
      error?: string;
    }, options?: { skipShutdown?: boolean }) => {
      if (settled) return;
      settled = true;
      this.exchange.close(communication);
      this.cancelPendingApprovalsForAttempt(sub.id, attemptId);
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
        const finalText = sanitizePublicText(outcome.resultText || streamedText || '', MAX_OUTPUT_CHARS);
        assistantMessage.text = finalText || '(Completed with no text output.)';
        sub.latestOutput = assistantMessage.text;
        sub.completedSignaled = true;
        sub.failed = false;
        sub.error = undefined;
        sub.completedAt = now;
        const boardReplyText = sanitizePublicText(`@coordinator [done]\n${assistantMessage.text}`, 4_020)
          || '@coordinator [done]';
        this.appendBoard(state, {
          agent: sub.name,
          kind: 'reply',
          text: boardReplyText,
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
        sub.error = sanitizePublicText(outcome.error || 'Stopped by parent session.', 2_000) || 'Stopped by parent session.';
        sub.statusMessage = sanitizePublicText(sub.error, 160);
        if (!assistantMessage.text.trim()) {
          assistantMessage.text = `Stopped: ${sub.error}`;
        }
        this.pendingFollowUps.delete(sub.id);
      } else {
        const safeErr = sanitizePublicText(outcome.error || 'Subagent execution failed.', 2_000) || 'Subagent execution failed.';
        sub.state = 'stopped';
        sub.completedSignaled = false;
        sub.failed = true;
        sub.error = safeErr;
        sub.statusMessage = sanitizePublicText(safeErr, 160);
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
      const terminalOutcome: WorkerOutcome = nextFollowUp ? outcome.status : managedWorkerOutcome(sub);
      this.updateWorkerRunStatusInStore(sub, outcome.status, terminalOutcome, attemptId);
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
        if (streamedText.length < MAX_OUTPUT_CHARS + 4096) {
          streamedText += event.content;
          assistantMessage.text = sanitizePublicText(streamedText, MAX_OUTPUT_CHARS) ?? '';
          sub.statusMessage = 'Responding...';
          sub.updatedAt = new Date().toISOString();
          this.schedulePersist(state.parentAgentId);
        }
      } else if (event.type === 'agent_thought' && event.thought) {
        if (streamedThinking.length < 32_000 + 4096) {
          streamedThinking = streamedThinking ? `${streamedThinking}\n${event.thought}` : event.thought;
          assistantMessage.thinking = sanitizePublicText(streamedThinking, 32_000) ?? '';
          if (!sub.statusMessage || sub.statusMessage === 'Starting...' || sub.statusMessage === 'Processing follow-up...') {
            sub.statusMessage = 'Thinking...';
          }
          sub.updatedAt = new Date().toISOString();
          this.schedulePersist(state.parentAgentId);
        }
      } else if (event.type === 'tool_call_started' || (event.type as string) === 'agent_tool_call') {
        const toolEvent = event as any;
        const toolName = String(toolEvent.toolName || toolEvent.tool || 'Tool');
        const toolArgs = toolEvent.args ?? toolEvent.input;
        const toolId = String(toolEvent.toolCallId || `${sessionId}:tool:${toolMap.size + 1}`);
        const { toolKind, labelKey, labelParams, summary, target, detail } = summarizeToolStart(toolName, toolArgs);
        toolMap.set(toolId, {
          id: toolId,
          name: toolName,
          summary,
          toolKind,
          labelKey,
          ...(labelParams ? { labelParams } : {}),
          ...(target ? { target } : {}),
          ...(detail ? { detail } : {}),
          status: 'running',
        });
        syncAssistantTools();
        sub.statusMessage = sanitizePublicText(summary, 160);
        sub.updatedAt = new Date().toISOString();
        this.schedulePersist(state.parentAgentId);
      } else if ((event.type as string) === 'agent_error') {
        const errEvent = event as any;
        const rawErr = errEvent.error ?? errEvent.message ?? 'Agent error';
        sub.statusMessage = sanitizePublicText(String(rawErr), 160);
        sub.updatedAt = new Date().toISOString();
        this.schedulePersist(state.parentAgentId);
      } else if (event.type === 'tool_call_completed') {
        const toolId = event.toolCallId || [...toolMap.keys()].find((key) => toolMap.get(key)?.name === event.toolName && toolMap.get(key)?.status === 'running') || `${sessionId}:tool:${toolMap.size + 1}`;
        const existing = toolMap.get(toolId);
        const fallback = existing ? undefined : normalizeManualTool(event.toolName);
        const output = sanitizePublicText(event.result, 2_000);
        const summary = existing?.summary || fallback?.summary || event.toolName;
        const resolvedToolKind = existing?.toolKind || fallback?.toolKind;
        const resolvedLabelParams = existing?.labelParams || fallback?.labelParams;
        const safeDetail = resolvedToolKind === 'command' ? undefined : existing?.detail;
        toolMap.set(toolId, {
          id: toolId,
          name: existing?.name || event.toolName,
          summary,
          toolKind: resolvedToolKind,
          labelKey: existing?.labelKey || fallback?.labelKey,
          ...(resolvedLabelParams ? { labelParams: resolvedLabelParams } : {}),
          ...(existing?.target || fallback?.target ? { target: existing?.target || fallback?.target } : {}),
          ...(safeDetail ? { detail: safeDetail } : {}),
          ...(output ? { output } : {}),
          status: event.success === false ? 'failed' : 'completed',
        });
        syncAssistantTools();
        sub.statusMessage = sanitizePublicText(
          event.success === false
            ? `Failed: ${existing?.summary || event.toolName}`
            : existing?.summary || event.toolName,
          160,
        );
        sub.updatedAt = new Date().toISOString();
        this.schedulePersist(state.parentAgentId);
      } else if (event.type === 'approval_requested') {
        const cleanCommand = typeof event.command === 'string' ? sanitizePublicText(event.command, 400) : '';
        const cleanPath = typeof event.path === 'string' ? sanitizePublicText(event.path, 240) : '';
        const cleanToolName = typeof event.toolName === 'string' ? sanitizePublicText(event.toolName, 120) : '';
        const cleanApprovalType = typeof event.approvalType === 'string' ? sanitizePublicText(event.approvalType, 64) : '';
        const rawDesc = sanitizePublicText(event.description || cleanToolName || cleanApprovalType || 'action', 240) || 'action';
        const desc = cleanCommand && !rawDesc.includes(cleanCommand)
          ? sanitizePublicText(`${rawDesc}: ${cleanCommand}`, 320)
          : cleanPath && !rawDesc.includes(cleanPath)
            ? sanitizePublicText(`${rawDesc}: ${cleanPath}`, 320)
            : rawDesc;
        const currentActive = this.activeRuns.get(sub.id);
        const negotiatedTransport = currentActive?.attemptId === attemptId ? currentActive.transport : undefined;
        const providerSessionId = currentActive?.attemptId === attemptId ? currentActive.providerSessionId : undefined;
        const transportEstablished = Boolean(negotiatedTransport && providerSessionId);
        const approvalCaps = transportEstablished
          ? getRuntimeApprovalCapabilities(sub.runtimeType, negotiatedTransport)
          : {
              emitsRequests: false,
              supportsDecision: false,
              supportsCancellation: false,
              supportsPendingReconciliation: false,
              supportsRemoteDecision: false,
            };
        const canDeliverDecision = transportEstablished
          && approvalCaps.supportsDecision
          && typeof adapter.respondToApproval === 'function';
        const consumerActive = this.hasActiveApprovalConsumer(state.parentAgentId);
        const authIdentity = this.resolveAuthoritativeParentIdentity(state.parentAgentId, sub);
        const hasAuthoritativeIdentity = Boolean(
          authIdentity.workspaceId
          && typeof authIdentity.policyRevision === 'number'
          && authIdentity.policyRevision >= 1
          && providerSessionId,
        );

        if (!canDeliverDecision) {
          sub.statusMessage = sanitizePublicText(`Approval unsupported (${sub.runtimeType}): ${desc}`, 160);
          sub.updatedAt = new Date().toISOString();
          this.appendBoard(state, {
            agent: sub.name,
            kind: 'status',
            text: `@coordinator [approval_unsupported] ${desc}`,
          });
          this.appendMailbox(
            state,
            sub,
            'status',
            `Approval requested on runtime '${sub.runtimeType}' which does not support interactive approval decisions; failed closed: ${desc}`,
          );
          this.schedulePersist(state.parentAgentId);
          if (typeof adapter.respondToApproval === 'function' && event.approvalId) {
            void adapter.respondToApproval(event.approvalId, 'rejected').catch(() => undefined);
          }
        } else if (!consumerActive || !event.approvalId || !hasAuthoritativeIdentity) {
          const declineReason = !hasAuthoritativeIdentity
            ? 'missing authoritative workspace/policy/session identity'
            : 'headless subagent';
          sub.statusMessage = sanitizePublicText(`Approval declined (${declineReason}): ${desc}`, 160);
          sub.updatedAt = new Date().toISOString();
          this.appendBoard(state, {
            agent: sub.name,
            kind: 'status',
            text: `@coordinator [approval_declined] ${desc}`,
          });
          this.appendMailbox(state, sub, 'status', `Approval requested and auto-declined (${declineReason}): ${desc}`);
          this.schedulePersist(state.parentAgentId);
          if (event.approvalId) {
            void adapter.respondToApproval!(event.approvalId, 'rejected').catch(() => undefined);
          }
        } else {
          const createdAt = new Date().toISOString();
          const expiresAt = new Date(Date.now() + this.approvalTimeoutMs).toISOString();
          const approvalRecord: ScopedPendingWorkerApproval = {
            approvalId: randomUUID(),
            workspaceId: authIdentity.workspaceId!,
            parentAgentId: state.parentAgentId,
            workerRunId: sub.id,
            attemptId,
            providerSessionId: providerSessionId!,
            providerApprovalId: event.approvalId,
            policyRevision: authIdentity.policyRevision!,
            operationFingerprint: computeApprovalOperationFingerprint(event, sub.id, attemptId),
            expiresAt,
            summary: rawDesc,
            ...(cleanApprovalType ? { approvalType: cleanApprovalType } : {}),
            ...(cleanToolName ? { toolName: cleanToolName } : {}),
            ...(cleanCommand ? { command: cleanCommand } : {}),
            ...(cleanPath ? { path: cleanPath } : {}),
            status: 'pending',
            createdAt,
          };
          const entry: PendingApprovalEntry = {
            record: approvalRecord,
            sub,
            state,
            adapter,
            attemptId,
          };
          const expiryDelayMs = Math.max(10, Date.parse(expiresAt) - Date.now());
          entry.timer = setTimeout(() => {
            this.expirePendingApprovalEntry(entry, 'Approval timed out and was rejected');
          }, expiryDelayMs);
          entry.timer.unref?.();
          this.pendingApprovals.set(approvalRecord.approvalId, entry);

          sub.statusMessage = sanitizePublicText(`Approval requested: ${desc}`, 160);
          sub.updatedAt = createdAt;
          this.appendBoard(state, {
            agent: sub.name,
            kind: 'status',
            text: `@coordinator [approval_requested] ${desc}`,
          });
          this.appendMailbox(state, sub, 'status', `Approval requested (${approvalRecord.approvalId}): ${desc}`);
          this.schedulePersist(state.parentAgentId);

          const snapshot = { ...approvalRecord };
          if (this.onApprovalRequested) {
            void Promise.resolve(this.onApprovalRequested(snapshot)).catch(() => undefined);
          }
          const consumers = this.approvalConsumers.get(state.parentAgentId);
          if (consumers) {
            for (const consumer of consumers) {
              void Promise.resolve(consumer(snapshot)).catch(() => undefined);
            }
          }
        }
      } else if (event.type === 'question_asked') {
        if (event.agentInstanceId !== sessionId || !event.requestId || nativeQuestions.has(event.requestId)) return;
        if (!event.questions?.length || this.exchange.pendingFor(communication).length>=80) {
          finalize({status:'failed',error:'Invalid provider prompt or too many unanswered questions.'});
          return;
        }
        const pending=this.exchange.ask(communication,event.questions,'question',true,async answers=>{
          if(settled || this.activeRuns.get(sub.id)?.sessionId!==sessionId) throw Error('Question expired.');
          if(answers===null && adapter.rejectQuestion) await adapter.rejectQuestion(sessionId,event.requestId);
          else if(answers && adapter.respondToQuestion) await adapter.respondToQuestion(sessionId,event.requestId,answers);
          else throw Error('Provider does not support this question action.');
          if(!settled) {
            sub.statusMessage=answers?'Question answered':'Question cancelled';
            this.schedulePersist(state.parentAgentId);
          }
        });
        nativeQuestions.set(event.requestId,pending.questionId);
      } else if (event.type === 'question_replied' || event.type === 'question_rejected') {
        if(event.agentInstanceId!==sessionId) return;
        const id=nativeQuestions.get(event.requestId);
        if(id) this.exchange.dismissNative(communication,id);
      } else if (event.type === 'task_completed') {
        const rawResult = typeof event.result === 'string' ? event.result.trim() : '';
        const isGenericPlaceholder = rawResult === 'Claude task completed' || rawResult === 'Antigravity task completed';
        const resultText = streamedText.trim() && isGenericPlaceholder
          ? streamedText
          : (event.result || streamedText);
        finalize({ status: 'completed', resultText });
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
      attemptId,
      providerSessionId: undefined,
      transport: undefined,
      adapter,
      unsubscribe,
      timeout,
      cancelled: false,
      cancel: async (reason) => {
        activeRun.cancelled = true;
        this.cancelledSubagents.add(sub.id);
        this.cancelPendingApprovalsForAttempt(sub.id, attemptId);
        finalize({ status: 'killed', error: reason || 'Stopped by parent session.' }, { skipShutdown: true });
        await this.trackShutdown(Promise.allSettled([adapter.cancel(sessionId), adapter.shutdown()]));
      },
    };
    this.activeRuns.set(sub.id, activeRun);

    try {
      const verifiedCwd = sub.worktreePath && sub.baseCwd
        ? verifyProvisionedWorktree(sub.worktreePath, resolveVerifiedWorkspaceDir(sub.baseCwd))
        : resolveVerifiedWorkspaceDir(sub.worktreePath || sub.cwd);
      const continuityCaps = adapter.getSessionContinuityCapabilities?.();
      const canResume = Boolean(isFollowUp && sub.providerSessionId && continuityCaps?.resumeAfterRestart);
      const fullPrompt = this.buildWorkerPrompt(state, sub, userPrompt, isFollowUp, !canResume);
      const runtimeRole = roleForRuntime(sub.role);
      const effectiveParentMax = this.resolveEffectiveParentMaxAccess(state.parentAgentId, parentMaxAccessMode);
      const effectiveAccess = resolveEffectiveAccessMode({
        role: sub.role.trim().toLowerCase(),
        requestedAccessMode: sub.accessMode,
        parentMaxAccessMode: effectiveParentMax,
      });
      if (!effectiveAccess.allowed) {
        finalize({ status: 'failed', error: effectiveAccess.reason });
        return;
      }
      // Inherit the parent/workspace unified permission mode (e.g. auto_safe -> OpenCode auto_safe),
      // while enforcing SEC-01 (read-only roles stay read_only) and SEC-03 (child workers never inherit full_access).
      const liveParentPermission = this.resolveAuthoritativeParentIdentity(state.parentAgentId, sub).permissionMode
        ?? fallbackParentPermissionMode
        ?? sub.permissionMode;
      const childPermissionMode: UnifiedPermissionMode =
        effectiveAccess.accessMode === 'read-only'
          ? 'read_only'
          : liveParentPermission === 'full_access'
            ? 'auto_safe'
            : liveParentPermission ?? 'supervised';
      const spawnOptions: SpawnAgentOptions & {workerChannel:()=>string} = {
        sessionId,
        missionId: syntheticMissionId,
        taskId: syntheticTaskId,
        prompt: fullPrompt,
        role: runtimeRole,
        accessMode: effectiveAccess.accessMode,
        permissionMode: childPermissionMode,
        isChildWorker: true,
        model: sub.runtimeModelId,
        reasoningLevel: sub.reasoningLevel,
        cwd: verifiedCwd,
        env: buildSanitizedSubagentEnv(),
        profileId: sub.accountProfileId,
        enableCoordinationMcp: false,
        workerChannel: () => communication,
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
      const negotiatedTransport = resolveNegotiatedTransport(sub.runtimeType, adapter, sessionId, session);
      activeRun.transport = negotiatedTransport;
      if (session?.runtimeSessionId) {
        sub.providerSessionId = session.runtimeSessionId;
        activeRun.providerSessionId = session.runtimeSessionId;
        this.schedulePersist(state.parentAgentId);
      }
      if (!getRuntimeApprovalCapabilities(sub.runtimeType, negotiatedTransport).supportsDecision) {
        this.cancelPendingApprovalsForAttempt(sub.id, attemptId);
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
      const initialParentMax = this.resolveEffectiveParentMaxAccess(parent.agentId, parent.maxAccessMode);
      assertFollowUpAccessAllowed(sub, initialParentMax);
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
        sub.statusMessage = sanitizePublicText(sub.error, 160);
        this.appendBoard(state, { agent: sub.name, kind: 'error', text: `@coordinator [failed] ${sub.error}` });
        this.appendMailbox(state, sub, 'error', sub.error);
        this.persistNow(parent.agentId);
        this.notifyWaiters(sub.id);
        return;
      }
      const refreshedParentMax = this.resolveEffectiveParentMaxAccess(parent.agentId, parent.maxAccessMode);
      const refreshedParentPermission = this.resolveAuthoritativeParentIdentity(parent.agentId, sub, parent).permissionMode;
      assertFollowUpAccessAllowed(sub, refreshedParentMax);
      sub.state = 'working';
      sub.completedSignaled = false;
      sub.failed = false;
      sub.error = undefined;
      sub.updatedAt = new Date().toISOString();
      this.persistNow(parent.agentId);
      void this.launchTurn(state, sub, profile, content, true, refreshedParentMax, refreshedParentPermission);
    } catch (error) {
      sub.state = 'stopped';
      sub.failed = true;
      sub.error = sanitizePublicText(error instanceof Error ? error.message : String(error), 2_000) || 'Subagent follow-up failed.';
      sub.statusMessage = sanitizePublicText(sub.error, 160);
      this.pendingFollowUps.delete(sub.id);
      this.appendBoard(state, { agent: sub.name, kind: 'error', text: `@coordinator [failed] ${sub.error}` });
      this.appendMailbox(state, sub, 'error', sub.error);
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
    const subagents = (state?.subagents || []).map((sub) => {
      const cleanModel = formatCleanSubagentModel(sub);
      const canonicalRole = sub.canonicalRole ?? roleForRuntime(sub.role);
      const isolation = sub.isolation ?? 'shared';
      const workspaceMode = sub.workspaceMode ?? (isolation === 'worktree' ? 'branch' : 'inherit');
      const delegationDecision = sub.delegationDecision ?? computeDelegationDecisionForSubagent({
        parentRuntimeType: state?.parentRuntimeType || 'antigravity',
        targetRuntimeType: sub.runtimeType,
        canonicalRole,
        accessMode: sub.accessMode,
        isolation,
        requiresExactAccountOrModel: true,
      });
      return {
        id: sub.id,
        conversationId: sub.id,
        name: sub.name,
        role: sub.role,
        canonicalRole,
        runtimeType: sub.runtimeType,
        cliLabel: formatRuntimeCliLabel(sub.runtimeType),
        modelCatalogId: sub.modelCatalogId,
        modelId: sub.runtimeModelId,
        model: cleanModel,
        modelDisplayName: cleanModel,
        ...(sub.reasoningLevel ? { reasoningLevel: sub.reasoningLevel } : {}),
        modelSource: 'requested' as const,
        origin: 'managed' as const,
        authority: 'controlled' as const,
        outcome: managedWorkerOutcome(sub),
        accessMode: sub.accessMode,
        isolation,
        workspaceMode,
        ...(sub.worktreePath ? { worktreePath: sub.worktreePath } : {}),
        delegationDecision,
        state: sub.state,
        ...(sub.completedSignaled ? { completedSignaled: true } : {}),
        ...(sub.failed ? { failed: true } : {}),
        ...(sub.error ? { error: sub.error } : {}),
        ...(sub.latestOutput ? { latestOutput: sanitizePublicText(sub.latestOutput, 4_000) } : {}),
        createdAt: sub.createdAt,
        updatedAt: sub.updatedAt,
      };
    });
    const unreadMessages = (state?.mailbox || []).filter((msg) => !msg.read).length;
    return { parentAgentId, subagents, unreadMessages, archivedCount:state?.archived?.length ?? 0 };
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
    const effectiveParentMax = this.resolveEffectiveParentMaxAccess(parent.agentId, parent.maxAccessMode);
    assertFollowUpAccessAllowed(target, effectiveParentMax);
    if (target.state !== 'working' && state.subagents.filter(sub=>sub.state==='working').length
      + (this.inflightSpawnCounts.get(parent.agentId) ?? 0) >= MAX_CONCURRENT_PER_PARENT) {
      throw Object.assign(new Error('Too many concurrent workers.'),{status:429});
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
    const pendingQuestions = () => this.exchange.questions(parentAgentId,false).filter(q=>targets.some(sub=>sub.id===q.agentId));
    while (!isDone() && !pendingQuestions().length && Date.now() < deadline) {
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
      timedOut: !completed && !pendingQuestions().length,
      questions: pendingQuestions(),
      states: targets.map((sub) => {
        const cleanModel = formatCleanSubagentModel(sub);
        const isolation = sub.isolation ?? 'shared';
        const workspaceMode = sub.workspaceMode ?? (isolation === 'worktree' ? 'branch' : 'inherit');
        return {
          id: sub.id,
          conversationId: sub.id,
          name: sub.name,
          role: sub.role,
          canonicalRole: sub.canonicalRole ?? roleForRuntime(sub.role),
          runtimeType: sub.runtimeType,
          cliLabel: formatRuntimeCliLabel(sub.runtimeType),
          modelId: sub.runtimeModelId,
          model: cleanModel,
          modelDisplayName: cleanModel,
          ...(sub.reasoningLevel ? { reasoningLevel: sub.reasoningLevel } : {}),
          modelSource: 'requested' as const,
          origin: 'managed' as const,
          authority: 'controlled' as const,
          outcome: managedWorkerOutcome(sub),
          accessMode: sub.accessMode,
          isolation,
          workspaceMode,
          ...(sub.worktreePath ? { worktreePath: sub.worktreePath } : {}),
          ...(sub.delegationDecision ? { delegationDecision: sub.delegationDecision } : {}),
          state: sub.state,
          ...(sub.completedSignaled ? { completedSignaled: true } : {}),
          ...(sub.failed ? { failed: true } : {}),
          ...(sub.error ? { error: sub.error } : {}),
          ...(sub.latestOutput ? { latestOutput: sanitizePublicText(sub.latestOutput, 8_000) } : {}),
        };
      }),
    };
  }

  stop(parentAgentId: string, args: Record<string, any> = {}): Record<string, unknown> {
    const state = this.loadParentState(parentAgentId);
    if (!state) return { stopped: [] };
    const ref = cleanText(args.agentId ?? args.name, 256);
    const cleanupInactive = args.cleanupInactive === true;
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
      if (target.state !== 'working' && !this.activeRuns.has(target.id) && !this.pendingFollowUps.has(target.id)) {
        if (cleanupInactive) {
          const idx = state.subagents.indexOf(target);
          if (idx >= 0) state.subagents.splice(idx, 1);
          this.appendBoard(state, {
            agent: state.parentName || 'coordinator',
            kind: 'status',
            text: `Cleaned up @${target.name}`,
          });
        } else {
          this.retire(state, target);
        }
        stopped.push(target.id);
        continue;
      }
      this.cancelledSubagents.add(target.id);
      this.pendingFollowUps.delete(target.id);
      const active = this.activeRuns.get(target.id);
      if (active) {
        void active.cancel(reason);
      } else if (target.state !== 'killed') {
        this.cancelPendingApprovalsForAttempt(target.id);
        target.state = 'killed';
        target.completedSignaled = false;
        target.error = reason;
        target.statusMessage = reason.slice(0, 160);
        target.updatedAt = new Date().toISOString();
        this.updateWorkerRunStatusInStore(target, 'killed', 'killed');
      }
      this.appendBoard(state, {
        agent: state.parentName || 'coordinator',
        kind: 'status',
        text: `Stopped @${target.name}`,
      });
      stopped.push(target.id);
    }
    if (!ref && cleanupInactive) {
      state.subagents = state.subagents.filter(
        (sub) => sub.state === 'working' || this.activeRuns.has(sub.id) || this.pendingFollowUps.has(sub.id),
      );
    }
    this.persistNow(parentAgentId);
    return { stopped };
  }

  cleanup(
    parentAgentId: string,
    args: { agentId?: string; includeArchived?: boolean; dismissNativeIds?: string[] } = {},
  ): { cleanedManaged: string[]; clearedArchived: number; dismissedNative: string[]; remainingActive: number } {
    const includeArchived = args.includeArchived !== false;
    const rawAgentId = cleanText(args.agentId, 256);
    const nativeIds = Array.isArray(args.dismissNativeIds)
      ? args.dismissNativeIds
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id) => id.trim().toLowerCase())
      : [];

    let state = this.loadParentState(parentAgentId);
    if (rawAgentId) {
      if (!state) {
        throw Object.assign(new Error(`Subagent '${rawAgentId}' was not found in this manual session.`), { status: 404 });
      }
      const target = this.findSubagent(state, rawAgentId);
      if (!target) {
        if (includeArchived && Array.isArray(state.archived)) {
          const archIdx = state.archived.findIndex(
            (item) => item.id === rawAgentId || item.name.toLowerCase() === rawAgentId.toLowerCase(),
          );
          if (archIdx >= 0) {
            const [removed] = state.archived.splice(archIdx, 1);
            this.persistNow(parentAgentId);
            return {
              cleanedManaged: [removed.id],
              clearedArchived: 1,
              dismissedNative: [],
              remainingActive: state.subagents.length,
            };
          }
        }
        throw Object.assign(new Error(`Subagent '${rawAgentId}' was not found in this manual session.`), { status: 404 });
      }
      if (target.state === 'working' || this.activeRuns.has(target.id) || this.pendingFollowUps.has(target.id)) {
        throw Object.assign(new Error('Worker is still active. Stop it first.'), { status: 409 });
      }
      const idx = state.subagents.indexOf(target);
      if (idx >= 0) state.subagents.splice(idx, 1);
      let clearedArchived = 0;
      if (includeArchived && Array.isArray(state.archived)) {
        const before = state.archived.length;
        state.archived = state.archived.filter((item) => item.id !== target.id);
        clearedArchived = before - state.archived.length;
      }
      this.appendBoard(state, {
        agent: state.parentName || 'coordinator',
        kind: 'status',
        text: `Cleaned up @${target.name}`,
      });
      this.persistNow(parentAgentId);
      return {
        cleanedManaged: [target.id],
        clearedArchived,
        dismissedNative: [],
        remainingActive: state.subagents.length,
      };
    }

    if (!state && nativeIds.length > 0 && SAFE_ID_RE.test(parentAgentId)) {
      state = this.ensureParentState({
        agentId: parentAgentId,
        cwd: '',
        name: 'Coordinator',
        runtimeType: 'manual',
      });
    }
    if (!state) {
      return { cleanedManaged: [], clearedArchived: 0, dismissedNative: [], remainingActive: 0 };
    }

    const cleanedManaged: string[] = [];
    const remaining: ManualManagedSubagentRecord[] = [];
    for (const sub of state.subagents) {
      if (sub.state === 'working' || this.activeRuns.has(sub.id) || this.pendingFollowUps.has(sub.id)) {
        remaining.push(sub);
      } else {
        cleanedManaged.push(sub.id);
      }
    }
    state.subagents = remaining;

    let clearedArchived = 0;
    if (includeArchived && Array.isArray(state.archived) && state.archived.length > 0) {
      clearedArchived = state.archived.length;
      state.archived = [];
    }

    const dismissedNative: string[] = [];
    if (nativeIds.length > 0) {
      const existing = new Set(
        (state.dismissedSubagentIds ?? []).map((id) => id.toLowerCase()),
      );
      const next = [...(state.dismissedSubagentIds ?? [])];
      for (const id of nativeIds) {
        if (!existing.has(id)) {
          existing.add(id);
          next.push(id);
          dismissedNative.push(id);
        }
      }
      state.dismissedSubagentIds = next.length > 500 ? next.slice(next.length - 500) : next;
    }

    if (cleanedManaged.length > 0 || clearedArchived > 0 || dismissedNative.length > 0) {
      this.persistNow(parentAgentId);
    }

    return {
      cleanedManaged,
      clearedArchived,
      dismissedNative,
      remainingActive: state.subagents.length,
    };
  }

  getDismissedSubagentIds(parentAgentId: string): Set<string> {
    const state = this.loadParentState(parentAgentId);
    if (!state?.dismissedSubagentIds?.length) return new Set();
    return new Set(state.dismissedSubagentIds.map((id) => id.toLowerCase()));
  }

  unDismissSubagentIds(parentAgentId: string, ids: string[]): void {
    if (!ids.length) return;
    const state = this.loadParentState(parentAgentId);
    if (!state?.dismissedSubagentIds?.length) return;
    const removeSet = new Set(ids.map((id) => id.trim().toLowerCase()).filter(Boolean));
    if (!removeSet.size) return;
    const next = state.dismissedSubagentIds.filter((id) => !removeSet.has(id.toLowerCase()));
    if (next.length !== state.dismissedSubagentIds.length) {
      state.dismissedSubagentIds = next;
      this.persistNow(parentAgentId);
    }
  }

  dismissBackgroundTask(parentAgentId: string, taskId: string): void {
    const cleanId = cleanText(taskId, 256)?.toLowerCase();
    if (!cleanId) return;
    let state = this.loadParentState(parentAgentId);
    if (!state && SAFE_ID_RE.test(parentAgentId)) {
      state = this.ensureParentState({
        agentId: parentAgentId,
        cwd: '',
        name: 'Coordinator',
        runtimeType: 'manual',
      });
    }
    if (!state) return;
    const current = state.dismissedBackgroundTaskIds ?? [];
    if (current.some((id) => id.toLowerCase() === cleanId)) return;
    const next = [...current, cleanId];
    state.dismissedBackgroundTaskIds = next.length > 200 ? next.slice(next.length - 200) : next;
    this.persistNow(parentAgentId);
  }

  getDismissedBackgroundTaskIds(parentAgentId: string): Set<string> {
    const state = this.loadParentState(parentAgentId);
    if (!state?.dismissedBackgroundTaskIds?.length) return new Set();
    return new Set(state.dismissedBackgroundTaskIds.map((id) => id.toLowerCase()));
  }

  private retire(state: PersistedParentState, worker: ManualManagedSubagentRecord) {
    if (worker.state==='working' || this.activeRuns.has(worker.id) || this.pendingFollowUps.has(worker.id))
      throw Object.assign(Error('Worker is still active.'),{status:409});
    (state.archived ??= []).push(worker);
    state.subagents.splice(state.subagents.indexOf(worker),1);
    this.appendBoard(state,{agent:'coordinator',kind:'status',text:'Archived @'+worker.name});
  }

  archiveSubagent(parentAgentId:string,workerId:string) {
    const state=this.loadParentState(parentAgentId);
    const worker=state?.subagents.find(item=>item.id===workerId);
    if(!state || !worker) throw Object.assign(Error('Unknown worker.'),{status:404});
    this.retire(state,worker);
    this.persistNow(parentAgentId);
    return {archived:true};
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
      this.cancelPendingApprovalsForAttempt(target.id);
      target.state = 'killed';
      target.completedSignaled = false;
      target.error = stopReason;
      target.statusMessage = stopReason.slice(0, 160);
      target.updatedAt = new Date().toISOString();
      this.updateWorkerRunStatusInStore(target, 'killed', 'killed');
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

    const parentModelDisplay = formatCleanModelDisplayName(parent.model);
    const parentReasoning = extractReasoningFromModelSlug(parent.model);
    const coordWorking = state.subagents.some((s) => s.state === 'working');
    const coordinator: ManualSwarmMember = {
      name: 'coordinator',
      conversationId: parent.id,
      role: 'coordinator',
      runtimeType: parent.runtimeType,
      ...(parent.model ? { modelId: parent.model } : {}),
      ...(parentModelDisplay ? { model: parentModelDisplay, modelDisplayName: parentModelDisplay } : {}),
      ...(parentReasoning ? { reasoningLevel: parentReasoning } : {}),
      modelSource: parent.model ? 'requested' : 'unknown',
      origin: 'managed',
      authority: 'controlled',
      outcome: coordWorking ? 'running' : 'waiting',
      state: coordWorking ? 'working' : 'waiting',
    };

    const workerMembers: ManualSwarmMember[] = state.subagents.map((sub) => {
      const cleanModel = formatCleanSubagentModel(sub);
      return {
        name: sub.name,
        conversationId: sub.id,
        role: 'worker',
        model: cleanModel,
        modelId: sub.runtimeModelId,
        modelDisplayName: cleanModel,
        ...(sub.reasoningLevel ? { reasoningLevel: sub.reasoningLevel } : {}),
        modelSource: 'requested',
        origin: 'managed',
        authority: 'controlled',
        outcome: managedWorkerOutcome(sub),
        runtimeType: sub.runtimeType,
        accessMode: sub.accessMode,
        workspaceMode: sub.workspaceMode ?? (sub.isolation === 'worktree' ? 'branch' : 'inherit'),
        state: sub.state,
        ...(sub.completedSignaled ? { completedSignaled: true } : {}),
        ...(sub.failed ? { failed: true } : {}),
        ...(sub.error ? { error: sanitizePublicText(sub.error, 400) } : {}),
        ...(sub.statusMessage ? { statusMessage: sanitizePublicText(sub.statusMessage, 160) } : {}),
        task: sanitizePublicText(sub.instruction, 240) || '',
      };
    });

    const subagents: ManualSwarmSubagent[] = state.subagents.map((sub) => {
      const cleanModel = formatCleanSubagentModel(sub);
      const task = sanitizePublicText(sub.instruction, 240);
      return {
        conversationId: sub.id,
        role: sub.name,
        typeName: formatRuntimeCliLabel(sub.runtimeType),
        model: cleanModel,
        ...(task ? { task } : {}),
        runtimeType: sub.runtimeType,
        modelId: sub.runtimeModelId,
        modelDisplayName: cleanModel,
        ...(sub.reasoningLevel ? { reasoningLevel: sub.reasoningLevel } : {}),
        modelSource: 'requested',
        origin: 'managed',
        authority: 'controlled',
        outcome: managedWorkerOutcome(sub),
        state: sub.state === 'working' || sub.state === 'waiting' ? 'alive' : 'stopped',
      };
    });

    for (const archived of (state.archived || []).slice().reverse()) {
      const task = sanitizePublicText(archived.instruction, 240);
      subagents.push({
        conversationId: archived.id,
        role: archived.name,
        state: 'stopped',
        ...(task ? { task } : {}),
        runtimeType: archived.runtimeType,
        model: formatCleanSubagentModel(archived),
        origin: 'managed',
        authority: 'observed',
        outcome: managedWorkerOutcome(archived),
      });
    }
    const threads = workerMembers.length > 0
      ? [{
          id: 'cross-cli-workers',
          title: 'Cross-CLI Subagents',
          goal: 'Managed external CLI workers with task briefs and live transcripts.',
          origin: 'managed' as const,
          tasks: workerMembers.map((m) => m.name),
        }]
      : undefined;
    const latestBoardSeq = state.board.length ? state.board[state.board.length - 1].seq : 0;
    return {
      title: sanitizePublicText(state.title, 120) || 'Cross-CLI Subagents',
      ...(threads ? { threads } : {}),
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
    const messages = filtered.slice(-limit).map((msg) => ({
      ...msg,
      agent: sanitizePublicText(msg.agent, 120) || 'agent',
      text: sanitizePublicText(msg.text, 8_000) || '',
    }));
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
    return state.subagents.some((item) => item.id.toLowerCase() === target) || !!state.archived?.some(item=>item.id.toLowerCase()===target);
  }

  readSubagentTranscript(parentAgentId: string, conversationId: string): {
    messages: ManualMessage[];
    questions: ManualQuestion[];
    truncated: boolean;
    bound: boolean;
  } | undefined {
    const state = this.loadParentState(parentAgentId);
    if (!state) return undefined;
    const sub = this.findSubagent(state, conversationId) ?? state.archived?.find(item=>item.id===conversationId);
    if (!sub) return undefined;
    return {
      messages: sub.messages.map((msg) => ({ ...msg, ...(msg.tools ? { tools: [...msg.tools] } : {}) })),
      questions: [],
      truncated: false,
      bound: true,
    };
  }

  buildSubagentToolItems(parentAgentId: string): (ManualToolItem & {parentPromptId?: string})[] {
    const state = this.loadParentState(parentAgentId);
    if (!state || !state.subagents.length) return [];
    return state.subagents.map((sub) => {
      const modelLabel = formatCleanSubagentModel(sub);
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
      const rawOutput = sub.latestOutput
        ? sub.latestOutput
        : sub.error
          ? sub.error
          : stoppedWithoutCompletion
            ? (sub.state === 'killed' ? 'Stopped by parent session.' : 'Subagent stopped before completing.')
            : undefined;
      const output = sanitizePublicText(rawOutput, 2_000);
      const detail = sanitizePublicText(sub.instruction, 240);
      return {
        parentPromptId: sub.parentPromptId,
        id: `atris-subagent:${sub.id}`,
        name: 'agent_spawn',
        summary: `${sub.name} (${modelLabel})${statusSuffix}`,
        ...(detail ? { detail } : {}),
        ...(output ? { output } : {}),
        status,
        mcpServer: 'atris_workspace',
        mcpTool: 'agent_spawn',
        toolCategory: 'subagent',
        toolKind: 'subagent',
        labelKey: 'tool.subagent',
        target: sub.name,
        subagent: {
          conversationId: sub.id,
          role: sub.name,
          typeName: formatRuntimeCliLabel(sub.runtimeType),
          model: modelLabel,
          runtimeType: sub.runtimeType,
          modelId: sub.runtimeModelId,
          modelDisplayName: modelLabel,
          ...(sub.reasoningLevel ? { reasoningLevel: sub.reasoningLevel } : {}),
          modelSource: 'requested',
          origin: 'managed',
          authority: 'controlled',
          outcome: managedWorkerOutcome(sub),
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
    for (const entry of this.pendingApprovals.values()) {
      if (entry.record.status === 'pending') {
        this.expirePendingApprovalEntry(entry, 'Manager shutting down');
      }
    }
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
  const memberKey = (member: ManualSwarmMember): string => {
    if (member.role === 'coordinator') return 'coordinator';
    const conv = member.conversationId.toLowerCase();
    if (conv) return conv;
    return `${member.origin || 'native'}:${member.name.toLowerCase()}`;
  };
  for (const member of nativeSwarm.members) {
    memberByKey.set(memberKey(member), member);
  }
  for (const member of managedSwarm.members) {
    if (member.role === 'coordinator' && memberByKey.has('coordinator')) continue;
    const key = memberKey(member);
    const existing = memberByKey.get(key);
    memberByKey.set(key, existing ? { ...existing, ...member } : member);
  }

  const subagentByConv = new Map<string, ManualSwarmSubagent>();
  for (const sub of nativeSwarm.subagents) subagentByConv.set(sub.conversationId.toLowerCase(), sub);
  for (const sub of managedSwarm.subagents) subagentByConv.set(sub.conversationId.toLowerCase(), sub);

  const mergedMembers = [...memberByKey.values()];
  const threads = nativeSwarm.threads ? [...nativeSwarm.threads] : [];
  const managedThreadedNames = new Set(
    threads
      .filter((t) => t.origin === 'managed')
      .flatMap((t) => t.tasks),
  );
  const nativeThreadNames = new Set(
    threads
      .filter((t) => t.origin !== 'managed')
      .flatMap((t) => t.tasks),
  );
  const nativeMemberNames = new Set(
    nativeSwarm.members
      .filter((m) => m.role !== 'coordinator' && m.origin !== 'managed')
      .map((m) => m.name),
  );
  const unthreadedManagedNames = mergedMembers
    .filter((m) => m.role !== 'coordinator' && m.origin === 'managed')
    .filter((m) => !managedThreadedNames.has(m.name) && !(nativeThreadNames.has(m.name) && !nativeMemberNames.has(m.name)))
    .map((m) => m.name);

  if (unthreadedManagedNames.length > 0) {
    const existingCrossCliIdx = threads.findIndex((t) => t.id === 'cross-cli-workers');
    if (existingCrossCliIdx >= 0) {
      const existing = threads[existingCrossCliIdx];
      threads[existingCrossCliIdx] = {
        ...existing,
        origin: 'managed',
        tasks: [...new Set([...existing.tasks, ...unthreadedManagedNames])],
      };
    } else {
      threads.push({
        id: 'cross-cli-workers',
        title: 'Cross-CLI Subagents',
        goal: 'Managed external CLI workers with task briefs and live transcripts.',
        origin: 'managed',
        tasks: [...new Set(unthreadedManagedNames)],
      });
    }
  }

  return {
    ...(nativeSwarm.title || managedSwarm.title ? { title: nativeSwarm.title || managedSwarm.title } : {}),
    ...(nativeSwarm.goal ? { goal: nativeSwarm.goal } : {}),
    ...(threads.length ? { threads } : {}),
    members: mergedMembers,
    subagents: [...subagentByConv.values()],
    totalBoardCount: nativeSwarm.totalBoardCount + managedSwarm.totalBoardCount,
    latestBoardSeq: nativeSwarm.latestBoardSeq + managedSwarm.latestBoardSeq,
  };
}

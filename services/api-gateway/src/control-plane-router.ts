import type { Express, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  formatRuntimeCliLabel,
  normalizeRuntimeTypeHint,
  resolveModelRouteHint,
  type AgentMessage,
  type AgentRole,
  type TaskBrief,
} from '@atris-agent-code/domain';
import {
  agentInstances,
  artifacts,
  missionEvents,
  turnDirectives,
  type AtrisDatabase,
} from '@atris-agent-code/database';
import { redactSensitiveString, redactSensitiveValue, type LocalEventBus } from '@atris-agent-code/event-bus';
import type { RuntimeHost } from '@atris-agent-code/runtime-host';
import type { WorkspaceManager } from '@atris-agent-code/workspace-manager';
import type { CoordinationMCP } from '@atris-agent-code/coordination-mcp';
import { ControlPlaneGrantRegistry, type ControlPlaneGrant } from './control-plane-grants';
import type { ExecutionStore, RegisterContinuationBarrierResult } from './execution-store';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ManualIntegrationGateway } from './manual-integration-gateway';
import {
  executePlanningMcpTool,
  isPlanningMcpTool,
  PLANNING_MCP_TOOLS,
  WORKSPACE_GET_RULES_SCHEMA,
} from './planning-mcp-tools';
import type { PlanningStore } from './planning-store';

const VALID_ROLES = new Set<AgentRole>(['orchestrator', 'builder', 'reviewer', 'researcher', 'qa']);
const MESSAGE_KINDS = new Set<NonNullable<AgentMessage['kind']>>(['message', 'handoff', 'review_request', 'summary']);
const FAILURE_TASK_STATES = new Set(['rejected', 'failed']);
const TERMINAL_AGENT_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const MAX_AWAIT_TIMEOUT_MS = 120_000;
const DEFAULT_ARTIFACT_READ_MAX_CHARS = 40_000;
const DEFAULT_DIFF_MAX_CHARS = 60_000;
const MAX_BOUNDED_OUTPUT_CHARS = 200_000;

const SPAWN_POLICY: Record<AgentRole, AgentRole[]> = {
  orchestrator: ['builder', 'reviewer', 'researcher', 'qa'],
  builder: ['reviewer', 'researcher', 'qa'],
  reviewer: ['researcher', 'qa'],
  researcher: ['researcher'],
  qa: ['researcher'],
};

export interface ControlPlaneOrchestrator {
  retryTasks?: (
    missionId: string,
    taskIds: string[],
    context: { runId: string; turnId: string; planId: string },
  ) => Promise<unknown>;
  retryTask?: (taskId: string) => Promise<unknown>;
  requestRevision?: (taskId: string, reason: string) => Promise<void>;
  cancelTask?: (taskId: string, reason?: string) => Promise<unknown>;
}

export interface ControlPlaneRuntimeHost extends Pick<RuntimeHost, 'getModelCatalogService' | 'getAccountProfileManager'> {
  stopSession?: (sessionId: string) => Promise<void>;
  sendInput?: (targetAgentId: string, input: { content: string; attachments?: unknown[] }) => Promise<boolean | void>;
  getAdapter?: (adapterId: string) => {
    sendInput?: (sessionId: string, input: any) => Promise<boolean | void>;
    getAdapterCapabilities?: () => { liveSteer?: boolean };
  } | undefined;
  getAdapterCapabilities?: (adapterId: string) => { liveSteer?: boolean } | undefined;
}

export interface WorkspaceApplyRequestInput {
  missionId: string;
  candidateId: string;
  expectedRevision: string;
  planId?: string | null;
  runId?: string | null;
  summary?: string;
  requestedByAgentId: string;
  requestedByTaskId: string;
}

export interface PlanBoardUpdateRecord {
  missionId: string;
  agentInstanceId: string;
  items: Array<Record<string, unknown>>;
  summary?: string;
  updatedAt: string;
}

export interface ControlPlaneServices {
  missionQuestions?: import('./worker-exchange').WorkerExchange;
  coordination: CoordinationMCP;
  eventBus: LocalEventBus;
  workspaceManager: WorkspaceManager;
  grants: ControlPlaneGrantRegistry;
  integrations?: ManualIntegrationGateway;
  planningStore?: PlanningStore;
  sharedPlanSync?: import('./shared-plan-sync').SharedPlanSyncService;
  runtimeHost?: ControlPlaneRuntimeHost;
  orchestrator?: ControlPlaneOrchestrator;
  db?: AtrisDatabase;
  executionStore?: ExecutionStore;
  requestWorkspaceApply?: (input: WorkspaceApplyRequestInput) => Promise<Record<string, unknown>>;
  onContinuationBarrierRegistered?: (result: RegisterContinuationBarrierResult) => void | Promise<void>;
  onPlanBoardUpdate?: (update: PlanBoardUpdateRecord) => void | Promise<void>;
}

const execFileAsync = promisify(execFile);

function normalizeRoleOptional(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

const REVISION_FIELD_KEYS = [
  'reviewedRevision',
  'targetRevision',
  'candidateRevision',
  'expectedRevision',
  'headRevision',
  'headCommitSha',
  'commitSha',
  'revision',
  'reviewPackHash',
] as const;

const GATE_REVISION_FIELD_KEYS = [
  'reviewedRevision',
  'targetRevision',
  'candidateRevision',
  'expectedRevision',
  'headCommitSha',
] as const;

function extractRevisionFieldFromKeys(record: unknown, keys: readonly string[]): string | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  for (const key of keys) {
    const val = r[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function extractRevisionField(record: unknown): string | null {
  return extractRevisionFieldFromKeys(record, REVISION_FIELD_KEYS);
}

function extractGateRevisionField(record: unknown): string | null {
  return extractRevisionFieldFromKeys(record, GATE_REVISION_FIELD_KEYS);
}

function computeDirectoryContentDigest(dirPath: string): string {
  const hash = createHash('sha256');
  const walk = (currentDir: string, relPrefix: string) => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const stat = fs.lstatSync(fullPath);
        hash.update(`dir:${relPath}:${stat.mode}\n`);
        walk(fullPath, relPath);
      } else if (entry.isSymbolicLink()) {
        const stat = fs.lstatSync(fullPath);
        hash.update(`link:${relPath}:${stat.mode}->${fs.readlinkSync(fullPath)}\n`);
      } else if (entry.isFile()) {
        const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
        const fd = fs.openSync(fullPath, openFlags);
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile()) {
            hash.update(`other:${relPath}:${stat.mode}\n`);
          } else {
            const data = fs.readFileSync(fd);
            hash.update(`file:${relPath}:${stat.mode}:${data.length}\n`);
            hash.update(data);
            hash.update('\n');
          }
        } finally {
          fs.closeSync(fd);
        }
      } else {
        const stat = fs.lstatSync(fullPath);
        hash.update(`other:${relPath}:${stat.mode}\n`);
      }
    }
  };
  walk(dirPath, '');
  return hash.digest('hex');
}

export async function resolveCandidateRevision(
  services: Pick<ControlPlaneServices, 'workspaceManager'>,
  _missionId: string,
  candidateTask: Record<string, any>,
): Promise<string | null> {
  if (typeof (services.workspaceManager as any).getCandidateRevision === 'function') {
    const rev = await (services.workspaceManager as any).getCandidateRevision(candidateTask.id);
    if (typeof rev === 'string' && rev.trim()) return rev.trim();
  }

  let worktreeRecord: unknown = null;
  if (typeof (services.workspaceManager as any).getWorktreeForTask === 'function') {
    try {
      worktreeRecord = await (services.workspaceManager as any).getWorktreeForTask(candidateTask.id);
    } catch {
      worktreeRecord = null;
    }
  }
  const worktreePath = (worktreeRecord && typeof (worktreeRecord as any).path === 'string' && (worktreeRecord as any).path.trim())
    ? String((worktreeRecord as any).path).trim()
    : (typeof candidateTask.worktreeId === 'string' && candidateTask.worktreeId.trim()
      ? candidateTask.worktreeId.trim()
      : null);

  if (worktreePath && fs.existsSync(worktreePath)) {
    let isGitWorktree = false;
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: worktreePath,
        windowsHide: true,
      });
      isGitWorktree = stdout.trim() === 'true';
    } catch {
      isGitWorktree = false;
    }

    if (isGitWorktree) {
      let statusOut = '';
      try {
        const res = await execFileAsync('git', ['status', '--porcelain'], {
          cwd: worktreePath,
          windowsHide: true,
        });
        statusOut = res.stdout;
      } catch (error: any) {
        throw Object.assign(
          new Error(`Failed to inspect Git worktree status for candidate ${candidateTask.id}: ${error?.message || 'unknown git error'}`),
          { status: 409, code: 'DIRTY_CANDIDATE_WORKTREE' },
        );
      }
      if (statusOut.trim().length > 0) {
        throw Object.assign(
          new Error(`Candidate ${candidateTask.id} worktree has uncommitted changes; a clean committed candidate is required before apply.`),
          { status: 409, code: 'DIRTY_CANDIDATE_WORKTREE' },
        );
      }
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
          cwd: worktreePath,
          windowsHide: true,
        });
        const sha = stdout.trim();
        return sha || null;
      } catch {
        return null;
      }
    }

    // Non-Git worktree on disk: ALWAYS compute deterministic digest over canonical paths, file mode/type, and exact bytes.
    return computeDirectoryContentDigest(worktreePath);
  }

  const fromTask = extractRevisionField(candidateTask);
  if (fromTask) return fromTask;

  const fromWorktree = extractRevisionField(worktreeRecord);
  if (fromWorktree) return fromWorktree;

  if (typeof (services.workspaceManager as any).buildTaskReviewPack === 'function') {
    try {
      const pack = await services.workspaceManager.buildTaskReviewPack(candidateTask.id);
      const fromPack = extractRevisionField(pack);
      if (fromPack) return fromPack;
      if (typeof pack?.contentHash === 'string' && pack.contentHash.trim() && pack.contentHash !== 'empty') {
        return pack.contentHash.trim();
      }
    } catch {
      // Ignore if review pack unavailable.
    }
  }

  return null;
}

async function extractGateRevision(
  services: ControlPlaneServices,
  missionId: string,
  gateTask: Record<string, any>,
): Promise<string | null> {
  const fromTask = extractGateRevisionField(gateTask)
    || extractGateRevisionField(gateTask.reviewPack)
    || extractGateRevisionField(gateTask.metadataJson)
    || extractGateRevisionField(gateTask.metadata);
  if (fromTask) return fromTask;

  if (typeof (services.workspaceManager as any).listTaskAttempts === 'function') {
    try {
      const attempts = await services.workspaceManager.listTaskAttempts(gateTask.id);
      if (Array.isArray(attempts) && attempts.length > 0) {
        const eligible = attempts.filter((a) => !a?.status || (a.status !== 'failed' && a.status !== 'expired'));
        const latest = [...eligible].sort((a, b) => (b.attemptNumber ?? 0) - (a.attemptNumber ?? 0))[0];
        if (latest) {
          const fromAttempt = extractGateRevisionField(latest)
            || extractGateRevisionField(latest.reviewPack);
          if (fromAttempt) return fromAttempt;
        }
      }
    } catch {
      // Optional in lightweight test fixtures.
    }
  }

  let taskArtifacts: Array<Record<string, any>> = [];
  if (typeof (services.workspaceManager as any).listArtifacts === 'function') {
    try {
      taskArtifacts = await services.workspaceManager.listArtifacts(missionId, { taskId: gateTask.id });
    } catch {
      taskArtifacts = [];
    }
  } else if (services.db) {
    try {
      taskArtifacts = await services.db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.missionId, missionId), eq(artifacts.taskId, gateTask.id)))
        .orderBy(desc(artifacts.createdAt));
    } catch {
      taskArtifacts = [];
    }
  }
  for (const art of taskArtifacts) {
    const meta = art.metadataJson && typeof art.metadataJson === 'object' ? art.metadataJson as Record<string, unknown> : null;
    if (art.type !== 'review_pack' && meta?.kind !== 'review_pack') continue;
    const fromMeta = extractGateRevisionField(meta);
    if (fromMeta) return fromMeta;
    if (typeof meta?.contentHash === 'string' && meta.contentHash.trim()) {
      return meta.contentHash.trim();
    }
  }

  return null;
}

function resolveCandidateQualityGates(
  tasks: Array<Record<string, any>>,
  candidateTask: Record<string, any>,
): { reviewers: Array<Record<string, any>>; qas: Array<Record<string, any>> } {
  const planTasks = candidateTask.planId
    ? tasks.filter((task) => !task.planId || task.planId === candidateTask.planId)
    : tasks;

  const byId = new Map(planTasks.map((task) => [task.id, task]));
  const dependentsOf = new Map<string, string[]>();
  const addEdge = (parentId: string, childId: string) => {
    const list = dependentsOf.get(parentId) || [];
    list.push(childId);
    dependentsOf.set(parentId, list);
  };

  for (const task of planTasks) {
    if (Array.isArray(task.dependsOn)) {
      for (const depId of task.dependsOn) addEdge(String(depId), task.id);
    }
    if (task.parentTaskId) addEdge(String(task.parentTaskId), task.id);
  }

  const visited = new Set<string>([candidateTask.id]);
  const queue = [...(dependentsOf.get(candidateTask.id) || [])];
  const downstream: Array<Record<string, any>> = [];
  while (queue.length > 0) {
    const nextId = queue.shift()!;
    if (visited.has(nextId)) continue;
    visited.add(nextId);
    const task = byId.get(nextId);
    if (!task) continue;
    downstream.push(task);
    for (const childId of dependentsOf.get(nextId) || []) {
      queue.push(childId);
    }
  }

  return {
    reviewers: downstream.filter((task) => normalizeRoleOptional(task.assignedRole) === 'reviewer'),
    qas: downstream.filter((task) => normalizeRoleOptional(task.assignedRole) === 'qa'),
  };
}

interface AgentView {
  id: string;
  missionId: string;
  role?: string | null;
  status: string;
  taskId?: string | null;
  parentAgentId?: string | null;
  displayName?: string;
  model?: string;
  statusMessage?: string;
}

interface EnrichedAgentView extends AgentView {
  resultSummary?: string | null;
  error?: string | null;
  artifactIds: string[];
}

function normalizeRole(value: unknown): AgentRole {
  const role = String(value || '').toLowerCase() as AgentRole;
  if (!VALID_ROLES.has(role)) throw new Error(`Unsupported agent role '${String(value || '')}'.`);
  return role;
}

function callerRole(grant: ControlPlaneGrant): AgentRole {
  return normalizeRole(grant.role);
}

function cleanString(value: unknown, maxLength = 8_000): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLength);
}

function redactAndCleanString(value: unknown, maxLength = 8_000): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const redacted = redactSensitiveString(trimmed).trim();
  if (!redacted) return undefined;
  return redacted.length > maxLength ? redacted.slice(0, maxLength) : redacted;
}

function cleanStringList(value: unknown, maxItems = 32, maxLength = 512): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((item) => cleanString(typeof item === 'string' ? item : String(item ?? ''), maxLength))
    .filter((item): item is string => Boolean(item))
    .slice(0, maxItems);
  return items.length ? [...new Set(items)] : undefined;
}

function assertOrchestrator(grant: ControlPlaneGrant, actionLabel: string): void {
  if (callerRole(grant) !== 'orchestrator') {
    throw Object.assign(
      new Error(`${grant.role} agents are not allowed to ${actionLabel}. Only the orchestrator may perform this action.`),
      { status: 403 },
    );
  }
}

function validateAccessModeForRole(
  role: AgentRole,
  requested: unknown,
): 'read-only' | 'workspace-write' | undefined {
  if (requested === undefined || requested === null || requested === '') return undefined;
  if (requested !== 'read-only' && requested !== 'workspace-write') {
    throw new Error(`Invalid accessMode '${String(requested)}'. Expected 'read-only' or 'workspace-write'.`);
  }
  if (role !== 'builder' && requested === 'workspace-write') {
    throw Object.assign(
      new Error(`Role '${role}' is not allowed to run with accessMode 'workspace-write'.`),
      { status: 403 },
    );
  }
  return requested;
}

function validateRelativeWorktreePath(requestedPath: string): string {
  const normalized = requestedPath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (
    !normalized
    || normalized.length > 2048
    || normalized.includes('\0')
    || path.isAbsolute(normalized)
    || /^[a-zA-Z]:[\\/]/.test(requestedPath)
    || /^[/\\]{2}/.test(requestedPath)
  ) {
    throw Object.assign(new Error('Invalid worktree relative path.'), { status: 400 });
  }
  const segments = normalized.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || /[\x00-\x1f]/.test(part))) {
    throw Object.assign(new Error('Worktree relative path escapes the task worktree.'), { status: 400 });
  }
  return normalized;
}

async function listMissionAgents(
  services: Pick<ControlPlaneServices, 'coordination' | 'workspaceManager'>,
  missionId: string,
): Promise<AgentView[]> {
  const registered = services.coordination.listAgents(missionId) as AgentView[];
  const tasks = await services.workspaceManager.listTasks(missionId);
  const byId = new Map<string, AgentView>();

  for (const agent of registered) byId.set(agent.id, { ...agent });
  for (const task of tasks) {
    if (!task.assignedAgentId) continue;
    const existing = byId.get(task.assignedAgentId);
    const taskStatus = String(task.status || 'idle');
    const inferredStatus = taskStatus === 'cancelled'
      ? 'cancelled'
      : FAILURE_TASK_STATES.has(taskStatus)
        ? 'failed'
        : taskStatus === 'done'
          ? 'completed'
          : taskStatus === 'running'
            ? 'running'
            : existing?.status || 'idle';

    // Preserve a terminal status observed via live events if the task row hasn't caught up yet;
    // when the task row itself is terminal, task truth wins.
    const status = TERMINAL_AGENT_STATUSES.has(inferredStatus)
      ? inferredStatus
      : existing?.status && TERMINAL_AGENT_STATUSES.has(existing.status)
        ? existing.status
        : inferredStatus === 'running' && existing?.status === 'waiting'
          ? 'waiting'
          : inferredStatus;

    byId.set(task.assignedAgentId, {
      id: task.assignedAgentId,
      missionId,
      role: existing?.role || task.assignedRole,
      status,
      taskId: task.id,
      parentAgentId: existing?.parentAgentId,
      displayName: existing?.displayName || task.title,
      model: existing?.model,
      statusMessage: existing?.statusMessage,
    });
  }

  return [...byId.values()];
}

async function requireMissionAgent(
  services: Pick<ControlPlaneServices, 'coordination' | 'workspaceManager'>,
  missionId: string,
  agentId: string,
): Promise<AgentView> {
  const agent = (await listMissionAgents(services, missionId)).find((candidate) => candidate.id === agentId);
  if (!agent) throw new Error(`Agent ${agentId} is not part of mission ${missionId}.`);
  return agent;
}

function assertSpawnAllowed(grant: ControlPlaneGrant, requestedRole: AgentRole): void {
  const allowed = SPAWN_POLICY[callerRole(grant)];
  if (!allowed.includes(requestedRole)) {
    throw new Error(`${grant.role} agents are not allowed to spawn a ${requestedRole} agent.`);
  }
}

async function effectiveAgentState(
  services: Pick<ControlPlaneServices, 'coordination' | 'workspaceManager'>,
  missionId: string,
  agentId: string,
): Promise<AgentView> {
  return requireMissionAgent(services, missionId, agentId);
}

async function loadConnectedCatalog(runtimeHost: ControlPlaneRuntimeHost) {
  const profiles = (await runtimeHost.getAccountProfileManager().getProfiles())
    .filter((profile) => profile.authStatus === 'connected');
  const connectedIds = new Set(profiles.map((profile) => profile.id));
  let catalog = runtimeHost.getModelCatalogService().getCachedCatalog()
    .filter((item) => connectedIds.has(item.accountProfileId));
  if (!catalog.length && profiles.length) {
    catalog = (await runtimeHost.getModelCatalogService().discoverLiveModels(profiles))
      .filter((item) => connectedIds.has(item.accountProfileId));
  }
  return { profiles, catalog: catalog.filter((item) => item.availability === 'available') };
}

async function enrichAgentState(
  services: ControlPlaneServices,
  missionId: string,
  state: AgentView,
  hint?: { status?: string; resultSummary?: string; error?: string },
): Promise<EnrichedAgentView> {
  const effectiveStatus = TERMINAL_AGENT_STATUSES.has(state.status)
    ? state.status
    : hint?.status || state.status;

  let resultSummary: string | null = hint?.resultSummary ?? null;
  let error: string | null = hint?.error ?? null;

  // Inspect latest task_attempts for durable resultSummary / error
  if (state.taskId && typeof (services.workspaceManager as any).listTaskAttempts === 'function') {
    try {
      const attempts = await services.workspaceManager.listTaskAttempts(state.taskId);
      if (attempts.length > 0) {
        const latest = [...attempts].sort((a, b) => (b.attemptNumber ?? 0) - (a.attemptNumber ?? 0))[0];
        if (!resultSummary && latest?.resultSummary) resultSummary = latest.resultSummary;
        if (!error && latest?.error) error = latest.error;
      }
    } catch {
      // Optional in lightweight test fixtures.
    }
  }

  // Fallback to mission_events when DB is wired and resultSummary/error are still missing
  if (services.db && (!resultSummary || !error) && TERMINAL_AGENT_STATUSES.has(effectiveStatus)) {
    try {
      const eventRows = await services.db
        .select()
        .from(missionEvents)
        .where(and(
          eq(missionEvents.missionId, missionId),
          inArray(missionEvents.type, ['task_completed', 'task_failed', 'agent_completed', 'agent_cancelled']),
        ))
        .orderBy(desc(missionEvents.createdAt));

      for (const row of eventRows) {
        const matchesAgent = row.agentInstanceId === state.id;
        const matchesTask = Boolean(state.taskId && row.taskId === state.taskId);
        if (!matchesAgent && !matchesTask) continue;
        const payload = (row.payload || {}) as Record<string, unknown>;
        if (!resultSummary && (row.type === 'task_completed' || row.type === 'agent_completed')) {
          const text = cleanString(payload.result ?? payload.summary, 16_000);
          if (text) resultSummary = text;
        }
        if (!error && (row.type === 'task_failed' || row.type === 'agent_cancelled')) {
          const text = cleanString(payload.error ?? payload.reason, 8_000);
          if (text) error = text;
        }
        if (resultSummary && error) break;
      }
    } catch {
      // Optional if mission_events table is absent in isolated unit fixtures.
    }
  }

  // Final fallback to runtime registry statusMessage
  if (!resultSummary && effectiveStatus === 'completed' && state.statusMessage) {
    resultSummary = state.statusMessage;
  }
  if (!error && (effectiveStatus === 'failed' || effectiveStatus === 'cancelled') && state.statusMessage) {
    error = state.statusMessage;
  }

  // Gather mission-scoped artifact IDs produced by this task or agent
  const artifactIdSet = new Set<string>();
  if (state.taskId && typeof (services.workspaceManager as any).listArtifacts === 'function') {
    try {
      const rows = await services.workspaceManager.listArtifacts(missionId, { taskId: state.taskId });
      for (const row of rows) artifactIdSet.add(row.id);
    } catch {
      // Ignore if artifacts table is absent in lightweight fixture.
    }
  } else if (services.db) {
    try {
      const rows = await services.db
        .select({ id: artifacts.id, taskId: artifacts.taskId, agentInstanceId: artifacts.agentInstanceId })
        .from(artifacts)
        .where(eq(artifacts.missionId, missionId));
      for (const row of rows) {
        if ((state.taskId && row.taskId === state.taskId) || row.agentInstanceId === state.id) {
          artifactIdSet.add(row.id);
        }
      }
    } catch {
      // Ignore if artifacts table is absent in lightweight fixture.
    }
  }

  return {
    ...state,
    status: effectiveStatus,
    resultSummary,
    error,
    artifactIds: [...artifactIdSet],
  };
}

async function resolveTargetBuilderTask(
  services: Pick<ControlPlaneServices, 'workspaceManager'>,
  grant: ControlPlaneGrant,
  explicitTaskId?: string,
) {
  if (explicitTaskId) {
    const task = await services.workspaceManager.getTask(explicitTaskId);
    if (!task) throw Object.assign(new Error(`Task ${explicitTaskId} was not found.`), { status: 404 });
    if (task.missionId !== grant.missionId) {
      throw Object.assign(new Error(`Task ${explicitTaskId} belongs to another mission and cannot be inspected.`), { status: 403 });
    }
    return task;
  }

  const allTasks = await services.workspaceManager.listTasks(grant.missionId);
  const byId = new Map(allTasks.map((task) => [task.id, task]));
  const callerTask = byId.get(grant.taskId);

  if (callerTask?.worktreeId) return callerTask;

  // Traverse upstream dependsOn (BFS) looking for a Builder task with a worktree
  if (callerTask) {
    const visited = new Set<string>([callerTask.id]);
    const queue: string[] = [
      ...((Array.isArray(callerTask.dependsOn) ? callerTask.dependsOn : []) as string[]),
      ...(callerTask.parentTaskId ? [callerTask.parentTaskId] : []),
      ...(callerTask.revisionOfTaskId ? [callerTask.revisionOfTaskId] : []),
    ];
    let fallbackWorktreeTask: (typeof allTasks)[number] | undefined;

    while (queue.length > 0) {
      const nextId = queue.shift()!;
      if (visited.has(nextId)) continue;
      visited.add(nextId);
      const candidate = byId.get(nextId);
      if (!candidate) continue;
      if (candidate.worktreeId) {
        if (String(candidate.assignedRole || '').toLowerCase() === 'builder') return candidate;
        if (!fallbackWorktreeTask) fallbackWorktreeTask = candidate;
      }
      if (Array.isArray(candidate.dependsOn)) {
        for (const dep of candidate.dependsOn) queue.push(dep);
      }
    }
    if (fallbackWorktreeTask) return fallbackWorktreeTask;
  }

  // Fallback for Orchestrator or sibling inspection: latest Builder task in the mission with a worktree
  const missionBuilders = allTasks
    .filter((task) => String(task.assignedRole || '').toLowerCase() === 'builder' && Boolean(task.worktreeId))
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  if (missionBuilders[0]) return missionBuilders[0];

  return callerTask ?? null;
}

async function spawnForCaller(
  services: ControlPlaneServices,
  grant: ControlPlaneGrant,
  args: Record<string, any>,
  forcedRole?: AgentRole,
  forcedInstruction?: string,
  forcedReason?: string,
) {
  const role = forcedRole || normalizeRole(args.role || 'researcher');
  assertSpawnAllowed(grant, role);

  const instruction = forcedInstruction || cleanString(args.instruction, 20_000);
  if (!instruction) throw new Error('agent_spawn requires a non-empty instruction.');

  const spawnReason = forcedReason || cleanString(args.spawnReason, 2_000) || `Delegated by ${grant.role} agent ${grant.agentInstanceId}.`;
  const isOrchestrator = callerRole(grant) === 'orchestrator';

  const naturalModel = cleanString(args.model, 256);
  const naturalCli = cleanString(args.cli ?? args.runtimeType, 128);
  const explicitCatalogOverride = cleanString(args.modelCatalogId, 512);
  const explicitAccountOverride = cleanString(args.accountProfileId, 512);

  // CRITICAL AuthZ gate: non-orchestrator roles must NEVER bypass routing policy
  // via natural model/cli hints or explicit catalog/account overrides.
  if (!isOrchestrator && (naturalModel || naturalCli || explicitCatalogOverride || explicitAccountOverride)) {
    throw Object.assign(
      new Error(`${grant.role} agents are not allowed to override model or CLI routing. Only the orchestrator may specify model, cli, modelCatalogId, or accountProfileId.`),
      { status: 403 },
    );
  }

  const accessMode = validateAccessModeForRole(role, args.accessMode);
  const dependsOn = cleanStringList(args.dependsOn, 16, 256);
  const parentTaskId = cleanString(args.parentTaskId, 256) || grant.taskId;

  const hasBriefFields = Boolean(
    args.taskBrief || args.scope || args.deliverables || args.acceptanceCriteria || args.artifactRefs,
  );
  let taskBrief: TaskBrief | undefined;
  if (hasBriefFields) {
    const rawBrief = args.taskBrief && typeof args.taskBrief === 'object' ? args.taskBrief : {};
    const rawScope = args.scope && typeof args.scope === 'object'
      ? args.scope
      : rawBrief.scope && typeof rawBrief.scope === 'object'
        ? rawBrief.scope
        : undefined;
    const allowedPaths = cleanStringList(rawScope?.allowedPaths, 64, 512);
    const forbiddenPaths = cleanStringList(rawScope?.forbiddenPaths, 64, 512);
    const nonGoals = cleanStringList(rawScope?.nonGoals, 32, 512);
    const deliverables = cleanStringList(args.deliverables ?? rawBrief.deliverables, 32, 512);
    const acceptanceCriteria = cleanStringList(args.acceptanceCriteria ?? rawBrief.acceptanceCriteria, 32, 512);
    const artifactRefs = cleanStringList(args.artifactRefs ?? rawBrief.context?.artifactRefs, 32, 256);

    taskBrief = {
      objective: cleanString(rawBrief.objective, 20_000) || instruction,
      rationale: cleanString(rawBrief.rationale, 2_000) || spawnReason,
      role,
      ...(cleanString(args.displayName, 120) ? { displayName: cleanString(args.displayName, 120) } : {}),
      ...(cleanString(args.specialty, 160) ? { specialty: cleanString(args.specialty, 160) } : {}),
      ...(allowedPaths || forbiddenPaths || nonGoals
        ? {
            scope: {
              ...(allowedPaths ? { allowedPaths } : {}),
              ...(forbiddenPaths ? { forbiddenPaths } : {}),
              ...(nonGoals ? { nonGoals } : {}),
            },
          }
        : {}),
      ...(artifactRefs ? { context: { artifactRefs } } : {}),
      ...(deliverables ? { deliverables } : {}),
      ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
      ...(accessMode ? { accessMode } : {}),
    };
  }

  let modelCatalogId = isOrchestrator ? explicitCatalogOverride : undefined;
  let accountProfileId = isOrchestrator ? explicitAccountOverride : undefined;
  let runtimeAdapterId: string | undefined;
  let reasoningLevel = cleanString(args.reasoningLevel, 32);
  let routeSelectionMode = isOrchestrator && ['auto', 'prefer', 'fixed'].includes(String(args.routeSelectionMode))
    ? args.routeSelectionMode
    : undefined;

  // Resolve cross-CLI natural model/CLI hints strictly for the orchestrator.
  if (isOrchestrator && services.runtimeHost && !modelCatalogId && (naturalModel || naturalCli)) {
    const { catalog } = await loadConnectedCatalog(services.runtimeHost);
    const resolved = resolveModelRouteHint(
      {
        model: naturalModel,
        cli: naturalCli,
        reasoningLevel,
        role,
      },
      catalog,
    );
    if (!resolved.ok) {
      throw new Error(resolved.error);
    }
    modelCatalogId = resolved.model.catalogId;
    accountProfileId = resolved.model.accountProfileId;
    runtimeAdapterId = resolved.model.runtimeId;
    if (resolved.reasoningLevel) reasoningLevel = resolved.reasoningLevel;
    routeSelectionMode = routeSelectionMode || 'fixed';
  }

  return services.coordination.spawnAgent({
    missionId: grant.missionId,
    parentAgentId: grant.agentInstanceId,
    role,
    instruction,
    displayName: cleanString(args.displayName, 120),
    specialty: cleanString(args.specialty, 160),
    spawnReason,
    capabilities: Array.isArray(args.capabilities) ? args.capabilities.map(String).slice(0, 24) : undefined,
    priority: ['low', 'medium', 'high', 'critical'].includes(String(args.priority)) ? args.priority : undefined,
    dependsOn,
    parentTaskId,
    accessMode,
    taskBrief,
    modelCatalogId,
    accountProfileId,
    runtimeAdapterId,
    reasoningLevel,
    fallbackCatalogIds: isOrchestrator && Array.isArray(args.fallbackCatalogIds)
      ? args.fallbackCatalogIds.map(String).filter(Boolean).slice(0, 8)
      : undefined,
    routeSelectionMode,
  });
}

export async function dispatchControlPlaneTool(
  services: ControlPlaneServices,
  grant: ControlPlaneGrant,
  tool: string,
  args: Record<string, any> = {},
): Promise<unknown> {
  if (grant.planningScope?.mode === 'planning_only' && tool !== 'workspace_get_rules' && !isPlanningMcpTool(tool)) {
    throw Object.assign(new Error(`Tool '${tool}' is not allowed in planning_only scope.`), { status: 403 });
  }
  if (isPlanningMcpTool(tool)) {
    if (!grant.planningScope) {
      throw Object.assign(new Error(`Tool '${tool}' is not allowed without a planningScope grant.`), { status: 403 });
    }
    if (!services.planningStore) {
      throw Object.assign(new Error('Planning storage is unavailable.'), { status: 503 });
    }
    return executePlanningMcpTool({
      store: services.planningStore,
      workspaceId: grant.planningScope.workspaceId,
      planId: grant.planningScope.planId,
      role: grant.role,
      tool,
      args,
      allowWorkspacePlanSwitch: grant.planningScope.mode === 'workspace_planning',
      sharedPlanSync: services.sharedPlanSync,
    });
  }
  switch (tool) {
    case 'agent_ask': case 'agent_clarify': case 'agent_report_blocker': case 'agent_request_input':
    case 'agent_wait_answer':
      return services.grants.ask(grant,tool,args);
    case 'agent_escalate':
    case 'agent_questions':
    case 'agent_answer': {
      if(callerRole(grant)!=='orchestrator' || !services.missionQuestions)
        throw Object.assign(Error('Only the mission coordinator can handle questions.'),{status:403});
      if(tool==='agent_escalate') return services.missionQuestions.escalate(grant.missionId,cleanString(args.questionId,100)??'');
      if(tool==='agent_questions') return services.missionQuestions.questions(grant.missionId,false);
      if(!Array.isArray(args.answers)) throw Error('Provide answers.');
      return services.missionQuestions.answer(grant.missionId,cleanString(args.questionId,100)??'',args.answers);
    }
    case 'agent_get_context': {
      const [mission, activity, agents] = await Promise.all([
        services.coordination.getWorkspaceContext(undefined, grant.missionId, grant.taskId),
        services.coordination.getAgentActivity(grant.agentInstanceId, grant.missionId),
        listMissionAgents(services, grant.missionId),
      ]);
      return {
        identity: {
          agentInstanceId: grant.agentInstanceId,
          missionId: grant.missionId,
          taskId: grant.taskId,
          role: grant.role,
          grantExpiresAt: grant.expiresAt,
        },
        mission,
        activity,
        team: agents,
        unreadMessages: services.coordination.readAgentMessages(grant.agentInstanceId, true, false).length,
      };
    }

    case 'agent_list':
      return { missionId: grant.missionId, agents: await listMissionAgents(services, grant.missionId) };

    case 'agent_list_models': {
      if (!services.runtimeHost) {
        return { connectedClis: [], models: [] };
      }
      const { profiles, catalog } = await loadConnectedCatalog(services.runtimeHost);
      const cliFilterRaw = cleanString(args.cli ?? args.runtimeType, 128);
      const normalizedCli = cliFilterRaw ? normalizeRuntimeTypeHint(cliFilterRaw) : undefined;
      const filtered = cliFilterRaw
        ? catalog.filter((model) => {
            if (normalizedCli && model.runtimeId === normalizedCli) return true;
            const lower = cliFilterRaw.toLowerCase();
            return model.runtimeId.toLowerCase().includes(lower)
              || formatRuntimeCliLabel(model.runtimeId).toLowerCase().includes(lower);
          })
        : catalog;

      return {
        connectedClis: [...new Set(profiles.map((profile) => profile.runtimeType))],
        models: filtered.map((model) => ({
          catalogId: model.catalogId,
          runtimeType: model.runtimeId,
          cliLabel: formatRuntimeCliLabel(model.runtimeId),
          runtimeModelId: model.runtimeModelId,
          displayName: model.displayName,
          ...(model.routeLabel ? { routeLabel: model.routeLabel } : {}),
          supportedReasoning: model.supportedReasoning || [],
          ...(model.defaultReasoning ? { defaultReasoning: model.defaultReasoning } : {}),
          supportedRoles: model.supportedRoles || ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
        })),
      };
    }

    case 'agent_spawn':
      return spawnForCaller(services, grant, args);

    case 'agent_send_message': {
      const toAgentId = cleanString(args.toAgentId, 256);
      const content = cleanString(args.content, 20_000);
      if (!toAgentId || !content) throw new Error('agent_send_message requires toAgentId and content.');
      const target = await requireMissionAgent(services, grant.missionId, toAgentId);
      const kind = MESSAGE_KINDS.has(args.kind) ? args.kind : 'message';
      return services.coordination.sendAgentMessage({
        missionId: grant.missionId,
        fromAgentId: grant.agentInstanceId,
        toAgentId,
        content,
        kind,
        replyToMessageId: cleanString(args.replyToMessageId, 256),
        taskId: target.taskId ?? null,
        deliveryMode: 'mailbox',
      });
    }

    case 'agent_steer': {
      const toAgentId = cleanString(args.toAgentId, 256);
      const content = cleanString(args.content, 20_000);
      const urgent = Boolean(args.urgent);
      if (!toAgentId || !content) throw new Error('agent_steer requires toAgentId and content.');
      const target = await requireMissionAgent(services, grant.missionId, toAgentId);

      // Inspect persisted agent metadata (adapter + sessionId) when db is available
      let persistedAdapterId: string | undefined;
      let persistedSessionId: string | undefined;
      if (services.db) {
        try {
          const rows = await services.db
            .select({
              runtimeAdapterId: agentInstances.runtimeAdapterId,
              sessionId: agentInstances.sessionId,
            })
            .from(agentInstances)
            .where(and(eq(agentInstances.id, toAgentId), eq(agentInstances.missionId, grant.missionId)));
          persistedAdapterId = rows[0]?.runtimeAdapterId || undefined;
          persistedSessionId = rows[0]?.sessionId || undefined;
        } catch {
          // Ignore if agent_instances is unavailable in minimal fixture.
        }
      }

      const adapter = persistedAdapterId ? services.runtimeHost?.getAdapter?.(persistedAdapterId) : undefined;
      const capabilities = (persistedAdapterId
        ? services.runtimeHost?.getAdapterCapabilities?.(persistedAdapterId)
        : undefined)
        ?? adapter?.getAdapterCapabilities?.();
      const liveSteerAllowed = !capabilities || capabilities.liveSteer !== false;

      let deliveredLive = false;
      if (target.status === 'running' && liveSteerAllowed) {
        if (typeof services.runtimeHost?.sendInput === 'function') {
          try {
            const sent = await services.runtimeHost.sendInput(toAgentId, { content });
            deliveredLive = sent !== false;
          } catch {
            // Fall back to queued directive + mailbox message.
          }
        } else if (adapter && typeof adapter.sendInput === 'function') {
          try {
            const sent = await adapter.sendInput(persistedSessionId || toAgentId, { type: 'text', content });
            deliveredLive = sent !== false;
          } catch {
            // Fall back to queued directive + mailbox message.
          }
        }
      }

      const deliveryMode: 'live_steer' | 'queued_follow_up' = deliveredLive ? 'live_steer' : 'queued_follow_up';

      if (!deliveredLive && services.db) {
        try {
          await services.db.insert(turnDirectives).values({
            id: crypto.randomUUID(),
            missionId: grant.missionId,
            turnId: null,
            targetAgentId: toAgentId,
            delivery: urgent ? 'steer' : 'agent_message',
            content,
            attachmentIdsJson: '[]',
            status: 'pending',
            createdAt: new Date().toISOString(),
            appliedAt: null,
          });
        } catch {
          // Minimal test databases may omit turn_directives; mailbox still carries the directive.
        }
      }

      const message = await services.coordination.sendAgentMessage({
        missionId: grant.missionId,
        fromAgentId: grant.agentInstanceId,
        toAgentId,
        content,
        kind: 'message',
        taskId: target.taskId ?? null,
        deliveryMode,
      });

      return {
        deliveredLive,
        deliveryMode,
        urgent,
        message,
      };
    }

    case 'agent_stop': {
      const agentId = cleanString(args.agentId, 256);
      if (!agentId) throw new Error('agent_stop requires agentId.');
      const target = await requireMissionAgent(services, grant.missionId, agentId);
      const isOrchestrator = callerRole(grant) === 'orchestrator';
      if (!isOrchestrator && target.parentAgentId !== grant.agentInstanceId) {
        throw Object.assign(
          new Error(`${grant.role} agent ${grant.agentInstanceId} is not allowed to stop agent ${agentId}. Only the orchestrator or parent agent may stop a child.`),
          { status: 403 },
        );
      }

      const reason = cleanString(args.reason, 1_000) || `Stopped by ${grant.role} agent ${grant.agentInstanceId}.`;
      const now = new Date().toISOString();

      let sessionId: string | undefined;
      if (services.db) {
        try {
          const rows = await services.db
            .select({ sessionId: agentInstances.sessionId })
            .from(agentInstances)
            .where(and(eq(agentInstances.id, agentId), eq(agentInstances.missionId, grant.missionId)));
          sessionId = rows[0]?.sessionId || undefined;
        } catch {
          // Ignore in minimal fixtures.
        }
      }

      if (typeof services.runtimeHost?.stopSession === 'function') {
        if (sessionId && sessionId !== agentId) {
          await services.runtimeHost.stopSession(sessionId).catch(() => undefined);
        }
        await services.runtimeHost.stopSession(agentId).catch(() => undefined);
      }

      services.grants.revokeAgent(agentId);

      if (target.taskId) {
        const task = await services.workspaceManager.getTask(target.taskId);
        if (task && task.missionId === grant.missionId && task.status !== 'done') {
          if (typeof services.orchestrator?.cancelTask === 'function') {
            await services.orchestrator.cancelTask(target.taskId, reason);
          } else {
            await services.workspaceManager.updateTask(target.taskId, {
              status: 'cancelled',
              completedAt: now,
            });
          }
        }
      }

      services.eventBus.emit({
        id: crypto.randomUUID(),
        type: 'agent_cancelled',
        missionId: grant.missionId,
        agentInstanceId: agentId,
        taskId: target.taskId ?? null,
        reason,
        timestamp: now,
      });

      return {
        stopped: true,
        agentId,
        taskId: target.taskId ?? null,
        reason,
      };
    }

    case 'agent_read_messages': {
      const unreadOnly = args.unreadOnly !== false;
      const markRead = args.markRead !== false;
      return {
        agentInstanceId: grant.agentInstanceId,
        messages: services.coordination.readAgentMessages(grant.agentInstanceId, unreadOnly, markRead),
      };
    }

    case 'agent_await': {
      const rawIds = Array.isArray(args.agentIds) ? args.agentIds : args.agentId ? [args.agentId] : [];
      const agentIds = [...new Set(rawIds.map(String).filter(Boolean))].slice(0, 8);
      if (agentIds.length === 0) throw new Error('agent_await requires at least one agentId.');

      const initialViews = await Promise.all(agentIds.map((agentId) => requireMissionAgent(services, grant.missionId, agentId)));
      const watchedAgentIds = new Set(agentIds);
      const pendingQuestions=()=>callerRole(grant)==='orchestrator'
        ? services.missionQuestions?.questions(grant.missionId,false).filter(q=>watchedAgentIds.has(q.agentId))??[] : [];
      const watchedTaskToAgent = new Map<string, string>();
      for (const view of initialViews) {
        if (view.taskId) watchedTaskToAgent.set(view.taskId, view.id);
      }

      const rawTimeout = Number(args.timeoutMs);
      const boundedTimeoutMs = Number.isFinite(rawTimeout)
        ? Math.min(MAX_AWAIT_TIMEOUT_MS, Math.max(50, Math.floor(rawTimeout)))
        : 5_000;
      const deadlineAt = Date.now() + boundedTimeoutMs;
      const waitFor = args.waitFor === 'any' ? 'any' : 'all';
      const eventHints = new Map<string, { status?: string; resultSummary?: string; error?: string }>();

      const isSatisfied = (states: AgentView[]) => {
        const terminal = states.map((state) => {
          const hint = eventHints.get(state.id);
          return TERMINAL_AGENT_STATUSES.has(state.status) || Boolean(hint?.status && TERMINAL_AGENT_STATUSES.has(hint.status));
        });
        return waitFor === 'all' ? terminal.every(Boolean) : terminal.some(Boolean);
      };

      const fetchCurrentStates = async (): Promise<AgentView[]> => {
        const states = await Promise.all(agentIds.map((agentId) => effectiveAgentState(services, grant.missionId, agentId)));
        for (const state of states) {
          if (state.taskId) watchedTaskToAgent.set(state.taskId, state.id);
        }
        return states;
      };

      const waitResult = await new Promise<{ completed: boolean; timedOut: boolean; states: AgentView[] }>((resolve, reject) => {
        let settled = false;
        let checking = false;
        let pendingRecheck = false;
        let lastFallbackAt = Date.now();
        const unsubscribers: Array<() => void> = [];
        let tickInterval: ReturnType<typeof setInterval> | undefined;

        const cleanup = () => {
          for (const unsub of unsubscribers) {
            try { unsub(); } catch { /* ignore */ }
          }
          unsubscribers.length = 0;
          if (tickInterval) clearInterval(tickInterval);
          tickInterval = undefined;
        };

        const finish = (completed: boolean, timedOut: boolean, states: AgentView[]) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ completed, timedOut, states });
        };

        const evaluate = async () => {
          if (settled) return;
          if (checking) {
            pendingRecheck = true;
            return;
          }
          checking = true;
          try {
            const states = await fetchCurrentStates();
            if(pendingQuestions().length) { finish(false,false,states); return; }
            if (isSatisfied(states)) {
              finish(true, false, states);
              return;
            }
          } catch (err) {
            if (!settled) {
              settled = true;
              cleanup();
              reject(err);
            }
            return;
          } finally {
            checking = false;
          }
          if (pendingRecheck && !settled) {
            pendingRecheck = false;
            void evaluate();
          }
        };

        const resolveWatchedAgent = (agentId?: string | null, taskId?: string | null): string | undefined => {
          if (agentId && watchedAgentIds.has(agentId)) return agentId;
          if (taskId && watchedTaskToAgent.has(taskId)) return watchedTaskToAgent.get(taskId);
          return undefined;
        };

        // Subscribe BEFORE initial check to prevent missing a concurrent terminal event.
        if (typeof services.eventBus?.on === 'function') {
          unsubscribers.push(
            services.eventBus.on('task_completed', (event) => {
              if (event.missionId !== grant.missionId) return;
              const targetId = resolveWatchedAgent(event.agentInstanceId, event.taskId);
              if (!targetId) return;
              eventHints.set(targetId, {
                status: 'completed',
                resultSummary: cleanString(event.result, 16_000) ?? eventHints.get(targetId)?.resultSummary,
              });
              void evaluate();
            }),
            services.eventBus.on('task_failed', (event) => {
              if (event.missionId !== grant.missionId) return;
              const targetId = resolveWatchedAgent(event.agentInstanceId, event.taskId);
              if (!targetId) return;
              eventHints.set(targetId, {
                status: 'failed',
                error: cleanString(event.error, 8_000) ?? eventHints.get(targetId)?.error,
              });
              void evaluate();
            }),
            services.eventBus.on('agent_completed', (event) => {
              if (event.missionId !== grant.missionId) return;
              const targetId = resolveWatchedAgent(event.agentInstanceId, undefined);
              if (!targetId) return;
              eventHints.set(targetId, {
                status: 'completed',
                resultSummary: cleanString(event.summary, 16_000) ?? eventHints.get(targetId)?.resultSummary,
              });
              void evaluate();
            }),
            services.eventBus.on('agent_cancelled', (event) => {
              if (event.missionId !== grant.missionId) return;
              const targetId = resolveWatchedAgent(event.agentInstanceId, event.taskId);
              if (!targetId) return;
              eventHints.set(targetId, {
                status: 'cancelled',
                error: cleanString(event.reason, 8_000) ?? eventHints.get(targetId)?.error,
              });
              void evaluate();
            }),
          );
        }

        // Fixed-interval watchdog checks the bounded deadline without passing user input to timers,
        // while eventBus listeners wake evaluate() immediately on terminal transitions.
        const WATCHDOG_TICK_MS = 50;
        const FALLBACK_POLL_MS = 2_000;
        tickInterval = setInterval(() => {
          if (settled) return;
          const nowMs = Date.now();
          if (nowMs >= deadlineAt) {
            void fetchCurrentStates()
              .then((states) => finish(isSatisfied(states), !isSatisfied(states), states))
              .catch((err) => {
                if (!settled) {
                  settled = true;
                  cleanup();
                  reject(err);
                }
              });
            return;
          }
          if (nowMs - lastFallbackAt >= FALLBACK_POLL_MS) {
            lastFallbackAt = nowMs;
            void evaluate();
          }
        }, WATCHDOG_TICK_MS);

        // Initial check after subscriptions are armed.
        void evaluate();
      });

      const enrichedStates = await Promise.all(
        waitResult.states.map((state) => enrichAgentState(services, grant.missionId, state, eventHints.get(state.id))),
      );

      return {
        completed: waitResult.completed,
        timedOut: waitResult.timedOut,
        states: enrichedStates,
        questions: pendingQuestions(),
      };
    }

    case 'task_revise': {
      assertOrchestrator(grant, 'request task revisions');
      const taskId = cleanString(args.taskId, 256);
      const instruction = cleanString(args.instruction, 20_000);
      if (!taskId || !instruction) throw new Error('task_revise requires taskId and instruction.');

      const task = await services.workspaceManager.getTask(taskId);
      if (!task) throw Object.assign(new Error(`Task ${taskId} was not found.`), { status: 404 });
      if (task.missionId !== grant.missionId) {
        throw Object.assign(new Error(`Task ${taskId} belongs to another mission and cannot be revised.`), { status: 403 });
      }

      const findingsList: string[] = Array.isArray(args.findings)
        ? args.findings.slice(0, 32).map((item: any) => {
            if (typeof item === 'string') return item.trim();
            if (item && typeof item === 'object') {
              const severity = item.severity ? `[${String(item.severity).toUpperCase()}] ` : '';
              const title = item.title ? `${String(item.title)}: ` : '';
              const desc = item.description ? String(item.description) : '';
              const file = item.path ? ` (${String(item.path)})` : '';
              return `${severity}${title}${desc}${file}`.trim();
            }
            return '';
          }).filter(Boolean)
        : [];

      const revisionReason = findingsList.length > 0
        ? `${instruction}\n\nFindings:\n${findingsList.map((finding, idx) => `${idx + 1}. ${finding}`).join('\n')}`
        : instruction;

      let updatedStatus = 'revision_requested';
      if (typeof services.orchestrator?.requestRevision === 'function') {
        await services.orchestrator.requestRevision(task.id, revisionReason);
        const refreshed = await services.workspaceManager.getTask(task.id);
        if (refreshed?.status) updatedStatus = String(refreshed.status);
      } else {
        const updatedDescription = `${task.description || ''}\n\n[Revision Requested]: ${revisionReason}`.trim();
        const updatedTask = await services.workspaceManager.updateTask(task.id, {
          status: 'revision_requested',
          description: updatedDescription,
          completedAt: null,
        });
        updatedStatus = String(updatedTask.status);

        const mission = await services.workspaceManager.getMission(grant.missionId);
        if (typeof services.orchestrator?.retryTasks === 'function' && mission?.activeRunId && (mission.planId || task.planId)) {
          await services.orchestrator.retryTasks(grant.missionId, [task.id], {
            runId: mission.activeRunId,
            turnId: crypto.randomUUID(),
            planId: mission.planId || task.planId!,
          });
        } else if (typeof services.orchestrator?.retryTask === 'function') {
          await services.orchestrator.retryTask(task.id);
        }
      }

      services.eventBus.emit({
        id: crypto.randomUUID(),
        type: 'revision_requested',
        missionId: grant.missionId,
        taskId: task.id,
        reason: revisionReason,
        builderAgentId: task.assignedAgentId || 'builder',
        timestamp: new Date().toISOString(),
      });

      return {
        revised: true,
        taskId: task.id,
        worktreeId: task.worktreeId ?? null,
        findingCount: findingsList.length,
        status: updatedStatus,
      };
    }

    case 'plan_mutate': {
      assertOrchestrator(grant, 'mutate the mission plan');
      const action = cleanString(args.action, 64);
      const mission = await services.workspaceManager.getMission(grant.missionId);
      if (!mission) throw new Error(`Mission ${grant.missionId} was not found.`);
      const now = new Date().toISOString();

      if (action === 'add_task') {
        const role = normalizeRole(args.role || 'builder');
        if (role === 'orchestrator') {
          throw Object.assign(new Error('plan_mutate cannot add another orchestrator task.'), { status: 403 });
        }
        const description = cleanString(args.description ?? args.instruction, 20_000) || '';
        const title = cleanString(args.title, 200) || (description ? description.slice(0, 80) : '');
        if (!title) throw new Error('plan_mutate add_task requires title or description.');

        const accessMode = validateAccessModeForRole(role, args.accessMode);
        const dependsOn = cleanStringList(args.dependsOn, 16, 256) || [];
        for (const depId of dependsOn) {
          const dep = await services.workspaceManager.getTask(depId);
          if (!dep || dep.missionId !== grant.missionId) {
            throw Object.assign(new Error(`Dependency task ${depId} is not part of mission ${grant.missionId}.`), { status: 403 });
          }
        }

        const created = await services.workspaceManager.createTask({
          missionId: grant.missionId,
          planId: mission.planId || undefined,
          title,
          description: description || title,
          status: 'planned',
          priority: ['low', 'medium', 'high', 'critical'].includes(String(args.priority)) ? args.priority : 'medium',
          assignedRole: role,
          specialty: cleanString(args.specialty, 160),
          dependsOn,
          parentTaskId: cleanString(args.parentTaskId, 256) || grant.taskId,
          accessMode: accessMode ?? (role === 'builder' ? 'workspace-write' : 'read-only'),
        });

        services.eventBus.emit({
          id: crypto.randomUUID(),
          type: 'task_created',
          missionId: grant.missionId,
          taskId: created.id,
          title: created.title,
          assignedRole: role,
          planId: created.planId || mission.planId || undefined,
          dependsOn,
          parentTaskId: created.parentTaskId ?? null,
          accessMode: created.accessMode ?? undefined,
          timestamp: now,
        });
        services.eventBus.emit({
          id: crypto.randomUUID(),
          type: 'plan_revised',
          missionId: grant.missionId,
          planId: created.planId || mission.planId || 'dynamic-plan',
          reason: cleanString(args.reason, 1_000) || `Added task '${created.title}'`,
          changedTaskIds: [created.id],
          timestamp: now,
        });

        return { action: 'add_task', task: created };
      }

      if (action === 'cancel_task') {
        const taskId = cleanString(args.taskId, 256);
        if (!taskId) throw new Error('plan_mutate cancel_task requires taskId.');
        const task = await services.workspaceManager.getTask(taskId);
        if (!task) throw Object.assign(new Error(`Task ${taskId} was not found.`), { status: 404 });
        if (task.missionId !== grant.missionId) {
          throw Object.assign(new Error(`Task ${taskId} belongs to another mission.`), { status: 403 });
        }
        if (task.status === 'done') {
          throw new Error(`Task ${taskId} is already completed and cannot be cancelled.`);
        }

        const reason = cleanString(args.reason, 1_000) || `Cancelled via plan_mutate by orchestrator.`;
        if (task.assignedAgentId) {
          await services.runtimeHost?.stopSession?.(task.assignedAgentId).catch(() => undefined);
          services.grants.revokeAgent(task.assignedAgentId);
        }
        if (typeof services.orchestrator?.cancelTask === 'function') {
          await services.orchestrator.cancelTask(task.id, reason);
        } else {
          await services.workspaceManager.updateTask(task.id, { status: 'cancelled', completedAt: now });
        }

        if (task.assignedAgentId) {
          services.eventBus.emit({
            id: crypto.randomUUID(),
            type: 'agent_cancelled',
            missionId: grant.missionId,
            agentInstanceId: task.assignedAgentId,
            taskId: task.id,
            reason,
            timestamp: now,
          });
        }
        services.eventBus.emit({
          id: crypto.randomUUID(),
          type: 'plan_revised',
          missionId: grant.missionId,
          planId: task.planId || mission.planId || 'dynamic-plan',
          reason,
          changedTaskIds: [task.id],
          timestamp: now,
        });

        return { action: 'cancel_task', taskId: task.id, status: 'cancelled' };
      }

      if (action === 'add_dependency') {
        const taskId = cleanString(args.taskId, 256);
        const dependsOnTaskId = cleanString(args.dependsOnTaskId, 256);
        if (!taskId || !dependsOnTaskId) {
          throw new Error('plan_mutate add_dependency requires taskId and dependsOnTaskId.');
        }
        if (taskId === dependsOnTaskId) {
          throw new Error('A task cannot depend on itself.');
        }
        const [task, upstream] = await Promise.all([
          services.workspaceManager.getTask(taskId),
          services.workspaceManager.getTask(dependsOnTaskId),
        ]);
        if (!task || !upstream) throw Object.assign(new Error('Both taskId and dependsOnTaskId must exist.'), { status: 404 });
        if (task.missionId !== grant.missionId || upstream.missionId !== grant.missionId) {
          throw Object.assign(new Error('Dependencies may only link tasks within the same mission.'), { status: 403 });
        }

        // Cycle check across mission task DAG
        const allTasks = await services.workspaceManager.listTasks(grant.missionId);
        const depsByTask = new Map<string, string[]>();
        for (const item of allTasks) {
          depsByTask.set(item.id, Array.isArray(item.dependsOn) ? [...item.dependsOn] : []);
        }
        const visited = new Set<string>();
        const stack = [dependsOnTaskId];
        while (stack.length > 0) {
          const current = stack.pop()!;
          if (current === taskId) {
            throw new Error(`Adding dependency ${taskId} -> ${dependsOnTaskId} would create a cycle in the task graph.`);
          }
          if (visited.has(current)) continue;
          visited.add(current);
          for (const next of depsByTask.get(current) || []) stack.push(next);
        }

        const mergedDeps = [...new Set([...(Array.isArray(task.dependsOn) ? task.dependsOn : []), dependsOnTaskId])];
        await services.workspaceManager.updateTask(task.id, { dependsOn: mergedDeps });

        services.eventBus.emit({
          id: crypto.randomUUID(),
          type: 'plan_revised',
          missionId: grant.missionId,
          planId: task.planId || mission.planId || 'dynamic-plan',
          reason: cleanString(args.reason, 1_000) || `Added dependency ${task.id} -> ${dependsOnTaskId}`,
          changedTaskIds: [task.id],
          timestamp: now,
        });

        return { action: 'add_dependency', taskId: task.id, dependsOn: mergedDeps };
      }

      throw new Error(`Unsupported plan_mutate action '${String(args.action || '')}'. Expected add_task, cancel_task, or add_dependency.`);
    }

    case 'artifact_list': {
      const taskId = cleanString(args.taskId, 256);
      const type = cleanString(args.type, 64);

      let rows: Array<Record<string, any>> = [];
      if (typeof (services.workspaceManager as any).listArtifacts === 'function') {
        rows = await services.workspaceManager.listArtifacts(grant.missionId, {
          ...(taskId ? { taskId } : {}),
          ...(type ? { type } : {}),
        });
      } else if (services.db) {
        const predicates = [eq(artifacts.missionId, grant.missionId)];
        if (taskId) predicates.push(eq(artifacts.taskId, taskId));
        if (type) predicates.push(eq(artifacts.type, type as any));
        rows = await services.db
          .select()
          .from(artifacts)
          .where(and(...predicates))
          .orderBy(desc(artifacts.createdAt));
      }

      return {
        missionId: grant.missionId,
        artifacts: rows.map((row) => ({
          id: row.id,
          missionId: row.missionId,
          taskId: row.taskId ?? null,
          agentInstanceId: row.agentInstanceId ?? null,
          type: row.type,
          name: row.name,
          path: row.path ?? null,
          contentHash: row.contentHash ?? null,
          sizeBytes: row.sizeBytes ?? null,
          metadataJson: row.metadataJson ?? null,
          hasContent: Boolean(row.content),
          createdAt: row.createdAt,
        })),
      };
    }

    case 'artifact_read': {
      const artifactId = cleanString(args.artifactId, 256);
      if (!artifactId) throw new Error('artifact_read requires artifactId.');
      const maxChars = Math.min(
        MAX_BOUNDED_OUTPUT_CHARS,
        Math.max(256, Number(args.maxChars) || DEFAULT_ARTIFACT_READ_MAX_CHARS),
      );

      let row: Record<string, any> | null = null;
      if (typeof (services.workspaceManager as any).getArtifact === 'function') {
        row = await services.workspaceManager.getArtifact(artifactId);
      } else if (services.db) {
        const found = await services.db.select().from(artifacts).where(eq(artifacts.id, artifactId));
        row = found[0] ?? null;
      }

      if (!row) {
        throw Object.assign(new Error(`Artifact ${artifactId} was not found.`), { status: 404 });
      }
      if (row.missionId !== grant.missionId) {
        throw Object.assign(new Error(`Artifact ${artifactId} belongs to another mission and is not allowed.`), { status: 403 });
      }

      const rawContent = typeof row.content === 'string' ? row.content : '';
      const truncated = rawContent.length > maxChars;
      return {
        id: row.id,
        missionId: row.missionId,
        taskId: row.taskId ?? null,
        agentInstanceId: row.agentInstanceId ?? null,
        type: row.type,
        name: row.name,
        path: row.path ?? null,
        contentHash: row.contentHash ?? null,
        sizeBytes: row.sizeBytes ?? null,
        metadataJson: row.metadataJson ?? null,
        content: truncated ? rawContent.slice(0, maxChars) : rawContent,
        truncated,
        totalChars: rawContent.length,
        createdAt: row.createdAt,
      };
    }

    case 'task_get_changed_files': {
      const explicitTaskId = cleanString(args.taskId, 256);
      const targetTask = await resolveTargetBuilderTask(services, grant, explicitTaskId);
      if (!targetTask) {
        return { taskId: null, worktreePath: null, files: [] };
      }

      if (typeof (services.workspaceManager as any).buildTaskReviewPack === 'function') {
        const pack = await services.workspaceManager.buildTaskReviewPack(targetTask.id);
        return {
          taskId: pack.taskId,
          worktreePath: pack.worktreePath,
          files: pack.changedFiles,
          diffStat: pack.diffStat,
          contentHash: pack.contentHash,
        };
      }

      if (targetTask.worktreeId && typeof (services.workspaceManager as any).getWorktreeManager === 'function') {
        const wtm = services.workspaceManager.getWorktreeManager();
        const files = typeof (wtm as any).getReviewFileList === 'function'
          ? await wtm.getReviewFileList(targetTask.worktreeId)
          : await wtm.getChangedFiles(targetTask.worktreeId);
        return {
          taskId: targetTask.id,
          worktreePath: targetTask.worktreeId,
          files,
        };
      }

      return services.coordination.getChangedFiles(targetTask.id);
    }

    case 'task_get_diff': {
      const explicitTaskId = cleanString(args.taskId, 256);
      const requestedPath = cleanString(args.path, 2048);
      const maxChars = Math.min(
        MAX_BOUNDED_OUTPUT_CHARS,
        Math.max(256, Number(args.maxChars) || DEFAULT_DIFF_MAX_CHARS),
      );
      const targetTask = await resolveTargetBuilderTask(services, grant, explicitTaskId);
      if (!targetTask || !targetTask.worktreeId) {
        return {
          taskId: targetTask?.id ?? null,
          worktreePath: null,
          ...(requestedPath ? { path: requestedPath } : {}),
          diff: '',
          truncated: false,
          totalChars: 0,
        };
      }

      if (requestedPath) {
        const safePath = validateRelativeWorktreePath(requestedPath);
        const wtm = typeof (services.workspaceManager as any).getWorktreeManager === 'function'
          ? services.workspaceManager.getWorktreeManager()
          : undefined;
        let diff = '';
        if (wtm && typeof (wtm as any).getReviewFilePreview === 'function') {
          const preview = await wtm.getReviewFilePreview(targetTask.worktreeId, safePath);
          if ('diff' in preview) {
            diff = preview.diff;
          } else if ('before' in preview) {
            const beforeLines = preview.before !== null ? preview.before.split(/\r?\n/).map((line) => `-${line}`).join('\n') : '';
            const afterLines = preview.after !== null ? preview.after.split(/\r?\n/).map((line) => `+${line}`).join('\n') : '';
            diff = `--- a/${safePath}\n+++ b/${safePath}\n${[beforeLines, afterLines].filter(Boolean).join('\n')}`;
          } else {
            diff = `[Preview unavailable: ${preview.unavailable}]`;
          }
        } else if (wtm && typeof (wtm as any).getDiff === 'function') {
          diff = await wtm.getDiff(targetTask.worktreeId, undefined, safePath);
        }
        const truncated = diff.length > maxChars;
        return {
          taskId: targetTask.id,
          worktreePath: targetTask.worktreeId,
          path: safePath,
          diff: truncated ? diff.slice(0, maxChars) : diff,
          truncated,
          totalChars: diff.length,
        };
      }

      let rawDiff = '';
      let diffStat: unknown;
      let contentHash: string | undefined;

      if (typeof (services.workspaceManager as any).buildTaskReviewPack === 'function') {
        const pack = await services.workspaceManager.buildTaskReviewPack(targetTask.id);
        rawDiff = pack.unifiedDiff;
        diffStat = pack.diffStat;
        contentHash = pack.contentHash;
      } else if (typeof (services.workspaceManager as any).getWorktreeManager === 'function') {
        const wtm = services.workspaceManager.getWorktreeManager();
        if (typeof (wtm as any).getReviewChanges === 'function') {
          const review = await wtm.getReviewChanges(targetTask.worktreeId);
          rawDiff = review.diff;
        } else {
          rawDiff = await wtm.getDiff(targetTask.worktreeId);
        }
      }

      const truncated = rawDiff.length > maxChars;
      return {
        taskId: targetTask.id,
        worktreePath: targetTask.worktreeId,
        diff: truncated ? rawDiff.slice(0, maxChars) : rawDiff,
        truncated,
        totalChars: rawDiff.length,
        ...(diffStat ? { diffStat } : {}),
        ...(contentHash ? { contentHash } : {}),
      };
    }

    case 'agent_request_review': {
      const existingReviewerId = cleanString(args.reviewerAgentId, 256);
      const requestText = cleanString(args.request, 20_000)
        || `Review the work produced by agent ${grant.agentInstanceId} for task ${grant.taskId}. Return concrete findings and an approve/revision recommendation.`;
      if (existingReviewerId) {
        const reviewer = await requireMissionAgent(services, grant.missionId, existingReviewerId);
        if (String(reviewer.role).toLowerCase() !== 'reviewer') throw new Error('reviewerAgentId must reference a Reviewer agent.');
        return services.coordination.sendAgentMessage({
          missionId: grant.missionId,
          fromAgentId: grant.agentInstanceId,
          toAgentId: existingReviewerId,
          content: requestText,
          kind: 'review_request',
          taskId: reviewer.taskId ?? null,
        });
      }
      return spawnForCaller(
        services,
        grant,
        { ...args, specialty: args.specialty || 'Independent Reviewer' },
        'reviewer',
        requestText,
        cleanString(args.spawnReason, 2_000) || `Independent review requested by ${grant.role} agent ${grant.agentInstanceId}.`,
      );
    }

    case 'agent_handoff': {
      const toAgentId = cleanString(args.toAgentId, 256);
      const summary = cleanString(args.summary, 20_000);
      if (!toAgentId || !summary) throw new Error('agent_handoff requires toAgentId and summary.');
      const target = await requireMissionAgent(services, grant.missionId, toAgentId);
      const message = await services.coordination.sendAgentMessage({
        missionId: grant.missionId,
        fromAgentId: grant.agentInstanceId,
        toAgentId,
        content: summary,
        kind: 'handoff',
        taskId: target.taskId ?? null,
      });
      services.eventBus.emit({
        id: crypto.randomUUID(),
        type: 'agent_waiting',
        missionId: grant.missionId,
        agentInstanceId: grant.agentInstanceId,
        reason: cleanString(args.reason, 1_000) || `Handed off work to ${toAgentId}.`,
        waitingForAgentId: toAgentId,
        timestamp: new Date().toISOString(),
      });
      return { status: 'waiting', message };
    }

    case 'agent_report_progress': {
      const progress = cleanString(args.progress, 8_000);
      if (!progress) throw new Error('agent_report_progress requires progress text.');
      const percentage = typeof args.percentage === 'number' ? Math.max(0, Math.min(100, args.percentage)) : undefined;
      await services.coordination.reportProgress(grant.taskId, progress, percentage, args.details);
      return { status: 'reported', taskId: grant.taskId, percentage };
    }

    case 'agent_attach_context': {
      const label = cleanString(args.label, 256);
      const sourceType = cleanString(args.sourceType, 128);
      if (!label || !sourceType) throw new Error('agent_attach_context requires label and sourceType.');
      services.eventBus.emit({
        id: crypto.randomUUID(),
        type: 'agent_context_attached',
        missionId: grant.missionId,
        agentInstanceId: grant.agentInstanceId,
        label,
        sourceType,
        sourceId: cleanString(args.sourceId, 512),
        tokenEstimate: typeof args.tokenEstimate === 'number' ? Math.max(0, Math.min(2_000_000, Math.round(args.tokenEstimate))) : undefined,
        timestamp: new Date().toISOString(),
      });
      return { status: 'attached', label, sourceType };
    }

    case 'request_workspace_apply': {
      assertOrchestrator(grant, 'request workspace apply');
      const candidateId = cleanString(args.candidateId, 256);
      const expectedRevision = cleanString(args.expectedRevision, 256);
      const summary = cleanString(args.summary, 4_000);
      if (!candidateId || !expectedRevision) {
        throw Object.assign(
          new Error('request_workspace_apply requires non-empty candidateId and expectedRevision.'),
          { status: 400 },
        );
      }

      const candidateTask = await services.workspaceManager.getTask(candidateId);
      if (!candidateTask) {
        throw Object.assign(new Error(`Candidate task ${candidateId} was not found.`), { status: 404 });
      }
      if (candidateTask.missionId !== grant.missionId) {
        throw Object.assign(
          new Error(`Candidate task ${candidateId} belongs to another mission and is not allowed.`),
          { status: 403 },
        );
      }
      if (candidateTask.assignedRole && normalizeRoleOptional(candidateTask.assignedRole) !== 'builder') {
        throw Object.assign(new Error(`Task ${candidateId} is not a Builder candidate.`), { status: 400 });
      }

      const currentRevision = await resolveCandidateRevision(services, grant.missionId, candidateTask as Record<string, any>);
      if (!currentRevision || currentRevision !== expectedRevision) {
        throw Object.assign(
          new Error(
            `Candidate ${candidateId} revision mismatch: expected '${expectedRevision}', current persisted revision is '${currentRevision ?? 'unavailable'}'.`,
          ),
          { status: 409, code: 'STALE_CANDIDATE_REVISION' },
        );
      }

      if (candidateTask.status !== 'done') {
        throw Object.assign(
          new Error(`Candidate ${candidateId} is '${candidateTask.status}' and has not completed.`),
          { status: 409, code: 'QUALITY_GATE_INCOMPLETE' },
        );
      }

      const missionTasks = await services.workspaceManager.listTasks(grant.missionId);
      const { reviewers, qas } = resolveCandidateQualityGates(missionTasks as Array<Record<string, any>>, candidateTask as Record<string, any>);
      if (reviewers.length === 0) {
        throw Object.assign(
          new Error(`Quality gate incomplete: no candidate-linked Reviewer task exists for candidate ${candidateId}.`),
          { status: 409, code: 'QUALITY_GATE_INCOMPLETE' },
        );
      }
      if (qas.length === 0) {
        throw Object.assign(
          new Error(`Quality gate incomplete: no candidate-linked QA task exists for candidate ${candidateId}.`),
          { status: 409, code: 'QUALITY_GATE_INCOMPLETE' },
        );
      }

      for (const gateTask of [...reviewers, ...qas]) {
        if (gateTask.status !== 'done') {
          throw Object.assign(
            new Error(`Quality gate incomplete: ${gateTask.assignedRole} task ${gateTask.id} has status '${gateTask.status}'.`),
            { status: 409, code: 'QUALITY_GATE_INCOMPLETE' },
          );
        }
        const gateRevision = await extractGateRevision(services, grant.missionId, gateTask);
        if (!gateRevision) {
          throw Object.assign(
            new Error(
              `Quality gate incomplete: ${gateTask.assignedRole} task ${gateTask.id} has no authoritative revision evidence matching '${expectedRevision}'.`,
            ),
            { status: 409, code: 'QUALITY_GATE_INCOMPLETE' },
          );
        }
        if (gateRevision !== expectedRevision) {
          throw Object.assign(
            new Error(
              `Quality gate incomplete: ${gateTask.assignedRole} task ${gateTask.id} verified revision '${gateRevision}', not '${expectedRevision}'.`,
            ),
            { status: 409, code: 'QUALITY_GATE_INCOMPLETE' },
          );
        }
      }

      const mission = typeof (services.workspaceManager as any).getMission === 'function'
        ? await services.workspaceManager.getMission(grant.missionId)
        : null;
      const planId = cleanString((candidateTask as any).planId, 256)
        || cleanString((mission as any)?.planId, 256)
        || null;
      const runId = cleanString((mission as any)?.activeRunId, 256) || null;
      const candidateBinding = {
        candidateId,
        expectedRevision,
        planId,
        runId,
      };

      if (typeof services.requestWorkspaceApply === 'function') {
        const applyResult = await services.requestWorkspaceApply({
          missionId: grant.missionId,
          candidateId,
          expectedRevision,
          planId,
          runId,
          ...(summary ? { summary } : {}),
          requestedByAgentId: grant.agentInstanceId,
          requestedByTaskId: grant.taskId,
        });
        return {
          requested: true,
          candidateId,
          expectedRevision,
          planId,
          runId,
          ...(summary ? { summary } : {}),
          ...applyResult,
        };
      }

      const approvalId = crypto.randomUUID();
      services.eventBus.emit(Object.assign({
        id: crypto.randomUUID(),
        type: 'approval_requested' as const,
        missionId: grant.missionId,
        approvalId,
        approvalType: 'apply',
        description: summary || `Apply reviewed candidate ${candidateId} at revision ${expectedRevision}.`,
        taskId: candidateId,
        agentInstanceId: grant.agentInstanceId,
        args: {
          ...candidateBinding,
          requestedByAgentId: grant.agentInstanceId,
          requestedByTaskId: grant.taskId,
        },
        timestamp: new Date().toISOString(),
      }, {
        ...(planId ? { planId } : {}),
        ...(runId ? { runId } : {}),
        candidateBinding,
      }));
      return {
        requested: true,
        status: 'pending_approval',
        approvalId,
        candidateId,
        expectedRevision,
        planId,
        runId,
        ...(summary ? { summary } : {}),
      };
    }

    case 'register_continuation_barrier':
      return handleRegisterContinuationBarrier(services, grant, args);

    case 'plan_board_update':
      return handlePlanBoardUpdate(services, grant, args);

    case 'workspace_get_rules':
      return services.coordination.getWorkspaceRules();

    default:
      throw new Error(`Unknown Atris control-plane tool: ${tool}`);
  }
}

async function handleRegisterContinuationBarrier(
  services: ControlPlaneServices,
  grant: ControlPlaneGrant,
  args: Record<string, any>,
): Promise<RegisterContinuationBarrierResult> {
  assertOrchestrator(grant, 'register continuation barriers');

  const requestedThreadId = cleanString(args.coordinatorThreadId, 256);
  const coordinatorThreadId = requestedThreadId || grant.agentInstanceId;
  const childAttemptIds = cleanStringList(args.childAttemptIds, 64, 256);
  if (!coordinatorThreadId || !childAttemptIds || childAttemptIds.length === 0) {
    throw Object.assign(
      new Error('register_continuation_barrier requires coordinatorThreadId and non-empty childAttemptIds.'),
      { status: 400 },
    );
  }
  if (requestedThreadId && grant.agentInstanceId && requestedThreadId !== grant.agentInstanceId) {
    throw Object.assign(
      new Error(`Coordinator thread '${requestedThreadId}' does not match authenticated coordinator grant '${grant.agentInstanceId}'.`),
      { status: 403 },
    );
  }

  const rawCondition = args.condition === undefined ? 'all-terminal' : cleanString(args.condition, 64);
  if (rawCondition !== 'all-terminal' && rawCondition !== 'any-terminal') {
    throw Object.assign(
      new Error(`Invalid continuation barrier condition '${String(args.condition)}'. Expected 'all-terminal' or 'any-terminal'.`),
      { status: 400 },
    );
  }

  if (!services.executionStore) {
    throw Object.assign(new Error('Execution store is unavailable.'), { status: 503 });
  }

  const thread = services.executionStore.getExecutionThread(coordinatorThreadId);
  if (!thread || thread.missionId !== grant.missionId || thread.mode !== 'orchestrator') {
    throw Object.assign(
      new Error(`Coordinator thread '${coordinatorThreadId}' does not belong to mission '${grant.missionId}' and is not allowed.`),
      { status: 403 },
    );
  }
  if (thread.status === 'cancelled' || thread.status === 'deleted') {
    throw Object.assign(
      new Error(`Coordinator thread '${coordinatorThreadId}' is ${thread.status}.`),
      { status: 409 },
    );
  }

  const ownedRuns = services.executionStore.listWorkerRunsByParent(coordinatorThreadId);
  const ownedAttemptSet = new Set(
    ownedRuns
      .filter((run) => run.parentThreadId === coordinatorThreadId && run.missionId === grant.missionId)
      .map((run) => run.attemptId),
  );
  const storeSqlite = (services.executionStore as unknown as {
    sqlite?: { prepare: (sql: string) => { get: (...params: unknown[]) => unknown } };
  }).sqlite;

  for (const attemptId of childAttemptIds) {
    if (ownedAttemptSet.has(attemptId)) continue;
    if (storeSqlite) {
      const foreignRow = storeSqlite
        .prepare('SELECT mission_id, parent_thread_id FROM worker_runs WHERE attempt_id = ? LIMIT 1')
        .get(attemptId) as { mission_id: string | null; parent_thread_id: string } | undefined;
      if (foreignRow) {
        throw Object.assign(
          new Error(`Child attempt '${attemptId}' does not belong to coordinator thread '${coordinatorThreadId}' in mission '${grant.missionId}' and is not allowed.`),
          { status: 403 },
        );
      }
      throw Object.assign(
        new Error(`Unknown childAttemptId '${attemptId}' for coordinator thread '${coordinatorThreadId}'.`),
        { status: 400 },
      );
    }
    throw Object.assign(
      new Error(`Child attempt '${attemptId}' is not owned by coordinator thread '${coordinatorThreadId}' in mission '${grant.missionId}' and is not allowed.`),
      { status: 403 },
    );
  }

  const barrierId = cleanString(args.barrierId, 256);
  const result = services.executionStore.registerContinuationBarrier({
    ...(barrierId ? { id: barrierId } : {}),
    missionId: grant.missionId,
    coordinatorThreadId,
    generation: thread.generation,
    childAttemptIds,
    condition: rawCondition,
  });

  if (services.onContinuationBarrierRegistered) {
    await services.onContinuationBarrierRegistered(result);
  }
  return result;
}

async function handlePlanBoardUpdate(
  services: ControlPlaneServices,
  grant: ControlPlaneGrant,
  args: Record<string, any>,
): Promise<PlanBoardUpdateRecord> {
  assertOrchestrator(grant, 'update the plan board');

  if (!Array.isArray(args.items)) {
    throw Object.assign(new Error('plan_board_update requires an items array.'), { status: 400 });
  }

  const normalizedItems = args.items.slice(0, 100).map((rawItem: unknown, idx: number) => {
    const itemObj = (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)
      ? rawItem
      : { title: String(rawItem ?? '') }) as Record<string, unknown>;
    const redacted = redactSensitiveValue(itemObj) as Record<string, unknown>;
    const id = redactAndCleanString(redacted.id, 128) || `item-${idx + 1}`;
    const title = redactAndCleanString(itemObj.title ?? itemObj.label ?? itemObj.name, 240)
      || redactAndCleanString(redacted.title ?? redacted.label ?? redacted.name, 240)
      || `Item ${idx + 1}`;
    const detail = redactAndCleanString(itemObj.detail, 1_000) ?? redactAndCleanString(redacted.detail, 1_000);
    const owner = redactAndCleanString(itemObj.owner, 128) ?? redactAndCleanString(redacted.owner, 128);
    const status = redactAndCleanString(redacted.status, 64);
    const role = redactAndCleanString(redacted.role, 64);
    const taskId = redactAndCleanString(redacted.taskId, 256);
    const attemptId = redactAndCleanString(redacted.attemptId, 256);
    const summary = redactAndCleanString(itemObj.summary ?? itemObj.description, 1_000)
      ?? redactAndCleanString(redacted.summary ?? redacted.description, 1_000);
    return {
      id,
      title,
      ...(detail ? { detail } : {}),
      ...(owner ? { owner } : {}),
      ...(status ? { status } : {}),
      ...(role ? { role } : {}),
      ...(taskId ? { taskId } : {}),
      ...(attemptId ? { attemptId } : {}),
      ...(summary ? { summary } : {}),
    };
  });

  // SEC-03: Redact complete logical string before applying truncation limits.
  const redactedSummary = redactAndCleanString(args.summary, 4_000);
  const updatedAt = new Date().toISOString();

  const updateRecord: PlanBoardUpdateRecord = {
    missionId: grant.missionId,
    agentInstanceId: grant.agentInstanceId,
    items: normalizedItems,
    ...(redactedSummary ? { summary: redactedSummary } : {}),
    updatedAt,
  };

  if (services.onPlanBoardUpdate) {
    await services.onPlanBoardUpdate(updateRecord);
  }

  services.eventBus.emit(Object.assign({
    id: crypto.randomUUID(),
    type: 'plan_revised' as const,
    missionId: grant.missionId,
    planId: 'live-plan-board',
    reason: redactedSummary || `Updated plan board (${normalizedItems.length} item${normalizedItems.length === 1 ? '' : 's'})`,
    changedTaskIds: normalizedItems
      .map((item) => item.taskId)
      .filter((value): value is string => typeof value === 'string' && value.length > 0),
    timestamp: updatedAt,
  }, {
    boardItems: normalizedItems,
    ...(redactedSummary ? { summary: redactedSummary } : {}),
  }));

  return updateRecord;
}

function sendControlPlaneError(res: Response, error: any): void {
  const message = error?.message || 'Atris control-plane call failed.';
  const forbidden = /not allowed|another mission|not part of mission|must reference/i.test(message);
  const status = typeof error?.status === 'number' ? error.status : (forbidden ? 403 : 400);
  res.status(status).json({
    ok: false,
    error: message,
    ...(typeof error?.code === 'string' && error.code ? { code: error.code } : {}),
  });
}

async function authorizeGrantRoute(
  services: ControlPlaneServices,
  req: Request,
  res: Response,
  handler: (grant: ControlPlaneGrant) => Promise<unknown>,
): Promise<void> {
  let grant: ControlPlaneGrant | null = null;
  try {
    grant = services.grants.authorize(req.headers.authorization);
  } catch (error: any) {
    res.status(429).json({ ok: false, error: error?.message || 'Control-plane rate limit exceeded.' });
    return;
  }
  if (!grant) {
    res.status(401).json({ ok: false, error: 'Invalid or expired Atris control-plane grant.' });
    return;
  }

  try {
    const result = await handler(grant);
    res.json({ ok: true, result });
  } catch (error: any) {
    sendControlPlaneError(res, error);
  }
}

export function installControlPlaneRoutes(app: Express, services: ControlPlaneServices): void {
  const controlPlaneRateLimiter = rateLimit({
    windowMs: 60_000,
    limit: 600,
    standardHeaders: false,
    legacyHeaders: false,
  });

  app.post('/internal/control-plane/continuation-barrier', controlPlaneRateLimiter, async (req: Request, res: Response) => {
    await authorizeGrantRoute(services, req, res, (grant) => {
      const args = req.body && typeof req.body === 'object' ? req.body : {};
      return handleRegisterContinuationBarrier(services, grant, args);
    });
  });

  app.post('/internal/control-plane/plan-board', controlPlaneRateLimiter, async (req: Request, res: Response) => {
    await authorizeGrantRoute(services, req, res, (grant) => {
      const args = req.body && typeof req.body === 'object' ? req.body : {};
      return handlePlanBoardUpdate(services, grant, args);
    });
  });

  app.post('/api/internal/control-plane/call', async (req: Request, res: Response) => {
    let grant: ControlPlaneGrant | null = null;
    try {
      grant = services.grants.authorize(req.headers.authorization);
    } catch (error: any) {
      return void res.status(429).json({ ok: false, error: error?.message || 'Control-plane rate limit exceeded.' });
    }
    if (!grant) return void res.status(401).json({ ok: false, error: 'Invalid or expired Atris control-plane grant.' });

    try {
      const tool = String(req.body?.tool || '');
      const args = req.body?.arguments && typeof req.body.arguments === 'object' ? req.body.arguments : {};
      if (tool === 'integration_list' || tool === 'integration_call') {
        if (tool === 'integration_list' && grant.planningScope?.mode === 'planning_only') {
          return void res.json({
            ok: true,
            result: {
              replaceBaseTools: true,
              tools: [...PLANNING_MCP_TOOLS, WORKSPACE_GET_RULES_SCHEMA],
            },
          });
        }
        if (tool === 'integration_call' && grant.planningScope?.mode === 'planning_only') {
          return void res.status(403).json({ ok: false, error: 'Integration calls are not allowed in planning_only scope.' });
        }
        if (!services.integrations) {
          if (tool === 'integration_list' && grant.planningScope?.mode === 'workspace_planning') {
            return void res.json({ ok: true, result: [...PLANNING_MCP_TOOLS] });
          }
          return void res.status(503).json({ ok: false, error: 'Integration service unavailable.' });
        }
        const sessionKey = createHash('sha256').update(req.headers.authorization || '').digest('hex');
        const identity = { agentId: grant.agentInstanceId, cwd: grant.missionId, sessionKey, expiresAt: Date.parse(grant.expiresAt) };
        const result = tool === 'integration_list'
          ? [...(await services.integrations.list(identity)), ...(grant.planningScope?.mode === 'workspace_planning' ? PLANNING_MCP_TOOLS : [])]
          : await services.integrations.call(identity, args.name, args.arguments);
        return void res.json({ ok: true, result });
      }
      const result = await dispatchControlPlaneTool(services, grant, tool, args);
      res.json({ ok: true, result });
    } catch (error: any) {
      sendControlPlaneError(res, error);
    }
  });
}

import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  isKnownAgentRole,
  normalizeUnifiedPermissionMode,
  type AgentRole,
  type EffectiveAccessMode,
  type EffectiveExecutionPolicy,
  type FullAccessConfirmationScope,
  type UnifiedPermissionMode,
} from '@atris-agent-code/domain';
import type {
  ContinuationOperationStatus,
  ExecutionThreadMode,
  PermissionPreferenceScopeType,
} from '@atris-agent-code/database';

export type {
  ContinuationOperationStatus,
  ExecutionThreadMode,
  PermissionPreferenceScopeType,
};

const TERMINAL_WORKER_STATUSES = new Set([
  'completed',
  'failed',
  'stopped',
  'cancelled',
  'interrupted',
  'killed',
]);

const NONTERMINAL_WORKER_OUTCOMES = new Set([
  'running',
  'starting',
  'waiting',
  'queued',
  'pending',
]);

/**
 * Canonicalizes a permission preference key by scoping it to an authenticated
 * Hub user when provided so users sharing a local gateway stay isolated.
 */
export function scopedPermissionPreferenceKey(scopeKey: string, userId?: string | null): string {
  const trimmedUser = typeof userId === 'string' ? userId.trim() : '';
  if (!trimmedUser) return scopeKey;
  const prefix = `user:${trimmedUser}:`;
  return scopeKey.startsWith(prefix) ? scopeKey : `${prefix}${scopeKey}`;
}

export interface PermissionPreferenceRecord {
  scopeKey: string;
  scopeType: PermissionPreferenceScopeType;
  workspaceId: string | null;
  sessionId: string | null;
  runtimeType: string | null;
  requestedMode: UnifiedPermissionMode;
  fullAccessConfirmation: FullAccessConfirmationScope | Record<string, unknown> | null;
  revision: number;
  updatedAt: string;
}

export interface UpsertPermissionPreferenceInput {
  scopeKey: string;
  userId?: string | null;
  scopeType: PermissionPreferenceScopeType;
  workspaceId?: string | null;
  sessionId?: string | null;
  runtimeType?: string | null;
  requestedMode: UnifiedPermissionMode;
  fullAccessConfirmation?: FullAccessConfirmationScope | Record<string, unknown> | null;
  updatedAt?: string;
}

export interface ExecutionPolicySnapshotRecord {
  id: string;
  threadId: string | null;
  workerRunId: string | null;
  missionId: string | null;
  requestedMode: UnifiedPermissionMode | string;
  effectiveMode: UnifiedPermissionMode | string;
  canonicalRole: AgentRole | string;
  policyJson: string;
  policy: EffectiveExecutionPolicy | Record<string, unknown> | null;
  policyFingerprint: string;
  revision: number;
  createdAt: string;
}

export interface RecordPolicySnapshotInput {
  id?: string;
  threadId?: string | null;
  workerRunId?: string | null;
  missionId?: string | null;
  requestedMode: UnifiedPermissionMode | string;
  effectiveMode: UnifiedPermissionMode | string;
  canonicalRole: AgentRole | string;
  policy?: EffectiveExecutionPolicy | Record<string, unknown>;
  policyJson?: string;
  policyFingerprint?: string;
  revision?: number;
  createdAt?: string;
}

export interface ExecutionThreadRecord {
  id: string;
  workspaceId: string;
  missionId: string | null;
  manualConversationId: string | null;
  parentThreadId: string | null;
  mode: ExecutionThreadMode;
  transport: string;
  runtimeType: string;
  catalogId: string | null;
  status: string;
  generation: number;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertExecutionThreadInput {
  id: string;
  workspaceId: string;
  missionId?: string | null;
  manualConversationId?: string | null;
  parentThreadId?: string | null;
  mode?: ExecutionThreadMode;
  transport?: string;
  runtimeType: string;
  catalogId?: string | null;
  status?: string;
  generation?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface WorkerRunRecord {
  id: string;
  parentThreadId: string;
  missionId: string | null;
  taskId: string | null;
  attemptId: string;
  name: string;
  canonicalRole: string;
  runtimeType: string;
  modelId: string | null;
  modelDisplayName: string | null;
  origin: string;
  authority: string;
  accessMode: string;
  isolation: string;
  worktreePath: string | null;
  status: string;
  outcome: string | null;
  error: string | null;
  legacySourceKey: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface RecordWorkerRunInput {
  id?: string;
  parentThreadId: string;
  missionId?: string | null;
  taskId?: string | null;
  attemptId: string;
  name: string;
  canonicalRole: string;
  runtimeType: string;
  modelId?: string | null;
  modelDisplayName?: string | null;
  origin?: string;
  authority?: string;
  accessMode?: EffectiveAccessMode | string;
  isolation?: string;
  worktreePath?: string | null;
  status?: string;
  outcome?: string | null;
  error?: string | null;
  legacySourceKey?: string | null;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string | null;
}

export interface UpdateWorkerRunStatusInput {
  status: string;
  outcome?: string | null;
  error?: string | null;
  worktreePath?: string | null;
  completedAt?: string | null;
  updatedAt?: string;
}

export interface ContinuationBarrierRecord {
  id: string;
  missionId: string | null;
  coordinatorThreadId: string;
  generation: number;
  condition: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface ContinuationDependencyRecord {
  barrierId: string;
  childAttemptId: string;
  terminalStatus: string | null;
  completedAt: string | null;
}

export interface ContinuationOperationRecord {
  id: string;
  barrierId: string;
  coordinatorThreadId: string;
  generation: number;
  status: ContinuationOperationStatus;
  providerTurnId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RegisterContinuationBarrierInput {
  id?: string;
  missionId?: string | null;
  coordinatorThreadId: string;
  generation?: number;
  childAttemptIds: string[];
  condition?: 'all-terminal' | 'any-terminal' | string;
  createdAt?: string;
}

export interface RegisterContinuationBarrierResult {
  barrier: ContinuationBarrierRecord;
  dependencies: ContinuationDependencyRecord[];
  operation: ContinuationOperationRecord | null;
}

export interface RecordChildAttemptTerminalResult {
  updatedDependencies: number;
  triggeredOperations: ContinuationOperationRecord[];
}

export interface CancelPendingContinuationsResult {
  cancelledBarriers: number;
  cancelledOperations: number;
}

export interface LegacyManualSubagentRecord {
  id: string;
  parentAgentId?: string;
  name: string;
  role: string;
  runtimeType: string;
  modelCatalogId?: string;
  runtimeModelId?: string;
  modelDisplayName?: string;
  cwd?: string;
  accessMode?: 'read-only' | 'workspace-write' | string;
  state: 'working' | 'waiting' | 'stopped' | 'killed' | string;
  completedSignaled?: boolean;
  failed?: boolean;
  error?: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
}

export interface ImportLegacyManualSubagentsResult {
  importedCount: number;
  skippedCount: number;
  runs: WorkerRunRecord[];
}

export interface StartupRecoveryResult {
  interruptedWorkerRuns: number;
  cancelledBarriers: number;
  cancelledOperations: number;
  reconcileRequiredOperations: number;
}

interface PermissionPreferenceRow {
  scope_key: string;
  scope_type: PermissionPreferenceScopeType;
  workspace_id: string | null;
  session_id: string | null;
  runtime_type: string | null;
  requested_mode: string;
  full_access_confirmed_json: string | null;
  revision: number;
  updated_at: string;
}

interface PolicySnapshotRow {
  id: string;
  thread_id: string | null;
  worker_run_id: string | null;
  mission_id: string | null;
  requested_mode: string;
  effective_mode: string;
  canonical_role: string;
  policy_json: string;
  policy_fingerprint: string;
  revision: number;
  created_at: string;
}

interface ExecutionThreadRow {
  id: string;
  workspace_id: string;
  mission_id: string | null;
  manual_conversation_id: string | null;
  parent_thread_id: string | null;
  mode: ExecutionThreadMode;
  transport: string;
  runtime_type: string;
  catalog_id: string | null;
  status: string;
  generation: number;
  created_at: string;
  updated_at: string;
}

interface WorkerRunRow {
  id: string;
  parent_thread_id: string;
  mission_id: string | null;
  task_id: string | null;
  attempt_id: string;
  name: string;
  canonical_role: string;
  runtime_type: string;
  model_id: string | null;
  model_display_name: string | null;
  origin: string;
  authority: string;
  access_mode: string;
  isolation: string;
  worktree_path: string | null;
  status: string;
  outcome: string | null;
  error: string | null;
  legacy_source_key: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface ContinuationBarrierRow {
  id: string;
  mission_id: string | null;
  coordinator_thread_id: string;
  generation: number;
  condition: string;
  status: string;
  created_at: string;
  updated_at: string;
}

interface ContinuationDependencyRow {
  barrier_id: string;
  child_attempt_id: string;
  terminal_status: string | null;
  completed_at: string | null;
}

interface ContinuationOperationRow {
  id: string;
  barrier_id: string;
  coordinator_thread_id: string;
  generation: number;
  status: ContinuationOperationStatus;
  provider_turn_id: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

function safeParseJson<T>(raw: string | null | undefined): T | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function serializeFullAccessConfirmation(
  mode: UnifiedPermissionMode,
  confirmation: FullAccessConfirmationScope | Record<string, unknown> | null | undefined,
  existingJson: string | null,
): string | null {
  if (mode !== 'full_access') return null;
  if (confirmation === null) return null;
  if (confirmation === undefined) return existingJson;
  if (typeof confirmation !== 'object' || (confirmation as { confirmed?: unknown }).confirmed !== true) {
    return null;
  }
  return JSON.stringify(confirmation);
}

function computePolicyFingerprint(policyJson: string): string {
  return createHash('sha256').update(policyJson).digest('hex');
}

function mapPermissionPreference(row: PermissionPreferenceRow): PermissionPreferenceRecord {
  return {
    scopeKey: row.scope_key,
    scopeType: row.scope_type,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    runtimeType: row.runtime_type,
    requestedMode: normalizeUnifiedPermissionMode(row.requested_mode),
    fullAccessConfirmation: safeParseJson<FullAccessConfirmationScope | Record<string, unknown>>(
      row.full_access_confirmed_json,
    ),
    revision: row.revision,
    updatedAt: row.updated_at,
  };
}

function mapPolicySnapshot(row: PolicySnapshotRow): ExecutionPolicySnapshotRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    workerRunId: row.worker_run_id,
    missionId: row.mission_id,
    requestedMode: row.requested_mode,
    effectiveMode: row.effective_mode,
    canonicalRole: row.canonical_role,
    policyJson: row.policy_json,
    policy: safeParseJson<EffectiveExecutionPolicy | Record<string, unknown>>(row.policy_json),
    policyFingerprint: row.policy_fingerprint,
    revision: row.revision,
    createdAt: row.created_at,
  };
}

function mapExecutionThread(row: ExecutionThreadRow): ExecutionThreadRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    missionId: row.mission_id,
    manualConversationId: row.manual_conversation_id,
    parentThreadId: row.parent_thread_id,
    mode: row.mode,
    transport: row.transport,
    runtimeType: row.runtime_type,
    catalogId: row.catalog_id,
    status: row.status,
    generation: row.generation,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapWorkerRun(row: WorkerRunRow): WorkerRunRecord {
  return {
    id: row.id,
    parentThreadId: row.parent_thread_id,
    missionId: row.mission_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    name: row.name,
    canonicalRole: row.canonical_role,
    runtimeType: row.runtime_type,
    modelId: row.model_id,
    modelDisplayName: row.model_display_name,
    origin: row.origin,
    authority: row.authority,
    accessMode: row.access_mode,
    isolation: row.isolation,
    worktreePath: row.worktree_path,
    status: row.status,
    outcome: row.outcome,
    error: row.error,
    legacySourceKey: row.legacy_source_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function mapBarrier(row: ContinuationBarrierRow): ContinuationBarrierRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    coordinatorThreadId: row.coordinator_thread_id,
    generation: row.generation,
    condition: row.condition,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapDependency(row: ContinuationDependencyRow): ContinuationDependencyRecord {
  return {
    barrierId: row.barrier_id,
    childAttemptId: row.child_attempt_id,
    terminalStatus: row.terminal_status,
    completedAt: row.completed_at,
  };
}

function mapOperation(row: ContinuationOperationRow): ContinuationOperationRecord {
  return {
    id: row.id,
    barrierId: row.barrier_id,
    coordinatorThreadId: row.coordinator_thread_id,
    generation: row.generation,
    status: row.status,
    providerTurnId: row.provider_turn_id,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapLegacyRecordState(
  record: LegacyManualSubagentRecord,
  fallbackTimestamp: string,
): { status: string; outcome: string; completedAt: string } {
  const completedAt = record.completedAt || record.updatedAt || fallbackTimestamp;
  switch (record.state) {
    case 'working':
    case 'running':
    case 'starting':
      // Never auto-resume legacy in-flight workers on startup.
      return { status: 'stopped', outcome: 'stopped', completedAt };
    case 'killed':
      return { status: 'killed', outcome: 'cancelled', completedAt };
    case 'waiting':
      if (record.failed) return { status: 'failed', outcome: 'failed', completedAt };
      if (record.completedSignaled) return { status: 'completed', outcome: 'completed', completedAt };
      return { status: 'stopped', outcome: 'stopped', completedAt };
    case 'stopped':
    default:
      return {
        status: 'stopped',
        outcome: record.failed ? 'failed' : 'stopped',
        completedAt,
      };
  }
}

/**
 * Durable SQLite repository for unified execution threads, worker runs,
 * permission preferences, policy snapshots, and continuation barriers.
 */
export class ExecutionStore {
  constructor(private readonly sqlite: Database.Database) {}

  workspacePermission(workspaceId: string, userId?: string): UnifiedPermissionMode | undefined {
    if (!userId || !workspaceId) return;
    const record = this.getPermissionPreference('workspace-default:' + workspaceId, userId);
    if (record?.workspaceId === workspaceId && record.requestedMode !== 'full_access') return record.requestedMode;
  }

  /**
   * Resolve the latest stored permission preference for a manual agent (falling back
   * to the workspace default) even from internal coordination grants that have no HTTP user session.
   */
  latestManualAgentPermission(agentId: string, workspaceId?: string): UnifiedPermissionMode | undefined {
    if (agentId) {
      const agentRow = this.sqlite
        .prepare(
          `SELECT requested_mode FROM permission_preferences
           WHERE scope_type = 'manual_agent' AND session_id = ? AND requested_mode <> 'full_access'
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(agentId) as { requested_mode?: string } | undefined;
      if (agentRow?.requested_mode) {
        return normalizeUnifiedPermissionMode(agentRow.requested_mode);
      }
    }
    if (workspaceId) {
      const wsRow = this.sqlite
        .prepare(
          `SELECT requested_mode FROM permission_preferences
           WHERE scope_type = 'workspace' AND workspace_id = ? AND requested_mode <> 'full_access'
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(workspaceId) as { requested_mode?: string } | undefined;
      if (wsRow?.requested_mode) {
        return normalizeUnifiedPermissionMode(wsRow.requested_mode);
      }
    }
    return undefined;
  }

  saveWorkspacePermission(workspaceId: string, userId: string, mode: UnifiedPermissionMode) {
    if (!userId || !workspaceId) return;
    // A full-access grant belongs only to the explicitly confirmed session.
    this.upsertPermissionPreference({scopeType:'workspace', scopeKey:'workspace-default:' + workspaceId,
      workspaceId, userId, requestedMode:mode === 'full_access' ? 'supervised' : mode, fullAccessConfirmation:null});
  }

  getPermissionPreference(scopeKey: string, userId?: string | null): PermissionPreferenceRecord | null {
    const effectiveKey = scopedPermissionPreferenceKey(scopeKey, userId);
    const row = this.sqlite
      .prepare('SELECT * FROM permission_preferences WHERE scope_key = ?')
      .get(effectiveKey) as PermissionPreferenceRow | undefined;
    return row ? mapPermissionPreference(row) : null;
  }

  upsertPermissionPreference(input: UpsertPermissionPreferenceInput): PermissionPreferenceRecord {
    return this.sqlite.transaction(() => {
      const now = input.updatedAt ?? new Date().toISOString();
      const effectiveKey = scopedPermissionPreferenceKey(input.scopeKey, input.userId);
      const requestedMode = normalizeUnifiedPermissionMode(input.requestedMode);
      const existing = this.sqlite
        .prepare('SELECT full_access_confirmed_json FROM permission_preferences WHERE scope_key = ?')
        .get(effectiveKey) as { full_access_confirmed_json: string | null } | undefined;

      const fullAccessJson = serializeFullAccessConfirmation(
        requestedMode,
        input.fullAccessConfirmation,
        existing?.full_access_confirmed_json ?? null,
      );

      this.sqlite
        .prepare(`INSERT INTO permission_preferences (
            scope_key, scope_type, workspace_id, session_id, runtime_type,
            requested_mode, full_access_confirmed_json, revision, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
          ON CONFLICT(scope_key) DO UPDATE SET
            scope_type = excluded.scope_type,
            workspace_id = excluded.workspace_id,
            session_id = excluded.session_id,
            runtime_type = excluded.runtime_type,
            requested_mode = excluded.requested_mode,
            full_access_confirmed_json = excluded.full_access_confirmed_json,
            revision = permission_preferences.revision + 1,
            updated_at = excluded.updated_at`)
        .run(
          effectiveKey,
          input.scopeType,
          input.workspaceId ?? null,
          input.sessionId ?? null,
          input.runtimeType ?? null,
          requestedMode,
          fullAccessJson,
          now,
        );

      return this.getPermissionPreference(effectiveKey)!;
    })();
  }

  recordPolicySnapshot(input: RecordPolicySnapshotInput): ExecutionPolicySnapshotRecord {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const policyJson = input.policyJson ?? JSON.stringify(input.policy ?? {});
    const policyFingerprint = input.policyFingerprint ?? computePolicyFingerprint(policyJson);
    const revision = input.revision ?? 1;

    this.sqlite
      .prepare(`INSERT INTO execution_policy_snapshots (
          id, thread_id, worker_run_id, mission_id, requested_mode, effective_mode,
          canonical_role, policy_json, policy_fingerprint, revision, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id,
        input.threadId ?? null,
        input.workerRunId ?? null,
        input.missionId ?? null,
        input.requestedMode,
        input.effectiveMode,
        input.canonicalRole,
        policyJson,
        policyFingerprint,
        revision,
        createdAt,
      );

    const row = this.sqlite
      .prepare('SELECT * FROM execution_policy_snapshots WHERE id = ?')
      .get(id) as PolicySnapshotRow;
    return mapPolicySnapshot(row);
  }

  getLatestPolicySnapshot(threadOrWorkerId: string): ExecutionPolicySnapshotRecord | null {
    const row = this.sqlite
      .prepare(`SELECT * FROM execution_policy_snapshots
        WHERE thread_id = ? OR worker_run_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1`)
      .get(threadOrWorkerId, threadOrWorkerId) as PolicySnapshotRow | undefined;
    return row ? mapPolicySnapshot(row) : null;
  }

  upsertExecutionThread(input: UpsertExecutionThreadInput): ExecutionThreadRecord {
    const now = input.updatedAt ?? new Date().toISOString();
    const createdAt = input.createdAt ?? now;
    const mode: ExecutionThreadMode = input.mode === 'orchestrator' ? 'orchestrator' : 'direct';
    const transport = input.transport ?? 'interactive-pty';
    const status = input.status ?? 'idle';
    const generation = input.generation ?? 1;

    this.sqlite
      .prepare(`INSERT INTO execution_threads (
          id, workspace_id, mission_id, manual_conversation_id, parent_thread_id,
          mode, transport, runtime_type, catalog_id, status, generation, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          workspace_id = excluded.workspace_id,
          mission_id = COALESCE(excluded.mission_id, execution_threads.mission_id),
          manual_conversation_id = COALESCE(excluded.manual_conversation_id, execution_threads.manual_conversation_id),
          parent_thread_id = COALESCE(excluded.parent_thread_id, execution_threads.parent_thread_id),
          mode = excluded.mode,
          transport = excluded.transport,
          runtime_type = excluded.runtime_type,
          catalog_id = COALESCE(excluded.catalog_id, execution_threads.catalog_id),
          status = excluded.status,
          generation = excluded.generation,
          updated_at = excluded.updated_at`)
      .run(
        input.id,
        input.workspaceId,
        input.missionId ?? null,
        input.manualConversationId ?? null,
        input.parentThreadId ?? null,
        mode,
        transport,
        input.runtimeType,
        input.catalogId ?? null,
        status,
        generation,
        createdAt,
        now,
      );

    return this.getExecutionThread(input.id)!;
  }

  getExecutionThread(id: string): ExecutionThreadRecord | null {
    const row = this.sqlite
      .prepare('SELECT * FROM execution_threads WHERE id = ?')
      .get(id) as ExecutionThreadRow | undefined;
    return row ? mapExecutionThread(row) : null;
  }

  recordWorkerRun(input: RecordWorkerRunInput): WorkerRunRecord {
    return this.sqlite.transaction(() => {
      const id = input.id ?? randomUUID();
      const now = input.updatedAt ?? new Date().toISOString();
      const createdAt = input.createdAt ?? now;
      const status = input.status ?? 'starting';
      const isTerminal = TERMINAL_WORKER_STATUSES.has(status);
      const completedAt = input.completedAt !== undefined
        ? input.completedAt
        : (isTerminal ? now : null);
      const outcome = isTerminal
        ? (input.outcome && !NONTERMINAL_WORKER_OUTCOMES.has(input.outcome) ? input.outcome : status)
        : (input.outcome ?? null);

      this.sqlite
        .prepare(`INSERT INTO worker_runs (
            id, parent_thread_id, mission_id, task_id, attempt_id, name,
            canonical_role, runtime_type, model_id, model_display_name,
            origin, authority, access_mode, isolation, worktree_path,
            status, outcome, error, legacy_source_key, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            parent_thread_id = excluded.parent_thread_id,
            mission_id = COALESCE(excluded.mission_id, worker_runs.mission_id),
            task_id = COALESCE(excluded.task_id, worker_runs.task_id),
            attempt_id = excluded.attempt_id,
            name = excluded.name,
            canonical_role = excluded.canonical_role,
            runtime_type = excluded.runtime_type,
            model_id = COALESCE(excluded.model_id, worker_runs.model_id),
            model_display_name = COALESCE(excluded.model_display_name, worker_runs.model_display_name),
            origin = excluded.origin,
            authority = excluded.authority,
            access_mode = excluded.access_mode,
            isolation = excluded.isolation,
            worktree_path = COALESCE(excluded.worktree_path, worker_runs.worktree_path),
            status = excluded.status,
            outcome = CASE
              WHEN excluded.status IN ('completed', 'failed', 'stopped', 'cancelled', 'interrupted', 'killed')
                THEN COALESCE(excluded.outcome, excluded.status)
              ELSE COALESCE(excluded.outcome, worker_runs.outcome)
            END,
            error = COALESCE(excluded.error, worker_runs.error),
            legacy_source_key = COALESCE(excluded.legacy_source_key, worker_runs.legacy_source_key),
            updated_at = excluded.updated_at,
            completed_at = COALESCE(excluded.completed_at, worker_runs.completed_at)`)
        .run(
          id,
          input.parentThreadId,
          input.missionId ?? null,
          input.taskId ?? null,
          input.attemptId,
          input.name,
          input.canonicalRole,
          input.runtimeType,
          input.modelId ?? null,
          input.modelDisplayName ?? null,
          input.origin ?? 'managed',
          input.authority ?? 'controlled',
          input.accessMode ?? 'read-only',
          input.isolation ?? 'shared',
          input.worktreePath ?? null,
          status,
          outcome,
          input.error ?? null,
          input.legacySourceKey ?? null,
          createdAt,
          now,
          completedAt,
        );

      if (isTerminal) {
        this.recordChildAttemptTerminalInTx(input.attemptId, outcome || status, completedAt ?? now);
      }

      return this.getWorkerRun(id)!;
    })();
  }

  getWorkerRun(id: string): WorkerRunRecord | null {
    const row = this.sqlite
      .prepare('SELECT * FROM worker_runs WHERE id = ?')
      .get(id) as WorkerRunRow | undefined;
    return row ? mapWorkerRun(row) : null;
  }

  updateWorkerRunStatus(id: string, update: UpdateWorkerRunStatusInput): WorkerRunRecord | null {
    return this.sqlite.transaction(() => {
      const current = this.getWorkerRun(id);
      if (!current) return null;

      const now = update.updatedAt ?? new Date().toISOString();
      const isTerminal = TERMINAL_WORKER_STATUSES.has(update.status);
      const completedAt = update.completedAt !== undefined
        ? update.completedAt
        : (isTerminal ? (current.completedAt ?? now) : null);

      let nextOutcome: string | null = update.outcome !== undefined ? update.outcome : current.outcome;
      if (isTerminal && (!nextOutcome || NONTERMINAL_WORKER_OUTCOMES.has(nextOutcome))) {
        nextOutcome = update.status;
      }

      const result = this.sqlite
        .prepare(`UPDATE worker_runs SET
            status = ?,
            outcome = ?,
            error = CASE WHEN ? IS NOT NULL THEN ? ELSE error END,
            worktree_path = CASE WHEN ? IS NOT NULL THEN ? ELSE worktree_path END,
            completed_at = COALESCE(?, completed_at),
            updated_at = ?
          WHERE id = ?`)
        .run(
          update.status,
          nextOutcome,
          update.error ?? null,
          update.error ?? null,
          update.worktreePath ?? null,
          update.worktreePath ?? null,
          completedAt,
          now,
          id,
        );
      if (result.changes !== 1) return null;

      if (isTerminal) {
        this.recordChildAttemptTerminalInTx(current.attemptId, nextOutcome || update.status, completedAt ?? now);
      }

      return this.getWorkerRun(id);
    })();
  }

  listWorkerRunsByParent(parentThreadId: string): WorkerRunRecord[] {
    const rows = this.sqlite
      .prepare('SELECT * FROM worker_runs WHERE parent_thread_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(parentThreadId) as WorkerRunRow[];
    return rows.map(mapWorkerRun);
  }

  getContinuationBarrier(id: string): ContinuationBarrierRecord | null {
    const row = this.sqlite
      .prepare('SELECT * FROM continuation_barriers WHERE id = ?')
      .get(id) as ContinuationBarrierRow | undefined;
    return row ? mapBarrier(row) : null;
  }

  getContinuationOperation(id: string): ContinuationOperationRecord | null {
    const row = this.sqlite
      .prepare('SELECT * FROM continuation_operations WHERE id = ?')
      .get(id) as ContinuationOperationRow | undefined;
    return row ? mapOperation(row) : null;
  }

  listContinuationOperationsByThread(coordinatorThreadId: string): ContinuationOperationRecord[] {
    const rows = this.sqlite
      .prepare('SELECT * FROM continuation_operations WHERE coordinator_thread_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(coordinatorThreadId) as ContinuationOperationRow[];
    return rows.map(mapOperation);
  }

  private isBarrierSatisfied(barrierId: string, condition: string): boolean {
    if (condition === 'any-terminal') {
      const row = this.sqlite
        .prepare('SELECT COUNT(*) AS count FROM continuation_dependencies WHERE barrier_id = ? AND terminal_status IS NOT NULL')
        .get(barrierId) as { count: number };
      return row.count > 0;
    }
    const row = this.sqlite
      .prepare('SELECT COUNT(*) AS count FROM continuation_dependencies WHERE barrier_id = ? AND terminal_status IS NULL')
      .get(barrierId) as { count: number };
    return row.count === 0;
  }

  private enqueueOperationForReadyBarrier(
    barrier: { id: string; coordinatorThreadId: string; generation: number },
    now: string,
  ): ContinuationOperationRecord | null {
    const opId = randomUUID();
    const insertResult = this.sqlite
      .prepare(`INSERT INTO continuation_operations (
          id, barrier_id, coordinator_thread_id, generation, status,
          provider_turn_id, error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'queued', NULL, NULL, ?, ?)
        ON CONFLICT(barrier_id) DO NOTHING`)
      .run(opId, barrier.id, barrier.coordinatorThreadId, barrier.generation, now, now);

    if (insertResult.changes === 1) {
      return this.getContinuationOperation(opId);
    }
    const existing = this.sqlite
      .prepare('SELECT * FROM continuation_operations WHERE barrier_id = ?')
      .get(barrier.id) as ContinuationOperationRow | undefined;
    return existing ? mapOperation(existing) : null;
  }

  registerContinuationBarrier(input: RegisterContinuationBarrierInput): RegisterContinuationBarrierResult {
    return this.sqlite.transaction(() => {
      const id = input.id ?? randomUUID();
      const now = input.createdAt ?? new Date().toISOString();
      const generation = input.generation ?? 1;
      const condition = input.condition ?? 'all-terminal';

      const existingBarrier = this.getContinuationBarrier(id);
      if (existingBarrier) {
        const dependencies = (this.sqlite
          .prepare('SELECT * FROM continuation_dependencies WHERE barrier_id = ? ORDER BY rowid ASC')
          .all(id) as ContinuationDependencyRow[]).map(mapDependency);
        const existingOpRow = this.sqlite
          .prepare('SELECT * FROM continuation_operations WHERE barrier_id = ?')
          .get(id) as ContinuationOperationRow | undefined;
        return {
          barrier: existingBarrier,
          dependencies,
          operation: existingOpRow ? mapOperation(existingOpRow) : null,
        };
      }

      this.sqlite
        .prepare(`INSERT INTO continuation_barriers (
            id, mission_id, coordinator_thread_id, generation, condition, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)`)
        .run(id, input.missionId ?? null, input.coordinatorThreadId, generation, condition, now, now);

      const uniqueAttemptIds = [...new Set(input.childAttemptIds.filter(Boolean))];
      const lookupWorkerStmt = this.sqlite.prepare(
        `SELECT status, outcome, completed_at, updated_at
         FROM worker_runs
         WHERE attempt_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      );
      const insertDepStmt = this.sqlite.prepare(
        `INSERT INTO continuation_dependencies (barrier_id, child_attempt_id, terminal_status, completed_at)
         VALUES (?, ?, ?, ?)`,
      );

      for (const childAttemptId of uniqueAttemptIds) {
        const worker = lookupWorkerStmt.get(childAttemptId) as {
          status: string;
          outcome: string | null;
          completed_at: string | null;
          updated_at: string;
        } | undefined;
        const isTerminal = worker !== undefined && TERMINAL_WORKER_STATUSES.has(worker.status);
        const terminalStatus = isTerminal ? (worker.outcome || worker.status) : null;
        const completedAt = isTerminal ? (worker.completed_at || worker.updated_at || now) : null;
        insertDepStmt.run(id, childAttemptId, terminalStatus, completedAt);
      }

      let operation: ContinuationOperationRecord | null = null;
      if (this.isBarrierSatisfied(id, condition)) {
        const updateRes = this.sqlite
          .prepare("UPDATE continuation_barriers SET status = 'ready', updated_at = ? WHERE id = ? AND status = 'waiting'")
          .run(now, id);
        if (updateRes.changes === 1) {
          operation = this.enqueueOperationForReadyBarrier(
            { id, coordinatorThreadId: input.coordinatorThreadId, generation },
            now,
          );
        }
      }

      const barrier = this.getContinuationBarrier(id)!;
      const dependencies = (this.sqlite
        .prepare('SELECT * FROM continuation_dependencies WHERE barrier_id = ? ORDER BY rowid ASC')
        .all(id) as ContinuationDependencyRow[]).map(mapDependency);
      return { barrier, dependencies, operation };
    })();
  }

  private recordChildAttemptTerminalInTx(
    childAttemptId: string,
    terminalStatus: string,
    completedAt?: string,
  ): RecordChildAttemptTerminalResult {
    const now = completedAt ?? new Date().toISOString();
    const depUpdate = this.sqlite
      .prepare(`UPDATE continuation_dependencies
        SET terminal_status = ?, completed_at = ?
        WHERE child_attempt_id = ? AND terminal_status IS NULL`)
      .run(terminalStatus, now, childAttemptId);

    const waitingBarriers = this.sqlite
      .prepare(`SELECT DISTINCT b.*
        FROM continuation_barriers b
        JOIN continuation_dependencies d ON d.barrier_id = b.id
        WHERE d.child_attempt_id = ? AND b.status = 'waiting'`)
      .all(childAttemptId) as ContinuationBarrierRow[];

    const triggeredOperations: ContinuationOperationRecord[] = [];
    for (const barrier of waitingBarriers) {
      if (!this.isBarrierSatisfied(barrier.id, barrier.condition)) continue;

      const barrierTransition = this.sqlite
        .prepare("UPDATE continuation_barriers SET status = 'ready', updated_at = ? WHERE id = ? AND status = 'waiting'")
        .run(now, barrier.id);
      if (barrierTransition.changes !== 1) continue;

      const opId = randomUUID();
      const opInsert = this.sqlite
        .prepare(`INSERT INTO continuation_operations (
            id, barrier_id, coordinator_thread_id, generation, status,
            provider_turn_id, error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'queued', NULL, NULL, ?, ?)
          ON CONFLICT(barrier_id) DO NOTHING`)
        .run(opId, barrier.id, barrier.coordinator_thread_id, barrier.generation, now, now);

      if (opInsert.changes === 1) {
        const created = this.getContinuationOperation(opId);
        if (created) triggeredOperations.push(created);
      }
    }

    return {
      updatedDependencies: depUpdate.changes,
      triggeredOperations,
    };
  }

  recordChildAttemptTerminal(
    childAttemptId: string,
    terminalStatus: string,
    completedAt?: string,
  ): RecordChildAttemptTerminalResult {
    return this.sqlite.transaction(() =>
      this.recordChildAttemptTerminalInTx(childAttemptId, terminalStatus, completedAt),
    )();
  }

  claimContinuationOperation(opId: string): ContinuationOperationRecord | null {
    const now = new Date().toISOString();
    const res = this.sqlite
      .prepare("UPDATE continuation_operations SET status = 'claimed', updated_at = ? WHERE id = ? AND status = 'queued'")
      .run(now, opId);
    if (res.changes !== 1) return null;
    return this.getContinuationOperation(opId);
  }

  markContinuationDispatched(opId: string, providerTurnId?: string | null): ContinuationOperationRecord | null {
    const now = new Date().toISOString();
    const res = this.sqlite
      .prepare(`UPDATE continuation_operations
        SET status = 'dispatched',
            provider_turn_id = COALESCE(?, provider_turn_id),
            updated_at = ?
        WHERE id = ? AND status = 'claimed'`)
      .run(providerTurnId ?? null, now, opId);
    if (res.changes !== 1) return null;
    return this.getContinuationOperation(opId);
  }

  markContinuationDelivered(opId: string): ContinuationOperationRecord | null {
    const now = new Date().toISOString();
    const res = this.sqlite
      .prepare(`UPDATE continuation_operations
        SET status = 'delivered', updated_at = ?
        WHERE id = ? AND status IN ('dispatched', 'claimed')`)
      .run(now, opId);
    if (res.changes !== 1) return null;
    return this.getContinuationOperation(opId);
  }

  markContinuationReconcileRequired(opId: string, reason: string): ContinuationOperationRecord | null {
    const now = new Date().toISOString();
    const res = this.sqlite
      .prepare(`UPDATE continuation_operations
        SET status = 'reconcile_required', error = ?, updated_at = ?
        WHERE id = ? AND status IN ('queued', 'claimed', 'dispatched')`)
      .run(reason, now, opId);
    if (res.changes !== 1) return null;
    return this.getContinuationOperation(opId);
  }

  cancelPendingContinuationsForThread(
    coordinatorThreadId: string,
    reason = 'Continuation cancelled for thread',
  ): CancelPendingContinuationsResult {
    return this.sqlite.transaction(() => {
      const now = new Date().toISOString();
      const opResult = this.sqlite
        .prepare(`UPDATE continuation_operations
          SET status = 'cancelled', error = COALESCE(error, ?), updated_at = ?
          WHERE coordinator_thread_id = ? AND status IN ('queued', 'claimed')`)
        .run(reason, now, coordinatorThreadId);

      const barrierResult = this.sqlite
        .prepare(`UPDATE continuation_barriers
          SET status = 'cancelled', updated_at = ?
          WHERE coordinator_thread_id = ?
            AND status IN ('waiting', 'ready')
            AND NOT EXISTS (
              SELECT 1 FROM continuation_operations op
              WHERE op.barrier_id = continuation_barriers.id
                AND op.status IN ('dispatched', 'delivered')
            )`)
        .run(now, coordinatorThreadId);

      return {
        cancelledBarriers: barrierResult.changes,
        cancelledOperations: opResult.changes,
      };
    })();
  }

  importLegacyManualSubagentRecords(
    parentAgentId: string,
    records: LegacyManualSubagentRecord[],
  ): ImportLegacyManualSubagentsResult {
    return this.sqlite.transaction(() => {
      const now = new Date().toISOString();
      let importedCount = 0;
      let skippedCount = 0;
      const runs: WorkerRunRecord[] = [];

      const findByKeyStmt = this.sqlite.prepare('SELECT * FROM worker_runs WHERE legacy_source_key = ?');
      const insertStmt = this.sqlite.prepare(`INSERT INTO worker_runs (
          id, parent_thread_id, mission_id, task_id, attempt_id, name,
          canonical_role, runtime_type, model_id, model_display_name,
          origin, authority, access_mode, isolation, worktree_path,
          status, outcome, error, legacy_source_key, created_at, updated_at, completed_at
        ) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 'legacy_json', 'controlled', ?, 'shared', ?, ?, ?, ?, ?, ?, ?, ?)`);

      for (const record of records) {
        const legacySourceKey = `manual-subagent:${parentAgentId}:${record.id}`;
        const existing = findByKeyStmt.get(legacySourceKey) as WorkerRunRow | undefined;
        if (existing) {
          skippedCount += 1;
          runs.push(mapWorkerRun(existing));
          continue;
        }

        const clamped = mapLegacyRecordState(record, now);
        const id = randomUUID();
        const attemptId = `legacy-attempt:${parentAgentId}:${record.id}`;
        const canonicalRole = isKnownAgentRole(record.role)
          ? record.role.trim().toLowerCase()
          : 'researcher';
        const accessMode = record.accessMode === 'workspace-write' ? 'workspace-write' : 'read-only';
        const modelId = record.modelCatalogId || record.runtimeModelId || null;
        const modelDisplayName = record.modelDisplayName || null;
        const createdAt = record.createdAt || now;
        const updatedAt = record.updatedAt || now;

        insertStmt.run(
          id,
          parentAgentId,
          attemptId,
          record.name,
          canonicalRole,
          record.runtimeType,
          modelId,
          modelDisplayName,
          accessMode,
          record.cwd || null,
          clamped.status,
          clamped.outcome,
          record.error ?? null,
          legacySourceKey,
          createdAt,
          updatedAt,
          clamped.completedAt,
        );

        importedCount += 1;
        runs.push(this.getWorkerRun(id)!);
      }

      return { importedCount, skippedCount, runs };
    })();
  }

  /**
   * Reconciles durable execution state synchronously during gateway startup:
   * 1. Cancels pending barriers/operations for missions under deletion fences.
   * 2. Moves interrupted `dispatched` / `claimed` continuations to `reconcile_required`.
   * 3. Marks in-flight `starting` / `running` worker runs as `interrupted`.
   */
  recoverStartupState(
    recoveredAt: string,
    deletingMissionIds: Iterable<string> = [],
  ): StartupRecoveryResult {
    return this.sqlite.transaction(() => {
      const missionIds = [...new Set([...deletingMissionIds].filter(Boolean))];
      let cancelledBarriers = 0;
      let cancelledOperations = 0;

      if (missionIds.length > 0) {
        const placeholders = missionIds.map(() => '?').join(', ');
        const opRes = this.sqlite
          .prepare(`UPDATE continuation_operations
            SET status = 'cancelled',
                error = COALESCE(error, 'Gateway restarted with mission deletion in progress'),
                updated_at = ?
            WHERE status IN ('queued', 'claimed')
              AND barrier_id IN (
                SELECT id FROM continuation_barriers WHERE mission_id IN (${placeholders})
              )`)
          .run(recoveredAt, ...missionIds);
        cancelledOperations = opRes.changes;

        const barrierRes = this.sqlite
          .prepare(`UPDATE continuation_barriers
            SET status = 'cancelled', updated_at = ?
            WHERE mission_id IN (${placeholders})
              AND status IN ('waiting', 'ready')
              AND NOT EXISTS (
                SELECT 1 FROM continuation_operations op
                WHERE op.barrier_id = continuation_barriers.id
                  AND op.status IN ('dispatched', 'delivered')
              )`)
          .run(recoveredAt, ...missionIds);
        cancelledBarriers = barrierRes.changes;
      }

      const reconcileRes = this.sqlite
        .prepare(`UPDATE continuation_operations
          SET status = 'reconcile_required',
              error = COALESCE(
                error,
                CASE
                  WHEN status = 'dispatched' THEN 'Gateway restarted while continuation dispatch was in flight; reconciliation required'
                  ELSE 'Gateway restarted while continuation operation was claimed; reconciliation required'
                END
              ),
              updated_at = ?
          WHERE status IN ('dispatched', 'claimed')`)
        .run(recoveredAt);

      const activeWorkers = this.sqlite
        .prepare("SELECT id, attempt_id FROM worker_runs WHERE status IN ('starting', 'running')")
        .all() as Array<{ id: string; attempt_id: string }>;

      const workerRes = this.sqlite
        .prepare(`UPDATE worker_runs
          SET status = 'interrupted',
              outcome = CASE
                WHEN outcome IS NULL OR outcome IN ('', 'running', 'starting', 'waiting', 'queued', 'pending')
                  THEN 'interrupted'
                ELSE outcome
              END,
              error = COALESCE(error, 'Gateway restarted before worker run completed'),
              completed_at = COALESCE(completed_at, ?),
              updated_at = ?
          WHERE status IN ('starting', 'running')`)
        .run(recoveredAt, recoveredAt);

      for (const worker of activeWorkers) {
        this.recordChildAttemptTerminalInTx(worker.attempt_id, 'interrupted', recoveredAt);
      }

      return {
        interruptedWorkerRuns: workerRes.changes,
        cancelledBarriers,
        cancelledOperations,
        reconcileRequiredOperations: reconcileRes.changes,
      };
    })();
  }
}

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import {
  conversationTurns,
  artifacts,
  missionCompletions,
  missionEvents,
  missionRuns,
  taskAttempts,
  turnDirectives,
  type AtrisDatabase,
  type MissionSelect,
  type TaskSelect,
} from '@atris-agent-code/database';
import {
  getSupervisorPlanningResources,
  getSupervisorTurnRunner,
  redactSensitiveValue,
  type LocalEventBus,
  type SupervisorPlanningResources,
} from '@atris-agent-code/event-bus';
import type { AgentEvent, TaskCompleted, TaskFailed } from '@atris-agent-code/event-schema';
import type {
  AgentRole,
  OrchestratorDecision,
  OrchestratorTurnAction,
  QualityResultEnvelope,
  PostApplyVerificationResult,
  WorkMode,
  TeamLaunch,
  OrchestrationMode,
  ProviderAttachment,
  OrchestratorRoutingDefaults,
} from '@atris-agent-code/domain';
import { normalizeOrchestratorRequestOptions } from '@atris-agent-code/domain';
import { inferQualityVerdict, MAX_QUALITY_SUMMARY_CHARS, type QualityVerdict } from './quality-gate';
import { PolicyEngine, resolveAutomationAction, trustProfileForExecutionMode } from '@atris-agent-code/policy-engine';
import { WorkspaceManager } from '@atris-agent-code/workspace-manager';
import { Orchestrator as LegacyOrchestrator } from './orchestrator';
import type {
  OrchestratorConfig,
  StructuredPlan,
  StructuredTaskPlan,
} from './orchestrator';
import {
  buildSupervisorDecisionPrompt,
  decisionToTaskPlan,
  fallbackSupervisorDecision,
  hasExplicitImplementationIntent,
  isPriorResearchImplementationFollowUp,
  normalizeSupervisorDecision,
  parseSupervisorDecision,
  type SupervisorTurnContext,
} from './supervisor-turn';
import { compileTaskBrief } from './task-brief';
import { allocateWorkerBatch } from './worker-pool';
import {
  attachmentContext,
  effectiveWorkMode,
  extractPromptDirectModelRoute,
  promptRequestsOrchestration,
} from './request-policy';

const TERMINAL_MISSION_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const NON_PROGRESSING_MISSION_STATUSES = new Set(['blocked', ...TERMINAL_MISSION_STATUSES]);
const TERMINAL_TASK_STATUSES = new Set(['done', 'superseded']);
const TASK_COMPLETION_FENCE_STATUSES = new Set(['cancelled', 'rejected', 'superseded', 'done']);
const FAILED_TASK_STATUSES = new Set(['rejected']);
const ACTIVE_TASK_STATUSES = new Set(['claimed', 'running', 'review', 'revision_requested', 'verified', 'applied']);
const RUNTIME_TERMINAL_EVENT_TYPES = new Set<AgentEvent['type']>(['task_completed', 'task_failed']);
const SCHEDULABLE_MISSION_STATUSES = new Set(['ready', 'running', 'revising', 'reviewing', 'verifying']);
const RECONCILABLE_MISSION_STATUSES = new Set([...SCHEDULABLE_MISSION_STATUSES, 'reviewing', 'verifying']);
const MAX_CONTEXT_EVENTS = 24;
const MAX_CONTEXT_CHARS = 18_000;
const MAX_RESEARCH_SOURCE_CHARS = 6_000;
const MAX_RESEARCH_BUNDLE_CHARS = 16_000;
const RESEARCH_CONTEXT_START = '[ATRIS_RESEARCH_CONTEXT_START]';
const RESEARCH_CONTEXT_END = '[ATRIS_RESEARCH_CONTEXT_END]';
const REVIEW_PACK_START = '[ATRIS_REVIEW_PACK_START]';
const REVIEW_PACK_END = '[ATRIS_REVIEW_PACK_END]';
const REVISION_ROUND_START = '[ATRIS_REVISION_ROUND_START]';
const REVISION_ROUND_END = '[ATRIS_REVISION_ROUND_END]';
const DEFAULT_MAX_BUILDER_REVISIONS = 2;
const DEFAULT_MAX_ENV_RECOVERY_RETRIES = 1;
const DEFAULT_MAX_SUPERVISOR_REENTRIES = 3;
const execFileAsync = promisify(execFile);

const APPLY_REVISION_FIELD_KEYS = [
  'reviewedRevision',
  'targetRevision',
  'candidateRevision',
  'expectedRevision',
  'headRevision',
  'headCommitSha',
  'commitSha',
  'revision',
] as const;

const GATE_REVISION_FIELD_KEYS_FOR_APPLY = [
  'reviewedRevision',
  'targetRevision',
  'candidateRevision',
  'expectedRevision',
  'headCommitSha',
] as const;

function extractRevisionFieldForApply(record: unknown): string | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  for (const key of APPLY_REVISION_FIELD_KEYS) {
    const val = r[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function extractGateRevisionFieldForApply(record: unknown): string | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  for (const key of GATE_REVISION_FIELD_KEYS_FOR_APPLY) {
    const val = r[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function computeDirectoryDigestForApply(dirPath: string): string {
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

interface QualityEmissionResult {
  verdict: QualityVerdict;
  emitted: boolean;
}

interface ResearchContextBundle {
  version: 1;
  missionId: string;
  planId: string;
  complete: boolean;
  sourceTaskIds: string[];
  sources: Array<{ taskId: string; attemptId?: string; result: string; uncertain: boolean }>;
  findings: string[];
  evidence: Array<{ taskId: string; attemptId?: string }>;
  conflicts: string[];
  uncertainties: string[];
  truncated: boolean;
}

type SchedulableWorkerRole = 'researcher' | 'builder' | 'reviewer' | 'qa';

function isSchedulableWorkerRole(role: TaskSelect['assignedRole']): role is SchedulableWorkerRole {
  return role === 'researcher' || role === 'builder' || role === 'reviewer' || role === 'qa';
}

interface StartMissionOptionsV2 {
  attachmentIds?: string[];
  attachments?: ProviderAttachment[];
  workMode?: WorkMode;
  teamLaunch?: TeamLaunch;
  orchestrationMode?: OrchestrationMode;
  directSingleAgent?: boolean;
  modelCatalogId?: string;
  reasoningLevel?: string;
  routingDefaults?: OrchestratorRoutingDefaults;
  targetRole?: string;
  command?: string;
  /** Trusted, pre-validated named profile selection keyed by fixed role. */
  agentProfileIds?: Partial<Record<AgentRole, string>>;
  rawModelPlanOutput?: string;
  turnId?: string;
  runId?: string;
  researchContextPlanId?: string;
}

/**
 * Orchestrator v2 combines the Phase 1 scheduler-reconciliation safety net with
 * a Phase 2 persistent supervisor model.
 *
 * Conversation semantics:
 *   missionId   = durable conversation boundary
 *   turnId      = one user message / supervisor decision
 *   planId      = optional execution graph for that turn
 *
 * A new user message no longer implies a new Researcher -> Builder -> Reviewer
 * plan. The persistent supervisor first decides whether to answer, clarify,
 * delegate read-only work, execute changes, or create a plan without executing.
 */
export class OrchestratorV2 extends LegacyOrchestrator {
  private readonly v2WorkspaceManager?: WorkspaceManager;
   private readonly v2EventBus?: LocalEventBus;
   private readonly v2Db?: AtrisDatabase;
   private readonly v2WorkspacePath: string;
  private readonly v2ApplyTaskChanges?: OrchestratorConfig['applyTaskChanges'];
  private readonly v2PostApplyVerification?: OrchestratorConfig['postApplyVerification'];
  private readonly v2ExecuteApplyVerificationOperation?: OrchestratorConfig['executeApplyVerificationOperation'];
  private readonly v2GetRoutingDefaults?: OrchestratorConfig['getRoutingDefaults'];
  private readonly maxBuilderRevisions: number;
  private readonly maxEnvRecoveryRetries: number;
  private readonly maxSupervisorReentries: number;
  private readonly builderRevisionCounts = new Map<string, number>();
  private readonly qualityEnvRetryCounts = new Map<string, number>();
  private readonly planReentryCounts = new Map<string, number>();
  private readonly missionSupervisorEpochs = new Map<string, number>();
  private readonly builderReviewPackHashes = new Map<string, string>();
  private readonly missionQueues = new Map<string, Promise<void>>();
  private readonly planActions = new Map<string, OrchestratorTurnAction>();
  private readonly planRequestOptions = new Map<string, StartMissionOptionsV2>();
  private readonly synthesizedPlans = new Set<string>();
  private readonly deferredCompletionMissions = new Set<string>();
  private readonly deferredCompletions = new Map<string, { summary: string; tasksCompleted: number; totalTasks: number }>();
  private readonly lifecycleByMission = new Map<string, { turnId?: string; runId?: string }>();
  private readonly suppressedLegacyReviewEvents = new Set<string>();
  private readonly pendingSteers = new Map<string, string[]>();
  private readonly emittedUserMessageTurns = new Set<string>();
  private readonly cancelledRunIds = new Set<string>();
  private readonly missionPlanIds = new Map<string, Set<string>>();
  private readonly missionTurnIds = new Map<string, Set<string>>();
  private readonly missionRunIds = new Map<string, Set<string>>();
  private maintenanceTimer?: ReturnType<typeof setInterval>;
  private maintenanceRunning = false;
  private readonly maintenanceIntervalMs = 15_000;

  constructor(
    config: OrchestratorConfig,
    eventBus?: LocalEventBus,
    db?: AtrisDatabase,
    workspaceManager?: WorkspaceManager,
  ) {
    super(config, eventBus, db, workspaceManager);
    this.v2EventBus = eventBus ?? config.eventBus;
    this.v2Db = db ?? config.db;
    this.v2WorkspacePath = config.workspacePath;
    this.v2ApplyTaskChanges = config.applyTaskChanges;
    this.v2PostApplyVerification = config.postApplyVerification;
    this.v2ExecuteApplyVerificationOperation = config.executeApplyVerificationOperation;
    this.v2GetRoutingDefaults = config.getRoutingDefaults;
    this.maxBuilderRevisions = Math.max(0, Math.floor(config.maxBuilderRevisions ?? DEFAULT_MAX_BUILDER_REVISIONS));
    this.maxEnvRecoveryRetries = Math.max(0, Math.floor(config.maxEnvRecoveryRetries ?? DEFAULT_MAX_ENV_RECOVERY_RETRIES));
    this.maxSupervisorReentries = Math.max(0, Math.floor(config.maxSupervisorReentries ?? DEFAULT_MAX_SUPERVISOR_REENTRIES));
    this.v2WorkspaceManager = workspaceManager
      ?? config.workspaceManager
      ?? (this.v2Db ? new WorkspaceManager(this.v2Db, this.v2EventBus) : undefined);
  }

  private trace(stage: string, details: Record<string, unknown>): void {
    console.info(`[OrchestratorV2][Scheduler] ${stage} ${JSON.stringify(redactSensitiveValue(details))}`);
  }

  private taskTraceDetails(task: TaskSelect): Record<string, unknown> {
    return {
      taskId: task.id,
      role: task.assignedRole || null,
      status: task.status,
      dependsOnTaskIds: Array.isArray(task.dependsOn)
        ? task.dependsOn.filter((dependencyId): dependencyId is string => typeof dependencyId === 'string')
        : [],
      agentInstanceId: task.assignedAgentId || null,
      agentProfileId: task.agentProfileId || null,
    };
  }

  private planTraceDetails(tasks: StructuredTaskPlan[]): Array<Record<string, unknown>> {
    return tasks.map((task, index) => ({
      index,
      role: task.role,
      dependsOnIndices: [...(task.dependsOnIndices || [])],
    }));
  }

  private completionKey(missionId: string, planId: string): string {
    return `${missionId}:${planId}`;
  }

  private trackMissionPlan(missionId: string, planId: string): void {
    if (!missionId || !planId) return;
    let plans = this.missionPlanIds.get(missionId);
    if (!plans) {
      plans = new Set();
      this.missionPlanIds.set(missionId, plans);
    }
    plans.add(planId);
  }

  private trackMissionTurn(missionId: string, turnId: string): void {
    if (!missionId || !turnId) return;
    let turns = this.missionTurnIds.get(missionId);
    if (!turns) {
      turns = new Set();
      this.missionTurnIds.set(missionId, turns);
    }
    turns.add(turnId);
  }

  private trackMissionRun(missionId: string, runId: string): void {
    if (!missionId || !runId) return;
    let runs = this.missionRunIds.get(missionId);
    if (!runs) {
      runs = new Set();
      this.missionRunIds.set(missionId, runs);
    }
    runs.add(runId);
  }

  private static readonly MAX_BOUNDED_IDEMPOTENCY_KEYS = 500;

  private addBoundedSetKey(set: Set<string>, key: string): void {
    set.delete(key);
    set.add(key);
    while (set.size > OrchestratorV2.MAX_BOUNDED_IDEMPOTENCY_KEYS) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  private evictTerminalMissionState(missionId: string): void {
    if (!missionId) return;
    const planIds = this.missionPlanIds.get(missionId);
    if (planIds) {
      for (const planId of planIds) {
        const isPlanOnly = this.planActions.get(planId) === 'plan_only';
        if (!isPlanOnly || this.planActions.size > 64) {
          this.planActions.delete(planId);
        }
        if (!isPlanOnly || this.planRequestOptions.size > 64) {
          this.planRequestOptions.delete(planId);
        }
        if (!isPlanOnly || this.planAttachments.size > 64) {
          this.planAttachments.delete(planId);
        }
        for (const [taskId, persona] of this.taskPersonas.entries()) {
          if (persona.planId === planId && (!isPlanOnly || this.taskPersonas.size > 256)) {
            this.taskPersonas.delete(taskId);
          }
        }
      }
      this.missionPlanIds.delete(missionId);
    }
    // Keep synthesizedPlans, emittedUserMessageTurns, and cancelledRunIds bounded via FIFO cap
    // rather than clearing immediately on completion so duplicate terminal/turn events remain idempotent.
    this.missionTurnIds.delete(missionId);
    this.missionRunIds.delete(missionId);
    this.lifecycleByMission.delete(missionId);
    if (this.lifecycleByMission.size === 0) this.stopMaintenanceTimer();
    this.deferredCompletions.delete(missionId);
    this.deferredCompletionMissions.delete(missionId);
    this.missionSupervisorEpochs.delete(missionId);
  }

  private nextSupervisorEpoch(missionId: string): number {
    const next = (this.missionSupervisorEpochs.get(missionId) ?? 0) + 1;
    this.missionSupervisorEpochs.set(missionId, next);
    return next;
  }

  private emitSupervisorDecision(params: {
    missionId: string;
    kind: 'plan' | 'spawn' | 'steer' | 'revise' | 'recover_env' | 'replan' | 'synthesize' | 'escalate';
    summary: string;
    affectedTaskIds?: string[];
    artifactIds?: string[];
  }): void {
    const lifecycle = this.lifecycleByMission.get(params.missionId);
    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'supervisor_decision',
      missionId: params.missionId,
      turnId: lifecycle?.turnId,
      runId: lifecycle?.runId,
      decisionId: crypto.randomUUID(),
      epoch: this.nextSupervisorEpoch(params.missionId),
      kind: params.kind,
      summary: String(redactSensitiveValue(params.summary)).trim().slice(0, 1_500),
      ...(params.affectedTaskIds?.length ? { affectedTaskIds: params.affectedTaskIds } : {}),
      ...(params.artifactIds?.length ? { artifactIds: params.artifactIds } : {}),
      timestamp: new Date().toISOString(),
    });
  }

  private emitTaskOutcome(
    event: TaskCompleted,
    task: TaskSelect,
    verdict: QualityVerdict,
  ): void {
    const lifecycle = this.lifecycleByMission.get(event.missionId);
    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'task_outcome_recorded',
      missionId: event.missionId,
      turnId: event.turnId || lifecycle?.turnId,
      runId: event.runId || lifecycle?.runId,
      taskId: task.id,
      agentInstanceId: event.agentInstanceId || task.assignedAgentId || null,
      role: task.assignedRole || null,
      execution: verdict.envBlocked ? 'policy_denied' : 'completed',
      verdict: verdict.verdictKind,
      summary: verdict.summary,
      findingCount: verdict.findingCount,
      retryable: verdict.envBlocked || verdict.verdictKind === 'fail' || verdict.verdictKind === 'inconclusive',
      timestamp: new Date().toISOString(),
    });
  }

  private setMissionLifecycle(missionId: string, lifecycle: { turnId?: string; runId?: string }): void {
    this.lifecycleByMission.set(missionId, lifecycle);
    this.ensureMaintenanceTimer();
  }

  private ensureMaintenanceTimer(): void {
    if (this.maintenanceTimer || this.lifecycleByMission.size === 0) return;
    this.maintenanceTimer = setInterval(() => {
      void this.runMaintenanceTick();
    }, this.maintenanceIntervalMs);
    this.maintenanceTimer.unref?.();
  }

  private stopMaintenanceTimer(): void {
    if (!this.maintenanceTimer) return;
    clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = undefined;
  }

  public dispose(): void {
    this.stopMaintenanceTimer();
  }

  private async runMaintenanceTick(): Promise<void> {
    if (this.maintenanceRunning || this.lifecycleByMission.size === 0) return;
    this.maintenanceRunning = true;
    try {
      const now = new Date().toISOString();
      const activeRunIds = [...this.lifecycleByMission.values()]
        .map((item) => item.runId)
        .filter((runId): runId is string => Boolean(runId));
      if (this.v2Db && activeRunIds.length > 0) {
        await this.v2Db.update(missionRuns)
          .set({ heartbeatAt: now })
          .where(and(
            inArray(missionRuns.id, activeRunIds),
            inArray(missionRuns.status, ['starting', 'running']),
          ));
      }
      for (const missionId of [...this.lifecycleByMission.keys()]) {
        await this.recoverExpiredTaskAttempts(missionId).catch((error) => {
          this.trace('maintenance-expired-attempt-recovery-failed', {
            missionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    } finally {
      this.maintenanceRunning = false;
    }
  }

  override emitEvent(event: AgentEvent): void {
    if (event.type === 'plan_generated') {
      const requestOptions = this.planRequestOptions.get(event.planId);
      if (requestOptions) {
        Object.assign(event, {
          requestOptions,
          ...(requestOptions.orchestrationMode ? { orchestrationMode: requestOptions.orchestrationMode } : {}),
          ...(requestOptions.directSingleAgent !== undefined ? { directSingleAgent: requestOptions.directSingleAgent } : {}),
        });
      }
    }
    if (event.type === 'task_created') {
      const persona = this.taskPersonas.get(event.taskId);
      const planId = persona?.planId;
      const attachments = planId ? (this.planRequestOptions.get(planId)?.attachments ?? this.planAttachments.get(planId)) : undefined;
      if (attachments?.length && !(event as { attachments?: ProviderAttachment[] }).attachments) {
        Object.assign(event, { attachments });
      }
      if (persona?.displayName && !event.displayName) {
        Object.assign(event, { displayName: persona.displayName });
      }
      if (persona?.sandboxTier && !(event as { sandboxTier?: unknown }).sandboxTier) {
        Object.assign(event, { sandboxTier: persona.sandboxTier });
      }
    }
    if (event.type === 'review_completed' && this.suppressedLegacyReviewEvents.has(event.missionId)) {
      this.trace('legacy-review-event-suppressed', {
        missionId: event.missionId,
        turnId: event.turnId,
        taskId: event.taskId,
        reviewerAgentId: event.reviewerAgentId,
      });
      return;
    }
    const lifecycle = this.lifecycleByMission.get(event.missionId);
    if (lifecycle?.runId && this.cancelledRunIds.has(lifecycle.runId)) {
      this.trace('cancelled-run-event-ignored', { missionId: event.missionId, runId: lifecycle.runId, type: event.type });
      return;
    }
    if (event.type === 'user_message') {
      const turnId = event.turnId || lifecycle?.turnId;
      if (turnId && this.emittedUserMessageTurns.has(turnId)) return;
      if (turnId) {
        this.addBoundedSetKey(this.emittedUserMessageTurns, turnId);
        this.trackMissionTurn(event.missionId, turnId);
        event = { ...event, turnId };
      }
    }
    if (lifecycle?.turnId && !event.turnId) event = { ...event, turnId: lifecycle.turnId };
    if (lifecycle?.runId && !event.runId && !RUNTIME_TERMINAL_EVENT_TYPES.has(event.type)) {
      event = { ...event, runId: lifecycle.runId };
    }
    super.emitEvent(event);
  }

  cancelRun(missionId: string, runId?: string): void {
    const id = runId || this.lifecycleByMission.get(missionId)?.runId;
    if (id) {
      this.addBoundedSetKey(this.cancelledRunIds, id);
      this.trackMissionRun(missionId, id);
    }
  }

  private async ensureRunIsCurrent(missionId: string, runId?: string): Promise<void> {
    if (!runId) return;
    if (this.cancelledRunIds.has(runId)) throw new Error('The orchestration run was cancelled.');
    const mission = this.v2WorkspaceManager ? await this.v2WorkspaceManager.getMission(missionId) : null;
    if (!mission || mission.status === 'cancelled' || (mission.activeRunId && mission.activeRunId !== runId)) {
      throw new Error('The supervisor decision belongs to a cancelled or stale run.');
    }
  }

  private async assertMissionActionCurrent(missionId: string, runId?: string): Promise<MissionSelect> {
    if (runId && this.cancelledRunIds.has(runId)) throw new Error('The orchestration run was cancelled.');
    const manager = this.v2WorkspaceManager;
    const mission = manager ? await manager.getMission(missionId) : null;
    if (!mission) throw new Error('The orchestration mission no longer exists.');
    if (mission.status === 'cancelled' || mission.status === 'failed' || mission.status === 'blocked') {
      throw new Error(`Mission '${missionId}' is ${mission.status} and cannot continue this action.`);
    }
    if (runId && mission.activeRunId && mission.activeRunId !== runId) {
      throw new Error('The orchestration action belongs to a stale run.');
    }
    return mission;
  }

  private isRunFenceError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /orchestration run was cancelled|cancelled or stale run|action belongs to a stale run|decision belongs to a cancelled or stale run/i.test(message);
  }

  /**
   * A runtime terminal event without runId is only actionable when its durable
   * task/agent assignment (and, when available, the latest durable attempt)
   * identifies the active attempt. The in-memory lifecycle is useful for
   * decorating derived events, but is not enough to promote an uncorrelated
   * terminal signal into the current run.
   */
  private async correlateRunlessTerminalEvent<T extends TaskCompleted | TaskFailed>(event: T): Promise<T | null> {
    if (!this.v2WorkspaceManager) return event;

    const manager = this.v2WorkspaceManager;
    const mission = await manager.getMission(event.missionId);
    if (!mission || TERMINAL_MISSION_STATUSES.has(String(mission.status)) || mission.status === 'blocked') return null;
    if (event.runId) return event;

    const task = await manager.getTask(event.taskId);
    if (!task || task.missionId !== event.missionId || !event.agentInstanceId) return null;
    if (mission.planId && task.planId && task.planId !== mission.planId) return null;

    const taskAgentMatches = task.assignedAgentId === event.agentInstanceId;
    const listTaskAttempts = (manager as WorkspaceManager & {
      listTaskAttempts?: (taskId: string) => Promise<Array<{
        id?: string;
        taskId: string;
        missionId: string;
        agentInstanceId: string;
        attemptNumber: number;
        status: string;
        completedAt?: string | null;
      }>>;
    }).listTaskAttempts;
    let attemptAgentMatches = false;
    if (typeof listTaskAttempts === 'function') {
      let attempts: Array<{
        id?: string;
        taskId: string;
        missionId: string;
        agentInstanceId: string;
        attemptNumber: number;
        status: string;
        completedAt?: string | null;
      }>;
      try {
        attempts = await listTaskAttempts.call(manager, task.id);
      } catch {
        return null;
      }
      if (attempts.length > 0) {
        const latestAttempt = [...attempts].sort((left, right) => right.attemptNumber - left.attemptNumber)[0];
        const terminalAttemptStatus = event.type === 'task_completed' ? 'completed' : 'failed';
        const validAttemptStatus = new Set(['claimed', 'running', terminalAttemptStatus,
          ...(event.type === 'task_failed' ? ['expired'] : []),
        ]);
        if (!latestAttempt
          || latestAttempt.taskId !== task.id
          || latestAttempt.missionId !== event.missionId
          || latestAttempt.agentInstanceId !== event.agentInstanceId
          || !validAttemptStatus.has(String(latestAttempt.status))) {
          return null;
        }
        const eventAttemptId = (event as T & { attemptId?: string }).attemptId;
        if (eventAttemptId && latestAttempt.id !== eventAttemptId) return null;
        attemptAgentMatches = true;
      }
    }

    if (!taskAgentMatches && !attemptAgentMatches) return null;
    if (!ACTIVE_TASK_STATUSES.has(String(task.status))) return null;

    // Only a durable mission activeRunId can identify the run to inherit. If
    // it is absent, preserve the missing runId and let task/agent correlation
    // alone authorize the state transition without inventing run identity.
    return mission.activeRunId ? { ...event, runId: mission.activeRunId } : event;
  }

  protected override async assertTaskCompletionCurrent(event: TaskCompleted): Promise<void> {
    await this.assertMissionActionCurrent(event.missionId, event.runId);
  }

  private async canPublishCompletion(missionId: string): Promise<boolean> {
    if (!this.v2WorkspaceManager) return true;
    const mission = await this.v2WorkspaceManager.getMission(missionId);
    if (!mission) return false;
    return !['failed', 'cancelled', 'blocked'].includes(String(mission.status));
  }

  private async preserveCancelledRunFence(missionId: string, runId: string | undefined): Promise<void> {
    if (!runId || !this.cancelledRunIds.has(runId) || !this.v2WorkspaceManager) return;
    const mission = await this.v2WorkspaceManager.getMission(missionId);
    if (mission && mission.status !== 'cancelled') {
      await this.v2WorkspaceManager.updateMission(missionId, {
        status: 'cancelled',
        completedAt: new Date().toISOString(),
      });
    }
    this.evictTerminalMissionState(missionId);
  }

  private async ensureTurnUserMessage(missionId: string, turnId: string, content: string, previousPlanId?: string | null): Promise<void> {
    if (this.emittedUserMessageTurns.has(turnId)) return;
    if (this.v2Db) {
      const existing = await this.v2Db.select({ payload: missionEvents.payload }).from(missionEvents)
        .where(and(eq(missionEvents.missionId, missionId), eq(missionEvents.type, 'user_message')));
      if (existing.some((row) => typeof row.payload?.turnId === 'string' && row.payload.turnId === turnId)) {
        this.addBoundedSetKey(this.emittedUserMessageTurns, turnId);
        this.trackMissionTurn(missionId, turnId);
        return;
      }
    }
    this.emitEvent({ id: crypto.randomUUID(), type: 'user_message', missionId, turnId, content,
      previousPlanId: previousPlanId || null, timestamp: new Date().toISOString() });
  }

  /** Resume existing tasks only after the gateway has claimed a fresh durable run. */
  async retryTasks(missionId: string, taskIds: string[], context: { runId: string; turnId: string; planId: string }): Promise<TaskSelect[]> {
    const manager = this.v2WorkspaceManager;
    if (!manager) throw new Error('Task retry requires a durable workspace manager.');
    const mission = await manager.getMission(missionId);
    if (!mission || mission.activeRunId !== context.runId || mission.planId !== context.planId
      || !context.runId || !context.turnId || !SCHEDULABLE_MISSION_STATUSES.has(String(mission.status))) {
      throw new Error('Task retry does not own the current durable run and plan.');
    }
    const planTasks = (await manager.listTasks(missionId)).filter((task) => task.planId === context.planId);
    const ids = new Set(taskIds);
    const selected = planTasks.filter((task) => ids.has(task.id));
    if (!ids.size || selected.length !== ids.size
      || selected.some((task) => !['rejected', 'blocked', 'revision_requested', 'failed'].includes(String(task.status)))) {
      throw new Error('Only failed tasks in the current plan can be retried.');
    }
    // Do not start a validation task before its failed prerequisite has passed.
    const ready = selected.filter((task) => ((task.dependsOn as string[]) || []).every((id) =>
      planTasks.some((dependency) => dependency.id === id && ['done', 'superseded'].includes(dependency.status))));
    if (!ready.length) throw new Error('Retry tasks have unresolved dependencies.');
    this.setMissionLifecycle(missionId, { runId: context.runId, turnId: context.turnId });
    const resumable = new Set(ids);
    // A rejected Reviewer cancels its downstream QA. Restore only validation
    // descendants; never restart completed Builders or unrelated cancelled work.
    for (let changed = true; changed;) {
      changed = false;
      for (const task of planTasks) {
        if (task.status !== 'cancelled' || !['reviewer', 'qa'].includes(task.assignedRole || '') || resumable.has(task.id)) continue;
        const dependencies = (task.dependsOn as string[]) || [];
        if (dependencies.some((id) => resumable.has(id)) && dependencies.every((id) => resumable.has(id)
          || planTasks.some((dependency) => dependency.id === id && ['done', 'superseded'].includes(dependency.status)))) {
          resumable.add(task.id);
          changed = true;
        }
      }
    }
    const readyIds = new Set(ready.map((task) => task.id));
    for (const id of resumable) {
      const targetTask = planTasks.find((task) => task.id === id);
      if (targetTask) {
        await this.consumeTargetedDirectivesForTaskRetry(missionId, targetTask);
      }
      await manager.updateTask(id, { completedAt: null, ...(readyIds.has(id) ? {} : { status: 'planned', assignedAgentId: null }) });
    }
    const retried: TaskSelect[] = [];
    for (const task of ready) {
      await this.assertMissionActionCurrent(missionId, context.runId);
      retried.push(await super.retryTask(task.id));
    }
    return retried;
  }

  private async consumeTargetedDirectivesForTaskRetry(missionId: string, task: TaskSelect): Promise<TaskSelect> {
    if (!this.v2Db || !this.v2WorkspaceManager) return task;
    const candidateAgentIds = new Set<string>();
    if (task.assignedAgentId) candidateAgentIds.add(task.assignedAgentId);
    const attemptRows = await this.v2Db
      .select({ agentInstanceId: taskAttempts.agentInstanceId })
      .from(taskAttempts)
      .where(eq(taskAttempts.taskId, task.id));
    for (const row of attemptRows) {
      if (row.agentInstanceId) candidateAgentIds.add(row.agentInstanceId);
    }
    if (candidateAgentIds.size === 0) return task;

    const matched = await this.v2Db
      .select()
      .from(turnDirectives)
      .where(and(
        eq(turnDirectives.missionId, missionId),
        eq(turnDirectives.status, 'pending'),
        isNotNull(turnDirectives.targetAgentId),
        inArray(turnDirectives.targetAgentId, [...candidateAgentIds]),
      ));
    if (matched.length === 0) return task;

    matched.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    const now = new Date().toISOString();
    await this.v2Db
      .update(turnDirectives)
      .set({ status: 'applied', appliedAt: now })
      .where(and(
        inArray(turnDirectives.id, matched.map((row) => row.id)),
        eq(turnDirectives.status, 'pending'),
      ));

    const directiveSection = `User follow-up directive for this retry:\n${matched.map((row) => row.content).join('\n\n')}`;
    const updatedDescription = task.description?.trim()
      ? `${task.description.trimEnd()}\n\n${directiveSection}`
      : directiveSection;
    return this.v2WorkspaceManager.updateTask(task.id, { description: updatedDescription });
  }

  override async assignTask(taskId: string, agentRole?: AgentRole): Promise<TaskSelect> {
    let task = this.v2WorkspaceManager ? await this.v2WorkspaceManager.getTask(taskId) : null;
    const lifecycle = task ? this.lifecycleByMission.get(task.missionId) : undefined;
    try {
      if (task) {
        const policy = await this.requestPolicyForPlan(task.missionId, task.planId);
        const mission = await this.v2WorkspaceManager!.getMission(task.missionId);
        if (mission?.activeRunId) {
          this.missionActiveRunIds.set(task.missionId, mission.activeRunId);
        }
        if (mission?.planId && task.planId !== mission.planId) throw new Error('Cannot dispatch a task from a superseded plan.');
        if (policy?.workMode === 'plan') throw new Error('Plan work mode forbids all worker dispatch. Start a new execution turn.');
        if (policy?.workMode === 'research' && (agentRole || task.assignedRole) !== 'researcher') throw new Error('Research work mode forbids non-research worker dispatch.');
        if (policy?.teamLaunch === 'confirm' && mission?.status === 'waiting_for_approval') throw new Error('Team launch is awaiting plan approval.');
        task = await this.consumeTargetedDirectivesForTaskRetry(task.missionId, task);
      }
      if (lifecycle?.runId && this.cancelledRunIds.has(lifecycle.runId)) {
        throw new Error('The orchestration run was cancelled.');
      }
      const assignedTask = await super.assignTask(taskId, agentRole);
      const role = assignedTask.assignedRole || agentRole || 'builder';
      const assignedLifecycle = this.lifecycleByMission.get(assignedTask.missionId);
      const traceDetails = {
        missionId: assignedTask.missionId,
        turnId: assignedLifecycle?.turnId,
        runId: assignedLifecycle?.runId,
        planId: assignedTask.planId || undefined,
        ...this.taskTraceDetails(assignedTask),
      };

      if (role === 'reviewer') {
        if (this.v2WorkspaceManager) await this.v2WorkspaceManager.updateMission(assignedTask.missionId, { status: 'reviewing' });
        this.trace('review-dispatched', traceDetails);
      } else if (role === 'qa') {
        if (this.v2WorkspaceManager) await this.v2WorkspaceManager.updateMission(assignedTask.missionId, { status: 'verifying' });
        this.emitEvent({
          id: crypto.randomUUID(),
          type: 'verification_started',
          missionId: assignedTask.missionId,
          ...assignedLifecycle,
          taskId: assignedTask.id,
          reviewerAgentId: assignedTask.assignedAgentId || undefined,
          timestamp: new Date().toISOString(),
        });
        this.trace('qa-dispatched', traceDetails);
      } else {
        this.trace('task-dispatched', traceDetails);
      }

      return assignedTask;
    } catch (error) {
      if (task && !this.isRunFenceError(error)) {
        await this.transitionMissionDiagnostic({
          missionId: task.missionId,
          taskId,
          status: 'failed',
          reason: `Task dispatch failed before execution for task ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      throw error;
    }
  }

  override emitMissionCompleted(params: { missionId?: string; summary: string; tasksCompleted: number; totalTasks: number; runId?: string }): void {
    const missionId = params.missionId || '';
    if (this.deferredCompletionMissions.has(missionId)) {
      this.deferredCompletions.set(missionId, {
        summary: params.summary,
        tasksCompleted: params.tasksCompleted,
        totalTasks: params.totalTasks,
      });
      return;
    }
    // V2 completion events must come from completeDurably after a live mission
    // and durable completion row have been checked. Keep the legacy fallback
    // for manager-less orchestration, where no durable mission exists to fence.
    if (this.v2WorkspaceManager) {
      this.trace('completion-suppressed-without-durable-fence', { missionId });
      return;
    }
    const lifecycle = this.lifecycleByMission.get(missionId);
    const runId = params.runId || lifecycle?.runId || this.missionActiveRunIds.get(missionId) || undefined;
    this.v2EventBus?.emit({ id: crypto.randomUUID(), type: 'mission_completed', missionId, ...lifecycle,
      ...(runId ? { runId } : {}),
      summary: params.summary, tasksCompleted: params.tasksCompleted, totalTasks: params.totalTasks, timestamp: new Date().toISOString() });
    this.evictTerminalMissionState(missionId);
  }

  private emitDurableCompletion(params: { missionId: string; planId: string; summary: string;
    tasksCompleted: number; totalTasks: number; runId?: string }): void {
    const lifecycle = this.lifecycleByMission.get(params.missionId);
    const runId = params.runId || lifecycle?.runId || this.missionActiveRunIds.get(params.missionId) || undefined;
    this.v2EventBus?.emit({ id: `mission-completed:${params.missionId}:${params.planId}`, type: 'mission_completed',
      missionId: params.missionId, ...lifecycle, ...(runId ? { runId } : {}), summary: params.summary, tasksCompleted: params.tasksCompleted,
      totalTasks: params.totalTasks, timestamp: new Date().toISOString() });
  }

  private async getCompletion(missionId: string, planId: string): Promise<any | null> {
    if (!this.v2Db) return null;
    const rows = await this.v2Db.select().from(missionCompletions).where(and(
      eq(missionCompletions.missionId, missionId),
      eq(missionCompletions.planId, planId),
    ));
    return rows[0] || null;
  }

  private async ensureSynthesisIntent(params: {
    missionId: string;
    planId: string;
    tasksCompleted: number;
    totalTasks: number;
  }): Promise<any | null> {
    if (!this.v2Db) return null;
    if (!(await this.canPublishCompletion(params.missionId))) {
      this.trace('completion-intent-suppressed-for-missing-or-terminal-mission', {
        missionId: params.missionId,
        planId: params.planId,
      });
      return null;
    }
    const existing = await this.getCompletion(params.missionId, params.planId);
    if (existing) return existing;
    const lifecycle = this.lifecycleByMission.get(params.missionId);
    await this.v2Db.insert(missionCompletions).values({
      missionId: params.missionId,
      planId: params.planId,
      status: 'synthesis_pending',
      summary: null,
      runId: lifecycle?.runId || null,
      turnId: lifecycle?.turnId || null,
      tasksCompleted: params.tasksCompleted,
      totalTasks: params.totalTasks,
      createdAt: new Date().toISOString(),
    }).onConflictDoNothing();
    return this.getCompletion(params.missionId, params.planId);
  }

  private async completeDurably(params: { missionId: string; planId: string; summary: string;
    tasksCompleted: number; totalTasks: number }): Promise<void> {
    if (!(await this.canPublishCompletion(params.missionId))) {
      this.trace('completion-suppressed-for-missing-or-terminal-mission', { missionId: params.missionId, planId: params.planId });
      return;
    }
    const existing = await this.getCompletion(params.missionId, params.planId);
    const lifecycle = this.lifecycleByMission.get(params.missionId);
    if (existing?.status === 'completed') {
      this.synthesizedPlans.add(this.completionKey(params.missionId, params.planId));
      return;
    }
    if (this.v2Db) {
      if (!existing) await this.v2Db.insert(missionCompletions).values({
        missionId: params.missionId, planId: params.planId, status: 'synthesis_pending', summary: null,
        runId: lifecycle?.runId || null, turnId: lifecycle?.turnId || null,
        tasksCompleted: params.tasksCompleted, totalTasks: params.totalTasks, createdAt: new Date().toISOString(),
      }).onConflictDoNothing();
      await this.v2Db.update(missionCompletions).set({
        status: 'event_pending',
        summary: params.summary,
        runId: existing?.runId || lifecycle?.runId || null,
        turnId: existing?.turnId || lifecycle?.turnId || null,
      })
        .where(and(
          eq(missionCompletions.missionId, params.missionId),
         eq(missionCompletions.planId, params.planId),
       ));
    }
    if (!(await this.canPublishCompletion(params.missionId))) {
      this.trace('completion-suppressed-before-event', { missionId: params.missionId, planId: params.planId });
      return;
    }
    const activeMission = this.v2WorkspaceManager
      ? await this.v2WorkspaceManager.getMission(params.missionId).catch(() => null)
      : null;
    const resolvedRunId = existing?.runId || lifecycle?.runId || activeMission?.activeRunId || this.missionActiveRunIds.get(params.missionId) || undefined;
    this.emitDurableCompletion({ ...params, ...(resolvedRunId ? { runId: resolvedRunId } : {}) });
    if (this.v2Db) await this.v2Db.update(missionCompletions).set({ status: 'completed', completedAt: new Date().toISOString() })
      .where(and(
        eq(missionCompletions.missionId, params.missionId),
        eq(missionCompletions.planId, params.planId),
      ));
    this.addBoundedSetKey(this.synthesizedPlans, this.completionKey(params.missionId, params.planId));
    this.evictTerminalMissionState(params.missionId);
  }

  private async completeWithSynthesis(params: { missionId: string; planId: string; tasksCompleted: number;
    totalTasks: number; latestResult?: string }, beforePublish?: () => Promise<void>): Promise<void> {
    if (!(await this.canPublishCompletion(params.missionId))) {
      this.trace('completion-suppressed-for-terminal-mission', { missionId: params.missionId, planId: params.planId });
      return;
    }
    const existing = await this.ensureSynthesisIntent(params);
    if (existing?.status === 'completed') {
      this.synthesizedPlans.add(this.completionKey(params.missionId, params.planId));
      return;
    }
    const summary = existing?.summary || await this.synthesizePlanResult(params.missionId, params.planId, params.latestResult);
    if (!(await this.canPublishCompletion(params.missionId))) {
      this.trace('completion-suppressed-after-synthesis', { missionId: params.missionId, planId: params.planId });
      return;
    }
    await beforePublish?.();
    await this.completeDurably({ missionId: params.missionId, planId: params.planId, summary,
      tasksCompleted: params.tasksCompleted, totalTasks: params.totalTasks });
  }

  async recoverPendingCompletions(): Promise<void> {
    if (!this.v2Db) return;
    const pending = await this.v2Db.select().from(missionCompletions);
    for (const completion of pending.filter((row) => row.status !== 'completed')) {
      try {
        const mission = this.v2WorkspaceManager ? await this.v2WorkspaceManager.getMission(completion.missionId) : null;
        if (!mission) {
          this.trace('completion-recovery-skipped-for-missing-mission', {
            missionId: completion.missionId,
            planId: completion.planId,
          });
          continue;
        }
        if (mission && ['failed', 'cancelled', 'blocked'].includes(String(mission.status))) {
          this.trace('completion-recovery-skipped-for-terminal-mission', {
            missionId: completion.missionId,
            planId: completion.planId,
            status: mission.status,
          });
          continue;
        }
        if (completion.runId || completion.turnId) {
          this.setMissionLifecycle(completion.missionId, {
            runId: completion.runId || undefined,
            turnId: completion.turnId || undefined,
          });
        } else {
          const runs = await this.v2Db.select().from(missionRuns).where(and(
            eq(missionRuns.missionId, completion.missionId),
            eq(missionRuns.planId, completion.planId),
          ));
          const run = runs[0];
          if (run) this.setMissionLifecycle(completion.missionId, { runId: run.id, turnId: run.turnId || undefined });
        }
        const summary = completion.summary || await this.synthesizePlanResult(completion.missionId, completion.planId);
        if (!completion.summary) await this.v2Db.update(missionCompletions).set({ status: 'event_pending', summary })
          .where(and(
            eq(missionCompletions.missionId, completion.missionId),
            eq(missionCompletions.planId, completion.planId),
          ));
        await this.completeDurably({ missionId: completion.missionId, planId: completion.planId, summary,
          tasksCompleted: completion.tasksCompleted, totalTasks: completion.totalTasks });
      } catch (error) {
        let missionStillExists = false;
        try {
          missionStillExists = Boolean(this.v2WorkspaceManager && await this.v2WorkspaceManager.getMission(completion.missionId));
        } catch {
          missionStillExists = false;
        }
        if (missionStillExists) {
          await this.transitionMissionDiagnostic({
            missionId: completion.missionId,
            status: 'failed',
            reason: `Completion reconciliation failed for plan ${completion.planId}: ${error instanceof Error ? error.message : String(error)}`,
          });
        } else {
          this.trace('completion-recovery-diagnostic-suppressed-for-missing-mission', {
            missionId: completion.missionId,
            planId: completion.planId,
          });
        }
        this.trace('completion-recovery-deferred', {
          missionId: completion.missionId,
          planId: completion.planId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  override emitMissionFailed(params: { missionId?: string; reason: string; failedTaskId?: string | null; runId?: string }): void {
    const missionId = params.missionId || '';
    const lifecycle = this.lifecycleByMission.get(missionId);
    const runId = params.runId || lifecycle?.runId || this.missionActiveRunIds.get(missionId) || undefined;
    this.v2EventBus?.emit({ id: crypto.randomUUID(), type: 'mission_failed', missionId, ...lifecycle,
      ...(runId ? { runId } : {}),
      reason: params.reason, failedTaskId: params.failedTaskId ?? null, timestamp: new Date().toISOString() });
    this.evictTerminalMissionState(missionId);
  }

  private enqueueMission<T>(missionId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.missionQueues.get(missionId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    const tracked = next.then(() => undefined, () => undefined);
    this.missionQueues.set(missionId, tracked);
    return next.finally(() => {
      if (this.missionQueues.get(missionId) === tracked) this.missionQueues.delete(missionId);
    });
  }

  async steerActiveTurn(params: {
    missionId: string;
    targetTurnId: string;
    content: string;
    attachmentIds?: string[];
    directiveId?: string;
  }): Promise<{ boundary: 'future_tasks' | 'synthesis'; directiveId: string }> {
    return this.enqueueMission(params.missionId, async () => {
      const manager = this.v2WorkspaceManager;
      if (!manager) throw new Error('Durable orchestration is unavailable.');
      const mission = await manager.getMission(params.missionId);
      if (!mission || TERMINAL_MISSION_STATUSES.has(String(mission.status))) throw new Error('The active turn has already finished.');

      const lifecycle = this.lifecycleByMission.get(params.missionId);
      let activeDbRun: { id: string; turnId: string | null } | undefined;
      if (this.v2Db) {
        const runs = await this.v2Db
          .select({ id: missionRuns.id, turnId: missionRuns.turnId, startedAt: missionRuns.startedAt })
          .from(missionRuns)
          .where(and(eq(missionRuns.missionId, params.missionId), inArray(missionRuns.status, ['starting', 'running'])));
        runs.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));
        activeDbRun = runs.find((run) => run.turnId === params.targetTurnId) || runs[0];
      }

      if (!lifecycle?.turnId) {
        if (activeDbRun?.turnId && activeDbRun.turnId !== params.targetTurnId) {
          this.setMissionLifecycle(params.missionId, {
            turnId: activeDbRun.turnId,
            runId: activeDbRun.id,
          });
        } else {
          this.setMissionLifecycle(params.missionId, {
            turnId: params.targetTurnId,
            runId: activeDbRun?.id || mission.activeRunId || undefined,
          });
        }
      } else if (lifecycle.turnId !== params.targetTurnId) {
        if (activeDbRun?.turnId === params.targetTurnId) {
          this.setMissionLifecycle(params.missionId, {
            turnId: params.targetTurnId,
            runId: activeDbRun.id,
          });
        } else if (!this.v2Db) {
          throw new Error('The active turn changed before steering could be applied.');
        } else {
          this.setMissionLifecycle(params.missionId, {
            turnId: activeDbRun?.turnId || lifecycle.turnId,
            runId: activeDbRun?.id || lifecycle.runId || mission.activeRunId || undefined,
          });
        }
      }
      const directiveId = params.directiveId || crypto.randomUUID();
      const now = new Date().toISOString();
      const tasks = (await manager.listTasks(params.missionId)).filter((task) => task.planId === mission.planId);
      const future = tasks.filter((task) => task.status === 'planned' || task.status === 'ready');
      for (const task of future) {
        await manager.updateTask(task.id, { description: `${task.description}\n\nOrchestrator steering for the next safe boundary:\n${params.content}` });
      }
      if (this.v2Db) {
        await this.v2Db.insert(turnDirectives).values({
          id: directiveId,
          missionId: params.missionId,
          turnId: params.targetTurnId,
          targetAgentId: null,
          delivery: 'steer',
          content: params.content,
          attachmentIdsJson: JSON.stringify(params.attachmentIds ?? []),
          status: future.length > 0 ? 'applied' : 'pending',
          createdAt: now,
          appliedAt: future.length > 0 ? now : null,
        }).onConflictDoNothing();
        if (future.length > 0 && params.directiveId) {
          await this.v2Db.update(turnDirectives)
            .set({ status: 'applied', appliedAt: now })
            .where(and(eq(turnDirectives.id, directiveId), eq(turnDirectives.status, 'pending')));
        }
      }
      const pending = this.pendingSteers.get(params.missionId) || [];
      pending.push(params.content);
      this.pendingSteers.set(params.missionId, pending);
      return { boundary: future.length > 0 ? 'future_tasks' : 'synthesis', directiveId };
    });
  }

  private async consumePendingDirectives(missionId: string): Promise<string[]> {
    const inMemory = this.pendingSteers.get(missionId) || [];
    this.pendingSteers.delete(missionId);
    if (!this.v2Db) return inMemory;
    const rows = await this.v2Db.select().from(turnDirectives)
      .where(and(
        eq(turnDirectives.missionId, missionId),
        eq(turnDirectives.status, 'pending'),
        isNull(turnDirectives.targetAgentId),
      ));
    if (rows.length > 0) {
      const now = new Date().toISOString();
      await this.v2Db.update(turnDirectives)
        .set({ status: 'applied', appliedAt: now })
        .where(inArray(turnDirectives.id, rows.map((row) => row.id)));
    }
    const merged = [...inMemory];
    const seen = new Set(inMemory);
    for (const row of rows) {
      if (!seen.has(row.content)) {
        seen.add(row.content);
        merged.push(row.content);
      }
    }
    return merged;
  }

  private async loadConversationContext(missionId: string): Promise<{
    conversationContext: string;
    workspaceContext: string;
    hasPriorConversation: boolean;
    priorResearchBundle: ResearchContextBundle | null;
  }> {
    const manager = this.v2WorkspaceManager;
    const mission = manager ? await manager.getMission(missionId) : null;
    const tasks = manager ? await manager.listTasks(missionId) : [];
    const taskById = new Map(tasks.map((task) => [task.id, task]));
    const completedTurnIds = new Set<string>();
    const turnAttachments = new Map<string, ProviderAttachment[]>();
    let rows: Array<{ type: string; payload: Record<string, unknown>; taskId: string | null; createdAt: string }> = [];

    if (this.v2Db) {
      const turns = await this.v2Db.select({ id: conversationTurns.id, status: conversationTurns.status, options: conversationTurns.options })
        .from(conversationTurns).where(eq(conversationTurns.missionId, missionId));
      for (const turn of turns) if (turn.status === 'completed') completedTurnIds.add(turn.id);
      for (const turn of turns) {
        if (turn.status === 'completed' && Array.isArray(turn.options?.attachments)) turnAttachments.set(turn.id, turn.options.attachments as ProviderAttachment[]);
      }
      rows = (await this.v2Db
        .select({
          type: missionEvents.type,
          payload: missionEvents.payload,
          taskId: missionEvents.taskId,
          createdAt: missionEvents.createdAt,
        })
        .from(missionEvents)
        .where(eq(missionEvents.missionId, missionId))) as typeof rows;
      rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }

    const lines: string[] = [];
    if (mission?.description) lines.push(`User (initial): ${mission.description}`);
    const eligibleRows = rows.filter((row) => {
      if (row.type !== 'user_message') return true;
      const eventTurnId = typeof row.payload?.turnId === 'string' ? row.payload.turnId : '';
      return !eventTurnId || completedTurnIds.has(eventTurnId);
    });
    for (const row of eligibleRows.slice(-MAX_CONTEXT_EVENTS)) {
      const payload = row.payload || {};
      const task = row.taskId ? taskById.get(row.taskId) : undefined;
      const compact = (value: unknown, limit = 3_500) => String(value || '').trim().slice(0, limit);
      switch (row.type) {
        case 'user_message': {
          const content = compact(payload.content);
          if (content) lines.push(`User: ${content}`);
          if (typeof payload.turnId === 'string') {
            const files = attachmentContext(turnAttachments.get(payload.turnId));
            if (files) lines.push(files);
          }
          break;
        }
        case 'task_completed': {
          const result = compact(payload.result);
          if (result) lines.push(`${task?.assignedRole || 'Worker'} (${task?.title || row.taskId || 'task'}): ${result}`);
          break;
        }
        case 'mission_completed': {
          const summary = compact(payload.summary);
          if (summary) lines.push(`Orchestrator: ${summary}`);
          break;
        }
        case 'text_delta': {
          const content = compact(payload.content);
          if (content) lines.push(`Orchestrator: ${content}`);
          break;
        }
        case 'mission_failed': {
          const reason = compact(payload.reason);
          if (reason) lines.push(`System failure: ${reason}`);
          break;
        }
        case 'plan_generated': {
          const summary = compact(payload.summary, 1_000);
          if (summary) lines.push(`Plan: ${summary}`);
          break;
        }
        default:
          break;
      }
    }

    const priorResearchBundle = await this.getLatestResearchBundle(missionId);
    if (priorResearchBundle) {
      lines.push(`Durable prior research context (plan ${priorResearchBundle.planId}): ${JSON.stringify(priorResearchBundle)}`);
    }
    let conversationContext = lines.join('\n\n');
    if (conversationContext.length > MAX_CONTEXT_CHARS) {
      conversationContext = conversationContext.slice(conversationContext.length - MAX_CONTEXT_CHARS);
    }

    let workspaceContext = `Workspace path: ${this.v2WorkspacePath}`;
    if (mission && manager) {
      const workspace = await manager.getWorkspace(mission.workspaceId);
      if (workspace) {
        workspaceContext = [
          `Workspace: ${workspace.name}`,
          `Path: ${workspace.path}`,
          `Git repository: ${workspace.gitInitialized ? 'yes' : 'managed/non-git workspace'}`,
        ].join('\n');
      }
    }

    return {
      conversationContext,
      workspaceContext,
      hasPriorConversation: lines.length > 1 || completedTurnIds.size > 0 || Boolean(mission?.completedAt),
      priorResearchBundle,
    };
  }

  private async decideTurn(
    missionId: string,
    turnId: string,
    request: string,
    options?: StartMissionOptionsV2,
  ): Promise<{ decision: OrchestratorDecision; context: SupervisorTurnContext; hasPriorConversation: boolean; priorResearchBundle: ResearchContextBundle | null }> {
    const loaded = await this.loadConversationContext(missionId);
    let planningResources: SupervisorPlanningResources;
    try {
      planningResources = await getSupervisorPlanningResources(missionId, options?.agentProfileIds);
    } catch (error) {
      this.trace('supervisor-planning-resources-unavailable', {
        missionId,
        error: error instanceof Error ? error.message : String(error),
      });
      planningResources = { models: [], specialists: [] };
    }
    let routingDefaults = options?.routingDefaults;
    if (!routingDefaults && this.v2GetRoutingDefaults) {
      try {
        routingDefaults = await this.v2GetRoutingDefaults();
      } catch (error) {
        this.trace('routing-defaults-unavailable', {
          missionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const context: SupervisorTurnContext = {
      turnId,
      userMessage: request,
      conversationContext: loaded.conversationContext,
      workspaceContext: loaded.workspaceContext,
      explicitCommand: options?.command,
      explicitTargetRole: options?.targetRole,
      planningResources,
      routingDefaults,
      workMode: options?.workMode,
      teamLaunch: options?.teamLaunch,
      orchestrationMode: options?.orchestrationMode,
      attachments: options?.attachments,
    };
    const reusableResearchBundle = loaded.priorResearchBundle && isPriorResearchImplementationFollowUp(context)
      ? loaded.priorResearchBundle
      : null;
    // Validate configured identity outside the model fallback: a missing or
    // archived specialist must not silently become the baseline orchestrator.
    const supervisorProfiles = await this.resolveTaskProfileIds(missionId, ['orchestrator'], options?.agentProfileIds);
    const supervisorProfileId = supervisorProfiles.orchestrator || options?.agentProfileIds?.orchestrator || 'orchestrator';
    const runner = getSupervisorTurnRunner();
    if (runner) {
      try {
        const raw = await runner({
          missionId,
          turnId,
          workspacePath: loaded.workspaceContext.includes('Path:')
            ? loaded.workspaceContext.split('\n').find((line) => line.startsWith('Path:'))?.slice(5).trim() || this.v2WorkspacePath
            : this.v2WorkspacePath,
          prompt: buildSupervisorDecisionPrompt(context),
          modelCatalogId: options?.modelCatalogId,
          reasoningLevel: options?.reasoningLevel,
          agentProfileId: supervisorProfileId,
          enableCoordinationMcp: options?.workMode !== 'plan',
          phase: 'decision',
        });
        const parsed = parseSupervisorDecision(raw, turnId, planningResources);
        if (parsed) {
          return {
            decision: normalizeSupervisorDecision(parsed, context, { reusePriorResearch: Boolean(reusableResearchBundle) }),
            context,
            hasPriorConversation: loaded.hasPriorConversation,
            priorResearchBundle: reusableResearchBundle,
          };
        }
        this.trace('supervisor-invalid-json', { missionId, turnId, rawLength: raw.length });
        this.emitEvent({
          id: crypto.randomUUID(),
          type: 'agent_error',
          missionId,
          turnId,
          runId: options?.runId,
          taskId: `supervisor:${turnId}`,
          agentProfileId: supervisorProfileId,
          error: 'Orchestrator LLM returned invalid decision JSON; falling back to deterministic planning.',
          timestamp: new Date().toISOString(),
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Supervisor turn cancelled.') throw error;
        const errorMessage = String(redactSensitiveValue(error instanceof Error ? error.message : String(error)));
        this.trace('supervisor-runtime-fallback', {
          missionId,
          turnId,
          error: errorMessage,
        });
        this.emitEvent({
          id: crypto.randomUUID(),
          type: 'agent_error',
          missionId,
          turnId,
          runId: options?.runId,
          taskId: `supervisor:${turnId}`,
          agentProfileId: supervisorProfileId,
          error: `Orchestrator LLM turn failed (${errorMessage}); falling back to deterministic planning.`,
          timestamp: new Date().toISOString(),
        });
      }
    }
    return {
      decision: normalizeSupervisorDecision(fallbackSupervisorDecision(context), context, { reusePriorResearch: Boolean(reusableResearchBundle) }),
      context,
      hasPriorConversation: loaded.hasPriorConversation,
      priorResearchBundle: reusableResearchBundle,
    };
  }

  private async completeConversationalTurn(params: {
    missionId: string;
    turnId: string;
    request: string;
    response: string;
    previousPlanId?: string | null;
    hasPriorConversation: boolean;
  }): Promise<{
    missionId: string;
    planId: string;
    tasks: TaskSelect[];
    structuredPlan: StructuredPlan;
  }> {
    const manager = this.v2WorkspaceManager;
    const turnPlanId = `turn-${params.turnId}`;
    if (manager) {
      await manager.updateMission(params.missionId, {
        planId: turnPlanId,
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
    }
    await this.completeDurably({
      missionId: params.missionId,
      planId: turnPlanId,
      summary: params.response,
      tasksCompleted: 0,
      totalTasks: 0,
    });
    return {
      missionId: params.missionId,
      planId: turnPlanId,
      tasks: [],
      structuredPlan: { planId: turnPlanId, assumptions: [], questions: [], tasks: [] },
    };
  }

  private async createPlanOnlyTurn(params: {
    missionId: string;
    turnId: string;
    request: string;
    decision: OrchestratorDecision;
    previousPlanId?: string | null;
    hasPriorConversation: boolean;
    agentProfileIds?: Partial<Record<AgentRole, string>>;
    options?: StartMissionOptionsV2;
    planningResources?: SupervisorPlanningResources;
  }): Promise<{
    missionId: string;
    planId: string;
    tasks: TaskSelect[];
    structuredPlan: StructuredPlan;
  }> {
    const routingDefaults = params.options?.routingDefaults
      ?? (this.v2GetRoutingDefaults ? await Promise.resolve(this.v2GetRoutingDefaults()).catch(() => undefined) : undefined);
    const planningResources = params.planningResources
      ?? await getSupervisorPlanningResources(params.missionId, params.agentProfileIds).catch(() => undefined);
    const manager = this.v2WorkspaceManager;
    if (!manager) {
      return super.startMission(params.missionId, params.request, {
        command: 'plan',
        agentProfileIds: params.agentProfileIds,
        rawModelPlanOutput: JSON.stringify({
          tasks: decisionToTaskPlan(params.decision, {
            routingDefaults,
            planningResources,
            orchestrationMode: params.options?.orchestrationMode,
          }),
        }),
      });
    }

    const planId = crypto.randomUUID();
    this.planRequestOptions.set(planId, params.options || {});
    if (params.options?.attachments?.length) {
      this.planAttachments.set(planId, params.options.attachments);
    }
    this.trackMissionPlan(params.missionId, planId);
    const fileContext = attachmentContext(params.options?.attachments);
    const taskSpecs = decisionToTaskPlan(params.decision, {
      routingDefaults,
      planningResources,
      orchestrationMode: params.options?.orchestrationMode,
    }).map((task) => ({ ...task,
      description: [task.description, fileContext].filter(Boolean).join('\n\n'),
    }));
    const structuredPlan: StructuredPlan = {
      planId,
      assumptions: ['This is a plan-only turn. No worker is started until the user explicitly asks to execute.'],
      questions: params.decision.clarifyingQuestions || [],
      tasks: taskSpecs,
    };
    const lifecycle = this.lifecycleByMission.get(params.missionId);
    this.trace('plan-normalized', {
      missionId: params.missionId,
      turnId: params.turnId,
      runId: lifecycle?.runId,
      planId,
      action: 'plan_only',
      taskCount: taskSpecs.length,
      tasks: this.planTraceDetails(taskSpecs),
    });
    const createdTasks: TaskSelect[] = [];
    const idsByIndex = new Map<number, string>();
    const agentProfileIds = await this.resolveTaskProfileIds(params.missionId, taskSpecs.map((task) => task.role), params.agentProfileIds);

    for (let index = 0; index < taskSpecs.length; index += 1) {
      const spec = taskSpecs[index];
      const requestedProfileId = params.agentProfileIds?.[spec.role] || spec.agentProfileId;
      const taskAgentProfileId = requestedProfileId
        ? (await this.resolveTaskProfileIds(params.missionId, [spec.role], { [spec.role]: requestedProfileId }))[spec.role]
        : agentProfileIds[spec.role];
      const id = crypto.randomUUID();
      idsByIndex.set(index, id);
      this.taskPersonas.set(id, {
        displayName: spec.displayName,
        sandboxTier: spec.sandboxTier,
        planId,
      });
      const dependencies = (spec.dependsOnIndices || [])
        .map((dependencyIndex) => idsByIndex.get(dependencyIndex))
        .filter((dependencyId): dependencyId is string => Boolean(dependencyId));
      createdTasks.push(await manager.createTask({
        id,
        missionId: params.missionId,
        planId,
        title: spec.title,
        description: spec.description,
        status: 'planned',
        priority: spec.priority,
        assignedRole: spec.role,
        agentProfileId: taskAgentProfileId,
        specialty: spec.specialty,
        routePreference: spec.routePreference,
        requiredCapabilities: spec.requiredCapabilities,
        dependsOn: dependencies,
        targetDescriptor: spec.targetDescriptor,
      }));
    }

    this.trace('plan-materialized', {
      missionId: params.missionId,
      turnId: params.turnId,
      runId: lifecycle?.runId,
      planId,
      tasks: createdTasks.map((task) => this.taskTraceDetails(task)),
    });

    const mission = await manager.getMission(params.missionId);
    const builderTasks = createdTasks.filter((task) => task.assignedRole === 'builder');
    const automationPolicy = mission?.automationPolicy;
    // Older missions may lack a policy snapshot. Only autonomous is an
    // unambiguous legacy permission declaration; balanced/candidate remain
    // approval-required until a durable policy is present.
    const inferredProfile = trustProfileForExecutionMode(mission?.executionMode || 'balanced');
    const effectiveProfile = automationPolicy?.profile || inferredProfile;
    const planDecision = effectiveProfile
      ? resolveAutomationAction(effectiveProfile, 'plan', automationPolicy?.overrides)
      : 'ask';
    const explicitAutoPlan = planDecision === 'auto'
      && (effectiveProfile === 'auto' || automationPolicy?.overrides?.plan === 'auto');
    const previewOnly = params.options?.workMode === 'plan';
    const autoContinue = !previewOnly && params.options?.teamLaunch !== 'confirm' && (builderTasks.length === 0
      || explicitAutoPlan
      || (!params.decision.needsUserApproval && (planDecision === 'auto' || planDecision === 'review')));

    if (!previewOnly && builderTasks.length > 0 && planDecision === 'deny') {
      const reason = 'Mission policy denies Builder execution for this plan.';
      await this.transitionMissionDiagnostic({
        missionId: params.missionId,
        taskId: builderTasks[0]?.id,
        status: 'failed',
        reason,
      });
      throw new Error(reason);
    }

    this.planActions.set(planId, autoContinue && builderTasks.length > 0 ? 'execute' : 'plan_only');
    this.trackMissionPlan(params.missionId, planId);
    this.emitPlanGenerated({
      missionId: params.missionId,
      planId,
      taskCount: createdTasks.length,
      summary: autoContinue && builderTasks.length > 0
        ? `Prepared and started a ${createdTasks.length}-step plan under the mission automation policy.`
        : `Prepared a ${createdTasks.length}-step plan without starting execution.`,
    });

    if (!previewOnly && (builderTasks.length > 0 || params.options?.teamLaunch === 'confirm') && !autoContinue) {
      await manager.updateMission(params.missionId, {
        planId,
        status: 'waiting_for_approval',
        completedAt: null,
      });
      await this.emitApprovalRequested({
        missionId: params.missionId,
        approvalType: 'plan',
        description: `Plan with ${createdTasks.length} tasks is ready. Approve before the team starts.\n${createdTasks.map((task) => `• ${task.title} — ${task.assignedRole}`).join('\n')}`,
      });
      return { missionId: params.missionId, planId, tasks: createdTasks, structuredPlan };
    }

    if (builderTasks.length > 0 && autoContinue) {
      await manager.updateMission(params.missionId, {
        planId,
        status: 'running',
        completedAt: null,
      });
      await this.reconcileMissionPlan(params.missionId, planId);
      return { missionId: params.missionId, planId, tasks: createdTasks, structuredPlan };
    }

    await manager.updateMission(params.missionId, {
      planId,
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    await this.completeDurably({
      missionId: params.missionId,
      planId,
      summary: params.decision.response || 'Plan hazır. Hiçbir worker başlatılmadı; aynı konuşmada uygulamamı istediğinde bu bağlamdan devam edeceğim.',
      tasksCompleted: 0,
      totalTasks: createdTasks.length,
    });

    return { missionId: params.missionId, planId, tasks: createdTasks, structuredPlan };
  }

  override async startMission(
    missionId: string,
    request: string,
    options?: StartMissionOptionsV2,
  ): Promise<{
    missionId: string;
    planId: string;
    tasks: TaskSelect[];
    structuredPlan: StructuredPlan;
  }> {
    options = { ...options, ...normalizeOrchestratorRequestOptions(options || {}) };
    options.workMode = effectiveWorkMode(options.workMode, request, options.command);
    const manager = this.v2WorkspaceManager;
    if (!manager) return super.startMission(missionId, request, options);

    const initialMission = await manager.getMission(missionId);
    if (!initialMission) return super.startMission(missionId, request, options);
    const initialPlanId = initialMission.planId || null;
    const turnId = options?.turnId || crypto.randomUUID();
    // Validate a supplied run before replacing the mission's current
    // correlation. A stale request must not make later events inherit its IDs.
    await this.ensureRunIsCurrent(missionId, options?.runId);
    this.setMissionLifecycle(missionId, { turnId, runId: options?.runId });
    await this.ensureTurnUserMessage(missionId, turnId, request, initialPlanId);
    if (initialPlanId && options.workMode !== 'plan' && options.workMode !== 'research'
      && SCHEDULABLE_MISSION_STATUSES.has(String(initialMission.status))) {
      await this.reconcileMissionPlan(missionId, initialPlanId);
    }

    const existingMission = (await manager.getMission(missionId)) || initialMission;
    const previousPlanId = existingMission.planId || initialPlanId;
    const existingTasks = await manager.listTasks(missionId);
    const activePlanTasks = previousPlanId
      ? existingTasks.filter((task) => task.planId === previousPlanId)
      : existingTasks;
    const activeExecution = activePlanTasks.some((task) =>
      task.status === 'ready' || ACTIVE_TASK_STATUSES.has(String(task.status))
    );
    if (activeExecution && !TERMINAL_MISSION_STATUSES.has(String(existingMission.status))) {
      throw new Error('The current conversation turn is still executing. Finish or stop it before starting another turn.');
    }

    // Prompt-driven mode: when the prompt does not request orchestration, subagents,
    // or a multi-role team, bypass the supervisor and dispatch a single autonomous agent
    // directly to handle the entire request end-to-end.
    const shouldDirectSingleAgent = options.orchestrationMode === 'prompt_driven'
      && options.workMode !== 'plan'
      && !promptRequestsOrchestration(request, {
        workMode: options.workMode,
        command: options.command,
        targetRole: options.targetRole,
      });

    if (shouldDirectSingleAgent) {
      const wantsImplementation = options.workMode === 'execute'
        || (options.workMode !== 'research' && hasExplicitImplementationIntent({
          userMessage: request,
          explicitCommand: options.command,
          explicitTargetRole: options.targetRole,
        }));
      const singleRole: 'researcher' | 'builder' = wantsImplementation ? 'builder' : 'researcher';
      let planningResources: SupervisorPlanningResources | undefined;
      try {
        planningResources = await getSupervisorPlanningResources(missionId, options?.agentProfileIds);
      } catch {
        planningResources = undefined;
      }
      const promptRoute = planningResources?.models.length
        ? extractPromptDirectModelRoute(
            request,
            planningResources.models.map((model) => ({
              catalogId: model.catalogId,
              accountProfileId: model.accountProfileId,
              runtimeId: model.runtimeId,
              runtimeModelId: model.runtimeModelId,
              displayName: model.displayName,
              routeLabel: model.routeLabel,
              availability: 'available',
              supportedReasoning: model.supportedReasoning,
              defaultReasoning: model.defaultReasoning,
              supportedRoles: model.supportedRoles,
            })),
            singleRole,
          )
        : undefined;
      const directPlanId = crypto.randomUUID();
      const directOptions: StartMissionOptionsV2 = { ...options, directSingleAgent: true };
      this.planRequestOptions.set(directPlanId, directOptions);
      this.trackMissionPlan(missionId, directPlanId);
      const directDescription = [
        request,
        singleRole === 'researcher'
          ? 'This turn is read-only research executed by a single direct agent. Inspect the codebase, report clear findings directly, and do not modify files.'
          : 'You are executing this request directly as a single autonomous agent (no separate orchestrator or downstream reviewer/QA agents). Inspect the codebase, perform the requested work, verify your changes with relevant checks, and present a clear final answer.',
        attachmentContext(options?.attachments),
      ].filter(Boolean).join('\n\n');
      const directTaskPlan: StructuredTaskPlan[] = [
        {
          title: `${singleRole === 'researcher' ? 'Direct Researcher' : 'Direct Agent'}: ${request.slice(0, 120)}`,
          description: directDescription,
          role: singleRole,
          priority: 'high',
          requiredCapabilities: singleRole === 'researcher'
            ? ['read_file', 'grep_search', 'view_file']
            : ['write_to_file', 'replace_file_content', 'run_command'],
          dependsOnIndices: [],
          displayName: singleRole === 'researcher' ? 'Direct Researcher' : 'Direct Agent',
          sandboxTier: singleRole === 'researcher' ? 'inspect' : 'implement',
          ...(promptRoute ? { routePreference: promptRoute } : {}),
        },
      ];
      const rawModelPlanOutput = JSON.stringify({
        planId: directPlanId,
        assumptions: ['Prompt-driven direct single-agent execution: no orchestration or subagents requested in prompt.'],
        questions: [],
        tasks: directTaskPlan,
      });
      this.trace('turn-decision', {
        missionId,
        turnId,
        action: singleRole === 'researcher' ? 'delegate' : 'execute',
        directSingleAgent: true,
        delegationCount: 1,
      });
      let directResult;
      try {
        await this.ensureRunIsCurrent(missionId, options?.runId);
        directResult = await super.startMission(missionId, request, {
          ...directOptions,
          targetRole: undefined,
          command: undefined,
          rawModelPlanOutput,
        });
        await this.ensureRunIsCurrent(missionId, options?.runId);
      } catch (error) {
        await this.preserveCancelledRunFence(missionId, options?.runId);
        if (!this.isRunFenceError(error)) {
          await this.transitionMissionDiagnostic({
            missionId,
            status: 'failed',
            reason: `Direct single-agent pre-dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
        throw error;
      }
      this.planActions.set(directResult.planId, singleRole === 'researcher' ? 'delegate' : 'execute');
      this.trackMissionPlan(missionId, directResult.planId);
      return directResult;
    }

    let decision: OrchestratorDecision;
    let turnContext: SupervisorTurnContext;
    let hasPriorConversation: boolean;
    let priorResearchBundle: ResearchContextBundle | null;
    try {
      ({ decision, context: turnContext, hasPriorConversation, priorResearchBundle } = await this.decideTurn(missionId, turnId, request, options));
    } catch (error) {
      if (!this.isRunFenceError(error)) {
        await this.transitionMissionDiagnostic({
          missionId,
          status: 'failed',
          reason: `Supervisor pre-dispatch decision failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      throw error;
    }
    await this.ensureRunIsCurrent(missionId, options?.runId);
    this.trace('turn-decision', {
      missionId,
      turnId,
      action: decision.action,
      delegationCount: decision.delegations?.length || 0,
    });

    if (decision.action === 'respond' || decision.action === 'clarify') {
      const response = decision.response
        || (decision.clarifyingQuestions || []).join('\n')
        || 'Bu turn için ek execution gerekmiyor.';
      await this.ensureRunIsCurrent(missionId, options?.runId);
      return this.completeConversationalTurn({
        missionId,
        turnId,
        request,
        response,
        previousPlanId,
        hasPriorConversation,
      });
    }

    if (decision.action === 'plan_only') {
      await this.ensureRunIsCurrent(missionId, options?.runId);
      try {
        return await this.createPlanOnlyTurn({
          missionId,
          turnId,
          request,
          decision,
          previousPlanId,
          hasPriorConversation,
          agentProfileIds: options?.agentProfileIds,
          options,
          planningResources: turnContext.planningResources,
        });
      } catch (error) {
        if (!this.isRunFenceError(error)) {
          await this.transitionMissionDiagnostic({
            missionId,
            status: 'failed',
            reason: `Plan-only pre-dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
        throw error;
      }
    }

    let taskPlan: StructuredTaskPlan[];
    try {
      taskPlan = decisionToTaskPlan(decision, {
        routingDefaults: turnContext.routingDefaults,
        planningResources: turnContext.planningResources,
        orchestrationMode: options.orchestrationMode,
      }).map((task) => ({ ...task,
        description: [task.description, attachmentContext(options?.attachments),
          options?.workMode === 'research' ? 'This turn is research-only. Do not write files, install packages, execute mutating commands, or implement changes. Return findings and wait for a new user turn.' : '',
        ].filter(Boolean).join('\n\n'),
      })).map((task) => task.role === 'builder' && priorResearchBundle
        ? {
            ...task,
            description: `${task.description}\n\n${RESEARCH_CONTEXT_START}\nReuse this completed research from prior plan ${priorResearchBundle.planId}. Preserve provenance and verify conflicts/uncertainty:\n${JSON.stringify(priorResearchBundle)}\n${RESEARCH_CONTEXT_END}`,
          }
        : task);
    } catch (error) {
      await this.transitionMissionDiagnostic({
        missionId,
        status: 'failed',
        reason: `Execution plan could not be normalized before dispatch: ${error instanceof Error ? error.message : String(error)}`,
      });
      throw error;
    }
    if (options.teamLaunch === 'confirm' && decision.needsUserApproval && !taskPlan.some((task) => task.routePreference)) {
      // A team preview does not require the supervisor to invent a model-choice
      // checkpoint. The real plan approval below owns the launch decision.
      decision = { ...decision, needsUserApproval: false };
    }
    if (decision.needsUserApproval && !taskPlan.some((task) => task.routePreference)) {
      // An approval card must name a real, validated model choice. Otherwise
      // approving it would silently delegate the decision back to the scheduler.
      const available = [...new Set((turnContext.planningResources?.models || [])
        .filter((model) => taskPlan.some((task) => model.supportedRoles.includes(task.role as 'researcher' | 'builder' | 'reviewer' | 'qa')))
        .map((model) => model.displayName))].slice(0, 5);
      return this.completeConversationalTurn({
        missionId,
        turnId,
        request,
        response: available.length
          ? `Alt ajan için onaylanabilecek belirli bir model önerisi oluşmadı; henüz görev başlatmadım. Kullanılmasını istediğin modeli belirt: ${available.join(', ')}.`
          : 'Alt ajan için doğrulanmış uygun bir model bulunamadı; henüz görev başlatmadım. Bağlı hesapları ve model kataloğunu kontrol edip tekrar dene.',
        previousPlanId,
        hasPriorConversation,
      });
    }
    const normalizedPlanId = crypto.randomUUID();
    this.planRequestOptions.set(normalizedPlanId, options);
    this.trackMissionPlan(missionId, normalizedPlanId);
    const lifecycle = this.lifecycleByMission.get(missionId);
    this.trace('plan-normalized', {
      missionId,
      turnId,
      runId: lifecycle?.runId,
      planId: normalizedPlanId,
      action: decision.action,
      taskCount: taskPlan.length,
      tasks: this.planTraceDetails(taskPlan),
    });
    const rawModelPlanOutput = JSON.stringify({
      planId: normalizedPlanId,
      assumptions: [
        `Persistent Orchestrator decision: ${decision.action}.`,
        decision.response || 'Delegations were generated from the current conversation context.',
        ...(priorResearchBundle ? [`Plan lineage: reuse completed research from prior plan ${priorResearchBundle.planId} in this same-conversation follow-up.`] : []),
      ],
      questions: decision.clarifyingQuestions || [],
      tasks: taskPlan,
    });
    let result;
    try {
      await this.ensureRunIsCurrent(missionId, options?.runId);
      result = await super.startMission(missionId, request, {
        ...options,
        // V2 has already normalized explicit role/command intent into the graph.
        // Do not let legacy direct routing replace the policy-constrained DAG.
        targetRole: undefined,
        command: undefined,
        rawModelPlanOutput,
        researchContextPlanId: priorResearchBundle?.planId,
        ...(decision.needsUserApproval ? {
          preDispatchApproval: {
            type: 'worker_route' as const,
            description: [
              decision.response ? `Orchestrator note: ${decision.response}` : 'The Orchestrator found a material trade-off in the available worker model routes.',
              'Review the proposed delegation before any subagent starts:',
              ...taskPlan.map((task, index) => {
                const model = task.routePreference?.modelDisplayName || 'automatic role-compatible route';
                const route = task.routePreference?.routeLabel ? ` · ${task.routePreference.routeLabel}` : '';
                const reason = task.routePreference?.reason ? `\n   Why: ${task.routePreference.reason}` : '';
                return `${index + 1}. ${task.role.toUpperCase()} — ${task.title}\n   Proposed model: ${model}${route}${reason}`;
              }),
              'Approving confirms these model choices. If your trust mode also requires plan approval, work will wait for that decision. Rejecting stops this run.',
            ].join('\n'),
          },
        } : {}),
      });
      await this.ensureRunIsCurrent(missionId, options?.runId);
    } catch (error) {
      await this.preserveCancelledRunFence(missionId, options?.runId);
      if (!this.isRunFenceError(error)) {
        await this.transitionMissionDiagnostic({
          missionId,
          status: 'failed',
          reason: `Execution pre-dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      throw error;
    }
    this.planActions.set(result.planId, decision.action);
    this.trackMissionPlan(missionId, result.planId);
    const materializedTasks = (await manager.listTasks(missionId)).filter((task) => task.planId === result.planId);
    this.trace('plan-materialized', {
      missionId,
      turnId,
      runId: lifecycle?.runId,
      planId: result.planId,
      action: decision.action,
      tasks: (materializedTasks.length > 0 ? materializedTasks : result.tasks).map((task) => this.taskTraceDetails(task)),
    });
    return result;
  }

  private async emitQualityTaskCompleted(
    event: TaskCompleted,
    task: TaskSelect,
    wasTerminal: boolean,
    verdict = inferQualityVerdict(task.assignedRole, event.result),
  ): Promise<QualityVerdict | null> {
    if (wasTerminal || !verdict) return null;

    const lifecycle = this.lifecycleByMission.get(event.missionId);
    const correlation = {
      turnId: event.turnId || lifecycle?.turnId,
      runId: event.runId || lifecycle?.runId,
    };
    const agentInstanceId = event.agentInstanceId || task.assignedAgentId || undefined;

    if (task.assignedRole === 'reviewer') {
      await this.assertMissionActionCurrent(event.missionId, correlation.runId);
      if (this.v2WorkspaceManager) await this.v2WorkspaceManager.updateMission(event.missionId, { status: 'reviewing' });
      await this.assertMissionActionCurrent(event.missionId, correlation.runId);
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'review_completed',
        missionId: event.missionId,
        ...correlation,
        taskId: task.id,
        reviewerAgentId: agentInstanceId || 'reviewer',
        approved: verdict.passed,
        findings: verdict.summary,
        timestamp: new Date().toISOString(),
      });
      this.trace('review-completed', {
        missionId: event.missionId,
        turnId: correlation.turnId,
        runId: correlation.runId,
        planId: task.planId,
        taskId: task.id,
        agentInstanceId: agentInstanceId || null,
        approved: verdict.passed,
        verdict: verdict.reason,
      });
      return verdict;
    }

    if (task.assignedRole === 'qa') {
      await this.assertMissionActionCurrent(event.missionId, correlation.runId);
      if (this.v2WorkspaceManager) await this.v2WorkspaceManager.updateMission(event.missionId, { status: 'verifying' });
      await this.assertMissionActionCurrent(event.missionId, correlation.runId);
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'verification_completed',
        missionId: event.missionId,
        ...correlation,
        taskId: task.id,
        reviewerAgentId: agentInstanceId,
        passed: verdict.passed,
        findingCount: verdict.findingCount,
        summary: verdict.summary,
        timestamp: new Date().toISOString(),
      });
      this.trace('qa-completed', {
        missionId: event.missionId,
        turnId: correlation.turnId,
        runId: correlation.runId,
        planId: task.planId,
        taskId: task.id,
        agentInstanceId: agentInstanceId || null,
        passed: verdict.passed,
        verdict: verdict.reason,
      });
      return verdict;
    }

    return null;
  }

  private async stopAfterQualityFailure(
    event: TaskCompleted,
    task: TaskSelect,
    verdict: QualityVerdict,
  ): Promise<void> {
    if (this.v2WorkspaceManager) {
      const now = new Date().toISOString();
      // mission_failed is a terminal event. Persist the same terminal semantic
      // so the durable mission cannot remain blocked while the UI observes it
      // as failed. Rejected gate tasks retain the existing retry/revision path.
      await this.v2WorkspaceManager.updateMission(event.missionId, { status: 'failed', completedAt: now });
      const planTasks = await this.v2WorkspaceManager.listTasks(event.missionId);
      const cancelledTaskIds: string[] = [];
      for (const planTask of planTasks.filter((candidate) => candidate.planId === task.planId)) {
        if (TASK_COMPLETION_FENCE_STATUSES.has(String(planTask.status))) continue;
        await this.v2WorkspaceManager.updateTask(planTask.id, { status: 'cancelled', completedAt: now });
        cancelledTaskIds.push(planTask.id);
      }
      this.trace('quality-gate-cancelled-siblings', {
        missionId: event.missionId,
        planId: task.planId,
        taskIds: cancelledTaskIds,
      });
    }
    this.emitMissionFailed({
      missionId: event.missionId,
      runId: event.runId || this.lifecycleByMission.get(event.missionId)?.runId,
      reason: `${task.assignedRole === 'reviewer' ? 'Reviewer' : 'QA'} quality gate failed: ${verdict.summary}`,
      failedTaskId: task.id,
    });
    this.trace('quality-gate-failed', {
      missionId: event.missionId,
      turnId: event.turnId || this.lifecycleByMission.get(event.missionId)?.turnId,
      runId: event.runId || this.lifecycleByMission.get(event.missionId)?.runId,
      planId: task.planId,
      taskId: task.id,
      role: task.assignedRole,
      verdict: verdict.reason,
    });
  }

  private async resolveCompletionTask(event: TaskCompleted): Promise<TaskSelect | null> {
    const manager = this.v2WorkspaceManager;
    if (!manager) return null;

    const direct = await manager.getTask(event.taskId);
    if (direct) return direct;
    if (!event.agentInstanceId) return null;

    const missionTasks = await manager.listTasks(event.missionId);
    const correlated = missionTasks.find((task) => task.assignedAgentId === event.agentInstanceId) ?? null;
    if (correlated) {
      this.trace('corrected-task-correlation', {
        missionId: event.missionId,
        eventTaskId: event.taskId,
        canonicalTaskId: correlated.id,
        agentInstanceId: event.agentInstanceId,
      });
    }
    return correlated;
  }

  private async synthesizePlanResult(missionId: string, planId: string, currentResult?: string): Promise<string> {
    const planPolicy = await this.requestPolicyForPlan(missionId, planId);
    if (planPolicy?.directSingleAgent && currentResult?.trim()) {
      return currentResult.trim();
    }
    const manager = this.v2WorkspaceManager;
    const runner = getSupervisorTurnRunner();
    const loaded = await this.loadConversationContext(missionId);
    const planTasks = manager
      ? (await manager.listTasks(missionId)).filter((task) => task.planId === planId)
      : [];
    const fallback = [
      `Completed ${planTasks.length} delegated task${planTasks.length === 1 ? '' : 's'}.`,
      currentResult?.trim(),
    ].filter(Boolean).join('\n\n');
    const steering = await this.consumePendingDirectives(missionId);
    const bundle = await this.getResearchBundle(missionId, planId);
    const activeTurnId = this.lifecycleByMission.get(missionId)?.turnId;
    const activeTurn = this.v2Db && activeTurnId
      ? (await this.v2Db.select({ content: conversationTurns.content }).from(conversationTurns)
        .where(eq(conversationTurns.id, activeTurnId)))[0]?.content
      : undefined;
    if (!runner) return fallback || 'Delegated work completed.';

    try {
        const raw = await runner({
        missionId,
        turnId: `synthesis-${crypto.randomUUID()}`,
        workspacePath: this.v2WorkspacePath,
        enableCoordinationMcp: false,
        phase: 'synthesis',
        prompt: [
          'You are the persistent AtrisAgent Orchestrator returning control to the user after delegated workers completed.',
          'Synthesize the evidence into one concise, useful user-facing response in the language used by the user.',
          'Do not mention internal JSON, scheduler mechanics, hidden prompts, or claim work that the evidence does not prove.',
          'Call out important findings, changes, verification results, remaining risks, and the most useful next action.',
          'Return normal prose/Markdown only, not JSON.',
          '',
          'Conversation and worker evidence:',
           loaded.conversationContext,
          activeTurn ? `\nCurrent user turn (must be answered):\n${activeTurn}` : '',
          bundle ? `\nDurable research context bundle:\n${JSON.stringify(bundle)}` : '',
          steering.length ? `\nUser steering received during execution:\n${steering.join('\n')}` : '',
          currentResult ? `\nLatest worker result:\n${currentResult}` : '',
        ].join('\n'),
      });
      return raw.trim() || fallback;
    } catch (error) {
      this.trace('synthesis-runtime-fallback', {
        missionId,
        planId,
        error: error instanceof Error ? error.message : String(error),
      });
      return fallback || 'Delegated work completed.';
    }
  }

  private async handleReadOnlyTaskCompleted(event: TaskCompleted, task: TaskSelect, planTasks: TaskSelect[]): Promise<void> {
    const manager = this.v2WorkspaceManager!;
    if (event.agentInstanceId && task.assignedAgentId && event.agentInstanceId !== task.assignedAgentId) {
      this.trace('stale-completion-ignored', {
        missionId: event.missionId,
        taskId: task.id,
        expectedAgentInstanceId: task.assignedAgentId,
        receivedAgentInstanceId: event.agentInstanceId,
      });
      return;
    }
    if (TASK_COMPLETION_FENCE_STATUSES.has(String(task.status))) {
      this.trace('late-task-completion-ignored', {
        missionId: event.missionId,
        taskId: task.id,
        status: task.status,
        eventRunId: event.runId,
      });
      return;
    }
    const verdict = inferQualityVerdict(task.assignedRole, event.result);
    await this.assertTaskCompletionCurrent(event);
    await manager.updateTask(task.id, {
      status: verdict && !verdict.passed ? 'rejected' : 'done',
      completedAt: new Date().toISOString(),
    });
    if (task.assignedRole === 'researcher') {
      task.status = 'done';
      await this.refreshResearchBundle(event.missionId, task.planId, planTasks, { taskId: task.id, result: event.result || '' });
    }
    await this.assertTaskCompletionCurrent(event);
    const emittedVerdict = await this.emitQualityTaskCompleted(event, task, false, verdict);
    if (emittedVerdict && !emittedVerdict.passed) {
      await this.stopAfterQualityFailure(event, task, emittedVerdict);
      return;
    }
    const latestTasks = (await manager.listTasks(event.missionId)).filter((item) => item.planId === task.planId);
    const allTerminal = latestTasks.length > 0 && latestTasks.every((item) => TERMINAL_TASK_STATUSES.has(String(item.status)));
    if (!allTerminal) {
      await this.reconcileMissionPlanUnlocked(event.missionId, task.planId);
      return;
    }

    if (this.synthesizedPlans.has(this.completionKey(event.missionId, task.planId))) return;
    await this.assertTaskCompletionCurrent(event);
    await manager.updateMission(event.missionId, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    await this.completeWithSynthesis({
      missionId: event.missionId,
      planId: task.planId,
      latestResult: event.result,
      tasksCompleted: latestTasks.length,
      totalTasks: latestTasks.length,
    });
  }

  override async handleTaskCompleted(event: TaskCompleted): Promise<void> {
    const manager = this.v2WorkspaceManager;
    if (!manager) {
      await super.handleTaskCompleted(event);
      return;
    }

    await this.enqueueMission(event.missionId, async () => {
      const correlatedEvent = await this.correlateRunlessTerminalEvent(event);
      if (!correlatedEvent) {
        this.trace('uncorrelated-terminal-event-ignored', {
          missionId: event.missionId,
          taskId: event.taskId,
          type: event.type,
          agentInstanceId: event.agentInstanceId,
        });
        return;
      }
      event = correlatedEvent;
      const currentMission = await manager.getMission(event.missionId);
      if (!currentMission || TERMINAL_MISSION_STATUSES.has(String(currentMission.status))) {
        this.trace('terminal-mission-completion-ignored', { missionId: event.missionId, status: currentMission?.status || 'missing', taskId: event.taskId });
        return;
      }
      if (currentMission.status === 'blocked') {
        this.trace('blocked-mission-completion-ignored', { missionId: event.missionId, taskId: event.taskId });
        return;
      }
      const lifecycle = this.lifecycleByMission.get(event.missionId);
      const currentRunId = currentMission.activeRunId || lifecycle?.runId || undefined;
      if ((event.runId && this.cancelledRunIds.has(event.runId))
        || (currentRunId && this.cancelledRunIds.has(currentRunId))) {
        this.trace('cancelled-run-completion-ignored', {
          missionId: event.missionId,
          taskId: event.taskId,
          eventRunId: event.runId,
          currentRunId,
        });
        return;
      }
      if (event.runId && currentRunId && event.runId !== currentRunId) {
        this.trace('stale-run-completion-ignored', {
          missionId: event.missionId,
          taskId: event.taskId,
          eventRunId: event.runId,
          currentRunId,
        });
        return;
      }
      const task = await this.resolveCompletionTask(event);
      if (!task) {
        this.trace('completion-task-missing', {
          missionId: event.missionId,
          taskId: event.taskId,
          agentInstanceId: event.agentInstanceId,
        });
        await super.handleTaskCompleted(event);
        return;
      }

      if (TASK_COMPLETION_FENCE_STATUSES.has(String(task.status))) {
        this.trace('late-task-completion-ignored', {
          missionId: event.missionId,
          taskId: task.id,
          status: task.status,
          eventRunId: event.runId,
          currentRunId,
        });
        return;
      }

      if (currentMission?.planId && task.planId !== currentMission.planId) {
        this.trace('stale-plan-completion-ignored', { missionId: event.missionId, taskId: task.id, taskPlanId: task.planId, activePlanId: currentMission.planId });
        return;
      }

      const planTasks = (await manager.listTasks(event.missionId)).filter((item) => item.planId === task.planId);
      const hasBuilder = planTasks.some((item) => item.assignedRole === 'builder');
      const action = this.planActions.get(task.planId) || (hasBuilder ? 'execute' : 'delegate');
      if (action === 'delegate' || !hasBuilder) {
        await this.handleReadOnlyTaskCompleted(event, task, planTasks);
        return;
      }

      if (event.agentInstanceId && task.assignedAgentId && event.agentInstanceId !== task.assignedAgentId) {
        this.trace('stale-completion-ignored', {
          missionId: event.missionId,
          taskId: task.id,
          expectedAgentInstanceId: task.assignedAgentId,
          receivedAgentInstanceId: event.agentInstanceId,
        });
        return;
      }

      const canonicalEvent: TaskCompleted = task.id === event.taskId ? event : { ...event, taskId: task.id };
      const verdict = inferQualityVerdict(task.assignedRole, event.result);
      await this.assertTaskCompletionCurrent(event);
      await manager.updateTask(task.id, {
        status: verdict && !verdict.passed ? 'rejected' : 'done',
        completedAt: new Date().toISOString(),
      });
      if (task.assignedRole === 'researcher') {
        task.status = 'done';
        const inPlan = planTasks.find((item) => item.id === task.id);
        if (inPlan) inPlan.status = 'done';
        await this.refreshResearchBundle(event.missionId, task.planId, planTasks, { taskId: task.id, result: event.result || '' });
      }
      await this.assertTaskCompletionCurrent(event);
      const emittedVerdict = await this.emitQualityTaskCompleted(event, task, false, verdict);
      if (emittedVerdict) {
        this.emitTaskOutcome(event, task, emittedVerdict);
      }
      if (emittedVerdict && !emittedVerdict.passed) {
        const recovered = await this.handleQualityGateFailure(event, task, emittedVerdict, planTasks);
        if (recovered) return;
        await this.stopAfterQualityFailure(event, task, emittedVerdict);
        return;
      }
      if (task.assignedRole === 'builder') {
        await this.prepareReviewPackForBuilder(event.missionId, task.planId, task, planTasks, event.result || '');
      }
      if (task.assignedRole === 'researcher') {
        await this.reenterSupervisorAfterResearch(event.missionId, task.planId, planTasks);
      }

      let legacyError: unknown;
      const suppressLegacyReview = task.assignedRole === 'reviewer' || task.assignedRole === 'qa';
      this.deferredCompletionMissions.add(event.missionId);
      if (suppressLegacyReview) this.suppressedLegacyReviewEvents.add(event.missionId);
      try {
        await this.assertTaskCompletionCurrent(event);
        await super.handleTaskCompleted(canonicalEvent);
      } catch (error) {
        legacyError = error;
        this.trace('legacy-completion-handler-rejected', {
          missionId: event.missionId,
          taskId: task.id,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.deferredCompletionMissions.delete(event.missionId);
        if (suppressLegacyReview) this.suppressedLegacyReviewEvents.delete(event.missionId);
      }

      const latestTask = await manager.getTask(task.id);
      if (!(await this.canPublishCompletion(event.missionId))) return;
      await this.reconcileMissionPlanUnlocked(event.missionId, latestTask?.planId || task.planId || null);

      const mission = await manager.getMission(event.missionId);
      if (mission?.status === 'completed' && !this.synthesizedPlans.has(this.completionKey(event.missionId, task.planId))) {
        const deferred = this.deferredCompletions.get(event.missionId);
        this.deferredCompletions.delete(event.missionId);
        await this.completeWithSynthesis({
          missionId: event.missionId,
          planId: task.planId,
          latestResult: event.result,
          tasksCompleted: deferred?.tasksCompleted ?? planTasks.length,
          totalTasks: deferred?.totalTasks ?? planTasks.length,
        });
      }

      if (legacyError) throw legacyError;
    });
  }

  override async handleTaskFailed(event: TaskFailed): Promise<void> {
    if (!this.v2WorkspaceManager) {
      await super.handleTaskFailed(event);
      return;
    }

    await this.enqueueMission(event.missionId, async () => {
      const correlatedEvent = await this.correlateRunlessTerminalEvent(event);
      if (!correlatedEvent) {
        this.trace('uncorrelated-terminal-event-ignored', {
          missionId: event.missionId,
          taskId: event.taskId,
          type: event.type,
          agentInstanceId: event.agentInstanceId,
        });
        return;
      }
      await super.handleTaskFailed(correlatedEvent);
    });
  }

  /** Recover a watchdog-expired latest attempt whose task row is still active. */
  private async recoverExpiredTaskAttempts(missionId: string, planId?: string | null): Promise<void> {
    const manager = this.v2WorkspaceManager;
    if (!manager) return;
    const listTaskAttempts = (manager as WorkspaceManager & {
      listTaskAttempts?: (taskId: string) => Promise<Array<{
        id: string; taskId: string; missionId: string; agentInstanceId: string;
        attemptNumber: number; status: string; completedAt?: string | null; error?: string | null;
      }>>;
    }).listTaskAttempts;
    if (typeof listTaskAttempts !== 'function') return;
    const mission = await manager.getMission(missionId);
    if (!mission || TERMINAL_MISSION_STATUSES.has(String(mission.status)) || mission.status === 'blocked') return;
    if (planId && mission.planId && planId !== mission.planId) return;
    const activePlanId = mission.planId || planId || null;
    const tasks = (await manager.listTasks(missionId)).filter((task) =>
      (!activePlanId || task.planId === activePlanId) && ACTIVE_TASK_STATUSES.has(String(task.status)) && Boolean(task.assignedAgentId));
    for (const task of tasks) {
      const attempts = await listTaskAttempts.call(manager, task.id);
      const latestAttempt = [...attempts].sort((left, right) => right.attemptNumber - left.attemptNumber)[0];
      if (!latestAttempt || latestAttempt.taskId !== task.id || latestAttempt.missionId !== missionId
        || latestAttempt.status !== 'expired' || latestAttempt.agentInstanceId !== task.assignedAgentId) continue;
      const event = {
        id: `expired-recovery-${latestAttempt.id}`,
        type: 'task_failed' as const,
        missionId,
        taskId: task.id,
        agentInstanceId: latestAttempt.agentInstanceId,
        error: latestAttempt.error || 'Runtime session lease expired before completion was confirmed',
        timestamp: latestAttempt.completedAt || new Date().toISOString(),
        attemptId: latestAttempt.id,
      } as TaskFailed & { attemptId: string };
      // Seed the legacy retry counter from durable history so a gateway
      // restart cannot reset the retry budget and loop forever on expiries.
      this.seedTaskRetryCount(task.id, Math.max(0, latestAttempt.attemptNumber - 1));
      this.trace('expired-task-attempt-recovered', { missionId, taskId: task.id, attemptId: latestAttempt.id });
      await this.handleTaskFailed(event);
    }
  }

  private researchArtifactId(planId: string): string {
    return `research-context:${planId}`;
  }

  private async getResearchBundle(missionId: string, planId: string): Promise<ResearchContextBundle | null> {
    if (!this.v2Db) return null;
    const row = (await this.v2Db.select({ content: artifacts.content }).from(artifacts)
      .where(eq(artifacts.id, this.researchArtifactId(planId))))[0];
    if (!row?.content) return null;
    try {
      return JSON.parse(row.content) as ResearchContextBundle;
    } catch {
      return null;
    }
  }

  protected async getLatestResearchBundle(missionId: string): Promise<ResearchContextBundle | null> {
    if (!this.v2Db || !this.v2WorkspaceManager) return null;
    const rows = await this.v2Db.select({ content: artifacts.content, createdAt: artifacts.createdAt }).from(artifacts)
      .where(and(eq(artifacts.missionId, missionId), eq(artifacts.type, 'research')));
    const missionTasks = await this.v2WorkspaceManager.listTasks(missionId);
    const runs = await this.v2Db.select({ planId: missionRuns.planId, status: missionRuns.status }).from(missionRuns)
      .where(eq(missionRuns.missionId, missionId));
    rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const row of rows) {
      if (!row.content) continue;
      try {
        const bundle = JSON.parse(row.content) as ResearchContextBundle;
        const researchers = missionTasks.filter((task) => task.planId === bundle.planId && task.assignedRole === 'researcher');
        const runCompleted = runs.some((run) => run.planId === bundle.planId && run.status === 'completed');
        const runFailed = runs.some((run) => run.planId === bundle.planId && (run.status === 'failed' || run.status === 'cancelled'));
        if (bundle.missionId === missionId && bundle.complete === true && bundle.sources?.length
          && researchers.length > 0 && researchers.every((task) => task.status === 'done' && bundle.sourceTaskIds.includes(task.id))
          && runCompleted && !runFailed) return bundle;
      } catch {
        // Ignore malformed or incomplete artifacts and continue to the next durable bundle.
      }
    }
    return null;
  }

  private async refreshResearchBundle(
    missionId: string,
    planId: string,
    planTasks: TaskSelect[],
    completed?: { taskId: string; result: string },
  ): Promise<ResearchContextBundle | null> {
    if (!this.v2Db) return null;
    const researchers = planTasks.filter((task) => task.assignedRole === 'researcher' && task.status === 'done');
    if (researchers.length === 0 && !completed) return null;
    const existing = await this.getResearchBundle(missionId, planId);
    const byTask = new Map((existing?.sources || []).map((source) => [source.taskId, source]));
    for (const task of researchers) {
      const attempts = await this.v2Db.select().from(taskAttempts).where(eq(taskAttempts.taskId, task.id));
      const attempt = attempts.filter((item) => item.status === 'completed' && item.resultSummary)
        .sort((a, b) => b.attemptNumber - a.attemptNumber)[0];
      const completionEvents = attempt?.resultSummary ? [] : await this.v2Db.select({ payload: missionEvents.payload })
        .from(missionEvents).where(and(eq(missionEvents.taskId, task.id), eq(missionEvents.type, 'task_completed')));
      const eventResult = completionEvents.map((item) => item.payload as Record<string, unknown>)
        .map((payload) => payload.result).filter((result): result is string => typeof result === 'string').at(-1);
      const raw = completed?.taskId === task.id ? completed.result : attempt?.resultSummary || eventResult;
      if (!raw) continue;
      const result = String(redactSensitiveValue(raw)).trim().slice(0, MAX_RESEARCH_SOURCE_CHARS);
      byTask.set(task.id, {
        taskId: task.id,
        ...(attempt?.id ? { attemptId: attempt.id } : {}),
        result,
        uncertain: /\b(?:uncertain|unknown|unclear|inconclusive|may|might|possibly|not verified)\b/i.test(result),
      });
    }
    if (completed && !byTask.has(completed.taskId)) {
      const result = String(redactSensitiveValue(completed.result)).trim().slice(0, MAX_RESEARCH_SOURCE_CHARS);
      byTask.set(completed.taskId, {
        taskId: completed.taskId,
        result,
        uncertain: /\b(?:uncertain|unknown|unclear|inconclusive|may|might|possibly|not verified)\b/i.test(result),
      });
    }
    const sources = [...byTask.values()].sort((a, b) => a.taskId.localeCompare(b.taskId));
    const requiredResearchers = planTasks.filter((task) => task.assignedRole === 'researcher');
    const complete = requiredResearchers.length > 0
      && requiredResearchers.every((task) => task.status === 'done' && byTask.has(task.id));
    const positive = sources.filter((source) => /\b(?:yes|supported|exists|confirmed|verified)\b/i.test(source.result));
    const negative = sources.filter((source) => /\b(?:no|not supported|does not exist|absent|disproved)\b/i.test(source.result));
    const bundle: ResearchContextBundle = {
      version: 1,
      missionId,
      planId,
      complete,
      sourceTaskIds: sources.map((source) => source.taskId),
      sources,
      findings: sources.map((source) => source.result),
      evidence: sources.map((source) => ({ taskId: source.taskId, ...(source.attemptId ? { attemptId: source.attemptId } : {}) })),
      conflicts: positive.length && negative.length
        ? ['Research sources contain potentially conflicting positive and negative conclusions; Builder must verify before choosing.']
        : [],
      uncertainties: sources.filter((source) => source.uncertain).map((source) => `Uncertainty reported by research task ${source.taskId}.`),
      truncated: sources.some((source) => source.result.length === MAX_RESEARCH_SOURCE_CHARS),
    };
    let content = JSON.stringify(bundle);
    if (content.length > MAX_RESEARCH_BUNDLE_CHARS) {
      bundle.truncated = true;
      while (bundle.sources.length > 1 && JSON.stringify(bundle).length > MAX_RESEARCH_BUNDLE_CHARS) bundle.sources.pop();
      bundle.sourceTaskIds = bundle.sources.map((source) => source.taskId);
      bundle.findings = bundle.sources.map((source) => source.result);
      bundle.evidence = bundle.sources.map((source) => ({ taskId: source.taskId, ...(source.attemptId ? { attemptId: source.attemptId } : {}) }));
      bundle.uncertainties = bundle.sources.filter((source) => source.uncertain).map((source) => `Uncertainty reported by research task ${source.taskId}.`);
      content = JSON.stringify(bundle);
    }
    const lifecycle = this.lifecycleByMission.get(missionId);
    if (existing) {
      await this.v2Db.update(artifacts).set({ content, sizeBytes: Buffer.byteLength(content) })
        .where(eq(artifacts.id, this.researchArtifactId(planId)));
    } else {
      await this.v2Db.insert(artifacts).values({
        id: this.researchArtifactId(planId), missionId, taskId: null, runId: lifecycle?.runId || null,
        type: 'research', name: 'Research context bundle', path: null, content,
        sizeBytes: Buffer.byteLength(content), createdAt: new Date().toISOString(),
      });
    }

    const byId = new Map(planTasks.map((task) => [task.id, task]));
    const upstreamResearchers = (task: TaskSelect): Set<string> => {
      const found = new Set<string>();
      const visit = (id: string) => {
        const dependency = byId.get(id);
        if (!dependency || found.has(id)) return;
        if (dependency.assignedRole === 'researcher') found.add(id);
        for (const parent of (dependency.dependsOn as string[]) || []) visit(parent);
      };
      for (const id of (task.dependsOn as string[]) || []) visit(id);
      return found;
    };
    for (const builder of planTasks.filter((task) => task.assignedRole === 'builder' && (task.status === 'planned' || task.status === 'ready'))) {
      const upstream = upstreamResearchers(builder);
      const exactBundle = { ...bundle, sourceTaskIds: bundle.sourceTaskIds.filter((id) => upstream.has(id)), sources: bundle.sources.filter((source) => upstream.has(source.taskId)) };
      if (exactBundle.sources.length === 0) continue;
      const base = builder.description.split(RESEARCH_CONTEXT_START)[0].trimEnd();
      const description = `${base}\n\n${RESEARCH_CONTEXT_START}\nUse this exact completed upstream research context. Preserve provenance and verify conflicts/uncertainty:\n${JSON.stringify(exactBundle)}\n${RESEARCH_CONTEXT_END}`;
      if (description !== builder.description) {
        await this.v2WorkspaceManager!.updateTask(builder.id, { description });
        builder.description = description;
      }
    }
    return bundle;
  }

  protected override async applyAutomaticallyApprovedPlan(event: TaskCompleted): Promise<boolean> {
    if (!this.v2WorkspaceManager) return false;
    // Already inside the mission queue. Do not enqueue an approval recursively.
    await this.assertTaskCompletionCurrent(event);
    try {
      await this.applyApprovedChanges(event.missionId, undefined, event.result);
    } catch (error) {
      const mission = await this.v2WorkspaceManager.getMission(event.missionId);
      if (!mission || TERMINAL_MISSION_STATUSES.has(String(mission.status))
        || (event.runId && (this.cancelledRunIds.has(event.runId)
          || (mission.activeRunId && mission.activeRunId !== event.runId)))) throw error;
      await this.v2WorkspaceManager.updateMission(event.missionId, { status: 'blocked', completedAt: null });
      this.emitEvent({
        id: crypto.randomUUID(), type: 'mission_failed', missionId: event.missionId,
        runId: event.runId, turnId: event.turnId,
        reason: String(redactSensitiveValue(error instanceof Error ? error.message : String(error))),
        failedTaskId: null, timestamp: new Date().toISOString(),
      });
    }
    return true;
  }

  private async resolveCandidateRevisionForApply(candidateTask: TaskSelect): Promise<string | null> {
    const manager = this.v2WorkspaceManager as (WorkspaceManager & {
      getCandidateRevision?: (taskId: string) => Promise<string | null | undefined>;
      getWorktreeForTask?: (taskId: string) => Promise<{ path?: string | null } | null>;
      buildTaskReviewPack?: (taskId: string) => Promise<{ contentHash?: string | null } | null>;
    }) | undefined;
    if (!manager) return null;

    if (typeof manager.getCandidateRevision === 'function') {
      const rev = await manager.getCandidateRevision(candidateTask.id);
      if (typeof rev === 'string' && rev.trim()) return rev.trim();
    }

    let worktreeRecord: unknown = null;
    if (typeof manager.getWorktreeForTask === 'function') {
      try {
        worktreeRecord = await manager.getWorktreeForTask(candidateTask.id);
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
        const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], {
          cwd: worktreePath,
          windowsHide: true,
        });
        if (statusOut.trim().length > 0) {
          throw Object.assign(
            new Error(`Candidate '${candidateTask.id}' worktree has uncommitted changes and cannot be applied.`),
            { status: 409, code: 'STALE_APPROVAL_REVISION' },
          );
        }
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
          cwd: worktreePath,
          windowsHide: true,
        });
        return stdout.trim() || null;
      }

      return computeDirectoryDigestForApply(worktreePath);
    }

    const fromTask = extractRevisionFieldForApply(candidateTask);
    if (fromTask) return fromTask;

    const fromWorktree = extractRevisionFieldForApply(worktreeRecord);
    if (fromWorktree) return fromWorktree;

    if (typeof manager.buildTaskReviewPack === 'function') {
      try {
        const pack = await manager.buildTaskReviewPack(candidateTask.id);
        const fromPack = extractRevisionFieldForApply(pack);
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

  private async extractGateRevisionForApply(missionId: string, gateTask: TaskSelect): Promise<string | null> {
    const record = gateTask as Record<string, any>;
    const fromTask = extractGateRevisionFieldForApply(record)
      || extractGateRevisionFieldForApply(record.reviewPack)
      || extractGateRevisionFieldForApply(record.metadataJson)
      || extractGateRevisionFieldForApply(record.metadata);
    if (fromTask) return fromTask;

    const manager = this.v2WorkspaceManager as (WorkspaceManager & {
      listTaskAttempts?: (taskId: string) => Promise<Array<Record<string, any>>>;
      listArtifacts?: (missionId: string, options?: { taskId?: string }) => Promise<Array<Record<string, any>>>;
    }) | undefined;

    if (manager && typeof manager.listTaskAttempts === 'function') {
      try {
        const attempts = await manager.listTaskAttempts(gateTask.id);
        if (Array.isArray(attempts) && attempts.length > 0) {
          const eligible = attempts.filter((attempt) => !attempt?.status || (attempt.status !== 'failed' && attempt.status !== 'expired'));
          const latest = [...eligible].sort((a, b) => (b.attemptNumber ?? 0) - (a.attemptNumber ?? 0))[0];
          if (latest) {
            const fromAttempt = extractGateRevisionFieldForApply(latest)
              || extractGateRevisionFieldForApply(latest.reviewPack);
            if (fromAttempt) return fromAttempt;
          }
        }
      } catch {
        // Optional in lightweight test fixtures.
      }
    }

    let taskArtifacts: Array<Record<string, any>> = [];
    if (manager && typeof manager.listArtifacts === 'function') {
      try {
        taskArtifacts = await manager.listArtifacts(missionId, { taskId: gateTask.id });
      } catch {
        taskArtifacts = [];
      }
    } else if (this.v2Db) {
      try {
        taskArtifacts = await this.v2Db
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.missionId, missionId), eq(artifacts.taskId, gateTask.id)));
      } catch {
        taskArtifacts = [];
      }
    }
    for (const art of taskArtifacts) {
      const meta = art.metadataJson && typeof art.metadataJson === 'object' ? art.metadataJson as Record<string, unknown> : null;
      if (art.type !== 'review_pack' && meta?.kind !== 'review_pack') continue;
      const fromMeta = extractGateRevisionFieldForApply(meta);
      if (fromMeta) return fromMeta;
      if (typeof meta?.contentHash === 'string' && meta.contentHash.trim()) {
        return meta.contentHash.trim();
      }
    }

    return null;
  }

  private async applyApprovedChanges(
    missionId: string,
    options?: {
      operationId?: string;
      idempotencyKey?: string;
      candidateId?: string;
      expectedRevision?: string;
      selectedCandidateId?: string;
    },
    directAgentResult?: string,
  ): Promise<void> {
    const manager = this.v2WorkspaceManager;
    const applyTaskChanges = this.v2ApplyTaskChanges;
    if (!manager || (!applyTaskChanges && !this.v2ExecuteApplyVerificationOperation)) {
      throw new Error('No deterministic apply coordinator is configured.');
    }

    const lifecycle = this.lifecycleByMission.get(missionId);
    const mission = await this.assertMissionActionCurrent(missionId, lifecycle?.runId);
    const runId = lifecycle?.runId || mission.activeRunId || undefined;
    if (!mission.planId) throw new Error('Changes cannot be applied without an active plan.');

    const tasks = (await manager.listTasks(missionId)).filter((task) => task.planId === mission.planId);
    const resumingVerification = mission.status === 'verifying';
    const hasCandidateBinding = Boolean(options?.candidateId || options?.expectedRevision);
    const directExecution = await this.isDirectExecutionPlan(missionId, mission.planId);

    let targetBuilderTasks: TaskSelect[];
    let boundCandidateId = '';
    let boundExpectedRevision = '';
    if (hasCandidateBinding) {
      boundCandidateId = typeof options?.candidateId === 'string' ? options.candidateId.trim() : '';
      boundExpectedRevision = typeof options?.expectedRevision === 'string' ? options.expectedRevision.trim() : '';
      if (!boundCandidateId || !boundExpectedRevision) {
        throw Object.assign(
          new Error('Candidate-bound apply approval requires both candidateId and expectedRevision.'),
          { status: 409, code: 'STALE_APPROVAL_REVISION' },
        );
      }
      if (options?.selectedCandidateId && options.selectedCandidateId.trim() && options.selectedCandidateId.trim() !== boundCandidateId) {
        throw Object.assign(
          new Error(`Apply approval is bound to candidate '${boundCandidateId}', not '${options.selectedCandidateId.trim()}'.`),
          { status: 409, code: 'STALE_APPROVAL_REVISION' },
        );
      }
      const candidateTask = tasks.find((task) => task.id === boundCandidateId);
      if (!candidateTask || (candidateTask.assignedRole && candidateTask.assignedRole !== 'builder')) {
        throw Object.assign(
          new Error(`Approved candidate '${boundCandidateId}' was not found in active plan '${mission.planId}'.`),
          { status: 409, code: 'STALE_APPROVAL_REVISION' },
        );
      }
      if (candidateTask.status !== 'done') {
        throw Object.assign(
          new Error(`Approved candidate '${boundCandidateId}' has status '${candidateTask.status}' and cannot be applied.`),
          { status: 409, code: 'STALE_APPROVAL_REVISION' },
        );
      }

      if (!resumingVerification) {
        let currentRevision: string | null = null;
        try {
          currentRevision = await this.resolveCandidateRevisionForApply(candidateTask);
        } catch (error: any) {
          throw Object.assign(
            new Error(error?.message || `Candidate '${boundCandidateId}' worktree could not be verified at revision '${boundExpectedRevision}'.`),
            { status: 409, code: 'STALE_APPROVAL_REVISION' },
          );
        }
        if (!currentRevision || currentRevision !== boundExpectedRevision) {
          throw Object.assign(
            new Error(
              `Approval for candidate '${boundCandidateId}' is stale: expected revision '${boundExpectedRevision}', current revision is '${currentRevision ?? 'unavailable'}'.`,
            ),
            { status: 409, code: 'STALE_APPROVAL_REVISION' },
          );
        }
      }

      const downstream = this.findDownstreamLaneTasks(candidateTask.id, tasks);
      const candidateReviewers = downstream.filter((task) => task.assignedRole === 'reviewer');
      const candidateQas = downstream.filter((task) => task.assignedRole === 'qa');
      if (candidateReviewers.length === 0 || !candidateReviewers.every((task) => task.status === 'done')
        || candidateQas.length === 0 || !candidateQas.every((task) => task.status === 'done')) {
        throw Object.assign(
          new Error('Reviewer and configured QA quality gates must pass before apply.'),
          { status: 409, code: 'QUALITY_GATE_INCOMPLETE' },
        );
      }
      for (const gateTask of [...candidateReviewers, ...candidateQas]) {
        const gateRevision = await this.extractGateRevisionForApply(missionId, gateTask);
        if (!gateRevision || gateRevision !== boundExpectedRevision) {
          throw Object.assign(
            new Error(
              `Quality gate incomplete: ${gateTask.assignedRole} task '${gateTask.id}' lacks authoritative revision evidence matching '${boundExpectedRevision}' (got '${gateRevision ?? 'unavailable'}').`,
            ),
            { status: 409, code: 'QUALITY_GATE_INCOMPLETE' },
          );
        }
      }

      targetBuilderTasks = [candidateTask];
    } else {
      const incomplete = tasks.filter((task) => task.status !== 'done');
      if (incomplete.length > 0) throw new Error('Changes cannot be applied while mission tasks are incomplete.');
      const hasReviewerTask = tasks.some((task) => task.assignedRole === 'reviewer');
      const reviewerDone = hasReviewerTask
        ? tasks.some((task) => task.assignedRole === 'reviewer' && task.status === 'done')
        : directExecution;
      const qaTasks = tasks.filter((task) => task.assignedRole === 'qa');
      if (!reviewerDone || !qaTasks.every((task) => task.status === 'done')) {
        throw new Error('Reviewer and configured QA quality gates must pass before apply.');
      }
      targetBuilderTasks = tasks.filter((item) => item.assignedRole === 'builder' && item.status === 'done');
    }

    const builderTaskIds = targetBuilderTasks.map((item) => item.id);
    let operationVerification;
    if (this.v2ExecuteApplyVerificationOperation) {
      if (!resumingVerification) await manager.updateMission(missionId, { status: 'applying' });
      operationVerification = await this.v2ExecuteApplyVerificationOperation({
        missionId,
        planId: mission.planId,
        runId,
        builderTaskIds,
        ...(hasCandidateBinding ? {
          candidateId: boundCandidateId,
          expectedRevision: boundExpectedRevision,
          allowAutoCommit: false,
        } : {}),
      } as any);
      await this.assertMissionActionCurrent(missionId, runId);
      const actualApplied = Array.isArray(operationVerification?.appliedTaskIds) ? operationVerification.appliedTaskIds : [];
      const exactMatch = actualApplied.length === builderTaskIds.length
        && builderTaskIds.every((id, idx) => actualApplied[idx] === id)
        && (!hasCandidateBinding || actualApplied.includes(boundCandidateId));
      if (!exactMatch) {
        await manager.updateMission(missionId, { status: 'blocked', completedAt: null });
        throw new Error(
          `Apply verification operation '${operationVerification?.operationId || 'unknown'}' applied tasks [${actualApplied.join(', ')}] instead of expected [${builderTaskIds.join(', ')}].`,
        );
      }
      for (const taskId of operationVerification.appliedTaskIds) this.emitEvent({
        id: `changes-applied:${operationVerification.operationId}:${taskId}`,
        type: 'changes_applied', missionId, taskId, filesChanged: 0, checkpointId: '', timestamp: new Date().toISOString(),
      });
    } else {
    if (!resumingVerification) await manager.updateMission(missionId, { status: 'applying' });
    for (const task of resumingVerification ? [] : targetBuilderTasks) {
      await this.assertMissionActionCurrent(missionId, runId);
      const operation = {
        ...this.applyOperationForTask(missionId, mission.planId, task.id, options),
        ...(hasCandidateBinding ? {
          expectedRevision: boundExpectedRevision,
          allowAutoCommit: false,
        } : {}),
      };
      const result = await applyTaskChanges!(task.id, operation);
      await this.assertMissionActionCurrent(missionId, runId);
      if (!result.success) {
        await manager.updateMission(missionId, { status: 'blocked' });
        throw new Error(result.output || `Applying task ${task.id} failed.`);
      }
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'changes_applied',
        missionId,
        taskId: task.id,
        filesChanged: result.filesChanged || 0,
        checkpointId: result.checkpointId || '',
        timestamp: new Date().toISOString(),
      });
    }
    }

    await this.assertMissionActionCurrent(missionId, runId);
    await manager.updateMission(missionId, { status: 'verifying' });
    const verificationTaskId = `post-apply:${mission.planId}`;
    this.emitEvent({
      id: crypto.randomUUID(), type: 'verification_started', missionId, ...lifecycle,
      taskId: verificationTaskId, timestamp: new Date().toISOString(),
    });
    if (!operationVerification && !this.v2PostApplyVerification) {
      this.trace('post-apply-verification-pending', { missionId, planId: mission.planId, runId, builderTaskIds });
      return;
    }
    let verification: PostApplyVerificationResult | undefined = operationVerification;
    try {
      verification ||= await this.v2PostApplyVerification!({ missionId, planId: mission.planId, runId, builderTaskIds });
    } catch (error) {
      await manager.updateMission(missionId, { status: 'blocked', completedAt: null });
      throw error;
    }
    if (!verification) throw new Error('Post-apply verification did not return a result.');
    await this.assertMissionActionCurrent(missionId, runId);
    const summary = typeof verification.summary === 'string'
      ? String(redactSensitiveValue(verification.summary)).slice(0, MAX_QUALITY_SUMMARY_CHARS)
      : '';
    const evidenceItems = Array.isArray(verification.evidence)
      ? verification.evidence.filter((item: unknown): item is string => typeof item === 'string' && Boolean(item.trim()))
      : [];
    const evidence = evidenceItems.map((item: string) => String(redactSensitiveValue(item))).join('\n').slice(0, MAX_QUALITY_SUMMARY_CHARS);
    const verificationSummary = [summary, evidence].filter(Boolean).join('\n');
    this.emitEvent({
      id: crypto.randomUUID(), type: 'verification_completed', missionId, ...lifecycle,
      taskId: verificationTaskId, passed: verification.passed,
      findingCount: verification.passed ? 0 : 1, summary: verificationSummary,
      timestamp: new Date().toISOString(),
    });
    if (verification.passed !== true || !summary || evidenceItems.length === 0) {
      await manager.updateMission(missionId, { status: 'blocked', completedAt: null });
      throw new Error(verificationSummary || 'Post-apply verification failed or returned no evidence.');
    }
    const planPolicy = await this.requestPolicyForPlan(missionId, mission.planId);
    const completionResult = planPolicy?.directSingleAgent && directAgentResult?.trim()
      ? directAgentResult.trim()
      : `Post-apply verification passed against the base workspace.\n${verificationSummary}`;
    await this.completeWithSynthesis({
      missionId,
      planId: mission.planId,
      tasksCompleted: tasks.length,
      totalTasks: tasks.length,
      latestResult: completionResult,
    }, async () => {
      await this.assertMissionActionCurrent(missionId, runId);
      await manager.updateMission(missionId, { status: 'completed', completedAt: new Date().toISOString() });
    });
  }

  async retryPostApplyVerification(missionId: string): Promise<void> {
    const manager = this.v2WorkspaceManager;
    if (!manager) throw new Error('No workspace manager is configured.');
    await this.enqueueMission(missionId, async () => {
      const mission = await manager.getMission(missionId);
      if (!mission || !mission.planId) throw new Error('Mission with an active plan was not found.');
      if (mission.status === 'completed') return;
      if (mission.status !== 'blocked' && mission.status !== 'verifying') {
        throw new Error('Mission is not waiting for post-apply verification.');
      }
      await manager.updateMission(missionId, { status: 'verifying', completedAt: null });
      await this.applyApprovedChanges(missionId);
    });
  }

  override async handleApprovalDecision(
    missionId: string,
    approvalType: string,
    approved: boolean,
    options?: {
      selectedCandidateId?: string;
      reason?: string;
      operationId?: string;
      idempotencyKey?: string;
      expectedPlanId?: string;
      expectedRunId?: string;
      candidateId?: string;
      expectedRevision?: string;
    },
  ): Promise<void> {
    const currentMission = await this.v2WorkspaceManager?.getMission(missionId);
    if ((options?.expectedPlanId && options.expectedPlanId !== currentMission?.planId)
      || (options?.expectedRunId && options.expectedRunId !== currentMission?.activeRunId)) {
      if (approvalType === 'apply' && (options?.candidateId || options?.expectedRevision)) {
        throw Object.assign(
          new Error('The apply approval no longer belongs to the current plan/run.'),
          { status: 409, code: 'STALE_APPROVAL_REVISION' },
        );
      }
      throw new Error('The approval no longer belongs to the current plan/run.');
    }
    const requestPolicy = currentMission?.planId ? await this.requestPolicyForPlan(missionId, currentMission.planId) : undefined;
    if (approved && requestPolicy?.workMode === 'plan') throw new Error('Plan work mode cannot be approved into execution. Start a new execute or research turn.');
    if (approved && approvalType === 'apply' && requestPolicy?.workMode === 'research') throw new Error('Research work mode cannot apply changes.');
    if (approvalType === 'worker_route' && approved) {
      const mission = await this.v2WorkspaceManager?.getMission(missionId);
      if (!mission || mission.status !== 'waiting_for_approval' || !mission.planId) {
        throw new Error('The model selection is no longer awaiting approval. Refresh the conversation.');
      }
      const policy = mission.automationPolicy;
      const planDecision = policy
        ? resolveAutomationAction(policy.profile, 'plan', policy.overrides)
        : null;
      if (planDecision === 'deny') throw new Error('Mission policy denies plan execution.');
      const planAutoApproved = requestPolicy?.teamLaunch === 'confirm' ? false : planDecision
        ? planDecision === 'auto' || planDecision === 'review'
        : await new PolicyEngine(mission.executionMode).requestApproval('plan', 'Approve the selected worker plan');
      if (!planAutoApproved) {
        const tasks = (await this.v2WorkspaceManager!.listTasks(missionId)).filter((task) => task.planId === mission.planId);
        await this.emitApprovalRequested({
          missionId,
          approvalType: 'plan',
          description: `Approve execution of ${tasks.length} planned task(s) after reviewing the subagent model selection.\n${tasks.map((task) => `• ${task.title} — ${task.assignedRole || 'worker'}; model: ${task.routePreference?.modelDisplayName || 'compatible model selected at dispatch'}`).join('\n')}`,
        });
        return;
      }
    }
    if (approvalType === 'plan' && approved) {
      const mission = await this.v2WorkspaceManager?.getMission(missionId);
      if (mission?.planId && this.planActions.get(mission.planId) === 'plan_only') {
        // A plan-only turn becomes a normal execution turn only after the
        // existing Chat approval gate is accepted. Without this transition,
        // later completion reconciliation still treats the approved plan as a
        // read-only preview.
        this.planActions.set(mission.planId, 'execute');
      }
    }

    if (approvalType !== 'apply' || !approved) {
      await super.handleApprovalDecision(missionId, approvalType, approved, options);
      return;
    }

    await this.enqueueMission(missionId, () => this.applyApprovedChanges(missionId, options));
  }

  protected override async isDirectExecutionPlan(missionId: string, planId: string | null | undefined): Promise<boolean> {
    const policy = await this.requestPolicyForPlan(missionId, planId);
    return Boolean(policy?.directSingleAgent);
  }

  private findUpstreamBuilderForQualityTask(
    qualityTask: TaskSelect,
    planTasks: TaskSelect[],
  ): TaskSelect | null {
    const byId = new Map(planTasks.map((item) => [item.id, item]));
    const visited = new Set<string>();
    const queue = [...((qualityTask.dependsOn as string[] | undefined) || [])];
    while (queue.length > 0) {
      const depId = queue.shift()!;
      if (visited.has(depId)) continue;
      visited.add(depId);
      const dep = byId.get(depId);
      if (!dep) continue;
      if (dep.assignedRole === 'builder') return dep;
      for (const parentId of (dep.dependsOn as string[] | undefined) || []) {
        queue.push(parentId);
      }
    }
    return null;
  }

  private findDownstreamLaneTasks(rootTaskId: string, planTasks: TaskSelect[]): TaskSelect[] {
    const downstream = new Set<string>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const candidate of planTasks) {
        if (downstream.has(candidate.id) || candidate.id === rootTaskId) continue;
        const deps = (candidate.dependsOn as string[] | undefined) || [];
        if (deps.includes(rootTaskId) || deps.some((dep) => downstream.has(dep))) {
          downstream.add(candidate.id);
          changed = true;
        }
      }
    }
    return planTasks.filter((task) => downstream.has(task.id));
  }

  private async prepareReviewPackForBuilder(
    missionId: string,
    planId: string,
    builderTask: TaskSelect,
    planTasks: TaskSelect[],
    builderSummary: string,
  ): Promise<string | null> {
    const manager = this.v2WorkspaceManager as (WorkspaceManager & {
      buildTaskReviewPack?: (taskId: string) => Promise<{
        taskId: string;
        worktreePath: string | null;
        changedFiles: Array<{ path: string; status: string; additions?: number; deletions?: number }>;
        diffStat: string | { summary?: string; filesChanged?: number; additions?: number; deletions?: number };
        unifiedDiff: string;
        contentHash: string;
      } | null>;
      createArtifact?: (input: {
        missionId: string;
        taskId?: string | null;
        runId?: string | null;
        agentInstanceId?: string | null;
        type: any;
        name: string;
        path?: string | null;
        content?: string | null;
        contentHash?: string | null;
        metadataJson?: Record<string, unknown> | null;
      }) => Promise<{ id: string }>;
    }) | undefined;
    if (!manager) return null;

    let pack: {
      taskId: string;
      worktreePath: string | null;
      changedFiles: Array<{ path: string; status: string; additions?: number; deletions?: number }>;
      diffStat: string | { summary?: string; filesChanged?: number; additions?: number; deletions?: number };
      unifiedDiff: string;
      contentHash: string;
    } | null = null;
    try {
      if (typeof manager.buildTaskReviewPack === 'function') {
        pack = await manager.buildTaskReviewPack(builderTask.id);
      }
    } catch (error) {
      this.trace('review-pack-build-failed', {
        missionId,
        taskId: builderTask.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!pack) return null;

    this.builderReviewPackHashes.set(builderTask.id, pack.contentHash);
    const lifecycle = this.lifecycleByMission.get(missionId);
    let artifactId: string | undefined;
    try {
      if (typeof manager.createArtifact === 'function') {
        const artifact = await manager.createArtifact({
          missionId,
          taskId: builderTask.id,
          runId: lifecycle?.runId || null,
          agentInstanceId: builderTask.assignedAgentId || null,
          type: 'diff',
          name: `Review Pack: ${builderTask.title.slice(0, 80)}`,
          path: pack.worktreePath,
          content: JSON.stringify({
            taskId: pack.taskId,
            contentHash: pack.contentHash,
            changedFiles: pack.changedFiles,
            diffStat: pack.diffStat,
            unifiedDiff: pack.unifiedDiff.slice(0, 24_000),
            builderSummary: String(redactSensitiveValue(builderSummary)).slice(0, 3_000),
          }),
          contentHash: pack.contentHash,
          metadataJson: {
            kind: 'review_pack',
            changedFileCount: pack.changedFiles.length,
            contentHash: pack.contentHash,
          },
        });
        artifactId = artifact.id;
      }
    } catch (error) {
      this.trace('review-pack-persist-failed', {
        missionId,
        taskId: builderTask.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const diffStatText = typeof pack.diffStat === 'string'
      ? pack.diffStat
      : pack.diffStat?.summary || `${pack.diffStat?.filesChanged ?? pack.changedFiles.length} file(s), +${pack.diffStat?.additions ?? 0}/-${pack.diffStat?.deletions ?? 0}`;
    const packBlock = [
      REVIEW_PACK_START,
      `Pre-computed trusted Review Pack for Builder task "${builderTask.title}" (${builderTask.id}):`,
      `Content hash: ${pack.contentHash}${artifactId ? ` | Artifact ID: ${artifactId}` : ''}`,
      `Changed files (${pack.changedFiles.length}):`,
      ...pack.changedFiles.slice(0, 40).map((file) => `- [${file.status}] ${file.path}`),
      diffStatText ? `\nDiff stat:\n${diffStatText.slice(0, 2_000)}` : '',
      pack.unifiedDiff ? `\nUnified diff preview:\n${pack.unifiedDiff.slice(0, 12_000)}` : '',
      '\nYou can inspect full diffs and files via read-only Atris MCP tools (`task_get_changed_files`, `task_get_diff`, `artifact_read`) without shelling out to git.',
      REVIEW_PACK_END,
    ].filter(Boolean).join('\n');

    const downstream = this.findDownstreamLaneTasks(builderTask.id, planTasks)
      .filter((candidate) => (candidate.assignedRole === 'reviewer' || candidate.assignedRole === 'qa')
        && (candidate.status === 'planned' || candidate.status === 'ready'));
    for (const qualityTask of downstream) {
      const base = qualityTask.description.split(REVIEW_PACK_START)[0].trimEnd();
      const updatedDescription = `${base}\n\n${packBlock}`;
      if (updatedDescription !== qualityTask.description) {
        await manager.updateTask(qualityTask.id, { description: updatedDescription });
        qualityTask.description = updatedDescription;
      }
    }
    this.emitSupervisorDecision({
      missionId,
      kind: 'plan',
      summary: `Prepared Review Pack (${pack.changedFiles.length} changed file(s), hash ${pack.contentHash.slice(0, 8)}) for ${downstream.length} verification task(s).`,
      affectedTaskIds: [builderTask.id, ...downstream.map((t) => t.id)],
      ...(artifactId ? { artifactIds: [artifactId] } : {}),
    });
    return packBlock;
  }

  private async handleQualityGateFailure(
    event: TaskCompleted,
    task: TaskSelect,
    verdict: QualityVerdict,
    planTasks: TaskSelect[],
  ): Promise<boolean> {
    const manager = this.v2WorkspaceManager;
    if (!manager) return false;
    const upstreamBuilder = this.findUpstreamBuilderForQualityTask(task, planTasks);

    // 1. Environment / tooling / sandbox policy block: NEVER treat as a code defect.
    if (verdict.envBlocked) {
      const retries = this.qualityEnvRetryCounts.get(task.id) ?? 0;
      if (retries < this.maxEnvRecoveryRetries) {
        this.qualityEnvRetryCounts.set(task.id, retries + 1);
        const packBlock = upstreamBuilder
          ? await this.prepareReviewPackForBuilder(event.missionId, task.planId, upstreamBuilder, planTasks, '')
          : null;
        const recoveryNotice = [
          '[ATRIS_ENV_RECOVERY]',
          `Previous attempt was blocked by environment/sandbox policy (${verdict.summary}).`,
          'Do NOT shell out to git if blocked. Inspect the pre-computed Review Pack below or use Atris read-only MCP tools (`task_get_changed_files`, `task_get_diff`, `artifact_read`).',
          'If evidence is still genuinely inaccessible, return verdict "blocked_by_env" rather than "fail".',
        ].join('\n');
        const base = task.description.split('[ATRIS_ENV_RECOVERY]')[0].trimEnd();
        const nextDesc = [base, recoveryNotice, packBlock && !base.includes(REVIEW_PACK_START) ? packBlock : '']
          .filter(Boolean)
          .join('\n\n');
        await manager.updateTask(task.id, {
          status: 'planned',
          description: nextDesc,
          assignedAgentId: null,
          completedAt: null,
        });
        await manager.updateMission(event.missionId, { status: 'running', completedAt: null });
        this.emitSupervisorDecision({
          missionId: event.missionId,
          kind: 'recover_env',
          summary: `${task.assignedRole === 'qa' ? 'QA' : 'Reviewer'} hit a sandbox/policy block; retrying once with trusted Review Pack evidence.`,
          affectedTaskIds: [task.id, ...(upstreamBuilder ? [upstreamBuilder.id] : [])],
        });
        await this.reconcileMissionPlanUnlocked(event.missionId, task.planId);
        return true;
      }

      // Env retries exhausted: isolate this lane instead of cancelling unrelated sibling lanes.
      const laneDownstream = this.findDownstreamLaneTasks(task.id, planTasks);
      const laneIds = new Set([task.id, ...laneDownstream.map((t) => t.id)]);
      const hasIndependentActiveLanes = planTasks.some((candidate) =>
        !laneIds.has(candidate.id)
        && ['planned', 'ready', 'claimed', 'running', 'review', 'revision_requested'].includes(String(candidate.status)));
      await manager.updateTask(task.id, { status: 'blocked', completedAt: null });
      this.emitSupervisorDecision({
        missionId: event.missionId,
        kind: 'escalate',
        summary: `${task.assignedRole === 'qa' ? 'QA' : 'Reviewer'} remains blocked by environment policy after ${retries} recovery retry; isolated lane without cancelling independent work.`,
        affectedTaskIds: [...laneIds],
      });
      if (hasIndependentActiveLanes) {
        await this.reconcileMissionPlanUnlocked(event.missionId, task.planId);
        return true;
      }
      return false;
    }

    // 2. Real code/test defect: trigger bounded per-lane Builder revision in the same worktree.
    if (upstreamBuilder) {
      const currentRevisions = this.builderRevisionCounts.get(upstreamBuilder.id) ?? 0;
      if (currentRevisions < this.maxBuilderRevisions) {
        const nextRound = currentRevisions + 1;
        this.builderRevisionCounts.set(upstreamBuilder.id, nextRound);
        this.builderReviewPackHashes.delete(upstreamBuilder.id);

        const findingsText = verdict.findings.length
          ? verdict.findings.map((finding, idx) => `${idx + 1}. ${finding}`).join('\n')
          : verdict.summary;
        const revisionBrief = [
          REVISION_ROUND_START,
          `Revision Round #${nextRound}/${this.maxBuilderRevisions} requested by ${task.assignedRole === 'qa' ? 'QA' : 'Reviewer'} (${task.title}):`,
          `Summary: ${verdict.summary}`,
          `Unresolved findings to fix in your existing worktree:\n${findingsText}`,
          'Fix every blocking finding cleanly, re-run relevant verification checks, and report exact evidence.',
          REVISION_ROUND_END,
        ].join('\n');

        const builderBase = upstreamBuilder.description.split(REVISION_ROUND_START)[0].trimEnd();
        await manager.updateTask(upstreamBuilder.id, {
          status: 'ready',
          description: `${builderBase}\n\n${revisionBrief}`,
          assignedAgentId: null,
          completedAt: null,
        });

        // Reset ONLY this builder lane's downstream quality tasks back to 'planned' (stale review invalidated).
        const laneDownstream = this.findDownstreamLaneTasks(upstreamBuilder.id, planTasks);
        for (const depTask of laneDownstream) {
          if (depTask.assignedRole === 'reviewer' || depTask.assignedRole === 'qa') {
            await manager.updateTask(depTask.id, {
              status: 'planned',
              assignedAgentId: null,
              completedAt: null,
            });
          }
        }
        await manager.updateMission(event.missionId, { status: 'revising', completedAt: null });

        const lifecycle = this.lifecycleByMission.get(event.missionId);
        this.emitEvent({
          id: crypto.randomUUID(),
          type: 'revision_requested',
          missionId: event.missionId,
          turnId: event.turnId || lifecycle?.turnId,
          runId: event.runId || lifecycle?.runId,
          taskId: upstreamBuilder.id,
          reason: verdict.summary,
          builderAgentId: upstreamBuilder.assignedAgentId || upstreamBuilder.id,
          timestamp: new Date().toISOString(),
        });
        this.emitSupervisorDecision({
          missionId: event.missionId,
          kind: 'revise',
          summary: `${task.assignedRole === 'qa' ? 'QA' : 'Reviewer'} found issues (${verdict.findingCount}); starting Builder revision round #${nextRound}/${this.maxBuilderRevisions} in the same worktree.`,
          affectedTaskIds: [upstreamBuilder.id, task.id],
        });
        await this.reconcileMissionPlanUnlocked(event.missionId, task.planId);
        return true;
      }
    }

    // 3. Revision budget exhausted or unlinked quality gate: isolate ONLY when
    // this task belongs to a specific Builder lane AND another independent Builder
    // lane is still actively progressing in the same plan.
    if (upstreamBuilder) {
      const laneDownstream = this.findDownstreamLaneTasks(upstreamBuilder.id, planTasks);
      const laneIds = new Set([upstreamBuilder.id, task.id, ...laneDownstream.map((t) => t.id)]);
      const hasOtherBuilderLane = planTasks.some((candidate) =>
        !laneIds.has(candidate.id)
        && candidate.assignedRole === 'builder');
      const hasIndependentActiveLanes = hasOtherBuilderLane && planTasks.some((candidate) =>
        !laneIds.has(candidate.id)
        && ['planned', 'ready', 'claimed', 'running', 'review', 'revision_requested'].includes(String(candidate.status)));
      if (hasIndependentActiveLanes) {
        const now = new Date().toISOString();
        for (const depTask of laneDownstream) {
          if (depTask.id === task.id || TASK_COMPLETION_FENCE_STATUSES.has(String(depTask.status))) continue;
          await manager.updateTask(depTask.id, { status: 'cancelled', completedAt: now });
        }
        this.emitSupervisorDecision({
          missionId: event.missionId,
          kind: 'escalate',
          summary: `Lane quality gate failed after exhausting revisions (${verdict.summary}); cancelling only this lane while independent sibling lanes continue.`,
          affectedTaskIds: [...laneIds],
        });
        await this.reconcileMissionPlanUnlocked(event.missionId, task.planId);
        return true;
      }
    }

    return false;
  }

  private async reenterSupervisorAfterResearch(
    missionId: string,
    planId: string,
    planTasks: TaskSelect[],
  ): Promise<void> {
    const manager = this.v2WorkspaceManager;
    const runner = getSupervisorTurnRunner();
    if (!manager || !runner || this.maxSupervisorReentries <= 0) return;

    const currentReentries = this.planReentryCounts.get(planId) ?? 0;
    if (currentReentries >= this.maxSupervisorReentries) return;

    const freshTasks = (await manager.listTasks(missionId)).filter((t) => t.planId === planId);
    const activeTasks = freshTasks.length > 0 ? freshTasks : planTasks;

    const plannedBuilders = activeTasks.filter((candidate) =>
      candidate.assignedRole === 'builder' && candidate.status === 'planned');
    if (plannedBuilders.length === 0) return;

    const byId = new Map(activeTasks.map((t) => [t.id, t]));
    const readyBuilders = plannedBuilders.filter((builder) => {
      const deps = (builder.dependsOn as string[] | undefined) || [];
      if (deps.length === 0) return false;
      const depTasks = deps.map((id) => byId.get(id)).filter((t): t is TaskSelect => Boolean(t));
      return depTasks.some((t) => t.assignedRole === 'researcher')
        && depTasks.every((t) => t.status === 'done');
    });
    if (readyBuilders.length === 0) return;

    const bundle = await this.getResearchBundle(missionId, planId);
    if (!bundle || bundle.sources.length === 0) return;

    this.planReentryCounts.set(planId, currentReentries + 1);
    const reentryPrompt = [
      'You are the persistent AtrisAgent Orchestrator re-entering after upstream Researcher wave completed.',
      'Refine each planned Builder task below into a sharp, scoped TaskBrief grounded in the actual research findings (exact files, non-goals, deliverables, acceptance criteria).',
      'Return STRICT JSON ONLY: { "decisionSummary": "...", "refinements": [ { "taskId": "...", "objective": "...", "allowedPaths": ["..."], "nonGoals": ["..."], "relevantFiles": ["..."], "deliverables": ["..."], "acceptanceCriteria": ["..."] } ] }',
      '',
      'Completed research findings:',
      JSON.stringify(bundle.sources.map((s) => ({ taskId: s.taskId, summary: s.result.slice(0, 2_500) }))),
      '',
      'Planned Builder tasks awaiting dispatch:',
      JSON.stringify(readyBuilders.map((b) => ({ taskId: b.id, title: b.title, currentDescription: b.description.slice(0, 1_500) }))),
    ].join('\n');

    try {
      const raw = await runner({
        missionId,
        turnId: `reentry-${crypto.randomUUID()}`,
        workspacePath: this.v2WorkspacePath,
        prompt: reentryPrompt,
        enableCoordinationMcp: false,
        phase: 'reentry',
      });
      const trimmed = raw.trim();
      const first = trimmed.indexOf('{');
      const last = trimmed.lastIndexOf('}');
      if (first < 0 || last <= first) return;
      const parsed = JSON.parse(trimmed.slice(first, last + 1)) as {
        decisionSummary?: string;
        refinements?: Array<{
          taskId?: string;
          objective?: string;
          allowedPaths?: string[];
          forbiddenPaths?: string[];
          nonGoals?: string[];
          relevantFiles?: string[];
          deliverables?: string[];
          acceptanceCriteria?: string[];
        }>;
      };
      if (!Array.isArray(parsed.refinements) || parsed.refinements.length === 0) return;
      const refinedIds: string[] = [];
      for (const refinement of parsed.refinements) {
        const target = readyBuilders.find((b) => b.id === refinement.taskId);
        if (!target || !refinement.objective?.trim()) continue;
        const compiled = compileTaskBrief({
          objective: refinement.objective.trim(),
          role: 'builder',
          scope: {
            allowedPaths: refinement.allowedPaths,
            forbiddenPaths: refinement.forbiddenPaths,
            nonGoals: refinement.nonGoals,
          },
          context: {
            relevantFiles: refinement.relevantFiles,
            artifactRefs: [this.researchArtifactId(planId)],
          },
          deliverables: refinement.deliverables,
          acceptanceCriteria: refinement.acceptanceCriteria,
          accessMode: 'workspace-write',
        });
        const researchPartIndex = target.description.indexOf(RESEARCH_CONTEXT_START);
        const researchTail = researchPartIndex >= 0 ? `\n\n${target.description.slice(researchPartIndex)}` : '';
        const nextDescription = `${compiled}${researchTail}`;
        await manager.updateTask(target.id, { description: nextDescription });
        target.description = nextDescription;
        refinedIds.push(target.id);
      }
      if (refinedIds.length > 0) {
        this.emitSupervisorDecision({
          missionId,
          kind: 'replan',
          summary: parsed.decisionSummary?.trim() || `Refined ${refinedIds.length} Builder brief(s) using completed research evidence before dispatch.`,
          affectedTaskIds: refinedIds,
        });
      }
    } catch (error) {
      this.trace('supervisor-reentry-skipped', {
        missionId,
        planId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Plan events retain the accepted request policy across restart and retries. */
  private async requestPolicyForPlan(missionId: string, planId: string | null | undefined): Promise<StartMissionOptionsV2 | undefined> {
    if (!planId) return undefined;
    const cached = this.planRequestOptions.get(planId);
    if (cached) return cached;
    if (!this.v2Db) return undefined;
    const events = await this.v2Db.select({ payload: missionEvents.payload }).from(missionEvents)
      .where(and(eq(missionEvents.missionId, missionId), eq(missionEvents.type, 'plan_generated')));
    const payload = events.find((row) => row.payload?.planId === planId)?.payload;
    if (payload?.requestOptions && typeof payload.requestOptions === 'object') {
      const policy = payload.requestOptions as StartMissionOptionsV2;
      this.planRequestOptions.set(planId, policy);
      this.trackMissionPlan(missionId, planId);
      return policy;
    }
    return undefined;
  }

  async assertWorkspaceWriteAllowed(missionId: string, planId?: string | null): Promise<void> {
    const mission = await this.v2WorkspaceManager?.getMission(missionId);
    const policy = await this.requestPolicyForPlan(missionId, planId || mission?.planId);
    if (policy?.workMode === 'plan' || policy?.workMode === 'research') {
      throw Object.assign(new Error(`${policy.workMode} work mode forbids workspace writes.`), { statusCode: 409, code: 'WORK_MODE_READ_ONLY' });
    }
  }

  private async recoverNonProgressingPlan(
    missionId: string,
    planId: string | null,
    planTasks: TaskSelect[],
  ): Promise<boolean> {
    const manager = this.v2WorkspaceManager;
    if (!manager || !planId || planTasks.length === 0) return false;

    const activeTasks = planTasks.filter((task) => ACTIVE_TASK_STATUSES.has(String(task.status)));
    if (activeTasks.length > 0) return false;

    const failedTasks = planTasks.filter((task) => FAILED_TASK_STATUSES.has(String(task.status)));
    if (failedTasks.length > 0) {
      const failedTask = failedTasks[0];
      const reason = `Plan ${planId} cannot continue because task ${failedTask.id} is ${failedTask.status}.`;
      await manager.updateMission(missionId, { status: 'failed', completedAt: new Date().toISOString() });
      this.emitMissionFailed({ missionId, reason, failedTaskId: failedTask.id });
      this.trace('plan-failed-dependency', { missionId, planId, failedTaskId: failedTask.id });
      return true;
    }

    const allSuccessfulTerminal = planTasks.every((task) => TERMINAL_TASK_STATUSES.has(String(task.status)));
    if (allSuccessfulTerminal) {
      const hasBuilder = planTasks.some((task) => task.assignedRole === 'builder');
      const action = this.planActions.get(planId) || (hasBuilder ? 'execute' : 'delegate');
      if (action === 'delegate' || !hasBuilder) {
        if (this.synthesizedPlans.has(this.completionKey(missionId, planId))) return true;
        await manager.updateMission(missionId, {
          status: 'completed',
          completedAt: new Date().toISOString(),
        });
        await this.completeWithSynthesis({
          missionId,
          planId,
          tasksCompleted: planTasks.length,
          totalTasks: planTasks.length,
        });
        this.trace('read-only-plan-recovered', { missionId, planId, taskCount: planTasks.length });
        return true;
      }

      const builderTask = planTasks.find((task) => task.assignedRole === 'builder');
      const reason = 'All execution workers are terminal, but the mission did not complete its review/apply transition. AtrisAgent stopped automatic recovery to avoid applying Builder changes twice; inspect the completed work and retry from a new turn.';
      await manager.updateMission(missionId, { status: 'failed', completedAt: new Date().toISOString() });
      this.emitMissionFailed({ missionId, reason, failedTaskId: builderTask?.id });
      this.trace('execute-plan-terminal-transition-missing', { missionId, planId, builderTaskId: builderTask?.id });
      return true;
    }

    const pendingTasks = planTasks.filter((task) => task.status === 'planned' || task.status === 'ready' || task.status === 'blocked');
    if (pendingTasks.length === 0) return false;

    const byId = new Map(planTasks.map((task) => [task.id, task]));
    const blockers = pendingTasks.map((task) => {
      const dependencies = ((task.dependsOn as string[]) || []);
      const unresolved = dependencies.filter((dependencyId) => {
        const dependency = byId.get(dependencyId);
        return !dependency || !TERMINAL_TASK_STATUSES.has(String(dependency.status));
      });
      return {
        taskId: task.id,
        status: task.status,
        unresolved: unresolved.length > 0 ? unresolved : ['no-runnable-transition'],
      };
    });
    const reason = `Plan ${planId} has no active or dispatchable tasks. Dependency graph is blocked: ${blockers
      .map((item) => `${item.taskId} waits for ${item.unresolved.join(', ')}`)
      .join('; ')}.`;
    await manager.updateMission(missionId, { status: 'failed', completedAt: new Date().toISOString() });
    this.emitMissionFailed({ missionId, reason, failedTaskId: pendingTasks[0]?.id });
    this.trace('plan-deadlock-failed', { missionId, planId, blockers });
    return true;
  }

  async reconcileMissionPlan(missionId: string, planId?: string | null): Promise<void> {
    const manager = this.v2WorkspaceManager;
    if (!manager) return;
    // Recover durable watchdog expiries before evaluating a still-running task
    // as a plan deadlock. This runs outside the mission queue because failure
    // handling itself enqueues the mission.
    await this.recoverExpiredTaskAttempts(missionId, planId);
    await this.enqueueMission(missionId, () => this.reconcileMissionPlanUnlocked(missionId, planId));
  }

  private async reconcileMissionPlanUnlocked(missionId: string, requestedPlanId?: string | null): Promise<void> {
    try {
      await this.reconcileMissionPlanCore(missionId, requestedPlanId);
    } catch (error) {
      if (!this.isRunFenceError(error)) {
        await this.transitionMissionDiagnostic({
          missionId,
          status: 'failed',
          reason: `Mission reconciliation failed before dispatch could complete: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      throw error;
    }
  }

  private async reconcileMissionPlanCore(missionId: string, requestedPlanId?: string | null): Promise<void> {
    const manager = this.v2WorkspaceManager;
    if (!manager) return;

    const mission = await manager.getMission(missionId);
    if (!mission) {
      this.trace('mission-missing', { missionId });
      return;
    }
    if (mission.activeRunId) {
      this.missionActiveRunIds.set(missionId, mission.activeRunId);
    }
    if (TERMINAL_MISSION_STATUSES.has(String(mission.status))) {
      this.trace('terminal-mission-skip', { missionId, status: mission.status });
      return;
    }
    if (!SCHEDULABLE_MISSION_STATUSES.has(String(mission.status))) {
      this.trace('mission-not-schedulable', { missionId, status: mission.status });
      return;
    }

    const planId = requestedPlanId || mission.planId || null;
    if (mission.planId && planId !== mission.planId) return;
    const missionTasks = await manager.listTasks(missionId);
    const planTasks = planId ? missionTasks.filter((task) => task.planId === planId) : missionTasks;
    if (planTasks.length === 0) {
      this.trace('plan-has-no-tasks', { missionId, planId });
      return;
    }
    await this.refreshResearchBundle(missionId, planId || planTasks[0].planId, planTasks);

    const byId = new Map(planTasks.map((task) => [task.id, task]));
    const ready = planTasks.filter((task) => {
      if (task.status !== 'planned' && task.status !== 'ready') return false;
      const dependencies = (task.dependsOn as string[]) || [];
      return dependencies.every((dependencyId) => {
        const dependency = byId.get(dependencyId);
        return Boolean(dependency && TERMINAL_TASK_STATUSES.has(String(dependency.status)));
      });
    });

    const blocked = planTasks
      .filter((task) => task.status === 'planned' || task.status === 'ready')
      .filter((task) => !ready.some((candidate) => candidate.id === task.id))
      .map((task) => ({
        taskId: task.id,
        role: task.assignedRole,
        waitingFor: ((task.dependsOn as string[]) || []).filter((dependencyId) => {
          const dependency = byId.get(dependencyId);
          return !dependency || !TERMINAL_TASK_STATUSES.has(String(dependency.status));
        }),
      }));

    const lifecycle = this.lifecycleByMission.get(missionId);
    this.trace('plan-reconciled', {
      missionId,
      turnId: lifecycle?.turnId,
      runId: lifecycle?.runId,
      planId,
      missionStatus: mission.status,
      tasks: planTasks.map((task) => this.taskTraceDetails(task)),
      readyTaskIds: ready.map((task) => task.id),
      blocked,
    });

    if (ready.length === 0) {
      await this.recoverNonProgressingPlan(missionId, planId, planTasks);
      return;
    }

    const candidateBuilders = planTasks.filter(
      (task) => task.assignedRole === 'builder' && task.title.includes('(Candidate'),
    );
    const candidateResolved = candidateBuilders.length > 1
      && candidateBuilders.some((task) => task.status === 'superseded');
    const candidateSelectionPending = mission.executionMode === 'candidate'
      && candidateBuilders.length > 1
      && !candidateResolved;

    if (candidateSelectionPending && ready.some((task) => task.assignedRole === 'qa')) {
      await manager.updateMission(missionId, { status: 'waiting_for_approval' });
      await this.emitApprovalRequested({
        missionId,
        approvalType: 'candidate_selection',
        description: `Select one Builder candidate before QA: ${candidateBuilders.map((task) => `${task.id} — ${task.title}`).join('; ')}`,
      });
      this.trace('candidate-selection-requested', {
        missionId,
        planId,
        candidateTaskIds: candidateBuilders.map((task) => task.id),
      });
      return;
    }

    const completedTaskIds = planTasks
      .filter((task) => TERMINAL_TASK_STATUSES.has(String(task.status)))
      .map((task) => task.id);
    const runningWorkers = planTasks
      .filter((task) => ACTIVE_TASK_STATUSES.has(String(task.status)) && task.assignedRole)
      .map((task) => ({ role: task.assignedRole!, delegationId: task.id }));
    const allocation = allocateWorkerBatch({
      delegations: ready
        .flatMap((task) => isSchedulableWorkerRole(task.assignedRole)
          ? [{
            id: task.id,
            role: task.assignedRole,
            objective: task.description,
            requiredCapabilities: task.requiredCapabilities || [],
            dependsOnDelegationIds: ((task.dependsOn as string[]) || []),
          }]
          : []),
      completedDelegationIds: completedTaskIds,
      runningWorkers,
      policy: await manager.resolveMissionWorkerPoolPolicy(missionId),
    });
    const dispatchableTaskIds = new Set(allocation.dispatchable.map((delegation) => delegation.id));
    if (allocation.deferred.length > 0) {
      this.trace('worker-capacity-deferred', {
        missionId,
        planId,
        readyTaskIds: ready.map((task) => task.id),
        deferred: allocation.deferred.map((item) => ({ taskId: item.delegation.id, reason: item.reason })),
      });
    }

    for (const task of ready) {
      if (!dispatchableTaskIds.has(task.id)) continue;
      const latest = await manager.getTask(task.id);
      if (!latest || (latest.status !== 'planned' && latest.status !== 'ready')) continue;
      if (latest.status === 'planned') {
        await manager.updateTask(latest.id, { status: 'ready' });
      }
      await this.assignTask(latest.id, latest.assignedRole ?? undefined);
    }
  }
}

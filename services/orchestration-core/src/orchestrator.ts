import type { LocalEventBus, Unsubscribe } from '@atris-agent-code/event-bus';
import type { AtrisDatabase, TaskSelect, MissionSelect } from '@atris-agent-code/database';
import { approvals as approvalsTable } from '@atris-agent-code/database';
import { WorkspaceManager } from '@atris-agent-code/workspace-manager';
import type {
  AgentEvent,
  TaskCompleted,
  TaskFailed,
} from '@atris-agent-code/event-schema';
import type {
  ExecutionMode,
  AgentRole,
  MissionStatus,
  PostApplyVerificationContext,
  PostApplyVerificationResult,
  ApplyVerificationOperationResult,
  BuilderTargetDescriptor,
  TaskRoutePreference,
  ProviderAttachment,
  SandboxTier,
  OrchestratorRoutingDefaults,
  TaskBrief,
} from '@atris-agent-code/domain';
import { parseBuilderTargetDescriptor } from '@atris-agent-code/domain';
import { PolicyEngine, resolveAutomationAction } from '@atris-agent-code/policy-engine';
import { allocateWorkerBatch } from './worker-pool';

export interface OrchestratorConfig {
  workspacePath: string;
  teamTemplateId?: string;
  executionMode?: ExecutionMode;
  missionId?: string;
  eventBus?: LocalEventBus;
  db?: AtrisDatabase;
  workspaceManager?: WorkspaceManager;
  maxTaskRetries?: number;
  maxBuilderRevisions?: number;
  maxEnvRecoveryRetries?: number;
  maxSupervisorReentries?: number;
  applyTaskChanges?: (taskId: string, operation?: ApplyTaskChangesContext) => Promise<{ success: boolean; output?: string; filesChanged?: number; checkpointId?: string }>;
  postApplyVerification?: (context: PostApplyVerificationContext) => Promise<PostApplyVerificationResult>;
  executeApplyVerificationOperation?: (context: PostApplyVerificationContext) => Promise<ApplyVerificationOperationResult>;
  getRoutingDefaults?: () => OrchestratorRoutingDefaults | Promise<OrchestratorRoutingDefaults>;
}

export interface StructuredTaskPlan {
  title: string;
  description: string;
  role: AgentRole;
  priority: 'low' | 'medium' | 'high' | 'critical';
  requiredCapabilities: string[];
  dependsOnIndices?: number[];
  dependsOn?: string[];
  targetDescriptor?: BuilderTargetDescriptor;
  agentProfileId?: string;
  specialty?: string;
  displayName?: string;
  sandboxTier?: SandboxTier;
  routePreference?: TaskRoutePreference;
  accessMode?: 'read-only' | 'workspace-write';
  taskBrief?: TaskBrief;
  parentTaskId?: string | null;
  revisionOfTaskId?: string | null;
}

export interface StructuredPlan {
  planId: string;
  assumptions: string[];
  questions: string[];
  tasks: StructuredTaskPlan[];
}

export const StructuredPlanJSONSchema = {
  type: 'object',
  properties: {
    assumptions: { type: 'array', items: { type: 'string' } },
    questions: { type: 'array', items: { type: 'string' } },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          role: { type: 'string', enum: ['researcher', 'builder', 'reviewer', 'orchestrator', 'qa'] },
          priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
          requiredCapabilities: { type: 'array', items: { type: 'string' } },
          dependsOnIndices: { type: 'array', items: { type: 'number' } },
          targetDescriptor: { type: 'object' },
          agentProfileId: { type: 'string' },
          specialty: { type: 'string' },
          routePreference: {
            type: 'object',
            properties: {
              modelCatalogId: { type: 'string' },
              accountProfileId: { type: 'string' },
              reasoningLevel: { type: 'string' },
              fallbackCatalogIds: { type: 'array', items: { type: 'string' } },
              selectionMode: { type: 'string', enum: ['auto', 'prefer', 'fixed'] },
              modelDisplayName: { type: 'string' },
              routeLabel: { type: 'string' },
              reason: { type: 'string' },
            },
            required: ['modelCatalogId', 'accountProfileId', 'fallbackCatalogIds', 'selectionMode', 'modelDisplayName'],
          },
        },
        required: ['title', 'description', 'role', 'priority', 'requiredCapabilities'],
      },
    },
  },
  required: ['assumptions', 'questions', 'tasks'],
};

const TERMINAL_MISSION_STATUSES = new Set(['completed', 'failed', 'cancelled']);
export interface ApplyTaskChangesContext {
  operationId?: string;
  idempotencyKey?: string;
}
const TERMINAL_TASK_STATUSES = new Set(['done', 'superseded', 'cancelled', 'rejected']);
const ACTIVE_TASK_STATUSES = new Set(['claimed', 'running', 'review', 'revision_requested', 'verified', 'applied']);

function applyOperationForTask(
  missionId: string,
  planId: string | null | undefined,
  taskId: string,
  options?: ApplyTaskChangesContext,
): ApplyTaskChangesContext {
  const operationId = options?.operationId || `apply-verify:${missionId}:${planId || 'unknown'}`;
  const baseKey = options?.idempotencyKey || operationId;
  const taskSuffix = `:task:${taskId}`;
  return {
    operationId,
    idempotencyKey: baseKey.endsWith(taskSuffix) ? baseKey : `${baseKey}${taskSuffix}`,
  };
}

/**
 * Generate default rule-based task template.
 */
function generateRuleBasedPlanTemplates(request: string): Array<{
  title: string;
  description: string;
  role: AgentRole;
  priority: 'low' | 'medium' | 'high' | 'critical';
  capabilities: string[];
}> {
  const reqLower = request.toLowerCase();

  if (reqLower.includes('fix') || reqLower.includes('bug') || reqLower.includes('error')) {
    return [
      {
        title: `Bug Investigation & Analysis: ${request}`,
        description: `Analyze codebase and root cause for "${request}"`,
        role: 'researcher',
        priority: 'high',
        capabilities: ['read_file', 'grep_search', 'log_inspection'],
      },
      {
        title: `Code Fix Implementation: ${request}`,
        description: `Apply root cause bug fix for "${request}"`,
        role: 'builder',
        priority: 'high',
        capabilities: ['replace_file_content', 'write_to_file', 'run_command'],
      },
      {
        title: `Verification & Quality Review: ${request}`,
        description: `Run tests and typecheck to verify fix for "${request}"`,
        role: 'reviewer',
        priority: 'high',
        capabilities: ['run_command', 'view_file'],
      },
    ];
  }

  return [
    {
      title: `Task 1: Research & Requirements - ${request}`,
      description: `Analyze specifications and codebase context for: ${request}`,
      role: 'researcher',
      priority: 'medium',
      capabilities: ['read_file', 'grep_search', 'list_dir'],
    },
    {
      title: `Task 2: Build & Implement - ${request}`,
      description: `Implement solution and features for: ${request}`,
      role: 'builder',
      priority: 'medium',
      capabilities: ['write_to_file', 'replace_file_content', 'run_command'],
    },
    {
      title: `Task 3: Code Review & Quality Assurance - ${request}`,
      description: `Review changes and verify type safety and tests for: ${request}`,
      role: 'reviewer',
      priority: 'medium',
      capabilities: ['run_command', 'view_file'],
    },
  ];
}

function parseTaskRoutePreference(value: unknown): TaskRoutePreference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const modelCatalogId = typeof record.modelCatalogId === 'string' ? record.modelCatalogId.trim() : '';
  const accountProfileId = typeof record.accountProfileId === 'string' ? record.accountProfileId.trim() : '';
  const modelDisplayName = typeof record.modelDisplayName === 'string' ? record.modelDisplayName.trim() : '';
  const selectionMode = record.selectionMode;
  if (!modelCatalogId || !modelDisplayName
    || (selectionMode !== 'auto' && selectionMode !== 'prefer' && selectionMode !== 'fixed')) return undefined;
  const reasoningLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const reasoningLevel = typeof record.reasoningLevel === 'string' && reasoningLevels.includes(record.reasoningLevel)
    ? record.reasoningLevel as TaskRoutePreference['reasoningLevel']
    : undefined;
  const fallbackCatalogIds = Array.isArray(record.fallbackCatalogIds)
    ? Array.from(new Set(record.fallbackCatalogIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter(Boolean)))
      .slice(0, 4)
    : [];
  const runtimeType = typeof record.runtimeType === 'string' ? record.runtimeType.trim() : '';
  const parsed: TaskRoutePreference & { runtimeType?: string } = {
    modelCatalogId,
    accountProfileId,
    reasoningLevel,
    fallbackCatalogIds,
    selectionMode,
    modelDisplayName: modelDisplayName.slice(0, 160),
    routeLabel: typeof record.routeLabel === 'string' ? record.routeLabel.trim().slice(0, 160) : undefined,
    reason: typeof record.reason === 'string' ? record.reason.trim().slice(0, 300) : undefined,
    ...(runtimeType ? { runtimeType } : {}),
  };
  return parsed;
}

/**
 * Validate and repair raw plan JSON to guarantee a clean StructuredPlan DAG.
 */
export function validateAndRepairPlan(rawPlan: any, userRequest: string): StructuredPlan {
  const planId = typeof rawPlan?.planId === 'string' && rawPlan.planId ? rawPlan.planId : crypto.randomUUID();

  // 1. Validate & repair assumptions
  let assumptions: string[] = [];
  if (Array.isArray(rawPlan?.assumptions)) {
    assumptions = rawPlan.assumptions.filter((item: unknown) => typeof item === 'string' && (item as string).trim().length > 0);
  }
  if (assumptions.length === 0) {
    assumptions = [
      `Workspace aligns with standard project layout for: "${userRequest}"`,
      `Automated task execution and verification steps are active`,
    ];
  }

  // 2. Validate & repair questions
  let questions: string[] = [];
  if (Array.isArray(rawPlan?.questions)) {
    questions = rawPlan.questions.filter((item: unknown) => typeof item === 'string' && (item as string).trim().length > 0);
  }

  // 3. Validate & repair tasks DAG
  let tasks: StructuredTaskPlan[] = [];
  if (Array.isArray(rawPlan?.tasks) && rawPlan.tasks.length > 0) {
    tasks = rawPlan.tasks.map((task: any, index: number) => {
      const title = typeof task?.title === 'string' && task.title.trim() ? task.title.trim() : `Task ${index + 1}: ${userRequest}`;
      const description = typeof task?.description === 'string' && task.description.trim() ? task.description.trim() : title;

      const validRoles: AgentRole[] = ['researcher', 'builder', 'reviewer', 'orchestrator', 'qa'];
      const role: AgentRole = validRoles.includes(task?.role)
        ? task.role
        : index === 0
        ? 'researcher'
        : index === rawPlan.tasks.length - 1
        ? 'reviewer'
        : 'builder';

      const validPriorities = ['low', 'medium', 'high', 'critical'];
      const priority: 'low' | 'medium' | 'high' | 'critical' = validPriorities.includes(task?.priority) ? task.priority : 'medium';

      let requiredCapabilities: string[] = [];
      if (Array.isArray(task?.requiredCapabilities)) {
        requiredCapabilities = task.requiredCapabilities.filter((c: unknown) => typeof c === 'string');
      }
      if (requiredCapabilities.length === 0) {
        requiredCapabilities =
          role === 'researcher'
            ? ['read_file', 'grep_search']
            : role === 'reviewer'
            ? ['run_command', 'view_file']
            : ['write_to_file', 'replace_file_content', 'run_command'];
      }

      let dependsOnIndices: number[] = [];
      if (Array.isArray(task?.dependsOnIndices)) {
        // Keep forward and self references visible so malformed cycles cannot
        // be repaired into an accidental dependency-free root.
        dependsOnIndices = task.dependsOnIndices.filter((i: unknown) => (
          typeof i === 'number'
          && Number.isInteger(i)
          && i >= 0
          && i < rawPlan.tasks.length
        ));
      } else if (index > 0 && (!task?.dependsOn || task.dependsOn.length === 0)) {
        dependsOnIndices = [index - 1];
      }

      const displayName = typeof task?.displayName === 'string' && task.displayName.trim()
        ? task.displayName.trim().slice(0, 80)
        : undefined;
      const rawSandboxTier = typeof task?.sandboxTier === 'string' ? task.sandboxTier.trim().toLowerCase() : '';
      const sandboxTier: SandboxTier | undefined = rawSandboxTier === 'inspect' || rawSandboxTier === 'implement' || rawSandboxTier === 'verify'
        ? rawSandboxTier
        : undefined;

      return {
        title,
        description,
        role,
        priority,
        requiredCapabilities,
        dependsOnIndices,
        targetDescriptor: role === 'builder' ? parseBuilderTargetDescriptor(task?.targetDescriptor) : undefined,
        agentProfileId: typeof task?.agentProfileId === 'string' && task.agentProfileId.trim() ? task.agentProfileId.trim() : undefined,
        specialty: typeof task?.specialty === 'string' && task.specialty.trim() ? task.specialty.trim().slice(0, 100) : undefined,
        ...(displayName ? { displayName } : {}),
        ...(sandboxTier ? { sandboxTier } : {}),
        routePreference: parseTaskRoutePreference(task?.routePreference),
      };
    });
  }

  if (tasks.length === 0) {
    const templates = generateRuleBasedPlanTemplates(userRequest);
    tasks = templates.map((t, idx) => ({
      title: t.title,
      description: t.description,
      role: t.role,
      priority: t.priority,
      requiredCapabilities: t.capabilities,
      dependsOnIndices: idx > 0 ? [idx - 1] : [],
    }));
  }

  return {
    planId,
    assumptions,
    questions,
    tasks,
  };
}

export class Orchestrator {
  private config: OrchestratorConfig;
  private eventBus?: LocalEventBus;
  private db?: AtrisDatabase;
  private workspaceManager?: WorkspaceManager;
  private maxTaskRetries: number;
  private taskRetries: Map<string, number> = new Map();
  private taskAttempts: Map<string, number> = new Map();
  private inMemoryTasks: Map<string, TaskSelect> = new Map();
  private inMemoryMissions: Map<string, MissionSelect> = new Map();
  private handledRuntimeTerminalSessions = new Set<string>();
  private reconciledRejectedTaskFailures = new Set<string>();
  private unsubscribeEvents?: Unsubscribe;
  private applyTaskChanges?: OrchestratorConfig['applyTaskChanges'];
  protected readonly planAttachments = new Map<string, ProviderAttachment[]>();
  protected readonly taskPersonas = new Map<string, { displayName?: string; sandboxTier?: SandboxTier; planId?: string }>();
  protected readonly missionActiveRunIds = new Map<string, string>();

  /** Seed retry state recovered from durable task-attempt history. */
  protected seedTaskRetryCount(taskId: string, retryCount: number): void {
    const current = this.taskRetries.get(taskId) ?? 0;
    this.taskRetries.set(taskId, Math.max(current, retryCount));
  }

  constructor(
    config: OrchestratorConfig,
    eventBus?: LocalEventBus,
    db?: AtrisDatabase,
    workspaceManager?: WorkspaceManager
  ) {
    this.config = {
      teamTemplateId: 'default-team',
      executionMode: 'balanced',
      ...config,
    };
    this.eventBus = eventBus ?? config.eventBus;
    this.db = db ?? config.db;
    this.workspaceManager = workspaceManager ?? config.workspaceManager;

    if (!this.workspaceManager && this.db) {
      this.workspaceManager = new WorkspaceManager(this.db, this.eventBus);
    }

    this.maxTaskRetries = config.maxTaskRetries ?? 3;
    this.applyTaskChanges = config.applyTaskChanges;

    if (this.eventBus) {
      this.subscribeToEvents();
    }
  }

  setEventBus(eventBus: LocalEventBus): void {
    this.unsubscribeFromEvents();
    this.eventBus = eventBus;
    if (this.db && !this.workspaceManager) {
      this.workspaceManager = new WorkspaceManager(this.db, this.eventBus);
    }
    this.subscribeToEvents();
  }

  setDatabase(db: AtrisDatabase): void {
    this.db = db;
    this.workspaceManager = new WorkspaceManager(this.db, this.eventBus);
  }

  setWorkspaceManager(wm: WorkspaceManager): void {
    this.workspaceManager = wm;
  }

  /**
   * V2 overrides this hook to fence durable task transitions against a
   * cancelled or superseded run. Legacy orchestration has no additional fence.
   */
  protected async assertTaskCompletionCurrent(_event: TaskCompleted): Promise<void> {
    // Intentionally empty for the legacy orchestrator.
  }

  private subscribeToEvents(): void {
    if (!this.eventBus) return;

    const unSubCompleted = this.eventBus.on('task_completed', (event: TaskCompleted) => {
      this.handleTaskCompleted(event).catch((err) => {
        console.error('[Orchestrator] Failed to handle task_completed event:', err);
      });
    });

    const unSubFailed = this.eventBus.on('task_failed', (event: TaskFailed) => {
      this.handleTaskFailed(event).catch((err) => {
        console.error('[Orchestrator] Failed to handle task_failed event:', err);
      });
    });

    this.unsubscribeEvents = () => {
      unSubCompleted();
      unSubFailed();
    };
  }

  unsubscribeFromEvents(): void {
    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = undefined;
    }
  }

  emitEvent(event: AgentEvent): void {
    this.eventBus?.emit(event);
  }

  emitTaskCreated(params: {
    missionId?: string;
    taskId: string;
    title: string;
    assignedRole?: string | null;
    agentInstanceId?: string;
    agentProfileId?: string | null;
    specialty?: string | null;
    displayName?: string | null;
    sandboxTier?: SandboxTier | null;
    attachments?: ProviderAttachment[];
    routePreference?: TaskRoutePreference | null;
    targetDescriptor?: BuilderTargetDescriptor;
    planId?: string | null;
    dependsOn?: string[];
    parentTaskId?: string | null;
    revisionOfTaskId?: string | null;
    accessMode?: 'read-only' | 'workspace-write' | null;
  }): void {
    const missionId = params.missionId ?? this.config.missionId ?? '';
    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'task_created',
      missionId,
      taskId: params.taskId,
      title: params.title,
      assignedRole: params.assignedRole ?? null,
      agentInstanceId: params.agentInstanceId,
      agentProfileId: params.agentProfileId || undefined,
      specialty: params.specialty || undefined,
      ...(params.displayName ? { displayName: params.displayName } : {}),
      ...(params.sandboxTier ? { sandboxTier: params.sandboxTier } : {}),
      ...(params.attachments?.length ? { attachments: params.attachments } : {}),
      ...(params.planId ? { planId: params.planId } : {}),
      ...(params.dependsOn?.length ? { dependsOn: params.dependsOn } : {}),
      ...(params.parentTaskId ? { parentTaskId: params.parentTaskId } : {}),
      ...(params.revisionOfTaskId ? { revisionOfTaskId: params.revisionOfTaskId } : {}),
      ...(params.accessMode ? { accessMode: params.accessMode } : {}),
      routePreference: params.routePreference || undefined,
      targetDescriptor: params.targetDescriptor,
      timestamp: new Date().toISOString(),
    } as AgentEvent);
  }

  emitTaskAssigned(params: {
    missionId?: string;
    taskId: string;
    agentInstanceId?: string;
    role: string;
    agentProfileId?: string | null;
  }): void {
    const missionId = params.missionId ?? this.config.missionId ?? '';
    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'task_assigned',
      missionId,
      taskId: params.taskId,
      agentInstanceId: params.agentInstanceId ?? '',
      role: params.role,
      agentProfileId: params.agentProfileId || undefined,
      timestamp: new Date().toISOString(),
    });
  }

  emitPlanGenerated(params: {
    missionId?: string;
    planId: string;
    taskCount: number;
    summary: string;
  }): void {
    const missionId = params.missionId ?? this.config.missionId ?? '';
    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'plan_generated',
      missionId,
      planId: params.planId,
      taskCount: params.taskCount,
      summary: params.summary,
      timestamp: new Date().toISOString(),
    });
  }

  emitMissionStarted(params: {
    missionId?: string;
    workspaceId: string;
    title: string;
  }): void {
    const missionId = params.missionId ?? this.config.missionId ?? '';
    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'mission_started',
      missionId,
      workspaceId: params.workspaceId,
      title: params.title,
      timestamp: new Date().toISOString(),
    });
  }

  emitMissionCompleted(params: {
    missionId?: string;
    summary: string;
    tasksCompleted: number;
    totalTasks: number;
    runId?: string;
  }): void {
    const missionId = params.missionId ?? this.config.missionId ?? '';
    const runId = params.runId
      || this.missionActiveRunIds.get(missionId)
      || this.inMemoryMissions.get(missionId)?.activeRunId
      || undefined;
    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'mission_completed',
      missionId,
      ...(runId ? { runId } : {}),
      summary: params.summary,
      tasksCompleted: params.tasksCompleted,
      totalTasks: params.totalTasks,
      timestamp: new Date().toISOString(),
    });
  }

  emitMissionFailed(params: {
    missionId?: string;
    reason: string;
    failedTaskId?: string | null;
    runId?: string;
  }): void {
    const missionId = params.missionId ?? this.config.missionId ?? '';
    const runId = params.runId
      || this.missionActiveRunIds.get(missionId)
      || this.inMemoryMissions.get(missionId)?.activeRunId
      || undefined;
    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'mission_failed',
      missionId,
      ...(runId ? { runId } : {}),
      reason: params.reason,
      failedTaskId: params.failedTaskId ?? null,
      timestamp: new Date().toISOString(),
    });
  }

  async emitApprovalRequested(params: {
    missionId?: string;
    taskId?: string;
    approvalType: string;
    description: string;
  }): Promise<string> {
    const missionId = params.missionId ?? this.config.missionId ?? '';
    const approvalId = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    const mission = this.workspaceManager ? await this.workspaceManager.getMission(missionId) : undefined;
    if (this.db) {
      await this.db.insert(approvalsTable).values({
        id: approvalId,
        missionId,
        taskId: params.taskId ?? null,
        runId: mission?.activeRunId ?? null,
        type: params.approvalType as any,
        description: params.description,
        status: 'pending',
        createdAt: timestamp,
      });
    }
    this.emitEvent(Object.assign({
      id: crypto.randomUUID(),
      type: 'approval_requested',
      missionId,
      approvalId,
      approvalType: params.approvalType,
      description: params.description,
      timestamp,
    } as AgentEvent, { planId: mission?.planId, runId: mission?.activeRunId }));
    return approvalId;
  }

  private resolveDirectiveRole(targetRole?: string, command?: string): AgentRole | undefined {
    const normalized = targetRole?.toLowerCase();
    if (normalized && ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'].includes(normalized)) {
      return normalized as AgentRole;
    }
    if (command === 'review') return 'reviewer';
    if (command === 'summarize') return 'orchestrator';
    if (command === 'agent') return 'builder';
    return undefined;
  }

  private tasksForPlan(tasks: TaskSelect[], planId?: string | null): TaskSelect[] {
    return planId ? tasks.filter((task) => task.planId === planId) : tasks;
  }

  private dependencyFreeRoots(tasks: TaskSelect[]): TaskSelect[] {
    return tasks.filter((task) => (
      (task.status === 'planned' || task.status === 'ready')
      && (!task.dependsOn || (task.dependsOn as string[]).length === 0)
    ));
  }

  private async capacityAllowedTasks(missionId: string, candidates: TaskSelect[]): Promise<TaskSelect[]> {
    if (!this.workspaceManager || candidates.length === 0) return candidates;
    const allTasks = await this.workspaceManager.listTasks(missionId);
    const policy = typeof this.workspaceManager.resolveMissionWorkerPoolPolicy === 'function'
      ? await this.workspaceManager.resolveMissionWorkerPoolPolicy(missionId)
      : undefined;
    const candidateIds = new Set(candidates.map((task) => task.id));
    const allocation = allocateWorkerBatch({
      delegations: candidates.flatMap((task) => task.assignedRole && task.assignedRole !== 'orchestrator' ? [{
        id: task.id, role: task.assignedRole, objective: task.description,
        requiredCapabilities: task.requiredCapabilities || [], dependsOnDelegationIds: [],
      }] : []),
      runningWorkers: allTasks.filter((task) => !candidateIds.has(task.id) && ['claimed', 'running', 'review'].includes(String(task.status)) && task.assignedRole)
        .map((task) => ({ role: task.assignedRole!, delegationId: task.id })),
      policy,
    });
    const allowed = new Set(allocation.dispatchable.map((item) => item.id));
    return candidates.filter((task) => allowed.has(task.id));
  }

  private async failBlockedPlan(missionId: string, planId: string | null, tasks: TaskSelect[]): Promise<void> {
    const now = new Date().toISOString();
    const blockers = tasks.map((task) => {
      const dependencies = (task.dependsOn as string[]) || [];
      return `${task.id} waits for ${dependencies.length > 0 ? dependencies.join(', ') : 'no-runnable-transition'}`;
    }).join('; ');
    const reason = `Plan ${planId || 'unknown'} has no active or dispatchable tasks and no dependency-free root tasks. Dependency graph is blocked: ${blockers}.`;

    const existingMission = this.workspaceManager
      ? await this.workspaceManager.getMission(missionId).catch(() => null)
      : this.inMemoryMissions.get(missionId);
    if (existingMission?.activeRunId) {
      this.missionActiveRunIds.set(missionId, existingMission.activeRunId);
    }

    if (this.workspaceManager) {
      await this.workspaceManager.updateMission(missionId, { status: 'failed', completedAt: now });
    }
    const cachedMission = this.inMemoryMissions.get(missionId);
    if (cachedMission) {
      this.inMemoryMissions.set(missionId, {
        ...cachedMission,
        status: 'failed',
        completedAt: now,
        updatedAt: now,
      });
    }

    console.warn(`[Orchestrator] Mission ${missionId} plan ${planId || 'unknown'} failed: no dependency-free roots; no tasks dispatched.`);
    this.emitMissionFailed({ missionId, reason, failedTaskId: tasks[0]?.id ?? null });
  }

  private async failRejectedTaskMission(missionId: string, taskId: string, error: string): Promise<void> {
    const mission = this.workspaceManager
      ? await this.workspaceManager.getMission(missionId)
      : this.inMemoryMissions.get(missionId);
    if (!mission || TERMINAL_MISSION_STATUSES.has(String(mission.status))) return;
    if (mission.activeRunId) {
      this.missionActiveRunIds.set(missionId, mission.activeRunId);
    }

    const now = new Date().toISOString();
    const existingMission = this.workspaceManager
      ? await this.workspaceManager.getMission(missionId).catch(() => null)
      : this.inMemoryMissions.get(missionId);
    if (existingMission?.activeRunId) {
      this.missionActiveRunIds.set(missionId, existingMission.activeRunId);
    }

    if (this.workspaceManager) {
      await this.workspaceManager.updateMission(missionId, { status: 'failed', completedAt: now });
    }

    const cachedTask = this.inMemoryTasks.get(taskId);
    if (cachedTask && cachedTask.status !== 'rejected') {
      this.inMemoryTasks.set(taskId, { ...cachedTask, status: 'rejected', updatedAt: now });
    }
    const cachedMission = this.inMemoryMissions.get(missionId);
    if (cachedMission) {
      this.inMemoryMissions.set(missionId, {
        ...cachedMission,
        status: 'failed',
        completedAt: now,
        updatedAt: now,
      });
    }

    this.emitMissionFailed({
      missionId,
      reason: `Task ${taskId} was rejected by the runtime and failed before execution could continue: ${error}`,
      failedTaskId: taskId,
    });
  }

  /**
   * Persist a diagnostic terminal/non-progressing state before surfacing a
   * preflight or scheduler error. Runtime event subscribers are intentionally
   * best-effort, so an exception must not leave a mission looking runnable.
   */
  protected async transitionMissionDiagnostic(params: {
    missionId: string;
    reason: string;
    status?: 'failed';
    taskId?: string | null;
  }): Promise<void> {
    const status = params.status || 'failed';
    const now = new Date().toISOString();
    let mission: MissionSelect | null = null;
    try {
      mission = this.workspaceManager
        ? await this.workspaceManager.getMission(params.missionId)
        : this.inMemoryMissions.get(params.missionId) || null;
    } catch (error) {
      console.error('[Orchestrator] Failed to read mission while recording a diagnostic transition:', error);
    }

    // A nested error handler (for example assignTask inside reconciliation)
    // may observe the same already-persisted state. Do not emit duplicate
    // failure events in that case.
    if (mission && (TERMINAL_MISSION_STATUSES.has(String(mission.status)) || mission.status === status)) return;
    if (mission?.activeRunId) {
      this.missionActiveRunIds.set(params.missionId, mission.activeRunId);
    }

    if (params.taskId) {
      try {
        const task = this.workspaceManager
          ? await this.workspaceManager.getTask(params.taskId)
          : this.inMemoryTasks.get(params.taskId) || null;
        if (task && !TERMINAL_TASK_STATUSES.has(String(task.status)) && task.status !== 'blocked') {
          if (this.workspaceManager) {
            await this.workspaceManager.updateTask(params.taskId, { status: 'blocked', completedAt: null });
          }
          this.inMemoryTasks.set(params.taskId, {
            ...task,
            status: 'blocked',
            completedAt: null,
            updatedAt: now,
          });
        }
      } catch (error) {
        console.error('[Orchestrator] Failed to persist the task diagnostic state:', error);
      }
    }

    try {
      if (this.workspaceManager) {
        await this.workspaceManager.updateMission(params.missionId, {
          status,
          completedAt: status === 'failed' ? now : null,
        });
      }
    } catch (error) {
      console.error('[Orchestrator] Failed to persist the mission diagnostic state:', error);
    }

    const cachedMission = this.inMemoryMissions.get(params.missionId);
    if (cachedMission) {
      this.inMemoryMissions.set(params.missionId, {
        ...cachedMission,
        status,
        completedAt: status === 'failed' ? now : null,
        updatedAt: now,
      });
    }

    this.emitMissionFailed({
      missionId: params.missionId,
      reason: params.reason,
      failedTaskId: params.taskId,
    });
  }

  /**
   * Generate structured plan and repair if invalid.
   */
  generateStructuredPlan(request: string, modelOutput?: string): StructuredPlan {
    let parsed: any = null;
    if (modelOutput) {
      try {
        parsed = JSON.parse(modelOutput);
      } catch {
        parsed = null;
      }
    }
    return validateAndRepairPlan(parsed, request);
  }

  /**
   * Primary entry point: Start a mission following Notion plan Section 20 state machine transitions:
   * Draft -> Planning -> AwaitingPlanApproval -> Running -> ...
   *
   * A mission is also the persistent chat/conversation boundary. When the same
   * mission is started again after a terminal turn, a new planId is created and
   * all execution decisions are scoped to that plan instead of reusing old tasks.
   */
  protected async resolveTaskProfileIds(
    missionId: string,
    roles: AgentRole[],
    requested: Partial<Record<AgentRole, string>> = {},
  ): Promise<Partial<Record<AgentRole, string>>> {
    const resolved: Partial<Record<AgentRole, string>> = {};
    for (const role of new Set(roles)) {
      const resolver = this.workspaceManager?.resolveAgentProfileForMission;
      if (typeof resolver !== 'function') {
        if (requested[role]) throw new Error('Named agent profiles require durable profile resolution.');
        continue;
      }
      const result = await this.workspaceManager!.resolveAgentProfileForMission({ missionId, role, profileId: requested[role] });
      if (result.profile.role !== role || (requested[role] && result.profile.id !== requested[role])) {
        throw new Error(`Agent profile selection does not match fixed role '${role}'.`);
      }
      if (result.profile.id !== role) resolved[role] = result.profile.id;
    }
    return resolved;
  }

  async startMission(
    missionId: string,
    request: string,
    options?: {
      modelCatalogId?: string;
      reasoningLevel?: string;
      targetRole?: string;
      command?: string;
      /** Trusted, pre-validated named profile selection keyed by fixed role. */
      agentProfileIds?: Partial<Record<AgentRole, string>>;
      rawModelPlanOutput?: string;
      researchContextPlanId?: string;
      preDispatchApproval?: { type: 'worker_route' | 'plan'; description: string };
      workMode?: import('@atris-agent-code/domain').WorkMode;
      teamLaunch?: import('@atris-agent-code/domain').TeamLaunch;
      previewOnly?: boolean;
      attachments?: ProviderAttachment[];
      runId?: string;
    }
  ): Promise<{
    missionId: string;
    planId: string;
    tasks: TaskSelect[];
    structuredPlan: StructuredPlan;
  }> {
    const now = new Date().toISOString();
    let currentExecutionMode = this.config.executionMode ?? 'balanced';
    let currentAutomationPolicy: any = null;
    let previousPlanId: string | null = null;
    if (options?.runId) {
      this.missionActiveRunIds.set(missionId, options.runId);
    }

    // 1. STATE: Draft/Terminal -> Planning
    if (this.workspaceManager) {
      const existingMission = await this.workspaceManager.getMission(missionId);
      if (!existingMission) {
        await this.workspaceManager.createMission({
          id: missionId,
          workspaceId: this.config.workspacePath || 'default-workspace',
          title: request,
          description: `Mission started for request: ${request}`,
          teamTemplateId: this.config.teamTemplateId ?? 'default-team',
          executionMode: currentExecutionMode,
          status: 'planning',
        });
      } else {
        previousPlanId = existingMission.planId ?? null;
        if (existingMission.activeRunId && !options?.runId) {
          this.missionActiveRunIds.set(missionId, existingMission.activeRunId);
        }
        currentExecutionMode = (existingMission.executionMode as ExecutionMode) || currentExecutionMode;
        currentAutomationPolicy = existingMission.automationPolicy || null;
        await this.workspaceManager.updateMission(missionId, { status: 'planning', completedAt: null });
      }
    } else {
      const existingMission = this.inMemoryMissions.get(missionId);
      if (existingMission) {
        previousPlanId = existingMission.planId ?? null;
        currentExecutionMode = (existingMission.executionMode as ExecutionMode) || currentExecutionMode;
        this.inMemoryMissions.set(missionId, {
          ...existingMission,
          status: 'planning',
          completedAt: null,
          updatedAt: now,
        });
      } else {
        this.inMemoryMissions.set(missionId, {
          id: missionId,
          workspaceId: this.config.workspacePath || 'default-workspace',
          title: request,
          description: `Mission started for request: ${request}`,
          status: 'planning',
          teamTemplateId: this.config.teamTemplateId ?? 'default-team',
          planId: null,
          executionMode: currentExecutionMode,
          automationPolicy: null,
          activeRunId: null,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        });
      }
    }

    // 2. Generate Structured Plan & DAG with schema repair
    const directiveRole = this.resolveDirectiveRole(options?.targetRole, options?.command);
    const directTasks = directiveRole === 'builder'
      ? [
          {
            title: `Builder request: ${request}`,
            description: request,
            role: 'builder',
            priority: 'medium',
            requiredCapabilities: ['write_to_file', 'replace_file_content', 'run_command'],
            dependsOnIndices: [],
          },
          {
            title: `Review Builder result: ${request}`,
            description: 'Review the Builder worktree against the user request, repository rules, security constraints, and change scope. Request a revision from the same Builder when necessary.',
            role: 'reviewer',
            priority: 'high',
            requiredCapabilities: ['read_file', 'grep_search', 'view_file'],
            dependsOnIndices: [0],
          },
          {
            title: `Verify Builder result: ${request}`,
            description: 'Run the project-specific checks available in the workspace and report exact build, test, lint, or validation output.',
            role: 'qa',
            priority: 'high',
            requiredCapabilities: ['run_command', 'view_file'],
            dependsOnIndices: [1],
          },
        ]
      : directiveRole
        ? [{
            title: `${directiveRole.charAt(0).toUpperCase() + directiveRole.slice(1)} request: ${request}`,
            description: request,
            role: directiveRole,
            priority: options?.command === 'review' ? 'high' : 'medium',
            requiredCapabilities: directiveRole === 'qa'
              ? ['run_command', 'view_file']
              : ['read_file', 'grep_search', 'view_file'],
            dependsOnIndices: [],
          }]
        : [];
    const directivePlan = directiveRole && options?.command !== 'plan'
      ? JSON.stringify({
          assumptions: ['The user explicitly routed this request from the mission chat composer.'],
          questions: [],
          tasks: directTasks,
        })
      : options?.rawModelPlanOutput;
    const structuredPlan = this.generateStructuredPlan(request, directivePlan);
    const planId = structuredPlan.planId;
    if (options?.attachments?.length) {
      this.planAttachments.set(planId, options.attachments);
    }

    if (this.workspaceManager) {
      await this.workspaceManager.updateMission(missionId, { planId });
    } else {
      const m = this.inMemoryMissions.get(missionId);
      if (m) this.inMemoryMissions.set(missionId, { ...m, planId });
    }

    if (previousPlanId) {
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'user_message',
        missionId,
        content: request,
        planId,
        previousPlanId,
        timestamp: new Date().toISOString(),
      });
    }

    const createdTasks: TaskSelect[] = [];
    // Resolve all roles before inserting any task, so invalid defaults cannot
    // leave a partially materialized graph or launch a different specialist.
    const agentProfileIds = await this.resolveTaskProfileIds(missionId, structuredPlan.tasks.map((task) => task.role), options?.agentProfileIds);
    const taskIndexToIds: Map<number, string[]> = new Map();

    // Allocate every task ID before resolving dependencies so forward edges
    // remain attached to their eventual task records.
    for (let i = 0; i < structuredPlan.tasks.length; i++) {
      const taskSpec = structuredPlan.tasks[i];
      const isCandidate = currentExecutionMode === 'candidate'
        && taskSpec.role === 'builder'
        && taskSpec.targetDescriptor?.kind !== 'new_sibling_project';
      const tasksToCreateCount = isCandidate ? 2 : 1;
      taskIndexToIds.set(i, Array.from({ length: tasksToCreateCount }, () => crypto.randomUUID()));
    }

    // Build tasks (and candidate worktrees if candidate mode)
    for (let i = 0; i < structuredPlan.tasks.length; i++) {
      const taskSpec = structuredPlan.tasks[i];
      const requestedProfileId = options?.agentProfileIds?.[taskSpec.role] || taskSpec.agentProfileId;
      const taskAgentProfileId = requestedProfileId
        ? (await this.resolveTaskProfileIds(missionId, [taskSpec.role], { [taskSpec.role]: requestedProfileId }))[taskSpec.role]
        : agentProfileIds[taskSpec.role];
      const isCandidate = currentExecutionMode === 'candidate'
        && taskSpec.role === 'builder'
        && taskSpec.targetDescriptor?.kind !== 'new_sibling_project';
      const tasksToCreateCount = isCandidate ? 2 : 1;
      const taskIdsForIndex = taskIndexToIds.get(i) ?? [];

      // Resolve dependency task IDs from indices
      const dependsOnTaskIds: string[] = [];
      const depIndices = taskSpec.dependsOnIndices ?? (i > 0 ? [i - 1] : []);
      for (const depIdx of depIndices) {
        const parentIds = taskIndexToIds.get(depIdx) ?? [];
        dependsOnTaskIds.push(...parentIds);
      }

      for (let j = 0; j < tasksToCreateCount; j++) {
        const taskId = taskIdsForIndex[j];
        if (taskSpec.displayName || taskSpec.sandboxTier) {
          this.taskPersonas.set(taskId, {
            displayName: taskSpec.displayName,
            sandboxTier: taskSpec.sandboxTier,
            planId,
          });
        }
        const candidateSuffix = isCandidate ? (j === 0 ? ' (Candidate A)' : ' (Candidate B)') : '';
        const title = taskSpec.title + candidateSuffix;
        const worktreeId = isCandidate ? (j === 0 ? `candidate-a-${taskId}` : `candidate-b-${taskId}`) : null;

        let taskRecord: TaskSelect;

        if (this.workspaceManager) {
          taskRecord = await this.workspaceManager.createTask({
            id: taskId,
            missionId,
            planId,
            title,
            description: taskSpec.description,
            status: 'planned',
            priority: taskSpec.priority,
            assignedRole: taskSpec.role,
            agentProfileId: taskAgentProfileId,
            specialty: taskSpec.specialty,
            routePreference: taskSpec.routePreference,
            requiredCapabilities: taskSpec.requiredCapabilities,
            dependsOn: dependsOnTaskIds,
            worktreeId,
            targetDescriptor: taskSpec.targetDescriptor,
            parentTaskId: taskSpec.parentTaskId ?? null,
            accessMode: taskSpec.accessMode ?? (taskSpec.role === 'builder' ? 'workspace-write' : 'read-only'),
            taskBriefJson: taskSpec.taskBrief ?? null,
            revisionOfTaskId: taskSpec.revisionOfTaskId ?? null,
          });
        } else {
          taskRecord = {
            id: taskId,
            missionId,
            planId,
            title,
            description: taskSpec.description,
            status: 'planned',
            priority: taskSpec.priority,
            assignedAgentId: null,
            assignedRole: taskSpec.role,
            requiredCapabilities: taskSpec.requiredCapabilities,
            dependsOn: dependsOnTaskIds,
            worktreeId,
            targetDescriptor: taskSpec.targetDescriptor ?? null,
            agentProfileId: taskAgentProfileId || null,
            specialty: taskSpec.specialty || null,
            routePreference: taskSpec.routePreference || null,
            parentTaskId: taskSpec.parentTaskId ?? null,
            accessMode: taskSpec.accessMode ?? (taskSpec.role === 'builder' ? 'workspace-write' : 'read-only'),
            taskBriefJson: taskSpec.taskBrief ?? null,
            revisionOfTaskId: taskSpec.revisionOfTaskId ?? null,
            createdAt: now,
            updatedAt: now,
            completedAt: null,
          };
        }

        this.inMemoryTasks.set(taskId, taskRecord);
        createdTasks.push(taskRecord);
      }
    }

    // STATE: Planning -> Ready (Plan Generated)
    if (this.workspaceManager) {
      await this.workspaceManager.updateMission(missionId, { status: 'ready' });
    } else {
      const cached = this.inMemoryMissions.get(missionId);
      if (cached) {
        this.inMemoryMissions.set(missionId, { ...cached, status: 'ready', updatedAt: new Date().toISOString() });
      }
    }

    // 3. Emit Plan Generated/Revised events
    this.emitPlanGenerated({
      missionId,
      planId,
      taskCount: createdTasks.length,
      summary: `Generated ${createdTasks.length}-step structured DAG plan for "${request}"`,
    });
    if (previousPlanId) {
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'plan_revised',
        missionId,
        planId,
        previousPlanId,
        reason: options?.researchContextPlanId
          ? `Same-conversation follow-up created a new plan and reused completed research from prior plan ${options.researchContextPlanId}; completed plans were not mutated.`
          : 'Same-conversation follow-up created a fresh execution plan without mixing or mutating prior-turn tasks.',
        changedTaskIds: createdTasks.map((task) => task.id),
        timestamp: new Date().toISOString(),
      });
    }

    const firstTasks = this.dependencyFreeRoots(createdTasks);
    if (options?.previewOnly || options?.workMode === 'plan') {
      if (this.workspaceManager) await this.workspaceManager.updateMission(missionId, { status: 'completed', completedAt: new Date().toISOString() });
      else {
        const mission = this.inMemoryMissions.get(missionId);
        if (mission) this.inMemoryMissions.set(missionId, { ...mission, status: 'completed', completedAt: new Date().toISOString() });
      }
      this.emitMissionCompleted({ missionId, summary: 'Plan prepared without dispatching workers.', tasksCompleted: 0, totalTasks: createdTasks.length });
      return { missionId, planId, tasks: createdTasks, structuredPlan };
    }
    if (createdTasks.length > 0 && firstTasks.length === 0) {
      await this.failBlockedPlan(missionId, planId, createdTasks);
      return {
        missionId,
        planId,
        tasks: createdTasks,
        structuredPlan,
      };
    }

    // 4. Policy Engine check for Plan Approval
    const policyEngine = new PolicyEngine(currentExecutionMode as any);
    const planDecision = currentAutomationPolicy
      ? resolveAutomationAction(currentAutomationPolicy.profile, 'plan', currentAutomationPolicy.overrides)
      : null;
    if (planDecision === 'deny') {
      const reason = 'Mission policy denies plan execution.';
      await this.transitionMissionDiagnostic({ missionId, status: 'failed', reason });
      throw new Error(reason);
    }
    if (options?.preDispatchApproval) {
      if (this.workspaceManager) {
        await this.workspaceManager.updateMission(missionId, { status: 'waiting_for_approval' as MissionStatus });
      } else {
        const cached = this.inMemoryMissions.get(missionId);
        if (cached) this.inMemoryMissions.set(missionId, { ...cached, status: 'waiting_for_approval' as MissionStatus });
      }
      await this.emitApprovalRequested({
        missionId,
        approvalType: options.preDispatchApproval.type,
        description: options.preDispatchApproval.description,
      });
      return { missionId, planId, tasks: createdTasks, structuredPlan };
    }
    const autoApproved = options?.teamLaunch === 'confirm' ? false : planDecision ? planDecision === 'auto' || planDecision === 'review' : await policyEngine.requestApproval(
      'plan', `Approve execution plan with ${createdTasks.length} tasks for: ${request}`);

    if (!autoApproved) {
      // STATE: Planning -> AwaitingPlanApproval (waiting_for_approval)
      await this.emitApprovalRequested({
        missionId,
        approvalType: 'plan',
        description: `Plan with ${createdTasks.length} tasks:\n${createdTasks.map((task) => {
          const specialist = task.specialty
            ? `specialist ${task.specialty}`
            : task.agentProfileId ? `specialist profile ${task.agentProfileId}` : 'default specialist';
          const route = task.routePreference
            ? `${task.routePreference.modelDisplayName}${task.routePreference.routeLabel ? ` — ${task.routePreference.routeLabel}` : ''}`
            : 'scheduler-selected compatible model';
          return `• ${task.title} — ${task.assignedRole || 'worker'}; ${specialist}; model: ${route}`;
        }).join('\n')}`,
      });

      if (this.workspaceManager) {
        await this.workspaceManager.updateMission(missionId, { status: 'waiting_for_approval' as MissionStatus });
      } else {
        const cached = this.inMemoryMissions.get(missionId);
        if (cached) {
          this.inMemoryMissions.set(missionId, { ...cached, status: 'waiting_for_approval' as MissionStatus });
        }
      }

      return {
        missionId,
        planId,
        tasks: createdTasks,
        structuredPlan,
      };
    }

    // 5. STATE: Planning -> Running
    if (this.workspaceManager) {
      await this.workspaceManager.updateMission(missionId, { status: 'running' });
    } else {
      const cached = this.inMemoryMissions.get(missionId);
      if (cached) {
        this.inMemoryMissions.set(missionId, { ...cached, status: 'running', updatedAt: new Date().toISOString() });
      }
    }

    if (!previousPlanId) {
      this.emitMissionStarted({
        missionId,
        workspaceId: this.config.workspacePath || 'default-workspace',
        title: request,
      });
    }

    // Start first ready task(s); a plan without roots was failed before Running.
    // Target preflight and capacity resolution are part of dispatch. Any
    // exception is persisted before it can be swallowed by an event subscriber.
    if (firstTasks.length > 0) {
      try {
        const dispatchableFirstTasks = await this.capacityAllowedTasks(missionId, firstTasks);
        console.info(`[Orchestrator] Mission ${missionId} plan ${planId} dispatching root task(s): ${dispatchableFirstTasks.map((task) => task.id).join(', ')}`);
        for (const taskToStart of dispatchableFirstTasks) {
          try {
            await this.assignTask(taskToStart.id, taskToStart.assignedRole ?? 'researcher');
          } catch (error) {
            await this.transitionMissionDiagnostic({
              missionId,
              taskId: taskToStart.id,
              status: 'failed',
              reason: `Initial task dispatch failed before execution for task ${taskToStart.id}: ${error instanceof Error ? error.message : String(error)}`,
            });
            throw error;
          }
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await this.transitionMissionDiagnostic({
          missionId,
          status: 'failed',
          reason: `Mission dispatch failed before execution: ${reason}`,
        });
        throw error;
      }
    }

    return {
      missionId,
      planId,
      tasks: createdTasks,
      structuredPlan,
    };
  }

  /**
   * Assign task to agent role and emit task events. The agent instance id is
   * allocated before runtime startup so route/worktree/spawn failures are tied to
   * the correct attempt and the UI can show a real preparing subagent immediately.
   */
  async assignTask(taskId: string, agentRole?: AgentRole): Promise<TaskSelect> {
    let task: TaskSelect | null = this.inMemoryTasks.get(taskId) ?? null;

    if (this.workspaceManager) {
      const dbTask = await this.workspaceManager.getTask(taskId);
      if (dbTask) task = dbTask;
    }

    const roleToAssign = agentRole ?? task?.assignedRole ?? 'builder';
    if (this.workspaceManager && task && roleToAssign === 'builder') {
      try {
        await this.workspaceManager.preflightTaskTarget?.(taskId);
      } catch (error) {
        await this.transitionMissionDiagnostic({
          missionId: task.missionId,
          taskId,
          status: 'failed',
          reason: `Builder target preflight failed before execution for task ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
        });
        throw error;
      }
    }
    const agentInstanceId = crypto.randomUUID();

    if (this.workspaceManager && task) {
      task = await this.workspaceManager.updateTask(taskId, {
        status: 'running',
        assignedRole: roleToAssign,
        assignedAgentId: agentInstanceId,
      });
      this.inMemoryTasks.set(taskId, task);
    } else if (task) {
      task = {
        ...task,
        status: 'running',
        assignedRole: roleToAssign,
        assignedAgentId: agentInstanceId,
        updatedAt: new Date().toISOString(),
      };
      this.inMemoryTasks.set(taskId, task);
    }

    const missionId = task?.missionId ?? this.config.missionId ?? '';
    const title = task?.title ?? `Task ${taskId}`;
    const displayRole = roleToAssign.charAt(0).toUpperCase() + roleToAssign.slice(1);
    const persona = this.taskPersonas.get(taskId);
    const attachments = task?.planId ? this.planAttachments.get(task.planId) : undefined;

    this.emitTaskAssigned({
      missionId,
      taskId,
      role: roleToAssign,
      agentInstanceId,
      agentProfileId: task?.agentProfileId,
    });

    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'agent_spawned',
      missionId,
      agentInstanceId,
      role: roleToAssign,
      agentProfileId: task?.agentProfileId || undefined,
      displayName: persona?.displayName || `${displayRole} Agent`,
      spawnReason: `Orchestrator scheduled task: ${title}`,
      taskId,
      workspaceMode: roleToAssign === 'builder' ? 'isolated_worktree' : roleToAssign === 'orchestrator' ? 'shared' : 'read_only',
      timestamp: new Date().toISOString(),
    });

    this.emitTaskCreated({
      missionId,
      taskId,
      title,
      assignedRole: roleToAssign,
      agentInstanceId,
      agentProfileId: task?.agentProfileId,
      specialty: task?.specialty,
      displayName: persona?.displayName,
      sandboxTier: persona?.sandboxTier,
      attachments,
      planId: task?.planId,
      dependsOn: Array.isArray(task?.dependsOn) ? (task.dependsOn as string[]) : undefined,
      parentTaskId: task?.parentTaskId,
      revisionOfTaskId: task?.revisionOfTaskId,
      accessMode: task?.accessMode ?? (roleToAssign === 'builder' ? 'workspace-write' : 'read-only'),
      routePreference: task?.routePreference,
      targetDescriptor: task?.targetDescriptor ?? undefined,
    });

    if (task) return task;

    const now = new Date().toISOString();
    const fallbackTask: TaskSelect = {
      id: taskId,
      missionId,
      planId: '',
      title,
      description: '',
      status: 'running',
      priority: 'medium',
      assignedAgentId: agentInstanceId,
      assignedRole: roleToAssign,
      agentProfileId: null,
      specialty: null,
      routePreference: null,
      requiredCapabilities: [],
      dependsOn: [],
      worktreeId: null,
      targetDescriptor: null,
      parentTaskId: null,
      accessMode: null,
      taskBriefJson: null,
      revisionOfTaskId: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.inMemoryTasks.set(taskId, fallbackTask);
    return fallbackTask;
  }

  private async shouldIgnoreRuntimeTerminalEvent(event: TaskCompleted | TaskFailed): Promise<boolean> {
    const mission = this.workspaceManager
      ? await this.workspaceManager.getMission(event.missionId)
      : this.inMemoryMissions.get(event.missionId);
    if (mission && TERMINAL_MISSION_STATUSES.has(String(mission.status))) return true;

    const task = this.workspaceManager
      ? await this.workspaceManager.getTask(event.taskId)
      : this.inMemoryTasks.get(event.taskId);
    // A higher-level reconciler may persist the current completion before
    // delegating this event; only that matching in-flight handoff may proceed.
    // ISO timestamps have millisecond precision, so equal values are possible.
    const isCurrentCompletionFence = task?.status === 'done'
      && event.type === 'task_completed'
      && Boolean(event.agentInstanceId)
      && task.assignedAgentId === event.agentInstanceId
      && ((task.completedAt !== null && task.completedAt >= event.timestamp)
        || task.updatedAt >= event.timestamp);
    const agentInstanceId = event.agentInstanceId;
    if (agentInstanceId && this.handledRuntimeTerminalSessions.has(agentInstanceId)) return true;
    if (agentInstanceId && task?.assignedAgentId && task.assignedAgentId !== agentInstanceId) return true;

    if (task?.status === 'rejected' && event.type === 'task_failed') {
      const failureKey = `${event.missionId}:${event.taskId}`;
      if (this.reconciledRejectedTaskFailures.has(failureKey)) return true;
      this.reconciledRejectedTaskFailures.add(failureKey);
      try {
        await this.failRejectedTaskMission(event.missionId, event.taskId, event.error);
      } catch (error) {
        this.reconciledRejectedTaskFailures.delete(failureKey);
        throw error;
      }
      return true;
    }

    if (task && TERMINAL_TASK_STATUSES.has(String(task.status)) && !isCurrentCompletionFence) return true;
    if (!agentInstanceId) return false;

    // Fence this runtime attempt before the state transition awaits. Runtime
    // adapters may report both an explicit turn failure and a non-zero process
    // close for the same session, and those events must not schedule two retries.
    this.handledRuntimeTerminalSessions.add(agentInstanceId);
    return false;
  }

  protected async isDirectExecutionPlan(_missionId: string, _planId: string | null | undefined): Promise<boolean> {
    return false;
  }

  /**
   * State Machine Handler: Run when a task completes.
   * Notion Section 20 State Transitions:
   * Running -> Reviewing -> Applying -> Verifying -> Completed
   */
  async handleTaskCompleted(event: TaskCompleted): Promise<void> {
    if (await this.shouldIgnoreRuntimeTerminalEvent(event)) return;

    await this.assertTaskCompletionCurrent(event);

    const { taskId, missionId } = event;
    const now = new Date().toISOString();

    // 1. Mark task completed
    let completedTask: TaskSelect | null = null;
    if (this.workspaceManager) {
      completedTask = await this.workspaceManager.updateTask(taskId, {
        status: 'done',
        completedAt: now,
      });
    }

    const cachedTask = this.inMemoryTasks.get(taskId);
    if (cachedTask) {
      const updatedTask = {
        ...cachedTask,
        status: 'done' as const,
        completedAt: now,
        updatedAt: now,
      };
      this.inMemoryTasks.set(taskId, updatedTask);
      if (!completedTask) completedTask = updatedTask;
    }

    // 2. Fetch only tasks from the completed task's plan/turn. Historical tasks
    // stay persisted for the conversation but must never be scheduled or applied again.
    const activePlanId = completedTask?.planId || null;
    let allTasks: TaskSelect[] = [];
    if (this.workspaceManager) {
      allTasks = this.tasksForPlan(await this.workspaceManager.listTasks(missionId), activePlanId);
    } else {
      allTasks = this.tasksForPlan(
        Array.from(this.inMemoryTasks.values()).filter((t) => t.missionId === missionId),
        activePlanId,
      );
    }

    if (allTasks.length === 0) {
      await this.assertTaskCompletionCurrent(event);
      if (this.workspaceManager && !this.missionActiveRunIds.has(missionId)) {
        const activeMission = await this.workspaceManager.getMission(missionId).catch(() => null);
        if (activeMission?.activeRunId) this.missionActiveRunIds.set(missionId, activeMission.activeRunId);
      }
      this.emitMissionCompleted({
        missionId,
        summary: `Task ${taskId} completed successfully`,
        tasksCompleted: 1,
        totalTasks: 1,
      });
      return;
    }

    const completedTasksCount = allTasks.filter((t) => t.status === 'done').length;
    const terminalTasksCount = allTasks.filter((t) => t.status === 'done' || t.status === 'superseded').length;
    void completedTasksCount;

    // 3. All execution tasks are finished. Review and apply are separate, auditable stages.
    if (terminalTasksCount === allTasks.length) {
      await this.assertTaskCompletionCurrent(event);
      const mission = this.workspaceManager
        ? await this.workspaceManager.getMission(missionId)
        : this.inMemoryMissions.get(missionId);
      if (mission && TERMINAL_MISSION_STATUSES.has(String(mission.status))) return;
      if (mission?.activeRunId) {
        this.missionActiveRunIds.set(missionId, mission.activeRunId);
      }
      const executionMode = (mission?.executionMode || this.config.executionMode || 'balanced') as ExecutionMode;
      const automationPolicy = mission?.automationPolicy as any;
      const directExecution = await this.isDirectExecutionPlan(missionId, activePlanId);
      const hasReviewerTask = allTasks.some((task) => task.assignedRole === 'reviewer');
      const reviewerDone = hasReviewerTask
        ? allTasks.some((task) => task.assignedRole === 'reviewer' && task.status === 'done')
        : directExecution;
      const qaTasks = allTasks.filter((task) => task.assignedRole === 'qa');
      const qaDone = qaTasks.length === 0 || qaTasks.every((task) => task.status === 'done');

      await this.assertTaskCompletionCurrent(event);
      if (this.workspaceManager) await this.workspaceManager.updateMission(missionId, { status: 'reviewing' });
      const cachedMission = this.inMemoryMissions.get(missionId);
      if (cachedMission) this.inMemoryMissions.set(missionId, { ...cachedMission, status: 'reviewing', updatedAt: now });

      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'review_completed',
        missionId,
        taskId,
        reviewerAgentId: hasReviewerTask ? 'reviewer' : 'orchestrator',
        approved: reviewerDone && qaDone,
        findings: reviewerDone && qaDone
          ? directExecution && !hasReviewerTask
            ? 'Direct single-agent execution completed. Changes are ready for the apply policy.'
            : 'Execution, review, and configured QA tasks completed. Changes are ready for the apply policy.'
          : 'Execution finished, but a dedicated Reviewer or required QA task did not complete.',
        timestamp: now,
      });

      if (!reviewerDone || !qaDone) {
        if (this.workspaceManager) await this.workspaceManager.updateMission(missionId, { status: 'blocked' });
        const runId = mission?.activeRunId || this.missionActiveRunIds.get(missionId) || undefined;
        this.emitEvent({
          id: crypto.randomUUID(),
          type: 'mission_failed',
          missionId,
          ...(runId ? { runId } : {}),
          reason: 'Quality gate is incomplete. A dedicated Reviewer and all configured QA tasks must complete before changes can be applied.',
          failedTaskId: taskId,
          timestamp: now,
        });
        return;
      }

      const policyEngine = new PolicyEngine(executionMode as any);
      const applyDecision = automationPolicy
        ? resolveAutomationAction(automationPolicy.profile, 'workspaceApply', automationPolicy.overrides)
        : null;
      if (applyDecision === 'deny') {
        if (this.workspaceManager) await this.workspaceManager.updateMission(missionId, { status: 'blocked' });
        return;
      }
      const applyApproved = applyDecision ? applyDecision === 'auto' : await policyEngine.requestApproval(
        'apply', `Apply ${allTasks.filter((task) => task.assignedRole === 'builder').length} Builder worktree result(s) to the workspace`);

      if (!applyApproved || !this.applyTaskChanges) {
        if (this.workspaceManager) await this.workspaceManager.updateMission(missionId, { status: 'waiting_for_approval' });
        await this.emitApprovalRequested({
          missionId,
          approvalType: 'apply',
          description: this.applyTaskChanges
            ? 'Review packs are ready. Approve applying the Builder worktree changes to the workspace.'
            : 'Review packs are ready, but no deterministic apply coordinator is configured.',
        });
        return;
      }

      // Newer orchestrators own durable apply and post-apply verification.
      // Keep policy/quality checks above shared, but never bypass that owner.
      if (await this.applyAutomaticallyApprovedPlan(event)) return;

      if (this.workspaceManager) await this.workspaceManager.updateMission(missionId, { status: 'applying' });
      const builderTasks = allTasks.filter((task) => task.assignedRole === 'builder' && task.status === 'done');
      for (const builderTask of builderTasks) {
        await this.assertTaskCompletionCurrent(event);
        const result = await this.applyTaskChanges(builderTask.id);
        await this.assertTaskCompletionCurrent(event);
        if (!result.success) {
          if (this.workspaceManager) await this.workspaceManager.updateMission(missionId, { status: 'blocked' });
          this.emitMissionFailed({
            missionId,
            reason: result.output || `Applying task ${builderTask.id} failed.`,
            failedTaskId: builderTask.id,
          });
          return;
        }
        this.emitEvent({
          id: crypto.randomUUID(),
          type: 'changes_applied',
          missionId,
          taskId: builderTask.id,
          filesChanged: result.filesChanged || 0,
          checkpointId: result.checkpointId || '',
          timestamp: new Date().toISOString(),
        });
      }

      if (this.workspaceManager) {
        await this.assertTaskCompletionCurrent(event);
        await this.workspaceManager.updateMission(missionId, { status: 'verifying' });
        await this.assertTaskCompletionCurrent(event);
        await this.workspaceManager.updateMission(missionId, { status: 'completed', completedAt: new Date().toISOString() });
      }
      this.emitMissionCompleted({
        missionId,
        summary: `All ${allTasks.length} tasks completed, quality gates passed, and deterministic apply finished.`,
        tasksCompleted: terminalTasksCount,
        totalTasks: allTasks.length,
      });
      return;
    }

    // 4. Find next executable tasks whose dependencies are terminal.
    const nextTasks = allTasks.filter((t) => {
      if (t.status !== 'planned' && t.status !== 'ready') return false;
      const deps = (t.dependsOn as string[]) || [];
      return deps.every((depId) => {
        const depTask = allTasks.find((item) => item.id === depId);
        return depTask?.status === 'done' || depTask?.status === 'superseded';
      });
    });

    const currentMission = this.workspaceManager
      ? await this.workspaceManager.getMission(missionId)
      : this.inMemoryMissions.get(missionId);
    if (currentMission && TERMINAL_MISSION_STATUSES.has(String(currentMission.status))) return;
    const pendingTasks = allTasks.filter((task) => task.status === 'planned' || task.status === 'ready' || task.status === 'blocked');
    const hasActiveTasks = allTasks.some((task) => ACTIVE_TASK_STATUSES.has(String(task.status)));
    if (nextTasks.length === 0 && pendingTasks.length > 0 && !hasActiveTasks) {
      await this.failBlockedPlan(missionId, activePlanId, pendingTasks);
      return;
    }
    const candidateBuilders = allTasks.filter((task) => task.assignedRole === 'builder' && task.title.includes('(Candidate'));
    const candidateResolved = candidateBuilders.length > 1 && candidateBuilders.some((task) => task.status === 'superseded');
    if (currentMission?.executionMode === 'candidate' && candidateBuilders.length > 1 && !candidateResolved && nextTasks.some((task) => task.assignedRole === 'qa')) {
      if (this.workspaceManager) await this.workspaceManager.updateMission(missionId, { status: 'waiting_for_approval' });
      await this.emitApprovalRequested({
        missionId,
        approvalType: 'candidate_selection',
        description: `Select one Builder candidate before QA: ${candidateBuilders.map((task) => `${task.id} — ${task.title}`).join('; ')}`,
      });
      return;
    }

    for (const task of await this.capacityAllowedTasks(missionId, nextTasks)) {
      if (this.workspaceManager) {
        await this.workspaceManager.updateTask(task.id, { status: 'ready' });
      }
      const cached = this.inMemoryTasks.get(task.id);
      if (cached) {
        this.inMemoryTasks.set(task.id, { ...cached, status: 'ready', updatedAt: new Date().toISOString() });
      }

      await this.assignTask(task.id, task.assignedRole ?? undefined);
    }
  }

  /**
   * Handle task execution failure with retry limits.
   */
  async handleTaskFailed(event: TaskFailed): Promise<void> {
    if (await this.shouldIgnoreRuntimeTerminalEvent(event)) return;

    const { taskId, missionId, error } = event;
    const currentRetries = this.taskRetries.get(taskId) ?? 0;
    const now = new Date().toISOString();

    if (currentRetries < this.maxTaskRetries) {
      const newCount = currentRetries + 1;
      this.taskRetries.set(taskId, newCount);

      console.warn(`[Orchestrator] Task ${taskId} failed (${error}). Retrying (${newCount}/${this.maxTaskRetries})...`);

      // The failed attempt no longer occupies a worker slot. Leave the task
      // ready if another worker currently owns capacity, rather than keeping
      // the dead attempt running and blocking its own retry indefinitely.
      const retryTask = this.workspaceManager
        ? await this.workspaceManager.updateTask(taskId, { status: 'ready', assignedAgentId: null })
        : null;
      if (!retryTask || (await this.capacityAllowedTasks(missionId, [retryTask])).length > 0) await this.assignTask(taskId);
      return;
    }

    if (this.workspaceManager) {
      await this.workspaceManager.updateTask(taskId, { status: 'rejected' });
      await this.workspaceManager.updateMission(missionId, { status: 'failed' });
    }

    const cachedTask = this.inMemoryTasks.get(taskId);
    if (cachedTask) {
      this.inMemoryTasks.set(taskId, { ...cachedTask, status: 'rejected', updatedAt: now });
    }

    const cachedMission = this.inMemoryMissions.get(missionId);
    if (cachedMission) {
      this.inMemoryMissions.set(missionId, { ...cachedMission, status: 'failed', updatedAt: now });
    }
    if (this.workspaceManager) {
      const mission = await this.workspaceManager.getMission(missionId).catch(() => null);
      if (mission?.activeRunId) this.missionActiveRunIds.set(missionId, mission.activeRunId);
    }

    this.emitMissionFailed({
      missionId,
      reason: `Task ${taskId} failed after ${this.maxTaskRetries} retries: ${error}`,
      failedTaskId: taskId,
    });
  }

  /**
   * Request task revision: Sends revision to the same Builder session/attempt (max 3 attempts).
   * Notion Section 20 Transition: Reviewing -> Revising -> Running
   */
  async requestRevision(taskId: string, reason: string): Promise<void> {
    const now = new Date().toISOString();
    let task = this.inMemoryTasks.get(taskId) ?? null;

    if (this.workspaceManager) {
      const dbTask = await this.workspaceManager.getTask(taskId);
      if (dbTask) task = dbTask;
    }

    const missionId = task?.missionId ?? this.config.missionId ?? '';
    const currentAttempts = (this.taskAttempts.get(taskId) ?? 1) + 1;

    if (currentAttempts > this.maxTaskRetries) {
      console.warn(`[Orchestrator] Task ${taskId} exceeded max revision attempts (${this.maxTaskRetries}). Failing mission.`);

      if (this.workspaceManager) {
        const mission = await this.workspaceManager.getMission(missionId).catch(() => null);
        if (mission?.activeRunId) this.missionActiveRunIds.set(missionId, mission.activeRunId);
        await this.workspaceManager.updateTask(taskId, { status: 'rejected' });
        await this.workspaceManager.updateMission(missionId, { status: 'failed' });
      }

      if (task) {
        this.inMemoryTasks.set(taskId, { ...task, status: 'rejected', updatedAt: now });
      }

      this.emitMissionFailed({
        missionId,
        reason: `Task ${taskId} failed after ${this.maxTaskRetries} revision attempts: ${reason}`,
        failedTaskId: taskId,
      });
      return;
    }

    this.taskAttempts.set(taskId, currentAttempts);

    const updatedDescription = (task?.description ?? '') + `\n\n[Revision Attempt ${currentAttempts}]: ${reason}`;

    if (this.workspaceManager) {
      task = await this.workspaceManager.updateTask(taskId, {
        status: 'revision_requested',
        description: updatedDescription,
      });
      await this.workspaceManager.updateMission(missionId, { status: 'revising' });
    }

    if (task) {
      this.inMemoryTasks.set(taskId, {
        ...task,
        status: 'revision_requested',
        description: updatedDescription,
        updatedAt: now,
      });
    }

    const cachedMission = this.inMemoryMissions.get(missionId);
    if (cachedMission) {
      this.inMemoryMissions.set(missionId, { ...cachedMission, status: 'revising', updatedAt: now });
    }

    // Re-assign task to the same Builder role with a fresh correlated runtime attempt id.
    await this.assignTask(taskId, task?.assignedRole ?? 'builder');
  }

  protected applyOperationForTask(
    missionId: string,
    planId: string | null | undefined,
    taskId: string,
    options?: ApplyTaskChangesContext,
  ): ApplyTaskChangesContext {
    return applyOperationForTask(missionId, planId, taskId, options);
  }

  async handleApprovalDecision(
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
    },
  ): Promise<void> {
    if (!this.workspaceManager) {
      throw new Error('Approval decisions require a WorkspaceManager.');
    }

    const mission = await this.workspaceManager.getMission(missionId);
    if (mission?.activeRunId) {
      this.missionActiveRunIds.set(missionId, mission.activeRunId);
    }
    if ((options?.expectedPlanId && options.expectedPlanId !== mission?.planId)
      || (options?.expectedRunId && options.expectedRunId !== mission?.activeRunId)) {
      throw new Error('The approval no longer belongs to the current plan/run.');
    }
    if (mission && TERMINAL_MISSION_STATUSES.has(String(mission.status))) {
      throw new Error(`Mission '${missionId}' is already ${mission.status} and cannot resume an approval action.`);
    }

    if (!approved) {
      await this.workspaceManager.updateMission(missionId, { status: 'blocked' });
      return;
    }

    if (approvalType === 'candidate_selection') {
      if (!options?.selectedCandidateId) throw new Error('selectedCandidateId is required to approve a candidate selection.');
      await this.selectCandidate(missionId, options.selectedCandidateId, options.reason || 'Selected by the user after candidate review.');
      return;
    }

    if (approvalType === 'plan' || approvalType === 'worker_route') {
      const tasks = this.tasksForPlan(await this.workspaceManager.listTasks(missionId), mission?.planId);
      const pending = tasks.filter((task) => task.status === 'planned' || task.status === 'ready' || task.status === 'blocked');
      const roots = this.dependencyFreeRoots(pending);
      if (pending.length > 0 && roots.length === 0) {
        await this.failBlockedPlan(missionId, mission?.planId || tasks[0]?.planId || null, pending);
        return;
      }
      await this.workspaceManager.updateMission(missionId, { status: 'running' });
      const dispatchableRoots = await this.capacityAllowedTasks(missionId, roots);
      console.info(`[Orchestrator] Mission ${missionId} plan ${mission?.planId || tasks[0]?.planId || 'unknown'} dispatching root task(s): ${dispatchableRoots.map((task) => task.id).join(', ') || 'none'}`);
      for (const task of dispatchableRoots) {
        await this.assignTask(task.id, task.assignedRole ?? undefined);
      }
      return;
    }

    if (approvalType === 'apply') {
      if (!this.applyTaskChanges) {
        throw new Error('No deterministic apply coordinator is configured.');
      }
      const tasks = this.tasksForPlan(await this.workspaceManager.listTasks(missionId), mission?.planId);
      const incomplete = tasks.filter((task) => task.status !== 'done');
      if (incomplete.length > 0) {
        throw new Error('Changes cannot be applied while mission tasks are incomplete.');
      }
      const reviewerDone = tasks.some((task) => task.assignedRole === 'reviewer' && task.status === 'done');
      const qaTasks = tasks.filter((task) => task.assignedRole === 'qa');
      if (!reviewerDone || !qaTasks.every((task) => task.status === 'done')) {
        throw new Error('Reviewer and configured QA quality gates must pass before apply.');
      }

      await this.workspaceManager.updateMission(missionId, { status: 'applying' });
      for (const task of tasks.filter((item) => item.assignedRole === 'builder' && item.status === 'done')) {
        const operation = this.applyOperationForTask(missionId, mission?.planId, task.id, options);
        const result = await this.applyTaskChanges(task.id, operation);
        if (!result.success) {
          await this.workspaceManager.updateMission(missionId, { status: 'blocked' });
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
      await this.workspaceManager.updateMission(missionId, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
      this.emitMissionCompleted({
        missionId,
        summary: `All ${tasks.length} tasks completed, quality gates passed, and approved changes were applied.`,
        tasksCompleted: tasks.length,
        totalTasks: tasks.length,
      });
      return;
    }

    throw new Error(`Approval type '${approvalType}' does not have a resumable action.`);
  }

  protected async applyAutomaticallyApprovedPlan(_event: TaskCompleted): Promise<boolean> {
    return false;
  }

  async selectCandidate(missionId: string, selectedTaskId: string, reason: string): Promise<void> {
    if (!this.workspaceManager) throw new Error('Candidate selection requires a WorkspaceManager.');
    const mission = await this.workspaceManager.getMission(missionId);
    if (mission?.activeRunId) {
      this.missionActiveRunIds.set(missionId, mission.activeRunId);
    }
    if (!mission) throw new Error(`Mission '${missionId}' was not found.`);
    if (TERMINAL_MISSION_STATUSES.has(String(mission.status))) throw new Error(`Mission '${missionId}' is already ${mission.status}.`);
    if (mission.executionMode !== 'candidate') throw new Error('Candidate selection is only valid for missions in Candidate mode.');
    const tasks = this.tasksForPlan(await this.workspaceManager.listTasks(missionId), mission.planId);
    const candidates = tasks.filter((task) => task.assignedRole === 'builder' && task.title.includes('(Candidate'));
    if (candidates.length < 2) throw new Error('This mission does not contain multiple Builder candidates.');
    const selected = candidates.find((task) => task.id === selectedTaskId);
    if (!selected) throw new Error(`Builder candidate '${selectedTaskId}' was not found in this mission.`);
    if (selected.status !== 'done') throw new Error('Only a completed Builder candidate can be selected.');
    if (!selected.worktreeId) throw new Error('The selected candidate does not have an isolated worktree result.');

    for (const candidate of candidates) {
      await this.workspaceManager.updateTask(candidate.id, {
        status: candidate.id === selectedTaskId ? 'done' : 'superseded',
      });
    }
    await this.workspaceManager.updateMission(missionId, { status: 'running' });
    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'candidate_selected',
      missionId,
      taskId: selectedTaskId,
      selectedCandidateId: selectedTaskId,
      reason,
      timestamp: new Date().toISOString(),
    });

    const refreshed = this.tasksForPlan(await this.workspaceManager.listTasks(missionId), mission.planId);
    const nextTasks = refreshed.filter((task) => {
      if (task.status !== 'planned' && task.status !== 'ready') return false;
      return ((task.dependsOn as string[]) || []).every((dependencyId) => {
        const dependency = refreshed.find((item) => item.id === dependencyId);
        return dependency?.status === 'done' || dependency?.status === 'superseded';
      });
    });
    for (const task of await this.capacityAllowedTasks(missionId, nextTasks)) await this.assignTask(task.id, task.assignedRole ?? undefined);
  }

  async retryTask(taskId: string): Promise<TaskSelect> {
    let task: TaskSelect | null = this.inMemoryTasks.get(taskId) ?? null;
    if (this.workspaceManager) task = await this.workspaceManager.getTask(taskId);
    const missionId = task?.missionId;
    if (missionId) {
      const mission = this.workspaceManager
        ? await this.workspaceManager.getMission(missionId)
        : this.inMemoryMissions.get(missionId);
      if (mission && task?.planId && mission.planId && task.planId !== mission.planId) {
        throw new Error(`Task '${taskId}' belongs to a previous conversation turn and cannot be retried as part of the active plan.`);
      }
      if (mission && (mission.status === 'completed' || mission.status === 'cancelled')) {
        throw new Error(`Mission '${missionId}' is ${mission.status}; its tasks cannot be retried.`);
      }
    }
    this.taskRetries.set(taskId, 0);
    this.taskAttempts.set(taskId, 1);
    if (missionId && task && (await this.capacityAllowedTasks(missionId, [task])).length === 0) {
      throw new Error(`Mission '${missionId}' has no available worker capacity for task '${taskId}'.`);
    }
    return await this.assignTask(taskId);
  }

  async getMissionState(missionId: string): Promise<{
    mission: MissionSelect | null;
    tasks: TaskSelect[];
  }> {
    let mission: MissionSelect | null = this.inMemoryMissions.get(missionId) ?? null;
    let tasksList: TaskSelect[] = Array.from(this.inMemoryTasks.values()).filter((t) => t.missionId === missionId);

    if (this.workspaceManager) {
      const dbMission = await this.workspaceManager.getMission(missionId);
      if (dbMission) mission = dbMission;
      const dbTasks = await this.workspaceManager.listTasks(missionId);
      if (dbTasks.length > 0) tasksList = dbTasks;
    }

    return { mission, tasks: this.tasksForPlan(tasksList, mission?.planId) };
  }

  async applyOrReject(taskId: string, decision: 'apply' | 'reject'): Promise<void> {
    if (this.workspaceManager) {
      await this.workspaceManager.updateTask(taskId, {
        status: decision === 'apply' ? 'done' : 'rejected',
      });
    }
  }
}

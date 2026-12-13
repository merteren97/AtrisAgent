import { create } from 'zustand';
import type {
  OrchestratorRoutingDefaults,
  RuntimeAdapterCapabilities,
} from '@atris-agent-code/domain';
import { apiRequest } from '@/lib/api-client';

export type CanvasViewMode = 'dag' | 'swimlane' | 'pipeline';
export type OrchestratorLayoutPreset = 'chat' | 'split' | 'canvas';

export interface GraphTaskRoutePreference {
  modelCatalogId?: string;
  accountProfileId?: string;
  reasoningLevel?: string;
  fallbackCatalogIds?: string[];
  selectionMode?: string;
  modelDisplayName?: string;
  routeLabel?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface GraphTaskBrief {
  objective?: string;
  rationale?: string;
  role?: string;
  displayName?: string;
  specialty?: string;
  scope?: {
    allowedPaths?: string[];
    forbiddenPaths?: string[];
    nonGoals?: string[];
  };
  context?: {
    artifactRefs?: string[];
    relevantFiles?: string[];
    establishedFacts?: string[];
    unresolvedQuestions?: string[];
  };
  deliverables?: string[];
  acceptanceCriteria?: string[];
  escalationConditions?: string[];
  accessMode?: 'read-only' | 'workspace-write' | string;
  revisionOfTaskId?: string;
  revisionRound?: number;
  [key: string]: unknown;
}

export interface GraphTaskNode {
  id: string;
  missionId: string;
  planId: string | null;
  title: string;
  description: string;
  status: string;
  priority: number;
  assignedAgentId: string | null;
  assignedRole: string | null;
  agentProfileId: string | null;
  specialty: string | null;
  routePreference: GraphTaskRoutePreference | null;
  requiredCapabilities: string[];
  dependsOn: string[];
  worktreeId: string | null;
  targetDescriptor: Record<string, unknown> | null;
  parentTaskId?: string | null;
  accessMode?: 'read-only' | 'workspace-write' | string | null;
  taskBrief?: GraphTaskBrief | null;
  taskBriefJson?: GraphTaskBrief | null;
  revisionOfTaskId?: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface GraphDependencyEdge {
  id: string;
  taskId: string;
  dependsOnTaskId: string;
}

export interface GraphAttempt {
  id: string;
  taskId: string;
  missionId: string;
  agentInstanceId: string;
  agentProfileId: string | null;
  attemptNumber: number;
  status: string;
  worktreePath: string | null;
  runtimeSessionId: string | null;
  providerSessionId: string | null;
  heartbeatAt: string | null;
  leaseExpiresAt: string | null;
  retryable: boolean;
  claimedAt: string | null;
  startedAt: string;
  completedAt: string | null;
  error: string | null;
  resultSummary: string | null;
  routeAdapterId: string | null;
  routeProvider: string | null;
  routeAccountProfileId: string | null;
  routeModelCatalogId: string | null;
  routeRuntimeModelId: string | null;
  routeReasoningLevel: string | null;
  routeSource: string | null;
  routeSelectionMode: string | null;
}

export interface GraphAgent {
  id: string;
  missionId: string;
  role: string;
  sandboxTier: 'inspect' | 'implement' | 'verify' | string;
  profileId: string | null;
  agentProfileId: string | null;
  modelProfileId: string;
  modelCatalogId?: string | null;
  reasoningLevel?: string | null;
  accessMode?: 'read-only' | 'workspace-write' | string | null;
  accountProfileId: string;
  runtimeAdapterId: string;
  sessionId: string | null;
  status: string;
  taskId: string | null;
  parentAgentId: string | null;
  displayName: string | null;
  specialty: string | null;
  spawnReason: string | null;
  statusMessage: string | null;
  progress: number | null;
  workspaceMode: string | null;
  worktreeId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface GraphApproval {
  id: string;
  missionId: string;
  taskId: string | null;
  runId: string | null;
  type: string;
  description: string;
  status: string;
  decidedBy: string | null;
  requestedDecision: string | null;
  executionError: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface GraphQuestion {
  id: string;
  missionId?: string;
  question?: string;
  status?: string;
  options?: unknown[];
  [key: string]: unknown;
}

export interface GraphDirective {
  id: string;
  missionId: string;
  turnId: string | null;
  targetAgentId: string | null;
  delivery: string;
  content: string;
  attachmentIds: string[];
  status: string;
  createdAt: string;
  appliedAt: string | null;
}

export interface GraphAgentMessage {
  id: string;
  missionId: string;
  fromAgentId: string;
  toAgentId: string;
  content: string;
  kind: string;
  replyToMessageId?: string | null;
  taskId?: string | null;
  deliveryMode?: string | null;
  status?: string;
  createdAt: string;
  readAt?: string | null;
}

export interface GraphArtifact {
  id: string;
  taskId?: string | null;
  agentInstanceId?: string | null;
  type: string;
  name: string;
  path?: string | null;
  contentHash?: string | null;
  sizeBytes?: number | null;
  createdAt: string;
}

export interface GraphSupervisorDecision {
  id: string;
  decisionId?: string;
  sequence?: number | null;
  epoch: number;
  kind: string;
  summary: string;
  affectedTaskIds?: string[];
  artifactIds?: string[];
  timestamp: string;
}

export interface GraphTaskOutcome {
  taskId: string;
  agentInstanceId?: string | null;
  role?: string | null;
  execution: string;
  verdict?: 'pass' | 'fail' | 'blocked_by_env' | 'inconclusive' | string;
  summary: string;
  findingCount?: number;
  retryable?: boolean;
  timestamp?: string;
}

export interface GraphMissionSummary {
  id: string;
  workspaceId: string;
  title: string;
  description: string;
  status: string;
  teamTemplateId?: string | null;
  planId: string | null;
  activeRunId: string | null;
  executionMode?: string | null;
  automationPolicy?: Record<string, unknown> | null;
  orchestrationMode?: string | null;
  directSingleAgent?: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface MissionGraphSnapshot {
  sequence: number;
  mission: GraphMissionSummary;
  activePlanId: string | null;
  orchestrationMode?: string | null;
  directSingleAgent?: boolean;
  plans: Array<{ id: string; isActive: boolean; taskCount: number }>;
  runs: Array<{
    id: string;
    missionId: string;
    turnId: string | null;
    commandId: string | null;
    status: string;
    planId: string | null;
    startedAt: string;
    completedAt: string | null;
    error: string | null;
    heartbeatAt: string | null;
  }>;
  turns: Array<Record<string, unknown>>;
  tasks: GraphTaskNode[];
  dependencies: GraphDependencyEdge[];
  attempts: GraphAttempt[];
  agents: GraphAgent[];
  approvals: GraphApproval[];
  questions: GraphQuestion[];
  directives: GraphDirective[];
  messages?: GraphAgentMessage[];
  artifacts?: GraphArtifact[];
  decisions?: GraphSupervisorDecision[];
  taskOutcomes?: Record<string, GraphTaskOutcome>;
  runtimeCapabilities?: Record<string, RuntimeAdapterCapabilities>;
  routingDefaults?: OrchestratorRoutingDefaults;
}

export const ORCHESTRATOR_NODE_ID = '__orchestrator__';
export const VERIFICATION_GATE_ID = '__verification_gate__';

export type SchematicEdgeKind = 'dependency' | 'hierarchy' | 'root' | 'gate';

export interface SchematicGraphStructure {
  activeTasks: GraphTaskNode[];
  rawEdges: Array<{ id: string; source: string; target: string; kind?: SchematicEdgeKind }>;
  layoutNodes: Array<{ id: string; width: number; height: number }>;
  hasGate: boolean;
  builderTasks: GraphTaskNode[];
  structuralKey: string;
}

export function findAgentForTask(
  agents: GraphAgent[],
  taskId?: string | null,
  assignedAgentId?: string | null,
): GraphAgent | undefined {
  if (assignedAgentId) {
    const assigned = agents.find((a) => a.id === assignedAgentId);
    if (assigned) return assigned;
  }
  if (!taskId) return undefined;
  for (let i = agents.length - 1; i >= 0; i -= 1) {
    if (agents[i]?.taskId === taskId) return agents[i];
  }
  return undefined;
}

export function selectActivePlanTasks(snapshot: MissionGraphSnapshot): GraphTaskNode[] {
  return snapshot.activePlanId
    ? snapshot.tasks.filter((task) => task.planId === snapshot.activePlanId || !task.planId)
    : snapshot.tasks;
}

export function resolveAutoLayoutPreset(
  snapshot: MissionGraphSnapshot | undefined,
  currentPreset: OrchestratorLayoutPreset,
  hasUserOverride: boolean,
): OrchestratorLayoutPreset {
  if (!snapshot || hasUserOverride) return currentPreset;
  const direct = snapshot.directSingleAgent ?? snapshot.mission.directSingleAgent;
  const activeCount = selectActivePlanTasks(snapshot).length;
  if (direct === true && activeCount <= 1) {
    return 'chat';
  }
  if (currentPreset === 'chat' && (activeCount > 1 || direct === false)) {
    return 'split';
  }
  return currentPreset;
}

export function buildSchematicGraphStructure(
  snapshot: MissionGraphSnapshot,
): SchematicGraphStructure {
  const activeTasks = selectActivePlanTasks(snapshot);
  const taskIds = new Set(activeTasks.map((t) => t.id));
  const incomingCounts = new Map<string, number>();
  const edgeKeys = new Set<string>();
  const rawEdges: Array<{ id: string; source: string; target: string; kind?: SchematicEdgeKind }> = [];

  const pushEdge = (source: string, target: string, id: string, kind: SchematicEdgeKind) => {
    if (!taskIds.has(source) || !taskIds.has(target)) return;
    if (source === target) return;
    const key = `${source}->${target}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    rawEdges.push({ id, source, target, kind });
    incomingCounts.set(target, (incomingCounts.get(target) || 0) + 1);
  };

  for (const dep of snapshot.dependencies) {
    pushEdge(dep.dependsOnTaskId, dep.taskId, dep.id || `dep:${dep.dependsOnTaskId}->${dep.taskId}`, 'dependency');
  }

  for (const task of activeTasks) {
    if (!Array.isArray(task.dependsOn)) continue;
    for (const depId of task.dependsOn) {
      if (typeof depId !== 'string' || !depId) continue;
      pushEdge(depId, task.id, `dep:${depId}->${task.id}`, 'dependency');
    }
  }

  const agentById = new Map(snapshot.agents.map((a) => [a.id, a]));
  for (const task of activeTasks) {
    if (task.parentTaskId && taskIds.has(task.parentTaskId) && task.parentTaskId !== task.id) {
      pushEdge(task.parentTaskId, task.id, `parent:${task.parentTaskId}->${task.id}`, 'hierarchy');
      continue;
    }
    const agent = findAgentForTask(snapshot.agents, task.id, task.assignedAgentId);
    const parentAgent = agent?.parentAgentId ? agentById.get(agent.parentAgentId) : undefined;
    const parentTaskId = parentAgent?.taskId;
    if (parentTaskId && taskIds.has(parentTaskId) && parentTaskId !== task.id) {
      pushEdge(parentTaskId, task.id, `agent-parent:${parentTaskId}->${task.id}`, 'hierarchy');
    }
  }

  for (const task of activeTasks) {
    if ((incomingCounts.get(task.id) || 0) === 0) {
      rawEdges.push({
        id: `root->${task.id}`,
        source: ORCHESTRATOR_NODE_ID,
        target: task.id,
        kind: 'root',
      });
    }
  }

  const builderTasks = activeTasks.filter((task) => {
    const agent = findAgentForTask(snapshot.agents, task.id, task.assignedAgentId);
    return (agent?.role || task.assignedRole) === 'builder';
  });

  const hasGate = builderTasks.length > 0;
  if (hasGate) {
    const hasOutgoingTaskEdge = new Set(
      rawEdges
        .filter((e) => taskIds.has(e.source) && taskIds.has(e.target))
        .map((e) => e.source),
    );
    for (const task of activeTasks) {
      if (!hasOutgoingTaskEdge.has(task.id)) {
        rawEdges.push({
          id: `${task.id}->gate`,
          source: task.id,
          target: VERIFICATION_GATE_ID,
          kind: 'gate',
        });
      }
    }
  }

  const layoutNodes = [
    { id: ORCHESTRATOR_NODE_ID, width: 256, height: 124 },
    ...activeTasks.map((t) => ({ id: t.id, width: 276, height: 138 })),
    ...(hasGate ? [{ id: VERIFICATION_GATE_ID, width: 216, height: 76 }] : []),
  ];

  const structuralKey = `${layoutNodes.map((n) => n.id).sort().join(',')}|${rawEdges
    .map((e) => `${e.source}->${e.target}:${e.kind || 'dependency'}`)
    .sort()
    .join(',')}`;

  return { activeTasks, rawEdges, layoutNodes, hasGate, builderTasks, structuralKey };
}

export interface TaskRouteUpdateInput {
  modelCatalogId: string;
  reasoningLevel?: string;
  accountProfileId?: string;
}

interface OrchestrationGraphState {
  snapshotsByMission: Record<string, MissionGraphSnapshot>;
  loadingByMission: Record<string, boolean>;
  errorByMission: Record<string, string | null>;
  latestThoughtByAgent: Record<string, string>;
  orchestratorThoughtByMission: Record<string, string>;
  outcomeByTaskId: Record<string, GraphTaskOutcome>;
  userLayoutOverrideByMission: Record<string, boolean>;
  selectedNodeId: string | null;
  selectedAgentId: string | null;
  canvasMode: CanvasViewMode;
  layoutPreset: OrchestratorLayoutPreset;
  hydrateMissionGraph: (missionId: string) => Promise<void>;
  applyMissionEvent: (missionId: string, event: Record<string, unknown>) => void;
  selectNode: (nodeId: string | null, agentId?: string | null) => void;
  setCanvasMode: (mode: CanvasViewMode) => void;
  setLayoutPreset: (
    preset: OrchestratorLayoutPreset,
    options?: { missionId?: string; manual?: boolean },
  ) => void;
  syncAutoLayoutForMission: (missionId: string) => void;
  updateTaskRoute: (missionId: string, taskId: string, route: TaskRouteUpdateInput) => Promise<void>;
}

const HYDRATE_THROTTLE_MS = 450;
const HYDRATE_REFRESH_EVENTS = new Set([
  'stream_gap',
  'plan_generated',
  'plan_revised',
  'task_created',
  'task_assigned',
  'task_split',
  'task_merged',
  'task_completed',
  'task_failed',
  'revision_requested',
  'agent_spawned',
  'agent_completed',
  'approval_requested',
  'approval_responded',
  'artifact_created',
  'task_outcome_recorded',
]);

const hydrateTimers = new Map<string, ReturnType<typeof setTimeout>>();
const lastHydrateAt = new Map<string, number>();
const hydrateRequestCounter = new Map<string, number>();

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function compactThoughtSnippet(raw: unknown, previous?: string): string | undefined {
  if (typeof raw !== 'string') return previous;
  const combined = previous && raw.length < 48 && !raw.includes('\n')
    ? `${previous}${raw}`
    : raw;
  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const tail = lines[lines.length - 1] || combined.trim();
  if (!tail) return previous;
  return tail.length > 180 ? `…${tail.slice(-179)}` : tail;
}

function roleToSandboxTier(role?: string | null): 'inspect' | 'implement' | 'verify' {
  if (role === 'builder') return 'implement';
  if (role === 'reviewer' || role === 'qa') return 'verify';
  return 'inspect';
}

function scheduleThrottledHydration(missionId: string, hydrate: (id: string) => Promise<void>): void {
  const now = Date.now();
  const prev = lastHydrateAt.get(missionId) || 0;
  const elapsed = now - prev;

  if (elapsed >= HYDRATE_THROTTLE_MS && !hydrateTimers.has(missionId)) {
    lastHydrateAt.set(missionId, now);
    void hydrate(missionId);
    return;
  }

  if (hydrateTimers.has(missionId)) return;
  const delay = Math.max(50, HYDRATE_THROTTLE_MS - elapsed);
  const timer = setTimeout(() => {
    hydrateTimers.delete(missionId);
    lastHydrateAt.set(missionId, Date.now());
    void hydrate(missionId);
  }, delay);
  hydrateTimers.set(missionId, timer);
}

export function resetOrchestrationGraphThrottle(): void {
  for (const timer of hydrateTimers.values()) clearTimeout(timer);
  hydrateTimers.clear();
  lastHydrateAt.clear();
  hydrateRequestCounter.clear();
}

function patchTaskInList(
  tasks: GraphTaskNode[],
  taskId: string | undefined,
  patch: Partial<GraphTaskNode>,
): GraphTaskNode[] {
  if (!taskId) return tasks;
  let changed = false;
  const next = tasks.map((task) => {
    if (task.id !== taskId) return task;
    changed = true;
    return { ...task, ...patch };
  });
  return changed ? next : tasks;
}

function upsertAgentInList(
  agents: GraphAgent[],
  event: Record<string, unknown>,
  patch: Partial<GraphAgent>,
): GraphAgent[] {
  const agentId = str(event.agentInstanceId);
  if (!agentId) return agents;
  const runtimeAdapterId = str(event.runtimeAdapterId) || str(event.runtimeType);
  const modelCatalogId = str(event.modelCatalogId);
  const reasoningLevel = str(event.reasoningLevel);
  const accessMode = str(event.accessMode);
  const modelProfileId = str(event.runtimeModelId) || str(event.model);
  const existing = agents.find((agent) => agent.id === agentId);
  if (existing) {
    return agents.map((agent) => (agent.id === agentId
      ? {
          ...agent,
          ...(runtimeAdapterId ? { runtimeAdapterId } : {}),
          ...(modelCatalogId ? { modelCatalogId } : {}),
          ...(reasoningLevel ? { reasoningLevel } : {}),
          ...(accessMode ? { accessMode } : {}),
          ...(modelProfileId ? { modelProfileId } : {}),
          ...patch,
        }
      : agent));
  }
  const role = str(event.role) || str(event.agentRole) || 'builder';
  const created: GraphAgent = {
    id: agentId,
    missionId: str(event.missionId) || '',
    role,
    sandboxTier: roleToSandboxTier(role),
    profileId: str(event.profileId) ?? null,
    agentProfileId: str(event.agentProfileId) ?? null,
    modelProfileId: modelProfileId || '',
    modelCatalogId: modelCatalogId ?? null,
    reasoningLevel: reasoningLevel ?? null,
    accessMode: accessMode ?? null,
    accountProfileId: str(event.accountProfileId) || '',
    runtimeAdapterId: runtimeAdapterId || '',
    sessionId: str(event.sessionId) ?? null,
    status: patch.status || 'idle',
    taskId: str(event.taskId) ?? null,
    parentAgentId: str(event.parentAgentId) ?? null,
    displayName: str(event.displayName) ?? null,
    specialty: str(event.specialty) ?? null,
    spawnReason: str(event.spawnReason) ?? null,
    statusMessage: patch.statusMessage ?? null,
    progress: patch.progress ?? null,
    workspaceMode: str(event.workspaceMode) ?? null,
    worktreeId: str(event.worktreePath) ?? null,
    startedAt: patch.startedAt ?? null,
    completedAt: patch.completedAt ?? null,
    createdAt: str(event.timestamp) || new Date().toISOString(),
    ...patch,
  };
  return [...agents, created];
}

export const useOrchestrationGraphStore = create<OrchestrationGraphState>((set, get) => ({
  snapshotsByMission: {},
  loadingByMission: {},
  errorByMission: {},
  latestThoughtByAgent: {},
  orchestratorThoughtByMission: {},
  outcomeByTaskId: {},
  userLayoutOverrideByMission: {},
  selectedNodeId: null,
  selectedAgentId: null,
  canvasMode: 'dag',
  layoutPreset: 'split',

  hydrateMissionGraph: async (missionId: string) => {
    if (!missionId) return;
    const requestToken = (hydrateRequestCounter.get(missionId) || 0) + 1;
    hydrateRequestCounter.set(missionId, requestToken);
    set((state) => ({
      loadingByMission: { ...state.loadingByMission, [missionId]: true },
      errorByMission: { ...state.errorByMission, [missionId]: null },
    }));
    try {
      const snapshot = await apiRequest<MissionGraphSnapshot>(
        `/missions/${encodeURIComponent(missionId)}/graph`,
      );
      if (hydrateRequestCounter.get(missionId) !== requestToken) {
        return;
      }
      set((state) => {
        const existing = state.snapshotsByMission[missionId];
        if (existing && snapshot.sequence < existing.sequence) {
          return {
            loadingByMission: { ...state.loadingByMission, [missionId]: false },
            errorByMission: { ...state.errorByMission, [missionId]: null },
          };
        }
        const selectedTask = state.selectedNodeId
          ? snapshot.tasks.find((t) => t.id === state.selectedNodeId)
          : undefined;
        const nextSelectedAgentId =
          selectedTask?.assignedAgentId && selectedTask.assignedAgentId !== state.selectedAgentId
            ? selectedTask.assignedAgentId
            : state.selectedAgentId;
        const nextOutcomeByTaskId = snapshot.taskOutcomes
          ? { ...state.outcomeByTaskId, ...snapshot.taskOutcomes }
          : state.outcomeByTaskId;
        const nextLayoutPreset = resolveAutoLayoutPreset(
          snapshot,
          state.layoutPreset,
          Boolean(state.userLayoutOverrideByMission[missionId]),
        );
        return {
          snapshotsByMission: { ...state.snapshotsByMission, [missionId]: snapshot },
          outcomeByTaskId: nextOutcomeByTaskId,
          loadingByMission: { ...state.loadingByMission, [missionId]: false },
          errorByMission: { ...state.errorByMission, [missionId]: null },
          ...(nextLayoutPreset !== state.layoutPreset ? { layoutPreset: nextLayoutPreset } : {}),
          ...(nextSelectedAgentId !== state.selectedAgentId ? { selectedAgentId: nextSelectedAgentId } : {}),
        };
      });
    } catch (error) {
      if (hydrateRequestCounter.get(missionId) !== requestToken) {
        return;
      }
      set((state) => ({
        loadingByMission: { ...state.loadingByMission, [missionId]: false },
        errorByMission: {
          ...state.errorByMission,
          [missionId]: error instanceof Error ? error.message : 'Failed to load mission graph',
        },
      }));
    }
  },

  applyMissionEvent: (missionId: string, event: Record<string, unknown>) => {
    if (!missionId || !event || typeof event.type !== 'string') return;
    const eventType = event.type;
    const eventSeq = typeof event.sequence === 'number' ? event.sequence : undefined;
    const currentSnapshot = get().snapshotsByMission[missionId];

    if (currentSnapshot && eventSeq !== undefined && eventSeq <= currentSnapshot.sequence) {
      return;
    }

    if (HYDRATE_REFRESH_EVENTS.has(eventType)) {
      scheduleThrottledHydration(missionId, get().hydrateMissionGraph);
    }

    if (!currentSnapshot) return;

    const timestamp = str(event.timestamp) || new Date().toISOString();
    let nextActivePlanId = currentSnapshot.activePlanId;
    let nextOrchestrationMode = currentSnapshot.orchestrationMode;
    let nextDirectSingleAgent = currentSnapshot.directSingleAgent;
    let nextMission = currentSnapshot.mission;
    let nextTasks = currentSnapshot.tasks;
    let nextDependencies = currentSnapshot.dependencies;
    let nextAgents = currentSnapshot.agents;
    let nextApprovals = currentSnapshot.approvals;
    let nextDirectives = currentSnapshot.directives;
    let nextMessages = currentSnapshot.messages;
    let nextArtifacts = currentSnapshot.artifacts;
    let nextDecisions = currentSnapshot.decisions;
    let nextTaskOutcomes = currentSnapshot.taskOutcomes;
    let thoughtPatch: { agentId?: string; isOrchestrator?: boolean; snippet?: string } | undefined;
    let recordedOutcome: GraphTaskOutcome | undefined;

    switch (eventType) {
      case 'mission_started':
        nextMission = { ...nextMission, status: 'running', updatedAt: timestamp };
        break;
      case 'mission_completed':
        nextMission = { ...nextMission, status: 'completed', completedAt: timestamp, updatedAt: timestamp };
        break;
      case 'mission_failed':
        nextMission = { ...nextMission, status: 'failed', updatedAt: timestamp };
        break;
      case 'mission_cancelled':
        nextMission = { ...nextMission, status: 'cancelled', updatedAt: timestamp };
        break;
      case 'plan_generated': {
        const planId = str(event.planId);
        if (planId) {
          nextActivePlanId = planId;
          nextMission = { ...nextMission, planId, updatedAt: timestamp };
        }
        const mode = str(event.orchestrationMode);
        if (mode) {
          nextOrchestrationMode = mode;
          nextMission = { ...nextMission, orchestrationMode: mode };
        }
        if (typeof event.directSingleAgent === 'boolean') {
          nextDirectSingleAgent = event.directSingleAgent;
          nextMission = { ...nextMission, directSingleAgent: event.directSingleAgent };
        }
        break;
      }
      case 'plan_revised': {
        const planId = str(event.planId);
        if (planId) {
          nextActivePlanId = planId;
          nextMission = { ...nextMission, planId, updatedAt: timestamp };
        }
        break;
      }
      case 'task_created': {
        const taskId = str(event.taskId);
        const dependsOn = Array.isArray(event.dependsOn)
          ? event.dependsOn.filter((d): d is string => typeof d === 'string' && Boolean(d.trim()))
          : [];
        const resolvedPlanId = str(event.planId) ?? nextActivePlanId ?? nextMission.planId ?? null;
        const routePreference = event.routePreference && typeof event.routePreference === 'object'
          ? (event.routePreference as GraphTaskRoutePreference)
          : (str(event.modelCatalogId) || str(event.reasoningLevel))
            ? {
                ...(str(event.modelCatalogId) ? { modelCatalogId: str(event.modelCatalogId) } : {}),
                ...(str(event.reasoningLevel) ? { reasoningLevel: str(event.reasoningLevel) } : {}),
                ...(str(event.accountProfileId) ? { accountProfileId: str(event.accountProfileId) } : {}),
              }
            : null;
        if (taskId && !nextTasks.some((t) => t.id === taskId)) {
          nextTasks = [
            ...nextTasks,
            {
              id: taskId,
              missionId,
              planId: resolvedPlanId,
              title: str(event.title) || taskId,
              description: str(event.description) || '',
              status: 'ready',
              priority: typeof event.priority === 'number' ? event.priority : 0,
              assignedAgentId: str(event.agentInstanceId) ?? null,
              assignedRole: str(event.assignedRole) ?? null,
              agentProfileId: str(event.agentProfileId) ?? null,
              specialty: str(event.specialty) ?? null,
              routePreference,
              requiredCapabilities: [],
              dependsOn,
              worktreeId: null,
              targetDescriptor: null,
              parentTaskId: str(event.parentTaskId) ?? null,
              accessMode: str(event.accessMode) ?? null,
              revisionOfTaskId: str(event.revisionOfTaskId) ?? null,
              createdAt: timestamp,
              updatedAt: timestamp,
              completedAt: null,
            },
          ];
        } else {
          nextTasks = patchTaskInList(nextTasks, taskId, {
            status: 'ready',
            ...(resolvedPlanId ? { planId: resolvedPlanId } : {}),
            ...(str(event.assignedRole) ? { assignedRole: str(event.assignedRole)! } : {}),
            ...(str(event.agentInstanceId) ? { assignedAgentId: str(event.agentInstanceId)! } : {}),
            ...(dependsOn.length > 0 ? { dependsOn } : {}),
            ...(str(event.parentTaskId) ? { parentTaskId: str(event.parentTaskId)! } : {}),
            ...(str(event.revisionOfTaskId) ? { revisionOfTaskId: str(event.revisionOfTaskId)! } : {}),
            ...(str(event.accessMode) ? { accessMode: str(event.accessMode)! } : {}),
            updatedAt: timestamp,
          });
        }
        if (taskId && dependsOn.length > 0) {
          const existingEdgeKeys = new Set(
            nextDependencies.map((edge) => `${edge.taskId}:${edge.dependsOnTaskId}`),
          );
          const addedEdges: GraphDependencyEdge[] = [];
          for (const depId of dependsOn) {
            if (depId === taskId) continue;
            const key = `${taskId}:${depId}`;
            if (existingEdgeKeys.has(key)) continue;
            existingEdgeKeys.add(key);
            addedEdges.push({
              id: `live:${key}`,
              taskId,
              dependsOnTaskId: depId,
            });
          }
          if (addedEdges.length > 0) {
            nextDependencies = [...nextDependencies, ...addedEdges];
          }
        }
        break;
      }
      case 'task_assigned':
        nextTasks = patchTaskInList(nextTasks, str(event.taskId), {
          status: 'ready',
          ...(str(event.role) ? { assignedRole: str(event.role)! } : {}),
          ...(str(event.agentInstanceId) ? { assignedAgentId: str(event.agentInstanceId)! } : {}),
          updatedAt: timestamp,
        });
        break;
      case 'task_claimed':
        nextTasks = patchTaskInList(nextTasks, str(event.taskId), {
          status: 'claimed',
          ...(str(event.agentInstanceId) ? { assignedAgentId: str(event.agentInstanceId)! } : {}),
          ...(str(event.worktreePath) ? { worktreeId: str(event.worktreePath)! } : {}),
          updatedAt: timestamp,
        });
        break;
      case 'task_completed':
        nextTasks = patchTaskInList(nextTasks, str(event.taskId), {
          status: 'done',
          completedAt: timestamp,
          updatedAt: timestamp,
        });
        if (str(event.agentInstanceId)) {
          nextAgents = upsertAgentInList(nextAgents, event, {
            status: 'completed',
            progress: 100,
            completedAt: timestamp,
          });
        }
        break;
      case 'task_failed':
        nextTasks = patchTaskInList(nextTasks, str(event.taskId), {
          status: 'failed',
          updatedAt: timestamp,
        });
        if (str(event.agentInstanceId)) {
          nextAgents = upsertAgentInList(nextAgents, event, {
            status: 'failed',
            statusMessage: str(event.error) || 'Execution failed',
            completedAt: timestamp,
          });
        }
        break;
      case 'revision_requested':
        nextTasks = patchTaskInList(nextTasks, str(event.taskId), {
          status: 'revision_requested',
          updatedAt: timestamp,
        });
        nextMission = { ...nextMission, status: 'revising', updatedAt: timestamp };
        break;
      case 'agent_spawned':
        nextAgents = upsertAgentInList(nextAgents, event, {
          status: 'idle',
          progress: 0,
        });
        break;
      case 'agent_started':
        nextAgents = upsertAgentInList(nextAgents, event, {
          status: 'running',
          startedAt: timestamp,
        });
        nextTasks = patchTaskInList(nextTasks, str(event.taskId), {
          status: 'running',
          ...(str(event.agentInstanceId) ? { assignedAgentId: str(event.agentInstanceId)! } : {}),
          ...(str(event.role) ? { assignedRole: str(event.role)! } : {}),
          updatedAt: timestamp,
        });
        break;
      case 'agent_progressed':
        nextAgents = upsertAgentInList(nextAgents, event, {
          status: 'running',
          statusMessage: str(event.progress) ?? undefined,
          ...(typeof event.percentage === 'number' ? { progress: event.percentage } : {}),
        });
        break;
      case 'agent_waiting':
        nextAgents = upsertAgentInList(nextAgents, event, {
          status: 'waiting',
          statusMessage: str(event.reason) || 'Waiting',
        });
        break;
      case 'agent_resumed':
        nextAgents = upsertAgentInList(nextAgents, event, {
          status: 'running',
          statusMessage: str(event.reason) || 'Resumed',
        });
        break;
      case 'agent_completed':
        nextAgents = upsertAgentInList(nextAgents, event, {
          status: 'completed',
          progress: 100,
          statusMessage: str(event.summary) || 'Completed',
          completedAt: timestamp,
        });
        break;
      case 'agent_cancelled':
        nextAgents = upsertAgentInList(nextAgents, event, {
          status: 'cancelled',
          statusMessage: str(event.reason) || 'Cancelled',
          completedAt: timestamp,
        });
        nextTasks = patchTaskInList(nextTasks, str(event.taskId), {
          status: 'cancelled',
          updatedAt: timestamp,
        });
        break;
      case 'agent_thought': {
        const agentId = str(event.agentInstanceId);
        const role = str(event.agentRole) || str(event.role);
        const isOrchestrator = role === 'orchestrator'
          || (agentId ? agentId.startsWith('orchestrator-') : true);
        const prevThought = agentId
          ? get().latestThoughtByAgent[agentId]
          : get().orchestratorThoughtByMission[missionId];
        const snippet = compactThoughtSnippet(event.thought, prevThought);
        if (snippet) {
          thoughtPatch = { agentId, isOrchestrator, snippet };
        }
        break;
      }
      case 'agent_message_sent': {
        const msgId = str(event.messageId) || str(event.id) || crypto.randomUUID();
        const currentMessages = nextMessages || [];
        if (!currentMessages.some((m) => m.id === msgId)) {
          const appended: GraphAgentMessage = {
            id: msgId,
            missionId,
            fromAgentId: str(event.fromAgentId) || '',
            toAgentId: str(event.toAgentId) || '',
            content: typeof event.content === 'string' ? event.content : '',
            kind: str(event.kind) || 'message',
            replyToMessageId: str(event.replyToMessageId) ?? null,
            taskId: str(event.taskId) ?? null,
            deliveryMode: str(event.deliveryMode) ?? null,
            status: 'delivered',
            createdAt: timestamp,
            readAt: null,
          };
          nextMessages = [...currentMessages, appended].slice(-200);
        }
        break;
      }
      case 'artifact_created': {
        const artifactId = str(event.artifactId) || str(event.id) || crypto.randomUUID();
        const currentArtifacts = nextArtifacts || [];
        if (!currentArtifacts.some((a) => a.id === artifactId)) {
          const created: GraphArtifact = {
            id: artifactId,
            taskId: str(event.taskId) ?? null,
            agentInstanceId: str(event.agentInstanceId) ?? null,
            type: str(event.artifactType) || 'artifact',
            name: str(event.name) || 'Artifact',
            path: str(event.path) ?? null,
            contentHash: str(event.contentHash) ?? null,
            sizeBytes: typeof event.sizeBytes === 'number' ? event.sizeBytes : null,
            createdAt: timestamp,
          };
          nextArtifacts = [...currentArtifacts, created];
        }
        break;
      }
      case 'supervisor_decision': {
        const decisionId = str(event.decisionId) || str(event.id) || crypto.randomUUID();
        const currentDecisions = nextDecisions || [];
        if (!currentDecisions.some((d) => d.id === decisionId || d.decisionId === decisionId)) {
          const decision: GraphSupervisorDecision = {
            id: decisionId,
            decisionId,
            sequence: eventSeq ?? null,
            epoch: typeof event.epoch === 'number' ? event.epoch : 0,
            kind: str(event.kind) || 'plan',
            summary: typeof event.summary === 'string' ? event.summary : '',
            affectedTaskIds: Array.isArray(event.affectedTaskIds) ? (event.affectedTaskIds as string[]) : [],
            artifactIds: Array.isArray(event.artifactIds) ? (event.artifactIds as string[]) : [],
            timestamp,
          };
          nextDecisions = [...currentDecisions, decision].slice(-100);
        }
        break;
      }
      case 'task_outcome_recorded': {
        const taskId = str(event.taskId);
        if (taskId) {
          recordedOutcome = {
            taskId,
            agentInstanceId: str(event.agentInstanceId) ?? null,
            role: str(event.role) ?? null,
            execution: str(event.execution) || 'completed',
            ...(str(event.verdict) ? { verdict: str(event.verdict)! } : {}),
            summary: typeof event.summary === 'string' ? event.summary : '',
            ...(typeof event.findingCount === 'number' ? { findingCount: event.findingCount } : {}),
            ...(typeof event.retryable === 'boolean' ? { retryable: event.retryable } : {}),
            timestamp,
          };
          nextTaskOutcomes = { ...(nextTaskOutcomes || {}), [taskId]: recordedOutcome };
        }
        break;
      }
      case 'agent_tool_call':
      case 'tool_call_started':
        if (str(event.agentInstanceId)) {
          nextAgents = upsertAgentInList(nextAgents, event, {
            statusMessage: `Using ${str(event.toolName) || 'tool'}`,
          });
        }
        break;
      case 'tool_call_completed':
        if (str(event.agentInstanceId)) {
          nextAgents = upsertAgentInList(nextAgents, event, {
            statusMessage: `${str(event.toolName) || 'Tool'} ${event.success ? 'completed' : 'failed'}`,
          });
        }
        break;
      case 'file_changed':
        if (str(event.agentInstanceId)) {
          nextAgents = upsertAgentInList(nextAgents, event, {
            statusMessage: `${str(event.changeType) || 'Modified'} ${str(event.path) || ''}`.trim(),
          });
        }
        break;
      case 'approval_requested': {
        const approvalId = str(event.approvalId) || str(event.id);
        nextMission = { ...nextMission, status: 'waiting_for_approval', updatedAt: timestamp };
        if (approvalId && !nextApprovals.some((a) => a.id === approvalId)) {
          nextApprovals = [
            ...nextApprovals,
            {
              id: approvalId,
              missionId,
              taskId: str(event.taskId) ?? null,
              runId: str(event.runId) ?? null,
              type: str(event.approvalType) || 'action',
              description: str(event.description) || 'Approval required',
              status: 'pending',
              decidedBy: null,
              requestedDecision: null,
              executionError: null,
              createdAt: timestamp,
              decidedAt: null,
            },
          ];
        }
        break;
      }
      case 'approval_responded': {
        const approvalId = str(event.approvalId);
        const approved = typeof event.approved === 'boolean' ? event.approved : undefined;
        if (approvalId) {
          nextApprovals = nextApprovals.map((approval) => (
            approval.id === approvalId
              ? {
                  ...approval,
                  status: approved === undefined ? approval.status : approved ? 'approved' : 'rejected',
                  decidedBy: str(event.decidedBy) ?? approval.decidedBy,
                  decidedAt: timestamp,
                }
              : approval
          ));
        }
        break;
      }
      case 'turn_steered': {
        const directiveId = str(event.directiveId) || str(event.id);
        if (directiveId && !nextDirectives.some((d) => d.id === directiveId)) {
          nextDirectives = [
            ...nextDirectives,
            {
              id: directiveId,
              missionId,
              turnId: str(event.turnId) ?? null,
              targetAgentId: str(event.targetAgentId) ?? null,
              delivery: str(event.delivery) || 'steer',
              content: str(event.content) || '',
              attachmentIds: Array.isArray(event.attachmentIds) ? (event.attachmentIds as string[]) : [],
              status: 'queued',
              createdAt: timestamp,
              appliedAt: null,
            },
          ];
        }
        break;
      }
      case 'verification_started':
        nextMission = { ...nextMission, status: 'verifying', updatedAt: timestamp };
        break;
      default:
        break;
    }

    const nextSequence = eventSeq !== undefined && eventSeq > currentSnapshot.sequence
      ? eventSeq
      : currentSnapshot.sequence;

    const nextSnapshot: MissionGraphSnapshot = {
      ...currentSnapshot,
      sequence: nextSequence,
      activePlanId: nextActivePlanId,
      ...(nextOrchestrationMode !== undefined ? { orchestrationMode: nextOrchestrationMode } : {}),
      ...(nextDirectSingleAgent !== undefined ? { directSingleAgent: nextDirectSingleAgent } : {}),
      mission: nextMission,
      tasks: nextTasks,
      dependencies: nextDependencies,
      agents: nextAgents,
      approvals: nextApprovals,
      directives: nextDirectives,
      ...(nextMessages !== undefined ? { messages: nextMessages } : {}),
      ...(nextArtifacts !== undefined ? { artifacts: nextArtifacts } : {}),
      ...(nextDecisions !== undefined ? { decisions: nextDecisions } : {}),
      ...(nextTaskOutcomes !== undefined ? { taskOutcomes: nextTaskOutcomes } : {}),
    };

    set((state) => {
      const selectedTask = state.selectedNodeId
        ? nextSnapshot.tasks.find((t) => t.id === state.selectedNodeId)
        : undefined;
      const nextSelectedAgentId =
        selectedTask?.assignedAgentId && selectedTask.assignedAgentId !== state.selectedAgentId
          ? selectedTask.assignedAgentId
          : state.selectedAgentId;
      const nextLayoutPreset = resolveAutoLayoutPreset(
        nextSnapshot,
        state.layoutPreset,
        Boolean(state.userLayoutOverrideByMission[missionId]),
      );
      return {
        snapshotsByMission: {
          ...state.snapshotsByMission,
          [missionId]: nextSnapshot,
        },
        ...(thoughtPatch?.agentId && thoughtPatch.snippet
          ? {
              latestThoughtByAgent: {
                ...state.latestThoughtByAgent,
                [thoughtPatch.agentId]: thoughtPatch.snippet,
              },
            }
          : {}),
        ...(thoughtPatch?.isOrchestrator && thoughtPatch.snippet
          ? {
              orchestratorThoughtByMission: {
                ...state.orchestratorThoughtByMission,
                [missionId]: thoughtPatch.snippet,
              },
            }
          : {}),
        ...(recordedOutcome
          ? {
              outcomeByTaskId: {
                ...state.outcomeByTaskId,
                [recordedOutcome.taskId]: recordedOutcome,
              },
            }
          : {}),
        ...(nextLayoutPreset !== state.layoutPreset ? { layoutPreset: nextLayoutPreset } : {}),
        ...(nextSelectedAgentId !== state.selectedAgentId ? { selectedAgentId: nextSelectedAgentId } : {}),
      };
    });
  },

  selectNode: (nodeId, agentId = null) => {
    set({ selectedNodeId: nodeId, selectedAgentId: agentId ?? null });
  },

  setCanvasMode: (mode) => {
    set({ canvasMode: mode });
  },

  setLayoutPreset: (preset, options) => {
    set((state) => ({
      layoutPreset: preset,
      ...(options?.manual && options.missionId
        ? {
            userLayoutOverrideByMission: {
              ...state.userLayoutOverrideByMission,
              [options.missionId]: true,
            },
          }
        : {}),
    }));
  },

  syncAutoLayoutForMission: (missionId) => {
    const state = get();
    const snapshot = state.snapshotsByMission[missionId];
    if (!snapshot) return;
    const nextLayoutPreset = resolveAutoLayoutPreset(
      snapshot,
      state.layoutPreset,
      Boolean(state.userLayoutOverrideByMission[missionId]),
    );
    if (nextLayoutPreset !== state.layoutPreset) {
      set({ layoutPreset: nextLayoutPreset });
    }
  },

  updateTaskRoute: async (missionId, taskId, route) => {
    await apiRequest(`/missions/${encodeURIComponent(missionId)}/tasks/${encodeURIComponent(taskId)}/route`, {
      method: 'PATCH',
      body: JSON.stringify(route),
    });
    await get().hydrateMissionGraph(missionId);
  },
}));

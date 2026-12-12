import { create } from 'zustand';
import { AGENT_ROLES, normalizeOrchestratorRequestOptions, type AttachmentRef, type OrchestratorRequestOptions, type AgentRole, type TaskRoutePreference } from '@atris-agent-code/domain';
import { ApiError, apiRequest, apiRequestWithHeaders, isApiRequestTimeout } from '@/lib/api-client';
import { useAgentStore } from '@/stores/agent-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useManualStore } from '@/stores/manual-store';
import { boundStreamContent, compactTimelineMetadata } from '@/lib/timeline-metadata';

export type MissionStatus =
  | 'draft'
  | 'queued'
  | 'starting'
  | 'planning'
  | 'ready'
  | 'running'
  | 'waiting_for_approval'
  | 'blocked'
  | 'reviewing'
  | 'revising'
  | 'applying'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface MissionRecovery {
  kind: 'publication_retry' | 'verification_retry' | 'task_retry';
  label: string;
  description: string;
}

export interface Mission {
  id: string;
  workspaceId: string;
  title: string;
  status: MissionStatus;
  createdAt: string;
  updatedAt?: string;
  completedAt?: string | null;
  checkpointId?: string;
  taskCount?: number;
  description?: string;
  planId?: string | null;
  recovery?: MissionRecovery | null;
  deletionState?: ConversationDeletionState;
}

export type ConversationDeletionState = {
  status: 'pending' | 'retryable';
  operationId?: string;
  phase?: string;
  progress?: Record<string, unknown>;
  error?: string | null;
};

export interface ConversationDeletionResponse {
  success?: boolean;
  operationId?: string;
  targetType?: 'mission' | 'workspace';
  targetId?: string;
  removeMemory?: boolean;
  phase?: string;
  status?: 'pending' | 'running' | 'retryable' | 'completed';
  progress?: Record<string, unknown>;
  retryable?: boolean;
  error?: string | null;
}

export type ConversationDeletionResult =
  | { status: 'completed' | 'not_found'; operationId?: string }
  | (ConversationDeletionState & { status: 'pending' | 'retryable' });

/** Durable client-side deletion evidence, retained when the mission leaves the visible list. */
export interface ConversationDeletionTracking {
  workspaceId?: string;
  result: ConversationDeletionResult;
  updatedAt: number;
}

export interface TaskItem {
  id: string;
  missionId: string;
  planId?: string;
  title: string;
  description: string;
  status: string;
  assignedRole?: string | null;
  assignedAgentId?: string | null;
  agentProfileId?: string | null;
  specialty?: string | null;
  routePreference?: TaskRoutePreference | null;
  worktreeId?: string | null;
  targetDescriptor?:
    | { kind: 'workspace_root' }
    | { kind: 'existing_project'; projectName: string }
    | { kind: 'new_sibling_project'; projectName: string }
    | null;
  /** Effective persisted attempt route, when supplied by the mission-state API. */
  effectiveRoute?: EffectiveAttemptRoute | null;
}

export interface EffectiveAttemptRoute {
  adapterId?: string | null;
  provider?: string | null;
  accountProfileId?: string | null;
  modelCatalogId?: string | null;
  runtimeModelId?: string | null;
  reasoningLevel?: string | null;
  source?: string | null;
  selectionMode?: string | null;
}

export interface TimelineItem {
  id: string;
  type: 'user_message' | 'orchestrator_message' | 'event';
  content: string;
  timestamp: string;
  eventType?: string;
  agentRole?: string;
  metadata?: Record<string, unknown>;
}

export interface StartMissionOptions extends OrchestratorRequestOptions {
  externalMcpRoles?: Record<string, string>;
  /** UI-only immutable refs. Only attachmentIds cross the request boundary. */
  attachments?: AttachmentRef[];
  model?: string;
  orchestratorModel?: string;
  orchestratorReasoningLevel?: string;
  reasoningLevel?: string;
  teamTemplate?: string;
  trustMode?: string;
  executionMode?: string;
  targetRole?: string;
  /** Route override scope without changing which role the mission DAG starts with. */
  routeRole?: string;
  /** Normal selection targets Orchestrator; advanced directives can target another role. */
  routeScope?: 'mission' | 'role' | 'subagents';
  /** Explicit named profile IDs by fixed role; omitted roles use durable defaults. */
  agentProfileIds?: Partial<Record<AgentRole, string>>;
  /** Client correlation ID preserved across durable queue/steer commands. */
  clientMessageId?: string;
  command?: string;
  automationSettings?: { fileWrite: boolean | null; gitCommit: boolean | null; packageInstall: boolean | null };
}

export interface QueuedMissionTurn {
  id: string;
  missionId: string;
  request: string;
  options?: StartMissionOptions;
  queuedAt: string;
  turnId?: string;
}

export interface MissionStartResponse {
  accepted?: boolean;
  queued?: boolean;
  missionId?: string;
  mission?: Partial<Mission> & { id?: string; status?: string };
  planId?: string | null;
  tasks?: TaskItem[];
  status?: string;
  turnId?: string;
  runId?: string;
  message?: string;
}

export interface PendingMissionStart {
  clientMessageId: string;
  request: string;
  workspaceId?: string;
  missionId?: string;
  kind: 'start' | 'continue';
  reason: 'accepted' | 'deadline';
  startedAt: string;
}

export interface DurableMissionCommand {
  id: string;
  missionId: string;
  missionTitle: string;
  type: string;
  delivery: string;
  status: 'pending' | 'processing';
  priority: number;
  claimedAt: string | null;
  attemptCount: number;
  preview: string;
  createdAt: string;
}

export type TurnDelivery = 'steer' | 'queue' | 'stop_and_replan';
export type EventTransportStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error';

interface MissionState {
  missions: Mission[];
  deletionTracking: Record<string, ConversationDeletionTracking>;
  activeMissionId: string | null;
  hydratedMissionId: string | null;
  timeline: TimelineItem[];
  activeTasks: TaskItem[];
  queuedTurns: QueuedMissionTurn[];
  commandQueue: DurableMissionCommand[];
  loading: boolean;
  error: string | null;
  missionStateLoading: boolean;
  missionStateError: string | null;
  transportStatus: EventTransportStatus;
  transportError: string | null;
  pendingMissionStart: PendingMissionStart | null;
  fetchMissions: (workspaceId?: string) => Promise<void>;
  fetchMissionState: (missionId: string) => Promise<void>;
  refreshMissionMetadata: (missionId: string) => Promise<void>;
  refreshMission: (missionId: string) => Promise<Mission>;
  renameMission: (id: string, title: string) => Promise<void>;
  fetchCommandQueue: (workspaceId: string) => Promise<void>;
  startMission: (request: string, workspaceId?: string, options?: StartMissionOptions) => Promise<void>;
  continueMission: (missionId: string, request: string, options?: StartMissionOptions) => Promise<void>;
  queueMissionTurn: (missionId: string, request: string, options?: StartMissionOptions) => Promise<void>;
  sendMissionCommand: (missionId: string, request: string, delivery: TurnDelivery, options?: StartMissionOptions) => Promise<void>;
  drainQueuedTurn: (missionId: string) => Promise<void>;
  setTransportStatus: (status: EventTransportStatus, error?: string | null) => void;
  deleteMission: (id: string) => Promise<ConversationDeletionResult>;
  checkMissionDeletion: (id: string, signal?: AbortSignal) => Promise<ConversationDeletionResult>;
  addMission: (mission: Mission) => void;
  setActiveMission: (id: string, navigate?: boolean) => void;
  clearActiveMission: () => void;
  updateMissionStatus: (id: string, status: MissionStatus) => void;
  addTimelineItem: (item: TimelineItem) => void;
  setTasks: (tasks: TaskItem[]) => void;
  patchTask: (id: string, updates: Partial<TaskItem>) => void;
  pauseMission: (id: string) => Promise<void>;
  stopMission: (id: string) => Promise<Mission>;
  retryMission: (id: string) => Promise<void>;
  composerInput?: string;
  setComposerInput: (input: string) => void;
}

const TERMINAL_CONVERSATION_STATUSES = new Set<MissionStatus>(['completed', 'failed', 'cancelled']);
const CONTINUABLE_CONVERSATION_STATUSES = new Set<MissionStatus>(['completed', 'failed', 'cancelled', 'blocked']);
let commandQueueRequestId = 0;
let missionListRequestId = 0;
const missionStateRequestIds = new Map<string, number>();

interface CachedMissionSnapshot {
  timeline: TimelineItem[];
  activeTasks: TaskItem[];
  hydratedMissionId: string | null;
}

const MAX_MISSION_CACHE_ENTRIES = 15;
const missionCache = new Map<string, CachedMissionSnapshot>();

function getCachedMissionSnapshot(missionId: string): CachedMissionSnapshot | undefined {
  const entry = missionCache.get(missionId);
  if (!entry) return undefined;
  missionCache.delete(missionId);
  missionCache.set(missionId, entry);
  return entry;
}

function cacheMissionSnapshot(missionId: string, snapshot: CachedMissionSnapshot): void {
  missionCache.delete(missionId);
  missionCache.set(missionId, snapshot);
  if (missionCache.size > MAX_MISSION_CACHE_ENTRIES) {
    const oldest = missionCache.keys().next().value;
    if (oldest !== undefined) missionCache.delete(oldest);
  }
}

function evictMissionSnapshot(missionId: string): void {
  missionCache.delete(missionId);
}

let defaultFetchMissionState: ((missionId: string) => Promise<void>) | null = null;

const MAX_TERMINAL_DELETION_TRACKING = 64;
/** Keep durable history on the server while bounding the live desktop projection. */
export const MAX_TIMELINE_ITEMS = 4_000;

function boundTimeline(items: TimelineItem[]): TimelineItem[] {
  return items.length > MAX_TIMELINE_ITEMS ? items.slice(-MAX_TIMELINE_ITEMS) : items;
}

const MAX_MERGED_STREAM_EVENT_IDS = 64;

function metadataNumber(metadata: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = metadata?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function textStreamIdentity(item: TimelineItem): string | undefined {
  const explicit = metadataString(item.metadata, 'streamKey');
  if (explicit) return explicit;
  const agentId = metadataString(item.metadata, 'agentInstanceId');
  if (!agentId) return undefined;
  const turnId = metadataString(item.metadata, 'turnId')
    || metadataString(item.metadata, 'responseId')
    || metadataString(item.metadata, 'messageId')
    || metadataString(item.metadata, 'taskId');
  return `${agentId}:${turnId || 'default'}`;
}

function adjacentTimelineSequences(previous: TimelineItem, next: TimelineItem): boolean {
  const previousSequence = metadataNumber(previous.metadata, 'sequence');
  const nextSequence = metadataNumber(next.metadata, 'streamStartSequence') ?? metadataNumber(next.metadata, 'sequence');
  return previousSequence === undefined || nextSequence === undefined || nextSequence === previousSequence + 1;
}

function isReconciledQueuedEvent(item: TimelineItem, restoredTimeline: TimelineItem[]): boolean {
  if (!item.id.startsWith('queued-event-')) return false;
  const queueId = metadataString(item.metadata, 'queueId');
  const clientMessageId = metadataString(item.metadata, 'clientMessageId') || queueId;
  const turnId = metadataString(item.metadata, 'turnId') || metadataString(item.metadata, 'commandId');
  const optimisticAt = metadataNumber(item.metadata, 'optimisticAt');

  return restoredTimeline.some((restored) => {
    const isMatchingTurnEvent =
      restored.eventType === 'turn_queued'
      || restored.eventType === 'turn_steered'
      || restored.eventType === 'turn_started'
      || restored.eventType === 'turn_cancelled'
      || restored.type === 'user_message';
    if (!isMatchingTurnEvent) return false;

    const restoredClientId = metadataString(restored.metadata, 'clientMessageId') || metadataString(restored.metadata, 'queueId');
    if (clientMessageId && (restoredClientId === clientMessageId || restored.id === clientMessageId)) return true;

    const restoredTurnId = metadataString(restored.metadata, 'turnId') || metadataString(restored.metadata, 'commandId');
    if (turnId && restoredTurnId === turnId) return true;

    if (restored.eventType === item.eventType) {
      if (optimisticAt === undefined) return true;
      const restoredTs = metadataString(restored.metadata, 'timestamp');
      const parsedTs = restoredTs ? Date.parse(restoredTs) : Number.NaN;
      if (!Number.isNaN(parsedTs) && parsedTs >= optimisticAt - 5_000) return true;
    }
    return false;
  });
}

function mergeStreamMetadata(
  previous: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const merged = { ...previous, ...next };
  const previousIds = Array.isArray(previous?.streamEventIds)
    ? previous.streamEventIds.filter((value): value is string => typeof value === 'string')
    : [];
  const nextIds = Array.isArray(next?.streamEventIds)
    ? next.streamEventIds.filter((value): value is string => typeof value === 'string')
    : [];
  const eventIds = [...new Set([...previousIds, ...nextIds])];
  if (eventIds.length > 0) {
    const truncated = Boolean(previous?.streamEventIdsTruncated || next?.streamEventIdsTruncated || eventIds.length > MAX_MERGED_STREAM_EVENT_IDS);
    merged.streamEventIds = eventIds.length <= MAX_MERGED_STREAM_EVENT_IDS
      ? eventIds
      : [...eventIds.slice(0, MAX_MERGED_STREAM_EVENT_IDS / 2), ...eventIds.slice(-MAX_MERGED_STREAM_EVENT_IDS / 2)];
    if (truncated) merged.streamEventIdsTruncated = true;
  }
  const starts = [metadataNumber(previous, 'streamStartSequence'), metadataNumber(next, 'streamStartSequence')].filter((value): value is number => value !== undefined);
  const ends = [metadataNumber(previous, 'streamEndSequence'), metadataNumber(next, 'streamEndSequence')].filter((value): value is number => value !== undefined);
  if (starts.length > 0) merged.streamStartSequence = Math.min(...starts);
  if (ends.length > 0) {
    merged.streamEndSequence = Math.max(...ends);
    merged.sequence = merged.streamEndSequence;
  }
  return compactTimelineMetadata(merged);
}

function hasUnpersistedStreamFragment(
  item: TimelineItem,
  persistedEventIds: Set<unknown>,
  persistedMaxSequence: number,
): boolean {
  const eventIds = Array.isArray(item.metadata?.streamEventIds) ? item.metadata.streamEventIds : [];
  if (eventIds.some((id) => typeof id === 'string' && !persistedEventIds.has(id))) return true;
  const endSequence = metadataNumber(item.metadata, 'streamEndSequence');
  return endSequence !== undefined && endSequence > persistedMaxSequence;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function deletionResultFromResponse(status: number, payload: unknown): ConversationDeletionResult {
  const data = isRecord(payload) ? payload as ConversationDeletionResponse : {};
  const operationId = typeof data.operationId === 'string' ? data.operationId : undefined;
  if (status === 404) return { status: 'not_found', operationId };
  if (status === 503 || data.status === 'retryable' || data.retryable === true) {
    return {
      status: 'retryable',
      operationId,
      phase: typeof data.phase === 'string' ? data.phase : undefined,
      progress: isRecord(data.progress) ? data.progress : undefined,
      error: typeof data.error === 'string' && data.error.trim() ? data.error : 'Conversation deletion needs to be retried.',
    };
  }
  if (status === 202 || data.status === 'pending' || data.status === 'running') {
    return {
      status: 'pending',
      operationId,
      phase: typeof data.phase === 'string' ? data.phase : undefined,
      progress: isRecord(data.progress) ? data.progress : undefined,
      error: typeof data.error === 'string' ? data.error : null,
    };
  }
  if (status >= 200 && status < 300 && (status === 200 || data.status === 'completed' || data.success === true)) {
    return { status: 'completed', operationId };
  }
  return { status: 'retryable', operationId, error: `Conversation deletion returned an unexpected status (${status}).` };
}

function deletionStateFromResult(result: Extract<ConversationDeletionResult, { status: 'pending' | 'retryable' }>): ConversationDeletionState {
  return {
    status: result.status,
    operationId: result.operationId,
    phase: result.phase,
    progress: result.progress,
    error: result.error,
  };
}

function withDeletionTracking(
  tracking: Record<string, ConversationDeletionTracking>,
  id: string,
  result: ConversationDeletionResult,
  workspaceId?: string,
): Record<string, ConversationDeletionTracking> {
  const next = {
    ...tracking,
    [id]: {
      workspaceId: workspaceId || tracking[id]?.workspaceId,
      result,
      updatedAt: Date.now(),
    },
  };
  const terminalEntries = Object.entries(next)
    .filter(([, entry]) => entry.result.status === 'completed' || entry.result.status === 'not_found')
    .sort(([, left], [, right]) => left.updatedAt - right.updatedAt);
  for (const [trackedId] of terminalEntries.slice(0, Math.max(0, terminalEntries.length - MAX_TERMINAL_DELETION_TRACKING))) {
    delete next[trackedId];
  }
  return next;
}

function isConfirmedDeletion(result: ConversationDeletionResult | undefined): boolean {
  return result?.status === 'completed' || result?.status === 'not_found';
}

function mergeLiveTaskSnapshot(
  snapshot: TaskItem[],
  liveTasks: TaskItem[],
  tasksAtRequest: TaskItem[],
  activePlanId?: string | null,
): TaskItem[] {
  const inPlan = (task: TaskItem) => !activePlanId || !task.planId || task.planId === activePlanId;
  const baseline = new Map(tasksAtRequest.map((task) => [task.id, task]));
  const liveById = new Map(liveTasks.filter(inPlan).map((task) => [task.id, task]));
  const merged = snapshot.map((task) => {
    const live = liveById.get(task.id);
    if (!live) return task;
    const previous = baseline.get(task.id);
    return previous && JSON.stringify(previous) === JSON.stringify(live)
      ? task
      : { ...task, ...live };
  });
  const snapshotIds = new Set(snapshot.map((task) => task.id));
  for (const live of liveById.values()) {
    if (!snapshotIds.has(live.id) && (!baseline.has(live.id) || JSON.stringify(baseline.get(live.id)) !== JSON.stringify(live))) {
      merged.push(live);
    }
  }
  return merged;
}

function reconcileConversationDeletion(id: string, result: ConversationDeletionResult): ConversationDeletionResult {
  const currentMission = useMissionStore.getState().missions.find((item) => item.id === id);
  const trackedWorkspaceId = useMissionStore.getState().deletionTracking[id]?.workspaceId;
  if (result.status === 'pending' || result.status === 'retryable') {
    useMissionStore.setState((state) => ({
      ...(isConfirmedDeletion(state.deletionTracking[id]?.result) ? {}
        : {
          deletionTracking: withDeletionTracking(state.deletionTracking, id, result, currentMission?.workspaceId || trackedWorkspaceId),
          missions: state.missions.map((mission) => mission.id === id
            ? { ...mission, deletionState: deletionStateFromResult(result) }
            : mission),
        }),
    }));
    const authoritative = useMissionStore.getState().deletionTracking[id]?.result;
    return isConfirmedDeletion(authoritative) ? authoritative : result;
  }

  // Fence snapshots started before deletion so they cannot restore a removed row.
  missionStateRequestIds.set(id, (missionStateRequestIds.get(id) || 0) + 1);
  evictMissionSnapshot(id);
  const workspaceId = currentMission?.workspaceId || trackedWorkspaceId;
  if (workspaceId) useWorkspaceStore.getState().forgetMission(workspaceId, id);
  useAgentStore.getState().clearMissionAgents(id);
  useMissionStore.setState((state) => ({
    deletionTracking: withDeletionTracking(state.deletionTracking, id, result, workspaceId),
    missions: state.missions.filter((item) => item.id !== id),
    queuedTurns: state.queuedTurns.filter((turn) => turn.missionId !== id),
    commandQueue: state.commandQueue.filter((command) => command.missionId !== id),
    ...(state.activeMissionId === id ? {
      activeMissionId: null,
      hydratedMissionId: null,
      timeline: [],
      activeTasks: [],
      pendingMissionStart: null,
      missionStateLoading: false,
      missionStateError: null,
    } : {}),
  }));
  return result;
}

async function requestConversationDeletion(id: string, method: 'GET' | 'DELETE', signal?: AbortSignal): Promise<ConversationDeletionResult> {
  try {
    const response = await apiRequestWithHeaders<ConversationDeletionResponse>(
      `/missions/${encodeURIComponent(id)}${method === 'GET' ? '/deletion' : ''}`,
      { method, signal, ...(method === 'GET' ? { timeoutMs: 5_000 } : {}) },
    );
    if (signal?.aborted) throw signal.reason;
    return reconcileConversationDeletion(id, deletionResultFromResponse(response.status, response.data));
  } catch (error: unknown) {
    if (signal?.aborted) throw error;
    if (error instanceof ApiError && (error.status === 404 || error.status === 503)) {
      // A missing operation is not proof that the conversation was deleted.
      if (error.status === 404 && method === 'GET' && isRecord(error.details) && error.details.code === 'DELETION_NOT_FOUND') {
        return reconcileConversationDeletion(id, { status: 'retryable', error: 'Deletion has not started. Retry to remove this conversation.' });
      }
      return reconcileConversationDeletion(id, deletionResultFromResponse(error.status, error.details));
    }
    if (isApiRequestTimeout(error) || error instanceof TypeError) {
      const store = useMissionStore.getState();
      const tracked = store.deletionTracking[id]?.result;
      const previous = store.missions.find((mission) => mission.id === id)?.deletionState
        || (tracked?.status === 'pending' || tracked?.status === 'retryable' ? deletionStateFromResult(tracked) : undefined);
      return reconcileConversationDeletion(id, {
        ...previous,
        status: 'pending',
        error: 'Waiting for the service to confirm deletion. Status will update automatically when it reconnects.',
      });
    }
    const message = error instanceof Error ? error.message : 'Conversation deletion failed.';
    useMissionStore.setState({ error: message });
    throw new Error(message);
  }
}

const KNOWN_MISSION_STATUSES = new Set<MissionStatus>([
  'draft', 'queued', 'starting', 'planning', 'ready', 'running', 'waiting_for_approval', 'blocked',
  'reviewing', 'revising', 'applying', 'verifying', 'completed', 'failed', 'cancelled',
]);

function knownMissionStatus(value: unknown): MissionStatus | undefined {
  if (typeof value !== 'string') return undefined;
  if (KNOWN_MISSION_STATUSES.has(value as MissionStatus)) return value as MissionStatus;
  if (['accepted', 'initializing', 'dispatching', 'preparing'].includes(value.toLowerCase())) return 'starting';
  return undefined;
}

export function normalizeMissionStatus(value: unknown, fallback: MissionStatus = 'draft'): MissionStatus {
  return knownMissionStatus(value) || fallback;
}

export type MissionStartDisposition = 'accepted' | 'uncertain' | 'failed';

export function missionStartDisposition(
  responseStatus?: number,
  payload?: Pick<MissionStartResponse, 'accepted' | 'queued' | 'status'>,
): MissionStartDisposition {
  if (responseStatus === undefined) {
    return payload?.accepted || payload?.queued || knownMissionStatus(payload?.status) === 'starting' ? 'accepted' : 'uncertain';
  }
  return responseStatus >= 200 && responseStatus < 300 ? 'accepted' : 'failed';
}

export function statusFromStartResponse(data: MissionStartResponse, responseStatus: number, fallback: MissionStatus): MissionStatus {
  const explicitStatus = knownMissionStatus(data.status ?? data.mission?.status);
  if (data.accepted || data.queued || responseStatus === 202) {
    if (explicitStatus && !['draft', 'ready', 'queued'].includes(explicitStatus)) return explicitStatus;
    return 'starting';
  }
  if (explicitStatus) return explicitStatus;
  if (data.tasks?.length || data.planId) return 'running';
  return fallback;
}

export function projectMissionStatusFromEvent(
  current: MissionStatus,
  eventType?: string,
  metadata?: Record<string, unknown>,
): MissionStatus | undefined {
  const explicit = knownMissionStatus(metadata?.status);
  if (explicit) {
    if (TERMINAL_CONVERSATION_STATUSES.has(current) && !TERMINAL_CONVERSATION_STATUSES.has(explicit)) return current;
    return explicit;
  }

  let next: MissionStatus | undefined;
  switch (eventType) {
    case 'mission_accepted':
    case 'mission_queued':
    case 'turn_queued':
      if (['draft', 'queued', 'ready', 'starting'].includes(current)) next = 'starting';
      break;
    case 'mission_started':
    case 'turn_started':
    case 'planning_started':
    case 'supervisor_started':
      if (!['running', 'reviewing', 'revising', 'applying', 'verifying', 'completed', 'failed', 'cancelled'].includes(current)) next = 'planning';
      break;
    case 'plan_generated':
    case 'agent_spawned':
    case 'agent_started':
    case 'task_assigned':
    case 'task_claimed':
    case 'process_started':
    case 'agent_progressed':
      next = 'running';
      break;
    case 'approval_requested':
      next = 'waiting_for_approval';
      break;
    case 'review_started':
    case 'verification_started':
      next = 'reviewing';
      break;
    case 'mission_completed':
      next = 'completed';
      break;
    case 'mission_cancelled':
    case 'turn_cancelled':
      next = 'cancelled';
      break;
    case 'mission_failed':
    case 'process_failed':
    case 'task_failed':
    case 'agent_error':
    case 'runtime_error':
      next = 'failed';
      break;
    default:
      break;
  }

  if (!next) return undefined;
  if (TERMINAL_CONVERSATION_STATUSES.has(current) && !TERMINAL_CONVERSATION_STATUSES.has(next)) return current;
  return next;
}

function extractEventsPayload(data: unknown): Array<Record<string, any>> {
  if (Array.isArray(data)) return data as Array<Record<string, any>>;
  if (isRecord(data) && Array.isArray(data.events)) return data.events as Array<Record<string, any>>;
  return [];
}

/** Load durable event history (tail-first single page when `tail` is true, or full cursor replay). */
export async function fetchMissionEvents(
  missionId: string,
  options?: { tail?: boolean; limit?: number },
): Promise<Array<Record<string, any>>> {
  const limit = String(options?.limit ?? 500);
  if (options?.tail) {
    const query = new URLSearchParams({ limit, tail: 'true' });
    const response = await apiRequestWithHeaders<Array<Record<string, any>> | { events: Array<Record<string, any>> }>(
      `/missions/${missionId}/events?${query.toString()}`,
    );
    return extractEventsPayload(response.data);
  }
  const events: Array<Record<string, any>> = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    const query = new URLSearchParams({ limit });
    if (cursor) query.set('cursor', cursor);
    const response = await apiRequestWithHeaders<Array<Record<string, any>> | { events: Array<Record<string, any>> }>(
      `/missions/${missionId}/events?${query.toString()}`,
    );
    const pageEvents = extractEventsPayload(response.data);
    events.push(...pageEvents);
    const next = response.headers.get('X-Next-Cursor') || undefined;
    const hasMore = response.headers.get('X-Has-More') === 'true';
    if (hasMore && !next) throw new Error('Mission event history has more pages, but the next cursor was not exposed.');
    if (!next || pageEvents.length === 0) break;
    if (seenCursors.has(next)) throw new Error('Mission event cursor repeated during hydration.');
    seenCursors.add(next);
    cursor = next;
  }
  if (cursor && seenCursors.size >= 100) throw new Error('Mission event history exceeds the 100 pages hydration safety limit.');
  return events;
}

function toExecutionMode(options?: StartMissionOptions): string {
  if (options?.executionMode) return options.executionMode;
  if (options?.trustMode === 'Review Driven') return 'review_driven';
  if (options?.trustMode === 'Autonomous') return 'autonomous';
  if (options?.trustMode === 'Candidate') return 'candidate';
  return 'balanced';
}

function nowLabel(): string {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function eventLabel(event: Record<string, any>): string {
  switch (event.type) {
    case 'user_message': return event.content || '';
    case 'turn_queued': return 'Queued for the next conversation turn.';
    case 'turn_started': return 'Conversation turn started.';
    case 'turn_steered': return 'Guidance queued with priority for the next orchestrator turn.';
    case 'turn_cancelled': return `Conversation turn cancelled${event.reason ? `: ${event.reason}` : '.'}`;
    case 'mission_started': return `Mission started: ${event.title || event.missionId}`;
    case 'plan_generated': return event.summary || `Generated ${event.taskCount || 0} tasks.`;
    case 'plan_revised': return `Same conversation, new plan: ${event.reason || 'Execution evidence changed the plan.'}`;
    case 'task_created': return `Task ready: ${event.title || event.taskId}`;
    case 'task_assigned': return `Task assigned to ${event.role}: ${event.taskId}`;
    case 'task_claimed': return `Execution context prepared for ${event.taskId}.`;
    case 'task_split': return `Task split into ${event.childTaskIds?.length || 0} focused tasks: ${event.reason || ''}`;
    case 'task_merged': return `Tasks merged into ${event.mergedTaskId}: ${event.reason || ''}`;
    case 'agent_spawned': return `${event.displayName || event.role || 'Agent'} spawned: ${event.spawnReason || 'Specialized work required.'}`;
    case 'agent_started': return `${event.displayName || event.role || 'Agent'} started with ${event.model || 'a runtime-selected model'}.`;
    case 'agent_progressed': return event.progress || 'Agent progress updated.';
    case 'agent_waiting': return `Agent waiting: ${event.reason || 'Waiting for a dependency.'}`;
    case 'agent_resumed': return `Agent resumed${event.reason ? `: ${event.reason}` : '.'}`;
    case 'agent_completed': return event.summary || 'Agent completed its execution.';
    case 'agent_cancelled': return `Agent cancelled: ${event.reason || 'Mission cancelled.'}`;
    case 'agent_message_sent': return `${String(event.fromAgentId || 'agent').slice(0, 8)} → ${String(event.toAgentId || 'agent').slice(0, 8)}: ${event.content || ''}`;
    case 'agent_message_read': return `Agent message read by ${String(event.agentInstanceId || 'agent').slice(0, 8)}.`;
    case 'agent_context_attached': return `Context attached: ${event.label || event.sourceType || 'context'}`;
    case 'agent_context_compacted': return `Context compacted${event.beforeTokens && event.afterTokens ? `: ${event.beforeTokens} → ${event.afterTokens} tokens` : '.'}`;
    case 'agent_thought': return event.thought || 'Agent is reasoning.';
    case 'text_delta': return event.content || '';
    case 'process_started': return `${event.role || 'Process'} started${event.model ? ` with ${event.model}` : ''}.`;
    case 'process_output_delta': return event.content || '';
    case 'process_tool_started': return `Tool started: ${event.toolName || 'tool'}`;
    case 'process_tool_completed': return `${event.toolName || 'Tool'} ${event.success ? 'completed' : 'failed'}.`;
    case 'process_completed': return event.summary || 'Process completed.';
    case 'process_failed': return `Process failed: ${event.error || 'Unknown runtime error'}`;
    case 'tool_call_started': case 'agent_tool_call': return `Tool started: ${event.toolName || 'tool'}`;
    case 'tool_call_completed': return `${event.toolName || 'Tool'} ${event.success ? 'completed' : 'failed'}.`;
    case 'file_changed': return `${event.changeType || 'Modified'} ${event.path}`;
    case 'approval_requested': return event.description || 'Approval required.';
    case 'approval_responded': return typeof event.approved === 'boolean'
      ? `Approval ${event.approved ? 'approved' : 'rejected'} by ${event.decidedBy || 'user'}.`
      : 'Approval decision recorded.';
    case 'verification_started': return 'Verification started.';
    case 'verification_finding': return `${String(event.severity || 'finding').toUpperCase()}: ${event.title || event.description || ''}`;
    case 'verification_completed': return `${event.passed ? 'Verification passed' : 'Verification found issues'} — ${event.summary || `${event.findingCount || 0} findings`}`;
    case 'review_completed': return event.approved ? 'Review approved.' : `Review requested changes: ${event.findings || ''}`;
    case 'revision_requested': return `Revision returned to the Builder: ${event.reason || ''}`;
    case 'check_completed': return `${event.checkName || 'Check'}: ${event.passed ? 'passed' : 'failed'} — ${event.summary || ''}`;
    case 'changes_applied': return `Changes applied. ${event.filesChanged || 0} files changed.`;
    case 'task_completed': return `Task completed: ${event.taskId}`;
    case 'task_failed': return `Execution failed: ${event.error || 'Unknown runtime error'}`;
    case 'agent_error': return `Runtime diagnostic: ${event.error || 'Unknown runtime diagnostic'}`;
    case 'mission_completed': return event.summary || 'Mission completed.';
    case 'mission_failed': return `Mission failed: ${event.reason || 'Unknown error'}`;
    default: return `Event: ${event.type}`;
  }
}

function isOrchestratorTextEvent(event: Record<string, any>): boolean {
  return event.type === 'text_delta'
    && (event.agentRole === 'orchestrator'
      || event.role === 'orchestrator'
      || String(event.agentInstanceId || '').startsWith('orchestrator-'));
}

function timelineFromEvent(event: Record<string, any>): TimelineItem {
  const date = event.timestamp ? new Date(event.timestamp) : new Date();
  const label = eventLabel(event);
  return {
    id: event.id || crypto.randomUUID(),
    type: event.type === 'user_message'
      ? 'user_message'
       : event.type === 'mission_completed' || isOrchestratorTextEvent(event)
        ? 'orchestrator_message'
        : 'event',
    content: event.type === 'text_delta' || event.type === 'process_output_delta'
      ? boundStreamContent(label)
      : label,
    timestamp: Number.isNaN(date.getTime()) ? nowLabel() : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    eventType: event.type,
    agentRole: event.type === 'user_message'
      ? undefined
      : event.role || event.agentRole
        || (event.type?.includes('verification') || event.type?.includes('check') ? 'qa' : event.type?.includes('review') ? 'reviewer' : undefined),
    metadata: compactTimelineMetadata(event),
  };
}

export function restoreMissionTimeline(mission: Mission | undefined, events: Array<Record<string, any>>): TimelineItem[] {
  const restored = reconcileApprovalTimeline(events.map(timelineFromEvent));
  if (!mission || events.some((event) => event.type === 'user_message')) return boundTimeline(restored);
  return boundTimeline([{
      id: `request-${mission.id}`,
      type: 'user_message',
      content: mission.description || mission.title,
      timestamp: new Date(mission.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    }, ...restored]);
}

export type ApprovalDecision = 'approved' | 'rejected';

function metadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function isApprovalDecision(value: unknown): value is ApprovalDecision {
  return value === 'approved' || value === 'rejected';
}

export function approvalDecisionFor(
  eventType: string | undefined,
  metadata?: Record<string, unknown>,
): ApprovalDecision | null {
  const lifecycleStatus = metadata?.approvalStatus;
  if (isApprovalDecision(lifecycleStatus)) return lifecycleStatus;

  const persistedStatus = metadata?.status;
  if (isApprovalDecision(persistedStatus)) return persistedStatus;

  const decision = metadata?.decision;
  if (isApprovalDecision(decision)) return decision;

  if ((eventType === 'approval_requested' || eventType === 'approval_responded') && typeof metadata?.approved === 'boolean') {
    return metadata.approved ? 'approved' : 'rejected';
  }

  return null;
}

interface ApprovalResolution {
  decision: ApprovalDecision;
  decidedBy?: string;
  decidedAt?: string;
  responseEventId?: string;
}

function approvalResolutionFor(item: TimelineItem): ApprovalResolution | undefined {
  const decision = approvalDecisionFor(item.eventType, item.metadata);
  if (!decision) return undefined;

  return {
    decision,
    decidedBy: metadataString(item.metadata, 'decidedBy'),
    decidedAt: metadataString(item.metadata, 'decidedAt')
      || (item.eventType === 'approval_responded' ? metadataString(item.metadata, 'timestamp') : undefined),
    responseEventId: item.eventType === 'approval_responded' ? item.id : undefined,
  };
}

function approvalIdFor(item: TimelineItem): string | undefined {
  return metadataString(item.metadata, 'approvalId');
}

function isApprovalTimelineItem(item: TimelineItem): boolean {
  return item.eventType === 'approval_requested'
    || item.eventType === 'approval_responded'
    || Boolean(approvalIdFor(item));
}

/** Links approval requests to persisted decisions without dropping either event from history. */
export function reconcileApprovalTimeline(items: TimelineItem[]): TimelineItem[] {
  const resolutions = new Map<string, ApprovalResolution>();
  const requestDetails = new Map<string, Record<string, unknown>>();

  for (const item of items) {
    const approvalId = approvalIdFor(item);
    if (!approvalId) continue;

    if (item.eventType === 'approval_requested') {
      const details: Record<string, unknown> = {};
      for (const key of ['approvalType', 'description', 'taskId', 'planId']) {
        const value = item.metadata?.[key];
        if (value !== undefined && value !== null && value !== '') details[key] = value;
      }
      if (details.description === undefined && item.content.trim()) details.description = item.content;
      requestDetails.set(approvalId, details);
    }

    const resolution = approvalResolutionFor(item);
    if (!resolution) continue;

    const existing = resolutions.get(approvalId);
    // A response event is authoritative over a request card that was already
    // reconciled during an earlier render or hydration pass.
    if (!existing || item.eventType === 'approval_responded' || !existing.responseEventId) {
      resolutions.set(approvalId, resolution);
    }
  }

  return items.map((item) => {
    const approvalId = approvalIdFor(item);
    if (!approvalId) return item;

    const resolution = item.eventType === 'approval_requested'
      ? resolutions.get(approvalId)
      : approvalResolutionFor(item);
    const inheritedDetails = requestDetails.get(approvalId);
    let metadata = item.metadata;

    if (item.eventType === 'approval_requested' && !resolution && approvalDecisionFor(item.eventType, metadata) === null) {
      metadata = { ...metadata, approvalStatus: 'pending' };
    }

    if (item.eventType === 'approval_responded' && inheritedDetails) {
      const mergedDetails = { ...metadata };
      for (const key of ['approvalType', 'description', 'taskId', 'planId']) {
        if ((mergedDetails[key] === undefined || mergedDetails[key] === null || mergedDetails[key] === '') && inheritedDetails[key] !== undefined) {
          mergedDetails[key] = inheritedDetails[key];
        }
      }
      metadata = mergedDetails;
    }

    if (resolution) {
      metadata = {
        ...metadata,
        approvalStatus: resolution.decision,
        approved: resolution.decision === 'approved',
        ...(resolution.decidedBy ? { decidedBy: resolution.decidedBy } : {}),
        ...(resolution.decidedAt ? { decidedAt: resolution.decidedAt } : {}),
        ...(resolution.responseEventId ? { approvalResponseId: resolution.responseEventId } : {}),
      };
    }

    return metadata === item.metadata ? item : { ...item, metadata };
  });
}

export function normalizeAgentProfileIds(value: unknown): Partial<Record<AgentRole, string>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const selections: Partial<Record<AgentRole, string>> = {};
  for (const role of AGENT_ROLES) {
    const profileId = record[role];
    if (typeof profileId === 'string' && profileId.trim()) selections[role] = profileId.trim();
  }
  return selections;
}

export function normalizeAttachmentRefs(value: unknown): AttachmentRef[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).flatMap((ref) => {
    if (!isRecord(ref) || typeof ref.id !== 'string' || !ref.id.trim()
      || typeof ref.workspaceId !== 'string' || typeof ref.name !== 'string'
      || typeof ref.mimeType !== 'string' || typeof ref.byteSize !== 'number'
      || typeof ref.sha256 !== 'string' || typeof ref.createdAt !== 'string') return [];
    return [{ id: ref.id, workspaceId: ref.workspaceId, name: ref.name, mimeType: ref.mimeType,
      byteSize: ref.byteSize, sha256: ref.sha256, createdAt: ref.createdAt }];
  });
}

function normalizeMissionOptions(options?: StartMissionOptions): StartMissionOptions | undefined {
  if (!options) return undefined;
  const agentProfileIds = normalizeAgentProfileIds(options.agentProfileIds);
  const normalized = normalizeOrchestratorRequestOptions(options);
  return {
    ...options,
    attachmentIds: options.attachmentIds === undefined ? undefined : normalized.attachmentIds,
    workMode: options.workMode === undefined ? undefined : normalized.workMode,
    teamLaunch: options.teamLaunch === undefined ? undefined : normalized.teamLaunch,
    attachments: options.attachments === undefined ? undefined : normalizeAttachmentRefs(options.attachments),
    agentProfileIds: Object.keys(agentProfileIds).length > 0 ? agentProfileIds : undefined,
  };
}

function missionRequestText(request: string, options?: StartMissionOptions): string {
  return request.trim() || (options?.attachmentIds?.length ? 'Inspect the attached files.' : '');
}

function attachmentMetadata(options?: StartMissionOptions): Record<string, unknown> {
  return { attachmentIds: options?.attachmentIds, attachments: options?.attachments,
    workMode: options?.workMode, teamLaunch: options?.teamLaunch };
}

export function buildMissionRequestBody(request: string, workspaceId: string | undefined, options?: StartMissionOptions, clientMessageId?: string): Record<string, unknown> {
  options = normalizeMissionOptions(options);
  request = missionRequestText(request, options);
  const agentProfileIds = normalizeAgentProfileIds(options?.agentProfileIds);
  const executionMode = toExecutionMode(options);
  return {
    request,
    title: request,
    workspaceId,
    modelCatalogId: options?.model || undefined,
    orchestratorModelCatalogId: options?.orchestratorModel,
    orchestratorReasoningLevel: options?.orchestratorReasoningLevel,
    reasoningLevel: options?.reasoningLevel || undefined,
    teamTemplate: options?.teamTemplate,
    ...(options?.externalMcpRoles !== undefined ? { externalMcpRoles: options.externalMcpRoles } : {}),
    trustMode: options?.trustMode,
    executionMode,
    // Balanced missions can publish draft files while tests run. Explicit review mode still stages them.
    automationOverrides: executionMode === 'balanced' && options?.automationSettings?.fileWrite !== false
      ? { workspaceApply: 'auto' } : undefined,
    targetRole: options?.targetRole,
    routeRole: options?.routeRole,
    routeScope: options?.routeScope,
    agentProfileIds: Object.keys(agentProfileIds).length > 0 ? agentProfileIds : undefined,
    command: options?.command,
    automationSettings: options?.automationSettings,
    attachmentIds: options?.attachmentIds,
    workMode: options?.workMode,
    teamLaunch: options?.teamLaunch,
    clientMessageId,
  };
}

export const useMissionStore = create<MissionState>((set, get) => ({
  missions: [],
  deletionTracking: {},
  activeMissionId: null,
  hydratedMissionId: null,
  timeline: [],
  activeTasks: [],
  queuedTurns: [],
  commandQueue: [],
  loading: false,
  error: null,
  missionStateLoading: false,
  missionStateError: null,
  transportStatus: 'idle',
  transportError: null,
  pendingMissionStart: null,
  composerInput: '',

  setComposerInput: (input) => set({ composerInput: input }),
  setTransportStatus: (transportStatus, transportError = null) => set({ transportStatus, transportError }),

  fetchMissions: async (workspaceId) => {
    const requestId = ++missionListRequestId;
    set({ loading: true, error: null });
    try {
      const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
      const fetched = await apiRequest<Mission[]>(`/missions${query}`);
      if (requestId !== missionListRequestId) return;
      const current = get().activeMissionId;
      const previousMissions = new Map(get().missions.map((mission) => [mission.id, mission]));
      const reconciled = fetched.filter((mission) => !isConfirmedDeletion(get().deletionTracking[mission.id]?.result)).map((mission) => {
        const trackedResult = get().deletionTracking[mission.id]?.result;
        const deletionState = trackedResult && (trackedResult.status === 'pending' || trackedResult.status === 'retryable')
          ? deletionStateFromResult(trackedResult)
          : mission.deletionState || previousMissions.get(mission.id)?.deletionState;
        return deletionState ? { ...mission, deletionState } : mission;
      });
      const nextActive = current && reconciled.some((mission) => mission.id === current)
        ? current
        : reconciled[0]?.id || null;
      const changedMission = current !== nextActive;

      if (changedMission) useAgentStore.getState().setSelectedAgent(null);
      set({
        missions: reconciled,
        activeMissionId: nextActive,
        loading: false,
        ...(changedMission ? { timeline: [], activeTasks: [], hydratedMissionId: null } : {}),
      });

      if (nextActive && get().hydratedMissionId !== nextActive) {
        void get().fetchMissionState(nextActive);
      }
      if (!nextActive) {
        useAgentStore.getState().setSelectedAgent(null);
        set({ timeline: [], activeTasks: [], hydratedMissionId: null });
      }
    } catch (error: any) {
      if (requestId !== missionListRequestId) return;
      set({ loading: false, error: error?.message || 'Failed to fetch missions.' });
    }
  },

  fetchCommandQueue: async (workspaceId) => {
    const requestId = ++commandQueueRequestId;
    set({ commandQueue: [] });
    try {
      const result = await apiRequest<{ items: DurableMissionCommand[] }>(`/mission-commands?workspaceId=${encodeURIComponent(workspaceId)}&limit=50`);
      if (requestId === commandQueueRequestId) set({ commandQueue: result.items });
    } catch (error: any) {
      if (requestId === commandQueueRequestId) set({ commandQueue: [], error: error?.message || 'Failed to fetch queued commands.' });
    }
  },

  fetchMissionState: async (missionId) => {
    const requestId = (missionStateRequestIds.get(missionId) || 0) + 1;
    missionStateRequestIds.set(missionId, requestId);
    const taskSnapshotAtRequest = get().activeTasks;
    const isActive = get().activeMissionId === missionId;
    const hasCachedPaint = isActive && (get().hydratedMissionId === missionId || get().timeline.length > 0);
    if (isActive) set({ missionStateLoading: !hasCachedPaint, missionStateError: null });
    try {
      const [state, events] = await Promise.all([
        apiRequest<{ mission?: Mission & { description?: string }; tasks?: TaskItem[] }>(`/missions/${missionId}`),
        fetchMissionEvents(missionId, { tail: true, limit: 500 }),
      ]);

      // Selecting another conversation starts a newer request. Do not let a
      // slower response hydrate its agents/timeline over the current mission.
      if (missionStateRequestIds.get(missionId) !== requestId || get().activeMissionId !== missionId) return;

      const restoredTimeline = restoreMissionTimeline(state.mission, events).map((item) => {
        if (item.type !== 'user_message') return item;
        const live = get().timeline.find((entry) => sameUserTurn(entry, item));
        if (!live && item.id === `request-${missionId}`) {
          // The initial event can lag acceptance. Keep its refs instead of a duplicate legacy fallback card.
          const pendingStart = get().timeline.find((entry) => entry.type === 'user_message'
            && entry.metadata?.starting === true && entry.metadata?.clientMessageId
            && !entry.metadata?.queueId && entry.content === item.content);
          if (pendingStart) return pendingStart;
        }
        return live ? { ...item, metadata: compactTimelineMetadata({ ...attachmentMetadataFromItem(live), ...item.metadata }) } : item;
      });

      // The event request is a snapshot. SSE may have delivered later agent
      // events while it was in flight; replay those too before replacing the
      // agent projection, just as the timeline below retains live-only items.
      const persistedEventIds = new Set(events.map((event) => event.id));
      const persistedMaxSequence = events.reduce((highest, event) => (
        typeof event.sequence === 'number' && Number.isFinite(event.sequence)
          ? Math.max(highest, event.sequence)
          : highest
      ), 0);
      const liveAgentEvents = get().timeline.flatMap((item) => {
        const event = item.metadata;
        return event?.missionId === missionId && typeof event.type === 'string'
          && !persistedEventIds.has(event.id) ? [event] : [];
      });
      useAgentStore.getState().hydrateMissionFromEvents(missionId, [...events, ...liveAgentEvents]);

      set((current) => {
        const confirmedDeleted = isConfirmedDeletion(current.deletionTracking[missionId]?.result);
        const missions = confirmedDeleted ? current.missions.filter((mission) => mission.id !== missionId) : state.mission
          ? current.missions.some((mission) => mission.id === missionId)
            ? current.missions.map((mission) => mission.id === missionId ? { ...mission, ...state.mission!, ...(mission.deletionState ? { deletionState: mission.deletionState } : {}) } : mission)
            : [state.mission!, ...current.missions]
          : current.missions;

        if (confirmedDeleted) {
          return current.activeMissionId === missionId
            ? { missions, activeMissionId: null, hydratedMissionId: null, timeline: [], activeTasks: [], missionStateLoading: false, missionStateError: null, pendingMissionStart: null }
            : { missions };
        }
        if (current.activeMissionId !== missionId) return { missions };
        const restoredIds = new Set(restoredTimeline.map((item) => item.id));
        const liveOnlyItems = current.timeline.filter((item) => (
          (!restoredIds.has(item.id) || hasUnpersistedStreamFragment(item, persistedEventIds, persistedMaxSequence))
          && !isReconciledQueuedEvent(item, restoredTimeline)
          && (item.type !== 'user_message' || !restoredTimeline.some((restored) => sameUserTurn(item, restored)))
          && (item.type !== 'user_message'
            || item.metadata?.queued === true
            || item.metadata?.starting === true
            || item.metadata?.failed === true
            || item.metadata?.cancelled === true
            || typeof item.metadata?.sequence === 'number')
        ));
        const liveReplacementItems = liveOnlyItems
          .filter((item) => hasUnpersistedStreamFragment(item, persistedEventIds, persistedMaxSequence));
        const liveReplacementIds = new Set(liveReplacementItems.map((item) => item.id));
        const liveReplacementEventIds = new Set<string>();
        const liveReplacementSequenceRanges: Array<{ eventType: string; start: number; end: number }> = [];
        for (const item of liveReplacementItems) {
          for (const eventId of Array.isArray(item.metadata?.streamEventIds) ? item.metadata.streamEventIds : []) {
            if (typeof eventId === 'string') liveReplacementEventIds.add(eventId);
          }
          const start = metadataNumber(item.metadata, 'streamStartSequence');
          const end = metadataNumber(item.metadata, 'streamEndSequence');
          if ((item.eventType === 'text_delta' || item.eventType === 'process_output_delta' || item.eventType === 'agent_thought')
            && start !== undefined && end !== undefined && start <= end) {
            liveReplacementSequenceRanges.push({ eventType: item.eventType, start, end });
          }
        }
        const activePlanId = state.mission?.planId;
        const snapshotTasks = (state.tasks || []).filter((task) => !activePlanId || !task.planId || task.planId === activePlanId);
        const activeTasks = mergeLiveTaskSnapshot(snapshotTasks, current.activeTasks, taskSnapshotAtRequest, activePlanId);
        const nextTimeline = boundTimeline(reconcileApprovalTimeline([
          ...restoredTimeline.filter((item) => {
            if (liveReplacementIds.has(item.id) || liveReplacementEventIds.has(item.id)) return false;
            const sequence = metadataNumber(item.metadata, 'sequence');
            return !liveReplacementSequenceRanges.some((range) => (
              item.eventType === range.eventType
                && sequence !== undefined
                && sequence >= range.start
                && sequence <= range.end
            ));
          }),
          ...liveOnlyItems,
        ]));
        cacheMissionSnapshot(missionId, {
          timeline: nextTimeline,
          activeTasks,
          hydratedMissionId: missionId,
        });
        return {
          missions,
          activeTasks,
          timeline: nextTimeline,
          hydratedMissionId: missionId,
          missionStateLoading: false,
          missionStateError: null,
          ...(current.pendingMissionStart?.missionId === missionId ? { pendingMissionStart: null } : {}),
        };
      });

    } catch (error: any) {
      if (missionStateRequestIds.get(missionId) === requestId && get().activeMissionId === missionId) {
        set({
          missionStateLoading: false,
          missionStateError: error?.message || 'Failed to load mission state.',
          error: error?.message || 'Failed to load mission state.',
        });
      }
    }
  },

  refreshMissionMetadata: async (missionId) => {
    if (defaultFetchMissionState && get().fetchMissionState !== defaultFetchMissionState) {
      await get().fetchMissionState(missionId);
      return;
    }
    const taskSnapshotAtRequest = get().activeTasks;
    try {
      const state = await apiRequest<{ mission?: Mission & { description?: string }; tasks?: TaskItem[] }>(`/missions/${missionId}`);
      set((current) => {
        const confirmedDeleted = isConfirmedDeletion(current.deletionTracking[missionId]?.result);
        const missions = confirmedDeleted
          ? current.missions.filter((mission) => mission.id !== missionId)
          : state.mission
            ? current.missions.some((mission) => mission.id === missionId)
              ? current.missions.map((mission) => mission.id === missionId
                ? { ...mission, ...state.mission!, ...(mission.deletionState ? { deletionState: mission.deletionState } : {}) }
                : mission)
              : [state.mission!, ...current.missions]
            : current.missions;
        if (confirmedDeleted || current.activeMissionId !== missionId) return { missions };
        const activePlanId = state.mission?.planId;
        const snapshotTasks = (state.tasks || []).filter((task) => !activePlanId || !task.planId || task.planId === activePlanId);
        const activeTasks = mergeLiveTaskSnapshot(snapshotTasks, current.activeTasks, taskSnapshotAtRequest, activePlanId);
        if (current.hydratedMissionId === missionId || missionCache.has(missionId)) {
          cacheMissionSnapshot(missionId, {
            timeline: current.timeline,
            activeTasks,
            hydratedMissionId: current.hydratedMissionId,
          });
        }
        return { missions, activeTasks };
      });
    } catch {
      // Lightweight background metadata refresh; keep live projection intact on transient errors.
    }
  },

  refreshMission: async (missionId) => {
    try {
      const state = await apiRequest<{ mission?: Mission }>(`/missions/${missionId}`);
      if (!state.mission) throw new Error('Conversation was not found.');
      if (isConfirmedDeletion(get().deletionTracking[missionId]?.result)) throw new Error('Conversation was not found.');
      set((current) => ({
        missions: current.missions.some((mission) => mission.id === missionId)
          ? current.missions.map((mission) => mission.id === missionId ? { ...mission, ...state.mission!, ...(mission.deletionState ? { deletionState: mission.deletionState } : {}) } : mission)
          : [state.mission!, ...current.missions],
        error: null,
      }));
      return state.mission;
    } catch (error: any) {
      const message = error?.message || 'Conversation refresh failed.';
      set({ error: message });
      throw new Error(message);
    }
  },

  renameMission: async (id, title) => {
    const updated = await apiRequest<Mission>(`/missions/${id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
    ++missionListRequestId;
    set((state) => ({ missions: state.missions.map((mission) => mission.id === id ? { ...mission, ...updated } : mission) }));
  },

  startMission: async (request, workspaceId, options) => {
    try { options = normalizeMissionOptions(options); }
    catch (error) { set({ error: error instanceof Error ? error.message : 'Invalid mission options.' }); return; }
    const trimmed = missionRequestText(request, options);
    if (!trimmed) return;
    set({ loading: true, error: null });

    const clientMessageId = crypto.randomUUID();
    const userMessage: TimelineItem = {
      id: clientMessageId,
      type: 'user_message',
      content: trimmed,
      timestamp: nowLabel(),
      metadata: compactTimelineMetadata({
        ...attachmentMetadata(options),
        workspaceId,
        starting: true,
        targetRole: options?.targetRole,
        routeRole: options?.routeRole,
        routeScope: options?.routeScope,
        command: options?.command,
        modelCatalogId: options?.model,
        orchestratorModelCatalogId: options?.orchestratorModel,
        orchestratorReasoningLevel: options?.orchestratorReasoningLevel,
        reasoningLevel: options?.reasoningLevel,
        agentProfileIds: normalizeAgentProfileIds(options?.agentProfileIds),
        clientMessageId,
      }),
    };
    useAgentStore.getState().setSelectedAgent(null);
    set({
      timeline: [userMessage],
      activeTasks: [],
      activeMissionId: null,
      hydratedMissionId: null,
      missionStateLoading: false,
      missionStateError: null,
      pendingMissionStart: null,
    });

    try {
      const response = await apiRequestWithHeaders<MissionStartResponse>('/missions/start', {
        method: 'POST',
        body: JSON.stringify(buildMissionRequestBody(trimmed, workspaceId, options, clientMessageId)),
      });
      const data = response.data;
      if (missionStartDisposition(response.status, data) !== 'accepted') {
        throw new Error(data.message || 'The mission start request was not accepted.');
      }
      const missionId = data.missionId || data.mission?.id;
      if (!missionId) throw new Error('The mission start response did not include a mission ID.');

      const newMission: Mission = {
        id: missionId,
        workspaceId: workspaceId || data.mission?.workspaceId || 'default-workspace',
        title: data.mission?.title || trimmed,
        description: data.mission?.description || trimmed,
        status: statusFromStartResponse(data, response.status, 'starting'),
        createdAt: data.mission?.createdAt || new Date().toISOString(),
        updatedAt: data.mission?.updatedAt,
        completedAt: data.mission?.completedAt,
        taskCount: data.tasks?.length || 0,
        planId: data.planId ?? data.mission?.planId ?? null,
      };

      useAgentStore.getState().clearMissionAgents(missionId);
      set((state) => ({
        missions: [newMission, ...state.missions.filter((mission) => mission.id !== newMission.id)],
        activeMissionId: missionId,
        hydratedMissionId: null,
        activeTasks: data.tasks || [],
        loading: false,
        error: null,
        pendingMissionStart: null,
        missionStateLoading: true,
      }));

      void get().fetchMissionState(missionId);
    } catch (error: any) {
      const message = error?.message || 'The local AtrisAgent service is unavailable.';
      if (isApiRequestTimeout(error)) {
        const pendingCard: TimelineItem = {
          id: crypto.randomUUID(),
          type: 'event',
          content: 'Mission start request timed out. The local service may still be processing it; refresh missions before retrying.',
          timestamp: nowLabel(),
          eventType: 'mission_start_pending',
          agentRole: 'orchestrator',
          metadata: { pending: true, clientMessageId },
        };
        set((state) => ({
          timeline: boundTimeline([...state.timeline, pendingCard]),
          loading: false,
          error: message,
          pendingMissionStart: {
            clientMessageId,
            request: trimmed,
            workspaceId,
            kind: 'start',
            reason: 'deadline',
            startedAt: new Date().toISOString(),
          },
        }));
        return;
      }
      const errorCard: TimelineItem = {
        id: crypto.randomUUID(),
        type: 'event',
        content: `Mission could not start: ${message}`,
        timestamp: nowLabel(),
        eventType: 'mission_failed',
        agentRole: 'orchestrator',
      };
      set((state) => ({
        timeline: boundTimeline([...state.timeline.map((item) => item.id === clientMessageId
          ? { ...item, metadata: { ...item.metadata, starting: false, failed: true } } : item), errorCard]),
        loading: false,
        error: message,
        pendingMissionStart: null,
      }));
    }
  },

  continueMission: async (missionId, request, options) => {
    const trimmed = missionRequestText(request, options);
    if (!trimmed) return;
    const mission = get().missions.find((item) => item.id === missionId);
    if (!mission) {
      set({ error: 'The selected conversation no longer exists.' });
      return;
    }
    if (!CONTINUABLE_CONVERSATION_STATUSES.has(mission.status)) {
      set({ error: 'The current turn is still executing. Send the request through the queued-turn path instead.' });
      return;
    }
    // Continuations are durable commands. The synchronous start endpoint waits
    // for provider/orchestrator work and can outlive the desktop HTTP deadline,
    // while the queue endpoint acknowledges ownership immediately and is
    // idempotent by design.
    await get().sendMissionCommand(missionId, trimmed, 'queue', options);
  },

  queueMissionTurn: async (missionId, request, options) => {
    await get().sendMissionCommand(missionId, request, 'queue', options);
  },

  sendMissionCommand: async (missionId, request, delivery, options) => {
    let safeOptions: StartMissionOptions | undefined;
    try { safeOptions = normalizeMissionOptions(options); }
    catch (error) { set({ error: error instanceof Error ? error.message : 'Invalid mission options.' }); return; }
    const trimmed = missionRequestText(request, safeOptions);
    if (!trimmed) return;
    const queueId = crypto.randomUUID();
    const queuedAt = new Date().toISOString();
    const previousMissionStatus = get().missions.find((mission) => mission.id === missionId)?.status;
    const userMessage: TimelineItem = {
      id: `queued-user-${queueId}`,
      type: 'user_message',
      content: trimmed,
      timestamp: nowLabel(),
      metadata: compactTimelineMetadata({
        ...attachmentMetadata(safeOptions),
        workspaceId: get().missions.find((mission) => mission.id === missionId)?.workspaceId,
        queued: delivery !== 'stop_and_replan',
        starting: delivery === 'stop_and_replan',
        queueId,
        clientMessageId: queueId,
        targetRole: options?.targetRole,
        routeRole: options?.routeRole,
        routeScope: options?.routeScope,
        command: options?.command,
        modelCatalogId: options?.model,
        orchestratorModelCatalogId: options?.orchestratorModel,
        orchestratorReasoningLevel: options?.orchestratorReasoningLevel,
        reasoningLevel: options?.reasoningLevel,
        agentProfileIds: normalizeAgentProfileIds(safeOptions?.agentProfileIds),
      }),
    };
    const queuedCard: TimelineItem = {
      id: `queued-event-${queueId}`,
      type: 'event',
      content: delivery === 'queue' ? 'Queued for the next conversation turn.' : delivery === 'steer' ? 'Queued as priority guidance for the next orchestrator turn.' : 'Stopping and replanning with this request.',
      timestamp: nowLabel(),
      eventType: delivery === 'queue' ? 'turn_queued' : 'turn_steered',
      agentRole: 'orchestrator',
      metadata: { queueId, clientMessageId: queueId, optimisticAt: Date.now() },
    };
    set((state) => ({
      error: null,
      queuedTurns: delivery === 'queue' ? [...state.queuedTurns, { id: queueId, missionId, request: trimmed, options: safeOptions, queuedAt }] : state.queuedTurns,
      timeline: boundTimeline([...state.timeline, userMessage, queuedCard]),
      activeTasks: delivery === 'queue' && CONTINUABLE_CONVERSATION_STATUSES.has(state.missions.find((mission) => mission.id === missionId)?.status || 'draft')
        ? []
        : state.activeTasks,
      missions: state.missions.map((mission) => mission.id === missionId
        && CONTINUABLE_CONVERSATION_STATUSES.has(mission.status)
        ? { ...mission, status: 'starting' }
        : mission),
    }));

    try {
      const durable = await apiRequest<Record<string, any>>(`/missions/${missionId}/messages`, {
        method: 'POST',
        headers: { 'Idempotency-Key': queueId },
        body: JSON.stringify({ content: trimmed, delivery, options: buildMissionCommandOptions(safeOptions, queueId) }),
      });
      const turnId = String(durable.turnId || durable.turn?.id || durable.commandId || durable.command?.id || durable.id || queueId);
      const durableRefs = normalizeAttachmentRefs(durable.attachments ?? durable.turn?.attachments ?? durable.turn?.options?.attachments ?? durable.options?.attachments);
      set((state) => ({
        queuedTurns: state.queuedTurns.map((turn) => turn.id === queueId ? { ...turn, turnId,
          options: durableRefs.length ? { ...turn.options, attachments: durableRefs } : turn.options } : turn),
        timeline: state.timeline.map((item) => item.metadata?.queueId === queueId
          ? { ...item, metadata: { ...item.metadata, ...(durableRefs.length ? { attachments: durableRefs } : {}), durable: true, turnId, delivery } }
          : item),
      }));
      const mission = get().missions.find((item) => item.id === missionId);
      if (mission) void get().fetchCommandQueue(mission.workspaceId);
    } catch (error: any) {
      set((state) => ({
        queuedTurns: state.queuedTurns.filter((turn) => turn.id !== queueId),
        timeline: state.timeline.map((item) => item.metadata?.queueId === queueId
          ? { ...item, eventType: item.type === 'event' ? 'turn_cancelled' : item.eventType, content: item.type === 'event' ? `Message could not be delivered: ${error?.message || 'Service unavailable.'}` : item.content, metadata: { ...item.metadata, queued: false, starting: false, failed: true } }
          : item),
        missions: state.missions.map((mission) => mission.id === missionId && mission.status === 'starting' && previousMissionStatus
          ? { ...mission, status: previousMissionStatus }
          : mission),
        error: error?.message || 'Message delivery failed.',
      }));
    }
  },

  drainQueuedTurn: async (missionId) => {
    // Durable turns are scheduled by the backend; refresh instead of locally draining a FIFO.
    await get().fetchMissionState(missionId);
  },

  deleteMission: async (id) => {
    const result = await requestConversationDeletion(id, 'DELETE');
    set({ error: result.status === 'retryable' ? result.error || 'Conversation deletion needs to be retried.' : null });
    return result;
  },

  checkMissionDeletion: (id, signal) => requestConversationDeletion(id, 'GET', signal),

  addMission: (mission) => set((state) => (isConfirmedDeletion(state.deletionTracking[mission.id]?.result)
    ? state
    : { missions: [mission, ...state.missions.filter((item) => item.id !== mission.id)] })),

  setActiveMission: (id, navigate = true) => {
    if (!id) return;
    if (navigate) useManualStore.getState().setMode('orchestrator');
    const prev = get();
    const sameMission = prev.activeMissionId === id;
    if (!sameMission) {
      if (prev.activeMissionId && (prev.hydratedMissionId === prev.activeMissionId || prev.timeline.length > 0)) {
        cacheMissionSnapshot(prev.activeMissionId, {
          timeline: prev.timeline,
          activeTasks: prev.activeTasks,
          hydratedMissionId: prev.hydratedMissionId,
        });
      }
      useAgentStore.getState().setSelectedAgent(null);
      const cached = getCachedMissionSnapshot(id);
      if (cached) {
        set({
          activeMissionId: id,
          error: null,
          missionStateError: null,
          missionStateLoading: false,
          pendingMissionStart: null,
          timeline: cached.timeline,
          activeTasks: cached.activeTasks,
          hydratedMissionId: cached.hydratedMissionId,
        });
        void get().fetchMissionState(id);
        return;
      }
    }
    set({
      activeMissionId: id,
      error: null,
      missionStateError: null,
      missionStateLoading: !sameMission || prev.hydratedMissionId !== id,
      pendingMissionStart: null,
      ...(sameMission ? {} : { timeline: [], activeTasks: [], hydratedMissionId: null }),
    });
    if (!sameMission || prev.hydratedMissionId !== id) void get().fetchMissionState(id);
  },

  clearActiveMission: () => {
    const currentId = get().activeMissionId;
    if (currentId) evictMissionSnapshot(currentId);
    useAgentStore.getState().setSelectedAgent(null);
    set({ activeMissionId: null, hydratedMissionId: null, timeline: [], activeTasks: [], missionStateLoading: false, missionStateError: null, pendingMissionStart: null });
  },

  updateMissionStatus: (id, status) => set((state) => ({
    missions: state.missions.map((mission) => mission.id === id ? { ...mission, status } : mission),
    ...(state.pendingMissionStart?.missionId === id && status !== 'starting' ? { pendingMissionStart: null } : {}),
  })),

  addTimelineItem: (item) => {
    item = {
      ...item,
      content: item.eventType === 'text_delta' || item.eventType === 'process_output_delta'
        ? boundStreamContent(item.content)
        : item.content,
      metadata: compactTimelineMetadata(item.metadata),
    };
    set((state) => {
    const eventMissionId = metadataString(item.metadata, 'missionId');
    const mission = state.missions.find((candidate) => candidate.id === (eventMissionId || state.activeMissionId));
    const projectedStatus = mission
      ? projectMissionStatusFromEvent(mission.status, item.eventType, item.metadata)
      : undefined;
    const missionPatch = projectedStatus && mission && projectedStatus !== mission.status
      ? {
        missions: state.missions.map((candidate) => candidate.id === mission.id ? { ...candidate, status: projectedStatus } : candidate),
        ...(state.pendingMissionStart?.missionId === mission.id && projectedStatus !== 'starting' ? { pendingMissionStart: null } : {}),
      }
      : {};
    const turnId = metadataString(item.metadata, 'turnId') || metadataString(item.metadata, 'commandId');
    if (item.type === 'user_message') {
      const optimisticIndex = state.timeline.findIndex((entry) => sameUserTurn(entry, item));
      if (optimisticIndex >= 0) {
        const timeline = [...state.timeline];
        const optimistic = timeline[optimisticIndex];
        timeline[optimisticIndex] = { ...item, metadata: compactTimelineMetadata({ ...optimistic.metadata, ...item.metadata, starting: false, queued: false }) };
        return { ...missionPatch, timeline: boundTimeline(timeline) };
      }
    }
    if (item.eventType?.startsWith('turn_') && (turnId || metadataString(item.metadata, 'clientMessageId') || item.eventType === 'turn_queued' || item.eventType === 'turn_steered')) {
      const clientMessageId = metadataString(item.metadata, 'clientMessageId');
      const reconciled = state.timeline.map((entry) => {
        const entryTurnId = metadataString(entry.metadata, 'turnId') || metadataString(entry.metadata, 'commandId');
        const matchesTurn = Boolean(turnId && (entryTurnId === turnId || entry.metadata?.queueId === turnId));
        const matchesClient = Boolean(clientMessageId && (entry.metadata?.queueId === clientMessageId || entry.metadata?.clientMessageId === clientMessageId));
        if (!matchesTurn && !matchesClient) return entry;
        if (entry.type === 'user_message') return {
          ...entry,
          metadata: {
            ...entry.metadata,
            queued: item.eventType === 'turn_queued',
            starting: item.eventType === 'turn_started',
            cancelled: item.eventType === 'turn_cancelled',
            ...(turnId ? { turnId } : {}),
          },
        };
        return entry;
      });
      if (item.eventType === 'turn_queued' || item.eventType === 'turn_steered') {
        const now = Date.now();
        let optimisticEventIndex = reconciled.findIndex((entry) => {
          if (!entry.id.startsWith('queued-event-')) return false;
          const entryTurnId = metadataString(entry.metadata, 'turnId') || metadataString(entry.metadata, 'commandId');
          const matchesTurn = Boolean(turnId && (entryTurnId === turnId || entry.metadata?.queueId === turnId));
          const matchesClient = Boolean(clientMessageId && (entry.metadata?.queueId === clientMessageId || entry.metadata?.clientMessageId === clientMessageId));
          return matchesTurn || matchesClient;
        });
        if (optimisticEventIndex < 0) {
          optimisticEventIndex = reconciled.findIndex((entry) => {
            if (!entry.id.startsWith('queued-event-') || entry.eventType !== item.eventType) return false;
            const optimisticAt = metadataNumber(entry.metadata, 'optimisticAt');
            return optimisticAt === undefined || now - optimisticAt < 60_000;
          });
        }
        if (optimisticEventIndex >= 0) {
          const existing = reconciled[optimisticEventIndex]!;
          reconciled[optimisticEventIndex] = {
            ...item,
            metadata: compactTimelineMetadata({ ...existing.metadata, ...item.metadata, durable: true }),
          };
        }
      }
      const queuedTurns = item.eventType === 'turn_queued'
        ? state.queuedTurns
        : state.queuedTurns.filter((turn) => (turnId ? turn.turnId !== turnId && turn.id !== turnId : true) && (!clientMessageId || turn.id !== clientMessageId));
      if (reconciled.some((entry) => entry.id === item.id)) return { ...missionPatch, timeline: boundTimeline(reconciled), queuedTurns };
      const appended = [...reconciled, item];
      return {
        ...missionPatch,
        timeline: boundTimeline(isApprovalTimelineItem(item) ? reconcileApprovalTimeline(appended) : appended),
        queuedTurns,
      };
    }
    const toolCallId = metadataString(item.metadata, 'toolCallId');
    if (toolCallId && item.eventType === 'tool_call_completed') {
      const startedIndex = state.timeline.findIndex((entry) => metadataString(entry.metadata, 'toolCallId') === toolCallId && ['agent_tool_call', 'tool_call_started'].includes(entry.eventType || ''));
      if (startedIndex >= 0) {
        const timeline = [...state.timeline];
        timeline[startedIndex] = { ...timeline[startedIndex], content: item.content, timestamp: item.timestamp, eventType: item.eventType, metadata: { ...timeline[startedIndex].metadata, ...item.metadata } };
        return { ...missionPatch, timeline: boundTimeline(timeline) };
      }
    }
    if (item.eventType === 'process_output_delta') {
      const processIdentity = metadataString(item.metadata, 'processId')
        || metadataString(item.metadata, 'agentInstanceId')
        || item.agentRole
        || 'orchestrator';
      const previous = state.timeline[state.timeline.length - 1];
      const previousIdentity = previous
        ? metadataString(previous.metadata, 'processId')
          || metadataString(previous.metadata, 'agentInstanceId')
          || previous.agentRole
          || 'orchestrator'
        : undefined;
      if (previous?.eventType === 'process_output_delta' && previousIdentity === processIdentity && adjacentTimelineSequences(previous, item)) {
        return {
          ...missionPatch,
          timeline: boundTimeline([
            ...state.timeline.slice(0, -1),
            {
              ...previous,
              content: boundStreamContent(previous.content + item.content),
              timestamp: item.timestamp,
              metadata: compactTimelineMetadata({ ...previous.metadata, ...item.metadata }),
            },
          ]),
        };
      }
    }
    if (item.eventType === 'text_delta' || item.eventType === 'agent_thought') {
      const previous = state.timeline[state.timeline.length - 1];
      const streamIdentity = textStreamIdentity(item);
      if (previous?.eventType === item.eventType
        && streamIdentity
        && textStreamIdentity(previous) === streamIdentity
        && adjacentTimelineSequences(previous, item)) {
        return {
          ...missionPatch,
          timeline: boundTimeline([
            ...state.timeline.slice(0, -1),
            {
              ...previous,
              content: boundStreamContent(previous.content + item.content),
              timestamp: item.timestamp,
              metadata: mergeStreamMetadata(previous.metadata, item.metadata),
            },
          ]),
        };
      }
    }
    return state.timeline.some((entry) => entry.id === item.id)
      ? missionPatch && Object.keys(missionPatch).length > 0 ? missionPatch : state
      : {
        ...missionPatch,
        timeline: boundTimeline(
          isApprovalTimelineItem(item)
            ? reconcileApprovalTimeline([...state.timeline, item])
            : [...state.timeline, item],
        ),
      };
    });
    if (item.eventType?.startsWith('turn_')) {
      const state = get();
      const mission = state.missions.find((candidate) => candidate.id === state.activeMissionId);
      if (mission) void state.fetchCommandQueue(mission.workspaceId);
    }
  },
  setTasks: (tasks) => set({ activeTasks: tasks }),
  patchTask: (id, updates) => set((state) => ({
    activeTasks: state.activeTasks.map((task) => task.id === id ? { ...task, ...updates } : task),
  })),

  pauseMission: async () => {
    set({ error: 'Pause/resume is not exposed until every configured runtime supports safe resumable cancellation. Use Stop to cancel the current mission.' });
  },

  stopMission: async (id) => {
    try {
      const mission = await apiRequest<Mission>(`/missions/${id}/cancel`, { method: 'POST' });
      set((state) => {
        const cancelledQueueIds = new Set(state.queuedTurns
          .filter((turn) => turn.missionId === id)
          .map((turn) => turn.id));
        const isActiveTarget = state.activeMissionId === id;
        return {
          missions: state.missions.map((item) => item.id === id ? { ...item, ...mission, status: mission.status || 'cancelled' } : item),
          queuedTurns: state.queuedTurns.filter((turn) => turn.missionId !== id),
          ...(state.pendingMissionStart?.missionId === id ? { pendingMissionStart: null } : {}),
          timeline: state.timeline.map((item) => {
            const itemMissionId = metadataString(item.metadata, 'missionId');
            if (itemMissionId ? itemMissionId !== id : !isActiveTarget) return item;
            const queueId = typeof item.metadata?.queueId === 'string' ? item.metadata.queueId : undefined;
            const isOptimisticPending = Boolean(
              (queueId && cancelledQueueIds.has(queueId))
              || item.metadata?.queued === true
              || item.metadata?.starting === true
              || item.id.startsWith('queued-event-'),
            );
            if (!isOptimisticPending) return item;
            if (item.type === 'user_message') {
              return { ...item, metadata: { ...item.metadata, queued: false, starting: false, cancelled: true } };
            }
            return {
              ...item,
              eventType: 'turn_cancelled',
              content: 'Queued turn cancelled with the mission.',
              metadata: { ...item.metadata, queued: false, starting: false, cancelled: true },
            };
          }),
        };
      });
      return mission;
    } catch (error: any) {
      const message = error?.message || 'Mission cancellation failed.';
      set({ error: message });
      throw new Error(message);
    }
  },

  retryMission: async (id) => {
    try {
      await apiRequest(`/missions/${id}/retry`, { method: 'POST' });
      set((state) => ({ missions: state.missions.map((mission) => {
        if (mission.id !== id) return mission;
        const status = mission.recovery?.kind === 'publication_retry' ? 'applying'
          : mission.recovery?.kind === 'verification_retry' ? 'verifying' : 'running';
        return { ...mission, status };
      }) }));
      await get().fetchMissionState(id);
    } catch (error: any) {
      const message = error?.message || 'Mission retry failed.';
      set({ error: message });
      throw new Error(message);
    }
  },
}));

defaultFetchMissionState = useMissionStore.getState().fetchMissionState;

/** Use the same explicit transport whitelist for starts and durable commands. */
export function buildMissionCommandOptions(options?: StartMissionOptions, clientMessageId?: string): Record<string, unknown> | undefined {
  const resolvedClientMessageId = clientMessageId ?? options?.clientMessageId;
  if (!options && !resolvedClientMessageId) return undefined;
  const { request: _request, title: _title, workspaceId: _workspace,
    ...serialized } = buildMissionRequestBody('', undefined, options, resolvedClientMessageId);
  if (resolvedClientMessageId === undefined) delete serialized.clientMessageId;
  // Legacy follow-ups without a policy selection inherit the mission policy.
  if (!options?.executionMode && !options?.trustMode) {
    delete serialized.executionMode;
    delete serialized.automationOverrides;
  }
  return serialized;
}

function attachmentMetadataFromItem(item: TimelineItem): Record<string, unknown> {
  return { attachments: item.metadata?.attachments, attachmentIds: item.metadata?.attachmentIds,
    workspaceId: item.metadata?.workspaceId, workMode: item.metadata?.workMode, teamLaunch: item.metadata?.teamLaunch };
}

function sameUserTurn(left: TimelineItem, right: TimelineItem): boolean {
  if (left.type !== 'user_message' || right.type !== 'user_message') return false;
  if (left.id === right.id) return true;
  const clientId = metadataString(right.metadata, 'clientMessageId');
  const turnId = metadataString(right.metadata, 'turnId');
  return Boolean((clientId && (left.id === clientId || left.metadata?.clientMessageId === clientId || left.metadata?.queueId === clientId))
    || (turnId && left.metadata?.turnId === turnId));
}

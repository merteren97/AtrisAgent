import { useMissionStore, type TimelineItem } from '@/stores/mission-store';
import { useAgentStore } from '@/stores/agent-store';
import { useAccountStore } from '@/stores/account-store';
import { useOrchestrationGraphStore } from '@/stores/orchestration-graph-store';
import { getApiOrigin, isAccountSessionRejection, runtimeHeaders } from '@/lib/api-client';
import { getAuthToken, notifyUnauthorized } from '@/lib/token-provider';
import { consumeSseFrames } from '@/lib/sse-parser';
import { boundStreamContent, compactTimelineMetadata } from '@/lib/timeline-metadata';

let reconnectTimer: number | null = null;
let streamAbortController: AbortController | null = null;
let transportActive = false;
const reconcileMissions = new Set<string>();
let unsubscribeMission: (() => void) | null = null;
const highestSequenceByMission = new Map<string, number>();
const refreshedPlanByMission = new Map<string, string>();
const TEXT_DELTA_BATCH_MS = 50;
const THOUGHT_DELTA_BATCH_MS = 120;

type PendingTextDelta = {
  key: string;
  eventData: any;
  content: string;
  agentRole: string;
  orchestratorOutput: boolean;
  eventIds: string[];
  eventIdsTruncated: boolean;
  startSequence?: number;
  endSequence?: number;
  timer: ReturnType<typeof setTimeout>;
};

type PendingThoughtDelta = {
  key: string;
  eventData: any;
  content: string;
  agentRole: string;
  eventIds: string[];
  eventIdsTruncated: boolean;
  startSequence?: number;
  endSequence?: number;
  timer: ReturnType<typeof setTimeout>;
};

const pendingTextDeltas: PendingTextDelta[] = [];
const pendingThoughtDeltas = new Map<string, PendingThoughtDelta>();
const MAX_BATCH_EVENT_IDS = 64;

function timestampLabel(value?: string): string {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime())
    ? new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function append(eventData: any, content: string, options: Partial<TimelineItem> = {}): void {
  const store = useMissionStore.getState();
  if (!store.activeMissionId || eventData.missionId !== store.activeMissionId) return;
  store.addTimelineItem({
    id: eventData.id || crypto.randomUUID(),
    type: options.type || 'event',
    content,
    timestamp: timestampLabel(eventData.timestamp),
    eventType: options.eventType || eventData.type,
    agentRole: options.agentRole,
    metadata: { ...eventData, ...options.metadata },
  });
}

function streamKey(eventData: any, sourceRole: string): string {
  const agentId = optionalString(eventData.agentInstanceId) || sourceRole;
  const responseId = optionalString(eventData.turnId)
    || optionalString(eventData.responseId)
    || optionalString(eventData.messageId)
    || optionalString(eventData.taskId)
    || 'default';
  return `${eventData.missionId}:${agentId}:${responseId}`;
}

function thoughtStreamKey(eventData: any, agentRole: string): string {
  const agentId = optionalString(eventData.agentInstanceId) || agentRole;
  const taskId = optionalString(eventData.taskId) || optionalString(eventData.turnId) || 'default';
  return `${eventData.missionId}:${agentId}:${taskId}`;
}

function streamAgentPrefix(eventData: any): string | undefined {
  const agentId = optionalString(eventData.agentInstanceId);
  return agentId ? `${eventData.missionId}:${agentId}:` : undefined;
}

function projectStreamEventData(eventData: any): any {
  const projected = { ...eventData };
  // Keep streamed text in TimelineItem.content only. Holding it in the queued
  // event object as well doubles the hot-path memory cost.
  delete projected.content;
  delete projected.thought;
  return projected;
}

function appendBatchEventId(
  pending: Pick<PendingTextDelta, 'eventIds' | 'eventIdsTruncated'>,
  eventData: any,
): void {
  const id = optionalString(eventData.id);
  if (!id || pending.eventIds.includes(id)) return;
  if (pending.eventIds.length < MAX_BATCH_EVENT_IDS) {
    pending.eventIds.push(id);
    return;
  }
  // Keep the first IDs and the latest ID. Sequence bounds below cover the
  // omitted middle when hydration races a still-persisting stream.
  pending.eventIds[pending.eventIds.length - 1] = id;
  pending.eventIdsTruncated = true;
}

function recordSequence(eventData: any): void {
  if (typeof eventData.sequence === 'number') highestSequenceByMission.set(eventData.missionId, eventData.sequence);
}

function flushTextDelta(pending: PendingTextDelta): void {
  clearTimeout(pending.timer);
  const index = pendingTextDeltas.indexOf(pending);
  if (index >= 0) pendingTextDeltas.splice(index, 1);
  const store = useMissionStore.getState();
  if (!store.activeMissionId || pending.eventData.missionId !== store.activeMissionId) return;
  append(pending.eventData, pending.content, {
    type: pending.orchestratorOutput ? 'orchestrator_message' : 'event',
    agentRole: pending.agentRole,
    metadata: {
      streamKey: pending.key,
      streamEventIds: pending.eventIds,
      ...(pending.eventIdsTruncated ? { streamEventIdsTruncated: true } : {}),
      ...(pending.startSequence !== undefined ? { streamStartSequence: pending.startSequence } : {}),
      ...(pending.endSequence !== undefined ? { streamEndSequence: pending.endSequence, sequence: pending.endSequence } : {}),
    },
  });
  if (pending.eventData.agentInstanceId) {
    useAgentStore.getState().patchAgent(pending.eventData.agentInstanceId, { lastActivityAt: pending.eventData.timestamp });
  }
}

/** Flushes queued stream fragments before an ordered non-text event is applied. */
export function flushPendingTextDeltas(missionId?: string, streamOrAgentPrefix?: string): void {
  for (const pending of [...pendingTextDeltas]) {
    if (missionId && pending.eventData.missionId !== missionId) continue;
    if (streamOrAgentPrefix && pending.key !== streamOrAgentPrefix && !pending.key.startsWith(streamOrAgentPrefix)) continue;
    flushTextDelta(pending);
  }
}

function flushThoughtDelta(pending: PendingThoughtDelta): void {
  clearTimeout(pending.timer);
  if (pendingThoughtDeltas.get(pending.key) === pending) {
    pendingThoughtDeltas.delete(pending.key);
  }
  const store = useMissionStore.getState();
  if (!store.activeMissionId || pending.eventData.missionId !== store.activeMissionId) return;
  append(pending.eventData, pending.content, {
    type: 'event',
    eventType: 'agent_thought',
    agentRole: pending.agentRole,
    metadata: {
      streamKey: pending.key,
      streamEventIds: pending.eventIds,
      ...(pending.eventIdsTruncated ? { streamEventIdsTruncated: true } : {}),
      ...(pending.startSequence !== undefined ? { streamStartSequence: pending.startSequence } : {}),
      ...(pending.endSequence !== undefined ? { streamEndSequence: pending.endSequence, sequence: pending.endSequence } : {}),
    },
  });
  if (pending.eventData.agentInstanceId) {
    useAgentStore.getState().patchAgent(pending.eventData.agentInstanceId, { lastActivityAt: pending.eventData.timestamp });
  }
}

/** Flushes queued thought fragments before an ordered non-thought event is applied. */
export function flushPendingThoughtDeltas(missionId?: string, streamOrAgentPrefix?: string): void {
  for (const pending of [...pendingThoughtDeltas.values()]) {
    if (missionId && pending.eventData.missionId !== missionId) continue;
    if (streamOrAgentPrefix && pending.key !== streamOrAgentPrefix && !pending.key.startsWith(streamOrAgentPrefix)) continue;
    flushThoughtDelta(pending);
  }
}

function queueThoughtDelta(eventData: any, content: string, agentRole: string): void {
  if (!content) {
    if (eventData.agentInstanceId) useAgentStore.getState().patchAgent(eventData.agentInstanceId, { lastActivityAt: eventData.timestamp });
    return;
  }
  const key = thoughtStreamKey(eventData, agentRole);
  const existing = pendingThoughtDeltas.get(key);
  if (existing) {
    existing.content = boundStreamContent(existing.content + content);
    existing.eventData = { ...existing.eventData, ...projectStreamEventData(eventData), id: existing.eventData.id };
    existing.endSequence = typeof eventData.sequence === 'number' ? eventData.sequence : existing.endSequence;
    appendBatchEventId(existing, eventData);
    return;
  }
  let pending!: PendingThoughtDelta;
  pending = {
    key,
    eventData: projectStreamEventData(eventData),
    content: boundStreamContent(content),
    agentRole,
    eventIds: optionalString(eventData.id) ? [eventData.id] : [],
    eventIdsTruncated: false,
    startSequence: typeof eventData.sequence === 'number' ? eventData.sequence : undefined,
    endSequence: typeof eventData.sequence === 'number' ? eventData.sequence : undefined,
    timer: setTimeout(() => flushThoughtDelta(pending), THOUGHT_DELTA_BATCH_MS),
  };
  pendingThoughtDeltas.set(key, pending);
}

function queueTextDelta(eventData: any, content: string, agentRole: string, orchestratorOutput: boolean): void {
  if (!content) {
    if (eventData.agentInstanceId) useAgentStore.getState().patchAgent(eventData.agentInstanceId, { lastActivityAt: eventData.timestamp });
    return;
  }
  const key = streamKey(eventData, agentRole);
  // Only coalesce adjacent fragments. A map keyed by agent would reorder
  // interleaved streams (A1, B1, A2) when the queues flush.
  const existing = pendingTextDeltas[pendingTextDeltas.length - 1];
  if (existing?.key === key) {
    existing.content = boundStreamContent(existing.content + content);
    existing.eventData = { ...existing.eventData, ...projectStreamEventData(eventData), id: existing.eventData.id };
    existing.endSequence = typeof eventData.sequence === 'number' ? eventData.sequence : existing.endSequence;
    appendBatchEventId(existing, eventData);
    return;
  }
  let pending!: PendingTextDelta;
  pending = {
    key,
    eventData: projectStreamEventData(eventData),
    content: boundStreamContent(content),
    agentRole,
    orchestratorOutput,
    eventIds: optionalString(eventData.id) ? [eventData.id] : [],
    eventIdsTruncated: false,
    startSequence: typeof eventData.sequence === 'number' ? eventData.sequence : undefined,
    endSequence: typeof eventData.sequence === 'number' ? eventData.sequence : undefined,
    timer: setTimeout(() => flushTextDelta(pending), TEXT_DELTA_BATCH_MS),
  };
  pendingTextDeltas.push(pending);
}

function shortAgent(agentId?: string): string {
  return agentId ? agentId.slice(0, 8) : 'agent';
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function handleIncomingEvent(eventData: any): void {
  if (!eventData?.type) return;
  const missions = useMissionStore.getState();
  if (!missions.activeMissionId || eventData.missionId !== missions.activeMissionId) return;
  if (typeof eventData.sequence === 'number') {
    const previous = highestSequenceByMission.get(eventData.missionId) || 0;
    if (eventData.sequence <= previous) return;
    if (previous > 0 && eventData.sequence > previous + 1) {
      markTransportGap(eventData.missionId);
      useOrchestrationGraphStore.getState().applyMissionEvent(eventData.missionId, {
        type: 'stream_gap',
        missionId: eventData.missionId,
      });
      streamAbortController?.abort();
      scheduleReconnect();
      return;
    }
  }
  const agents = useAgentStore.getState();
  if (eventData.type !== 'text_delta' && eventData.type !== 'agent_thought') {
    flushPendingTextDeltas(eventData.missionId);
    flushPendingThoughtDeltas(eventData.missionId);
  } else if (eventData.type === 'agent_thought') {
    const targetPrefix = streamAgentPrefix(eventData)
      || streamKey(eventData, eventData.agentRole || eventData.role || 'agent');
    flushPendingTextDeltas(eventData.missionId, targetPrefix);
  } else if (eventData.type === 'text_delta') {
    const sourceAgent = agents.agents.find((agent) => agent.id === eventData.agentInstanceId);
    const sourceRole = sourceAgent?.role || eventData.agentRole || eventData.role || 'agent';
    const targetPrefix = streamAgentPrefix(eventData) || thoughtStreamKey(eventData, sourceRole);
    flushPendingThoughtDeltas(eventData.missionId, targetPrefix);
  }
  const isCancelledExecution = (): boolean => {
    const missionCancelled = missions.missions.find((mission) => mission.id === eventData.missionId)?.status === 'cancelled';
    const taskCancelled = eventData.taskId
      && missions.activeTasks.find((task) => task.id === eventData.taskId)?.status === 'cancelled';
    const agentCancelled = eventData.agentInstanceId
      && agents.agents.find((agent) => agent.id === eventData.agentInstanceId)?.status === 'cancelled';
    return Boolean(missionCancelled || taskCancelled || agentCancelled);
  };

  switch (eventData.type) {
    case 'user_message': {
      const content = String(eventData.content || '').trim();
      if (!content) break;
      const optimisticId = optionalString(eventData.clientMessageId);
      const optimistic = optimisticId && missions.timeline.some((item) => (
        item.type === 'user_message'
        && (item.metadata?.queueId === optimisticId || item.metadata?.clientMessageId === optimisticId)
      ));
      if (optimistic) {
        useMissionStore.setState((state) => ({ timeline: state.timeline.map((item) => item.type === 'user_message'
          && (item.metadata?.queueId === optimisticId || item.metadata?.clientMessageId === optimisticId)
          ? { ...item, id: eventData.id, metadata: { ...item.metadata, ...compactTimelineMetadata(eventData), durable: true, turnId: eventData.turnId } }
          : item) }));
      } else if (!missions.timeline.some((item) => item.id === eventData.id)) append(eventData, content, { type: 'user_message' });
      break;
    }

    case 'mission_started':
      append(eventData, `Mission started: ${eventData.title || eventData.missionId}`, { agentRole: 'orchestrator' });
      if (eventData.missionId) missions.updateMissionStatus(eventData.missionId, 'running');
      break;

    case 'turn_queued':
    case 'turn_started':
    case 'turn_steered':
    case 'turn_cancelled':
      append(eventData, eventData.type === 'turn_queued' ? 'Queued for the next conversation turn.'
        : eventData.type === 'turn_started' ? 'Conversation turn started.'
          : eventData.type === 'turn_steered' ? 'Guidance queued with priority for the next orchestrator turn.'
            : `Conversation turn cancelled${eventData.reason ? `: ${eventData.reason}` : '.'}`, { agentRole: 'orchestrator' });
      break;

    case 'plan_generated':
      append(eventData, eventData.summary || `Generated ${eventData.taskCount || 0} executable tasks.`, {
        agentRole: 'orchestrator', metadata: { taskCount: eventData.taskCount, planId: eventData.planId },
      });
      if (eventData.missionId && eventData.planId && refreshedPlanByMission.get(eventData.missionId) !== eventData.planId) {
        refreshedPlanByMission.set(eventData.missionId, eventData.planId);
        void missions.refreshMissionMetadata(eventData.missionId);
      }
      break;

    case 'plan_revised':
      append(eventData, `Same conversation, new plan: ${eventData.reason || 'Execution evidence changed the plan.'}`, {
        agentRole: 'orchestrator', metadata: { planId: eventData.planId, previousPlanId: eventData.previousPlanId, changedTaskIds: eventData.changedTaskIds },
      });
      break;

    case 'task_created': {
      const role = optionalString(eventData.assignedRole) || 'orchestrator';
      append(eventData, `Task ready: ${eventData.title || eventData.taskId}`, { agentRole: role });
      agents.ensureAgentFromAssignment(eventData);
      if (eventData.taskId) missions.patchTask(eventData.taskId, {
        status: 'ready',
        assignedRole: optionalString(eventData.assignedRole),
        ...(optionalString(eventData.agentInstanceId) ? { assignedAgentId: optionalString(eventData.agentInstanceId) } : {}),
      });
      break;
    }

    case 'task_assigned': {
      const assignedAgentId = optionalString(eventData.agentInstanceId);
      append(eventData, `Task assigned to ${eventData.role}: ${eventData.taskId}`, { agentRole: eventData.role });
      agents.ensureAgentFromAssignment(eventData);
      if (eventData.taskId) missions.patchTask(eventData.taskId, {
        status: 'ready',
        assignedRole: optionalString(eventData.role),
        ...(assignedAgentId ? { assignedAgentId } : {}),
      });
      break;
    }

    case 'task_claimed': {
      const task = missions.activeTasks.find((item) => item.id === eventData.taskId);
      const assignedAgentId = optionalString(eventData.agentInstanceId);
      append(eventData, `Execution context prepared for ${eventData.taskId}.`, { agentRole: task?.assignedRole || 'agent' });
      if (eventData.taskId) missions.patchTask(eventData.taskId, {
        status: 'claimed',
        ...(assignedAgentId ? { assignedAgentId } : {}),
        ...(optionalString(eventData.worktreePath) ? { worktreeId: optionalString(eventData.worktreePath) } : {}),
      });
      break;
    }

    case 'task_split':
      append(eventData, `Task split into ${eventData.childTaskIds?.length || 0} focused tasks: ${eventData.reason || ''}`, { agentRole: 'orchestrator' });
      break;

    case 'task_merged':
      append(eventData, `Tasks merged into ${eventData.mergedTaskId}: ${eventData.reason || ''}`, { agentRole: 'orchestrator' });
      break;

    case 'agent_spawned':
      if (isCancelledExecution()) break;
      append(eventData, `${eventData.displayName || eventData.role || 'Agent'} spawned${eventData.parentAgentId ? ` by ${shortAgent(eventData.parentAgentId)}` : ''}: ${eventData.spawnReason || 'Specialized work required.'}`, {
        agentRole: eventData.role,
      });
      agents.upsertAgent({
        id: eventData.agentInstanceId,
        missionId: eventData.missionId || '',
        role: eventData.role || 'builder',
        model: eventData.model || 'Scheduler selected',
        status: 'idle',
        parentAgentId: eventData.parentAgentId ?? null,
        displayName: eventData.displayName,
        specialty: eventData.specialty,
        taskId: eventData.taskId ?? null,
        spawnReason: eventData.spawnReason,
        workspaceMode: eventData.workspaceMode,
        progress: 0,
        unreadMessages: 0,
        createdAt: eventData.timestamp,
        lastActivityAt: eventData.timestamp,
      });
      break;

    case 'agent_started': {
      if (isCancelledExecution()) break;
      append(eventData, `${eventData.displayName || eventData.role || 'Agent'} started with ${eventData.model || 'runtime-selected model'}.`, { agentRole: eventData.role });
      agents.upsertAgent({
        id: eventData.agentInstanceId,
        missionId: eventData.missionId || '',
        role: eventData.role || 'builder',
        model: eventData.model || 'Runtime selected',
        status: 'running',
        parentAgentId: eventData.parentAgentId,
        displayName: eventData.displayName,
        specialty: eventData.specialty,
        taskId: eventData.taskId,
        spawnReason: eventData.spawnReason,
        workspaceMode: eventData.workspaceMode,
        startedAt: eventData.timestamp,
        lastActivityAt: eventData.timestamp,
      });
      if (eventData.taskId) missions.patchTask(eventData.taskId, {
        status: 'running',
        assignedRole: optionalString(eventData.role),
        assignedAgentId: optionalString(eventData.agentInstanceId),
      });
      break;
    }

    case 'agent_progressed': {
      if (isCancelledExecution()) break;
      append(eventData, eventData.progress || 'Agent progress updated.', { agentRole: eventData.role || 'agent' });
      const activeAgent = agents.agents.find((agent) => agent.id === eventData.agentInstanceId);
      if (eventData.agentInstanceId) agents.patchAgent(eventData.agentInstanceId, {
        status: 'running',
        statusMessage: eventData.progress,
        progress: typeof eventData.percentage === 'number' ? eventData.percentage : undefined,
        lastActivityAt: eventData.timestamp,
      });
      const taskId = optionalString(eventData.taskId) || optionalString(activeAgent?.taskId);
      if (taskId) missions.patchTask(taskId, { status: 'running' });
      break;
    }

    case 'agent_waiting':
      if (isCancelledExecution()) break;
      append(eventData, `Agent waiting: ${eventData.reason || 'Waiting for another agent or dependency.'}`, { agentRole: eventData.role || 'agent' });
      if (eventData.agentInstanceId) agents.patchAgent(eventData.agentInstanceId, {
        status: 'waiting', statusMessage: eventData.reason, lastActivityAt: eventData.timestamp,
      });
      break;

    case 'agent_resumed':
      if (isCancelledExecution()) break;
      append(eventData, `Agent resumed${eventData.reason ? `: ${eventData.reason}` : '.'}`, { agentRole: eventData.role || 'agent' });
      if (eventData.agentInstanceId) agents.patchAgent(eventData.agentInstanceId, {
        status: 'running', statusMessage: eventData.reason || 'Resumed', lastActivityAt: eventData.timestamp,
      });
      break;

    case 'agent_completed': {
      if (isCancelledExecution()) break;
      append(eventData, eventData.summary || 'Agent completed its execution.', { agentRole: eventData.role || 'agent' });
      if (eventData.agentInstanceId) agents.patchAgent(eventData.agentInstanceId, {
        status: 'completed', progress: 100, statusMessage: eventData.summary || 'Completed', completedAt: eventData.timestamp, lastActivityAt: eventData.timestamp,
      });
      break;
    }

    case 'agent_cancelled':
      append(eventData, `Agent cancelled: ${eventData.reason || 'Mission cancelled.'}`, { agentRole: eventData.role || 'agent' });
      if (eventData.agentInstanceId) agents.patchAgent(eventData.agentInstanceId, {
        status: 'cancelled', statusMessage: eventData.reason || 'Mission cancelled.', completedAt: eventData.timestamp, lastActivityAt: eventData.timestamp,
      });
      if (eventData.taskId) missions.patchTask(eventData.taskId, { status: 'cancelled' });
      if (eventData.missionId) missions.updateMissionStatus(eventData.missionId, 'cancelled');
      break;

    case 'agent_message_sent': {
      const from = agents.agents.find((agent) => agent.id === eventData.fromAgentId);
      const to = agents.agents.find((agent) => agent.id === eventData.toAgentId);
      append(eventData, `${from?.displayName || from?.role || shortAgent(eventData.fromAgentId)} → ${to?.displayName || to?.role || shortAgent(eventData.toAgentId)}: ${eventData.content}`, {
        agentRole: from?.role || 'agent',
        metadata: {
          kind: eventData.kind,
          taskId: eventData.taskId,
          deliveryMode: eventData.deliveryMode,
        },
      });
      if (to) agents.patchAgent(to.id, {
        unreadMessages: (to.unreadMessages || 0) + 1,
        lastActivityAt: eventData.timestamp,
      });
      break;
    }

    case 'agent_message_read': {
      const target = agents.agents.find((agent) => agent.id === eventData.agentInstanceId);
      if (target) agents.patchAgent(target.id, {
        unreadMessages: Math.max(0, (target.unreadMessages || 0) - 1,
        ),
        lastActivityAt: eventData.timestamp,
      });
      break;
    }

    case 'agent_context_attached':
      append(eventData, `Context attached: ${eventData.label || eventData.sourceType}`, { agentRole: eventData.role || 'agent' });
      break;

    case 'agent_context_compacted':
      append(eventData, `Context compacted${eventData.beforeTokens && eventData.afterTokens ? `: ${eventData.beforeTokens} → ${eventData.afterTokens} tokens` : '.'}`, { agentRole: eventData.role || 'agent' });
      break;

    case 'agent_thought': {
      if (isCancelledExecution()) break;
      const thoughtRole = eventData.agentRole || eventData.role || 'agent';
      if (typeof eventData.thought === 'string' && eventData.thought.length > 0) {
        queueThoughtDelta(eventData, eventData.thought, thoughtRole);
        if (eventData.missionId) {
          useOrchestrationGraphStore.getState().applyMissionEvent(eventData.missionId, eventData);
        }
        recordSequence(eventData);
        return;
      }
      append(eventData, 'Agent is reasoning.', { agentRole: thoughtRole });
      if (eventData.agentInstanceId) agents.patchAgent(eventData.agentInstanceId, { lastActivityAt: eventData.timestamp });
      break;
    }

    case 'text_delta': {
      if (isCancelledExecution()) break;
      const sourceAgent = agents.agents.find((agent) => agent.id === eventData.agentInstanceId);
      const sourceRole = sourceAgent?.role || eventData.agentRole || eventData.role || 'agent';
      const orchestratorOutput = sourceRole === 'orchestrator' || String(eventData.agentInstanceId || '').startsWith('orchestrator-');
      queueTextDelta(eventData, String(eventData.content || ''), sourceRole, orchestratorOutput);
      recordSequence(eventData);
      return;
    }

    case 'agent_tool_call':
    case 'tool_call_started':
      if (isCancelledExecution()) break;
      append(eventData, `Tool started: ${eventData.toolName || 'tool'}`, {
        agentRole: eventData.agentRole || 'agent',
        metadata: {
          toolCallId: eventData.toolCallId,
          toolName: eventData.toolName,
          args: eventData.args,
          ...(eventData.mcpServer ? { mcpServer: eventData.mcpServer } : {}),
          ...(eventData.mcpTool ? { mcpTool: eventData.mcpTool } : {}),
          ...(eventData.toolCategory ? { toolCategory: eventData.toolCategory } : {}),
        },
      });
      if (eventData.agentInstanceId) agents.patchAgent(eventData.agentInstanceId, {
        statusMessage: `Using ${eventData.toolName || 'tool'}`, lastActivityAt: eventData.timestamp,
      });
      break;

    case 'tool_call_completed':
      if (isCancelledExecution()) break;
      append(eventData, `${eventData.toolName || 'Tool'} ${eventData.success ? 'completed' : 'failed'}.`, {
        agentRole: eventData.agentRole || 'agent',
        metadata: {
          toolCallId: eventData.toolCallId,
          toolName: eventData.toolName,
          result: eventData.result,
          success: eventData.success,
          ...(eventData.mcpServer ? { mcpServer: eventData.mcpServer } : {}),
          ...(eventData.mcpTool ? { mcpTool: eventData.mcpTool } : {}),
          ...(eventData.toolCategory ? { toolCategory: eventData.toolCategory } : {}),
        },
      });
      if (eventData.agentInstanceId) agents.patchAgent(eventData.agentInstanceId, {
        statusMessage: `${eventData.toolName || 'Tool'} ${eventData.success ? 'completed' : 'failed'}`,
        lastActivityAt: eventData.timestamp,
      });
      break;

    case 'file_changed':
      if (isCancelledExecution()) break;
      append(eventData, `${eventData.changeType || 'Modified'} ${eventData.path}`, { agentRole: eventData.agentRole || 'builder' });
      if (eventData.agentInstanceId) agents.patchAgent(eventData.agentInstanceId, {
        statusMessage: `${eventData.changeType || 'Modified'} ${eventData.path}`, lastActivityAt: eventData.timestamp,
      });
      break;

    case 'approval_requested':
      append(eventData, eventData.description || 'Approval required.', {
        agentRole: 'orchestrator',
        metadata: { approvalStatus: 'pending' },
      });
      if (eventData.missionId) missions.updateMissionStatus(eventData.missionId, 'waiting_for_approval');
      break;

    case 'approval_responded': {
      const decision = typeof eventData.approved === 'boolean'
        ? (eventData.approved ? 'approved' : 'rejected')
        : undefined;
      append(
        eventData,
        decision
          ? `Approval ${decision} by ${eventData.decidedBy || 'user'}.`
          : 'Approval decision recorded.',
        {
          agentRole: 'orchestrator',
          metadata: decision ? { approvalStatus: decision } : {},
        },
      );
      break;
    }

    case 'verification_started':
      append(eventData, 'Verification started.', { agentRole: 'qa' });
      if (eventData.missionId) missions.updateMissionStatus(eventData.missionId, 'verifying');
      break;

    case 'verification_finding':
      append(eventData, `${String(eventData.severity || 'finding').toUpperCase()}: ${eventData.title || eventData.description}`, { agentRole: 'qa' });
      break;

    case 'verification_completed':
      append(eventData, `${eventData.passed ? 'Verification passed' : 'Verification found issues'} — ${eventData.summary || `${eventData.findingCount || 0} findings`}`, { agentRole: 'qa' });
      break;

    case 'review_completed':
      append(eventData, eventData.approved ? 'Review approved.' : `Review requested changes: ${eventData.findings || ''}`, { agentRole: 'reviewer' });
      break;

    case 'revision_requested':
      append(eventData, `Revision sent back to the Builder: ${eventData.reason}`, { agentRole: 'reviewer' });
      if (eventData.taskId) missions.patchTask(eventData.taskId, { status: 'revision_requested' });
      if (eventData.missionId) missions.updateMissionStatus(eventData.missionId, 'revising');
      break;

    case 'check_completed':
      append(eventData, `${eventData.checkName || 'Check'}: ${eventData.passed ? 'passed' : 'failed'} — ${eventData.summary || ''}`, { agentRole: 'qa' });
      break;

    case 'artifact_created':
      append(eventData, `Artifact created: ${eventData.name || eventData.artifactId}`, {
        agentRole: eventData.agentRole || 'agent',
      });
      break;

    case 'supervisor_decision':
      append(eventData, eventData.summary || `Supervisor decision (${eventData.kind || 'plan'})`, {
        agentRole: 'orchestrator',
      });
      break;

    case 'task_outcome_recorded':
      append(
        eventData,
        eventData.verdict === 'blocked_by_env'
          ? `Environment blocked: ${eventData.summary || eventData.taskId}`
          : eventData.summary || `Outcome recorded (${eventData.verdict || eventData.execution})`,
        { agentRole: eventData.role || 'agent' },
      );
      break;

    case 'changes_applied':
      append(eventData, `Changes applied. ${eventData.filesChanged || 0} files changed.`, { agentRole: 'orchestrator' });
      break;

    case 'task_completed':
      if (isCancelledExecution()) break;
      append(eventData, `Task completed: ${eventData.taskId}`, { agentRole: eventData.agentRole || 'builder' });
      if (eventData.taskId) missions.patchTask(eventData.taskId, { status: 'done' });
      if (eventData.agentInstanceId) agents.patchAgent(eventData.agentInstanceId, { status: 'completed', progress: 100, lastActivityAt: eventData.timestamp });
      void missions.refreshMissionMetadata(eventData.missionId);
      break;

    case 'task_failed': {
      const current = eventData.agentInstanceId
        ? agents.agents.find((agent) => agent.id === eventData.agentInstanceId)
        : undefined;
      const cancelledTask = eventData.taskId && missions.activeTasks.find((task) => task.id === eventData.taskId)?.status === 'cancelled';
      const cancelledMission = missions.missions.find((mission) => mission.id === eventData.missionId)?.status === 'cancelled';
      if (current?.status === 'cancelled' || cancelledTask || cancelledMission) {
        if (eventData.taskId) missions.patchTask(eventData.taskId, { status: 'cancelled' });
        break;
      }
      append(eventData, `Execution failed: ${eventData.error || 'Unknown runtime error'}`, { agentRole: eventData.agentRole || 'builder' });
      if (eventData.taskId) missions.patchTask(eventData.taskId, { status: 'rejected' });
      if (eventData.agentInstanceId) agents.patchAgent(eventData.agentInstanceId, {
        status: 'failed', statusMessage: eventData.error || 'Execution failed', completedAt: eventData.timestamp, lastActivityAt: eventData.timestamp,
      });
      void missions.refreshMissionMetadata(eventData.missionId);
      break;
    }

    case 'agent_error':
      // stderr/runtime diagnostics can be emitted before a terminal task_failed.
      // Surface the evidence without turning a still-running task into a false failure.
      if (isCancelledExecution()) break;
      append(eventData, `Runtime diagnostic: ${eventData.error || 'Unknown runtime diagnostic'}`, { agentRole: eventData.agentRole || 'agent' });
      if (eventData.agentInstanceId) {
        const current = agents.agents.find((agent) => agent.id === eventData.agentInstanceId);
        if (current?.status !== 'cancelled') agents.patchAgent(eventData.agentInstanceId, {
          statusMessage: eventData.error || 'Runtime diagnostic', lastActivityAt: eventData.timestamp,
        });
      }
      break;

    case 'mission_completed':
      if (isCancelledExecution()) break;
      append(eventData, eventData.summary || 'Mission completed.', { type: 'orchestrator_message', agentRole: 'orchestrator' });
      if (eventData.missionId) missions.updateMissionStatus(eventData.missionId, 'completed');
      break;

    case 'mission_failed':
      if (isCancelledExecution()) break;
      append(eventData, `Mission failed: ${eventData.reason || 'Unknown error'}`, { agentRole: 'orchestrator' });
      if (eventData.missionId) missions.updateMissionStatus(eventData.missionId, 'failed');
      break;

    case 'process_started':
      append(eventData, `${eventData.role || 'Process'} started${eventData.model ? ` with ${eventData.model}` : ''}.`, { agentRole: eventData.role || 'orchestrator' });
      break;
    case 'process_output_delta':
      append(eventData, eventData.content || '', { agentRole: eventData.role || 'orchestrator' });
      break;
    case 'process_tool_started':
      append(eventData, `Tool started: ${eventData.toolName || 'tool'}`, { agentRole: eventData.role || 'orchestrator' });
      break;
    case 'process_tool_completed':
      append(eventData, `${eventData.toolName || 'Tool'} ${eventData.success ? 'completed' : 'failed'}.`, { agentRole: eventData.role || 'orchestrator' });
      break;
    case 'process_completed':
      append(eventData, eventData.summary || 'Process completed.', { agentRole: eventData.role || 'orchestrator' });
      break;
    case 'process_failed':
      append(eventData, `Process failed: ${eventData.error || 'Unknown runtime error'}`, { agentRole: eventData.role || 'orchestrator' });
      break;

    default:
      append(eventData, `Event: ${eventData.type}`);
  }
  if (eventData.missionId) {
    useOrchestrationGraphStore.getState().applyMissionEvent(eventData.missionId, eventData);
  }
  recordSequence(eventData);
}

function markTransportGap(missionId?: string | null): void {
  const target = missionId || useMissionStore.getState().activeMissionId;
  if (target) reconcileMissions.add(target);
}

function reconcileAfterGap(missionId: string): void {
  if (!reconcileMissions.delete(missionId)) return;
  if (useMissionStore.getState().activeMissionId === missionId) {
    void useMissionStore.getState().fetchMissionState(missionId);
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return;
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    if (transportActive) void connectSse();
  }, 2_000);
}

function handleSseFrame(frame: string): void {
  const eventType = frame
    .split('\n')
    .find((line) => line.startsWith('event:'))
    ?.slice(6)
    .trim();
  const data = frame
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n');
  if (!data) return;
  try {
    const parsed = JSON.parse(data);
    if (eventType === 'stream_gap' || parsed?.type === 'stream_gap') {
      const gapMissionId = optionalString(parsed?.missionId) || useMissionStore.getState().activeMissionId;
      markTransportGap(gapMissionId);
      if (gapMissionId) {
        useOrchestrationGraphStore.getState().applyMissionEvent(gapMissionId, {
          type: 'stream_gap',
          missionId: gapMissionId,
        });
      }
      streamAbortController?.abort();
      scheduleReconnect();
      return;
    }
    handleIncomingEvent(parsed);
  } catch (error) {
    console.error('[EventListener] Invalid SSE event:', error);
  }
}

async function connectSse(): Promise<void> {
  const token = getAuthToken();
  if (!transportActive || !token) return;
  streamAbortController?.abort();
  const controller = new AbortController();
  streamAbortController = controller;
  const missionId = useMissionStore.getState().activeMissionId;
  if (!missionId) {
    useMissionStore.getState().setTransportStatus('idle');
    return;
  }
  useMissionStore.getState().setTransportStatus(reconcileMissions.has(missionId) ? 'reconnecting' : 'connecting');
  try {
    const headers = runtimeHeaders({
      Accept: 'text/event-stream',
      Authorization: `Bearer ${token}`,
      'Cache-Control': 'no-cache',
    });
    const restoredSequence = useMissionStore.getState().timeline.reduce((highest, item) => {
      const sequence = Number(item.metadata?.sequence || 0);
      return sequence > highest ? sequence : highest;
    }, 0);
    const afterSequence = Math.max(highestSequenceByMission.get(missionId) || 0, restoredSequence);
    if (afterSequence > 0) highestSequenceByMission.set(missionId, afterSequence);
    const query = new URLSearchParams({ missionId, afterSequence: String(afterSequence) });
    const response = await fetch(`${getApiOrigin()}/api/events/stream?${query}`, {
      headers,
      signal: controller.signal,
    });
    if (response.status === 401) {
      const payload: unknown = await response.json().catch(() => null);
      if (!controller.signal.aborted && getAuthToken() === token
        && isAccountSessionRejection(response.status, payload)) {
        useMissionStore.getState().setTransportStatus('error', 'Live updates require authentication.');
        notifyUnauthorized();
        return;
      }
    }
    if (!response.ok || !response.body) throw new Error(`SSE connection failed with ${response.status}`);
    useAccountStore.getState().setServiceOnline(true);
    useMissionStore.getState().setTransportStatus('connected');
    reconcileAfterGap(missionId);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (transportActive && !controller.signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      const parsed = consumeSseFrames(buffer, decoder.decode(value, { stream: true }));
      buffer = parsed.remainder;
      parsed.frames.forEach(handleSseFrame);
    }
    if (buffer.trim()) handleSseFrame(buffer.replace(/\r/g, ''));
    if (transportActive && !controller.signal.aborted) {
      useMissionStore.getState().setTransportStatus('reconnecting', 'Live updates disconnected. Reconnecting...');
      markTransportGap(missionId);
      scheduleReconnect();
    }
  } catch (error) {
    if (!transportActive || controller.signal.aborted) return;
    console.warn('[EventListener] Authenticated SSE connection failed:', error);
    useMissionStore.getState().setTransportStatus('error', error instanceof Error ? error.message : 'Live updates unavailable.');
    markTransportGap(missionId);
    scheduleReconnect();
  } finally {
    if (streamAbortController === controller) streamAbortController = null;
  }
}

/** Force the active listener onto the latest runtime origin/token after recovery. */
export function reconnectEventListener(): void {
  if (!transportActive) return;
  markTransportGap();
  streamAbortController?.abort();
  streamAbortController = null;
  if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
  reconnectTimer = null;
  void connectSse();
}

/** Uses fetch streaming so the bearer header never appears in a URL. */
export function initEventListener(): () => void {
  transportActive = true;
  streamAbortController?.abort();
  if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
  reconnectTimer = null;
  unsubscribeMission?.();
  unsubscribeMission = useMissionStore.subscribe((state, previous) => {
    if (state.missions !== previous.missions) {
      const liveIds = new Set(state.missions.map((mission) => mission.id));
      for (const id of highestSequenceByMission.keys()) {
        if (!liveIds.has(id) && id !== state.activeMissionId) {
          highestSequenceByMission.delete(id);
          refreshedPlanByMission.delete(id);
          reconcileMissions.delete(id);
        }
      }
    }
    if (state.activeMissionId === previous.activeMissionId) return;
    flushPendingTextDeltas(previous.activeMissionId || undefined);
    flushPendingThoughtDeltas(previous.activeMissionId || undefined);
    streamAbortController?.abort();
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
    void connectSse();
  });
  void connectSse();
  return () => {
    flushPendingTextDeltas();
    flushPendingThoughtDeltas();
    transportActive = false;
    streamAbortController?.abort();
    streamAbortController = null;
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconcileMissions.clear();
    unsubscribeMission?.();
    unsubscribeMission = null;
    useMissionStore.getState().setTransportStatus('idle');
  };
}

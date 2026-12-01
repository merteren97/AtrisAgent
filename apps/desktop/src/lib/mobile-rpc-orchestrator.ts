import {
  budgetJsonArray,
  utf8ByteLength,
  type MobileMissionAgent,
  type MobileMissionApproval,
  type MobileMissionGraph,
  type MobileMissionQuestion,
  type MobileMissionTask,
} from '@atris-agent-code/remote';

export interface OrchestratorRpcDeps {
  apiRequest: <T>(path: string, init?: RequestInit) => Promise<T>;
  required: (value: unknown) => string;
}

export const ORCHESTRATOR_MUTATING_METHODS = [
  'missionSend',
  'replyMissionQuestion',
  'decideApproval',
] as const;

const ORCHESTRATOR_METHODS = new Set([
  'missionGraph',
  'missionSend',
  'replyMissionQuestion',
  'decideApproval',
  'usageLimits',
]);

const MISSION_GRAPH_MAX_BYTES = 350_000;
const TIMELINE_MAX_ITEMS = 40;

interface RawMissionRecord {
  id: string;
  workspaceId: string;
  title?: string;
  description?: string;
  status?: string;
  planId?: string | null;
  activeRunId?: string | null;
}

interface RawMissionGraphResponse {
  mission?: RawMissionRecord;
  tasks?: Array<{
    id: string;
    title: string;
    status: string;
    assignedAgentId?: string | null;
    assignedRole?: string | null;
    dependsOn?: string[];
    routePreference?: unknown;
  }>;
  agents?: Array<{
    id: string;
    displayName?: string | null;
    role?: string;
    status?: string;
    taskId?: string | null;
    statusMessage?: string | null;
  }>;
  approvals?: Array<{
    id: string;
    type?: string;
    description?: string;
    status?: string;
    taskId?: string | null;
  }>;
  questions?: Array<{
    id?: string;
    questionId?: string;
    prompt?: string;
    questions?: Array<{ question?: string; header?: string; options?: Array<{ label: string; description?: string }> }>;
    agentInstanceId?: string;
    agentId?: string;
    status?: string;
  }>;
  directives?: Array<{ id: string; delivery?: string; content?: string; status?: string; createdAt?: string }>;
  turns?: Array<{ id: string; status?: string; createdAt?: string }>;
  runs?: Array<{ id: string; status?: string; startedAt?: string }>;
  timeline?: Array<Record<string, unknown>>;
}

function mapTaskStatus(status: string): MobileMissionTask['status'] {
  if (status === 'pending' || status === 'in-progress' || status === 'done' || status === 'failed' || status === 'skipped' || status === 'blocked') {
    return status;
  }
  if (status === 'running' || status === 'in_progress') return 'in-progress';
  if (status === 'completed') return 'done';
  return 'pending';
}

function mapAgentStatus(status: string | undefined): MobileMissionAgent['status'] {
  if (status === 'idle' || status === 'working' || status === 'waiting' || status === 'error' || status === 'done') {
    return status;
  }
  if (status === 'running') return 'working';
  if (status === 'completed') return 'done';
  if (status === 'failed') return 'error';
  return 'idle';
}

function mapApprovalStatus(status: string | undefined): MobileMissionApproval['status'] {
  if (status === 'approved' || status === 'rejected') return status;
  return 'pending';
}

async function assertMissionInWorkspace(
  deps: OrchestratorRpcDeps,
  workspaceId: string,
  missionId: string,
): Promise<RawMissionRecord> {
  const result = await deps.apiRequest<{ mission?: RawMissionRecord }>(
    `/missions/${encodeURIComponent(missionId)}`,
  );
  if (!result.mission || result.mission.workspaceId !== workspaceId) {
    throw new Error('Mission no longer exists in this workspace.');
  }
  return result.mission;
}

export async function handleOrchestratorMobileRpc(
  method: string,
  params: Record<string, unknown>,
  deps: OrchestratorRpcDeps,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  if (!ORCHESTRATOR_METHODS.has(method)) {
    return { handled: false };
  }

  if (method === 'usageLimits') {
    try {
      const result = await deps.apiRequest<unknown>('/insights/usage-limits');
      return { handled: true, result };
    } catch {
      return { handled: true, result: { unavailable: true } };
    }
  }

  const workspaceId = deps.required(params.workspaceId);
  const missionId = deps.required(params.missionId);

  if (method === 'missionGraph') {
    let raw: RawMissionGraphResponse;
    try {
      raw = await deps.apiRequest<RawMissionGraphResponse>(`/missions/${encodeURIComponent(missionId)}/graph`);
    } catch {
      raw = await deps.apiRequest<RawMissionGraphResponse>(`/missions/${encodeURIComponent(missionId)}`);
    }

    if (!raw.mission || raw.mission.workspaceId !== workspaceId) {
      throw new Error('Mission no longer exists in this workspace.');
    }

    const tasks = (raw.tasks ?? []).map(task => ({
      id: task.id,
      title: task.title,
      status: mapTaskStatus(task.status),
      ...(task.assignedAgentId ? { assignee: task.assignedAgentId } : {}),
      ...(Array.isArray(task.dependsOn) && task.dependsOn.length > 0 ? { dependencies: task.dependsOn } : {}),
      ...(task.routePreference !== undefined && task.routePreference !== null ? { routePreference: task.routePreference } : {}),
      ...(task.assignedRole ? { assignedRole: task.assignedRole } : {}),
    }));

    const agents: MobileMissionAgent[] = (raw.agents ?? []).map(agent => ({
      id: agent.id,
      name: agent.displayName || agent.role || agent.id,
      status: mapAgentStatus(agent.status),
      ...(agent.taskId ? { currentTaskId: agent.taskId } : {}),
    }));

    const approvals: MobileMissionApproval[] = (raw.approvals ?? []).map(approval => ({
      id: approval.id,
      title: approval.description || approval.type || 'Approval',
      ...(approval.description ? { detail: approval.description } : {}),
      status: mapApprovalStatus(approval.status),
    }));

    const questions: MobileMissionQuestion[] = (raw.questions ?? []).map(question => {
      const firstPrompt = question.questions?.[0];
      return {
        id: question.questionId || question.id || '',
        prompt: question.prompt || firstPrompt?.question || firstPrompt?.header || '',
        ...(question.agentInstanceId || question.agentId ? { agentId: question.agentInstanceId || question.agentId } : {}),
        ...(firstPrompt?.options ? { options: firstPrompt.options } : {}),
        answered: question.status === 'accepted' || question.status === 'delivered',
      };
    });

    const rawTimeline = Array.isArray(raw.timeline)
      ? raw.timeline
      : [
        ...(raw.runs ?? []).map(run => ({ kind: 'run', id: run.id, status: run.status, timestamp: run.startedAt })),
        ...(raw.turns ?? []).map(turn => ({ kind: 'turn', id: turn.id, status: turn.status, timestamp: turn.createdAt })),
        ...(raw.directives ?? []).map(dir => ({ kind: 'directive', id: dir.id, delivery: dir.delivery, status: dir.status, timestamp: dir.createdAt })),
      ].sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
    const timeline = rawTimeline.slice(-TIMELINE_MAX_ITEMS);

    const shell: MobileMissionGraph & {
      mission: RawMissionRecord;
      timeline: unknown[];
      truncated?: boolean;
    } = {
      missionId: raw.mission.id,
      ...(raw.mission.title ? { title: raw.mission.title } : {}),
      mission: {
        id: raw.mission.id,
        workspaceId: raw.mission.workspaceId,
        ...(raw.mission.title ? { title: raw.mission.title } : {}),
        ...(raw.mission.status ? { status: raw.mission.status } : {}),
        ...(raw.mission.planId !== undefined ? { planId: raw.mission.planId } : {}),
        ...(raw.mission.activeRunId !== undefined ? { activeRunId: raw.mission.activeRunId } : {}),
      },
      tasks: [],
      agents: [],
      approvals: [],
      questions: [],
      timeline: [],
      truncated: false,
    };

    const shellBytes = utf8ByteLength(JSON.stringify(shell));
    let remaining = Math.max(0, MISSION_GRAPH_MAX_BYTES - shellBytes - 128);
    let truncated = false;

    const budgetedTasks = budgetJsonArray(tasks, Math.floor(remaining * 0.45), false);
    remaining -= budgetedTasks.byteLength;
    truncated ||= budgetedTasks.truncated;

    const budgetedAgents = budgetJsonArray(agents, Math.floor(remaining * 0.4), false);
    remaining -= budgetedAgents.byteLength;
    truncated ||= budgetedAgents.truncated;

    const budgetedApprovals = budgetJsonArray(approvals, Math.floor(remaining * 0.35), false);
    remaining -= budgetedApprovals.byteLength;
    truncated ||= budgetedApprovals.truncated;

    const budgetedQuestions = budgetJsonArray(questions, Math.floor(remaining * 0.5), false);
    remaining -= budgetedQuestions.byteLength;
    truncated ||= budgetedQuestions.truncated;

    const budgetedTimeline = budgetJsonArray(timeline, Math.max(0, remaining), true);
    truncated ||= budgetedTimeline.truncated;

    return {
      handled: true,
      result: {
        ...shell,
        tasks: budgetedTasks.items,
        agents: budgetedAgents.items,
        approvals: budgetedApprovals.items,
        questions: budgetedQuestions.items,
        timeline: budgetedTimeline.items,
        truncated,
      },
    };
  }

  if (method === 'missionSend') {
    const text = typeof params.text === 'string' ? params.text.trim() : '';
    if (!text || text.length > 32_000) {
      throw new Error('Message text must be between 1 and 32000 characters.');
    }
    await assertMissionInWorkspace(deps, workspaceId, missionId);

    if (params.agentId !== undefined && params.agentId !== null && params.agentId !== '') {
      const agentId = deps.required(params.agentId);
      const delivery = params.delivery === 'steer' ? 'steer' : 'agent_message';
      const result = await deps.apiRequest<unknown>(
        `/missions/${encodeURIComponent(missionId)}/agents/${encodeURIComponent(agentId)}/messages`,
        {
          method: 'POST',
          body: JSON.stringify({ content: text, delivery }),
        },
      );
      return { handled: true, result };
    }

    const delivery = params.delivery === 'queue' || params.delivery === 'stop_and_replan'
      ? params.delivery
      : 'steer';
    const result = await deps.apiRequest<unknown>(
      `/missions/${encodeURIComponent(missionId)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ content: text, delivery }),
      },
    );
    return { handled: true, result };
  }

  if (method === 'replyMissionQuestion') {
    const questionId = deps.required(params.questionId);
    const normalizedAnswers = params.answers !== undefined
      ? params.answers
      : typeof params.answer === 'string'
        ? [[params.answer]]
        : Array.isArray(params.answer)
          ? [params.answer]
          : undefined;
    if (
      !Array.isArray(normalizedAnswers)
      || normalizedAnswers.length === 0
      || normalizedAnswers.length > 20
      || normalizedAnswers.some(
        group => !Array.isArray(group) || group.length === 0 || group.length > 30
          || group.some(answer => typeof answer !== 'string' || !answer.trim() || answer.length > 16_000),
      )
    ) {
      throw new Error('Invalid answers.');
    }

    await assertMissionInWorkspace(deps, workspaceId, missionId);
    const clientRequestId = typeof params.clientRequestId === 'string'
      && /^[A-Za-z0-9_.:-]{1,160}$/.test(params.clientRequestId)
      ? params.clientRequestId
      : crypto.randomUUID();

    const result = await deps.apiRequest<unknown>(
      `/missions/${encodeURIComponent(missionId)}/questions/${encodeURIComponent(questionId)}/reply`,
      {
        method: 'POST',
        body: JSON.stringify({ clientRequestId, answers: normalizedAnswers }),
      },
    );
    return { handled: true, result };
  }

  // decideApproval
  const approvalId = deps.required(params.approvalId);
  const rawDecision = params.decision !== undefined
    ? String(params.decision || '').toLowerCase()
    : typeof params.approved === 'boolean'
      ? (params.approved ? 'approve' : 'reject')
      : '';
  const decision = rawDecision === 'approve' || rawDecision === 'approved'
    ? 'approved'
    : rawDecision === 'reject' || rawDecision === 'rejected'
      ? 'rejected'
      : null;
  if (!decision) {
    throw new Error("Decision must be 'approve' or 'reject'.");
  }

  await assertMissionInWorkspace(deps, workspaceId, missionId);
  const note = typeof params.note === 'string' && params.note.trim() ? params.note.trim() : undefined;
  const result = await deps.apiRequest<unknown>(
    `/approvals/${encodeURIComponent(approvalId)}/decide`,
    {
      method: 'POST',
      body: JSON.stringify({
        decision,
        ...(note ? { reason: note } : {}),
      }),
    },
  );
  return { handled: true, result };
}

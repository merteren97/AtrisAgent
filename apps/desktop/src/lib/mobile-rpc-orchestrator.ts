import { formatCleanModelDisplayName, normalizeRuntimeTypeHint } from '@atris-agent-code/domain';
import {
  budgetJsonArray,
  redactPublicText,
  sanitizePublicLabelKey,
  sanitizePublicToolName,
  utf8ByteLength,
  type MobileMissionAgent,
  type MobileMissionApproval,
  type MobileMissionGraph,
  type MobileMissionQuestion,
  type MobileMissionTask,
  type MobilePublicActivityItemV1,
  type MobilePublicActivityKindV1,
  type MobileThreadActivityV1,
  type MobileWorkersSummaryV1,
  type MobileWorkerSummaryV1,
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
  'threadActivityV1',
  'workersSummaryV1',
]);

const MISSION_GRAPH_MAX_BYTES = 350_000;
const THREAD_ACTIVITY_MAX_BYTES = 200_000;
const WORKERS_SUMMARY_MAX_BYTES = 120_000;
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
    runtimeType?: string | null;
    runtimeAdapterId?: string | null;
    modelDisplayName?: string | null;
    modelCatalogId?: string | null;
    modelProfileId?: string | null;
    model?: string | null;
    reasoningLevel?: string | null;
    origin?: string | null;
    authority?: string | null;
    outcome?: string | null;
    cleanedUp?: boolean;
    error?: string | null;
    workspaceMode?: string | null;
    worktreeId?: string | null;
  }>;
  approvals?: Array<{
    id: string;
    type?: string;
    description?: string;
    status?: string;
    taskId?: string | null;
    createdAt?: string;
    decidedAt?: string | null;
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
  turns?: Array<{ id: string; status?: string; createdAt?: string; startedAt?: string; completedAt?: string }>;
  runs?: Array<{ id: string; status?: string; startedAt?: string; completedAt?: string }>;
  decisions?: Array<{ id: string; kind?: string; summary?: string; timestamp?: string }>;
  timeline?: Array<Record<string, unknown>>;
}

const VALID_ACTIVITY_KINDS = new Set<MobilePublicActivityKindV1>([
  'read',
  'search',
  'edit',
  'command',
  'plan',
  'subagent',
  'coordination',
  'mcp',
  'artifact',
  'turn',
  'approval',
  'other',
]);

function mapMissionActivityKind(rawKind: unknown): MobilePublicActivityKindV1 {
  if (typeof rawKind === 'string' && VALID_ACTIVITY_KINDS.has(rawKind as MobilePublicActivityKindV1)) {
    return rawKind as MobilePublicActivityKindV1;
  }
  const lower = typeof rawKind === 'string' ? rawKind.trim().toLowerCase() : '';
  if (lower === 'run' || lower === 'turn' || lower === 'directive' || lower === 'message') return 'turn';
  if (lower.includes('approval')) return 'approval';
  if (lower.includes('plan') || lower.includes('decision')) return 'plan';
  if (lower.includes('artifact')) return 'artifact';
  if (lower.includes('subagent') || lower.includes('agent')) return 'subagent';
  if (lower.includes('tool') || lower.includes('command')) return 'command';
  return 'other';
}

function mapMissionActivityStatus(rawStatus: unknown): MobilePublicActivityItemV1['status'] {
  const lower = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (lower === 'failed' || lower === 'error' || lower === 'rejected') return 'failed';
  if (lower === 'running' || lower === 'working' || lower === 'in_progress' || lower === 'in-progress') return 'running';
  if (lower === 'pending' || lower === 'queued') return 'pending';
  return 'completed';
}

function sanitizeActivityLabelParams(raw: unknown): Record<string, string | number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string | number> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (['args', 'prompt', 'command', 'env', 'token', 'secret', 'password', 'apikey', 'api_key', 'authorization'].includes(key.toLowerCase())) {
      continue;
    }
    if (typeof value === 'string') {
      const cleaned = redactPublicText(value, 120);
      if (cleaned) {
        out[key] = cleaned;
        count++;
      }
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
      count++;
    }
    if (count >= 8) break;
  }
  return count > 0 ? out : undefined;
}

function mapMissionWorkerStatus(status: unknown): MobileWorkerSummaryV1['status'] {
  if (status === 'idle' || status === 'working' || status === 'waiting' || status === 'stopped' || status === 'killed' || status === 'error' || status === 'done') {
    return status;
  }
  if (status === 'running' || status === 'in_progress') return 'working';
  if (status === 'completed') return 'done';
  if (status === 'failed') return 'error';
  return 'idle';
}

function mapMissionWorkerOutcome(status: MobileWorkerSummaryV1['status'], rawOutcome: unknown): string | undefined {
  if (typeof rawOutcome === 'string' && rawOutcome.trim()) return rawOutcome.trim();
  if (status === 'working') return 'running';
  if (status === 'done') return 'completed';
  if (status === 'error') return 'failed';
  if (status === 'waiting' || status === 'stopped' || status === 'killed') return status;
  return undefined;
}

function mapMissionWorkerIsolation(
  worktreeId: unknown,
  workspaceMode: unknown,
): MobileWorkerSummaryV1['isolation'] {
  if (typeof worktreeId === 'string' && worktreeId.trim()) return 'worktree';
  if (
    workspaceMode === 'shared'
    || workspaceMode === 'worktree'
    || workspaceMode === 'inherit'
    || workspaceMode === 'share'
    || workspaceMode === 'branch'
    || workspaceMode === 'external-sandbox'
  ) {
    return workspaceMode;
  }
  return 'shared';
}

async function fetchMissionGraph(
  deps: OrchestratorRpcDeps,
  workspaceId: string,
  missionId: string,
): Promise<RawMissionGraphResponse & { mission: RawMissionRecord }> {
  let raw: RawMissionGraphResponse;
  try {
    raw = await deps.apiRequest<RawMissionGraphResponse>(`/missions/${encodeURIComponent(missionId)}/graph`);
  } catch {
    raw = await deps.apiRequest<RawMissionGraphResponse>(`/missions/${encodeURIComponent(missionId)}`);
  }
  if (!raw.mission || raw.mission.workspaceId !== workspaceId) {
    throw new Error('Mission no longer exists in this workspace.');
  }
  return { ...raw, mission: raw.mission };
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

  if (method === 'threadActivityV1' || method === 'workersSummaryV1') {
    if (params.scope !== 'mission') {
      return { handled: false };
    }
    const workspaceId = deps.required(params.workspaceId);
    const missionId = deps.required(params.missionId);
    const raw = await fetchMissionGraph(deps, workspaceId, missionId);

    if (method === 'threadActivityV1') {
      const limit = typeof params.limit === 'number' && Number.isInteger(params.limit) && params.limit >= 1
        ? Math.min(params.limit, 200)
        : 80;

      const items: MobilePublicActivityItemV1[] = [];
      if (Array.isArray(raw.timeline) && raw.timeline.length > 0) {
        let seq = 0;
        for (const ev of raw.timeline) {
          if (!ev || typeof ev !== 'object') continue;
          const kind = mapMissionActivityKind(ev.kind ?? ev.toolKind ?? ev.type ?? ev.eventType);
          const hasExplicitLabelKey = ev.labelKey !== undefined
            && ev.labelKey !== null
            && (typeof ev.labelKey !== 'string' || ev.labelKey.trim() !== '');
          const labelKey = hasExplicitLabelKey
            ? sanitizePublicLabelKey(ev.labelKey, 'tool.unknown')
            : `mission.${kind}`;
          const labelParams = sanitizeActivityLabelParams(ev.labelParams);
          const target = typeof ev.target === 'string' ? redactPublicText(ev.target, 120) : '';
          const rawDetail = typeof ev.publicDetail === 'string'
            ? ev.publicDetail
            : typeof ev.summary === 'string'
              ? ev.summary
              : '';
          const publicDetail = rawDetail ? redactPublicText(rawDetail, 200) : '';
          const startedAt = typeof ev.startedAt === 'string'
            ? ev.startedAt
            : typeof ev.timestamp === 'string'
              ? ev.timestamp
              : typeof ev.createdAt === 'string'
                ? ev.createdAt
                : undefined;
          const completedAt = typeof ev.completedAt === 'string' ? ev.completedAt : undefined;
          const turnId = typeof ev.turnId === 'string' && ev.turnId ? ev.turnId : undefined;
          seq += 1;
          items.push({
            id: typeof ev.id === 'string' && ev.id ? ev.id : `ev-${seq}`,
            ...(turnId ? { turnId } : {}),
            sequence: typeof ev.sequence === 'number' && Number.isFinite(ev.sequence) ? ev.sequence : seq,
            kind,
            labelKey,
            ...(labelParams ? { labelParams } : {}),
            ...(target ? { target } : {}),
            status: mapMissionActivityStatus(ev.status),
            ...(startedAt ? { startedAt } : {}),
            ...(completedAt ? { completedAt } : {}),
            ...(publicDetail ? { publicDetail } : {}),
          });
        }
      } else {
        const combined: Array<{
          sortAt: string;
          id: string;
          turnId?: string;
          kind: MobilePublicActivityKindV1;
          labelKey: string;
          status: MobilePublicActivityItemV1['status'];
          startedAt?: string;
          completedAt?: string;
          publicDetail?: string;
        }> = [];
        for (const run of raw.runs ?? []) {
          combined.push({
            sortAt: run.startedAt || '',
            id: `run:${run.id}`,
            kind: 'turn',
            labelKey: 'mission.run',
            status: mapMissionActivityStatus(run.status),
            ...(run.startedAt ? { startedAt: run.startedAt } : {}),
            ...(run.completedAt ? { completedAt: run.completedAt } : {}),
          });
        }
        for (const turn of raw.turns ?? []) {
          const startedAt = turn.startedAt || turn.createdAt;
          combined.push({
            sortAt: startedAt || '',
            id: `turn:${turn.id}`,
            turnId: turn.id,
            kind: 'turn',
            labelKey: 'mission.turn',
            status: mapMissionActivityStatus(turn.status),
            ...(startedAt ? { startedAt } : {}),
            ...(turn.completedAt ? { completedAt: turn.completedAt } : {}),
          });
        }
        for (const approval of raw.approvals ?? []) {
          const detail = redactPublicText(approval.description || approval.type || '', 160);
          combined.push({
            sortAt: approval.createdAt || '',
            id: `approval:${approval.id}`,
            kind: 'approval',
            labelKey: 'mission.approval',
            status: mapMissionActivityStatus(approval.status),
            ...(approval.createdAt ? { startedAt: approval.createdAt } : {}),
            ...(approval.decidedAt ? { completedAt: approval.decidedAt } : {}),
            ...(detail ? { publicDetail: detail } : {}),
          });
        }
        for (const decision of raw.decisions ?? []) {
          const detail = redactPublicText(decision.summary || '', 160);
          combined.push({
            sortAt: decision.timestamp || '',
            id: `decision:${decision.id}`,
            kind: 'plan',
            labelKey: 'mission.decision',
            status: 'completed',
            ...(decision.timestamp ? { startedAt: decision.timestamp } : {}),
            ...(detail ? { publicDetail: detail } : {}),
          });
        }
        combined.sort((a, b) => a.sortAt.localeCompare(b.sortAt));
        combined.forEach((entry, index) => {
          items.push({
            id: entry.id,
            ...(entry.turnId ? { turnId: entry.turnId } : {}),
            sequence: index + 1,
            kind: entry.kind,
            labelKey: entry.labelKey,
            status: entry.status,
            ...(entry.startedAt ? { startedAt: entry.startedAt } : {}),
            ...(entry.completedAt ? { completedAt: entry.completedAt } : {}),
            ...(entry.publicDetail ? { publicDetail: entry.publicDetail } : {}),
          });
        });
      }

      const sliced = items.length > limit ? items.slice(items.length - limit) : items;
      const envelope: MobileThreadActivityV1 = {
        scope: 'mission',
        targetId: missionId,
        items: [],
      };
      const overhead = utf8ByteLength(JSON.stringify(envelope)) + 32;
      const budgeted = budgetJsonArray(sliced, Math.max(0, THREAD_ACTIVITY_MAX_BYTES - overhead), true);
      const truncated = items.length > limit || budgeted.truncated;
      const result: MobileThreadActivityV1 = {
        scope: 'mission',
        targetId: missionId,
        items: budgeted.items,
        ...(truncated ? { truncated: true } : {}),
      };
      return { handled: true, result };
    }

    // workersSummaryV1 (mission)
    const workers: MobileWorkerSummaryV1[] = (raw.agents ?? []).map(agent => {
      const status = mapMissionWorkerStatus(agent.status);
      const rawRuntime = agent.runtimeType || agent.runtimeAdapterId || '';
      const runtimeType = normalizeRuntimeTypeHint(rawRuntime) || sanitizePublicToolName(rawRuntime) || 'unknown';
      const rawModel = agent.modelDisplayName || agent.modelCatalogId || agent.modelProfileId || agent.model || '';
      const formattedModel = rawModel
        ? formatCleanModelDisplayName(rawModel, agent.reasoningLevel || undefined) || rawModel
        : 'Unknown';
      const modelDisplayName = redactPublicText(formattedModel, 100) || 'Unknown';
      const origin: MobileWorkerSummaryV1['origin'] = agent.origin === 'native' ? 'native' : 'managed';
      const authority: MobileWorkerSummaryV1['authority'] =
        agent.authority === 'observed' ? 'observed' : 'controlled';
      const isolation = mapMissionWorkerIsolation(agent.worktreeId, agent.workspaceMode);
      const rawOutcome = mapMissionWorkerOutcome(status, agent.outcome);
      const outcome = rawOutcome ? redactPublicText(rawOutcome, 60) || undefined : undefined;
      const rawErr = agent.error ?? (status === 'error' ? agent.statusMessage : undefined);
      const error = rawErr ? redactPublicText(rawErr, 200) : '';

      return {
        id: agent.id,
        name: redactPublicText(agent.displayName || agent.role || agent.id, 120) || agent.id,
        role: redactPublicText(agent.role || 'worker', 60) || 'worker',
        runtimeType,
        modelDisplayName,
        origin,
        authority,
        status,
        ...(isolation ? { isolation } : {}),
        ...(outcome ? { outcome } : {}),
        ...(typeof agent.cleanedUp === 'boolean' ? { cleanedUp: agent.cleanedUp } : {}),
        ...(error ? { error } : {}),
      };
    });

    const envelope: MobileWorkersSummaryV1 = {
      scope: 'mission',
      targetId: missionId,
      workers: [],
    };
    const overhead = utf8ByteLength(JSON.stringify(envelope)) + 32;
    const budgeted = budgetJsonArray(workers, Math.max(0, WORKERS_SUMMARY_MAX_BYTES - overhead), false);
    const result: MobileWorkersSummaryV1 = {
      scope: 'mission',
      targetId: missionId,
      workers: budgeted.items,
      ...(budgeted.truncated ? { truncated: true } : {}),
    };
    return { handled: true, result };
  }

  const workspaceId = deps.required(params.workspaceId);
  const missionId = deps.required(params.missionId);

  if (method === 'missionGraph') {
    const raw = await fetchMissionGraph(deps, workspaceId, missionId);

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

  const graph = await fetchMissionGraph(deps, workspaceId, missionId);
  const matchedApproval = Array.isArray(graph.approvals)
    ? graph.approvals.find((item) => item && item.id === approvalId)
    : undefined;
  if (!matchedApproval) {
    throw new Error(`Approval '${approvalId}' does not belong to mission '${missionId}'.`);
  }
  if (matchedApproval.status !== 'pending') {
    throw new Error(`Approval '${approvalId}' is not pending.`);
  }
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

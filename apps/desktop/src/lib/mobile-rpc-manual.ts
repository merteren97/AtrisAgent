import {
  budgetJsonArray,
  parsePromptAttachments,
  stripAnsi,
  truncateUtf8,
  utf8ByteLength,
  type MobileChangeDiff,
  type MobileChangeFile,
  type MobileChangesSummary,
  type MobileMessage,
  type MobileSwarmWorker,
  type MobileToolItem,
} from '@atris-agent-code/remote';
import type {
  ManualAgent,
  ManualMessage,
  ManualSwarmBoardResponse,
  ManualSwarmSummary,
  ManualToolItem,
} from '@/stores/manual-store';

export interface ManualRpcDeps {
  apiRequest: <T>(path: string, init?: RequestInit) => Promise<T>;
  findAgent: (id: string) => Promise<{ agent: ManualAgent; workspaceId: string }>;
  required: (value: unknown) => string;
}

export const MANUAL_MUTATING_METHODS = ['steerInbox', 'cancelInbox', 'resolveChange'] as const;

const MANUAL_METHODS = new Set([
  'chatSnapshot',
  'steerInbox',
  'cancelInbox',
  'swarmBoard',
  'subagentMessages',
  'changesSummary',
  'changeFileDiff',
  'resolveChange',
]);

const CHAT_SNAPSHOT_MAX_BYTES = 350_000;
const SWARM_BOARD_MAX_BYTES = 250_000;
const SUBAGENT_MESSAGES_MAX_BYTES = 300_000;
const CHANGES_SUMMARY_MAX_BYTES = 150_000;
const CHANGE_DIFF_MAX_BYTES = 120_000;
const THINKING_MAX_BYTES = 4_096;
const TOOL_OUTPUT_MAX_BYTES = 2_048;
const MAX_TOOLS_PER_MESSAGE = 25;

type RawManualMessage = ManualMessage & {
  timestamp?: string;
  time?: string;
  createdAt?: string;
  streaming?: boolean;
};

type MappedMobileMessage = MobileMessage & {
  timestamp?: string;
  time?: string;
  model?: string;
  thinking?: string;
  thinkingTokens?: number;
  toolName?: string;
  failed?: boolean;
};

type MappedMobileToolItem = MobileToolItem & {
  detail?: string;
  output?: string;
  subagent?: ManualToolItem['subagent'];
  artifact?: ManualToolItem['artifact'];
};

function requiredPath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 2048) {
    throw new Error('Invalid file path.');
  }
  return value;
}

function mapToolStatus(status: unknown): MobileToolItem['status'] {
  if (status === 'running' || status === 'completed' || status === 'pending') return status;
  return 'error';
}

function mapToolItem(tool: ManualToolItem): MappedMobileToolItem {
  const summary = typeof tool.summary === 'string'
    ? truncateUtf8(stripAnsi(tool.summary), TOOL_OUTPUT_MAX_BYTES).text
    : undefined;
  const detail = typeof tool.detail === 'string'
    ? truncateUtf8(stripAnsi(tool.detail), TOOL_OUTPUT_MAX_BYTES).text
    : undefined;
  const output = typeof tool.output === 'string'
    ? truncateUtf8(stripAnsi(tool.output), TOOL_OUTPUT_MAX_BYTES).text
    : undefined;

  return {
    id: tool.id,
    name: tool.name,
    status: mapToolStatus(tool.status),
    ...(summary !== undefined ? { summary } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(tool.subagent ? { subagent: tool.subagent } : {}),
    ...(tool.artifact ? { artifact: tool.artifact } : {}),
  };
}

function mapMessage(raw: RawManualMessage): MappedMobileMessage {
  const rawText = typeof raw.text === 'string' ? raw.text : '';
  const parsed = raw.role === 'user' ? parsePromptAttachments(rawText) : { text: rawText, attachments: [] };
  const thinking = typeof raw.thinking === 'string'
    ? truncateUtf8(raw.thinking, THINKING_MAX_BYTES).text
    : undefined;
  const tools = Array.isArray(raw.tools)
    ? raw.tools.slice(0, MAX_TOOLS_PER_MESSAGE).map(mapToolItem)
    : undefined;
  const timestamp = raw.timestamp ?? raw.createdAt;

  return {
    id: raw.id,
    role: raw.role,
    text: parsed.text,
    ...(parsed.attachments.length > 0 ? { attachments: parsed.attachments } : {}),
    ...(timestamp !== undefined ? { timestamp, createdAt: timestamp } : {}),
    ...(raw.time !== undefined ? { time: raw.time } : {}),
    ...(raw.model !== undefined ? { model: raw.model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(raw.thinkingTokens !== undefined ? { thinkingTokens: raw.thinkingTokens } : {}),
    ...(raw.toolName !== undefined ? { toolName: raw.toolName } : {}),
    ...(raw.failed !== undefined ? { failed: raw.failed } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(raw.question !== undefined ? { question: raw.question as unknown as MobileMessage['question'] } : {}),
    ...(raw.streaming !== undefined ? { streaming: raw.streaming } : {}),
  };
}

function fitMessagesToBudget(
  messages: MappedMobileMessage[],
  maxBytes: number,
): { messages: MappedMobileMessage[]; truncated: boolean } {
  const budgeted = budgetJsonArray(messages, maxBytes, true);
  if (budgeted.items.length > 0 || messages.length === 0) {
    return { messages: budgeted.items, truncated: budgeted.truncated };
  }
  // Single message exceeded the remaining budget: trim its text so the latest turn still renders.
  const latest = messages[messages.length - 1];
  const shell = { ...latest, text: '', tools: undefined, thinking: undefined };
  const shellBytes = utf8ByteLength(JSON.stringify(shell));
  const textBudget = Math.max(256, maxBytes - shellBytes - 16);
  const trimmed = truncateUtf8(latest.text, textBudget);
  return {
    messages: [{ ...shell, text: trimmed.text }],
    truncated: true,
  };
}

function clip(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() ? truncateUtf8(stripAnsi(value.trim()), max).text : undefined;
}

export function mapSwarmWorkers(swarm: ManualSwarmSummary | undefined | null): MobileSwarmWorker[] {
  if (!swarm) return [];
  const workers = new Map<string, MobileSwarmWorker>();
  for (const member of Array.isArray(swarm.members) ? swarm.members : []) {
    if (!member || typeof member !== 'object') continue;
    const id = clip(member.conversationId, 200) ?? clip(member.name, 200);
    if (!id || workers.has(id)) continue;
    const status: MobileSwarmWorker['status'] = member.state === 'working' ? 'working'
      : member.state === 'waiting' ? 'waiting'
        : member.state === 'stopped' || member.state === 'killed' ? 'stopped' : 'idle';
    const role = clip(member.role, 60);
    const model = clip(member.model, 120);
    const summary = clip(member.task ?? member.threadTitle, 300);
    workers.set(id, {
      id,
      name: clip(member.name, 120) ?? id,
      status,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(summary ? { summary } : {}),
    });
  }
  for (const sub of Array.isArray(swarm.subagents) ? swarm.subagents : []) {
    if (!sub || typeof sub !== 'object') continue;
    const id = clip(sub.conversationId, 200);
    if (!id || workers.has(id)) continue;
    const status: MobileSwarmWorker['status'] = sub.state === 'alive' ? 'working' : sub.state === 'stopped' ? 'stopped' : 'idle';
    const role = clip(sub.role, 60);
    const model = clip(sub.model, 120);
    workers.set(id, {
      id,
      name: clip(sub.typeName, 120) ?? role ?? id,
      status,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
    });
  }
  return [...workers.values()];
}

function mapChangeStatus(status: unknown): MobileChangeFile['status'] {
  if (status === 'added' || status === 'modified' || status === 'deleted' || status === 'renamed' || status === 'untracked') {
    return status;
  }
  return 'modified';
}

export async function handleManualMobileRpc(
  method: string,
  params: Record<string, unknown>,
  deps: ManualRpcDeps,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  if (!MANUAL_METHODS.has(method)) {
    return { handled: false };
  }

  const { agent, workspaceId } = await deps.findAgent(deps.required(params.agentId));

  if (method === 'chatSnapshot') {
    const query = new URLSearchParams({ view: 'chat' });
    if (typeof params.anchor === 'string' && params.anchor) {
      query.set('anchor', params.anchor);
    }
    if (params.older === true || params.older === '1') {
      query.set('older', '1');
    }

    const raw = await deps.apiRequest<{
      messages?: RawManualMessage[];
      questions?: unknown[];
      inbox?: unknown[];
      steerCapabilities?: unknown;
      swarm?: unknown;
      hasOlder?: boolean;
      routeStatus?: unknown;
      model?: unknown;
      autoApprove?: unknown;
      truncated?: boolean;
      revision?: string;
    }>(`/manual/agents/${encodeURIComponent(agent.id)}/messages?${query.toString()}`);

    const mapped = (Array.isArray(raw.messages) ? raw.messages : []).map(mapMessage);
    const envelope: Record<string, unknown> = {
      conversationId: agent.conversationId,
      workspaceId,
      agentId: agent.id,
      messages: [],
      questions: raw.questions ?? [],
      inbox: raw.inbox ?? [],
      ...(raw.steerCapabilities !== undefined ? { steerCapabilities: raw.steerCapabilities } : {}),
      ...(raw.swarm !== undefined ? { swarm: raw.swarm } : {}),
      hasOlder: Boolean(raw.hasOlder),
      ...(raw.routeStatus !== undefined ? { routeStatus: raw.routeStatus } : {}),
      ...(raw.model !== undefined ? { model: raw.model } : { model: agent.model }),
      ...(raw.autoApprove !== undefined ? { autoApprove: raw.autoApprove } : {}),
      ...(raw.revision !== undefined ? { revision: raw.revision } : {}),
      truncated: false,
    };

    const overhead = utf8ByteLength(JSON.stringify(envelope));
    const messageBudget = Math.max(0, CHAT_SNAPSHOT_MAX_BYTES - overhead - 64);
    const fitted = fitMessagesToBudget(mapped, messageBudget);

    return {
      handled: true,
      result: {
        ...envelope,
        messages: fitted.messages,
        truncated: fitted.truncated || Boolean(raw.truncated),
      },
    };
  }

  if (method === 'steerInbox') {
    const inboxId = deps.required(params.inboxId);
    const result = await deps.apiRequest<{ ok?: boolean }>(
      `/manual/agents/${encodeURIComponent(agent.id)}/inbox/${encodeURIComponent(inboxId)}/steer`,
      { method: 'POST' },
    );
    return { handled: true, result: result ?? { ok: true } };
  }

  if (method === 'cancelInbox') {
    const inboxId = deps.required(params.inboxId);
    await deps.apiRequest<void>(
      `/manual/agents/${encodeURIComponent(agent.id)}/inbox/${encodeURIComponent(inboxId)}`,
      { method: 'DELETE' },
    );
    return { handled: true, result: { ok: true } };
  }

  if (method === 'swarmBoard') {
    const query = new URLSearchParams();
    if (typeof params.beforeSeq === 'number' && Number.isInteger(params.beforeSeq) && params.beforeSeq >= 0) {
      query.set('beforeSeq', String(params.beforeSeq));
    }
    if (typeof params.limit === 'number' && Number.isInteger(params.limit) && params.limit >= 1 && params.limit <= 200) {
      query.set('limit', String(params.limit));
    }
    const qs = query.toString();
    const boardPath = `/manual/agents/${encodeURIComponent(agent.id)}/swarm/board${qs ? `?${qs}` : ''}`;

    const [board, chatMeta] = await Promise.all([
      deps.apiRequest<ManualSwarmBoardResponse>(boardPath),
      deps.apiRequest<{ swarm?: ManualSwarmSummary }>(`/manual/agents/${encodeURIComponent(agent.id)}/messages?view=chat`).catch(() => null),
    ]);

    const swarm = chatMeta?.swarm;
    const workers = mapSwarmWorkers(swarm);
    const envelope = {
      agentId: agent.id,
      workers,
      active: workers.some(worker => worker.status === 'working' || worker.status === 'waiting'),
      ...(swarm ? {
        title: swarm.title,
        goal: swarm.goal,
        threads: swarm.threads,
        members: swarm.members,
        subagents: swarm.subagents,
        totalBoardCount: swarm.totalBoardCount,
        latestBoardSeq: swarm.latestBoardSeq,
      } : {}),
      totalCount: board.totalCount,
      hasMore: board.hasMore,
      ...(board.oldestSeq !== undefined ? { oldestSeq: board.oldestSeq } : {}),
      ...(board.latestSeq !== undefined ? { latestSeq: board.latestSeq } : {}),
      messages: [] as ManualSwarmBoardResponse['messages'],
      truncated: false,
    };

    const overhead = utf8ByteLength(JSON.stringify(envelope));
    const msgBudget = Math.max(0, SWARM_BOARD_MAX_BYTES - overhead - 64);
    const budgeted = budgetJsonArray(Array.isArray(board.messages) ? board.messages : [], msgBudget, true);

    return {
      handled: true,
      result: {
        ...envelope,
        messages: budgeted.items,
        truncated: budgeted.truncated,
      },
    };
  }

  if (method === 'subagentMessages') {
    const conversationId = deps.required(params.conversationId ?? params.subagentId);
    const query = new URLSearchParams();
    if (typeof params.anchor === 'string' && params.anchor) {
      query.set('anchor', params.anchor);
    }
    if (params.older === true || params.older === '1') {
      query.set('older', '1');
    }
    const qs = query.toString();
    const raw = await deps.apiRequest<{
      messages?: RawManualMessage[];
      hasOlder?: boolean;
      supported?: boolean;
      truncated?: boolean;
    }>(`/manual/agents/${encodeURIComponent(agent.id)}/subagents/${encodeURIComponent(conversationId)}/messages${qs ? `?${qs}` : ''}`);

    const mapped = (Array.isArray(raw.messages) ? raw.messages : []).map(mapMessage);
    const envelope = {
      agentId: agent.id,
      conversationId,
      messages: [] as MappedMobileMessage[],
      hasOlder: Boolean(raw.hasOlder),
      supported: raw.supported ?? true,
      truncated: false,
    };
    const overhead = utf8ByteLength(JSON.stringify(envelope));
    const fitted = fitMessagesToBudget(mapped, Math.max(0, SUBAGENT_MESSAGES_MAX_BYTES - overhead - 64));

    return {
      handled: true,
      result: {
        ...envelope,
        messages: fitted.messages,
        truncated: fitted.truncated || Boolean(raw.truncated),
      },
    };
  }

  if (method === 'changesSummary') {
    const raw = await deps.apiRequest<{
      workspaceId?: string;
      branch?: string;
      files?: Array<{
        path: string;
        status?: string;
        additions?: number;
        deletions?: number;
        oldPath?: string;
        revision?: string;
      }>;
      truncated?: boolean;
    }>(`/manual/conversations/${encodeURIComponent(agent.conversationId)}/changes?summary=1`);

    const mappedFiles = (Array.isArray(raw.files) ? raw.files : []).map(file => ({
      path: file.path,
      status: mapChangeStatus(file.status),
      ...(file.additions !== undefined ? { additions: file.additions } : {}),
      ...(file.deletions !== undefined ? { deletions: file.deletions } : {}),
      ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
      ...(file.revision !== undefined ? { revision: file.revision } : {}),
    }));

    const summaryBase: MobileChangesSummary = {
      workspaceId: raw.workspaceId || workspaceId,
      ...(raw.branch !== undefined ? { branch: raw.branch } : {}),
      files: [],
      truncated: false,
    };
    const overhead = utf8ByteLength(JSON.stringify(summaryBase));
    const budgeted = budgetJsonArray(mappedFiles, Math.max(0, CHANGES_SUMMARY_MAX_BYTES - overhead - 64), false);

    return {
      handled: true,
      result: {
        ...summaryBase,
        files: budgeted.items,
        truncated: budgeted.truncated || Boolean(raw.truncated),
      },
    };
  }

  if (method === 'changeFileDiff') {
    const filePath = requiredPath(params.path);
    const query = new URLSearchParams({ path: filePath });
    if (typeof params.revision === 'string') {
      query.set('revision', params.revision);
    }
    const raw = await deps.apiRequest<{
      path?: string;
      diff?: string;
      content?: string;
      patch?: string;
      truncated?: boolean;
      binary?: boolean;
    }>(`/manual/conversations/${encodeURIComponent(agent.conversationId)}/changes/file?${query.toString()}`);

    const rawDiff = typeof raw.diff === 'string'
      ? raw.diff
      : typeof raw.patch === 'string'
        ? raw.patch
        : typeof raw.content === 'string'
          ? raw.content
          : '';
    const trimmed = truncateUtf8(rawDiff, CHANGE_DIFF_MAX_BYTES);
    const result: MobileChangeDiff = {
      path: raw.path || filePath,
      diff: trimmed.text,
      truncated: trimmed.truncated || Boolean(raw.truncated),
      ...(raw.binary !== undefined ? { binary: raw.binary } : {}),
    };
    return { handled: true, result };
  }

  // resolveChange
  const rawAction = params.action === 'revert'
    ? 'undo'
    : params.action === 'accept'
      ? 'approve'
      : params.action === 'reject'
        ? 'discard'
        : params.action;
  const action = rawAction;
  if (action !== 'approve' && action !== 'undo' && action !== 'apply' && action !== 'discard') {
    throw new Error('Invalid change resolution action.');
  }

  let files: Array<{ path: string; revision?: string }>;
  if (Array.isArray(params.files) && params.files.length > 0) {
    files = params.files.map(item => {
      const record = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      return {
        path: requiredPath(record.path),
        ...(typeof record.revision === 'string' ? { revision: record.revision } : {}),
      };
    });
  } else {
    const filePath = requiredPath(params.path);
    files = [{
      path: filePath,
      ...(typeof params.revision === 'string' ? { revision: params.revision } : {}),
    }];
  }

  const result = await deps.apiRequest<unknown>(
    `/manual/conversations/${encodeURIComponent(agent.conversationId)}/changes/resolve`,
    {
      method: 'POST',
      body: JSON.stringify({ action, files }),
    },
  );
  return { handled: true, result };
}

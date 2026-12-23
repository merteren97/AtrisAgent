import { formatCleanModelDisplayName } from '@atris-agent-code/domain';
import {
  budgetJsonArray,
  parsePromptAttachments,
  redactPublicText,
  sanitizePublicLabelKey,
  sanitizePublicToolName,
  stripAnsi,
  truncateUtf8,
  utf8ByteLength,
  type MobileChangeDiff,
  type MobileChangeFile,
  type MobileChangesSummary,
  type MobileEffectivePermissionV1,
  type MobileMarkdownPreviewResponse,
  type MobileMessage,
  type MobilePublicActivityItemV1,
  type MobilePublicActivityKindV1,
  type MobileSwarmWorker,
  type MobileThreadActivityV1,
  type MobileToolItem,
  type MobileWorkerApprovalDecisionResultV1,
  type MobileWorkerApprovalsV1,
  type MobileWorkerApprovalV1,
  type MobileWorkersSummaryV1,
  type MobileWorkerSummaryV1,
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

export const MANUAL_MUTATING_METHODS = [
  'steerInbox',
  'cancelInbox',
  'resolveChange',
  'decideWorkerApprovalV1',
] as const;

const MANUAL_METHODS = new Set([
  'chatSnapshot',
  'markdownPreview',
  'steerInbox',
  'cancelInbox',
  'swarmBoard',
  'subagentMessages',
  'changesSummary',
  'changeFileDiff',
  'resolveChange',
  'threadActivityV1',
  'workersSummaryV1',
  'permissionsEffectiveV1',
  'workerApprovalsV1',
  'decideWorkerApprovalV1',
]);

const CHAT_SNAPSHOT_MAX_BYTES = 350_000;
const SWARM_BOARD_MAX_BYTES = 250_000;
const SUBAGENT_MESSAGES_MAX_BYTES = 300_000;
const CHANGES_SUMMARY_MAX_BYTES = 150_000;
const CHANGE_DIFF_MAX_BYTES = 120_000;
const MARKDOWN_PREVIEW_MAX_BYTES = 150_000;
const THREAD_ACTIVITY_MAX_BYTES = 200_000;
const WORKERS_SUMMARY_MAX_BYTES = 120_000;
const THINKING_MAX_BYTES = 4_096;
const TOOL_OUTPUT_MAX_BYTES = 2_048;
const MAX_TOOLS_PER_MESSAGE = 25;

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

const BLOCKED_LABEL_PARAM_KEYS = new Set([
  'args',
  'prompt',
  'command',
  'env',
  'token',
  'secret',
  'password',
  'apikey',
  'api_key',
  'authorization',
]);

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
    ...(sanitizePublicToolName(raw.toolName) !== undefined ? { toolName: sanitizePublicToolName(raw.toolName) } : {}),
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

function clipPublicText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return redactPublicText(value, max) || undefined;
}

function optionalCleanModelDisplayName(rawModel: unknown, reasoning?: unknown): string | undefined {
  const raw = typeof rawModel === 'string' && rawModel.trim() ? rawModel.trim() : undefined;
  if (!raw) return undefined;
  const hint = typeof reasoning === 'string' && reasoning.trim() ? reasoning.trim() : undefined;
  const formatted = formatCleanModelDisplayName(raw, hint);
  return redactPublicText(formatted || raw, 120) || undefined;
}

export function mapSwarmWorkers(swarm: ManualSwarmSummary | undefined | null): MobileSwarmWorker[] {
  if (!swarm) return [];
  const workers = new Map<string, MobileSwarmWorker>();
  for (const member of Array.isArray(swarm.members) ? swarm.members : []) {
    if (!member || typeof member !== 'object') continue;
    const id = clip(member.conversationId, 200) ?? clip(member.name, 200);
    if (!id || workers.has(id)) continue;
    const failed = member.failed === true || member.outcome === 'failed';
    const status: MobileSwarmWorker['status'] = failed ? 'error'
      : member.state === 'working' ? 'working'
        : member.state === 'waiting' ? 'waiting'
          : member.state === 'stopped' || member.state === 'killed' ? 'stopped' : 'idle';
    const role = clipPublicText(member.role, 60);
    const model = optionalCleanModelDisplayName(
      member.modelDisplayName || member.model || member.modelId,
      member.reasoningLevel,
    );
    const task = clipPublicText(member.task, 300);
    const summary = clipPublicText(member.task ?? member.threadTitle, 300);
    const origin = member.origin === 'native' || member.origin === 'managed' ? member.origin : undefined;
    const authority = member.authority === 'observed' || member.authority === 'controlled' ? member.authority : undefined;
    const runtimeType = sanitizePublicToolName(member.runtimeType);
    const accessMode = clip(member.accessMode, 60);
    const cleanedUp = typeof member.cleanedUp === 'boolean'
      ? member.cleanedUp
      : member.termination === 'coordinator-cleanup'
        ? true
        : undefined;
    const error = clipPublicText(member.error, 200);
    workers.set(id, {
      id,
      name: clipPublicText(member.name, 120) ?? id,
      status,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(task ? { task } : {}),
      ...(summary ? { summary } : {}),
      ...(origin ? { origin } : {}),
      ...(authority ? { authority } : {}),
      ...(runtimeType ? { runtimeType } : {}),
      ...(accessMode ? { accessMode } : {}),
      ...(cleanedUp !== undefined ? { cleanedUp } : {}),
      ...(failed ? { failed: true } : {}),
      ...(error ? { error } : {}),
    });
  }
  for (const sub of Array.isArray(swarm.subagents) ? swarm.subagents : []) {
    if (!sub || typeof sub !== 'object') continue;
    const id = clip(sub.conversationId, 200);
    if (!id || workers.has(id)) continue;
    const failed = sub.outcome === 'failed';
    const status: MobileSwarmWorker['status'] = failed ? 'error'
      : sub.state === 'alive' ? 'working'
        : sub.state === 'stopped' ? 'stopped' : 'idle';
    const role = clipPublicText(sub.role, 60);
    const model = optionalCleanModelDisplayName(
      sub.modelDisplayName || sub.model || sub.modelId,
      sub.reasoningLevel,
    );
    const task = clipPublicText(sub.task, 300);
    const origin = sub.origin === 'native' || sub.origin === 'managed' ? sub.origin : undefined;
    const authority = sub.authority === 'observed' || sub.authority === 'controlled' ? sub.authority : undefined;
    const runtimeType = sanitizePublicToolName(sub.runtimeType);
    const cleanedUp = typeof sub.cleanedUp === 'boolean'
      ? sub.cleanedUp
      : sub.termination === 'coordinator-cleanup'
        ? true
        : undefined;
    workers.set(id, {
      id,
      name: clipPublicText(sub.typeName, 120) ?? role ?? id,
      status,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(task ? { task, summary: task } : {}),
      ...(origin ? { origin } : {}),
      ...(authority ? { authority } : {}),
      ...(runtimeType ? { runtimeType } : {}),
      ...(cleanedUp !== undefined ? { cleanedUp } : {}),
      ...(failed ? { failed: true } : {}),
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

function inferActivityKind(toolKind: unknown, toolName: unknown): MobilePublicActivityKindV1 {
  if (typeof toolKind === 'string' && VALID_ACTIVITY_KINDS.has(toolKind as MobilePublicActivityKindV1)) {
    return toolKind as MobilePublicActivityKindV1;
  }
  const lower = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  if (!lower) return 'other';
  if (['read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item'].includes(lower)) return 'read';
  if (['grep', 'grep_search', 'glob', 'find_by_name', 'list_dir', 'ls', 'search_web', 'web_search'].includes(lower)) return 'search';
  if (['edit', 'edit_file', 'write', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'apply_patch', 'patch'].includes(lower)) return 'edit';
  if (['run_command', 'command_status', 'bash', 'shell', 'shell_command', 'exec_command'].includes(lower)) return 'command';
  if (['update_steps', 'update_plan', 'todowrite', 'todo_write'].includes(lower)) return 'plan';
  if (['invoke_subagent', 'agent_spawn', 'spawn_agent', 'agent', 'task'].includes(lower)) return 'subagent';
  if (['swarm', 'read_board', 'post_message', 'swarm_wait', 'send_message', 'manage_subagents'].includes(lower) || lower.startsWith('agent_')) return 'coordination';
  if (lower === 'call_mcp_tool' || lower.startsWith('mcp__')) return 'mcp';
  return 'other';
}

function sanitizeLabelParams(raw: unknown): Record<string, string | number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string | number> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (BLOCKED_LABEL_PARAM_KEYS.has(key.toLowerCase())) continue;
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

function mapPublicActivityStatus(status: unknown, failed?: boolean): MobilePublicActivityItemV1['status'] {
  if (failed || status === 'failed' || status === 'error') return 'failed';
  if (status === 'running' || status === 'working') return 'running';
  if (status === 'pending' || status === 'queued') return 'pending';
  return 'completed';
}

function cleanModelDisplayName(rawModel: unknown, reasoning?: unknown): string {
  const raw = typeof rawModel === 'string' && rawModel.trim() ? rawModel.trim() : undefined;
  const hint = typeof reasoning === 'string' && reasoning.trim() ? reasoning.trim() : undefined;
  if (!raw) return 'Unknown';
  const formatted = formatCleanModelDisplayName(raw, hint);
  return redactPublicText(formatted || raw, 100) || 'Unknown';
}

function mapWorkerStatus(status: unknown, failed?: boolean): MobileWorkerSummaryV1['status'] {
  if (failed) return 'error';
  if (status === 'idle' || status === 'working' || status === 'waiting' || status === 'stopped' || status === 'killed' || status === 'error' || status === 'done') {
    return status;
  }
  if (status === 'alive' || status === 'running' || status === 'in_progress') return 'working';
  if (status === 'completed') return 'done';
  if (status === 'failed') return 'error';
  return 'idle';
}

function mapWorkerIsolation(isolation: unknown, workspaceMode?: unknown): MobileWorkerSummaryV1['isolation'] {
  const candidate = isolation ?? workspaceMode;
  if (
    candidate === 'shared'
    || candidate === 'worktree'
    || candidate === 'inherit'
    || candidate === 'share'
    || candidate === 'branch'
    || candidate === 'external-sandbox'
  ) {
    return candidate;
  }
  return undefined;
}

function normalizePermissionMode(
  value: unknown,
  fallback: MobileEffectivePermissionV1['requestedMode'] = 'supervised',
): MobileEffectivePermissionV1['requestedMode'] {
  if (value === 'read_only' || value === 'supervised' || value === 'auto_safe' || value === 'full_access') {
    return value;
  }
  return fallback;
}

interface RawManualMessageForActivity extends RawManualMessage {
  turnId?: string;
  tools?: Array<ManualToolItem & { startedAt?: string; finishedAt?: string; completedAt?: string }>;
}

interface RawApprovalRecord {
  approvalId?: string;
  workerRunId?: string;
  workerId?: string;
  workerName?: string;
  runtimeType?: string;
  workspaceId?: string;
  parentAgentId?: string;
  attemptId?: string;
  providerSessionId?: string;
  providerApprovalId?: string;
  operationFingerprint?: string;
  policyRevision?: number;
  approvalType?: string;
  toolName?: string;
  summary?: string;
  requestedAt?: string;
  createdAt?: string;
  expiresAt?: string;
}

export async function handleManualMobileRpc(
  method: string,
  params: Record<string, unknown>,
  deps: ManualRpcDeps,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  if (!MANUAL_METHODS.has(method)) {
    return { handled: false };
  }

  if (method === 'permissionsEffectiveV1') {
    const scopeKey = deps.required(params.scopeKey);
    const runtimeType = deps.required(params.runtimeType);
    const query = new URLSearchParams({ scopeKey, runtimeType });
    if (typeof params.role === 'string' && params.role.trim()) {
      query.set('role', params.role.trim());
    }
    if (typeof params.requestedMode === 'string' && params.requestedMode.trim()) {
      query.set('requestedMode', params.requestedMode.trim());
    }
    if (typeof params.workspaceId === 'string' && params.workspaceId.trim()) {
      query.set('workspaceId', params.workspaceId.trim());
    }
    if (typeof params.sessionId === 'string' && params.sessionId.trim()) {
      query.set('sessionId', params.sessionId.trim());
    }
    const raw = await deps.apiRequest<{
      effectivePolicy?: {
        requestedMode?: string;
        effectiveMode?: string;
        enforcement?: string;
        filesystem?: string;
        shell?: string;
        approvalOwner?: string;
        approvalCapabilities?: { supportsRemoteDecision?: boolean };
        limitations?: unknown[];
      };
    }>(`/permissions/effective?${query.toString()}`);

    const policy = raw?.effectivePolicy ?? (raw as NonNullable<typeof raw.effectivePolicy>) ?? {};
    const result: MobileEffectivePermissionV1 = {
      scopeKey,
      runtimeType,
      requestedMode: normalizePermissionMode(
        policy.requestedMode,
        normalizePermissionMode(params.requestedMode, 'supervised'),
      ),
      effectiveMode: normalizePermissionMode(policy.effectiveMode, 'supervised'),
      enforcement:
        policy.enforcement === 'verified' || policy.enforcement === 'limited'
          ? policy.enforcement
          : 'unsupported',
      files:
        policy.filesystem === 'workspace-write' || policy.filesystem === 'unrestricted'
          ? policy.filesystem
          : 'read-only',
      commands:
        policy.shell === 'restricted' || policy.shell === 'provider-managed'
          ? policy.shell
          : 'disabled',
      approvals:
        policy.approvalOwner === 'user' || policy.approvalOwner === 'provider' || policy.approvalOwner === 'atris'
          ? policy.approvalOwner
          : 'none',
      remoteApproval: Boolean(policy.approvalCapabilities?.supportsRemoteDecision),
      limitations: Array.isArray(policy.limitations)
        ? policy.limitations
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map(item => redactPublicText(item, 160))
            .filter(Boolean)
        : [],
    };
    return { handled: true, result };
  }

  if (method === 'threadActivityV1') {
    if (params.scope !== 'manual') {
      throw new Error('Invalid scope. Expected "manual" or "mission".');
    }
    const workspaceId = deps.required(params.workspaceId);
    const agentId = deps.required(params.agentId);
    const { agent, workspaceId: actualWorkspaceId } = await deps.findAgent(agentId);
    if (actualWorkspaceId !== workspaceId) {
      throw new Error('Agent no longer exists in this workspace.');
    }

    const limit = typeof params.limit === 'number' && Number.isInteger(params.limit) && params.limit >= 1
      ? Math.min(params.limit, 200)
      : 80;
    const raw = await deps.apiRequest<{ messages?: RawManualMessageForActivity[] }>(
      `/manual/agents/${encodeURIComponent(agent.id)}/messages?view=chat`,
    );

    const projected: MobilePublicActivityItemV1[] = [];
    let sequence = 0;
    for (const msg of Array.isArray(raw?.messages) ? raw.messages : []) {
      if (!msg || typeof msg !== 'object') continue;
      const msgStamp = typeof msg.timestamp === 'string'
        ? msg.timestamp
        : typeof msg.createdAt === 'string'
          ? msg.createdAt
          : undefined;
      const turnId = typeof msg.turnId === 'string' && msg.turnId
        ? msg.turnId
        : typeof msg.id === 'string' && msg.id
          ? msg.id
          : undefined;

      if (Array.isArray(msg.tools) && msg.tools.length > 0) {
        for (let idx = 0; idx < msg.tools.length; idx++) {
          const tool = msg.tools[idx];
          if (!tool || typeof tool !== 'object') continue;
          const kind = inferActivityKind(tool.toolKind, tool.name);
          const hasExplicitLabelKey = tool.labelKey !== undefined
            && tool.labelKey !== null
            && (typeof tool.labelKey !== 'string' || tool.labelKey.trim() !== '');
          const labelKey = hasExplicitLabelKey
            ? sanitizePublicLabelKey(tool.labelKey, 'tool.unknown')
            : `tool.${kind}`;
          const labelParams = sanitizeLabelParams(tool.labelParams);
          const target = typeof tool.target === 'string' ? redactPublicText(tool.target, 120) : '';
          const publicDetail = typeof tool.summary === 'string' ? redactPublicText(tool.summary, 200) : '';
          const startedAt = typeof tool.startedAt === 'string' ? tool.startedAt : msgStamp;
          const completedAt = typeof tool.finishedAt === 'string'
            ? tool.finishedAt
            : typeof tool.completedAt === 'string'
              ? tool.completedAt
              : undefined;
          sequence += 1;
          projected.push({
            id: typeof tool.id === 'string' && tool.id ? tool.id : `${msg.id || 'msg'}:tool:${idx}`,
            ...(turnId ? { turnId } : {}),
            sequence,
            kind,
            labelKey,
            ...(labelParams ? { labelParams } : {}),
            ...(target ? { target } : {}),
            status: mapPublicActivityStatus(tool.status, msg.failed),
            ...(startedAt ? { startedAt } : {}),
            ...(completedAt ? { completedAt } : {}),
            ...(publicDetail ? { publicDetail } : {}),
          });
        }
        continue;
      }

      if (msg.role === 'tool' && typeof msg.toolName === 'string' && msg.toolName.trim()) {
        const safeToolName = sanitizePublicToolName(msg.toolName);
        if (safeToolName) {
          const kind = inferActivityKind(undefined, safeToolName);
          sequence += 1;
          projected.push({
            id: typeof msg.id === 'string' && msg.id ? msg.id : `tool:${sequence}`,
            ...(turnId ? { turnId } : {}),
            sequence,
            kind,
            labelKey: `tool.${kind}`,
            status: mapPublicActivityStatus(undefined, msg.failed),
            ...(msgStamp ? { startedAt: msgStamp } : {}),
            publicDetail: safeToolName,
          });
        }
      }
    }

    const sliced = projected.length > limit ? projected.slice(projected.length - limit) : projected;
    const envelope: MobileThreadActivityV1 = {
      scope: 'manual',
      targetId: agent.id,
      items: [],
    };
    const overhead = utf8ByteLength(JSON.stringify(envelope)) + 32;
    const budgeted = budgetJsonArray(sliced, Math.max(0, THREAD_ACTIVITY_MAX_BYTES - overhead), true);
    const truncated = projected.length > limit || budgeted.truncated;

    const result: MobileThreadActivityV1 = {
      scope: 'manual',
      targetId: agent.id,
      items: budgeted.items,
      ...(truncated ? { truncated: true } : {}),
    };
    return { handled: true, result };
  }

  if (method === 'workersSummaryV1') {
    if (params.scope !== 'manual') {
      throw new Error('Invalid scope. Expected "manual" or "mission".');
    }
    const workspaceId = deps.required(params.workspaceId);
    const agentId = deps.required(params.agentId);
    const { agent, workspaceId: actualWorkspaceId } = await deps.findAgent(agentId);
    if (actualWorkspaceId !== workspaceId) {
      throw new Error('Agent no longer exists in this workspace.');
    }

    const raw = await deps.apiRequest<{
      swarm?: ManualSwarmSummary;
      messages?: RawManualMessageForActivity[];
    }>(`/manual/agents/${encodeURIComponent(agent.id)}/messages?view=chat`);

    const byId = new Map<string, MobileWorkerSummaryV1>();
    const swarm = raw?.swarm;

    for (const member of Array.isArray(swarm?.members) ? swarm.members : []) {
      if (!member || typeof member !== 'object') continue;
      const id = clip(member.conversationId, 200) ?? clip(member.name, 200);
      if (!id) continue;
      const origin: MobileWorkerSummaryV1['origin'] = member.origin === 'managed' ? 'managed' : 'native';
      const authority: MobileWorkerSummaryV1['authority'] =
        member.authority === 'observed' || member.authority === 'controlled'
          ? member.authority
          : origin === 'managed' ? 'controlled' : 'observed';
      const status = mapWorkerStatus(member.state, member.failed);
      const isolation = mapWorkerIsolation(undefined, member.workspaceMode);
      const error = member.error ? redactPublicText(member.error, 200) : '';
      const cleanedUp = typeof member.cleanedUp === 'boolean'
        ? member.cleanedUp
        : member.termination === 'coordinator-cleanup'
          ? true
          : undefined;
      const outcome = clipPublicText(member.outcome, 60);
      byId.set(id, {
        id,
        name: clipPublicText(member.name, 120) ?? id,
        role: clipPublicText(member.role, 60) ?? 'worker',
        runtimeType: sanitizePublicToolName(member.runtimeType) ?? agent.runtimeType ?? 'unknown',
        modelDisplayName: cleanModelDisplayName(
          member.modelDisplayName ?? member.model ?? member.modelId,
          member.reasoningLevel,
        ),
        origin,
        authority,
        status,
        ...(isolation ? { isolation } : {}),
        ...(outcome ? { outcome } : {}),
        ...(cleanedUp !== undefined ? { cleanedUp } : {}),
        ...(error ? { error } : {}),
      });
    }

    for (const sub of Array.isArray(swarm?.subagents) ? swarm.subagents : []) {
      if (!sub || typeof sub !== 'object') continue;
      const id = clip(sub.conversationId, 200);
      if (!id) continue;
      const existing = byId.get(id);
      const origin: MobileWorkerSummaryV1['origin'] = sub.origin === 'managed' ? 'managed' : (existing?.origin ?? 'native');
      const authority: MobileWorkerSummaryV1['authority'] =
        sub.authority === 'observed' || sub.authority === 'controlled'
          ? sub.authority
          : origin === 'managed' ? 'controlled' : (existing?.authority ?? 'observed');
      const cleanedUp = typeof sub.cleanedUp === 'boolean'
        ? sub.cleanedUp
        : sub.termination === 'coordinator-cleanup'
          ? true
          : existing?.cleanedUp;
      const status = existing?.status ?? mapWorkerStatus(sub.state);
      const subOutcome = clipPublicText(sub.outcome, 60);
      byId.set(id, {
        id,
        name: existing?.name ?? clipPublicText(sub.typeName, 120) ?? clipPublicText(sub.role, 120) ?? id,
        role: existing?.role ?? clipPublicText(sub.role, 60) ?? 'worker',
        runtimeType: sanitizePublicToolName(sub.runtimeType) ?? existing?.runtimeType ?? agent.runtimeType ?? 'unknown',
        modelDisplayName: existing?.modelDisplayName && existing.modelDisplayName !== 'Unknown'
          ? existing.modelDisplayName
          : cleanModelDisplayName(sub.modelDisplayName ?? sub.model ?? sub.modelId, sub.reasoningLevel),
        origin,
        authority,
        status,
        ...(existing?.isolation ? { isolation: existing.isolation } : {}),
        ...(subOutcome
          ? { outcome: subOutcome }
          : existing?.outcome
            ? { outcome: existing.outcome }
            : {}),
        ...(cleanedUp !== undefined ? { cleanedUp } : {}),
        ...(existing?.error ? { error: existing.error } : {}),
      });
    }

    for (const msg of Array.isArray(raw?.messages) ? raw.messages : []) {
      for (const tool of Array.isArray(msg?.tools) ? msg.tools : []) {
        const sub = tool?.subagent;
        if (!sub || typeof sub !== 'object') continue;
        const id = clip(sub.conversationId, 200) ?? clip(tool.id, 200);
        if (!id || byId.has(id)) continue;
        const origin: MobileWorkerSummaryV1['origin'] = sub.origin === 'managed' ? 'managed' : 'native';
        const authority: MobileWorkerSummaryV1['authority'] =
          sub.authority === 'observed' || sub.authority === 'controlled'
            ? sub.authority
            : origin === 'managed' ? 'controlled' : 'observed';
        const subWithExtra = sub as typeof sub & { outcome?: string; reasoningLevel?: string };
        const subOutcome = clipPublicText(subWithExtra.outcome, 60);
        byId.set(id, {
          id,
          name: clipPublicText(sub.typeName, 120) ?? clipPublicText(sub.role, 120) ?? id,
          role: clipPublicText(sub.role, 60) ?? 'worker',
          runtimeType: sanitizePublicToolName(sub.runtimeType) ?? agent.runtimeType ?? 'unknown',
          modelDisplayName: cleanModelDisplayName(
            sub.modelDisplayName ?? sub.model ?? sub.modelId,
            subWithExtra.reasoningLevel,
          ),
          origin,
          authority,
          status: mapWorkerStatus(subWithExtra.outcome ?? tool.status),
          ...(subOutcome ? { outcome: subOutcome } : {}),
        });
      }
    }

    const workers = [...byId.values()];
    const envelope: MobileWorkersSummaryV1 = {
      scope: 'manual',
      targetId: agent.id,
      workers: [],
    };
    const overhead = utf8ByteLength(JSON.stringify(envelope)) + 32;
    const budgeted = budgetJsonArray(workers, Math.max(0, WORKERS_SUMMARY_MAX_BYTES - overhead), false);

    const result: MobileWorkersSummaryV1 = {
      scope: 'manual',
      targetId: agent.id,
      workers: budgeted.items,
      ...(budgeted.truncated ? { truncated: true } : {}),
    };
    return { handled: true, result };
  }

  if (method === 'workerApprovalsV1' || method === 'decideWorkerApprovalV1') {
    const workspaceId = deps.required(params.workspaceId);
    const agentId = deps.required(params.agentId);
    const { agent, workspaceId: actualWorkspaceId } = await deps.findAgent(agentId);
    if (actualWorkspaceId !== workspaceId) {
      throw new Error('Agent no longer exists in this workspace.');
    }

    if (method === 'workerApprovalsV1') {
      const raw = await deps.apiRequest<{
        parentAgentId?: string;
        approvals?: RawApprovalRecord[];
      }>(`/manual/agents/${encodeURIComponent(agent.id)}/subagents/approvals`);

      const rawApprovals = Array.isArray(raw?.approvals) ? raw.approvals : [];
      let swarmMeta: ManualSwarmSummary | undefined;
      const needsWorkerMeta = rawApprovals.some(item => !item?.workerName || !item?.runtimeType);
      if (needsWorkerMeta) {
        const chatMeta = await deps.apiRequest<{ swarm?: ManualSwarmSummary }>(
          `/manual/agents/${encodeURIComponent(agent.id)}/messages?view=chat`,
        ).catch(() => null);
        swarmMeta = chatMeta?.swarm;
      }

      const workerInfoById = new Map<string, { name?: string; runtimeType?: string }>();
      for (const m of swarmMeta?.members ?? []) {
        if (m?.conversationId) {
          workerInfoById.set(m.conversationId, { name: m.name, runtimeType: m.runtimeType });
        }
      }
      for (const s of swarmMeta?.subagents ?? []) {
        if (s?.conversationId && !workerInfoById.has(s.conversationId)) {
          workerInfoById.set(s.conversationId, { name: s.role || s.typeName, runtimeType: s.runtimeType });
        }
      }

      const approvals: MobileWorkerApprovalV1[] = rawApprovals
        .filter((item): item is RawApprovalRecord => Boolean(
          item
          && typeof item === 'object'
          && typeof item.approvalId === 'string' && item.approvalId.trim()
          && typeof item.workspaceId === 'string' && item.workspaceId.trim() === workspaceId
          && typeof item.parentAgentId === 'string' && item.parentAgentId.trim() === agent.id
          && typeof item.attemptId === 'string' && item.attemptId.trim()
          && typeof item.policyRevision === 'number' && Number.isInteger(item.policyRevision) && item.policyRevision >= 1
          && typeof item.expiresAt === 'string' && item.expiresAt.trim(),
        ))
        .map(item => {
          const workerRunId = typeof item.workerRunId === 'string' && item.workerRunId.trim() ? item.workerRunId.trim() : '';
          const workerId = typeof item.workerId === 'string' && item.workerId.trim() ? item.workerId.trim() : workerRunId;
          const lookup = workerInfoById.get(workerId) || (workerRunId ? workerInfoById.get(workerRunId) : undefined);
          return {
            approvalId: String(item.approvalId).trim(),
            ...(workerRunId ? { workerRunId } : {}),
            workerId,
            workerName: redactPublicText(item.workerName || lookup?.name || workerId || 'Worker', 120) || 'Worker',
            runtimeType: String(item.runtimeType || lookup?.runtimeType || agent.runtimeType || 'unknown'),
            workspaceId: String(item.workspaceId).trim(),
            parentAgentId: String(item.parentAgentId).trim(),
            attemptId: String(item.attemptId).trim(),
            ...(typeof item.providerSessionId === 'string' && item.providerSessionId
              ? { providerSessionId: item.providerSessionId }
              : {}),
            ...(typeof item.providerApprovalId === 'string' && item.providerApprovalId
              ? { providerApprovalId: item.providerApprovalId }
              : {}),
            ...(typeof item.operationFingerprint === 'string' && item.operationFingerprint
              ? { operationFingerprint: item.operationFingerprint }
              : {}),
            policyRevision: item.policyRevision!,
            approvalType: String(item.approvalType || 'action'),
            ...(sanitizePublicToolName(item.toolName) ? { toolName: sanitizePublicToolName(item.toolName) } : {}),
            summary: redactPublicText(item.summary || 'Action approval', 240) || 'Action approval',
            requestedAt: String(item.requestedAt || item.createdAt || ''),
            expiresAt: String(item.expiresAt).trim(),
          };
        });

      const result: MobileWorkerApprovalsV1 = {
        parentAgentId: raw?.parentAgentId || agent.id,
        approvals,
      };
      return { handled: true, result };
    }

    // decideWorkerApprovalV1
    const approvalId = deps.required(params.approvalId);
    const decision = params.decision;
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new Error("Decision must be 'approved' or 'rejected'.");
    }
    if (!params.expectedBinding || typeof params.expectedBinding !== 'object' || Array.isArray(params.expectedBinding)) {
      throw new Error('Expected approval binding context is required.');
    }
    const rawBinding = params.expectedBinding as Record<string, unknown>;
    const boundApprovalId = typeof rawBinding.approvalId === 'string' ? rawBinding.approvalId.trim() : '';
    if (!boundApprovalId) {
      throw new Error('Expected approval binding approvalId is required.');
    }
    if (boundApprovalId !== approvalId) {
      throw new Error('Approval ID binding mismatch.');
    }
    const boundWorkerId = typeof rawBinding.workerId === 'string' ? rawBinding.workerId.trim() : '';
    if (!boundWorkerId) {
      throw new Error('Expected approval binding workerId is required.');
    }
    const boundWorkspaceId = typeof rawBinding.workspaceId === 'string' ? rawBinding.workspaceId.trim() : '';
    if (!boundWorkspaceId) {
      throw new Error('Expected approval binding workspaceId is required.');
    }
    if (boundWorkspaceId !== workspaceId) {
      throw new Error('Approval workspace binding mismatch.');
    }
    const boundParentAgentId = typeof rawBinding.parentAgentId === 'string' ? rawBinding.parentAgentId.trim() : '';
    if (!boundParentAgentId) {
      throw new Error('Expected approval binding parentAgentId is required.');
    }
    if (boundParentAgentId !== agent.id) {
      throw new Error('Approval parentAgentId binding mismatch.');
    }
    const boundAttemptId = typeof rawBinding.attemptId === 'string' ? rawBinding.attemptId.trim() : '';
    if (!boundAttemptId) {
      throw new Error('Expected approval binding attemptId is required.');
    }
    if (typeof rawBinding.policyRevision !== 'number' || !Number.isInteger(rawBinding.policyRevision) || rawBinding.policyRevision < 1) {
      throw new Error('Expected approval binding policyRevision is required.');
    }
    const boundExpiresAt = typeof rawBinding.expiresAt === 'string' ? rawBinding.expiresAt.trim() : '';
    if (!boundExpiresAt) {
      throw new Error('Expected approval binding expiresAt is required.');
    }
    const expiresAtMs = Date.parse(boundExpiresAt);
    if (!Number.isFinite(expiresAtMs)) {
      throw new Error('Expected approval binding expiresAt is invalid.');
    }
    if (expiresAtMs <= Date.now()) {
      throw new Error('Approval binding has expired.');
    }
    const boundWorkerRunId = typeof rawBinding.workerRunId === 'string' ? rawBinding.workerRunId.trim() : '';
    if (!boundWorkerRunId) {
      throw new Error('Expected approval binding workerRunId is required.');
    }

    const forwardedBinding: Record<string, unknown> = {
      approvalId: boundApprovalId,
      workerId: boundWorkerId,
      workerRunId: boundWorkerRunId,
      workspaceId: boundWorkspaceId,
      parentAgentId: boundParentAgentId,
      attemptId: boundAttemptId,
      policyRevision: rawBinding.policyRevision,
      expiresAt: boundExpiresAt,
    };
    if (typeof rawBinding.providerSessionId === 'string' && rawBinding.providerSessionId.trim()) {
      forwardedBinding.providerSessionId = rawBinding.providerSessionId.trim();
    }
    if (typeof rawBinding.providerApprovalId === 'string' && rawBinding.providerApprovalId.trim()) {
      forwardedBinding.providerApprovalId = rawBinding.providerApprovalId.trim();
    }
    if (typeof rawBinding.operationFingerprint === 'string' && rawBinding.operationFingerprint.trim()) {
      forwardedBinding.operationFingerprint = rawBinding.operationFingerprint.trim();
    }
    if (typeof rawBinding.runtimeType === 'string' && rawBinding.runtimeType.trim()) {
      forwardedBinding.runtimeType = rawBinding.runtimeType.trim();
    }

    await deps.apiRequest<unknown>(
      `/manual/agents/${encodeURIComponent(agent.id)}/subagents/approvals/${encodeURIComponent(approvalId)}/decide`,
      {
        method: 'POST',
        body: JSON.stringify({
          decision,
          expectedBinding: forwardedBinding,
        }),
      },
    );

    const result: MobileWorkerApprovalDecisionResultV1 = {
      ok: true,
      approvalId,
      decision,
    };
    return { handled: true, result };
  }

  if (method === 'markdownPreview') {
    const filePath = requiredPath(params.path);
    let cwd = '';
    if (typeof params.agentId === 'string' && params.agentId.trim()) {
      const { agent } = await deps.findAgent(deps.required(params.agentId));
      cwd = agent.cwd;
    } else if (typeof params.workspaceId === 'string' && params.workspaceId.trim()) {
      const workspaceId = deps.required(params.workspaceId);
      const workspaces = await deps.apiRequest<Array<{ id: string; path?: string }>>('/workspaces');
      const ws = Array.isArray(workspaces) ? workspaces.find(item => item.id === workspaceId) : undefined;
      if (!ws) {
        throw new Error('Workspace no longer exists.');
      }
      cwd = ws.path || '';
    } else {
      throw new Error('Either agentId or workspaceId is required.');
    }

    const raw = await deps.apiRequest<{ title: string; path: string; content: string }>(
      '/manual/markdown-preview',
      {
        method: 'POST',
        body: JSON.stringify({ cwd, path: filePath }),
      },
    );
    const bounded = truncateUtf8(raw.content || '', MARKDOWN_PREVIEW_MAX_BYTES);
    const result: MobileMarkdownPreviewResponse = {
      title: raw.title,
      path: raw.path,
      content: bounded.text,
      ...(bounded.truncated ? { truncated: true } : {}),
    };
    return { handled: true, result };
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

    const rawSwarm = raw.swarm && typeof raw.swarm === 'object'
      ? raw.swarm as ManualSwarmSummary
      : undefined;
    const normalizedSwarm = rawSwarm
      ? (() => {
          const workers = mapSwarmWorkers(rawSwarm);
          return {
            ...(rawSwarm.title !== undefined ? { title: rawSwarm.title } : {}),
            ...(rawSwarm.goal !== undefined ? { goal: rawSwarm.goal } : {}),
            ...(rawSwarm.threads !== undefined ? { threads: rawSwarm.threads } : {}),
            active: workers.some(worker => worker.status === 'working' || worker.status === 'waiting'),
            workers,
            ...(Array.isArray(rawSwarm.members) ? { members: rawSwarm.members } : {}),
            ...(Array.isArray(rawSwarm.subagents) ? { subagents: rawSwarm.subagents } : {}),
            ...(typeof rawSwarm.totalBoardCount === 'number' ? { totalBoardCount: rawSwarm.totalBoardCount } : {}),
          };
        })()
      : undefined;

    const mapped = (Array.isArray(raw.messages) ? raw.messages : []).map(mapMessage);
    const envelope: Record<string, unknown> = {
      conversationId: agent.conversationId,
      workspaceId,
      agentId: agent.id,
      messages: [],
      questions: raw.questions ?? [],
      inbox: raw.inbox ?? [],
      ...(raw.steerCapabilities !== undefined ? { steerCapabilities: raw.steerCapabilities } : {}),
      ...(normalizedSwarm !== undefined ? { swarm: normalizedSwarm } : {}),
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

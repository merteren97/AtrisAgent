import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { Application, Request, Response } from 'express';
import { translatePermissionForRuntime, type AntigravityAdapter, type RuntimeHost } from '@atris-agent-code/runtime-host';
import {
  ManualProviderBridge,
  readTail,
  type ManualAgentActivitySummary,
  type ManualAgentUsageSummary,
} from './manual-provider-bridge';
export type { ManualAgentActivitySummary, ManualAgentUsageSummary };
import {
  ManualAntigravityBridge,
  type ManualSwarmBoardMessage,
  type ManualSwarmBoardResponse,
  type ManualSwarmSummary,
  type ManualToolArtifact,
  type ManualToolItem,
  type ManualToolSubagent,
} from './manual-antigravity-bridge';
export type { ManualToolArtifact, ManualToolItem, ManualToolSubagent };
import { manualContentTitle, manualProviderName } from './manual-titles';
import {
  extractReasoningFromModelSlug,
  formatCleanModelDisplayName,
  isFullAccessConfirmationValid,
  codexModeToUnifiedPermissionMode,
  unifiedPermissionModeToCodexMode,
  type CodexPermissionMode,
  type FullAccessConfirmationScope,
  type UnifiedPermissionMode,
} from '@atris-agent-code/domain';
import type { AuthenticatedRequest } from './auth';
import { ExecutionStore } from './execution-store';
import { normalizeManualTool, sanitizeCommandSummary, sanitizePublicText } from './manual-tool-normalizer';
import { isCodexPermissionMode } from './manual-codex-permissions';
import { ManualCodexSessions } from './manual-codex-session';
import { isOpenCodeV2 } from '../../runtime-host/src/adapters/opencode-v2';
import { ManualOpenCodeV2Sessions, type OpenCodeV2InboxItem } from './manual-opencode-v2-session';
import { verifyManualCodexCompatibility } from './manual-codex-compatibility';
import { manualCoordination } from './manual-coordination';
import { prepareManualCoordination } from './manual-coordination-config';
import { configuredBrowserMcpServers, configuredChromeDevToolsCommand, configuredPlaywrightCommand } from './integration-connections';
import { canonicalizeTrustPath, type WorkspaceTrustStore } from './workspace-trust';
import type { OpenCodePermissionRuleMap } from '../../runtime-host/src/permission-translator';
import { ManualChangeReview } from './manual-change-review';
import { liveUndoSelection, type LiveProjectChanges } from './live-project-changes';
import { DirectProjectReview } from './direct-project-review';
import {
  ManualSubagentManager,
  mergeSwarmSummaries,
  type ScopedPendingWorkerApproval,
  type WorkerApprovalDecisionBinding,
} from './manual-subagents';
import { stopWorkspaceBackgroundProcess } from './background-task-killer';
import { buildManualHandoffPack, normalizeHandoffDensity } from './manual-handoff';

export interface ManualAgent {
  id: string; conversationId: string; name: string; catalogId: string;
  runtimeType: string; model: string; accountProfileId: string; providerSessionId: string;
  cwd: string; configDir: string; sharedProfile: boolean; createdAt: string;
  reasoning?: string;
  codexPermissionMode?: CodexPermissionMode;
  policyRevision?: number;
  autoName?: boolean;
  nameSourceId?: string;
}
export interface ManualConversation { id: string; workspaceId: string; title: string; createdAt: string; agents: ManualAgent[]; mcpMode?: 'local' | 'remote' }
export interface ManualQuestion {
  id: string;
  questions: Array<{
    header: string;
    question: string;
    options: Array<{ label: string; description?: string }>;
    multiple?: boolean;
    custom?: boolean;
    secret?: boolean;
  }>;
  deliveryError?: string;
  nonBlocking?: boolean;
  source?: 'rpc' | 'async_followup' | 'transcript';
}
export interface ManualMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  toolName?: string;
  toolUseId?: string;
  failed?: boolean;
  question?: ManualQuestion;
  thinking?: string;
  thinkingTokens?: number;
  tools?: ManualToolItem[];
  model?: string;
}
// The roster spans prompts. Workers without a reliable parent remain visible in Swarm only.
export function attachManagedWorkers(
  messages: ManualMessage[],
  workers: Array<ManualToolItem & {parentPromptId?: string}>,
): ManualMessage[] {
  if (!workers.length) return messages;
  const byPrompt = new Map<string, ManualToolItem[]>();
  for (const {parentPromptId, ...tool} of workers) {
    if (!parentPromptId || !tool.subagent?.conversationId) continue;
    const items = byPrompt.get(parentPromptId) ?? [];
    items.push(tool);
    byPrompt.set(parentPromptId, items);
  }
  const result: ManualMessage[] = [];
  for (let start = 0; start < messages.length;) {
    const prompt = messages[start];
    let end = start + 1;
    while (end < messages.length && messages[end].role !== 'user') end++;
    const turn = messages.slice(start, end);
    const candidates = prompt.role === 'user' ? byPrompt.get(prompt.id) : undefined;
    if (candidates) {
      const parsed = turn.flatMap(message => message.tools ?? []);
      const missing = candidates.filter(worker => !parsed.some(tool => {
        if (tool.subagent?.conversationId)
          return tool.subagent.conversationId.toLowerCase() === worker.subagent?.conversationId?.toLowerCase();
        return (tool.mcpTool === 'agent_spawn' || tool.name === 'agent_spawn') &&
          tool.subagent?.role && tool.subagent.role.toLowerCase() === worker.subagent?.role?.toLowerCase();
      }));
      if (missing.length) {
        const index = turn.findIndex(message => message.role === 'assistant');
        if (index < 0) turn.push({id:'atris-subagents-summary:' + prompt.id, role:'assistant', text:'', tools:missing});
        else turn[index] = {...turn[index], tools:[...(turn[index].tools ?? []), ...missing]};
      }
    }
    result.push(...turn);
    start = end;
  }
  return result;
}

export interface ManualNamingUpdate { conversationId: string; agentId: string; agentName?: string; conversationTitle?: string }

const fail = (message: string, status = 400): never => { throw Object.assign(new Error(message), { status }); };
function required(value: unknown, label: string, limit = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) return fail(`Invalid ${label}.`);
  return value.trim();
}

function resolveReasoning(value: unknown, descriptor: { supportedReasoning?: readonly string[]; defaultReasoning?: string }): string | undefined {
  if (value === undefined) return descriptor.defaultReasoning || descriptor.supportedReasoning?.[0];
  if (typeof value !== 'string' || !descriptor.supportedReasoning?.includes(value)) return fail('This model does not support the selected reasoning level.');
  return value;
}

function buildSafeClaudeToolItem(
  block: any,
  fallbackId: string,
): ManualToolItem {
  const toolName = String(block.name || 'Tool');
  const input = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
    ? block.input as Record<string, unknown>
    : {};
  const lower = toolName.toLowerCase();

  // Arguments can contain credentials. Extract ONLY allowlisted structural metadata.
  let safeArgs: Record<string, unknown> | undefined;
  let subagent: ManualToolSubagent | undefined;

  if (lower === 'read' || lower === 'read_file' || lower === 'edit' || lower === 'edit_file' || lower === 'write' || lower === 'write_file') {
    const rawPath = typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.path === 'string'
        ? input.path
        : '';
    if (rawPath.trim()) {
      const base = rawPath.includes('\\') ? path.win32.basename(rawPath.trim()) : path.basename(rawPath.trim());
      if (base) safeArgs = { file_path: base };
    }
  } else if (lower === 'todowrite' || lower === 'todo_write') {
    if (Array.isArray(input.todos)) {
      safeArgs = {
        todos: input.todos.map((entry: any) => (
          entry && typeof entry === 'object'
            ? { status: typeof entry.status === 'string' ? entry.status : undefined, completed: entry.completed === true }
            : {}
        )),
      };
    }
  } else if (lower === 'agent' || lower === 'task') {
    const rawRole = typeof input.subagent_type === 'string' && input.subagent_type.trim()
      ? input.subagent_type.trim()
      : typeof input.name === 'string' && input.name.trim()
        ? input.name.trim()
        : 'Subagent';
    const rawModelInput = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
    const rawModel = rawModelInput ? sanitizePublicText(rawModelInput, 80) : undefined;
    const role = sanitizePublicText(rawRole, 60) || 'Subagent';
    const modelDisplay = formatCleanModelDisplayName(rawModel);
    const reasoningLevel = extractReasoningFromModelSlug(rawModel);
    safeArgs = {
      role,
      ...(rawModel ? { model: modelDisplay || rawModel } : {}),
    };
    subagent = {
      role,
      typeName: role,
      ...(modelDisplay ? { model: modelDisplay, modelDisplayName: modelDisplay } : {}),
      ...(rawModel ? { modelId: rawModel } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
      runtimeType: 'claude_code',
      origin: 'native',
      authority: 'observed',
      modelSource: rawModel ? 'requested' : 'unknown',
      outcome: 'running',
    };
  }

  const normalized = normalizeManualTool(toolName, safeArgs);
  return {
    id: String(block.id || fallbackId),
    name: toolName,
    summary: normalized.summary,
    toolKind: normalized.toolKind,
    labelKey: normalized.labelKey,
    ...(normalized.labelParams ? { labelParams: normalized.labelParams } : {}),
    ...(normalized.target ? { target: normalized.target } : {}),
    status: 'running',
    ...(subagent ? { subagent } : {}),
  };
}

/** Only the exact provider session may contribute messages. Never infer identity from cwd/latest file. */
export function parseManualTranscript(source: string, sessionId: string): ManualMessage[] {
  const messages = new Map<string, ManualMessage>();
  const toolMessageIdByUseId = new Map<string, string>();
  const lines = source.split('\n');
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    let item: any;
    try { item = JSON.parse(line); } catch { continue; } // Last line can still be in flight.
    if (item.sessionId !== sessionId || item.isSidechain || !['user', 'assistant'].includes(item.type)) continue;
    if (item.type === 'user' && item.isMeta === true) continue;
    const content = item.message?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    blocks.forEach((block: any, index: number) => {
      const id = item.uuid
        ? `${item.uuid}:${index}`
        : item.message?.id
          ? `${item.message.id}:L${lineIndex}:${index}`
          : '';
      if (!id) return;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        messages.set(id, { id, role: item.type, text: block.text });
      } else if (block.type === 'tool_use') {
        // Arguments can contain credentials. Keep this collapsed summary free of raw payloads.
        const questions = block.name === 'AskUserQuestion' && Array.isArray(block.input?.questions) ? block.input.questions : [];
        const question = questions.length && questions.every((entry: any) => typeof entry.question === 'string' && Array.isArray(entry.options))
          ? { id: String(block.id || id), questions: questions.map((entry: any) => ({ header: String(entry.header || ''), question: entry.question, options: entry.options.filter((option: any) => typeof option.label === 'string').map((option: any) => ({ label: option.label, description: typeof option.description === 'string' ? option.description : undefined })), multiple: Boolean(entry.multiSelect), custom: true })) } : undefined;
        const toolItem = buildSafeClaudeToolItem(block, id);
        if (typeof block.id === 'string' && block.id) {
          toolMessageIdByUseId.set(block.id, id);
        }
        messages.set(id, {
          id,
          role: 'tool',
          text: 'Tool requested. Open Code for live output and any required approval.',
          toolName: String(block.name || 'Tool'),
          tools: [toolItem],
          ...(question ? { question } : {}),
        });
      } else if (block.type === 'tool_result') {
        const isError = Boolean(block.is_error);
        const useId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
        const targetMsgId = useId ? toolMessageIdByUseId.get(useId) : undefined;
        if (targetMsgId) {
          const prevMsg = messages.get(targetMsgId);
          if (prevMsg?.tools?.[0]) {
            const prevTool = prevMsg.tools[0];
            prevMsg.tools = [{
              ...prevTool,
              status: isError ? 'failed' : 'completed',
              ...(prevTool.subagent ? {
                subagent: {
                  ...prevTool.subagent,
                  outcome: isError ? 'failed' : 'completed',
                },
              } : {}),
            }];
          }
        }
        messages.set(id, {
          id,
          role: 'tool',
          text: isError ? 'Tool failed. Inspect Code for details.' : 'Tool completed.',
          failed: isError,
          ...(useId ? { toolUseId: useId } : {}),
        });
      }
    });
  }
  return [...messages.values()];
}

function hasExecutionTables(sqlite: Database.Database): boolean {
  const row = sqlite
    .prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('worker_runs', 'continuation_barriers', 'continuation_operations', 'permission_preferences')",
    )
    .get() as { count: number } | undefined;
  return Number(row?.count ?? 0) === 4;
}

function resolveAuthenticatedUserId(req: Request): string | undefined {
  const authReq = req as AuthenticatedRequest & { atrisUser?: { id?: unknown } };
  const sessionUser = authReq.atrisAuth?.session?.user?.id;
  if (typeof sessionUser === 'string' && sessionUser.trim()) return sessionUser.trim();
  const atrisUser = authReq.atrisUser?.id;
  if (typeof atrisUser === 'string' && atrisUser.trim()) return atrisUser.trim();
  return undefined;
}

export function sanitizeWorkerApproval(approval: ScopedPendingWorkerApproval): ScopedPendingWorkerApproval {
  return {
    approvalId: approval.approvalId,
    workspaceId: approval.workspaceId,
    parentAgentId: approval.parentAgentId,
    workerRunId: approval.workerRunId,
    attemptId: approval.attemptId,
    providerSessionId: approval.providerSessionId,
    providerApprovalId: approval.providerApprovalId,
    policyRevision: approval.policyRevision,
    operationFingerprint: approval.operationFingerprint,
    expiresAt: approval.expiresAt,
    summary: sanitizePublicText(approval.summary, 240) || 'action',
    status: approval.status,
    createdAt: approval.createdAt,
    ...(approval.decidedAt ? { decidedAt: approval.decidedAt } : {}),
  };
}

export class ManualConversationStore {
  readonly codexSessions = new ManualCodexSessions();
  readonly openCodeSessions = new ManualOpenCodeV2Sessions();
  readonly executionStore?: ExecutionStore;
  readonly subagents: ManualSubagentManager;
  readonly changeReview: ManualChangeReview;
  readonly projectReview: DirectProjectReview;
  private preparations = new Map<string, { workspaceId: string; job: Promise<ManualConversation> }>();
  private turnHints = new Map<string, { conversationId: string; workspaceId: string; at: number }>();
  private readonly observedWorkerApprovals = new Map<string, ScopedPendingWorkerApproval>();
  constructor(private sqlite: Database.Database, private dataDir = path.dirname(sqlite.name), private live?: LiveProjectChanges, private fenced: (id: string) => boolean = () => false, runtime?: RuntimeHost) {
    this.executionStore = hasExecutionTables(sqlite) ? new ExecutionStore(sqlite) : undefined;
    this.subagents = new ManualSubagentManager({
      resolveParentPrompt: id => {
        try { return [...this.readMessages(id).messages].reverse().find(message => message.role === 'user')?.id; }
        catch { return undefined; } // Planning parents have no Manual transcript.
      },
      dataDir,
      runtimeHost: runtime,
      executionStore: this.executionStore,
      enableApprovalQueue: true,
      onApprovalRequested: (approval) => {
        this.observedWorkerApprovals.set(approval.approvalId, approval);
      },
      resolveParentAccessById: (agentId) => this.resolveParentAccessModeById(agentId),
      resolveParentContextById: (agentId) => this.resolveParentAuthoritativeContextById(agentId),
    });
    this.changeReview = new ManualChangeReview(dataDir);
    this.projectReview = new DirectProjectReview(
      sqlite,
      dataDir,
      id => this.fenced(id) ? undefined
        : (this.sqlite.prepare('SELECT path FROM workspaces WHERE id=?').get(id) as {path: string} | undefined)?.path,
      (workspaceId, relativePath) => this.resolveChangeAttribution(workspaceId, relativePath),
    );
    sqlite.exec(`CREATE TABLE IF NOT EXISTS manual_conversations (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      title TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_manual_conversations_workspace_created ON manual_conversations(workspace_id, created_at);
      CREATE TABLE IF NOT EXISTS manual_agent_sessions (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES manual_conversations(id) ON DELETE CASCADE,
      record TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS manual_agents_conversation ON manual_agent_sessions(conversation_id);
      CREATE TABLE IF NOT EXISTS manual_memory_receipts (
        agent_id TEXT NOT NULL REFERENCES manual_agent_sessions(id) ON DELETE CASCADE,
         source_id TEXT NOT NULL, PRIMARY KEY(agent_id, source_id));
       CREATE TABLE IF NOT EXISTS manual_automatic_titles (
         conversation_id TEXT PRIMARY KEY REFERENCES manual_conversations(id) ON DELETE CASCADE,
         source_id TEXT);
       CREATE TABLE IF NOT EXISTS manual_mcp (
         conversation_id TEXT PRIMARY KEY REFERENCES manual_conversations(id) ON DELETE CASCADE,
         mode TEXT NOT NULL CHECK(mode IN ('local','remote')),
         access TEXT NOT NULL CHECK(access IN ('read','edit','build','delegate')));
       CREATE TABLE IF NOT EXISTS external_scopes (
         chat TEXT PRIMARY KEY REFERENCES manual_mcp(conversation_id) ON DELETE CASCADE,
         root TEXT REFERENCES manual_mcp(conversation_id) ON DELETE SET NULL,
         kind TEXT NOT NULL CHECK(kind IN ('manual','planning','worker','orchestrator')),
         plan_id TEXT);
       CREATE INDEX IF NOT EXISTS external_scopes_root ON external_scopes(root);
       CREATE TABLE IF NOT EXISTS manual_change_workspaces (
         conversation_id TEXT PRIMARY KEY REFERENCES manual_conversations(id) ON DELETE CASCADE);`);
  }
  list(workspaceId: string): ManualConversation[] {
    const rows = this.sqlite.prepare('SELECT id, workspace_id AS workspaceId, title, created_at AS createdAt, mode AS mcpMode FROM manual_conversations LEFT JOIN manual_mcp ON conversation_id=id WHERE workspace_id = ? AND NOT EXISTS (SELECT 1 FROM external_scopes s WHERE s.chat=id AND s.kind<>\'manual\') ORDER BY created_at DESC').all(workspaceId) as Omit<ManualConversation, 'agents'>[];
    if (!rows.length) return [];
    const agentsByConversation = new Map<string, ManualAgent[]>();
    const agentRows = this.sqlite.prepare(`SELECT a.conversation_id AS conversationId, a.record
      FROM manual_agent_sessions a
      JOIN manual_conversations c ON c.id = a.conversation_id
      WHERE c.workspace_id = ?
      ORDER BY a.rowid`).all(workspaceId) as Array<{ conversationId: string; record: string }>;
    for (const row of agentRows) {
      let list = agentsByConversation.get(row.conversationId);
      if (!list) {
        list = [];
        agentsByConversation.set(row.conversationId, list);
      }
      list.push(JSON.parse(row.record) as ManualAgent);
    }
    return rows.map(({mcpMode, ...row}) => ({ ...row, ...(mcpMode ? {mcpMode} : {}), agents: agentsByConversation.get(row.id) || [] }));
  }
  listAllConversations(workspaceId?: string): Array<ManualConversation & { workspaceName: string }> {
    const sql = workspaceId
      ? `SELECT mc.id, mc.workspace_id AS workspaceId, w.name AS workspaceName, mc.title, mc.created_at AS createdAt
         FROM manual_conversations mc
         JOIN workspaces w ON w.id = mc.workspace_id
         WHERE mc.workspace_id = ? AND NOT EXISTS (SELECT 1 FROM external_scopes s WHERE s.chat=mc.id AND s.kind<>'manual')
         ORDER BY mc.created_at DESC`
      : `SELECT mc.id, mc.workspace_id AS workspaceId, w.name AS workspaceName, mc.title, mc.created_at AS createdAt
         FROM manual_conversations mc
         JOIN workspaces w ON w.id = mc.workspace_id
         WHERE NOT EXISTS (SELECT 1 FROM external_scopes s WHERE s.chat=mc.id AND s.kind<>'manual')
         ORDER BY mc.created_at DESC`;
    const rows = (workspaceId
      ? this.sqlite.prepare(sql).all(workspaceId)
      : this.sqlite.prepare(sql).all()) as Array<Omit<ManualConversation, 'agents'> & { workspaceName: string }>;
    if (!rows.length) return [];
    const agentsByConversation = new Map<string, ManualAgent[]>();
    const agentRows = this.sqlite.prepare('SELECT conversation_id AS conversationId, record FROM manual_agent_sessions ORDER BY rowid').all() as Array<{ conversationId: string; record: string }>;
    for (const row of agentRows) {
      let list = agentsByConversation.get(row.conversationId);
      if (!list) {
        list = [];
        agentsByConversation.set(row.conversationId, list);
      }
      list.push(JSON.parse(row.record) as ManualAgent);
    }
    return rows.map((row) => ({ ...row, agents: agentsByConversation.get(row.id) || [] }));
  }
  agentActivitySummary(agent: ManualAgent): ManualAgentActivitySummary {
    const liveOpenCode = this.openCodeSessions.get(agent.id)?.activity();
    if (liveOpenCode) return liveOpenCode;
    const live = this.codexSessions.get(agent.id)?.activity();
    return new ManualProviderBridge(this.dataDir).agentActivitySummary(agent, live);
  }
  agentUsageSummary(agent: ManualAgent): ManualAgentUsageSummary {
    return new ManualProviderBridge(this.dataDir).agentUsageSummary(agent);
  }
  boundSessionIds(agent: ManualAgent): string[] {
    return new ManualProviderBridge(this.dataDir).boundSessionIds(agent);
  }
  workspace(id: string): { id: string; path: string } {
    return this.sqlite.prepare('SELECT id, path FROM workspaces WHERE id = ?').get(id) as {id: string; path: string} || fail('Project not found.', 404);
  }
  conversation(id: string): { id: string; workspaceId: string } {
    return this.sqlite.prepare('SELECT id, workspace_id AS workspaceId FROM manual_conversations WHERE id = ?').get(id) as {id: string; workspaceId: string} || fail('Conversation not found.', 404);
  }
  hasChangeReview(id: string): boolean {
    return Boolean(this.sqlite.prepare('SELECT 1 FROM manual_change_workspaces WHERE conversation_id = ?').get(id));
  }
  async createWithReview(workspaceId: string, title: string | undefined, id: string, live: boolean): Promise<ManualConversation> {
    const pending = this.preparations.get(id);
    if (pending) {
      if (pending.workspaceId !== workspaceId) return fail('Conversation identity conflict.', 409);
      return pending.job;
    }
    const workspace = this.workspace(workspaceId);
    const existing = this.list(workspaceId).find(c => c.id === id);
    if (existing) return existing;
    if (this.sqlite.prepare('SELECT 1 FROM manual_conversations WHERE id = ?').get(id)) return fail('Conversation identity conflict.', 409);
    if (this.preparations.size >= 2) return fail('Two project copies are being prepared. Try again shortly.', 503);
    let conversation: ManualConversation;
    const job = this.changeReview.initialize(id, workspace.path, () => {
      if (this.workspace(workspaceId).path !== workspace.path) fail('The project changed while preparing the conversation.', 409);
    }, () => { conversation = this.insert(workspaceId, title, id, true, live); })
      .then(() => conversation).finally(() => this.preparations.delete(id));
    this.preparations.set(id, { workspaceId, job });
    return job;
  }
  create(workspaceId: string, title: string | undefined, id: string = randomUUID()): ManualConversation {
    if (this.preparations.has(id)) return fail('The conversation is still being prepared.', 409);
    return this.insert(workspaceId, title, id, false, false);
  }
  private insert(workspaceId: string, title: string | undefined, id: string, isolated: boolean, live: boolean): ManualConversation {
    const workspace = this.workspace(workspaceId);
    const existing = this.sqlite.prepare('SELECT workspace_id FROM manual_conversations WHERE id = ?').get(id) as {workspace_id: string} | undefined;
    if (existing && existing.workspace_id !== workspaceId) return fail('Conversation identity conflict.', 409);
    if (!existing) this.sqlite.transaction(() => {
      this.sqlite.prepare('INSERT INTO manual_conversations VALUES (?, ?, ?, ?)').run(id, workspaceId, title ?? 'New conversation', new Date().toISOString());
      if (title === undefined) this.sqlite.prepare('INSERT INTO manual_automatic_titles (conversation_id) VALUES (?)').run(id);
      if (isolated) this.sqlite.prepare('INSERT INTO manual_change_workspaces VALUES (?)').run(id);
      if (live && isolated && this.live) {
        const scope = this.changeReview.scope(id, workspace.path);
        this.live.register({ id: `manual:${id}`, kind: 'manual', owner: id, workspaceId, target: scope.project, source: scope.work, baseline: scope.baseline });
      }
    })();
    return this.list(workspaceId).find(c => c.id === id)!;
  }
  rename(id: string, title: string): ManualConversation {
    return this.sqlite.transaction(() => {
      const { workspaceId } = this.conversation(id);
      this.sqlite.prepare('UPDATE manual_conversations SET title = ? WHERE id = ?').run(title, id);
      // A user-supplied name takes precedence over a future automatic transcript title.
      this.sqlite.prepare('DELETE FROM manual_automatic_titles WHERE conversation_id = ?').run(id);
      return this.list(workspaceId).find(conversation => conversation.id === id)!;
    })();
  }
  agent(id: string): ManualAgent {
    const row = this.sqlite.prepare('SELECT record FROM manual_agent_sessions WHERE id = ?').get(id) as {record: string} | undefined;
    return row ? JSON.parse(row.record) : fail('Agent not found.', 404);
  }
  resolveParentAccessModeById(agentId: string): 'read-only' | 'workspace-write' | undefined {
    const row = this.sqlite.prepare('SELECT record FROM manual_agent_sessions WHERE id = ?').get(agentId) as { record: string } | undefined;
    if (!row) return undefined;
    const agent = JSON.parse(row.record) as ManualAgent;
    const mcpRow = this.sqlite.prepare('SELECT access FROM manual_mcp WHERE conversation_id = ?').get(agent.conversationId) as { access?: string } | undefined;
    const liveCodexMode = this.codexSessions.get(agent.id)?.status?.()?.mode;
    if (mcpRow?.access === 'read' || agent.codexPermissionMode === 'read-only' || liveCodexMode === 'read-only') {
      return 'read-only';
    }
    return 'workspace-write';
  }
  resolveAgentPermissionMode(agent: ManualAgent, workspaceId?: string, userId?: string): UnifiedPermissionMode {
    if (agent.runtimeType === 'codex') {
      const liveCodexMode = this.codexSessions.get(agent.id)?.status?.()?.mode;
      if (liveCodexMode && isCodexPermissionMode(liveCodexMode)) {
        return codexModeToUnifiedPermissionMode(liveCodexMode);
      }
      if (agent.codexPermissionMode && isCodexPermissionMode(agent.codexPermissionMode)) {
        return codexModeToUnifiedPermissionMode(agent.codexPermissionMode);
      }
    }
    if (userId) {
      if (this.executionStore) {
        const agentPref = this.executionStore.getPermissionPreference('manual:' + agent.id, userId)?.requestedMode;
        if (agentPref) return agentPref;
        if (workspaceId) {
          const wsPref = this.executionStore.workspacePermission(workspaceId, userId);
          if (wsPref) return wsPref;
        }
      }
      if (agent.runtimeType === 'opencode' && this.openCodeSessions.get(agent.id)?.autoApprove().enabled) {
        return 'auto_safe';
      }
      return 'supervised';
    }
    const latestStored = this.executionStore?.latestManualAgentPermission(agent.id, workspaceId);
    if (latestStored) return latestStored;
    if (agent.runtimeType === 'opencode' && this.openCodeSessions.get(agent.id)?.autoApprove().enabled) {
      return 'auto_safe';
    }
    return 'supervised';
  }
  resolveParentAuthoritativeContextById(agentId: string): {
    maxAccessMode?: 'read-only' | 'workspace-write';
    workspaceId?: string;
    policyRevision?: number;
    permissionMode?: UnifiedPermissionMode;
  } | undefined {
    const row = this.sqlite.prepare('SELECT record FROM manual_agent_sessions WHERE id = ?').get(agentId) as { record: string } | undefined;
    if (!row) return undefined;
    const agent = JSON.parse(row.record) as ManualAgent;
    const conv = this.sqlite.prepare('SELECT workspace_id AS workspaceId FROM manual_conversations WHERE id = ?').get(agent.conversationId) as { workspaceId: string } | undefined;
    const maxAccessMode = this.resolveParentAccessModeById(agentId);
    const permissionMode = this.resolveAgentPermissionMode(agent, conv?.workspaceId);
    return {
      ...(maxAccessMode ? { maxAccessMode } : {}),
      ...(conv?.workspaceId ? { workspaceId: conv.workspaceId } : {}),
      policyRevision: typeof agent.policyRevision === 'number' && agent.policyRevision >= 1 ? agent.policyRevision : 1,
      permissionMode: maxAccessMode === 'read-only' ? 'read_only' : permissionMode,
    };
  }
  save(agent: ManualAgent): void {
    this.saveBatch([agent]);
  }
  remove(id: string): void {
    const agentIds = (this.sqlite.prepare('SELECT id FROM manual_agent_sessions WHERE conversation_id = ?').all(id) as Array<{ id: string }>).map(row => row.id);
    for (const agentId of agentIds) {
      this.turnHints.delete(agentId);
      this.subagents.cleanupParent(agentId, true);
    }
    this.sqlite.transaction(() => {
      this.live?.removeManualConversation(id);
      this.projectReview.clearConversation(id);
      this.sqlite.prepare('DELETE FROM manual_automatic_titles WHERE conversation_id = ?').run(id);
      this.sqlite.prepare('DELETE FROM manual_memory_receipts WHERE agent_id IN (SELECT id FROM manual_agent_sessions WHERE conversation_id = ?)').run(id);
      this.sqlite.prepare('DELETE FROM manual_agent_sessions WHERE conversation_id = ?').run(id);
      this.sqlite.prepare('DELETE FROM manual_conversations WHERE id = ?').run(id);
    })();
  }
  markTurnStarted(agentId: string, paths?: string[]): void {
    const agent = this.agent(agentId);
    const conversation = this.conversation(agent.conversationId);
    this.turnHints.set(agentId, { conversationId: agent.conversationId, workspaceId: conversation.workspaceId, at: Date.now() });
    if (!this.hasChangeReview(agent.conversationId)) {
      void this.projectReview.prepareLaunch(conversation.workspaceId).catch(() => {});
      if (paths?.length) {
        const root = this.workspace(conversation.workspaceId).path;
        const normalized = this.normalizeRelativePaths(root, paths);
        if (normalized.length) void this.projectReview.ensureBaseline(conversation.workspaceId, normalized);
      }
    }
  }
  private normalizeRelativePaths(workspacePath: string, rawPaths: string[]): string[] {
    let root: string;
    try { root = fs.realpathSync(workspacePath); } catch { root = path.resolve(workspacePath); }
    const out: string[] = [];
    for (const raw of rawPaths) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
      const rel = path.relative(root, candidate).split(path.sep).join('/');
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      out.push(rel);
    }
    return out;
  }
  private resolveChangeAttribution(workspaceId: string, relativePath: string): { conversationId: string; agentId?: string } | undefined {
    const conversations = this.list(workspaceId).filter(conv => !this.hasChangeReview(conv.id));
    if (!conversations.length) return undefined;
    let workspaceRoot: string;
    try { workspaceRoot = fs.realpathSync(this.workspace(workspaceId).path); } catch { return undefined; }
    const targetNorm = process.platform === 'win32' ? relativePath.toLowerCase() : relativePath;
    const slashIdx = relativePath.indexOf('/');
    const targetTopDir = slashIdx > 0 ? relativePath.slice(0, slashIdx).toLowerCase() : '';
    const now = Date.now();
    const bridge = new ManualProviderBridge(this.dataDir);
    const MAX_WORKING_AGE_MS = 15 * 60_000;

    type CandidateInfo = {
      conversationId: string;
      agentId: string;
      priority: number;
      at: number;
      touches: Array<{ rels: string[]; kind: 'read' | 'write'; at: number }>;
    };
    const candidates: CandidateInfo[] = [];
    for (const conv of conversations) {
      for (const agent of conv.agents) {
        const hint = this.turnHints.get(agent.id);
        const hintAge = hint && hint.workspaceId === workspaceId ? now - hint.at : Infinity;
        const liveCodex = this.codexSessions.get(agent.id)?.activity();
        const liveOpenCode = this.openCodeSessions.get(agent.id)?.activity();
        const act = liveCodex || liveOpenCode || bridge.activity(agent);
        const actAt = act.at ? Date.parse(act.at) : NaN;
        const actAge = Number.isFinite(actAt) ? now - actAt : Infinity;

        let priority = 0;
        let at = 0;
        if (act.state === 'working' && (actAge <= MAX_WORKING_AGE_MS || hintAge <= MAX_WORKING_AGE_MS)) {
          priority = 3;
          at = Number.isFinite(actAt) ? actAt : (hint?.at || now);
        } else if (hintAge <= 45_000 && act.state !== 'completed') {
          priority = 2;
          at = hint!.at;
        } else if (act.state === 'completed' && actAge <= 15_000) {
          priority = 1;
          at = actAt;
        } else if (hintAge <= 15_000) {
          priority = 1;
          at = hint!.at;
        }

        const rawTouches = bridge.recentFileTouches(agent, now - 600_000);
        const touches = rawTouches.map(touch => ({
          rels: this.normalizeRelativePaths(workspaceRoot, [touch.path]),
          kind: touch.kind,
          at: touch.at,
        }));
        candidates.push({ conversationId: conv.id, agentId: agent.id, priority, at, touches });
      }
    }

    // 1. Highest precision: exact file path touched by a tab's CLI tool call in this workspace.
    // Write touches within 120s always qualify; read-only touches only qualify if the agent is currently active
    // so an idle chat that previously read a file cannot hijack an external edit or another chat's edit.
    let bestExact: { conversationId: string; agentId: string; at: number; isWrite: boolean } | undefined;
    for (const candidate of candidates) {
      for (const touch of candidate.touches) {
        if (now - touch.at > 120_000) continue;
        const isWrite = touch.kind === 'write';
        if (!isWrite && candidate.priority === 0) continue;
        const matched = touch.rels.some(rel => (process.platform === 'win32' ? rel.toLowerCase() : rel) === targetNorm);
        if (!matched) continue;
        if (
          !bestExact
          || (isWrite && !bestExact.isWrite)
          || (isWrite === bestExact.isWrite && touch.at >= bestExact.at)
        ) {
          bestExact = { conversationId: candidate.conversationId, agentId: candidate.agentId, at: touch.at, isWrite };
        }
      }
    }
    if (bestExact) return { conversationId: bestExact.conversationId, agentId: bestExact.agentId };

    // 2. Active-turn attribution (catches shell commands, Bash, run_command, subagents, codegen).
    // In multi-subproject workspaces (e.g. AtrisUniverse/AtrisAgent vs AtrisUniverse/AtrisHub),
    // prefer an active agent that has recently touched files in the same top-level subproject folder.
    let bestActive: { conversationId: string; agentId: string; tier: number; sameSubproject: number; priority: number; at: number } | undefined;
    for (const candidate of candidates) {
      if (candidate.priority <= 0) continue;
      const tier = candidate.priority >= 2 ? 2 : 1;
      const sameSubproject = targetTopDir && candidate.touches.some(touch =>
        touch.rels.some(rel => {
          const idx = rel.indexOf('/');
          return idx > 0 && rel.slice(0, idx).toLowerCase() === targetTopDir;
        }),
      ) ? 1 : 0;
      if (
        !bestActive
        || tier > bestActive.tier
        || (tier === bestActive.tier && sameSubproject > bestActive.sameSubproject)
        || (tier === bestActive.tier && sameSubproject === bestActive.sameSubproject && candidate.priority > bestActive.priority)
        || (tier === bestActive.tier && sameSubproject === bestActive.sameSubproject && candidate.priority === bestActive.priority && candidate.at > bestActive.at)
      ) {
        bestActive = {
          conversationId: candidate.conversationId,
          agentId: candidate.agentId,
          tier,
          sameSubproject,
          priority: candidate.priority,
          at: candidate.at,
        };
      }
    }
    if (bestActive) return { conversationId: bestActive.conversationId, agentId: bestActive.agentId };

    // 3. No active agent in any conversation -> external/human edit; do not pollute any chat.
    return undefined;
  }
  async removeAgent(id: string): Promise<void> {
    this.turnHints.delete(id);
    const row = this.sqlite.prepare('SELECT conversation_id FROM manual_agent_sessions WHERE id = ?').get(id) as { conversation_id: string } | undefined;
    const workspaceId = row && !this.hasChangeReview(row.conversation_id)
      ? (this.sqlite.prepare('SELECT workspace_id FROM manual_conversations WHERE id = ?').get(row.conversation_id) as { workspace_id: string } | undefined)?.workspace_id
      : undefined;
    this.sqlite.transaction(() => {
      this.sqlite.prepare('DELETE FROM manual_memory_receipts WHERE agent_id = ?').run(id);
      this.sqlite.prepare('DELETE FROM manual_agent_sessions WHERE id = ?').run(id);
    })();
    void this.codexSessions.get(id)?.close().catch(() => {});
    void this.openCodeSessions.get(id)?.close().catch(() => {});
    this.subagents.cleanupParent(id, true);
    if (workspaceId) await this.pauseProjectReview(workspaceId);
    if (row && this.live) await this.live.pauseManualWhenEmpty(`manual:${row.conversation_id}`, () =>
      !this.sqlite.prepare('SELECT 1 FROM manual_agent_sessions WHERE conversation_id = ? LIMIT 1').get(row.conversation_id));
  }
  async pauseProjectReview(workspaceId: string) {
    await this.projectReview.deactivate(workspaceId, () => !this.sqlite.prepare(`SELECT 1 FROM manual_agent_sessions a
      JOIN manual_conversations c ON c.id=a.conversation_id WHERE c.workspace_id=? AND NOT EXISTS
      (SELECT 1 FROM manual_change_workspaces s WHERE s.conversation_id=c.id) LIMIT 1`).get(workspaceId)).catch(() => {});
  }
  activateChanges(conversationId: string): void {
    const scope = this.live?.get(`manual:${conversationId}`);
    if (scope) this.live?.start(scope);
  }
  memoryProcessed(agentId: string, sourceId: string): boolean {
    return Boolean(this.sqlite.prepare('SELECT 1 FROM manual_memory_receipts WHERE agent_id = ? AND source_id = ?').get(agentId, sourceId));
  }
  markMemoryProcessed(agentId: string, sourceId: string): void {
    this.sqlite.prepare('INSERT OR IGNORE INTO manual_memory_receipts VALUES (?, ?)').run(agentId, sourceId);
  }
  readMessages(id: string): { supported: boolean; messages: ManualMessage[]; questions?: ManualQuestion[]; workerApprovals?: ScopedPendingWorkerApproval[]; autoApprove?: {available: boolean; enabled: boolean; error?: string}; routeStatus?: {pending: boolean; error?: string}; inbox?: OpenCodeV2InboxItem[]; truncated: boolean; bound: boolean; loading?: boolean; naming?: ManualNamingUpdate } {
    const agent = this.agent(id);
    const openCodeSession = this.openCodeSessions.get(agent.id);
    const antigravityResult = agent.runtimeType === 'antigravity'
      ? { supported: true, ...new ManualAntigravityBridge(this.dataDir).read(agent) }
      : undefined;
    const bridge = new ManualProviderBridge(this.dataDir);
    if (!this.hasChangeReview(agent.conversationId)) {
      const touches = bridge.recentFileTouches(agent, Date.now() - 30_000);
      if (touches.length) {
        const conv = this.conversation(agent.conversationId);
        const rels = this.normalizeRelativePaths(this.workspace(conv.workspaceId).path, touches.map(t => t.path));
        if (rels.length) void this.projectReview.ensureBaseline(conv.workspaceId, rels);
      }
    }
    const result = openCodeSession
      ? { supported: true, ...openCodeSession.messages() }
      : (antigravityResult ?? readAgentMessages(agent, bridge));
    const codexSession = this.codexSessions.get(agent.id);
    const questions = openCodeSession
      ? openCodeSession.pendingQuestions()
      : codexSession
        ? codexSession.pendingQuestions()
        : antigravityResult
          ? antigravityResult.questions
          : bridge.pendingQuestions(agent);
    const workerApprovals = this.subagents.listPendingApprovals(agent.id).map(sanitizeWorkerApproval);
    return {
      ...result,
      questions,
      ...(workerApprovals.length ? { workerApprovals } : {}),
      autoApprove: openCodeSession ? openCodeSession.autoApprove() : (agent.runtimeType === 'opencode' ? bridge.autoApprove(agent) : undefined),
      routeStatus: openCodeSession ? openCodeSession.routeStatus() : bridge.openCodeRouteStatus(agent),
      ...(openCodeSession ? { inbox: openCodeSession.inbox() } : {}),
      naming: this.syncTitles(id, result.bound ? result.messages : []),
    };
  }
  needsTitle(id: string): boolean {
    const agent = this.agent(id);
    return Boolean((agent.autoName && !agent.nameSourceId) || this.sqlite.prepare('SELECT 1 FROM manual_automatic_titles WHERE conversation_id = ? AND source_id IS NULL').get(agent.conversationId));
  }
  syncTitles(id: string, messages: ManualMessage[]): ManualNamingUpdate {
    const agent = this.agent(id);
    const automatic = this.sqlite.prepare('SELECT source_id FROM manual_automatic_titles WHERE conversation_id = ?').get(agent.conversationId) as {source_id: string | null} | undefined;
    const pending = (agent.autoName && !agent.nameSourceId) || (automatic && !automatic.source_id);
    if (!pending) {
      const title = automatic?.source_id ? (this.sqlite.prepare('SELECT title FROM manual_conversations WHERE id = ?').get(agent.conversationId) as {title: string}).title : undefined;
      return { conversationId: agent.conversationId, agentId: id, agentName: agent.nameSourceId ? agent.name : undefined, conversationTitle: title };
    }
    const candidate = messages.filter(message => message.role === 'user' && !message.id.endsWith(':answer')).map(message => ({ id: message.id, title: manualContentTitle(message.text) })).find(message => message.title);
    if (!candidate?.title) {
      const title = automatic?.source_id ? (this.sqlite.prepare('SELECT title FROM manual_conversations WHERE id = ?').get(agent.conversationId) as {title: string}).title : undefined;
      return { conversationId: agent.conversationId, agentId: id, agentName: agent.nameSourceId ? agent.name : undefined, conversationTitle: title };
    }
    const candidateTitle = candidate.title;
    const candidateId = candidate.id;
    return this.sqlite.transaction(() => {
      const freshAgent = this.agent(id);
      const freshAutomatic = this.sqlite.prepare('SELECT source_id FROM manual_automatic_titles WHERE conversation_id = ?').get(freshAgent.conversationId) as {source_id: string | null} | undefined;
      if (freshAgent.autoName && !freshAgent.nameSourceId) {
        const names = new Set((this.sqlite.prepare('SELECT record FROM manual_agent_sessions WHERE conversation_id = ? AND id != ?').all(freshAgent.conversationId, id) as {record: string}[]).map(row => (JSON.parse(row.record) as ManualAgent).name));
        let name = candidateTitle;
        for (let index = 2; names.has(name); index++) name = `${candidateTitle} (${index})`;
        freshAgent.name = name;
        freshAgent.nameSourceId = candidateId;
        this.sqlite.prepare('UPDATE manual_agent_sessions SET record = ? WHERE id = ?').run(JSON.stringify(freshAgent), id);
      }
      if (freshAutomatic && !freshAutomatic.source_id) {
        this.sqlite.prepare('UPDATE manual_conversations SET title = ? WHERE id = ?').run(candidateTitle, freshAgent.conversationId);
        this.sqlite.prepare('UPDATE manual_automatic_titles SET source_id = ? WHERE conversation_id = ?').run(`${id}:${candidateId}`, freshAgent.conversationId);
        freshAutomatic.source_id = candidateId;
      }
      const title = freshAutomatic?.source_id ? (this.sqlite.prepare('SELECT title FROM manual_conversations WHERE id = ?').get(freshAgent.conversationId) as {title: string}).title : undefined;
      return { conversationId: freshAgent.conversationId, agentId: id, agentName: freshAgent.nameSourceId ? freshAgent.name : undefined, conversationTitle: title };
    })();
  }
  updateModel(id: string, expectedCatalogId: string, catalogId: string, model: string, reasoning?: string): ManualAgent {
    return this.sqlite.transaction(() => {
      const agent = this.agent(id);
      if (agent.catalogId !== expectedCatalogId) return fail('This agent model changed elsewhere. Refresh before applying.', 409);
      const updated = { ...agent, catalogId, model, reasoning };
      this.sqlite.prepare('UPDATE manual_agent_sessions SET record = ? WHERE id = ?').run(JSON.stringify(updated), id);
      return updated;
    })();
  }
  codexDefault(userId: string | undefined, workspaceId: string): CodexPermissionMode | undefined {
    const preference = this.executionStore?.workspacePermission(workspaceId, userId);
    return preference && unifiedPermissionModeToCodexMode(preference);
  }
  updateCodexPermissions(
    id: string,
    mode: unknown,
    expectedMode: unknown,
    _fullAccessConfirmed: unknown,
    options?: { fullAccessConfirmation?: unknown; userId?: string },
  ): ManualAgent {
    return this.sqlite.transaction(() => {
      const agent = this.agent(id);
      if (agent.runtimeType !== 'codex' || !isCodexPermissionMode(mode)) return fail('Invalid Codex permission mode.');
      if ((agent.codexPermissionMode || null) !== expectedMode) return fail('Permission preference changed elsewhere. Refresh before applying.', 409);
      const nextRevision = (typeof agent.policyRevision === 'number' && agent.policyRevision >= 1 ? agent.policyRevision : 1) + 1;
      if (mode === 'full-access') {
        const conversation = this.conversation(agent.conversationId);
        if (
          !options?.userId
          || !isFullAccessConfirmationValid(
            options.fullAccessConfirmation as Partial<FullAccessConfirmationScope> | undefined,
            {
              userId: options.userId,
              workspaceId: conversation.workspaceId,
              sessionId: agent.id,
              runtimeType: 'codex',
              policyRevision: nextRevision,
              scope: 'manual',
            },
          )
        ) {
          return fail('Scoped full_access confirmation is missing or invalid for this user, workspace, session, runtime, revision, and scope.');
        }
      }
      if (options?.userId && this.executionStore) {
        const requestedMode = codexModeToUnifiedPermissionMode(mode);
        this.executionStore.saveWorkspacePermission(this.conversation(agent.conversationId).workspaceId, options.userId, requestedMode);
        this.executionStore.upsertPermissionPreference({
          scopeKey: 'manual-launch:' + id, scopeType: 'manual_agent', userId: options.userId,
          workspaceId: this.conversation(agent.conversationId).workspaceId, sessionId: id,
          runtimeType: 'codex', requestedMode,
          fullAccessConfirmation: mode === 'full-access' ? options.fullAccessConfirmation as FullAccessConfirmationScope : null,
        });
      }
      const updated: ManualAgent = { ...agent, codexPermissionMode: mode, policyRevision: nextRevision };
      this.sqlite.prepare('UPDATE manual_agent_sessions SET record = ? WHERE id = ?').run(JSON.stringify(updated), id);
      return updated;
    })();
  }
  codexLaunchMode(agent: ManualAgent, userId?: string, confirmation?: unknown): CodexPermissionMode {
    const mode = agent.codexPermissionMode ?? 'ask-for-approval';
    if (mode !== 'full-access') return mode;
    if (!userId) return 'ask-for-approval';
    const saved = this.executionStore?.getPermissionPreference('manual-launch:' + agent.id, userId);
    const valid = isFullAccessConfirmationValid(
      (confirmation ?? saved?.fullAccessConfirmation) as Partial<FullAccessConfirmationScope> | undefined,
      {
        userId, workspaceId: this.conversation(agent.conversationId).workspaceId,
        sessionId: agent.id, runtimeType: 'codex', policyRevision: agent.policyRevision ?? 1, scope: 'manual',
      },
    );
    return valid ? mode : 'ask-for-approval';
  }
  saveBatch(agents: ManualAgent[]): ManualAgent[] {
    return this.sqlite.transaction(() => {
      const result: ManualAgent[] = [];
      for (const agent of agents) {
        const existing = this.sqlite.prepare('SELECT record FROM manual_agent_sessions WHERE id = ?').get(agent.id) as {record: string} | undefined;
        if (existing) {
          const saved = JSON.parse(existing.record) as ManualAgent;
          if (saved.conversationId !== agent.conversationId) return fail('Agent identity conflict.', 409);
          result.push(saved); continue;
        }
        const count = this.sqlite.prepare('SELECT COUNT(*) AS n FROM manual_agent_sessions WHERE conversation_id = ?').get(agent.conversationId) as {n: number};
        if (count.n >= 30) return fail('A manual conversation supports up to 30 agents.', 409);
        if (agent.autoName) {
          const names = new Set((this.sqlite.prepare('SELECT record FROM manual_agent_sessions WHERE conversation_id = ?').all(agent.conversationId) as {record: string}[]).map(row => (JSON.parse(row.record) as ManualAgent).name));
          const prefix = manualProviderName(agent.runtimeType);
          let index = 1;
          while (names.has(`${prefix} ${index}`)) index++;
          agent.name = `${prefix} ${index}`;
        }
        this.sqlite.prepare('INSERT INTO manual_agent_sessions (id, conversation_id, record) VALUES (?, ?, ?)').run(agent.id, agent.conversationId, JSON.stringify(agent));
        result.push(agent);
      }
      return result;
    })();
  }
  readAllowedImagePreview(cwd: string | undefined, rawPath: string): { mimeType: string; dataBase64: string } {
    const stripped = normalizeAllowedImageInput(rawPath);
    const realCwd = resolveExistingDirectory(cwd);
    if (!path.isAbsolute(stripped) && !realCwd) return fail('Project is unavailable.', 404);
    const candidate = resolveExistingPreviewRealPath(realCwd, stripped);
    if (!candidate) {
      return fail('Image is unavailable.', 404);
    }

    const allowedRoots = new Set<string>();
    const gitParentRoots = new Set<string>();
    if (realCwd) allowedRoots.add(realCwd);

    try {
      const workspaceRows = this.sqlite.prepare('SELECT path FROM workspaces').all() as Array<{ path: string }>;
      for (const row of workspaceRows) {
        const wsReal = resolveExistingDirectory(row.path);
        if (!wsReal) continue;
        allowedRoots.add(wsReal);
        const parent = path.dirname(wsReal);
        if (parent !== wsReal && fs.existsSync(path.join(parent, '.git'))) {
          const parentReal = resolveExistingDirectory(parent);
          // Only allow files directly at the parent git root so a shared parent .git does not expose sibling directories.
          if (parentReal) gitParentRoots.add(parentReal);
        }
      }
    } catch {
      // Ignore if workspaces table is unavailable in an isolated harness
    }

    const attachmentsRoot = resolveExistingDirectory(path.join(os.tmpdir(), 'atris-agent-attachments'));
    if (attachmentsRoot) allowedRoots.add(attachmentsRoot);

    for (const brainDir of [
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    ]) {
      const realBrainDir = resolveExistingDirectory(brainDir);
      if (realBrainDir) allowedRoots.add(realBrainDir);
    }

    const candidateDir = path.dirname(candidate);
    const matchesDir = (a: string, b: string) => process.platform === 'win32'
      ? a.toLowerCase() === b.toLowerCase()
      : a === b;
    const allowed = Array.from(allowedRoots).some(root => isInsideAllowedRoot(root, candidate))
      || Array.from(gitParentRoots).some(root => matchesDir(candidateDir, root));
    if (!allowed) return fail('Image is outside allowed project directories.', 403);

    const extension = path.extname(candidate).toLowerCase();
    if (!SUPPORTED_IMAGE_EXTENSIONS.has(extension)) {
      return fail('Not a supported image.');
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(candidate);
    } catch {
      return fail('Image is unavailable.', 404);
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > IMAGE_PREVIEW_MAX_BYTES) {
      return fail('Image is unavailable or exceeds 8 MB.');
    }

    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(candidate);
    } catch {
      return fail('Image is unavailable.', 404);
    }
    const mimeType = detectImageMagicMime(buffer);
    if (!mimeType) {
      return fail('Image format is not a supported image.');
    }
    return { mimeType, dataBase64: buffer.toString('base64') };
  }
  readAllowedMarkdownPreview(cwd: string | undefined, rawPath: string): { title: string; path: string; content: string } {
    const stripped = normalizeAllowedMarkdownInput(rawPath);
    const normalizeCmp = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);

    const allowedRoots = new Set<string>();
    const gitParentRoots = new Set<string>();
    const cwdLookup = new Map<string, string>();
    const registerTrustedRoot = (rawDir: string | undefined) => {
      const resolved = resolveExistingDirectory(rawDir);
      if (!resolved) return;
      allowedRoots.add(resolved);
      cwdLookup.set(normalizeCmp(resolved), resolved);
      if (rawDir && rawDir.trim()) {
        cwdLookup.set(normalizeCmp(path.resolve(rawDir.trim())), resolved);
      }
      const parent = path.dirname(resolved);
      if (parent !== resolved && fs.existsSync(path.join(parent, '.git'))) {
        const parentReal = resolveExistingDirectory(parent);
        // Only allow files directly at the parent git root so a shared parent .git does not expose sibling directories.
        if (parentReal) gitParentRoots.add(parentReal);
      }
    };

    try {
      const workspaceRows = this.sqlite.prepare('SELECT path FROM workspaces').all() as Array<{ path: string }>;
      for (const row of workspaceRows) registerTrustedRoot(row.path);
    } catch {
      // Ignore if workspaces table is unavailable in an isolated harness
    }

    try {
      const agentRows = this.sqlite.prepare('SELECT DISTINCT cwd FROM manual_agents').all() as Array<{ cwd: string }>;
      for (const row of agentRows) registerTrustedRoot(row.cwd);
    } catch {
      // Ignore if manual_agents table is unavailable in an isolated harness
    }

    for (const brainDir of [
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    ]) {
      const realBrainDir = resolveExistingDirectory(brainDir);
      if (realBrainDir) allowedRoots.add(realBrainDir);
    }

    const requestedCwdKey = cwd && cwd.trim() ? normalizeCmp(path.resolve(cwd.trim())) : undefined;
    let trustedBaseDir = requestedCwdKey ? cwdLookup.get(requestedCwdKey) : undefined;
    if (!trustedBaseDir && requestedCwdKey) {
      for (const root of allowedRoots) {
        const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
        if (requestedCwdKey.startsWith(normalizeCmp(rootPrefix))) {
          const relSubdir = path.relative(root, path.resolve(cwd!.trim()));
          if (relSubdir && !relSubdir.startsWith('..') && !path.isAbsolute(relSubdir)) {
            const candidateDir = path.resolve(root, relSubdir);
            if (normalizeCmp(candidateDir).startsWith(normalizeCmp(rootPrefix))) {
              trustedBaseDir = candidateDir;
              break;
            }
          }
        }
      }
    }

    if (!path.isAbsolute(stripped) && !trustedBaseDir) return fail('Project is unavailable.', 404);
    const candidate = resolveExistingPreviewRealPath(trustedBaseDir, stripped);
    if (!candidate) {
      return fail('Markdown file is unavailable.', 404);
    }

    let safePath: string | undefined;
    let matchedRootPrefix: string | undefined;
    for (const root of allowedRoots) {
      const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
      const matchesPrefix = candidate.startsWith(rootPrefix)
        || (process.platform === 'win32' && candidate.toLowerCase().startsWith(rootPrefix.toLowerCase()));
      if (!matchesPrefix) continue;
      const rel = path.relative(root, candidate);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const resolvedUnderRoot = path.resolve(root, rel);
      if (
        resolvedUnderRoot.startsWith(rootPrefix)
        || (process.platform === 'win32' && resolvedUnderRoot.toLowerCase().startsWith(rootPrefix.toLowerCase()))
      ) {
        safePath = resolvedUnderRoot;
        matchedRootPrefix = rootPrefix;
        break;
      }
    }
    if (!safePath) {
      for (const root of gitParentRoots) {
        const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
        const baseName = path.basename(candidate);
        if (!baseName || baseName === '.' || baseName === '..') continue;
        const resolvedDirect = path.resolve(root, baseName);
        const matchesDirect = resolvedDirect === candidate
          || (process.platform === 'win32' && resolvedDirect.toLowerCase() === candidate.toLowerCase());
        if (
          matchesDirect
          && (resolvedDirect.startsWith(rootPrefix)
            || (process.platform === 'win32' && resolvedDirect.toLowerCase().startsWith(rootPrefix.toLowerCase())))
        ) {
          safePath = resolvedDirect;
          matchedRootPrefix = rootPrefix;
          break;
        }
      }
    }
    if (!safePath || !matchedRootPrefix) {
      return fail('Markdown file is outside allowed project directories.', 403);
    }
    if (
      !safePath.startsWith(matchedRootPrefix)
      && !(process.platform === 'win32' && safePath.toLowerCase().startsWith(matchedRootPrefix.toLowerCase()))
    ) {
      return fail('Markdown file is outside allowed project directories.', 403);
    }

    const extension = path.extname(safePath).toLowerCase();
    if (!SUPPORTED_MARKDOWN_EXTENSIONS.has(extension)) {
      return fail('Not a supported markdown file.');
    }

    let fd: number;
    try {
      fd = fs.openSync(safePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    } catch {
      return fail('Markdown file is unavailable.', 404);
    }

    let buffer: Buffer;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MARKDOWN_PREVIEW_MAX_BYTES) {
        return fail('Markdown file is unavailable or exceeds 1 MB.');
      }
      buffer = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    if (buffer.length > MARKDOWN_PREVIEW_MAX_BYTES) {
      return fail('Markdown file is unavailable or exceeds 1 MB.');
    }
    if (buffer.includes(0)) {
      return fail('Binary files cannot be previewed as markdown.');
    }
    return { title: path.basename(safePath), path: safePath, content: buffer.toString('utf8') };
  }
}

const IMAGE_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MARKDOWN_PREVIEW_MAX_BYTES = 1024 * 1024;
const SUPPORTED_MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdx']);

function resolveExistingDirectory(dirPath?: string): string | undefined {
  if (!dirPath || !dirPath.trim()) return undefined;
  try {
    const resolved = fs.realpathSync(dirPath.trim());
    return fs.statSync(resolved).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function safeDecodePercentPath(value: string): string {
  if (!value.includes('%')) return value;
  return value.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

function replaceAtrisPlansSegment(value: string): string | undefined {
  let next = value.replace(/([/\\])atris-plans([/\\])/gi, '$1.atris-plans$2');
  next = next.replace(/^atris-plans([/\\])/i, '.atris-plans$1');
  return next !== value ? next : undefined;
}

function resolveExistingPreviewRealPath(baseDir: string | undefined, stripped: string): string | undefined {
  const candidates: string[] = [stripped];
  if (/%[0-9a-fA-F]{2}/.test(stripped)) {
    const decoded = safeDecodePercentPath(stripped);
    if (decoded && decoded !== stripped && !/[\u0000-\u001f\u007f]/.test(decoded)) {
      candidates.push(decoded);
    }
  }
  const expanded = [...candidates];
  for (const item of candidates) {
    const fixed = replaceAtrisPlansSegment(item);
    if (fixed && !expanded.includes(fixed)) {
      expanded.push(fixed);
    }
  }
  for (const attempt of expanded) {
    const candidateInput = path.isAbsolute(attempt)
      ? path.resolve(attempt)
      : (baseDir ? path.resolve(baseDir, attempt) : undefined);
    if (!candidateInput) continue;
    try {
      return fs.realpathSync(candidateInput);
    } catch {
      // Try next fallback candidate
    }
  }
  return undefined;
}

function isInsideAllowedRoot(rootDir: string, candidate: string): boolean {
  const normalizedRoot = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir;
  const normalizedCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = path.relative(normalizedRoot, normalizedCandidate);
  return rel !== '' && !/^\.\.(?:[\\/]|$)/.test(rel) && !path.isAbsolute(rel);
}

function normalizeAllowedImageInput(rawPath: string): string {
  if (!rawPath || rawPath.length > 2048 || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    return fail('Invalid image path.');
  }
  let stripped = rawPath.trim();
  if (/^file:\/\//i.test(stripped)) {
    let afterScheme = stripped.slice(7);
    if (/^localhost\//i.test(afterScheme)) afterScheme = afterScheme.slice(9);
    const withoutLeadingSlashOnDrive = /^\/[a-zA-Z]:/.test(afterScheme) ? afterScheme.slice(1) : afterScheme;
    try {
      stripped = decodeURIComponent(withoutLeadingSlashOnDrive);
    } catch {
      return fail('Invalid image path.');
    }
  }
  stripped = stripped.replace(/(\.(?:png|jpe?g|webp|gif))[?#].*$/i, '$1').trim();
  if (!stripped || /[\u0000-\u001f\u007f]/.test(stripped)) {
    return fail('Invalid image path.');
  }
  return stripped;
}

function normalizeAllowedMarkdownInput(rawPath: string): string {
  if (!rawPath || rawPath.length > 2048 || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    return fail('Invalid markdown path.');
  }
  let stripped = rawPath.trim();
  if (/^file:\/\//i.test(stripped)) {
    let afterScheme = stripped.slice(7);
    if (/^localhost\//i.test(afterScheme)) afterScheme = afterScheme.slice(9);
    const withoutLeadingSlashOnDrive = /^\/[a-zA-Z]:/.test(afterScheme) ? afterScheme.slice(1) : afterScheme;
    try {
      stripped = decodeURIComponent(withoutLeadingSlashOnDrive);
    } catch {
      return fail('Invalid markdown path.');
    }
  }
  stripped = stripped
    .replace(/(\.(?:md|markdown|mdx))[?#].*$/i, '$1')
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .trim();
  if (!stripped || /[\u0000-\u001f\u007f]/.test(stripped)) {
    return fail('Invalid markdown path.');
  }
  return stripped;
}

function detectImageMagicMime(buffer: Buffer): string | undefined {
  if (
    buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 6) {
    const header6 = buffer.subarray(0, 6).toString('ascii');
    if (header6 === 'GIF87a' || header6 === 'GIF89a') return 'image/gif';
  }
  if (
    buffer.length >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return undefined;
}

function transcriptPath(agent: ManualAgent): string | null {
  if (agent.runtimeType !== 'claude_code') return null;
  const root = agent.sharedProfile ? process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') : agent.configDir;
  const projects = path.join(root, 'projects');
  // Directory encoding varies across CLI versions. Search names only, and only for our exact UUID.
  try {
    for (const entry of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const candidate = path.join(projects, entry.name, `${agent.providerSessionId}.jsonl`);
      if (fs.existsSync(candidate) && !fs.lstatSync(candidate).isSymbolicLink()) return candidate;
    }
  } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  return null;
}

function readAgentMessages(agent: ManualAgent, bridge: ManualProviderBridge) {
    if (agent.runtimeType === 'codex' || agent.runtimeType === 'opencode') return { supported: true, ...bridge.read(agent) };
    const bindings = bridge.claudeBindings(agent);
    if (bindings.length) {
      let truncated = bindings.length > 8;
      const messages = bindings.slice(-8).flatMap(binding => { const tail = readTail(binding.transcriptPath); truncated ||= tail.truncated; return parseManualTranscript(tail.source, binding.sessionId).map(message => ({...message, id:`${binding.sessionId}:${message.id}`})); });
      return {supported:true, messages, truncated, bound:true};
    }
    const filename = transcriptPath(agent);
    if (!filename) return { supported: agent.runtimeType === 'claude_code', messages: [], truncated: false, bound: false };
    // Bound I/O and parsing even for very long sessions. The UI labels a partial history.
    const tail = readTail(filename);
    return { supported: true, messages: parseManualTranscript(tail.source, agent.providerSessionId), truncated: tail.truncated, bound: true };
}

function sanitizeLabelParams(
  params: Record<string, string | number> | undefined,
): Record<string, string | number> | undefined {
  if (!params || typeof params !== 'object') return undefined;
  const out: Record<string, string | number> = {};
  let hasEntry = false;
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
      hasEntry = true;
    } else if (typeof v === 'string') {
      const safe = sanitizePublicText(v, 120);
      if (safe !== undefined) {
        out[k] = safe;
        hasEntry = true;
      }
    }
  }
  return hasEntry ? out : undefined;
}

function sanitizeSnapshotSubagent(sub: ManualToolSubagent): ManualToolSubagent {
  const role = sub.role ? sanitizePublicText(sub.role, 80) : undefined;
  const typeName = sub.typeName ? sanitizePublicText(sub.typeName, 80) : undefined;
  const model = sub.model ? sanitizePublicText(sub.model, 80) : undefined;
  const modelId = sub.modelId ? sanitizePublicText(sub.modelId, 120) : undefined;
  const modelDisplayName = sub.modelDisplayName ? sanitizePublicText(sub.modelDisplayName, 80) : undefined;
  const reasoningLevel = sub.reasoningLevel ? sanitizePublicText(sub.reasoningLevel, 40) : undefined;
  return {
    ...(sub.conversationId ? { conversationId: sub.conversationId } : {}),
    ...(role ? { role } : {}),
    ...(typeName ? { typeName } : {}),
    ...(model ? { model } : {}),
    ...(sub.runtimeType ? { runtimeType: sub.runtimeType } : {}),
    ...(modelId ? { modelId } : {}),
    ...(modelDisplayName ? { modelDisplayName } : {}),
    ...(reasoningLevel ? { reasoningLevel } : {}),
    ...(sub.modelSource ? { modelSource: sub.modelSource } : {}),
    ...(sub.origin ? { origin: sub.origin } : {}),
    ...(sub.authority ? { authority: sub.authority } : {}),
    ...(sub.outcome ? { outcome: sub.outcome } : {}),
  };
}

function sanitizeSnapshotArtifact(artifact: ManualToolArtifact): ManualToolArtifact {
  const safePath = sanitizePublicText(artifact.path, 500) || '';
  const safeTitle = sanitizePublicText(artifact.title, 160) || 'artifact.md';
  const safeSummary = artifact.summary ? sanitizePublicText(artifact.summary, 400) : undefined;
  const safeContent = typeof artifact.content === 'string'
    ? (sanitizePublicText(artifact.content, artifact.content.length + 64) ?? '')
    : undefined;
  return {
    path: safePath,
    title: safeTitle,
    ...(safeSummary ? { summary: safeSummary } : {}),
    ...(safeContent !== undefined ? { content: safeContent } : {}),
    ...(artifact.requestFeedback !== undefined ? { requestFeedback: Boolean(artifact.requestFeedback) } : {}),
  };
}

function sanitizeSnapshotQuestion(q: ManualQuestion): ManualQuestion {
  const deliveryError = q.deliveryError ? sanitizePublicText(q.deliveryError, 400) : undefined;
  return {
    id: q.id,
    questions: (q.questions || []).map((entry) => ({
      header: sanitizePublicText(entry.header, 160) ?? '',
      question: sanitizePublicText(entry.question, 2_000) ?? '',
      options: (entry.options || []).map((opt) => {
        const description = opt.description !== undefined
          ? sanitizePublicText(opt.description, 500)
          : undefined;
        return {
          label: sanitizePublicText(opt.label, 240) ?? '',
          ...(description !== undefined ? { description } : {}),
        };
      }),
      ...(entry.multiple !== undefined ? { multiple: Boolean(entry.multiple) } : {}),
      ...(entry.custom !== undefined ? { custom: Boolean(entry.custom) } : {}),
      ...(entry.secret === true ? { secret: true } : {}),
    })),
    ...(deliveryError !== undefined ? { deliveryError } : {}),
    ...(q.nonBlocking === true ? { nonBlocking: true } : {}),
    ...(q.source ? { source: q.source } : {}),
  };
}

export function sanitizeSnapshotSwarm(swarm: ManualSwarmSummary): ManualSwarmSummary {
  const title = swarm.title ? sanitizePublicText(swarm.title, 160) : undefined;
  const goal = swarm.goal
    ? {
        title: sanitizePublicText(swarm.goal.title, 200) ?? '',
        line: sanitizePublicText(swarm.goal.line, 400) ?? '',
      }
    : undefined;
  const threads = swarm.threads?.map((thread) => ({
    ...thread,
    title: sanitizePublicText(thread.title, 200) ?? '',
    ...(thread.goal !== undefined ? { goal: sanitizePublicText(thread.goal, 400) ?? '' } : {}),
    tasks: (thread.tasks || []).map((task) => sanitizePublicText(task, 240) ?? ''),
  }));
  const members = (swarm.members || []).map((member) => {
    const statusMessage = member.statusMessage !== undefined ? sanitizePublicText(member.statusMessage, 240) : undefined;
    const task = member.task !== undefined ? sanitizePublicText(member.task, 400) : undefined;
    const error = member.error !== undefined ? sanitizePublicText(member.error, 400) : undefined;
    const threadTitle = member.threadTitle !== undefined ? sanitizePublicText(member.threadTitle, 200) : undefined;
    return {
      ...member,
      name: sanitizePublicText(member.name, 120) ?? member.name,
      ...(statusMessage !== undefined ? { statusMessage } : {}),
      ...(task !== undefined ? { task } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(threadTitle !== undefined ? { threadTitle } : {}),
    };
  });
  const subagents = (swarm.subagents || []).map((sub) => {
    const task = sub.task !== undefined ? sanitizePublicText(sub.task, 400) : undefined;
    return {
      ...sub,
      role: sanitizePublicText(sub.role, 120) ?? sub.role,
      ...(task !== undefined ? { task } : {}),
    };
  });
  return {
    ...swarm,
    ...(title !== undefined ? { title } : {}),
    ...(goal ? { goal } : {}),
    ...(threads ? { threads } : {}),
    members,
    subagents,
  };
}

function sanitizeBoardMessage(msg: ManualSwarmBoardMessage): ManualSwarmBoardMessage {
  return {
    ...msg,
    agent: sanitizePublicText(msg.agent, 120) ?? 'agent',
    text: sanitizePublicText(msg.text, 8_000) ?? '',
  };
}

export function sanitizeBoardResponse(board: ManualSwarmBoardResponse): ManualSwarmBoardResponse {
  return {
    ...board,
    messages: board.messages.map(sanitizeBoardMessage),
  };
}

function sanitizeSnapshotTool(tool: ManualToolItem): ManualToolItem {
  const fallback = (!tool.toolKind || !tool.labelKey)
    ? normalizeManualTool(tool.name, undefined, tool.summary)
    : undefined;
  const safeName = sanitizePublicText(tool.name, 120) || 'Tool';
  const toolKind = tool.toolKind || fallback?.toolKind;
  const isCommand = toolKind === 'command';
  const isStatusCommand = safeName.toLowerCase() === 'command_status' || tool.labelKey === 'tool.command.status';
  const summary = isCommand
    ? sanitizeCommandSummary(tool.summary, isStatusCommand)
    : (sanitizePublicText(tool.summary, 160) || fallback?.summary || safeName);
  const detail = isCommand ? undefined : sanitizePublicText(tool.detail, 240);
  const output = sanitizePublicText(tool.output, 4000);
  const target = isCommand ? undefined : (sanitizePublicText(tool.target, 120) || fallback?.target);
  const labelKey = isCommand
    ? (isStatusCommand ? 'tool.command.status' : 'tool.command')
    : (tool.labelKey || fallback?.labelKey);
  const labelParams = isCommand ? undefined : sanitizeLabelParams(tool.labelParams ?? fallback?.labelParams);
  const mcpServer = tool.mcpServer ? sanitizePublicText(tool.mcpServer, 80) : undefined;
  const mcpTool = tool.mcpTool ? sanitizePublicText(tool.mcpTool, 120) : undefined;
  const subagent = tool.subagent ? sanitizeSnapshotSubagent(tool.subagent) : undefined;
  const artifact = tool.artifact ? sanitizeSnapshotArtifact(tool.artifact) : undefined;
  return {
    id: tool.id,
    name: safeName,
    summary,
    ...(detail ? { detail } : {}),
    ...(output ? { output } : {}),
    status: tool.status,
    ...(mcpServer ? { mcpServer } : {}),
    ...(mcpTool ? { mcpTool } : {}),
    ...(tool.toolCategory ? { toolCategory: tool.toolCategory } : {}),
    ...(toolKind ? { toolKind } : {}),
    ...(labelKey ? { labelKey } : {}),
    ...(labelParams ? { labelParams } : {}),
    ...(target ? { target } : {}),
    ...(subagent ? { subagent } : {}),
    ...(artifact ? { artifact } : {}),
  };
}

function sanitizeSnapshotMessage(msg: ManualMessage): ManualMessage {
  const thinking = msg.thinking ? sanitizePublicText(msg.thinking) : undefined;
  const tools = msg.tools?.length ? msg.tools.map(sanitizeSnapshotTool) : undefined;
  const safeText = msg.role === 'tool'
    ? (sanitizePublicText(msg.text, 500) ?? '')
    : (sanitizePublicText(msg.text) ?? '');
  const toolName = msg.toolName ? sanitizePublicText(msg.toolName, 120) : undefined;
  const toolUseId = typeof msg.toolUseId === 'string' ? sanitizePublicText(msg.toolUseId, 128) : undefined;
  const model = msg.model ? sanitizePublicText(msg.model, 120) : undefined;
  const question = msg.question ? sanitizeSnapshotQuestion(msg.question) : undefined;
  return {
    id: msg.id,
    role: msg.role,
    text: safeText,
    ...(toolName ? { toolName } : {}),
    ...(toolUseId ? { toolUseId } : {}),
    ...(msg.failed !== undefined ? { failed: msg.failed } : {}),
    ...(question ? { question } : {}),
    ...(thinking ? { thinking } : {}),
    ...(msg.thinkingTokens !== undefined ? { thinkingTokens: msg.thinkingTokens } : {}),
    ...(tools ? { tools } : {}),
    ...(model ? { model } : {}),
  };
}

function applyToolOutcome(tool: ManualToolItem, failed: boolean | undefined): void {
  if (failed === true) {
    tool.status = 'failed';
    if (tool.subagent) tool.subagent = { ...tool.subagent, outcome: 'failed' };
  } else if (failed === false && tool.status === 'running') {
    tool.status = 'completed';
    if (tool.subagent && tool.subagent.outcome === 'running') {
      tool.subagent = { ...tool.subagent, outcome: 'completed' };
    }
  }
}

function cloneToolItem(tool: ManualToolItem): ManualToolItem {
  return {
    ...tool,
    ...(tool.labelParams ? { labelParams: { ...tool.labelParams } } : {}),
    ...(tool.subagent ? { subagent: { ...tool.subagent } } : {}),
    ...(tool.artifact ? { artifact: { ...tool.artifact } } : {}),
  };
}

function foldRoleToolRuns(prefixMessages: ManualMessage[]): ManualMessage[] {
  const folded: ManualMessage[] = [];
  let i = 0;
  while (i < prefixMessages.length) {
    const current = prefixMessages[i];
    if (current.role !== 'tool' || current.question) {
      folded.push({
        ...current,
        ...(current.tools ? { tools: current.tools.map(cloneToolItem) } : {}),
      });
      i += 1;
      continue;
    }

    const run: ManualMessage[] = [];
    while (i < prefixMessages.length && prefixMessages[i].role === 'tool' && !prefixMessages[i].question) {
      run.push(prefixMessages[i]);
      i += 1;
    }

    const prev = folded.at(-1);
    const next = prefixMessages[i];
    const prevTools = prev && prev.role === 'assistant' ? prev.tools : undefined;
    const foldedTools: ManualToolItem[] = [];

    const pushUniqueFoldedTool = (candidate: ManualToolItem) => {
      const inPrev = prevTools?.find((t) => t.id === candidate.id);
      if (inPrev) {
        if (candidate.status === 'failed') applyToolOutcome(inPrev, true);
        else if (candidate.status === 'completed') applyToolOutcome(inPrev, false);
        return;
      }
      const inFolded = foldedTools.find((t) => t.id === candidate.id);
      if (inFolded) {
        if (candidate.status === 'failed') applyToolOutcome(inFolded, true);
        else if (candidate.status === 'completed') applyToolOutcome(inFolded, false);
        return;
      }
      foldedTools.push(candidate);
    };

    for (const toolMsg of run) {
      if (toolMsg.tools && toolMsg.tools.length > 0) {
        for (const existing of toolMsg.tools) {
          const nextStatus: ManualToolItem['status'] = toolMsg.failed === true
            ? 'failed'
            : toolMsg.failed === false
              ? (existing.status === 'failed' ? 'failed' : 'completed')
              : existing.status;
          pushUniqueFoldedTool({
            ...cloneToolItem(existing),
            status: nextStatus,
            ...(existing.subagent
              ? {
                  subagent: {
                    ...existing.subagent,
                    outcome: toolMsg.failed === true
                      ? 'failed'
                      : toolMsg.failed === false && existing.subagent.outcome === 'running'
                        ? 'completed'
                        : existing.subagent.outcome,
                  },
                }
              : {}),
          });
        }
        continue;
      }

      if (toolMsg.toolUseId) {
        const matched = foldedTools.find((t) => t.id === toolMsg.toolUseId)
          || prevTools?.find((t) => t.id === toolMsg.toolUseId);
        if (matched) {
          applyToolOutcome(matched, toolMsg.failed);
          continue;
        }
        const unresolvedStatus: ManualToolItem['status'] = toolMsg.failed === true
          ? 'failed'
          : toolMsg.failed === false
            ? 'completed'
            : 'running';
        // An explicit call ID that is absent from this run must never fall back to mutating the last tool.
        if (toolMsg.toolName) {
          const normalized = normalizeManualTool(toolMsg.toolName);
          pushUniqueFoldedTool({
            id: toolMsg.toolUseId,
            name: toolMsg.toolName,
            summary: normalized.summary,
            toolKind: normalized.toolKind,
            labelKey: normalized.labelKey,
            ...(normalized.labelParams ? { labelParams: normalized.labelParams } : {}),
            ...(normalized.target ? { target: normalized.target } : {}),
            status: unresolvedStatus,
          });
        } else {
          const normalized = normalizeManualTool('Tool');
          pushUniqueFoldedTool({
            id: toolMsg.toolUseId,
            name: 'Tool',
            summary: toolMsg.failed === true ? 'Tool failed' : toolMsg.failed === false ? 'Tool completed' : 'Tool running',
            toolKind: normalized.toolKind,
            labelKey: normalized.labelKey,
            status: unresolvedStatus,
          });
        }
        continue;
      }

      const fallbackStatus: ManualToolItem['status'] = toolMsg.failed === true
        ? 'failed'
        : toolMsg.failed === false
          ? 'completed'
          : 'running';
      if (toolMsg.toolName) {
        const normalized = normalizeManualTool(toolMsg.toolName);
        pushUniqueFoldedTool({
          id: toolMsg.id,
          name: toolMsg.toolName,
          summary: normalized.summary,
          toolKind: normalized.toolKind,
          labelKey: normalized.labelKey,
          ...(normalized.labelParams ? { labelParams: normalized.labelParams } : {}),
          ...(normalized.target ? { target: normalized.target } : {}),
          status: fallbackStatus,
        });
      } else if (foldedTools.length > 0) {
        applyToolOutcome(foldedTools[foldedTools.length - 1], toolMsg.failed);
      } else {
        const normalized = normalizeManualTool('Tool');
        pushUniqueFoldedTool({
          id: toolMsg.id,
          name: 'Tool',
          summary: toolMsg.failed === true ? 'Tool failed' : toolMsg.failed === false ? 'Tool completed' : 'Tool running',
          toolKind: normalized.toolKind,
          labelKey: normalized.labelKey,
          status: fallbackStatus,
        });
      }
    }

    if (!foldedTools.length) continue;

    if (next && next.role === 'assistant') {
      const mergedTools: ManualToolItem[] = [];
      const seenIds = new Set<string>();
      for (const tool of [...foldedTools, ...(next.tools ? next.tools.map(cloneToolItem) : [])]) {
        if (seenIds.has(tool.id)) continue;
        seenIds.add(tool.id);
        mergedTools.push(tool);
      }
      folded.push({
        ...next,
        tools: mergedTools,
      });
      i += 1;
    } else if (prev && prev.role === 'assistant') {
      prev.tools = [...(prev.tools || []), ...foldedTools];
    } else {
      folded.push({
        id: run[0].id,
        role: 'assistant',
        text: '',
        tools: foldedTools,
      });
    }
  }
  return folded;
}

/**
 * Partition folded messages into the exact same visual turns used by the desktop
 * chat renderer (`groupManualMessagesIntoTurns`). Consecutive normal assistant
 * records (thoughts, tool runs, interim steps, and final reply) form ONE turn so
 * pagination counts visual turns rather than individual thought/tool entries and
 * never slices a turn in half across "Show older messages".
 */
export function partitionManualTurnSpans(messages: ManualMessage[]): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let activeStart = -1;
  let activeModel: string | undefined;

  const flush = (end: number) => {
    if (activeStart >= 0) {
      spans.push({ start: activeStart, end });
      activeStart = -1;
      activeModel = undefined;
    }
  };

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role !== 'assistant') {
      flush(i);
      spans.push({ start: i, end: i + 1 });
      continue;
    }
    if (msg.question || msg.failed) {
      flush(i);
      spans.push({ start: i, end: i + 1 });
      continue;
    }
    const nextModel = msg.model?.trim() || undefined;
    if (activeStart >= 0 && activeModel && nextModel && activeModel !== nextModel) {
      flush(i);
    }
    if (activeStart < 0) {
      activeStart = i;
      activeModel = nextModel;
    } else if (!activeModel && nextModel) {
      activeModel = nextModel;
    }
  }
  flush(messages.length);
  return spans;
}

export function sendPaginatedChatSnapshot(
  res: Response,
  metadata: Record<string, unknown>,
  messages: ManualMessage[],
  options: { anchor?: string; older?: boolean; known?: string },
) {
  let lastVisibleIdx = -1;
  for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
    if (messages[idx].role !== 'tool') {
      lastVisibleIdx = idx;
      break;
    }
  }
  const rawRecentTools = lastVisibleIdx >= 0 ? messages.slice(lastVisibleIdx + 1) : messages;
  const prefixMessages = lastVisibleIdx >= 0 ? messages.slice(0, lastVisibleIdx + 1) : [];
  const visible = foldRoleToolRuns(prefixMessages);
  const recentTools = rawRecentTools.map(sanitizeSnapshotMessage);
  const turnSpans = partitionManualTurnSpans(visible);
  const pageSize = 30;
  const tailTurnStart = Math.max(0, turnSpans.length - pageSize);
  // Provider journals can append, backfill, or evict old records between polls.
  // Anchor to an ID and snap to its enclosing visual turn start so a multi-step
  // assistant turn (thoughts + tools + reply) is never split across pages.
  const anchorMsgIndex = options.anchor ? visible.findIndex(message => message.id === options.anchor) : -1;
  const anchorTurnIndex = anchorMsgIndex >= 0
    ? turnSpans.findIndex(span => anchorMsgIndex >= span.start && anchorMsgIndex < span.end)
    : -1;
  const startTurnIndex = anchorTurnIndex < 0
    ? tailTurnStart
    : Math.min(tailTurnStart, Math.max(0, anchorTurnIndex - (options.older ? pageSize : 0)));
  const start = startTurnIndex < turnSpans.length ? turnSpans[startTurnIndex].start : visible.length;
  const memory = createHash('sha256');
  let hasUser = false;
  for (const message of visible) {
    if (message.role !== 'user') continue;
    hasUser = true;
    memory.update(JSON.stringify([message.id, message.text]));
  }
  const rawQuestions = Array.isArray(metadata.questions) ? (metadata.questions as ManualQuestion[]) : undefined;
  const rawSwarm = metadata.swarm as ManualSwarmSummary | undefined;
  const snapshot = {
    ...metadata,
    ...(rawQuestions ? { questions: rawQuestions.map(sanitizeSnapshotQuestion) } : {}),
    ...(rawSwarm ? { swarm: sanitizeSnapshotSwarm(rawSwarm) } : {}),
    messages: visible.slice(start).map(sanitizeSnapshotMessage),
    recentTools,
    hasOlder: startTurnIndex > 0,
    memoryRevision: hasUser ? memory.digest('hex') : undefined,
  };
  const serialized = JSON.stringify(snapshot);
  const revision = createHash('sha256').update(serialized).digest('hex');
  res.set('Cache-Control', 'no-store');
  if (options.known === revision) return res.json({ revision });
  return res.type('json').send(`{"revision":"${revision}",${serialized.slice(1)}`);
}

export function installManualConversations(app: Application, sqlite: Database.Database, runtime: RuntimeHost, dataDir = path.dirname(sqlite.name), live?: LiveProjectChanges, fenced?: (id: string) => boolean, workspaceTrust?: WorkspaceTrustStore): ManualConversationStore {
  const store = new ManualConversationStore(sqlite, dataDir, live, fenced, runtime);
  manualCoordination.setSubagentManager(store.subagents);
  manualCoordination.setParentContextResolver((agentId) => store.resolveParentAuthoritativeContextById(agentId));
  const bridge = new ManualProviderBridge(dataDir);
  const route = (handler: (req: Request, res: Response) => unknown) => (req: Request, res: Response) => {
    Promise.resolve().then(() => handler(req, res)).catch((error) => res.status(error.status || 500).json({ error: error.message || 'Manual session operation failed.' }));
  };
  const idParam = (req: Request, key: string) => required(req.params[key], key);
  const resolveParentAccess = (agent: ManualAgent, userId?: string): { maxAccessMode: 'read-only' | 'workspace-write'; mcpAccess?: string } => {
    const row = sqlite.prepare('SELECT access FROM manual_mcp WHERE conversation_id = ?').get(agent.conversationId) as { access?: string } | undefined;
    const mcpAccess = row?.access;
    const liveCodexMode = store.codexSessions.get(agent.id)?.status?.()?.mode;
    const savedReadOnly = agent.runtimeType !== 'codex' && userId &&
      store.executionStore?.getPermissionPreference('manual:' + agent.id, userId)?.requestedMode === 'read_only';
    const maxAccessMode: 'read-only' | 'workspace-write' = savedReadOnly || mcpAccess === 'read' || agent.codexPermissionMode === 'read-only' || liveCodexMode === 'read-only'
      ? 'read-only'
      : 'workspace-write';
    return { maxAccessMode, mcpAccess };
  };
  const reviewTarget = (req: Request) => {
    const { id, workspaceId } = store.conversation(idParam(req, 'conversationId'));
    return { id, workspaceId, project: store.workspace(workspaceId).path };
  };
  app.get('/api/manual/conversations', route((req, res) => res.json(store.list(required(req.query.workspaceId, 'project')))));
  app.get('/api/manual/conversations/:conversationId/changes', route(async (req, res) => {
    const { id, workspaceId, project } = reviewTarget(req);
    res.json({ workspaceId, ...(live?.list(`manual:${id}`) ?? (store.hasChangeReview(id) ? await store.changeReview.listAsync(id, project, req.query.summary === '1') : await store.projectReview.listForConversation(workspaceId, id, req.query.refresh === '1'))) });
  }));
  app.get('/api/manual/conversations/:conversationId/changes/file', route(async (req, res) => {
    const { id, project, workspaceId } = reviewTarget(req);
    if (live?.get(`manual:${id}`)) return res.json(live.preview(`manual:${id}`, required(req.query.path, 'file path', 2048), required(req.query.revision, 'file revision', 64)));
    if (!store.hasChangeReview(id)) return res.json(await store.projectReview.previewForConversation(workspaceId, id,
      required(req.query.path, 'file path', 2048), req.query.revision === '' || req.query.revision === undefined ? '' : required(req.query.revision, 'file revision', 64)));
    res.json(store.changeReview.preview(id, project, required(req.query.path, 'file path', 2048), required(req.query.revision, 'file revision', 64)));
  }));
  app.post('/api/manual/conversations/:conversationId/changes/resolve', route(async (req, res) => {
    const { id, project, workspaceId } = reviewTarget(req);
    if (live?.get(`manual:${id}`)) {
      if (req.body?.action !== 'undo') return fail('Choose Undo for live project changes.');
      return res.json(live.undo(`manual:${id}`, liveUndoSelection(req.body.files)));
    }
    const { action, files } = req.body || {};
    if (!store.hasChangeReview(id)) {
      if (action !== 'approve' && action !== 'undo') return fail('Choose Approve or Undo for project changes.');
      return res.json(await store.projectReview.resolveForConversation(workspaceId, id, action, liveUndoSelection(files)));
    }
    if (action !== 'apply' && action !== 'discard') return fail('Invalid review action.');
    if (!Array.isArray(files) || !files.length || files.length > 20_000) return fail('Select files to review.');
    const selection = files.map(item => ({ path: required(item?.path, 'file path', 2048), revision: required(item?.revision, 'file revision', 64) }));
    if (new Set(selection.map(item => item.path)).size !== selection.length) return fail('Duplicate file selection.');
    res.json(store.changeReview.resolve(id, project, action, selection));
  }));
  app.post('/api/manual/agents/:id/turn-started', route((req, res) => {
    const id = idParam(req, 'id');
    const paths = Array.isArray(req.body?.paths) ? req.body.paths.filter((p: unknown): p is string => typeof p === 'string').slice(0, 64) : undefined;
    store.markTurnStarted(id, paths);
    res.status(204).end();
  }));
  app.post('/api/manual/image-preview', route((req, res) => res.json(store.readAllowedImagePreview(typeof req.body?.cwd === 'string' ? req.body.cwd : undefined, required(req.body?.path, 'image path', 2048)))));
  app.post('/api/manual/markdown-preview', route((req, res) => res.json(store.readAllowedMarkdownPreview(typeof req.body?.cwd === 'string' ? req.body.cwd : undefined, required(req.body?.path, 'markdown path', 2048)))));
  app.patch('/api/manual/conversations/:conversationId', route((req, res) => {
    res.json(store.rename(idParam(req, 'conversationId'), required(req.body?.title, 'title')));
  }));
  app.delete('/api/manual/conversations/:conversationId', route(async (req, res) => {
    const id = idParam(req, 'conversationId');
    let directWorkspace: string | undefined;
    try {
      const conversation = store.conversation(id);
      if (!store.hasChangeReview(id)) directWorkspace = conversation.workspaceId;
      if (!live?.get(`manual:${id}`) && store.hasChangeReview(id) && (await store.changeReview.listAsync(id, store.workspace(conversation.workspaceId).path)).files.length) {
        return fail('Apply or discard pending files in Changes before deleting this conversation.', 409);
      }
      for (const agent of store.list(conversation.workspaceId).find(item => item.id === id)?.agents || []) {
        manualCoordination.revoke(agent.id);
        void store.codexSessions.get(agent.id)?.close().catch(() => {});
        void store.openCodeSessions.get(agent.id)?.close().catch(() => {});
      }
    } catch (error: any) { if (error.status !== 404) throw error; }
    store.remove(id);
    if (directWorkspace) await store.pauseProjectReview(directWorkspace);
    res.status(204).end();
  }));
  // The desktop closes its native process before removing the app-owned record.
  // Provider transcripts and curated memory are intentionally not deleted here.
  app.delete('/api/manual/agents/:agentId', route(async (req, res) => {
    manualCoordination.revoke(idParam(req, 'agentId'));
    await store.removeAgent(idParam(req, 'agentId'));
    res.status(204).end();
  }));
  app.delete('/api/manual/agents/:agentId/coordination', route((req, res) => {
    const id = idParam(req, 'agentId');
    store.agent(id);
    manualCoordination.revoke(id);
    res.status(204).end();
  }));
  app.post('/api/manual/conversations', route(async (req, res) => {
    const id = required(req.body.id, 'conversation ID');
    if (!/^[a-f0-9-]{36}$/i.test(id)) return fail('Invalid conversation identity.');
    const liveMode = req.body.liveChanges === true;
    const workspaceId = required(req.body.workspaceId, 'project');
    const title = req.body.title === undefined ? undefined : required(req.body.title, 'title');
    if (req.body.mcpMode === 'local' || req.body.mcpMode === 'remote') {
      return res.json(sqlite.transaction(() => {
        const access = req.body.mcpAccess ?? 'read';
        if (!['read','edit','build','delegate'].includes(access)) return fail('Invalid MCP access.');
        const existing = sqlite.prepare('SELECT mode,access FROM manual_conversations LEFT JOIN manual_mcp ON conversation_id=id WHERE id=?').get(id) as {mode:string;access:string} | undefined;
        if (existing && (existing.mode !== req.body.mcpMode || existing.access !== access)) return fail('Conversation identity conflict.', 409);
        const conversation = store.create(workspaceId, title, id);
        if (!existing) sqlite.prepare('INSERT INTO manual_mcp VALUES (?,?,?)').run(id, req.body.mcpMode, access);
        return { ...conversation, mcpMode: req.body.mcpMode };
      })());
    }
    res.json(liveMode || req.body.isolated === true
      ? await store.createWithReview(workspaceId, title, id, liveMode)
      : store.create(workspaceId, title, id));
  }));
  app.post('/api/manual/conversations/:conversationId/agents', route(async (req, res) => {
    if (sqlite.prepare('SELECT 1 FROM manual_mcp WHERE conversation_id=?').get(req.params.conversationId)) return fail('External conversations cannot host terminals.', 409);
    const conversation = store.conversation(idParam(req, 'conversationId'));
    const batch = Array.isArray(req.body.agents);
    const inputs = batch ? req.body.agents : [req.body];
    if (!inputs.length || inputs.length > 30) return fail('Choose between 1 and 30 agents.');
    const ids = new Set<string>();
    const agents: ManualAgent[] = [];
    const codexDefault = store.codexDefault(resolveAuthenticatedUserId(req), conversation.workspaceId);
    for (const input of inputs) {
      if (!input || typeof input !== 'object') return fail('Invalid agent request.');
      const id = required(input.id, 'agent ID');
      if (!/^[a-f0-9-]{36}$/i.test(id) || ids.has(id)) return fail('Invalid or duplicate agent identity.');
      ids.add(id);
      try {
        const existing = store.agent(id);
        if (existing.conversationId !== conversation.id) return fail('Agent identity conflict.', 409);
        agents.push(existing); continue;
      } catch (error: any) { if (error.status !== 404) throw error; }
      const descriptor = await runtime.getModelCatalogService().resolveModelDescriptor(required(input.catalogId, 'model'));
      if (!descriptor || descriptor.availability !== 'available') return fail('Select an available model from Accounts.');
      const profile = await runtime.getAccountProfileManager().getProfileById(descriptor.accountProfileId);
      if (!profile || profile.authStatus !== 'connected') return fail('The selected CLI account is not connected.');
      if (!['claude_code', 'codex', 'opencode', 'antigravity'].includes(profile.runtimeType)) return fail('This provider does not expose a supported interactive CLI yet.');
      const workspace = store.workspace(conversation.workspaceId);
      const cwd = store.hasChangeReview(conversation.id) ? store.changeReview.scope(conversation.id, workspace.path).work : fs.realpathSync(workspace.path);
      agents.push({ id, conversationId: conversation.id, name: input.name === undefined ? manualProviderName(profile.runtimeType) : required(input.name, 'agent name'), autoName: input.name === undefined,
        catalogId: descriptor.catalogId, runtimeType: profile.runtimeType, model: descriptor.runtimeModelId,
        ...(profile.runtimeType === 'codex' && codexDefault ? { codexPermissionMode: codexDefault } : {}),
        reasoning: resolveReasoning(input.reasoning, descriptor),
        accountProfileId: profile.id, providerSessionId: randomUUID(), cwd, configDir: profile.configDir,
        sharedProfile: profile.profileMode === 'shared_cli', createdAt: new Date().toISOString() });
    }
    const saved = store.saveBatch(agents);
    const userId = resolveAuthenticatedUserId(req);
    const inherited = store.executionStore?.workspacePermission(conversation.workspaceId, userId);
    if (userId && inherited && store.executionStore) {
      for (const agent of saved) {
        if (agent.runtimeType === 'codex') continue;
        const scopeKey = 'manual:' + agent.id;
        if (store.executionStore.getPermissionPreference(scopeKey, userId)) continue;
        store.executionStore.upsertPermissionPreference({scopeKey,scopeType:'manual_agent',userId,
          workspaceId:conversation.workspaceId,sessionId:agent.id,runtimeType:agent.runtimeType,
          requestedMode:inherited,fullAccessConfirmation:null});
      }
    }
    store.activateChanges(conversation.id);
    res.json(batch ? saved : saved[0]);
  }));
  app.post('/api/manual/agents/:id/launch', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const conversation = store.conversation(agent.conversationId);
    const workspace = store.workspace(conversation.workspaceId);
    if (store.hasChangeReview(agent.conversationId)) {
      const scope = store.changeReview.scope(conversation.id, workspace.path);
      if (agent.cwd !== scope.work || fs.realpathSync(agent.cwd) !== scope.work) return fail('The isolated conversation directory has moved.', 409);
    } else if (agent.cwd !== fs.realpathSync(workspace.path)) return fail('The registered conversation directory has moved.', 409);
    const profile = await runtime.getAccountProfileManager().getProfileById(agent.accountProfileId);
    if (!profile || profile.authStatus !== 'connected') return fail('Reconnect the CLI account before opening this agent.');
    const adapter = runtime.getAdapter(agent.runtimeType);
    if (!adapter) return fail('CLI adapter is unavailable.');
    const installation = await adapter.discoverInstallation(profile.id);
    if (!installation.installed || !installation.path) return fail('CLI executable could not be found.');
    if (!fs.statSync(agent.cwd).isDirectory()) return fail('Project directory is unavailable.');
    if (!store.hasChangeReview(agent.conversationId)) await store.projectReview.prepareLaunch(workspace.id).catch(() => {});
    if (fenced?.(workspace.id)) return fail('Workspace deletion is in progress.', 409);
    const env: Record<string, string> = {};
    let codexRuntimeId: string | undefined;
    let launchCwd = agent.cwd;
    if (!agent.sharedProfile) {
      if (agent.runtimeType === 'claude_code') env.CLAUDE_CONFIG_DIR = agent.configDir;
      if (agent.runtimeType === 'codex') env.CODEX_HOME = agent.configDir;
      if (agent.runtimeType === 'opencode') { env.XDG_DATA_HOME = path.join(agent.configDir, 'data'); env.XDG_CONFIG_HOME = path.join(agent.configDir, 'config'); }
    }
    let args = agent.runtimeType === 'claude_code'
      ? bridge.prepareClaude(agent, Boolean(transcriptPath(agent)))
      : ['--model', agent.model];
    // The active-route sentinel is app metadata, not a CLI model name. Never resume
    // the globally latest conversation: manual agents must remain independent.
    if (agent.runtimeType === 'antigravity') {
      // Older active-route records may contain a reasoning preference that the
      // CLI never applied. Concrete catalog routes encode their own reasoning.
      const agyAdapter = adapter as AntigravityAdapter;
      const selection = await agyAdapter.resolveModelCliRoute(agent.model,
        agent.model === 'antigravity-active-route' ? undefined : agent.reasoning);
      args = [...selection.args];
      if (workspaceTrust?.isTrusted(workspace.id, 'antigravity', agent.cwd).trusted) {
        if (!agyAdapter.supportsSettingsFlag?.(profile.id)) {
          await agyAdapter.probeCapabilities(profile.id).catch(() => undefined);
        }
        if (agyAdapter.supportsSettingsFlag?.(profile.id)) {
          args.push('--settings', JSON.stringify({ trustedWorkspaces: [canonicalizeTrustPath(agent.cwd)] }));
        }
      }
    }
    if (agent.runtimeType === 'codex') {
      await verifyManualCodexCompatibility(installation.path);
      if (store.codexSessions.get(agent.id)) return fail('A Codex terminal is already open or starting for this agent.', 409);
      const authenticatedUserId = resolveAuthenticatedUserId(req);
      const currentPolicyRevision = typeof agent.policyRevision === 'number' && agent.policyRevision >= 1 ? agent.policyRevision : 1;
      const launchMode = store.codexLaunchMode(agent, authenticatedUserId, req.body?.fullAccessConfirmation);
      const launchAgent = { ...agent, codexPermissionMode: launchMode };
      args = bridge.prepareCodex(launchAgent, true);
      const { maxAccessMode, mcpAccess } = resolveParentAccess(launchAgent);
      const effectivePolicyRevision = typeof launchAgent.policyRevision === 'number' && launchAgent.policyRevision >= 1
        ? launchAgent.policyRevision
        : currentPolicyRevision;
      const coordination = manualCoordination.isConfigured()
        ? manualCoordination.issue({
            ...launchAgent,
            workspaceId: conversation.workspaceId,
            policyRevision: effectivePolicyRevision,
            maxAccessMode,
            permissionMode: codexModeToUnifiedPermissionMode(launchMode),
            mcpAccess,
          })
        : undefined;
      let endpoint: Awaited<ReturnType<typeof store.codexSessions.create>>;
      try {
        endpoint = await store.codexSessions.create(agent.id, {
          executable: installation.path,
          cwd: agent.cwd,
          env,
          model: agent.model,
          reasoning: agent.reasoning,
          coordination,
          playwright: configuredPlaywrightCommand(sqlite),
          chromeDevTools: configuredChromeDevToolsCommand(sqlite),
          onClosed: () => { if (coordination) manualCoordination.revokeToken(coordination.token); },
          mode: launchMode,
          ...(authenticatedUserId ? { userId: authenticatedUserId } : {}),
          workspaceId: conversation.workspaceId,
          sessionId: agent.id,
          policyRevision: effectivePolicyRevision,
          scope: 'manual',
          onThread: (threadId, filename) => bridge.bindCodexRuntime(launchAgent, threadId, filename),
        } as Parameters<typeof store.codexSessions.create>[1]);
      } catch (error) { if (coordination) manualCoordination.revokeToken(coordination.token); throw error; }
      args.push('--remote', endpoint.url, '--remote-auth-token-env', 'ATRIS_CODEX_REMOTE_TOKEN', '--cd', agent.cwd);
      if (workspaceTrust?.isTrusted(workspace.id, 'codex', agent.cwd).trusted) {
        args.push('-c', `projects.${JSON.stringify(canonicalizeTrustPath(agent.cwd))}.trust_level="trusted"`);
      }
      env.ATRIS_CODEX_REMOTE_TOKEN = endpoint.token;
      codexRuntimeId = endpoint.runtimeId;
    }
    if (agent.runtimeType === 'opencode') {
      if (isOpenCodeV2(installation.version)) {
        if (store.openCodeSessions.get(agent.id)) return fail('An OpenCode terminal is already open or starting for this agent.', 409);
        const userId = resolveAuthenticatedUserId(req);
        const { maxAccessMode, mcpAccess } = resolveParentAccess(agent, userId);
        const policyRevision = typeof agent.policyRevision === 'number' && agent.policyRevision >= 1 ? agent.policyRevision : 1;
        const persistedPref = userId ? store.executionStore?.getPermissionPreference('manual:' + agent.id, userId) : null;
        const requestedPermissionMode = store.resolveAgentPermissionMode(agent, conversation.workspaceId, userId);
        const translatedOpenCode = translatePermissionForRuntime({
          runtimeType: 'opencode',
          transport: 'http-session',
          role: 'builder',
          permissionMode: requestedPermissionMode,
          accessMode: maxAccessMode,
          userId: userId ?? undefined,
          workspaceId: conversation.workspaceId,
          sessionId: agent.id,
          policyRevision,
          scope: 'manual',
          fullAccessConfirmation: persistedPref?.fullAccessConfirmation ?? undefined,
          ...(userId
            ? {
                expectedFullAccessScope: {
                  userId,
                  workspaceId: conversation.workspaceId,
                  sessionId: agent.id,
                  runtimeType: 'opencode',
                  policyRevision,
                  scope: 'manual',
                },
              }
            : {}),
        });
        const effectiveOpenCodeMode = translatedOpenCode.effectivePolicy.effectiveMode;
        // P1-05: For manual OpenCode v2 under auto_safe, keep edit & bash at 'ask' in OPENCODE_CONFIG_CONTENT
        // so runtime permission.asked events still pass through isSafeAutoApprovePermission (auto-approving safe
        // workspace file actions while holding shell commands & sensitive files for explicit user approval).
        const manualV2PermissionConfig: OpenCodePermissionRuleMap | undefined =
          effectiveOpenCodeMode === 'auto_safe'
            ? {
                read: {
                  '*': 'allow',
                  '.env': 'deny',
                  '.env.*': 'deny',
                  '*.env': 'deny',
                  '*.pem': 'deny',
                  '*.key': 'deny',
                  '*.p12': 'deny',
                  '*.pfx': 'deny',
                  '**/secrets/**': 'deny',
                  '**/.ssh/**': 'deny',
                  '**/.aws/**': 'deny',
                  '**/.git/config': 'deny',
                  '**/.git/hooks/**': 'deny',
                  '**/.npmrc': 'deny',
                  '**/.pypirc': 'deny',
                  '**/.netrc': 'deny',
                  '**/id_rsa*': 'deny',
                  '**/authorized_keys': 'deny',
                },
                glob: 'allow',
                grep: 'allow',
                list: 'allow',
                edit: 'ask',
                write: 'ask',
                patch: 'ask',
                multiedit: 'ask',
                bash: 'ask',
                webfetch: 'ask',
                external_directory: 'deny',
                doom_loop: 'deny',
              }
            : translatedOpenCode.openCode?.configPermission;
        const grant = manualCoordination.isConfigured()
          ? manualCoordination.issue({
              ...agent,
              workspaceId: conversation.workspaceId,
              policyRevision,
              maxAccessMode: effectiveOpenCodeMode === 'read_only' ? 'read-only' : maxAccessMode,
              permissionMode: effectiveOpenCodeMode,
              mcpAccess,
            })
          : undefined;
        let endpoint: Awaited<ReturnType<typeof store.openCodeSessions.create>>;
        try {
          endpoint = await store.openCodeSessions.create(agent.id, {
            agentId: agent.id,
            dataDir,
            executable: installation.path,
            cwd: agent.cwd,
            env,
            model: agent.model,
            reasoning: agent.reasoning,
            coordination: grant ? { endpoint: grant.endpoint, script: grant.script, token: grant.token } : undefined,
            extraMcpServers: configuredBrowserMcpServers(sqlite),
            permissionConfig: manualV2PermissionConfig,
            agentMode: translatedOpenCode.openCode?.agent,
            onClosed: () => { if (grant) manualCoordination.revokeToken(grant.token); },
          });
        } catch (error) {
          if (grant) manualCoordination.revokeToken(grant.token);
          throw error;
        }
        if (effectiveOpenCodeMode === 'auto_safe' || effectiveOpenCodeMode === 'full_access') {
          try {
            store.openCodeSessions.get(agent.id)?.setAutoApprove(true);
          } catch (error) {
            await store.openCodeSessions.get(agent.id)?.close().catch(() => {});
            if (grant) manualCoordination.revokeToken(grant.token);
            throw error;
          }
        }
        res.json({
          id: agent.id,
          runtimeType: agent.runtimeType,
          executable: installation.path,
          args: ['--server', endpoint.url, '--session', endpoint.sessionId],
          cwd: launchCwd,
          env: { ...env, OPENCODE_PASSWORD: endpoint.password },
          openCodeRuntimeId: endpoint.runtimeId,
        });
        return;
      }
      const prepared = bridge.prepareOpenCode(agent, installation.version); args = prepared.args; Object.assign(env, prepared.env);
    }
    const { maxAccessMode: defaultMaxAccessMode, mcpAccess: defaultMcpAccess } = resolveParentAccess(agent, resolveAuthenticatedUserId(req));
    const defaultPolicyRevision = typeof agent.policyRevision === 'number' && agent.policyRevision >= 1 ? agent.policyRevision : 1;
    const defaultUserId = resolveAuthenticatedUserId(req);
    const rawDefaultPermission = store.resolveAgentPermissionMode(agent, conversation.workspaceId, defaultUserId);
    const safeDefaultPermission: UnifiedPermissionMode =
      defaultMaxAccessMode === 'read-only'
        ? 'read_only'
        : rawDefaultPermission === 'full_access'
          ? 'supervised'
          : rawDefaultPermission;
    const grant = agent.runtimeType !== 'codex' && manualCoordination.isConfigured()
      ? manualCoordination.issue({
          ...agent,
          workspaceId: conversation.workspaceId,
          policyRevision: defaultPolicyRevision,
          maxAccessMode: defaultMaxAccessMode,
          permissionMode: safeDefaultPermission,
          mcpAccess: defaultMcpAccess,
        })
      : undefined;
    try {
      const browserServers = agent.runtimeType !== 'codex' ? configuredBrowserMcpServers(sqlite) : undefined;
      const coordination = grant ? prepareManualCoordination(agent, dataDir, grant, installation.version, browserServers) : undefined;
      if (agent.runtimeType === 'antigravity') args.push(...new ManualAntigravityBridge(dataDir).prepare(agent));
      if (coordination) {
        args.push(...coordination.args); Object.assign(env, coordination.env); launchCwd = coordination.cwd || launchCwd;
      }
    } catch (error) { if (grant) manualCoordination.revokeToken(grant.token); throw error; }
    res.json({ id: agent.id, runtimeType: agent.runtimeType, executable: installation.path, args, cwd: launchCwd, env, ...(codexRuntimeId ? {codexRuntimeId} : {}) });
  }));
  app.get('/api/manual/agents/:id/messages', route((req, res) => {
    const id = idParam(req, 'id');
    if (req.query.view !== 'chat') return res.json(store.readMessages(id));

    const { anchor, older, known } = req.query;
    if ((anchor !== undefined && (typeof anchor !== 'string' || !anchor || anchor.length > 2048))
      || (older !== undefined && (older !== '1' || !anchor))
      || (known !== undefined && (typeof known !== 'string' || !/^[\da-f]{64}$/.test(known)))) {
      return fail('Invalid chat history request.');
    }

    const agent = store.agent(id);
    const { messages: rawMessages, inbox, ...metadata } = store.readMessages(id);
    const nativeSwarm = agent.runtimeType === 'antigravity'
      ? new ManualAntigravityBridge(dataDir).readSwarmState(agent)
      : undefined;
    const managedSwarm = store.subagents.readSwarmState(agent);
    const rawSwarm = mergeSwarmSummaries(nativeSwarm, managedSwarm);
    let swarm: ManualSwarmSummary | undefined = rawSwarm;
    if (rawSwarm) {
      const dismissedIds = store.subagents.getDismissedSubagentIds(agent.id);
      const reactivatedIds: string[] = [];
      const isMemberActive = (m: ManualSwarmSummary['members'][number]) =>
        m.state === 'working' || m.outcome === 'running';
      const isSubagentActive = (s: ManualSwarmSummary['subagents'][number]) =>
        s.outcome === 'running' || (!s.outcome && s.state === 'alive');
      const dismissedMemberNames = new Set<string>();
      const members = (rawSwarm.members || []).filter((member) => {
        if (member.role === 'coordinator') return true;
        const memberId = (member.conversationId || member.name || '').trim().toLowerCase();
        if (isMemberActive(member)) {
          if (memberId && dismissedIds.has(memberId)) reactivatedIds.push(memberId);
          return true;
        }
        const keep = !memberId || !dismissedIds.has(memberId);
        if (!keep && member.name) dismissedMemberNames.add(member.name);
        return keep;
      });
      const subagents = (rawSwarm.subagents || []).filter((sub) => {
        const subId = (sub.conversationId || sub.role || '').trim().toLowerCase();
        if (isSubagentActive(sub)) {
          if (subId && dismissedIds.has(subId)) reactivatedIds.push(subId);
          return true;
        }
        return !subId || !dismissedIds.has(subId);
      });
      if (reactivatedIds.length) {
        store.subagents.unDismissSubagentIds(agent.id, reactivatedIds);
      }
      const threads = dismissedMemberNames.size > 0
        ? rawSwarm.threads
            ?.map((thread) => ({
              ...thread,
              tasks: thread.tasks.filter((taskName) => !dismissedMemberNames.has(taskName)),
            }))
            .filter((thread) => thread.tasks.length > 0)
        : rawSwarm.threads;
      const hasWorkers = members.some((m) => m.role !== 'coordinator');
      const hasSubagents = subagents.length > 0;
      const hasBoard = (rawSwarm.totalBoardCount ?? 0) > 0;
      if (!hasWorkers && !hasSubagents && !hasBoard) {
        swarm = undefined;
      } else {
        swarm = {
          ...rawSwarm,
          ...(threads && threads.length ? { threads } : { threads: undefined }),
          members,
          subagents,
        };
      }
    }
    const dismissedBgIds = store.subagents.getDismissedBackgroundTaskIds(agent.id);
    const backgroundTasks = agent.runtimeType === 'antigravity'
      ? new ManualAntigravityBridge(dataDir).readBackgroundTasks(agent).filter(t => !dismissedBgIds.has(t.id.trim().toLowerCase()))
      : [];
    // Attach inline subagent cards for any managed cross-CLI subagents not already
    // represented by a parsed tool call in the transcript (e.g. Codex/Claude/OpenCode).
    const messages = attachManagedWorkers(rawMessages, store.subagents.buildSubagentToolItems(agent.id));
    const steerCapabilities = agent.runtimeType === 'opencode' && store.openCodeSessions.get(id)
      ? { mode: 'opencode_v2_inbox' as const }
      : agent.runtimeType === 'antigravity'
        ? { mode: 'antigravity_alt_m' as const, queuedMessagesSetting: readAntigravityQueuedMessagesSetting() }
        : { mode: 'none' as const };
    return sendPaginatedChatSnapshot(
      res,
      {
        ...metadata,
        ...(inbox ? { inbox } : {}),
        steerCapabilities,
        ...(swarm ? { swarm } : {}),
        ...(backgroundTasks.length ? { backgroundTasks } : {}),
      },
      messages,
      {
        anchor: anchor as string | undefined,
        older: older === '1',
        known: known as string | undefined,
      },
    );
  }));
  app.get('/api/manual/agents/:id/swarm/board', route((req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const rawBefore = req.query.beforeSeq;
    const rawLimit = req.query.limit;
    let beforeSeq: number | undefined;
    if (rawBefore !== undefined) {
      beforeSeq = Number(rawBefore);
      if (!Number.isInteger(beforeSeq) || beforeSeq < 0) return fail('Invalid beforeSeq parameter.');
    }
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      limit = Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return fail('Invalid limit parameter.');
    }
    res.set('Cache-Control', 'no-store');
    const nativeBoard = agent.runtimeType === 'antigravity'
      ? new ManualAntigravityBridge(dataDir).readSwarmBoard(agent, { limit: 200 })
      : { messages: [], totalCount: 0, hasMore: false };
    const managedBoard = store.subagents.readSwarmBoard(agent.id, { limit: 200 });
    if (!nativeBoard.messages.length) {
      return res.json(sanitizeBoardResponse(store.subagents.readSwarmBoard(agent.id, { beforeSeq, limit })));
    }
    if (!managedBoard.messages.length) {
      return res.json(sanitizeBoardResponse(new ManualAntigravityBridge(dataDir).readSwarmBoard(agent, { beforeSeq, limit })));
    }
    const tagged = [
      ...nativeBoard.messages.map((msg) => ({
        msg: { ...msg, id: msg.id || `native:${msg.seq}`, source: 'native' as const },
        timeMs: parseBoardTimestampMs(msg.time),
        sourceOrder: 0,
        origSeq: msg.seq,
      })),
      ...managedBoard.messages.map((msg) => ({
        msg: { ...msg, id: msg.id || `managed:${msg.seq}`, source: 'managed' as const },
        timeMs: parseBoardTimestampMs(msg.time),
        sourceOrder: 1,
        origSeq: msg.seq,
      })),
    ];
    tagged.sort((a, b) => {
      if (a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
      if (a.sourceOrder !== b.sourceOrder) return a.sourceOrder - b.sourceOrder;
      return a.origSeq - b.origSeq;
    });
    const combined = tagged.map((entry, idx) => ({ ...entry.msg, seq: idx + 1 }));
    const effectiveLimit = Math.min(200, Math.max(1, Math.floor(limit ?? 50)));
    const filtered = beforeSeq !== undefined ? combined.filter((msg) => msg.seq < beforeSeq!) : combined;
    const page = filtered.slice(-effectiveLimit);
    res.json(sanitizeBoardResponse({
      messages: page,
      totalCount: nativeBoard.totalCount + managedBoard.totalCount,
      hasMore: filtered.length > page.length || nativeBoard.hasMore || managedBoard.hasMore,
      ...(page.length ? { oldestSeq: page[0].seq } : {}),
      ...(combined.length ? { latestSeq: combined[combined.length - 1].seq } : {}),
    }));
  }));
  app.get('/api/manual/agents/:id/subagents/questions', route((req,res)=>{
    const agent=store.agent(idParam(req,'id'));
    res.set('Cache-Control','no-store');
    res.json({questions:store.subagents.exchange.questions(agent.id,true)});
  }));
  app.post('/api/manual/agents/:id/subagents/questions/:questionId', route(async(req,res)=>{
    const agent=store.agent(idParam(req,'id'));
    res.json(await store.subagents.exchange.answer(agent.id,idParam(req,'questionId'),req.body?.answers,true));
  }));
  app.get('/api/manual/agents/:id/subagents/approvals', route((req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    res.set('Cache-Control', 'no-store');
    res.json({
      parentAgentId: agent.id,
      approvals: store.subagents.listPendingApprovals(agent.id).map(sanitizeWorkerApproval),
    });
  }));
  app.post('/api/manual/agents/:id/subagents/approvals/:approvalId/decide', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const conversation = store.conversation(agent.conversationId);
    const approvalId = idParam(req, 'approvalId');
    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
      ? (req.body as Record<string, unknown>)
      : {};
    const decision = body.decision;
    if (decision !== 'approved' && decision !== 'rejected') {
      return fail("Approval decision must be 'approved' or 'rejected'.", 400);
    }
    const rawBinding = (body.expectedBinding && typeof body.expectedBinding === 'object' && !Array.isArray(body.expectedBinding)
      ? body.expectedBinding
      : body.binding && typeof body.binding === 'object' && !Array.isArray(body.binding)
        ? body.binding
        : body) as Partial<WorkerApprovalDecisionBinding>;
    if (rawBinding.workspaceId !== undefined && rawBinding.workspaceId !== conversation.workspaceId) {
      throw Object.assign(new Error('Approval workspace binding mismatch.'), { status: 409, code: 'APPROVAL_BINDING_MISMATCH' });
    }
    if (rawBinding.parentAgentId !== undefined && rawBinding.parentAgentId !== agent.id) {
      throw Object.assign(new Error('Approval parentAgentId binding mismatch.'), { status: 409, code: 'APPROVAL_BINDING_MISMATCH' });
    }
    if (rawBinding.approvalId !== undefined && rawBinding.approvalId !== approvalId) {
      throw Object.assign(new Error('Approval ID binding mismatch.'), { status: 409, code: 'APPROVAL_BINDING_MISMATCH' });
    }
    const decided = await store.subagents.decideWorkerApproval(agent.id, approvalId, decision, rawBinding);
    res.json(sanitizeWorkerApproval(decided));
  }));
  app.post('/api/manual/agents/:id/subagents/:subagentId/messages', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const conversation = store.conversation(agent.conversationId);
    const subagentId = idParam(req, 'subagentId');
    const content = required(req.body?.content, 'message content', 20_000);
    const { maxAccessMode } = resolveParentAccess(agent, resolveAuthenticatedUserId(req));
    const result = await store.subagents.sendUserMessage(
      {
        agentId: agent.id,
        cwd: agent.cwd,
        name: agent.name,
        runtimeType: agent.runtimeType,
        model: agent.model,
        maxAccessMode,
        workspaceId: conversation.workspaceId,
        policyRevision: typeof agent.policyRevision === 'number' && agent.policyRevision >= 1 ? agent.policyRevision : 1,
      },
      subagentId,
      content,
    );
    res.json(result);
  }));
  app.post('/api/manual/agents/:id/subagents/cleanup', route((req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    let dismissNativeIds: string[] = [];
    if (Array.isArray(req.body?.ids)) {
      dismissNativeIds = req.body.ids
        .filter((value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 256)
        .map((value: string) => value.trim());
    } else if (agent.runtimeType === 'antigravity') {
      const nativeSwarm = new ManualAntigravityBridge(dataDir).readSwarmState(agent);
      if (nativeSwarm) {
        const collected = new Set<string>();
        for (const m of nativeSwarm.members || []) {
          if (m.role === 'coordinator') continue;
          if (m.state === 'working' || m.outcome === 'running') continue;
          const mid = m.conversationId || m.name;
          if (mid) collected.add(mid);
        }
        for (const s of nativeSwarm.subagents || []) {
          if (s.outcome === 'running' || (!s.outcome && s.state === 'alive')) continue;
          const sid = s.conversationId || s.role;
          if (sid) collected.add(sid);
        }
        dismissNativeIds = Array.from(collected);
      }
    }
    const result = store.subagents.cleanup(agent.id, { includeArchived: true, dismissNativeIds });
    res.json(result);
  }));
  app.post('/api/manual/agents/:id/background-tasks/stop-all', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const tasks = agent.runtimeType === 'antigravity'
      ? new ManualAntigravityBridge(dataDir).readBackgroundTasks(agent)
      : [];
    const stopped: string[] = [];
    const killedPids = new Set<number>();
    const bridge = agent.runtimeType === 'antigravity' ? new ManualAntigravityBridge(dataDir) : undefined;
    for (const task of tasks) {
      const resolved = bridge?.resolveBackgroundTaskCommand(agent, task.id);
      const killResult = await stopWorkspaceBackgroundProcess({
        cwd: agent.cwd,
        commandLine: resolved?.commandLine ?? task.command,
        summary: resolved?.summary ?? task.summary,
      });
      for (const pid of killResult.killedPids) killedPids.add(pid);
      store.subagents.dismissBackgroundTask(agent.id, task.id);
      stopped.push(task.id);
    }
    res.json({ stopped, killedPids: Array.from(killedPids) });
  }));
  const stopSingleBackgroundTask = async (agent: ManualAgent, taskId: string) => {
    const resolved = agent.runtimeType === 'antigravity'
      ? new ManualAntigravityBridge(dataDir).resolveBackgroundTaskCommand(agent, taskId)
      : undefined;
    const { killedPids } = await stopWorkspaceBackgroundProcess({
      cwd: agent.cwd,
      commandLine: resolved?.commandLine,
      summary: resolved?.summary,
    });
    store.subagents.dismissBackgroundTask(agent.id, taskId);
    return { stopped: true, taskId, killedPids };
  };
  app.post('/api/manual/agents/:id/background-tasks/stop', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const taskId = required(req.body?.taskId, 'taskId', 256);
    res.json(await stopSingleBackgroundTask(agent, taskId));
  }));
  app.post('/api/manual/agents/:id/background-tasks/:taskId/stop', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const taskId = required(req.params.taskId, 'taskId', 256);
    res.json(await stopSingleBackgroundTask(agent, taskId));
  }));
  app.post('/api/manual/agents/:id/subagents/:subagentId/stop', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const subagentId = idParam(req, 'subagentId');
    const reason = req.body?.reason === undefined ? undefined : required(req.body.reason, 'stop reason', 500);
    if (req.body?.archive === true) return res.json(store.subagents.archiveSubagent(agent.id,subagentId));
    const result = await store.subagents.stopSubagent(agent.id, subagentId, reason);
    res.json(result);
  }));
  app.get('/api/manual/agents/:id/subagents/:conversationId/messages', route((req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const { anchor, older, known } = req.query;
    if ((anchor !== undefined && (typeof anchor !== 'string' || !anchor || anchor.length > 2048))
      || (older !== undefined && (older !== '1' || !anchor))
      || (known !== undefined && (typeof known !== 'string' || !/^[\da-f]{64}$/.test(known)))) {
      return fail('Invalid chat history request.');
    }
    const childId = idParam(req, 'conversationId');
    const managedTranscript = store.subagents.readSubagentTranscript(agent.id, childId);
    if (managedTranscript) {
      const { messages, ...metadata } = managedTranscript;
      return sendPaginatedChatSnapshot(res, { supported: true, ...metadata }, messages, {
        anchor: anchor as string | undefined,
        older: older === '1',
        known: known as string | undefined,
      });
    }
    if (agent.runtimeType !== 'antigravity') {
      return fail('Subagent conversation was not found in this agent.', 404);
    }
    const { messages, ...metadata } = new ManualAntigravityBridge(dataDir).readSubagentTranscript(agent, childId);
    return sendPaginatedChatSnapshot(res, { supported: true, ...metadata }, messages, {
      anchor: anchor as string | undefined,
      older: older === '1',
      known: known as string | undefined,
    });
  }));
  app.patch('/api/manual/agents/:id/permissions', route((req, res) => {
    const authenticatedUserId = resolveAuthenticatedUserId(req);
    const updated = store.updateCodexPermissions(
      idParam(req, 'id'),
      req.body?.mode,
      req.body?.expectedMode,
      req.body?.fullAccessConfirmed,
      {
        ...(req.body?.fullAccessConfirmation !== undefined ? { fullAccessConfirmation: req.body.fullAccessConfirmation } : {}),
        ...(authenticatedUserId ? { userId: authenticatedUserId } : {}),
      },
    );
    const conversation = store.conversation(updated.conversationId);
    manualCoordination.updateAgentPolicyContext(updated.id, {
      maxAccessMode: resolveParentAccess(updated).maxAccessMode,
      workspaceId: conversation.workspaceId,
      policyRevision: updated.policyRevision ?? 1,
      permissionMode: codexModeToUnifiedPermissionMode(updated.codexPermissionMode || 'ask-for-approval'),
    });
    res.json(updated);
  }));
  app.get('/api/manual/agents/:id/permissions/live', route((req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    if (agent.runtimeType !== 'codex') return fail('This agent does not use Codex.');
    res.json(store.codexSessions.get(agent.id)?.status() || {available:false, reason:store.codexSessions.failure(agent.id) || 'Reopen this agent once to enable live permissions.'});
  }));
  app.post('/api/manual/agents/:id/permissions/live', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    if (agent.runtimeType !== 'codex') return fail('This agent does not use Codex.');
    if ((agent.codexPermissionMode || null) !== req.body?.expectedMode) return fail('Permission preference changed elsewhere. Refresh before applying.', 409);
    const session = store.codexSessions.get(agent.id);
    if (!session) return fail('Reopen this agent once to enable live permissions.', 409);
    const conversation = store.conversation(agent.conversationId);
    const authenticatedUserId = resolveAuthenticatedUserId(req);
    const serverPolicyRevision = typeof agent.policyRevision === 'number' && agent.policyRevision >= 1 ? agent.policyRevision : 1;
    if (req.body?.mode === 'full-access') {
      if (
        !authenticatedUserId
        || !isFullAccessConfirmationValid(
          req.body?.fullAccessConfirmation as Partial<FullAccessConfirmationScope> | undefined,
          {
            userId: authenticatedUserId,
            workspaceId: conversation.workspaceId,
            sessionId: agent.id,
            runtimeType: 'codex',
            policyRevision: serverPolicyRevision,
            scope: 'manual',
          },
        )
      ) {
        return fail('Scoped full_access confirmation is missing or invalid for this user, workspace, session, runtime, revision, and scope.', 400);
      }
    }
    const applied = await session.apply({
      mode: req.body?.mode,
      runtimeId: req.body?.runtimeId,
      threadId: req.body?.threadId,
      revision: req.body?.revision,
      fullAccessConfirmed: req.body?.fullAccessConfirmed,
      ...(req.body?.fullAccessConfirmation !== undefined ? { fullAccessConfirmation: req.body.fullAccessConfirmation } : {}),
      ...(authenticatedUserId ? { userId: authenticatedUserId } : {}),
      workspaceId: conversation.workspaceId,
      sessionId: agent.id,
      policyRevision: serverPolicyRevision,
      scope: 'manual',
    });
    const dbAccess = resolveParentAccess(agent).maxAccessMode;
    const effectiveMode: 'read-only' | 'workspace-write' =
      dbAccess === 'read-only' || applied.mode === 'read-only'
        ? 'read-only'
        : 'workspace-write';
    manualCoordination.updateAgentPolicyContext(agent.id, {
      maxAccessMode: effectiveMode,
      workspaceId: conversation.workspaceId,
      policyRevision: serverPolicyRevision,
      permissionMode: codexModeToUnifiedPermissionMode(applied.mode),
    });
    res.json(applied);
  }));
  app.delete('/api/manual/agents/:id/codex-runtime', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const session = store.codexSessions.get(agent.id);
    if (session && session.runtimeId !== req.body?.runtimeId) return fail('The Codex runtime changed.', 409);
    await session?.close(); res.status(204).end();
  }));
  app.delete('/api/manual/agents/:id/opencode-runtime', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const session = store.openCodeSessions.get(agent.id);
    if (session && req.body?.runtimeId !== undefined && session.runtimeId !== req.body.runtimeId) return fail('The OpenCode runtime changed.', 409);
    await session?.close();
    res.status(204).end();
  }));
  app.post('/api/manual/agents/:id/auto-approve', route((req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    if (typeof req.body?.enabled !== 'boolean') return fail('Invalid OpenCode permission mode.');
    const enabled = req.body.enabled === true;
    const openCodeSession = store.openCodeSessions.get(agent.id);
    if (openCodeSession) openCodeSession.setAutoApprove(enabled);
    else bridge.setAutoApprove(agent, enabled);
    manualCoordination.updateAgentPolicyContext(agent.id, {
      permissionMode: enabled ? 'auto_safe' : 'supervised',
    });
    res.status(202).json({accepted:true});
  }));
  app.post('/api/manual/agents/:id/questions/:questionId/reply', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const questionId = required(req.params.questionId, 'question ID');
    const openCodeSession = store.openCodeSessions.get(agent.id);
    const codexSession = store.codexSessions.get(agent.id);
    if (openCodeSession) await openCodeSession.replyQuestion(questionId, req.body?.answers);
    else if (codexSession) {
      await codexSession.replyQuestion(questionId, req.body?.answers);
      store.markTurnStarted(agent.id);
    } else bridge.replyQuestion(agent, questionId, req.body?.answers);
    res.status(202).json({accepted:true});
  }));
  app.delete('/api/manual/agents/:id/questions/:questionId', route((req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const questionId = required(req.params.questionId, 'question ID');
    const codexSession = store.codexSessions.get(agent.id);
    if (!codexSession) return fail('This question cannot be dismissed.', 409);
    codexSession.dismissQuestion(questionId);
    res.status(204).end();
  }));
  app.post('/api/manual/agents/:id/handoff-pack', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const conversation = store.conversation(agent.conversationId);
    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
      ? (req.body as Record<string, unknown>)
      : {};
    const { messages, questions } = store.readMessages(agent.id);
    const nativeSwarm = agent.runtimeType === 'antigravity'
      ? new ManualAntigravityBridge(dataDir).readSwarmState(agent)
      : undefined;
    const managedSwarm = store.subagents.readSwarmState(agent);
    const swarm = mergeSwarmSummaries(nativeSwarm, managedSwarm);
    let changedFiles: Array<{ path: string; status: string }> = [];
    if (body.includeChangedFiles !== false) {
      try {
        const project = store.workspace(conversation.workspaceId).path;
        const changes = live?.list(`manual:${conversation.id}`)
          ?? (store.hasChangeReview(conversation.id)
            ? await store.changeReview.listAsync(conversation.id, project, true)
            : await store.projectReview.listForConversation(conversation.workspaceId, conversation.id, false));
        const rawFiles = Array.isArray((changes as any)?.files) ? (changes as any).files : [];
        changedFiles = rawFiles
          .filter((f: any) => f && typeof f.path === 'string')
          .map((f: any) => ({ path: String(f.path), status: String(f.status || f.kind || 'modified') }));
      } catch {
        changedFiles = [];
      }
    }
    const pack = await buildManualHandoffPack({
      agent,
      dataDir,
      messages,
      questions,
      changedFiles,
      swarm,
      density: normalizeHandoffDensity(body.density),
      targetRuntimeType: typeof body.targetRuntimeType === 'string' ? body.targetRuntimeType.slice(0, 64) : undefined,
      targetModelName: typeof body.targetModelName === 'string' ? body.targetModelName.slice(0, 120) : undefined,
      extraInstructions: typeof body.extraInstructions === 'string' ? body.extraInstructions.slice(0, 2000) : undefined,
      includeChangedFiles: body.includeChangedFiles !== false,
      includeSwarm: body.includeSwarm !== false,
      includeGit: body.includeGit !== false,
      persistArchive: body.persistArchive === true,
      locale: body.locale === 'tr' ? 'tr' : 'en',
    });
    res.set('Cache-Control', 'no-store');
    res.json(pack);
  }));
  app.post('/api/manual/agents/:id/prompt', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const text = required(req.body?.text, 'prompt text', 200_000);
    const rawDelivery = req.body?.delivery;
    if (rawDelivery !== undefined && rawDelivery !== 'auto' && rawDelivery !== 'queue' && rawDelivery !== 'steer') {
      return fail('Invalid prompt delivery mode.');
    }
    const delivery = rawDelivery as 'auto' | 'queue' | 'steer' | undefined;
    if (agent.runtimeType === 'codex' && delivery === 'steer') {
      const session = store.codexSessions.get(agent.id);
      if (!session) return fail('Open this Codex agent before sending prompts.', 409);
      await session.steer(text, required(req.body?.expectedTurnId, 'turn ID'));
      store.markTurnStarted(agent.id);
      res.status(202).json({ accepted: true, queued: false, delivery });
      return;
    }
    const openCodeSession = store.openCodeSessions.get(agent.id);
    if (!openCodeSession) return fail('Open this OpenCode agent before sending prompts.', 409);
    const result = await openCodeSession.sendPrompt(text, delivery ?? 'auto');
    store.markTurnStarted(agent.id);
    res.status(202).json({
      accepted: true,
      queued: result.queued,
      delivery: delivery ?? 'auto',
      ...(result.item ? { item: result.item } : {}),
    });
  }));
  app.post('/api/manual/agents/:id/inbox/:inboxId/steer', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const inboxId = idParam(req, 'inboxId');
    const openCodeSession = store.openCodeSessions.get(agent.id);
    if (!openCodeSession) return fail('Open this OpenCode agent before steering inbox messages.', 409);
    await openCodeSession.steerInbox(inboxId);
    store.markTurnStarted(agent.id);
    res.json({ ok: true });
  }));
  app.delete('/api/manual/agents/:id/inbox/:inboxId', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const inboxId = idParam(req, 'inboxId');
    const openCodeSession = store.openCodeSessions.get(agent.id);
    if (!openCodeSession) return fail('Open this OpenCode agent before cancelling inbox messages.', 409);
    await openCodeSession.cancelInbox(inboxId);
    res.status(204).end();
  }));
  app.get('/api/manual/agents/:id/activity', route((req, res) => {
    const id = idParam(req, 'id');
    // The shell polls every open terminal, including unselected Code panes.
    let naming: ReturnType<typeof store.syncTitles> | undefined;
    try {
      naming = store.needsTitle(id) ? store.readMessages(id).naming : store.syncTitles(id, []);
    } catch {
      naming = undefined;
    }
    res.json({ ...(store.codexSessions.get(id)?.activity() || store.openCodeSessions.get(id)?.activity() || bridge.activity(store.agent(id))), ...(naming ? { naming } : {}) });
  }));
  app.patch('/api/manual/agents/:id/model', route(async (req, res) => {
    const agent = store.agent(idParam(req, 'id'));
    const catalogId = required(req.body.catalogId, 'model');
    const expected = required(req.body.expectedCatalogId, 'previous model');
    const descriptor = await runtime.getModelCatalogService().resolveModelDescriptor(catalogId);
    if (!descriptor || descriptor.availability !== 'available') return fail('Select a verified available model.');
    const profile = await runtime.getAccountProfileManager().getProfileById(descriptor.accountProfileId);
    if (!profile || profile.authStatus !== 'connected') return fail('Connect this model account first.');
    if (profile.runtimeType !== agent.runtimeType || descriptor.accountProfileId !== agent.accountProfileId) return fail('A different CLI or account requires a new independent agent.', 409);
    const openCodeSession = store.openCodeSessions.get(agent.id);
    if (agent.runtimeType === 'opencode' && req.body.live === true && !openCodeSession && !bridge.autoApprove(agent).available) return fail('Reopen this OpenCode agent once to enable live model and reasoning changes.', 409);
    const updated = store.updateModel(agent.id, expected, descriptor.catalogId, descriptor.runtimeModelId, resolveReasoning(req.body.reasoning, descriptor));
    if (agent.runtimeType === 'opencode') {
      try {
        if (openCodeSession) await openCodeSession.switchModel(updated.model, updated.reasoning);
        else bridge.updateOpenCodeRoute(updated);
      } catch (error) {
        store.updateModel(agent.id, updated.catalogId, agent.catalogId, agent.model, agent.reasoning);
        throw error;
      }
    }
    res.json(updated);
  }));
  return store;
}

function parseBoardTimestampMs(raw?: string): number {
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function readAntigravityQueuedMessagesSetting(): 'queue' | 'send-immediately' {
  let fd: number | undefined;
  try {
    const configDir = process.env.AGY_CLI_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli');
    const settingsPath = path.join(configDir, 'settings.json');
    fd = fs.openSync(settingsPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) return 'queue';
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    return parsed?.queuedMessages === 'send-immediately' ? 'send-immediately' : 'queue';
  } catch {
    return 'queue';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

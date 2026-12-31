import { createHash, randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Express, Request, Response } from 'express';
import type { UnifiedPermissionMode } from '@atris-agent-code/domain';
import { LiveWorkspaceCoordination } from './live-workspace-coordination';
import type { ManualConversationStore } from './manual-conversations';
import type { ManualIntegrationGateway, ManualIntegrationIdentity } from './manual-integration-gateway';
import { executeMcpBatch } from './mcp-batch-runner';
import * as planningMcpTools from './planning-mcp-tools';
import { executePlanningMcpTool, isPlanningMcpTool, PLANNING_MCP_TOOLS } from './planning-mcp-tools';
import type { PlanningBoardItemUsage, PlanningStore } from './planning-store';
import type { SharedPlanSyncService } from './shared-plan-sync';
import type { ManualSubagentManager, ManualSubagentParent } from './manual-subagents';

export const GRANT_SLIDING_TTL_MS = 8 * 60 * 60 * 1000;
export const GRANT_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const GRANT_PERSIST_INTERVAL_MS = 5 * 60 * 1000;

const MANUAL_SUBAGENT_TOOLS = new Set([
  'agent_list_models',
  'agent_spawn',
  'agent_list',
  'agent_status',
  'agent_result',
  'agent_send_message',
  'agent_questions',
  'agent_answer',
  'agent_escalate',
  'agent_read_messages',
  'agent_await',
  'agent_stop',
  'agent_cleanup',
]);

type PlanningOperations = ReturnType<typeof import('./external-mcp').installExternalMcp>['planningOperations'];
type TurnOperations = Pick<Parameters<PlanningOperations['execute']>[0], 'autoEdit' | 'signal' | 'approve'>;
type Grant = {
  agentId: string;
  session?: string;
  cwd: string;
  name: string;
  provider: string;
  workspaceId?: string;
  policyRevision?: number;
  maxAccessMode: 'read-only' | 'workspace-write';
  permissionMode?: UnifiedPermissionMode;
  allowDelegation: boolean;
  planId?: string;
  operations?: TurnOperations;
  expiresAt: number;
  maxExpiresAt: number;
  lastPersistedAt?: number;
  windowStart: number;
  requests: number;
};
type PersistedGrantRow = {
  token_hash: string;
  agent_id: string;
  cwd: string;
  name: string;
  provider: string;
  workspace_id: string | null;
  policy_revision: number | null;
  max_access_mode: string;
  permission_mode: string | null;
  allow_delegation: number;
  plan_id: string | null;
  expires_at: number;
  max_expires_at: number;
  updated_at: number;
};
type ToolCatalogEntry = {
  name: string;
  description: string;
  category: 'meta' | 'workspace' | 'subagent' | 'planning' | 'integration';
  inputSchema?: Record<string, unknown>;
  detailedDocs?: string;
};

const BUILTIN_DETAILED_DOCS: Record<string, string> = {
  board_edit: [
    'board_edit applies 1-64 atomic incremental operations (update, add_section, add_item, delete, move) with OCC (expectedRevision from board_read, or null for a new board) and .history/ backups.',
    'Target rules: update each target once per batch. Supply target ("board" | "section" | "item") and id for update/delete/move (omit id for target: "board"). Use the returned revision for the next batch.',
    'Section kinds: rules (standing policies/rules, NOT checklist), risks (risks & kill-switches), decisions (ADRs), metrics (KPIs/test targets), roadmap (phases/milestones), timeline (chronological work log), checklist, research, gallery, comparison, note, section.',
    'meta fields on items: { commitRef?, branch?, testSummary?, verdict?: "pass"|"warn"|"fail"|"info", tags?: string[], usage?: { inputTokens?, outputTokens?, cachedTokens?, reasoningTokens?, totalTokens?, costUsd?, model?, provider? }, durationMs?: number (0..2592000000), startedAt?: string (ISO-8601), severity?: "must"|"should"|"info", scope?: string[] (<=16, <=48B), enforcement?: string (<=240B), impact?: "low"|"medium"|"high"|"critical", likelihood?: "low"|"medium"|"high", mitigation?: string (<=1200B), killSwitch?: string (<=1200B), decisionState?: "proposed"|"accepted"|"superseded"|"rejected", rationale?: string (<=1200B), alternatives?: string[] (<=12, <=240B), metric?: { value: string, target?: string, unit?: string, trend?: "up"|"down"|"flat", progress?: 0..100 }, phase?: string (<=64B), targetDate?: string (<=64B), progress?: 0..100 }.',
    'Example: { expectedRevision: "rev123", edits: [{ op: "add_item", sectionId: "sec-timeline", item: { id: "item-1", title: "Shipped fix", status: "done", meta: { verdict: "pass", testSummary: "12/12 passing" } } }] }',
  ].join('\n'),
};

const MANUAL_BASE_TOOL_CATALOG: ToolCatalogEntry[] = [
  {
    name: 'atris_batch',
    category: 'meta',
    description: 'Run 1-12 allowed coordination, planning, or subagent tools sequentially (with $steps.<id>.<path> piping, select, omitResult) or in parallel.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Optional unique step ID (default s1..sN).' },
              tool: { type: 'string', description: 'Tool name to invoke.' },
              arguments: { type: 'object', description: 'Tool arguments; supports $steps.<id>.<path> and {{$steps.<id>.<path>}} in sequential mode.' },
              select: { type: 'array', items: { type: 'string' }, description: 'Optional dot-paths to project from the result.' },
              omitResult: { type: 'boolean', description: 'If true, omit result from response while keeping it available to downstream $steps.' },
              onError: { type: 'string', enum: ['stop', 'continue'], default: 'stop' },
            },
            required: ['tool'],
          },
        },
        parallel: { type: 'boolean', description: 'Execute steps concurrently via Promise.all (forbids $steps refs).' },
      },
      required: ['steps'],
    },
  },
  {
    name: 'atris_tools_find',
    category: 'meta',
    description: 'Search available tools by query or inspect a specific tool full schema and detailed docs (e.g. name: "board_edit").',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive substring match against tool name or description.' },
        name: { type: 'string', description: 'Exact tool name to inspect with full schema and detailed documentation.' },
        describe: { type: 'boolean', description: 'Include full inputSchema and detailedDocs for matching tools.' },
      },
    },
  },
  {
    name: 'atris_tool_call',
    category: 'meta',
    description: 'Invoke any single authorized coordination, planning, or subagent tool by name.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Target tool name.' },
        arguments: { type: 'object', description: 'Tool arguments.' },
      },
      required: ['name'],
    },
  },
  { name: 'workspace_get_rules', category: 'workspace', description: 'Read workspace safety and agent concurrency policy.', inputSchema: { type: 'object', properties: {} } },
  { name: 'workspace_get_state', category: 'workspace', description: 'Get active agents, claims, and workspace coordination state.', inputSchema: { type: 'object', properties: {} } },
  { name: 'workspace_join', category: 'workspace', description: 'Set your agent summary in the live workspace.', inputSchema: { type: 'object', properties: { summary: { type: 'string' } } } },
  { name: 'workspace_claim_paths', category: 'workspace', description: 'Claim file paths before editing.', inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } }, intent: { type: 'string' } }, required: ['paths'] } },
  { name: 'workspace_release_paths', category: 'workspace', description: 'Release previously claimed file paths by claimIds.', inputSchema: { type: 'object', properties: { claimIds: { type: 'array', items: { type: 'string' } } }, required: ['claimIds'] } },
  { name: 'workspace_send_message', category: 'workspace', description: 'Send a direct or broadcast coordination message.', inputSchema: { type: 'object', properties: { body: { type: 'string' }, toAgentId: { type: 'string' } }, required: ['body'] } },
  { name: 'workspace_read_messages', category: 'workspace', description: 'Read coordination messages addressed to this agent.', inputSchema: { type: 'object', properties: {} } },
  { name: 'heartbeat', category: 'workspace', description: 'Renew live coordination session presence and grant TTL.', inputSchema: { type: 'object', properties: {} } },
  { name: 'agent_list_models', category: 'subagent', description: 'List available subagent runtimes/models.', inputSchema: { type: 'object', properties: {} } },
  { name: 'agent_spawn', category: 'subagent', description: 'Spawn a subagent worker.', inputSchema: { type: 'object', properties: {} } },
  { name: 'agent_list', category: 'subagent', description: 'List active and recent subagents.', inputSchema: { type: 'object', properties: {} } },
  { name: 'agent_status', category: 'subagent', description: 'Get status of a subagent by agentId.', inputSchema: { type: 'object', properties: { agentId: { type: 'string' } }, required: ['agentId'] } },
  { name: 'agent_result', category: 'subagent', description: 'Get final result of a subagent by agentId.', inputSchema: { type: 'object', properties: { agentId: { type: 'string' } }, required: ['agentId'] } },
  { name: 'agent_send_message', category: 'subagent', description: 'Send a message to a subagent.', inputSchema: { type: 'object', properties: {} } },
  { name: 'agent_questions', category: 'subagent', description: 'List pending questions from subagents.', inputSchema: { type: 'object', properties: {} } },
  { name: 'agent_answer', category: 'subagent', description: 'Answer a pending subagent question.', inputSchema: { type: 'object', properties: { questionId: { type: 'string' }, answers: { type: 'array' } }, required: ['questionId', 'answers'] } },
  { name: 'agent_escalate', category: 'subagent', description: 'Escalate a subagent question to the user.', inputSchema: { type: 'object', properties: { questionId: { type: 'string' } }, required: ['questionId'] } },
  { name: 'agent_read_messages', category: 'subagent', description: 'Read messages from subagents.', inputSchema: { type: 'object', properties: {} } },
  { name: 'agent_await', category: 'subagent', description: 'Wait for subagents to progress or finish.', inputSchema: { type: 'object', properties: {} } },
  { name: 'agent_stop', category: 'subagent', description: 'Stop a running subagent.', inputSchema: { type: 'object', properties: {} } },
  { name: 'agent_cleanup', category: 'subagent', description: 'Clean up finished subagents.', inputSchema: { type: 'object', properties: {} } },
];
export type ParentContextSnapshot = {
  workspaceId?: string;
  policyRevision?: number;
  maxAccessMode?: 'read-only' | 'workspace-write';
  permissionMode?: UnifiedPermissionMode;
};
type Configuration = { endpoint: string; script: string };
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export class ManualCoordination {
  readonly live = new LiveWorkspaceCoordination();
  private grants = new Map<string, Grant>();
  private sqlite?: Database.Database;
  private configuration?: Configuration;
  private integrations?: ManualIntegrationGateway;
  private planningStore?: PlanningStore;
  private sharedPlanSync?: SharedPlanSyncService;
  private resolveHandoffPlanIdByAgentId?: (agentId: string) => string | undefined;
  private resolveUsageHintByAgentId?: (agentId: string) => PlanningBoardItemUsage | undefined;
  private resolveDurationHintMsByAgentId?: (agentId: string) => number | undefined;
  private clearUsageHintByAgentId?: (agentId: string) => void;
  private resolveWorkspaceIdByCwd?: (cwd: string) => string | undefined;
  private resolveParentContext?: (agentId: string) => ParentContextSnapshot | undefined;
  private subagents?: ManualSubagentManager;

  setDatabase(sqlite?: Database.Database): void {
    this.sqlite = sqlite;
    if (!sqlite) return;
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS manual_coordination_grants (
        token_hash TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        name TEXT NOT NULL,
        provider TEXT NOT NULL,
        workspace_id TEXT,
        policy_revision INTEGER,
        max_access_mode TEXT NOT NULL,
        permission_mode TEXT,
        allow_delegation INTEGER NOT NULL,
        plan_id TEXT,
        expires_at INTEGER NOT NULL,
        max_expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    sqlite.prepare('DELETE FROM manual_coordination_grants WHERE expires_at <= ?').run(Date.now());
  }

  setIntegrationGateway(gateway?: ManualIntegrationGateway): void { this.integrations = gateway; }
  integrationGateway(): ManualIntegrationGateway | undefined { return this.integrations; }
  setSubagentManager(manager?: ManualSubagentManager): void { this.subagents = manager; }
  subagentManager(): ManualSubagentManager | undefined { return this.subagents; }
  setParentContextResolver(resolver?: (agentId: string) => ParentContextSnapshot | undefined): void {
    this.resolveParentContext = resolver;
  }
  setPlanningStore(store?: PlanningStore, resolveWorkspaceIdByCwd?: (cwd: string) => string | undefined): void {
    this.planningStore = store;
    this.resolveWorkspaceIdByCwd = resolveWorkspaceIdByCwd;
  }
  setSharedPlanSync(
    sync?: SharedPlanSyncService,
    resolveHandoffPlanIdByAgentId?: (agentId: string) => string | undefined,
  ): void {
    this.sharedPlanSync = sync;
    this.resolveHandoffPlanIdByAgentId = resolveHandoffPlanIdByAgentId;
  }
  sharedPlanSyncService(): SharedPlanSyncService | undefined {
    return this.sharedPlanSync;
  }
  handoffPlanIdForAgent(agentId: string): string | undefined {
    return this.resolveHandoffPlanIdByAgentId?.(agentId);
  }
  setUsageHintResolver(
    resolver?: (agentId: string) => PlanningBoardItemUsage | undefined,
    onClear?: (agentId: string) => void,
    durationResolver?: (agentId: string) => number | undefined,
  ): void {
    this.resolveUsageHintByAgentId = resolver;
    this.clearUsageHintByAgentId = onClear;
    this.resolveDurationHintMsByAgentId = durationResolver;
  }
  usageHintForAgent(agentId: string): PlanningBoardItemUsage | undefined {
    try {
      return this.resolveUsageHintByAgentId?.(agentId);
    } catch {
      return undefined;
    }
  }
  durationHintMsForAgent(agentId: string): number | undefined {
    try {
      return this.resolveDurationHintMsByAgentId?.(agentId);
    } catch {
      return undefined;
    }
  }
  planningWorkspaceForCwd(cwd: string): { store: PlanningStore; workspaceId: string } | undefined {
    if (!this.planningStore || !this.resolveWorkspaceIdByCwd) return undefined;
    const workspaceId = this.resolveWorkspaceIdByCwd(cwd);
    return workspaceId ? { store: this.planningStore, workspaceId } : undefined;
  }

  configure(configuration?: Configuration): void { this.configuration = configuration; if (!configuration) { this.grants.clear(); this.live.clearState(); } }
  isConfigured(): boolean { return Boolean(this.configuration); }

  issue(agent: {
    id: string;
    cwd: string;
    name: string;
    runtimeType: string;
    workspaceId?: string;
    policyRevision?: number;
    maxAccessMode?: 'read-only' | 'workspace-write';
    permissionMode?: UnifiedPermissionMode;
    allowDelegation?: boolean;
    planId?: string;
  operations?: TurnOperations;
    mcpAccess?: 'read' | 'edit' | 'build' | 'delegate' | string;
    codexPermissionMode?: string;
  }) {
    if (!this.configuration) throw new Error('Live coordination is unavailable; retry after the gateway starts.');
    const now = Date.now();
    for (const [key, grant] of this.grants) if (grant.expiresAt <= now) this.grants.delete(key);
    const existing = [...this.grants.values()].find(grant => grant.agentId === agent.id && grant.session && this.live.isActive(agent.id, grant.session));
    if (existing) throw Object.assign(new Error('This agent already has an active coordination session. Close it before reopening.'), {status:409});
    this.revoke(agent.id);
    const token = randomBytes(32).toString('base64url');
    const maxAccessMode: 'read-only' | 'workspace-write' = agent.maxAccessMode === 'read-only' || agent.maxAccessMode === 'workspace-write'
      ? agent.maxAccessMode
      : (agent.mcpAccess === 'read' || agent.codexPermissionMode === 'read-only' ? 'read-only' : 'workspace-write');
    const allowDelegation = typeof agent.allowDelegation === 'boolean' ? agent.allowDelegation : true;
    const resolved = agent.planId ? undefined : this.resolveParentContext?.(agent.id);
    const workspaceId = agent.workspaceId ?? resolved?.workspaceId;
    const policyRevision = typeof agent.policyRevision === 'number' ? agent.policyRevision : resolved?.policyRevision;
    const permissionMode = agent.permissionMode ?? resolved?.permissionMode;
    const tokenHash = hash(token);
    const expiresAt = now + GRANT_SLIDING_TTL_MS;
    const maxExpiresAt = now + GRANT_MAX_LIFETIME_MS;
    const shouldPersist = Boolean(this.sqlite && !agent.operations);
    this.grants.set(tokenHash, {
      agentId: agent.id,
      planId: agent.planId,
      operations: agent.operations,
      cwd: agent.cwd,
      name: agent.name,
      provider: agent.runtimeType,
      ...(workspaceId ? { workspaceId } : {}),
      ...(typeof policyRevision === 'number' ? { policyRevision } : {}),
      maxAccessMode,
      ...(permissionMode ? { permissionMode } : {}),
      allowDelegation,
      expiresAt,
      maxExpiresAt,
      ...(shouldPersist ? { lastPersistedAt: now } : {}),
      windowStart: now,
      requests: 0,
    });
    if (shouldPersist && this.sqlite) {
      this.sqlite.prepare(`
        INSERT INTO manual_coordination_grants (
          token_hash, agent_id, cwd, name, provider, workspace_id, policy_revision,
          max_access_mode, permission_mode, allow_delegation, plan_id,
          expires_at, max_expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(token_hash) DO UPDATE SET
          agent_id = excluded.agent_id,
          cwd = excluded.cwd,
          name = excluded.name,
          provider = excluded.provider,
          workspace_id = excluded.workspace_id,
          policy_revision = excluded.policy_revision,
          max_access_mode = excluded.max_access_mode,
          permission_mode = excluded.permission_mode,
          allow_delegation = excluded.allow_delegation,
          plan_id = excluded.plan_id,
          expires_at = excluded.expires_at,
          max_expires_at = excluded.max_expires_at,
          updated_at = excluded.updated_at
      `).run(
        tokenHash,
        agent.id,
        agent.cwd,
        agent.name,
        agent.runtimeType,
        workspaceId ?? null,
        typeof policyRevision === 'number' ? policyRevision : null,
        maxAccessMode,
        permissionMode ?? null,
        allowDelegation ? 1 : 0,
        agent.planId ?? null,
        expiresAt,
        maxExpiresAt,
        now,
      );
    }
    return { ...this.configuration, token };
  }

  revoke(agentId: string): void {
    this.clearUsageHintByAgentId?.(agentId);
    for (const [key, grant] of this.grants) if (grant.agentId === agentId) {
      if (grant.session) try { this.live.leave(grant.agentId, grant.session); } catch { /* Already expired. */ }
      this.grants.delete(key);
      void this.integrations?.revoke(key).catch(() => undefined);
    }
    if (this.sqlite) {
      this.sqlite.prepare('DELETE FROM manual_coordination_grants WHERE agent_id = ?').run(agentId);
    }
  }

  updateAgentMaxAccessMode(agentId: string, maxAccessMode: 'read-only' | 'workspace-write'): void {
    this.updateAgentPolicyContext(agentId, { maxAccessMode });
  }

  updateAgentPolicyContext(agentId: string, update: ParentContextSnapshot): void {
    for (const grant of this.grants.values()) {
      if (grant.agentId === agentId) {
        if (update.maxAccessMode) grant.maxAccessMode = update.maxAccessMode;
        if (update.workspaceId) grant.workspaceId = update.workspaceId;
        if (typeof update.policyRevision === 'number') grant.policyRevision = update.policyRevision;
        if (update.permissionMode) grant.permissionMode = update.permissionMode;
      }
    }
    if (this.sqlite) {
      const sets: string[] = [];
      const params: unknown[] = [];
      if (update.maxAccessMode) { sets.push('max_access_mode = ?'); params.push(update.maxAccessMode); }
      if (update.workspaceId) { sets.push('workspace_id = ?'); params.push(update.workspaceId); }
      if (typeof update.policyRevision === 'number') { sets.push('policy_revision = ?'); params.push(update.policyRevision); }
      if (update.permissionMode) { sets.push('permission_mode = ?'); params.push(update.permissionMode); }
      if (sets.length > 0) {
        sets.push('updated_at = ?');
        params.push(Date.now(), agentId);
        this.sqlite.prepare(`UPDATE manual_coordination_grants SET ${sets.join(', ')} WHERE agent_id = ?`).run(...params);
      }
    }
  }

  revokeToken(token: string): void {
    const key = hash(token);
    if (this.sqlite) {
      this.sqlite.prepare('DELETE FROM manual_coordination_grants WHERE token_hash = ?').run(key);
    }
    const grant = this.grants.get(key);
    if (!grant) return;
    if (grant.session) try { this.live.leave(grant.agentId, grant.session); } catch { /* Already expired. */ }
    this.grants.delete(key);
    void this.integrations?.revoke(key).catch(() => undefined);
  }

  private tryRehydrateGrant(key: string, now: number): Grant | undefined {
    if (!this.sqlite || !key) return undefined;
    const row = this.sqlite
      .prepare('SELECT * FROM manual_coordination_grants WHERE token_hash = ?')
      .get(key) as PersistedGrantRow | undefined;
    if (!row) return undefined;
    if (row.expires_at <= now) {
      this.sqlite.prepare('DELETE FROM manual_coordination_grants WHERE token_hash = ?').run(key);
      return undefined;
    }
    const hasAgentSessionsTable = this.sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'manual_agent_sessions'")
      .get();
    if (hasAgentSessionsTable) {
      const alive = this.sqlite
        .prepare('SELECT 1 FROM manual_agent_sessions WHERE id = ?')
        .get(row.agent_id);
      if (!alive) {
        this.sqlite.prepare('DELETE FROM manual_coordination_grants WHERE token_hash = ?').run(key);
        return undefined;
      }
    }
    const resolved = row.plan_id ? undefined : this.resolveParentContext?.(row.agent_id);
    const workspaceId = resolved?.workspaceId ?? row.workspace_id ?? undefined;
    const policyRevision = typeof resolved?.policyRevision === 'number'
      ? resolved.policyRevision
      : (typeof row.policy_revision === 'number' ? row.policy_revision : undefined);
    const maxAccessMode: 'read-only' | 'workspace-write' =
      resolved?.maxAccessMode ?? (row.max_access_mode === 'read-only' ? 'read-only' : 'workspace-write');
    const permissionMode = resolved?.permissionMode ?? ((row.permission_mode as UnifiedPermissionMode | null) ?? undefined);
    const grant: Grant = {
      agentId: row.agent_id,
      cwd: row.cwd,
      name: row.name,
      provider: row.provider,
      ...(workspaceId ? { workspaceId } : {}),
      ...(typeof policyRevision === 'number' ? { policyRevision } : {}),
      maxAccessMode,
      ...(permissionMode ? { permissionMode } : {}),
      allowDelegation: row.allow_delegation === 1,
      ...(row.plan_id ? { planId: row.plan_id } : {}),
      expiresAt: row.expires_at,
      maxExpiresAt: row.max_expires_at,
      lastPersistedAt: row.updated_at,
      windowStart: now,
      requests: 0,
    };
    this.grants.set(key, grant);
    return grant;
  }

  private authorize(header: string | undefined): {key:string; grant:Grant} {
    const token = header?.length === 50 ? /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header)?.[1] : undefined;
    const key = token ? hash(token) : '';
    const now = Date.now();
    let grant = this.grants.get(key);
    if (!grant && key) {
      grant = this.tryRehydrateGrant(key, now);
    }
    if (!grant || grant.expiresAt <= now) {
      this.grants.delete(key);
      if (this.sqlite && key) {
        this.sqlite.prepare('DELETE FROM manual_coordination_grants WHERE token_hash = ?').run(key);
      }
      throw Object.assign(new Error('Invalid or expired coordination grant.'), {status: 401});
    }
    const maxExpiresAt = typeof grant.maxExpiresAt === 'number' ? grant.maxExpiresAt : now + GRANT_MAX_LIFETIME_MS;
    grant.maxExpiresAt = maxExpiresAt;
    grant.expiresAt = Math.min(maxExpiresAt, Math.max(grant.expiresAt, now + GRANT_SLIDING_TTL_MS));
    if (
      this.sqlite &&
      !grant.operations &&
      (!grant.lastPersistedAt || now - grant.lastPersistedAt >= GRANT_PERSIST_INTERVAL_MS)
    ) {
      this.sqlite
        .prepare('UPDATE manual_coordination_grants SET expires_at = ?, updated_at = ? WHERE token_hash = ?')
        .run(grant.expiresAt, now, key);
      grant.lastPersistedAt = now;
    }
    if (now - grant.windowStart >= 60_000) { grant.windowStart = now; grant.requests = 0; }
    if (++grant.requests > 240) throw Object.assign(new Error('Coordination rate limit exceeded.'), {status: 429});
    return {key,grant};
  }

  rules?: () => unknown;

  planningOperations?: PlanningOperations;

  planningTools(header: string | undefined) {
    const {grant}=this.authorize(header);
    return grant.planId && grant.operations && this.planningOperations ? this.planningOperations.tools : PLANNING_MCP_TOOLS;
  }

  async runPlanningTool(header:string | undefined, name:string, args:Record<string,unknown>) {
    const {grant}=this.authorize(header);
    if (!grant.operations || !grant.planId || !grant.workspaceId || !this.planningOperations)
      throw Error('Planning operation unavailable.');
    return this.planningOperations.execute({...grant.operations,agentId:grant.agentId,cwd:grant.cwd,
      workspaceId:grant.workspaceId,planId:grant.planId,readOnly:grant.maxAccessMode==='read-only'},name,args);
  }

  planningForGrant(header: string | undefined) {
    const {grant} = this.authorize(header);
    if (!grant.planId) {
      const base = this.planningWorkspaceForCwd(grant.cwd);
      return base ? { ...base, agentId: grant.agentId, readOnly: grant.maxAccessMode === 'read-only' } : undefined;
    }
    if (!this.planningStore || !grant.workspaceId) throw Error('Planning context unavailable.');
    const viewerReadOnly = Boolean(this.sharedPlanSync?.isViewerMirror(grant.workspaceId, grant.planId));
    return {
      store: this.planningStore,
      workspaceId: grant.workspaceId,
      planId: grant.planId,
      agentId: grant.agentId,
      readOnly: grant.maxAccessMode === 'read-only' || viewerReadOnly,
      operations: grant.operations,
    };
  }

  describeGrantForCatalog(header: string | undefined): {
    identity: ManualIntegrationIdentity;
    planningTools: ReadonlyArray<{ name: string; description: string; inputSchema?: Record<string, unknown> }>;
  } {
    const { key, grant } = this.authorize(header);
    const identity: ManualIntegrationIdentity = {
      agentId: grant.agentId,
      cwd: grant.cwd,
      sessionKey: key,
      expiresAt: grant.expiresAt,
    };
    let planningTools: ReadonlyArray<{ name: string; description: string; inputSchema?: Record<string, unknown> }> = [];
    if (grant.planId) {
      if (grant.operations && this.planningOperations) {
        planningTools = this.planningOperations.tools as ReadonlyArray<{
          name: string;
          description: string;
          inputSchema?: Record<string, unknown>;
        }>;
      } else if (this.planningStore && grant.workspaceId) {
        planningTools = PLANNING_MCP_TOOLS;
      }
    } else if (this.planningWorkspaceForCwd(grant.cwd)) {
      planningTools = PLANNING_MCP_TOOLS;
    }
    return { identity, planningTools };
  }

  integrationIdentity(header: string | undefined): ManualIntegrationIdentity {
    const {key,grant} = this.authorize(header);
    return {agentId:grant.agentId,cwd:grant.cwd,sessionKey:key,expiresAt:grant.expiresAt};
  }

  subagentParent(header: string | undefined): ManualSubagentParent {
    const {grant} = this.authorize(header);
    if (!grant.session) grant.session = this.live.join(grant.cwd, grant.agentId, grant.name, grant.provider);
    const resolved = grant.planId ? undefined : this.resolveParentContext?.(grant.agentId);
    const workspaceId = resolved?.workspaceId ?? grant.workspaceId;
    const policyRevision = resolved?.policyRevision ?? grant.policyRevision;
    const permissionMode = resolved?.permissionMode ?? grant.permissionMode;
    return {
      agentId: grant.agentId,
      cwd: grant.cwd,
      name: grant.name,
      runtimeType: grant.provider,
      maxAccessMode: resolved?.maxAccessMode ?? grant.maxAccessMode,
      ...(permissionMode ? { permissionMode } : {}),
      allowDelegation: grant.allowDelegation,
      ...(workspaceId ? { workspaceId } : {}),
      ...(typeof policyRevision === 'number' ? { policyRevision } : {}),
    };
  }

  call(header: string | undefined, tool: string, args: Record<string, any>): unknown {
    const {grant} = this.authorize(header);
    const agentId = grant.agentId;
    if (!grant.session) grant.session = this.live.join(grant.cwd, agentId, grant.name, grant.provider);
    const session = grant.session;
    switch (tool) {
      case 'workspace_get_rules': return this.rules?.();
      case 'heartbeat': this.live.heartbeat(agentId, session); return {ok: true};
      case 'workspace_get_state': return this.live.state(agentId, session);
      case 'workspace_join': this.live.setSummary(agentId, session, String(args.summary || '')); return {agentId};
      case 'workspace_claim_paths': return this.live.claim(agentId, session, args.paths, String(args.intent || '')).map(({session: _session, workspace: _workspace, key: _key, ...claim}) => claim);
      case 'workspace_release_paths': if (!Array.isArray(args.claimIds) || args.claimIds.length > 100 || args.claimIds.some((id: unknown) => typeof id !== 'string')) throw new Error('claimIds must contain at most 100 IDs.'); this.live.release(agentId, session, args.claimIds); return {ok: true};
      case 'workspace_send_message': this.live.send(agentId, session, String(args.body || ''), typeof args.toAgentId === 'string' ? args.toAgentId : undefined); return {ok: true};
      case 'workspace_read_messages': return this.live.read(agentId, session);
      default: throw new Error('Unknown workspace coordination tool.');
    }
  }
}

export const manualCoordination = new ManualCoordination();

const route = (fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response) => {
    try { fn(req, res); } catch (error: any) { res.status(error.status || 400).json({error: error.message || 'Coordination failed.'}); }
};

function getDetailedPlanningDocs(name: string): string | undefined {
  const exported = (planningMcpTools as { PLANNING_MCP_DETAILED_DOCS?: Record<string, string> }).PLANNING_MCP_DETAILED_DOCS;
  return exported?.[name] ?? BUILTIN_DETAILED_DOCS[name];
}

async function buildToolCatalogForGrant(
  authorized: ReturnType<typeof manualCoordination.describeGrantForCatalog>,
): Promise<ToolCatalogEntry[]> {
  const catalog: ToolCatalogEntry[] = MANUAL_BASE_TOOL_CATALOG.map((entry) => ({ ...entry }));
  for (const tool of authorized.planningTools) {
    const detailedDocs = getDetailedPlanningDocs(tool.name);
    catalog.push({
      name: tool.name,
      description: tool.description,
      category: 'planning',
      inputSchema: tool.inputSchema,
      ...(detailedDocs ? { detailedDocs } : {}),
    });
  }
  const gateway = manualCoordination.integrationGateway();
  if (gateway) {
    try {
      const integrationTools = await gateway.list(authorized.identity);
      for (const tool of integrationTools) {
        catalog.push({
          name: tool.name,
          description: typeof tool.description === 'string' ? tool.description : '',
          category: 'integration',
          ...(tool.inputSchema ? { inputSchema: tool.inputSchema as Record<string, unknown> } : {}),
        });
      }
    } catch {
      // Ignore unavailable integration sessions during catalog discovery.
    }
  }
  return catalog;
}

function extractMcpErrorText(result: unknown): string | undefined {
  if (!result || typeof result !== 'object' || (result as { isError?: unknown }).isError !== true) return undefined;
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    if (text) return text;
  }
  return 'Integration tool returned an error.';
}

async function executeManualTool(
  bearer: string | undefined,
  tool: string,
  rawArgs: unknown,
): Promise<unknown> {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? (rawArgs as Record<string, unknown>)
    : {};

  if (tool.startsWith('github__')) {
    const identity = manualCoordination.integrationIdentity(bearer);
    const gateway = manualCoordination.integrationGateway();
    if (!gateway) throw Object.assign(new Error('Integration service unavailable.'), { status: 503 });
    const result = await gateway.call(identity, tool, args);
    const errText = extractMcpErrorText(result);
    if (errText) throw Object.assign(new Error(errText), { status: 400 });
    return result;
  }
  if (tool === 'integration_list' || tool === 'integration_call') {
    const identity = manualCoordination.integrationIdentity(bearer);
    const gateway = manualCoordination.integrationGateway();
    const planning = tool === 'integration_list' ? manualCoordination.planningForGrant(bearer) : undefined;
    if (!gateway) {
      if (tool === 'integration_list' && planning) return manualCoordination.planningTools(bearer);
      throw Object.assign(new Error('Integration service unavailable.'), { status: 503 });
    }
    return tool === 'integration_list'
      ? [...(await gateway.list(identity)), ...(planning ? manualCoordination.planningTools(bearer) : [])]
      : gateway.call(identity, args.name, args.arguments);
  }
  if (MANUAL_SUBAGENT_TOOLS.has(tool)) {
    const parent = manualCoordination.subagentParent(bearer);
    const manager = manualCoordination.subagentManager();
    if (!manager) throw Object.assign(new Error('Cross-CLI subagent service is unavailable.'), { status: 503 });
    switch (tool) {
      case 'agent_list_models': return manager.listAvailableModels(args);
      case 'agent_spawn': {
        const { worktreePath: _ignoredWorktreePath, ...safeSpawnArgs } = args;
        return manager.spawn(parent, safeSpawnArgs);
      }
      case 'agent_status':
      case 'agent_result': {
        const workers = manager.list(parent.agentId).subagents as { id: string }[];
        const found = workers.find((worker) => worker.id === args.agentId);
        if (!found) throw Error('Unknown worker.');
        return found;
      }
      case 'agent_list': return manager.list(parent.agentId);
      case 'agent_send_message': return manager.sendMessage(parent, args);
      case 'agent_questions': return manager.exchange.questions(parent.agentId, false);
      case 'agent_escalate': return manager.exchange.escalate(parent.agentId, args.questionId as string);
      case 'agent_answer':
        if (!Array.isArray(args.answers)) throw Error('Answers required.');
        return manager.exchange.answer(parent.agentId, args.questionId as string, args.answers);
      case 'agent_read_messages': return manager.readMessages(parent.agentId, args);
      case 'agent_await': return manager.awaitSubagents(parent.agentId, args);
      case 'agent_stop': return manager.stop(parent.agentId, args);
      case 'agent_cleanup': return manager.cleanup(parent.agentId, args);
    }
  }
  if (manualCoordination.planningOperations?.tools.some((t) => t.name === tool)) {
    const planning = manualCoordination.planningForGrant(bearer);
    if (planning && 'operations' in planning && planning.operations) {
      return manualCoordination.runPlanningTool(bearer, tool, args);
    }
  }
  if (isPlanningMcpTool(tool)) {
    const planning = manualCoordination.planningForGrant(bearer);
    if (!planning) {
      throw Object.assign(new Error('Planning tools are unavailable for this workspace.'), { status: 403 });
    }
    if ('readOnly' in planning && planning.readOnly && ['plan_patch', 'board_edit', 'plan_repair', 'plan_attach_asset'].includes(tool)) {
      throw Object.assign(new Error('Read-only planning turn.'), { status: 403 });
    }
    const allowSwitch = !('planId' in planning);
    const activeHandoffPlanId = allowSwitch ? manualCoordination.handoffPlanIdForAgent(planning.agentId) : undefined;
    return executePlanningMcpTool({
      store: planning.store,
      workspaceId: planning.workspaceId,
      role: 'builder',
      tool,
      args,
      planId: 'planId' in planning ? String(planning.planId) : undefined,
      allowWorkspacePlanSwitch: allowSwitch,
      sharedPlanSync: manualCoordination.sharedPlanSyncService(),
      activeHandoffPlanId,
      resolveUsageHint: () => manualCoordination.usageHintForAgent(planning.agentId),
      resolveDurationHintMs: () => manualCoordination.durationHintMsForAgent(planning.agentId),
    });
  }
  return manualCoordination.call(bearer, tool, args);
}

/** This endpoint accepts only an agent-scoped grant, not the desktop token. */
export function installManualCoordinationCallRoute(app: Express, jsonParser: any): void {
  app.use('/api/internal/manual-coordination/call', jsonParser);
  app.post('/api/internal/manual-coordination/call', async (req, res) => {
    if (req.headers.origin) return void res.status(403).json({error:'Browser requests are not accepted.'});
    try {
      const tool = String(req.body?.tool || '');
      const bearer = req.headers.authorization;
      if (bearer?.startsWith('Bearer aw.')) {
        const manager = manualCoordination.subagentManager();
        if (!manager) return void res.sendStatus(503);
        const result = await manager.exchange.call(bearer.slice(7), tool, req.body?.arguments ?? {});
        return void res.json({ result });
      }
      const args = req.body?.arguments && typeof req.body.arguments === 'object' && !Array.isArray(req.body.arguments)
        ? (req.body.arguments as Record<string, unknown>)
        : {};
      if (tool === 'atris_batch') {
        // Authorize grant upfront so expired/invalid/rate-limited tokens return 401/429 immediately.
        manualCoordination.integrationIdentity(bearer);
        const result = await executeMcpBatch(
          args,
          (stepTool, stepArgs) => executeManualTool(bearer, stepTool, stepArgs),
        );
        return void res.json({ result });
      }
      if (tool === 'atris_tool_call') {
        const targetName = typeof args.name === 'string' ? args.name.trim() : '';
        if (!targetName) {
          throw Object.assign(new Error('atris_tool_call requires a non-empty "name".'), { status: 400 });
        }
        if (['atris_tool_call', 'atris_batch', 'atris_tools_find', 'heartbeat', 'integration_list', 'integration_call'].includes(targetName)) {
          throw Object.assign(new Error(`Tool "${targetName}" cannot be invoked via atris_tool_call.`), { status: 400 });
        }
        if (args.arguments !== undefined && args.arguments !== null && (typeof args.arguments !== 'object' || Array.isArray(args.arguments))) {
          throw Object.assign(new Error('atris_tool_call "arguments" must be a plain object.'), { status: 400 });
        }
        const result = await executeManualTool(bearer, targetName, args.arguments ?? {});
        return void res.json({ result });
      }
      if (tool === 'atris_tools_find') {
        // Authorize grant once and build the catalog from the resolved grant.
        const authorized = manualCoordination.describeGrantForCatalog(bearer);
        const catalog = await buildToolCatalogForGrant(authorized);
        const exactName = typeof args.name === 'string' ? args.name.trim() : '';
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const describe = args.describe === true;
        if (exactName) {
          const found =
            catalog.find((entry) => entry.name === exactName) ??
            catalog.find((entry) => entry.name.toLowerCase() === exactName.toLowerCase());
          if (!found) {
            return void res.json({ result: { found: false, name: exactName, tools: [] } });
          }
          return void res.json({
            result: {
              found: true,
              tool: {
                name: found.name,
                category: found.category,
                description: found.description,
                inputSchema: found.inputSchema,
                ...(found.detailedDocs ? { detailedDocs: found.detailedDocs } : {}),
              },
            },
          });
        }
        const matches = query
          ? catalog.filter(
              (entry) =>
                entry.name.toLowerCase().includes(query) ||
                entry.description.toLowerCase().includes(query),
            )
          : catalog;
        const tools = matches.map((entry) =>
          describe
            ? {
                name: entry.name,
                category: entry.category,
                description: entry.description,
                inputSchema: entry.inputSchema,
                ...(entry.detailedDocs ? { detailedDocs: entry.detailedDocs } : {}),
              }
            : {
                name: entry.name,
                category: entry.category,
                description: entry.description,
              },
        );
        return void res.json({ result: { count: tools.length, tools } });
      }
      const result = await executeManualTool(bearer, tool, args);
      res.json({ result });
    } catch (error: any) { res.status(error.status || 400).json({error: error.message || 'Coordination failed.'}); }
  });
}

export function installManualCoordinationRoutes(app: Express, store: ManualConversationStore): void {
  app.get('/api/manual/workspaces/:workspaceId/coordination', route((req, res) => {
    const workspace = store.workspace(String(req.params.workspaceId));
    res.json(manualCoordination.live.snapshot(workspace.path));
  }));
  app.delete('/api/manual/workspaces/:workspaceId/coordination/claims', route((req, res) => {
    const workspace = store.workspace(String(req.params.workspaceId));
    res.json({cleared:manualCoordination.live.clearAll(workspace.path)});
  }));
  app.delete('/api/manual/workspaces/:workspaceId/coordination/claims/:claimId', route((req, res) => {
    const workspace = store.workspace(String(req.params.workspaceId));
    if (!manualCoordination.live.clear(workspace.path, String(req.params.claimId))) return void res.status(404).json({error:'Claim not found.'});
    res.status(204).end();
  }));
}

import { createHash, randomBytes } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import type { UnifiedPermissionMode } from '@atris-agent-code/domain';
import { LiveWorkspaceCoordination } from './live-workspace-coordination';
import type { ManualConversationStore } from './manual-conversations';
import type { ManualIntegrationGateway, ManualIntegrationIdentity } from './manual-integration-gateway';
import { executePlanningMcpTool, isPlanningMcpTool, PLANNING_MCP_TOOLS } from './planning-mcp-tools';
import type { PlanningBoardItemUsage, PlanningStore } from './planning-store';
import type { SharedPlanSyncService } from './shared-plan-sync';
import type { ManualSubagentManager, ManualSubagentParent } from './manual-subagents';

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
  windowStart: number;
  requests: number;
};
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
    this.grants.set(hash(token), {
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
      expiresAt: now + 8 * 60 * 60 * 1000,
      windowStart: now,
      requests: 0,
    });
    return { ...this.configuration, token };
  }

  revoke(agentId: string): void {
    this.clearUsageHintByAgentId?.(agentId);
    for (const [key, grant] of this.grants) if (grant.agentId === agentId) {
      if (grant.session) try { this.live.leave(grant.agentId, grant.session); } catch { /* Already expired. */ }
      this.grants.delete(key);
      void this.integrations?.revoke(key).catch(() => undefined);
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
  }

  revokeToken(token: string): void {
    const key = hash(token);
    const grant = this.grants.get(key);
    if (!grant) return;
    if (grant.session) try { this.live.leave(grant.agentId, grant.session); } catch { /* Already expired. */ }
    this.grants.delete(key);
    void this.integrations?.revoke(key).catch(() => undefined);
  }

  private authorize(header: string | undefined): {key:string; grant:Grant} {
    const token = header?.length === 50 ? /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header)?.[1] : undefined;
    const key = token ? hash(token) : '';
    const grant = this.grants.get(key);
    if (!grant || grant.expiresAt <= Date.now()) { this.grants.delete(key); throw Object.assign(new Error('Invalid or expired coordination grant.'), {status: 401}); }
    const now = Date.now();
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
      return base ? { ...base, agentId: grant.agentId } : undefined;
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

/** This endpoint accepts only an agent-scoped grant, not the desktop token. */
export function installManualCoordinationCallRoute(app: Express, jsonParser: any): void {
  app.use('/api/internal/manual-coordination/call', jsonParser);
  app.post('/api/internal/manual-coordination/call', async (req, res) => {
    if (req.headers.origin) return void res.status(403).json({error:'Browser requests are not accepted.'});
    try {
      const tool = String(req.body?.tool || '');
      const bearer=req.headers.authorization;
      if (bearer?.startsWith('Bearer aw.')) {
        const manager=manualCoordination.subagentManager();
        if(!manager) return void res.sendStatus(503);
        const result=await manager.exchange.call(bearer.slice(7),tool,req.body?.arguments??{});
        return void res.json({result});
      }
      if (tool === 'integration_list' || tool === 'integration_call') {
        const identity = manualCoordination.integrationIdentity(req.headers.authorization);
        const gateway = manualCoordination.integrationGateway();
        const planning = tool === 'integration_list' ? manualCoordination.planningForGrant(req.headers.authorization) : undefined;
        if (!gateway) {
          if (tool === 'integration_list' && planning) return void res.json({ result: manualCoordination.planningTools(bearer) });
          return void res.status(503).json({error:'Integration service unavailable.'});
        }
        const args = req.body?.arguments || {};
        const result = tool === 'integration_list'
          ? [...(await gateway.list(identity)), ...(planning ? manualCoordination.planningTools(bearer) : [])]
          : await gateway.call(identity,args.name,args.arguments);
        return void res.json({result});
      }
      if (MANUAL_SUBAGENT_TOOLS.has(tool)) {
        const parent = manualCoordination.subagentParent(req.headers.authorization);
        const manager = manualCoordination.subagentManager();
        if (!manager) return void res.status(503).json({ error: 'Cross-CLI subagent service is unavailable.' });
        const args = req.body?.arguments && typeof req.body.arguments === 'object' ? req.body.arguments : {};
        let result: unknown;
        switch (tool) {
          case 'agent_list_models': result = await manager.listAvailableModels(args); break;
          case 'agent_spawn': {
            const { worktreePath: _ignoredWorktreePath, ...safeSpawnArgs } = args as Record<string, unknown>;
            result = await manager.spawn(parent, safeSpawnArgs);
            break;
          }
          case 'agent_status':
          case 'agent_result': {
            const workers = manager.list(parent.agentId).subagents as {id:string}[];
            result = workers.find(worker=>worker.id===args.agentId);
            if (!result) throw Error('Unknown worker.');
            break;
          }
          case 'agent_list': result = manager.list(parent.agentId); break;
          case 'agent_send_message': result = await manager.sendMessage(parent, args); break;
          case 'agent_questions': result = manager.exchange.questions(parent.agentId,false); break;
          case 'agent_escalate': result = manager.exchange.escalate(parent.agentId,args.questionId); break;
          case 'agent_answer':
            if(!Array.isArray(args.answers)) throw Error('Answers required.');
            result = await manager.exchange.answer(parent.agentId,args.questionId,args.answers); break;
          case 'agent_read_messages': result = manager.readMessages(parent.agentId, args); break;
          case 'agent_await': result = await manager.awaitSubagents(parent.agentId, args); break;
          case 'agent_stop': result = manager.stop(parent.agentId, args); break;
          case 'agent_cleanup': result = manager.cleanup(parent.agentId, args); break;
        }
        return void res.json({ result });
      }
      if (manualCoordination.planningOperations?.tools.some(t=>t.name===tool)) {
        const planning=manualCoordination.planningForGrant(bearer);
        if (planning && 'operations' in planning && planning.operations) {
          const result=await manualCoordination.runPlanningTool(bearer,tool,req.body?.arguments ?? {});
          return void res.json({result});
        }
      }
      if (isPlanningMcpTool(tool)) {
        const planning = manualCoordination.planningForGrant(req.headers.authorization);
        if (!planning) return void res.status(403).json({ error: 'Planning tools are unavailable for this workspace.' });
        if ('readOnly' in planning && planning.readOnly && ['plan_patch','board_edit','plan_repair','plan_attach_asset'].includes(tool))
          return void res.status(403).json({error:'Read-only planning turn.'});
        const allowSwitch = !('planId' in planning);
        const activeHandoffPlanId = allowSwitch ? manualCoordination.handoffPlanIdForAgent(planning.agentId) : undefined;
        const result = await executePlanningMcpTool({
          store: planning.store,
          workspaceId: planning.workspaceId,
          role: 'builder',
          tool,
          args: req.body?.arguments || {},
          planId: 'planId' in planning ? String(planning.planId) : undefined,
          allowWorkspacePlanSwitch: allowSwitch,
          sharedPlanSync: manualCoordination.sharedPlanSyncService(),
          activeHandoffPlanId,
          resolveUsageHint: () => manualCoordination.usageHintForAgent(planning.agentId),
          resolveDurationHintMs: () => manualCoordination.durationHintMsForAgent(planning.agentId),
        });
        return void res.json({ result });
      }
      res.json({result: manualCoordination.call(req.headers.authorization, tool, req.body?.arguments || {})});
    } catch (error:any) { res.status(error.status || 400).json({error:error.message || 'Coordination failed.'}); }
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

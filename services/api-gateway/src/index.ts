import http from 'node:http';
import { createHash } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import cors from 'cors';
import { WebSocketServer, WebSocket } from 'ws';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { and, eq } from 'drizzle-orm';
import * as schema from '@atris-agent-code/database';
import type { AtrisDatabase } from '@atris-agent-code/database';
import { migrateDatabase } from '@atris-agent-code/database';
import { BoundedEventQueue, LocalEventBus } from '@atris-agent-code/event-bus';
import { WorkspaceManager } from '@atris-agent-code/workspace-manager';
import { hasExplicitImplementationIntent, Orchestrator } from '@atris-agent-code/orchestration-core';
import { RuntimeHost } from '@atris-agent-code/runtime-host';
import { MergeCoordinator } from '@atris-agent-code/merge-coordinator';
import { ActionBroker, resolveAutomationAction } from '@atris-agent-code/policy-engine';
import {
  AGENT_ROLES,
  isAgentRole,
  normalizeAgentProfile,
  resolveWorkerPoolPolicy,
  normalizeOrchestratorRequestOptions,
} from '@atris-agent-code/domain';
import type {
  AgentProfile,
  AgentProfilePatch,
  AgentProfileRoutePolicy,
  AgentRole,
  RuntimeAdapterCapabilities,
} from '@atris-agent-code/domain';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import { AtrisAuthService, extractBearerHeader, installAuthRoutes } from './auth';
import { installManualCoordinationCallRoute } from './manual-coordination';
import {
  authorizeRuntimeToken,
  createRuntimeTokenMiddleware,
  emitRuntimeReady,
  gatewayVersion,
  resolveGatewayDataPath,
  resolveGatewayPort,
  runtimeTokenFromEnvironment,
  shouldAutoStartGateway,
} from './runtime-protocol';
import {
  createRuntimeShutdownCoordinator,
  installRuntimeShutdownRoute,
} from './runtime-lifecycle';
import { cursorFromQuery, encodeEventCursor, replayPages } from './event-cursor';
import { decodeMissionCommandCursor, encodeMissionCommandCursor } from './command-cursor';
import { persistRuntimeTelemetry } from './runtime-telemetry-store';
import { ApprovalOutbox, type ApprovalDecision } from './approval-outbox';
import { verifyAppliedMission } from './post-apply-verification';
import { ApplyVerificationOperationStore, executeApplyVerificationOperation } from './apply-verification-operation';
import { claimUnappliedSiblingRetry, LEGACY_FAILURE } from './retry-unapplied-sibling';
import { DeletionOperationStore, type DeletionHandlers, type DeletionOperation } from './deletion-operation';
import { installManualConversations } from './manual-conversations';
import { LiveProjectChanges, liveGitBase, liveUndoSelection } from './live-project-changes';
import { StagedChanges } from './staged-changes';
import { PlanningStore } from './planning-store';
import { createPlanningMediaAccess, installPlanningRoutes } from './planning-routes';
import { installPlanningShareRoutes } from './planning-share-routes';
import { installPlanningShareWorkspaceRoutes } from './planning-share-workspaces';
import { SharedPlanSyncService } from './shared-plan-sync';
import { WorkerExchange } from './worker-exchange';
import { installExternalMcp } from './external-mcp';
import { installPlanningChatRoutes } from './planning-chat';
import { findPlanningHandoffSource, installPlanningHandoffRoutes } from './planning-handoff';
import { AttachmentStore, installAttachmentRoutes } from './attachments';
import { registerOrchestratorInteractions } from './orchestrator-interactions';
import { installIntegrationConnectionRoutes } from './integration-connections';
import { installGithubConnectionRoutes } from './github-connection';
import { installEditorMcpRoutes } from './editor-mcp-connections';
import { installUnityCliRoutes } from './unity-cli-connection';
import { installRuntimeSetupRoutes } from './runtime-installer';
import { installAutoSetupRoutes } from './integration-auto-setup';
import { manualCoordination } from './manual-coordination';
import { installActivityRoutes } from './activity-routes';
import { installInsightsRoutes, recordPlanningTurnTelemetry } from './insights-routes';
import { LocalCliInsightsScanner } from './local-cli-insights-scanner';
import { installUsageLimitsRoutes } from './usage-limits-routes';
import { UsageLimitsService } from './usage-limits-service';
import { installPermissionRoutes } from './permission-routes';
import { installExecutionHandoffRoutes } from './execution-handoff-routes';
import { LiveCoordinatorV4, isLiveCoordinatorV4Enabled } from './live-coordinator-v4';
import { ExecutionStore } from './execution-store';
import {
  WorkspaceTrustStore,
  canonicalizeTrustPath,
  isTrustableCliRuntime,
} from './workspace-trust';
import {
  getOrchestratorRoutingDefaults,
  installOrchestratorGraphRoutes,
  normalizeFallbackCatalogIds,
} from './orchestrator-graph-routes';
import { createStartupRecovery, type StartupRecoverySyncContext } from './startup-recovery';
import { resolveCandidateRevision } from './control-plane-router';

import path from 'path';
import fs from 'fs';

// 1. Database Initialization
const RUNTIME_TOKEN = runtimeTokenFromEnvironment();
const gatewayDataPath = resolveGatewayDataPath();
const dbDir = path.dirname(gatewayDataPath.dbPath);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}
const dbPath = gatewayDataPath.dbPath;
const sqlite = new Database(dbPath);
sqlite.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -64000;
  PRAGMA busy_timeout = 5000;
`);
migrateDatabase(sqlite as any);

const db = drizzle(sqlite, { schema }) as unknown as AtrisDatabase;
const deletionStore = new DeletionOperationStore(sqlite);
const approvalOutbox = new ApprovalOutbox(sqlite);
export const attachmentStore = new AttachmentStore(sqlite, gatewayDataPath.dataDir);
const executionStore = new ExecutionStore(sqlite);

// Seed default team template
try {
  const existingTemplates = db.select().from((schema as any).teamTemplates).all() as any[];
  if (existingTemplates.length === 0) {
    const templateId = 'default-core-dev-team';
    const now = new Date().toISOString();
    db.insert((schema as any).teamTemplates).values({
      id: templateId,
      name: 'Core Dev Team',
      description: 'Orchestrator, Builder, Reviewer, Researcher, QA',
      isDefault: true,
      createdAt: now,
    }).run();

    const roles = [
      { role: 'orchestrator', accessLevel: 'orchestration', caps: ['planning', 'evaluation'] },
      { role: 'builder', accessLevel: 'write', caps: ['TypeScript', 'React', 'workspace-write'] },
      { role: 'reviewer', accessLevel: 'read', caps: ['code-review', 'security-review'] },
      { role: 'researcher', accessLevel: 'read', caps: ['documentation', 'research'] },
      { role: 'qa', accessLevel: 'tests_and_build', caps: ['testing', 'build', 'lint'] },
    ];

    for (const r of roles) {
      db.insert((schema as any).teamRoles).values({
        id: crypto.randomUUID(),
        templateId,
        role: r.role,
        modelProfileId: '',
        accountProfileId: '',
        defaultCapabilities: r.caps,
        accessLevel: r.accessLevel,
      }).run();
    }
    console.log('[API Gateway] Seeded default Core Dev Team template');
  }
} catch {
  console.log('[API Gateway] Skipping seed: tables might not exist yet.');
}

// 2. Core Service Setup
const eventBus = new LocalEventBus();
const workspaceManager = new WorkspaceManager(db, eventBus);
const stagedChanges = new StagedChanges(worktreePath => workspaceManager.getWorktreeManager().getReviewFileList(worktreePath));
const mergeCoordinator = new MergeCoordinator(workspaceManager);
const applyVerificationStore = new ApplyVerificationOperationStore(sqlite);
const actionBroker = new ActionBroker();
const liveProjectChanges = new LiveProjectChanges(sqlite, scope => {
  if (isDeletionFenced('workspace', scope.workspaceId)) return false;
  const registered = sqlite.prepare('SELECT path FROM workspaces WHERE id = ?').get(scope.workspaceId) as { path: string } | undefined;
  if (!registered) return false;
  const workspace = fs.realpathSync(registered.path, { encoding: 'utf8' });
  const relative = path.relative(workspace, scope.target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || scope.kind === 'manual' && relative !== '') return false;
  if (scope.kind === 'manual') return Boolean(sqlite.prepare('SELECT 1 FROM manual_conversations WHERE id = ? AND workspace_id = ?').get(scope.owner, scope.workspaceId));
  return !isDeletionFenced('mission', scope.owner) && Boolean(sqlite.prepare(`SELECT 1 FROM tasks t JOIN missions m ON m.id = t.mission_id
    WHERE t.id = ? AND m.id = ? AND m.workspace_id = ?`).get(scope.id.slice('builder:'.length), scope.owner, scope.workspaceId));
}, scope => scope.kind === 'manual' || Boolean(sqlite.prepare(`SELECT 1 FROM tasks t JOIN missions m ON m.id = t.mission_id
  WHERE t.id = ? AND m.id = ? AND t.status NOT IN ('cancelled','superseded','rejected')
  AND m.status NOT IN ('cancelled','completed','failed')`).get(scope.id.slice('builder:'.length), scope.owner)));
const publishOrApplyBuilder = async (
  taskId: string,
  operation?: { operationId?: string; idempotencyKey?: string; expectedRevision?: string; allowAutoCommit?: boolean },
) => {
  const id = `builder:${taskId}`;
  if (liveProjectChanges.get(id)) {
    await liveProjectChanges.finalize(id);
    return { success: true, output: 'Live project changes are ready for verification.', checkpointId: undefined };
  }
  const worktree = await workspaceManager.getWorktreeForTask(taskId);
  try {
    return await mergeCoordinator.applyWorktree(taskId, undefined, operation);
  } finally {
    if (worktree) stagedChanges.invalidate(worktree.path);
  }
};
const orchestrator = new Orchestrator(
  {
    workspacePath: process.cwd(),
    applyTaskChanges: async (taskId, operation) => {
      const result = await publishOrApplyBuilder(taskId, operation);
      return { success: result.success, output: result.output, checkpointId: result.checkpointId };
    },
    postApplyVerification: (context) => verifyAppliedMission(context, workspaceManager),
    executeApplyVerificationOperation: async (context) => {
      const result = await executeApplyVerificationOperation(
        applyVerificationStore,
        context,
        async (taskId, operation) => {
          const applyResult = await publishOrApplyBuilder(taskId, operation);
          return { success: applyResult.success, output: applyResult.output };
        },
        (operation) => verifyAppliedMission(operation, workspaceManager),
      );
      for (const id of context.builderTaskIds) liveProjectChanges.quality(`builder:${id}`, result.passed ? 'verified' : 'failed');
      return result;
    },
    getRoutingDefaults: () => getOrchestratorRoutingDefaults(sqlite),
  },
  eventBus,
  db,
  workspaceManager,
);
const runtimeHost = new RuntimeHost(eventBus, { workspacePath: process.cwd(), workspaceManager,
  async onBuilderWorktreeReady(taskId, resumed) {
    try {
      const id = `builder:${taskId}`;
      const existing = liveProjectChanges.get(id);
      if (resumed && !existing) return; // Existing staged changes are never published as part of an upgrade.
      const task = await workspaceManager.getTask(taskId);
      const mission = task && await workspaceManager.getMission(task.missionId);
      const policy = parseStoredAutomationPolicy(mission?.automationPolicy);
      if (!mission || !policy || policy.strategy === 'candidate' || policy.overrides?.fileWrite === 'deny' || policy.overrides?.fileWrite === 'ask'
        || resolveAutomationAction(policy.profile, 'workspaceApply', policy.overrides) !== 'auto') {
        if (existing) liveProjectChanges.stop(id);
        return;
      }
      if (existing) { liveProjectChanges.start(existing); liveProjectChanges.quality(id, 'pending'); return; }
      const record = await workspaceManager.getWorktreeForTask(taskId);
      if (!record || !record.isolationKind || record.isolationKind === 'new-sibling') return;
      const targetPath = await workspaceManager.resolveAppliedTargetPath(taskId);
      if (!targetPath) return;
      const source = await fs.promises.realpath(record.path);
      const target = await fs.promises.realpath(targetPath);
      const gitBase = record.isolationKind === 'mirror' ? undefined : await liveGitBase(source);
      liveProjectChanges.start({ id, kind: 'builder', owner: mission.id, workspaceId: mission.workspaceId, source, target,
        baseline: gitBase ? source : path.join(source, '.atris-baseline'), gitBase });
    } catch (error) {
      // A tracking failure must not interrupt the Builder. Without a live scope its output remains staged.
      console.warn(`[API Gateway] Could not start live project tracking for Builder ${taskId}:`, error instanceof Error ? error.message : error);
    }
  },
});

eventBus.on('mission_failed', event => {
  void workspaceManager.listTasks(event.missionId).then(tasks => {
    if (!sqlite.open) return;
    for (const task of tasks) if (task.assignedRole === 'builder') liveProjectChanges.quality(`builder:${task.id}`, 'failed');
  }).catch(() => {});
});

const SAFE_EVENT_METADATA_KEYS = new Set([
  'id',
  'missionId',
  'taskId',
  'agentInstanceId',
  'type',
  'timestamp',
  'sequence',
  'schemaVersion',
]);
const GATEWAY_SECRET_HINT = /[:=]|\b(?:sk-|ghp_|gho_|xox[baprs]-)/;

function redactEventValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.length < 12 || !GATEWAY_SECRET_HINT.test(value)) return value;
    return value
      .replace(/Authorization:\s*(?:Bearer|Basic)\s+[^\s"'\r\n]+/gi, 'Authorization: [REDACTED]')
      .replace(/\b(?:sk-|ghp_|gho_|xox[baprs]-)[A-Za-z0-9_.-]{12,}\b/g, '[REDACTED_SECRET]')
      .replace(/(api[_-]?key|secret|token|password)\s*[:=]\s*["']?[^\s"']{8,}["']?/gi, '$1=[REDACTED]');
  }
  if (Array.isArray(value)) {
    let changed = false;
    const output = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      const next = redactEventValue(item);
      if (next !== item) changed = true;
      output[i] = next;
    }
    return changed ? output : value;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    let output: Record<string, unknown> | null = null;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const item = record[key];
      if (SAFE_EVENT_METADATA_KEYS.has(key) && (typeof item !== 'object' || item === null)) {
        if (output) output[key] = item;
        continue;
      }
      const next = redactEventValue(item);
      if (next !== item) {
        if (!output) {
          output = {};
          for (let j = 0; j < i; j += 1) output[keys[j]] = record[keys[j]];
        }
      }
      if (output) output[key] = next;
    }
    return output ?? value;
  }
  return value;
}

// Hoisted prepared statements for the mission_events persistence hot path.
const stmtSelectMaxMissionSequence = sqlite.prepare(
  'SELECT COALESCE(MAX(sequence), 0) AS sequence FROM mission_events WHERE mission_id = ?',
);
const stmtSelectEventById = sqlite.prepare(
  'SELECT payload FROM mission_events WHERE id = ?',
);
const stmtInsertMissionEvent = sqlite.prepare(`INSERT OR IGNORE INTO mission_events
  (id, mission_id, task_id, agent_instance_id, type, payload, sequence, schema_version, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`);

// Cache per-mission event sequence counters in memory to avoid a MAX(sequence) query per delta.
const MAX_SEQUENCE_CACHE_ENTRIES = 2_000;
const missionSequenceCounters = new Map<string, number>();

function recordMissionSequence(missionId: string, sequence: number): void {
  missionSequenceCounters.delete(missionId);
  missionSequenceCounters.set(missionId, sequence);
  if (missionSequenceCounters.size > MAX_SEQUENCE_CACHE_ENTRIES) {
    const oldestKey = missionSequenceCounters.keys().next().value;
    if (oldestKey !== undefined) missionSequenceCounters.delete(oldestKey);
  }
}

function nextMissionSequence(missionId: string): number {
  let current = missionSequenceCounters.get(missionId);
  if (current === undefined) {
    current = Number((stmtSelectMaxMissionSequence.get(missionId) as { sequence: number }).sequence);
    recordMissionSequence(missionId, current);
  }
  return current + 1;
}

// Persist normalized events so the timeline, checks and artifacts can be restored after restart.
eventBus.on('*', (event: AgentEvent) => {
  if (!event.missionId) return;
  const taskId = 'taskId' in event && typeof event.taskId === 'string' ? event.taskId : null;
  const agentInstanceId = 'agentInstanceId' in event && typeof event.agentInstanceId === 'string' ? event.agentInstanceId : null;
  let payload = redactEventValue(event) as Record<string, unknown>;
  if (event.type === 'runtime_telemetry') {
    try {
      persistRuntimeTelemetry(sqlite, event);
    } catch (error) {
      console.warn('[API Gateway] Failed to persist runtime telemetry:', error);
    }
  }
  try {
    const persisted = sqlite.transaction(() => {
      if (event.type === 'approval_requested') {
        const rawBinding = (event as any).candidateBinding && typeof (event as any).candidateBinding === 'object'
          ? (event as any).candidateBinding
          : ((event as any).args && typeof (event as any).args === 'object' ? (event as any).args : null);
        const isCandidateApply = event.approvalType === 'apply' && Boolean(
          (event as any).candidateBinding
          || (typeof rawBinding?.candidateId === 'string' && rawBinding.candidateId.trim())
          || (typeof rawBinding?.expectedRevision === 'string' && rawBinding.expectedRevision.trim())
          || (typeof taskId === 'string' && taskId.trim())
          || (event as any).origin === 'candidate_apply'
          || (event as any).approvalKind === 'candidate_apply',
        );
        const boundCandidateId = typeof rawBinding?.candidateId === 'string' && rawBinding.candidateId.trim()
          ? rawBinding.candidateId.trim()
          : (taskId && taskId.trim() ? taskId.trim() : '');
        const boundExpectedRevision = typeof rawBinding?.expectedRevision === 'string' && rawBinding.expectedRevision.trim()
          ? rawBinding.expectedRevision.trim()
          : '';
        const boundPlanId = typeof rawBinding?.planId === 'string' && rawBinding.planId.trim()
          ? rawBinding.planId.trim()
          : (typeof (event as any).planId === 'string' && (event as any).planId.trim()
            ? (event as any).planId.trim()
            : null);
        const eventRunId = typeof rawBinding?.runId === 'string' && rawBinding.runId.trim()
          ? rawBinding.runId.trim()
          : (typeof (event as any).runId === 'string' && (event as any).runId.trim()
            ? (event as any).runId.trim()
            : null);
        if (isCandidateApply && (!boundCandidateId || !boundExpectedRevision)) {
          throw new Error('Candidate apply approval_requested event is missing immutable candidateId or expectedRevision binding.');
        }
        if (isCandidateApply) {
          payload = {
            ...payload,
            candidateBinding: {
              candidateId: boundCandidateId,
              expectedRevision: boundExpectedRevision,
              planId: boundPlanId,
              runId: eventRunId,
            },
          };
        }
        const existingApprovalRow = sqlite.prepare('SELECT id FROM approvals WHERE id = ?').get(event.approvalId);
        if (!existingApprovalRow) {
          sqlite.prepare(`INSERT INTO approvals
            (id, mission_id, task_id, run_id, type, description, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`).run(
            event.approvalId,
            event.missionId,
            isCandidateApply ? boundCandidateId : taskId,
            eventRunId,
            event.approvalType,
            event.description,
            event.timestamp,
          );
        }
      }
      const duplicate = stmtSelectEventById.get(event.id) as { payload: string } | undefined;
      if (duplicate) return JSON.parse(duplicate.payload) as AgentEvent;
      const sequence = nextMissionSequence(event.missionId!);
      const enriched = { ...payload, sequence, schemaVersion: 1 } as unknown as AgentEvent;
      const info = stmtInsertMissionEvent.run(
        event.id, event.missionId, taskId, agentInstanceId, event.type, JSON.stringify(enriched), sequence, event.timestamp,
      );
      if (info.changes === 0) {
        const existing = stmtSelectEventById.get(event.id) as { payload: string } | undefined;
        if (existing) return JSON.parse(existing.payload) as AgentEvent;
      }
      recordMissionSequence(event.missionId!, sequence);
      return enriched;
    })();
    Object.assign(event, persisted);
  } catch (error) {
    console.warn('[API Gateway] Failed to persist mission event:', error);
  }
});

// 3. Express App & HTTP Server
const app = express();
export const planningStore = new PlanningStore((id) => sqlite.prepare('SELECT id, path FROM workspaces WHERE id = ?').get(id) as { id: string; path: string } | undefined);
manualCoordination.setDatabase(sqlite);
manualCoordination.setPlanningStore(planningStore, (cwd) => {
  const realNorm = (value: string) => {
    let resolved: string;
    try {
      resolved = fs.realpathSync.native(value);
    } catch {
      resolved = path.resolve(value);
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const target = realNorm(cwd);
  const rows = sqlite.prepare('SELECT id, path FROM workspaces').all() as Array<{ id: string; path: string }>;
  let best: { id: string; len: number } | undefined;
  for (const row of rows) {
    const wsPath = realNorm(row.path);
    const rel = path.relative(wsPath, target);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      if (!best || wsPath.length > best.len) best = { id: row.id, len: wsPath.length };
    }
  }
  return best?.id;
});
const planningFence = (id: string) => isDeletionFenced('workspace', id);
const planningMedia = createPlanningMediaAccess(planningStore, { fenced: planningFence, ttlMs: 300_000 });
const allowedOrigins = new Set([
  'http://127.0.0.1:1420',
  'http://localhost:1420',
  'http://127.0.0.1:5173',
  'http://localhost:5173',
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);
app.use(cors({
  // Mission event history is cursor-paged at 500 rows. Browsers only expose
  // these response headers to the desktop client when CORS opts in explicitly.
  exposedHeaders: ['X-Next-Cursor', 'X-Has-More'],
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) callback(null, true);
    else callback(new Error(`Origin ${origin} is not allowed by the local AtrisAgent service.`));
  },
}));
// Agent-only grants provide a narrower boundary than the desktop runtime token.
installManualCoordinationCallRoute(app, express.json({limit:'256kb'}));
app.use(planningMedia.middleware);
app.use(createRuntimeTokenMiddleware(RUNTIME_TOKEN));
const localApiRateLimiter = rateLimit({
  windowMs: 60_000,
  limit: 2_000,
  standardHeaders: false,
  legacyHeaders: false,
});
app.use('/api', localApiRateLimiter);
app.use('/api/attachments', express.json({ limit: '14mb' }));
app.use('/api/workspaces/:workspaceId/plans', express.json({ limit: '6mb' }));
app.use('/api/planning-shares', express.json({ limit: '4mb' }));
app.use('/api/planning-share-workspaces/:workspaceId/plans', express.json({ limit: '4mb' }));
app.use(express.json({ limit: '2mb' }));

// AtrisHub remains the authoritative identity and Premium entitlement service.
// Local settings/history use the desktop runtime token; execution routes still
// require the authoritative Hub identity and entitlement.
const authService = new AtrisAuthService();
export const sharedPlanSync = new SharedPlanSyncService(sqlite, planningStore, authService);
const PORT = resolveGatewayPort();
const server = http.createServer(app);
server.requestTimeout = 120_000;
server.headersTimeout = 35_000;
server.keepAliveTimeout = 65_000;
const shutdownCoordinator = createRuntimeShutdownCoordinator({
  stopRuntimeHost: async () => {
    startupAbortController.abort();
    externalMcp.close();
    orchestrator.dispose?.();
    await planningChat.close();
    await manualConversationStore.codexSessions.closeAll();
    await manualConversationStore.openCodeSessions.closeAll();
    await manualConversationStore.subagents.closeAll();
    await runtimeHost.stopAll();
    await liveProjectChanges.close();
    await manualConversationStore.projectReview.close();
  },
  closeServer: () => new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    // End long-lived SSE/upgrade clients so graceful shutdown is not held
    // open until the bounded forced-exit timer fires.
    server.closeAllConnections?.();
    server.close(() => resolve());
  }),
  closeDatabase: async () => {
    await waitForDeletionExecutions();
    orchestratorInteractions.dispose();
    if ((sqlite as Database.Database).open) sqlite.close();
  },
}, {
  onComplete: () => process.exit(0),
});

// This endpoint is deliberately absent from development runtimes without a
// sidecar token. When present it is registered before AtrisHub/Premium
// middleware, while the global runtime-token gate remains the first transport
// boundary for every request.
installRuntimeShutdownRoute(app, RUNTIME_TOKEN, shutdownCoordinator);
app.post('/api/auth/logout', (_req, _res, next) => { externalMcp.disconnectAll(); next(); });
installAuthRoutes(app, authService, RUNTIME_TOKEN);
installPlanningShareRoutes(app, sqlite, authService);
installIntegrationConnectionRoutes(app, sqlite);
installEditorMcpRoutes(app, sqlite);
installUnityCliRoutes(app, sqlite);
installGithubConnectionRoutes(app);
installRuntimeSetupRoutes(app);
installAutoSetupRoutes(app, sqlite, gatewayDataPath.dataDir);
export const workspaceTrustStore = new WorkspaceTrustStore(sqlite);
export const manualConversationStore = installManualConversations(app, sqlite, runtimeHost, gatewayDataPath.dataDir, liveProjectChanges, planningFence, workspaceTrustStore);
let cancelPlanningChat: ((workspaceId: string, planId: string) => void) | undefined;
installPlanningRoutes(app, planningStore, {
  fenced: planningFence,
  mediaAccess: planningMedia,
  sqlite,
  onBeforeDelete: (workspaceId, planId) => cancelPlanningChat?.(workspaceId, planId),
  isReadOnlyPlan: (workspaceId, planId) => sharedPlanSync.isViewerMirror(workspaceId, planId),
});
export const planningChat = installPlanningChatRoutes(app, {
  permissions: executionStore,
  workspaceTrust: workspaceTrustStore,
  store: planningStore,
  runtimeHost,
  isReadOnlyPlan: (workspaceId, planId) => sharedPlanSync.isViewerMirror(workspaceId, planId),
  onTurnTelemetry: (entry) => {
    let title = entry.planId;
    try {
      const plan = planningStore.get(entry.workspaceId, entry.planId);
      const conv = entry.conversationId === 'default'
        ? undefined
        : planningStore.readConversations?.(entry.workspaceId, entry.planId).find((item) => item.id === entry.conversationId);
      title = conv?.title && conv.title !== 'New chat' && conv.title !== 'Planning chat' ? conv.title : plan.title;
    } catch {
      // Fallback to planId when plan metadata is unavailable.
    }
    recordPlanningTurnTelemetry(sqlite, entry, title);
  },
});
cancelPlanningChat = (workspaceId, planId) => planningChat.cancelPlan(workspaceId, planId);
installActivityRoutes(app, {
  sqlite,
  manualConversationStore,
  planningStore,
  planningChat,
  isDeletionFenced,
  onManualConversationRemoved: (conversationId) => {
    try {
      const conv = manualConversationStore.conversation(conversationId);
      for (const agent of manualConversationStore.list(conv.workspaceId).find((item) => item.id === conversationId)?.agents || []) {
        manualCoordination.revoke(agent.id);
      }
    } catch {
      // Best effort revocation.
    }
  },
});
installInsightsRoutes(app, {
  sqlite,
  manualConversationStore,
  localCliScanner: new LocalCliInsightsScanner(
    process.env.NODE_ENV !== 'test'
      ? { cacheFilePath: path.join(gatewayDataPath.dataDir, 'insights-file-cache.json') }
      : {},
  ),
});
const usageLimitsService = new UsageLimitsService({
  ...(process.env.NODE_ENV !== 'test'
    ? { cacheFilePath: path.join(gatewayDataPath.dataDir, 'usage-limits-cache.json') }
    : {}),
});
installUsageLimitsRoutes(app, usageLimitsService);
installPermissionRoutes(app, {
  executionStore,
  getRuntimeCapabilities: safeGetRuntimeCapabilities,
  resolveScopeBinding: (scopeType, scopeKey) => {
    const idx = scopeKey.indexOf(':');
    const entityId = idx >= 0 ? scopeKey.slice(idx + 1).trim() : scopeKey.trim();
    if (!entityId) return null;
    if (scopeType === 'manual_agent') {
      try {
        const agent = manualConversationStore.agent(entityId);
        const conv = manualConversationStore.conversation(agent.conversationId);
        return {
          workspaceId: conv.workspaceId,
          sessionId: agent.id,
          runtimeType: agent.runtimeType as any,
        };
      } catch {
        return null;
      }
    }
    if (scopeType === 'mission') {
      const row = sqlite.prepare('SELECT id, workspace_id FROM missions WHERE id = ?').get(entityId) as { id: string; workspace_id: string } | undefined;
      if (!row) return null;
      const threadRow = sqlite.prepare(
        'SELECT runtime_type FROM execution_threads WHERE mission_id = ? ORDER BY updated_at DESC LIMIT 1',
      ).get(entityId) as { runtime_type?: string } | undefined;
      const agentRow = !threadRow?.runtime_type
        ? (sqlite.prepare(
            "SELECT runtime_type FROM agent_instances WHERE mission_id = ? AND role = 'orchestrator' ORDER BY created_at DESC LIMIT 1",
          ).get(entityId) as { runtime_type?: string } | undefined)
        : undefined;
      const resolvedRuntime = threadRow?.runtime_type || agentRow?.runtime_type || null;
      return {
        workspaceId: row.workspace_id,
        sessionId: row.id,
        ...(resolvedRuntime ? { runtimeType: resolvedRuntime as any } : {}),
      };
    }
    if (scopeType === 'workspace') {
      const row = sqlite.prepare('SELECT id FROM workspaces WHERE id = ?').get(entityId) as { id: string } | undefined;
      if (!row) return null;
      return { workspaceId: row.id };
    }
    if (scopeType === 'thread') {
      const row = sqlite.prepare('SELECT id, workspace_id, runtime_type FROM execution_threads WHERE id = ?').get(entityId) as { id: string; workspace_id: string; runtime_type?: string } | undefined;
      if (!row) return null;
      return {
        workspaceId: row.workspace_id,
        sessionId: row.id,
        ...(row.runtime_type ? { runtimeType: row.runtime_type as any } : {}),
      };
    }
    return null;
  },
});
const planningHandoffOptions = {
  store: planningStore, manualStore: manualConversationStore, runtimeHost, sqlite, fenced: planningFence,
  startOrchestrator: async ({ workspaceId, request, options, idempotencyKey }: {
    workspaceId: string; request: string; options: Record<string, unknown>; idempotencyKey: string;
  }) => {
    const automationPolicy = normalizeAutomationPolicy(options);
    const startOptions: Record<string, any> = { ...resolveTurnAttachments(normalizeMissionStartOptions(options, automationPolicy), workspaceId),
      executionMode: executionModeForNewMission(options, automationPolicy), workspaceId };
    await validateAgentProfileIds(startOptions.agentProfileIds, undefined);
    const result = await createQueuedMissionStart({ workspaceId, promptText: request, automationPolicy,
      teamTemplate: typeof options.teamTemplate === 'string' ? options.teamTemplate : 'default-core-dev-team',
      options: startOptions, idempotencyKey: missionStartIdempotencyKey(idempotencyKey) });
    return result as { missionId: string; [key: string]: unknown };
  },
};
const submitHandoff = installPlanningHandoffRoutes(app, planningHandoffOptions);
installExecutionHandoffRoutes(app, {
  executionStore,
  sqlite,
  eventBus,
  resolveSourceEntity: ({ fromMode, sourceId }) => {
    if (fromMode === 'direct') {
      try {
        const agent = manualConversationStore.agent(sourceId);
        const conv = manualConversationStore.conversation(agent.conversationId);
        return { workspaceId: conv.workspaceId, mode: 'direct' };
      } catch {
        try {
          const conv = manualConversationStore.conversation(sourceId);
          return { workspaceId: conv.workspaceId, mode: 'direct' };
        } catch {
          return null;
        }
      }
    }
    const row = sqlite.prepare('SELECT id, workspace_id FROM missions WHERE id = ?').get(sourceId) as
      | { id: string; workspace_id: string }
      | undefined;
    if (!row) return null;
    return { workspaceId: row.workspace_id, mode: 'orchestrator' };
  },
  onStartOrchestratorMission: async ({ workspaceId, sourceId, summary, idempotencyKey, runtimeType, catalogId }) => {
    const requestText = (summary && summary.trim())
      ? summary.trim()
      : `Continue work handed off from Direct session (${sourceId}).`;
    const result = await planningHandoffOptions.startOrchestrator({
      workspaceId,
      request: requestText,
      options: {},
      idempotencyKey: idempotencyKey || `execution-handoff:${workspaceId}:${sourceId}`,
    });
    if (isLiveCoordinatorV4Enabled()) {
      const ws = await workspaceManager.getWorkspace(workspaceId);
      if (ws?.path) {
        const started = await liveCoordinatorV4.startCoordinatorThread({
          workspaceId,
          missionId: result.missionId,
          cwd: ws.path,
          prompt: requestText,
          runtimeType: 'codex',
          catalogId: catalogId ?? undefined,
        });
        return { missionId: result.missionId, threadId: started.thread.id };
      }
    }
    return { missionId: result.missionId };
  },
  onCreateManualConversation: async ({ workspaceId, sourceId, summary }) => {
    const title = (summary && summary.trim())
      ? summary.trim().slice(0, 80)
      : `Direct handoff (${sourceId.slice(0, 8)})`;
    const conversation = manualConversationStore.create(workspaceId, title);
    return { conversationId: conversation.id };
  },
});
export const liveCoordinatorV4 = new LiveCoordinatorV4({
  executionStore,
  eventBus,
  sqlite,
  runtimeToken: RUNTIME_TOKEN,
});
shutdownCoordinator.addCleanup(async () => {
  await liveCoordinatorV4.close().catch(() => undefined);
});
export const missionQuestions=new WorkerExchange();
const externalMcp = installExternalMcp(app, sqlite, { ...planningHandoffOptions, sharedPlanSync, missionQuestions,
  manager: () => manualCoordination.subagentManager(),
  async handoff(workspaceId, planId, id) {
    const result = await submitHandoff(workspaceId, planId, { id, target: 'orchestrator', options: {} });
    return { missionId: result.missionId, status: result.status };
  },
});
manualCoordination.planningOperations = externalMcp.planningOperations;
runtimeHost.setExternalWorker(externalMcp.dispatch, missionId => {
  const row = sqlite.prepare("SELECT options FROM conversation_turns WHERE mission_id=? AND json_valid(options) AND json_type(options,'$.externalMcpRoles')='object' AND started_at IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(missionId) as {options:string}|undefined;
  return row ? JSON.parse(row.options).externalMcpRoles : undefined;
});
manualCoordination.setSharedPlanSync(sharedPlanSync, (agentId) => {
  try {
    const row = sqlite.prepare('SELECT conversation_id FROM manual_agents WHERE id = ?').get(agentId) as { conversation_id?: string } | undefined;
    const conversationId = row?.conversation_id;
    if (!conversationId) return undefined;
    return findPlanningHandoffSource(sqlite, 'manual', conversationId)?.planId;
  } catch {
    return undefined;
  }
});
const MAX_USAGE_WATERMARKS = 500;
const MAX_DURATION_WATERMARK_MS = 2_592_000_000;
const usageWatermarks = new Map<string, {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  costUsd: number;
  durationMs: number;
}>();
const pendingDurationHints = new Map<string, number>();
manualCoordination.setUsageHintResolver((agentId) => {
  try {
    const agent = manualConversationStore.agent(agentId);
    const summary = manualConversationStore.agentUsageSummary(agent);
    if (!summary.usageAvailable && summary.totalCostUsd === null && !(summary.durationMs > 0)) return undefined;
    const toInt = (n: number | null | undefined) =>
      typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.min(1_000_000_000, Math.round(n)) : undefined;
    const inputTokens = toInt(summary.inputTokens);
    const outputTokens = toInt(summary.outputTokens);
    const cachedTokens = toInt(summary.cachedTokens);
    const reasoningTokens = toInt(summary.reasoningTokens);
    const costUsd = typeof summary.totalCostUsd === 'number' && Number.isFinite(summary.totalCostUsd) && summary.totalCostUsd >= 0
      ? Math.min(100_000, Number(summary.totalCostUsd.toFixed(6)))
      : undefined;
    const rawDurationMs = typeof summary.durationMs === 'number' && Number.isFinite(summary.durationMs) && summary.durationMs >= 0
      ? Math.min(MAX_DURATION_WATERMARK_MS, Math.round(summary.durationMs))
      : 0;

    const prev = usageWatermarks.get(agentId);
    const deltaInput = Math.max(0, (inputTokens ?? 0) - (prev?.inputTokens ?? 0));
    const deltaOutput = Math.max(0, (outputTokens ?? 0) - (prev?.outputTokens ?? 0));
    const deltaCached = Math.max(0, (cachedTokens ?? 0) - (prev?.cachedTokens ?? 0));
    const deltaReasoning = Math.max(0, (reasoningTokens ?? 0) - (prev?.reasoningTokens ?? 0));
    const deltaCost = costUsd !== undefined
      ? Math.max(0, Number((costUsd - (prev?.costUsd ?? 0)).toFixed(6)))
      : undefined;
    const deltaDurationMs = Math.min(MAX_DURATION_WATERMARK_MS, Math.max(0, rawDurationMs - (prev?.durationMs ?? 0)));
    const totalTokens = Math.min(1_000_000_000, deltaInput + deltaOutput);
    const hasTokens = totalTokens > 0;
    const hasCost = deltaCost !== undefined && deltaCost > 0;
    const hasDuration = deltaDurationMs > 0;
    if (!hasTokens && !hasCost && !hasDuration) return undefined;

    if (usageWatermarks.has(agentId)) {
      usageWatermarks.delete(agentId);
    } else if (usageWatermarks.size >= MAX_USAGE_WATERMARKS) {
      const oldestKey = usageWatermarks.keys().next().value;
      if (oldestKey !== undefined) usageWatermarks.delete(oldestKey);
    }
    usageWatermarks.set(agentId, {
      inputTokens: Math.max(prev?.inputTokens ?? 0, inputTokens ?? 0),
      outputTokens: Math.max(prev?.outputTokens ?? 0, outputTokens ?? 0),
      cachedTokens: Math.max(prev?.cachedTokens ?? 0, cachedTokens ?? 0),
      reasoningTokens: Math.max(prev?.reasoningTokens ?? 0, reasoningTokens ?? 0),
      costUsd: Math.max(prev?.costUsd ?? 0, costUsd ?? 0),
      durationMs: Math.max(prev?.durationMs ?? 0, rawDurationMs),
    });

    if (hasDuration) {
      if (pendingDurationHints.has(agentId)) {
        pendingDurationHints.delete(agentId);
      } else if (pendingDurationHints.size >= MAX_USAGE_WATERMARKS) {
        const oldestKey = pendingDurationHints.keys().next().value;
        if (oldestKey !== undefined) pendingDurationHints.delete(oldestKey);
      }
      pendingDurationHints.set(agentId, deltaDurationMs);
    }

    if (!hasTokens && !hasCost) return undefined;

    return {
      ...(inputTokens !== undefined && deltaInput > 0 ? { inputTokens: deltaInput } : {}),
      ...(outputTokens !== undefined && deltaOutput > 0 ? { outputTokens: deltaOutput } : {}),
      ...(cachedTokens !== undefined && deltaCached > 0 ? { cachedTokens: deltaCached } : {}),
      ...(reasoningTokens !== undefined && deltaReasoning > 0 ? { reasoningTokens: deltaReasoning } : {}),
      ...(hasTokens ? { totalTokens } : {}),
      ...(hasCost ? { costUsd: deltaCost } : {}),
      ...(agent.model ? { model: agent.model.slice(0, 128) } : {}),
      ...(agent.runtimeType ? { provider: agent.runtimeType.slice(0, 64) } : {}),
    };
  } catch {
    return undefined;
  }
}, (agentId) => {
  usageWatermarks.delete(agentId);
  pendingDurationHints.delete(agentId);
}, (agentId) => {
  const durationMs = pendingDurationHints.get(agentId);
  pendingDurationHints.delete(agentId);
  return durationMs;
});
installPlanningShareWorkspaceRoutes(app, sqlite, authService, planningFence, planningHandoffOptions, {
  syncService: sharedPlanSync,
  onBeforeDeleteMirror: (workspaceId, planId) => cancelPlanningChat?.(workspaceId, planId),
});
app.get('/api/planning-source/:target/:targetId', (req, res) => {
  const target = String(req.params.target);
  if (target !== 'manual' && target !== 'orchestrator') return void res.status(400).json({ error: 'Invalid execution target.' });
  res.json(findPlanningHandoffSource(sqlite, target, String(req.params.targetId)));
});
installAttachmentRoutes(app, attachmentStore, (workspaceId) => isDeletionFenced('workspace', workspaceId));
export const orchestratorInteractions = registerOrchestratorInteractions(app, { sqlite, eventBus, runtimeHost, missionQuestions });

function routeParam(value: string | string[]): string {
  return Array.isArray(value) ? value[0] || '' : value;
}

function safeGetRuntimeCapabilities(): Record<string, RuntimeAdapterCapabilities> {
  return typeof (runtimeHost as { getAllAdapterCapabilities?: () => Record<string, RuntimeAdapterCapabilities> })?.getAllAdapterCapabilities === 'function'
    ? (runtimeHost as { getAllAdapterCapabilities: () => Record<string, RuntimeAdapterCapabilities> }).getAllAdapterCapabilities()
    : {};
}

type AgentProfileIdMap = Partial<Record<AgentRole, string>>;
type GatewayError = Error & { statusCode?: number; code?: string };
type AgentProfileRecord = AgentProfile & {
  createdAt?: string | null;
  updatedAt?: string | null;
  archivedAt?: string | null;
};
type AgentProfileBinding = {
  scopeType?: string;
  scopeId?: string;
  role?: AgentRole;
  profileId?: string;
  isDefault?: boolean;
  override?: AgentProfilePatch | null;
};

const PROFILE_ROUTE_POLICY_KEYS = [
  'selectionMode',
  'modelCatalogId',
  'accountProfileId',
  'reasoningLevel',
  'fallbackCatalogIds',
  'allowedCatalogIds',
  'allowedModelCatalogIds',
  'allowedAccountProfileIds',
  'allowedRuntimeTypes',
] as const;
const PROFILE_SELECTION_MODES = new Set(['auto', 'prefer', 'fixed']);
const PROFILE_REASONING_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const PROFILE_RUNTIME_TYPES = new Set(['codex', 'claude_code', 'antigravity', 'opencode', 'openai_compatible']);
const PROFILE_SCOPE_TYPES = new Set(['global', 'workspace', 'team_template']);

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function profileClientError(message: string, code = 'INVALID_AGENT_PROFILE'): GatewayError {
  const error = new Error(message) as GatewayError;
  error.statusCode = 400;
  error.code = code;
  return error;
}

function profileStoreError(message: string): GatewayError {
  const error = new Error(message) as GatewayError;
  error.statusCode = 503;
  error.code = 'PROFILE_STORE_UNAVAILABLE';
  return error;
}

function profileErrorStatus(error: unknown): number | undefined {
  const status = Number((error as GatewayError | undefined)?.statusCode);
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
}

function profileField(record: Record<string, any>, camel: string, snake: string): unknown {
  return record[camel] !== undefined ? record[camel] : record[snake];
}

function cleanProfileString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function safeProfileRoutePolicy(value: unknown): AgentProfileRoutePolicy | undefined {
  if (!isRecord(value)) return undefined;
  const policy: AgentProfileRoutePolicy = {};
  const selectionMode = cleanProfileString(value.selectionMode);
  if (selectionMode && PROFILE_SELECTION_MODES.has(selectionMode)) policy.selectionMode = selectionMode as AgentProfileRoutePolicy['selectionMode'];
  for (const key of ['modelCatalogId', 'accountProfileId'] as const) {
    const item = cleanProfileString(value[key]);
    if (item) policy[key] = item;
  }
  const reasoningLevel = cleanProfileString(value.reasoningLevel);
  if (reasoningLevel && PROFILE_REASONING_LEVELS.has(reasoningLevel)) policy.reasoningLevel = reasoningLevel as AgentProfileRoutePolicy['reasoningLevel'];
  for (const key of ['fallbackCatalogIds', 'allowedCatalogIds', 'allowedModelCatalogIds', 'allowedAccountProfileIds'] as const) {
    if (!Array.isArray(value[key])) continue;
    policy[key] = Array.from(new Set(value[key]
      .filter((item: unknown): item is string => typeof item === 'string' && Boolean(item.trim()))
      .map((item: string) => item.trim()))) as never;
  }
  if (Array.isArray(value.allowedRuntimeTypes)) {
    policy.allowedRuntimeTypes = Array.from(new Set(value.allowedRuntimeTypes
      .filter((item: unknown): item is string => typeof item === 'string' && PROFILE_RUNTIME_TYPES.has(item)))) as never;
  }
  return Object.keys(policy).length > 0 ? policy : undefined;
}

function safeAgentProfile(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const nested = isRecord(value.profile) ? value.profile : {};
  const source = { ...nested, ...value };
  const id = cleanProfileString(profileField(source, 'id', 'profile_id'));
  const roleValue = cleanProfileString(profileField(source, 'role', 'agent_role'))?.toLowerCase();
  if (!id || !roleValue || !isAgentRole(roleValue)) return null;
  const output: Record<string, unknown> = {
    id,
    name: cleanProfileString(source.name) || cleanProfileString(source.displayName) || `${roleValue} Agent`,
    role: roleValue,
    instructions: typeof source.instructions === 'string' ? source.instructions : '',
    capabilities: Array.isArray(source.capabilities)
      ? Array.from(new Set(source.capabilities.filter((item: unknown): item is string => typeof item === 'string' && Boolean(item.trim())).map((item: string) => item.trim())))
      : [],
  };
  for (const key of ['specialty', 'description'] as const) {
    const item = cleanProfileString(source[key]);
    if (item) output[key] = item;
  }
  const routePolicy = safeProfileRoutePolicy(source.routePolicy);
  const allowedRoutePolicy = safeProfileRoutePolicy(source.allowedRoutePolicy);
  if (routePolicy) output.routePolicy = routePolicy;
  if (allowedRoutePolicy) output.allowedRoutePolicy = allowedRoutePolicy;
  for (const key of ['createdAt', 'updatedAt', 'archivedAt'] as const) {
    const item = profileField(source, key, key.replace(/[A-Z]/g, (match) => `_${match.toLowerCase()}`));
    if (item !== undefined) output[key] = item ?? null;
  }
  return output;
}

function safeProfileOverride(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const output: Record<string, unknown> = {};
  for (const key of ['name', 'instructions', 'specialty', 'description'] as const) {
    if (Object.prototype.hasOwnProperty.call(value, key) && typeof value[key] === 'string') output[key] = value[key].trim();
  }
  if (Object.prototype.hasOwnProperty.call(value, 'capabilities') && Array.isArray(value.capabilities)) {
    output.capabilities = Array.from(new Set(value.capabilities
      .filter((item: unknown): item is string => typeof item === 'string' && Boolean(item.trim()))
      .map((item: string) => item.trim())));
  }
  const routePolicy = safeProfileRoutePolicy(value.routePolicy);
  const allowedRoutePolicy = safeProfileRoutePolicy(value.allowedRoutePolicy);
  if (routePolicy) output.routePolicy = routePolicy;
  if (allowedRoutePolicy) output.allowedRoutePolicy = allowedRoutePolicy;
  return Object.keys(output).length > 0 ? output : undefined;
}

function safeProfileBinding(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const scopeType = cleanProfileString(profileField(value, 'scopeType', 'scope_type'))?.toLowerCase();
  const scopeId = cleanProfileString(profileField(value, 'scopeId', 'scope_id'));
  const roleValue = cleanProfileString(profileField(value, 'role', 'agent_role'))?.toLowerCase();
  const profileId = cleanProfileString(profileField(value, 'profileId', 'profile_id'));
  if (!scopeType || !PROFILE_SCOPE_TYPES.has(scopeType) || !scopeId || !roleValue || !isAgentRole(roleValue) || !profileId) return null;
  const output: Record<string, unknown> = { scopeType, scopeId, role: roleValue, profileId };
  const isDefault = value.isDefault ?? value.is_default;
  if (typeof isDefault === 'boolean' || isDefault === 0 || isDefault === 1) output.isDefault = Boolean(isDefault);
  const override = safeProfileOverride(value.override ?? value.profileOverride ?? value.profile_override);
  if (override) output.override = override;
  return output;
}

function normalizeAgentProfileIds(value: unknown): AgentProfileIdMap | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw profileClientError('agentProfileIds must be an object keyed by fixed agent roles.');
  const result: AgentProfileIdMap = {};
  const seen = new Set<AgentRole>();
  for (const [rawRole, rawId] of Object.entries(value)) {
    const role = rawRole.toLowerCase();
    if (!isAgentRole(role)) throw profileClientError(`Unknown agent profile role '${rawRole}'.`);
    const canonicalRole = role as AgentRole;
    if (seen.has(canonicalRole)) throw profileClientError(`Duplicate agent profile role '${rawRole}'.`);
    if (typeof rawId !== 'string' || !rawId.trim()) throw profileClientError(`Agent profile ID for role '${canonicalRole}' must be a non-empty string.`);
    seen.add(canonicalRole);
    switch (canonicalRole) {
      case 'orchestrator':
        result.orchestrator = rawId.trim();
        break;
      case 'builder':
        result.builder = rawId.trim();
        break;
      case 'reviewer':
        result.reviewer = rawId.trim();
        break;
      case 'researcher':
        result.researcher = rawId.trim();
        break;
      case 'qa':
        result.qa = rawId.trim();
        break;
    }
  }
  return result;
}

function normalizeProfileRoutePolicyInput(value: unknown, key: string): AgentProfileRoutePolicy | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw profileClientError(`${key} must be an object.`);
  const policy = safeProfileRoutePolicy(value);
  for (const field of PROFILE_ROUTE_POLICY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, field) || value[field] === undefined) continue;
    if (['selectionMode', 'modelCatalogId', 'accountProfileId', 'reasoningLevel'].includes(field)
      && typeof value[field] !== 'string') throw profileClientError(`${key}.${field} must be a string.`);
    if (['fallbackCatalogIds', 'allowedCatalogIds', 'allowedModelCatalogIds', 'allowedAccountProfileIds', 'allowedRuntimeTypes'].includes(field)
      && (!Array.isArray(value[field]) || value[field].some((item: unknown) => typeof item !== 'string' || !item.trim()))) {
      throw profileClientError(`${key}.${field} must be an array of non-empty strings.`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(value, 'selectionMode')
    && (typeof value.selectionMode !== 'string' || !PROFILE_SELECTION_MODES.has(value.selectionMode.trim()))) {
    throw profileClientError(`${key}.selectionMode is invalid.`);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'reasoningLevel')
    && (typeof value.reasoningLevel !== 'string' || !PROFILE_REASONING_LEVELS.has(value.reasoningLevel.trim().toLowerCase()))) {
    throw profileClientError(`${key}.reasoningLevel is invalid.`);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'allowedRuntimeTypes')
    && Array.isArray(value.allowedRuntimeTypes)
    && value.allowedRuntimeTypes.some((item: unknown) => typeof item !== 'string' || !PROFILE_RUNTIME_TYPES.has(item))) {
    throw profileClientError(`${key}.allowedRuntimeTypes contains an unknown runtime.`);
  }
  return policy;
}

function normalizeAgentProfileInput(value: unknown, fallbackRole?: AgentRole, id?: string): AgentProfile {
  if (!isRecord(value)) throw profileClientError('Agent profile must be a JSON object.');
  const rawRole = value.role ?? fallbackRole;
  if (!isAgentRole(rawRole)) throw profileClientError('Agent profile role must be one of the fixed core roles.');
  const role = String(rawRole).toLowerCase() as AgentRole;
  const profileId = id || cleanProfileString(value.id) || cleanProfileString(value.profileId) || crypto.randomUUID();
  if (value.id !== undefined && (typeof value.id !== 'string' || !value.id.trim())) throw profileClientError('Agent profile id must be a non-empty string.');
  if (value.profileId !== undefined && (typeof value.profileId !== 'string' || !value.profileId.trim())) throw profileClientError('Agent profile id must be a non-empty string.');
  if (value.name !== undefined && (typeof value.name !== 'string' || !value.name.trim())) throw profileClientError('Agent profile name must be a non-empty string.');
  normalizeProfileRoutePolicyInput(value.routePolicy, 'routePolicy');
  normalizeProfileRoutePolicyInput(value.allowedRoutePolicy, 'allowedRoutePolicy');
  try {
    return normalizeAgentProfile({ ...value, id: profileId, role }, role);
  } catch (error) {
    throw profileClientError(error instanceof Error ? error.message : 'Agent profile is invalid.');
  }
}

function normalizeAgentProfilePatch(value: unknown, current: AgentProfile): AgentProfilePatch {
  if (!isRecord(value)) throw profileClientError('Agent profile patch must be a JSON object.');
  if (Object.prototype.hasOwnProperty.call(value, 'role')) {
    if (!isAgentRole(value.role) || String(value.role).toLowerCase() !== current.role) {
      throw profileClientError(`Agent profile role is immutable and must remain '${current.role}'.`, 'PROFILE_ROLE_IMMUTABLE');
    }
  }
  if (Object.prototype.hasOwnProperty.call(value, 'id') || Object.prototype.hasOwnProperty.call(value, 'profileId')) {
    const requestedId = value.id ?? value.profileId;
    if (typeof requestedId !== 'string' || requestedId.trim() !== current.id) {
      throw profileClientError('Agent profile id is immutable.', 'PROFILE_ID_IMMUTABLE');
    }
  }
  const merged = normalizeAgentProfile({ ...current, ...value, id: current.id, role: current.role }, current.role);
  const patch: AgentProfilePatch = {};
  for (const key of ['name', 'instructions', 'capabilities', 'specialty', 'description', 'routePolicy', 'allowedRoutePolicy'] as const) {
    if (Object.prototype.hasOwnProperty.call(value, key)) patch[key] = merged[key] as never;
  }
  return patch;
}

async function listStoredAgentProfiles(includeArchived = false): Promise<unknown[]> {
  const result = await workspaceManager.listAgentProfiles({ includeArchived });
  return result;
}

async function getStoredAgentProfile(id: string, includeArchived = false): Promise<unknown | null> {
  return await workspaceManager.getAgentProfile(id, { includeArchived }) ?? null;
}

async function callStoredProfileMutation(name: 'createAgentProfile' | 'updateAgentProfile' | 'archiveAgentProfile', ...args: any[]): Promise<unknown> {
  if (name === 'createAgentProfile') return workspaceManager.createAgentProfile(args[0]);
  if (name === 'updateAgentProfile') return workspaceManager.updateAgentProfile(args[0], args[1]);
  return workspaceManager.archiveAgentProfile(args[0]);
}

async function listStoredAgentProfileBindings(scopeType: string, scopeId: string): Promise<unknown[]> {
  return workspaceManager.listAgentProfileBindings({ scopeType: scopeType as any, scopeId });
}

async function listStoredAgentProfileBindingsIfAvailable(scopeType: string, scopeId: string): Promise<unknown[]> {
  return listStoredAgentProfileBindings(scopeType, scopeId);
}

async function bindStoredAgentProfile(input: Record<string, unknown>): Promise<unknown> {
  return workspaceManager.bindAgentProfile(input as any);
}

async function unbindStoredAgentProfile(scopeType: string, scopeId: string, role: AgentRole, profileId?: string): Promise<unknown> {
  if (profileId) return workspaceManager.unbindAgentProfile({ scopeType: scopeType as any, scopeId, role, profileId });
  return workspaceManager.unbindAgentProfile(scopeType as any, scopeId, role);
}

async function resolveStoredAgentProfileForMission(missionId: string, role: AgentRole, profileId?: string): Promise<unknown> {
  return workspaceManager.resolveAgentProfileForMission(missionId, role, undefined, profileId as string);
}

async function validateAgentProfileIds(
  profileIds: AgentProfileIdMap | undefined,
  missionId?: string,
): Promise<AgentProfileIdMap | undefined> {
  if (profileIds === undefined) return undefined;
  for (const role of AGENT_ROLES) {
    const id = profileIds[role];
    if (!id) continue;
    const stored = missionId
      ? await resolveStoredAgentProfileForMission(missionId, role, id)
      : await getStoredAgentProfile(id);
    const profileValue = isRecord(stored) && isRecord(stored.profile) ? stored.profile : stored;
    const safe = safeAgentProfile(profileValue);
    if (!safe) throw profileClientError(`Agent profile '${id}' was not found for fixed role '${role}'.`, 'AGENT_PROFILE_NOT_FOUND');
    if (String(safe.role) !== role) throw profileClientError(`Agent profile '${id}' is assigned to fixed role '${safe.role}', not '${role}'.`, 'AGENT_PROFILE_ROLE_MISMATCH');
    if (safe.archivedAt) throw profileClientError(`Agent profile '${id}' is archived and cannot be selected.`, 'AGENT_PROFILE_ARCHIVED');
    const resolvedId = String(safe.id);
    if (resolvedId !== id) throw profileClientError(`Agent profile '${id}' could not be resolved for fixed role '${role}'.`, 'AGENT_PROFILE_NOT_FOUND');
  }
  return profileIds;
}

const ACTIVE_MISSION_STATUSES = new Set([
  'planning',
  'ready',
  'running',
  'waiting_for_approval',
  'applying',
  'reviewing',
  'verifying',
  'revising',
]);
const TERMINAL_MISSION_STATUSES = new Set(['completed', 'failed', 'cancelled']);
// A newly accepted mission is kept in `planning` until its durable command is
// claimed and the orchestrator has materialized the first turn. Keeping this
// status drainable lets the existing command lifecycle do the actual work
// without making the HTTP request wait for provider startup.
const DRAINABLE_MISSION_STATUSES = new Set(['draft', 'ready', 'planning', 'blocked', ...TERMINAL_MISSION_STATUSES]);
const missionDrains = new Map<string, Promise<void>>();
const missionTurnOperations = new Map<string, Set<Promise<void>>>();
const missionStartIdempotencyOperations = new Map<string, Promise<Record<string, unknown>>>();

type MissionStartStage = 'durability' | 'routing' | 'orchestration';

function formatMissionStartError(stage: MissionStartStage, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `Mission start failed during ${stage}: ${message}`;
}

function missionStartIdempotencyKey(value: unknown): string | undefined {
  const raw = String(value || '').trim();
  return raw ? `mission-start:${raw}` : undefined;
}

type MissionExecutionMode = import('@atris-agent-code/domain').ExecutionMode;
type MissionAutomationPolicy = import('@atris-agent-code/domain').MissionAutomationPolicy;

const AUTOMATION_ACTIONS = new Set([
  'plan', 'fileWrite', 'deleteFiles', 'commandExecution', 'packageInstall',
  'gitCommit', 'databaseMigration', 'workspaceApply', 'gitPush', 'pullRequest',
]);
const AUTOMATION_DECISIONS = new Set(['ask', 'review', 'auto', 'deny']);

function automationPolicyError(message: string): GatewayError {
  const error = new Error(message) as GatewayError;
  error.statusCode = 400;
  error.code = 'INVALID_AUTOMATION_POLICY';
  return error;
}

function normalizeExecutionModeValue(value: unknown): MissionExecutionMode | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = String(value).trim().toLowerCase().replace(/-/g, '_');
  if (normalized === 'review_driven' || normalized === 'balanced' || normalized === 'autonomous' || normalized === 'candidate') {
    return normalized;
  }
  throw automationPolicyError(`Invalid execution mode: ${String(value)}`);
}

function executionModeFromTrustMode(value: unknown): MissionExecutionMode | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = String(value).trim().toLowerCase().replace(/-/g, '_');
  if (normalized === 'review driven' || normalized === 'review_driven' || normalized === 'review') return 'review_driven';
  if (normalized === 'balanced') return 'balanced';
  if (normalized === 'autonomous' || normalized === 'auto') return 'autonomous';
  if (normalized === 'candidate') return 'candidate';
  throw automationPolicyError(`Invalid trust mode: ${String(value)}`);
}

function requestedExecutionMode(body: Record<string, any>): MissionExecutionMode | undefined {
  return normalizeExecutionModeValue(body.executionMode) || executionModeFromTrustMode(body.trustMode);
}

function hasExplicitAutomationPolicy(body: unknown): boolean {
  if (!isRecord(body)) return false;
  return ['trustMode', 'executionMode', 'automationSettings', 'automationOverrides', 'trustProfile', 'executionStrategy']
    .some((field) => body[field] !== undefined);
}

function parseStoredAutomationPolicy(value: unknown): MissionAutomationPolicy | undefined {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  if (!isRecord(value)) return undefined;
  const profile = value.profile;
  const strategy = value.strategy;
  if ((profile !== 'ask' && profile !== 'review' && profile !== 'auto')
    || (strategy !== 'standard' && strategy !== 'candidate')) return undefined;
  return { profile, strategy, overrides: isRecord(value.overrides) ? { ...value.overrides } : {} } as MissionAutomationPolicy;
}

function normalizeAutomationPolicy(body: Record<string, any>, inherited?: MissionAutomationPolicy): MissionAutomationPolicy {
  const explicitMode = requestedExecutionMode(body);
  const profile = body.trustProfile !== undefined
    ? (body.trustProfile === 'ask' || body.trustProfile === 'review' || body.trustProfile === 'auto'
      ? body.trustProfile
      : (() => { throw automationPolicyError(`Invalid trust profile: ${String(body.trustProfile)}`); })())
    : explicitMode === 'autonomous' ? 'auto'
      : explicitMode === 'review_driven' ? 'ask'
        : explicitMode ? 'review' : inherited?.profile || 'review';
  const strategyValue = body.executionStrategy !== undefined
    ? body.executionStrategy
    : explicitMode ? (explicitMode === 'candidate' ? 'candidate' : 'standard') : inherited?.strategy || 'standard';
  if (strategyValue !== 'candidate' && strategyValue !== 'standard') {
    throw automationPolicyError(`Invalid execution strategy: ${String(strategyValue)}`);
  }

  const overrides: Record<string, string> = { ...(inherited?.overrides || {}) };
  if (body.automationSettings !== undefined) {
    if (!isRecord(body.automationSettings)) throw automationPolicyError('automationSettings must be an object.');
    for (const [action, enabled] of Object.entries(body.automationSettings)) {
      if (!AUTOMATION_ACTIONS.has(action) || (enabled !== null && typeof enabled !== 'boolean')) {
        throw automationPolicyError(`Invalid automation setting: ${action}`);
      }
      if (enabled === null) delete overrides[action];
      else overrides[action] = enabled ? 'auto' : 'ask';
    }
  }
  if (body.automationOverrides !== undefined) {
    if (!isRecord(body.automationOverrides)) throw automationPolicyError('automationOverrides must be an object.');
    for (const [action, decision] of Object.entries(body.automationOverrides)) {
      if (!AUTOMATION_ACTIONS.has(action) || !AUTOMATION_DECISIONS.has(String(decision))) {
        throw automationPolicyError(`Invalid automation override: ${action}`);
      }
      overrides[action] = String(decision);
    }
  }
  return { profile, strategy: strategyValue, overrides } as MissionAutomationPolicy;
}

function executionModeForNewMission(body: Record<string, any>, policy: MissionAutomationPolicy): MissionExecutionMode {
  return requestedExecutionMode(body)
    || (body.trustProfile === 'auto' ? 'autonomous' : body.trustProfile === 'ask' ? 'review_driven' : policy.strategy === 'candidate' ? 'candidate' : 'balanced');
}

function normalizeMissionStartOptions(body: Record<string, any>, automationPolicy?: unknown): Record<string, any> {
  const modelCatalogId = typeof body.modelCatalogId === 'string' && body.modelCatalogId.trim()
    ? body.modelCatalogId.trim()
    : typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
  const agentProfileIds = normalizeAgentProfileIds(body.agentProfileIds);
  return {
    ...normalizeOrchestratorRequestOptions(body),
    ...(body.externalMcpRoles !== undefined ? {externalMcpRoles:body.externalMcpRoles} : {}),
    modelCatalogId,
    accountProfileId: typeof body.accountProfileId === 'string' && body.accountProfileId.trim() ? body.accountProfileId.trim() : undefined,
    orchestratorModelCatalogId: typeof body.orchestratorModelCatalogId === 'string' ? body.orchestratorModelCatalogId.trim() || undefined : undefined,
    orchestratorReasoningLevel: typeof body.orchestratorReasoningLevel === 'string' ? body.orchestratorReasoningLevel.trim().toLowerCase() : undefined,
    reasoningLevel: typeof body.reasoningLevel === 'string' && body.reasoningLevel.trim() ? body.reasoningLevel.trim().toLowerCase() : undefined,
    fallbackCatalogIds: normalizeFallbackCatalogIds(body.fallbackCatalogIds, modelCatalogId),
    routeSelectionMode: body.routeSelectionMode,
    routeRole: body.routeRole,
    routeScope: body.routeScope,
    targetRole: body.targetRole,
    command: body.command,
    teamTemplate: body.teamTemplate,
    executionMode: requestedExecutionMode(body),
    trustMode: body.trustMode,
    automationSettings: body.automationSettings,
    automationOverrides: body.automationOverrides,
    trustProfile: body.trustProfile,
    executionStrategy: body.executionStrategy,
    agentProfileIds,
    automationPolicy,
    clientMessageId: body.clientMessageId,
  };
}

function missionStartRequestHash(missionId: string, content: string, options: Record<string, any>): string {
  const { clientMessageId: _clientMessageId, idempotencyKey: _idempotencyKey, ...requestOptions } = options;
  return turnRequestHash(missionId, content, 'start', requestOptions);
}

function missionStartRequestMatches(existing: any, content: string, options: Record<string, any>): boolean {
  if (!existing) return false;
  if (existing.content !== content) return false;
  if (!existing.request_hash) return true;
  return existing.request_hash === missionStartRequestHash(existing.mission_id, content, options);
}

function queuedMissionStartDto(mission: any, turn: any, command: any, duplicate = false): Record<string, unknown> {
  return {
    accepted: true,
    duplicate,
    missionId: mission.id,
    turnId: turn.id,
    commandId: command.id,
    planId: mission.planId || null,
    tasks: [],
    status: mission.status,
    turn: turnDto(turn, command),
  };
}

function trackMissionTurn<T>(missionId: string, operation: () => Promise<T>): Promise<T> {
  const operationPromise = Promise.resolve().then(operation);
  const tracked = operationPromise.then(() => undefined, () => undefined).finally(() => {
    const operations = missionTurnOperations.get(missionId);
    operations?.delete(tracked);
    if (operations && operations.size === 0) missionTurnOperations.delete(missionId);
  });
  const operations = missionTurnOperations.get(missionId) || new Set<Promise<void>>();
  operations.add(tracked);
  missionTurnOperations.set(missionId, operations);
  return operationPromise;
}

async function waitForMissionTurns(missionId: string): Promise<void> {
  while (true) {
    const operations = missionTurnOperations.get(missionId);
    if (!operations || operations.size === 0) return;
    await Promise.all([...operations]);
  }
}

function stableJson(value: unknown): string {
  const canonicalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonicalize);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item as Record<string, unknown>)
      .filter(([, child]) => child !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonicalize(child)]));
    return item;
  };
  return JSON.stringify(canonicalize(value));
}

function turnRequestHash(missionId: string, content: string, delivery: string, options: Record<string, unknown>): string {
  return createHash('sha256').update(`${missionId}\n${content}\n${delivery}\n${stableJson(options)}`).digest('hex');
}

function turnDto(turn: any, command?: any): Record<string, unknown> {
  const options = typeof turn.options === 'string' ? JSON.parse(turn.options || '{}') : turn.options || {};
  return {
    id: turn.id,
    missionId: turn.mission_id,
    commandId: turn.command_id || command?.id || null,
    content: turn.content,
    delivery: turn.delivery,
    options: { ...options, attachments: publicAttachmentRefs(options.attachments) },
    attachments: publicAttachmentRefs(options.attachments),
    status: turn.status,
    priorityPending: turn.status === 'pending_priority',
    createdAt: turn.created_at,
    startedAt: turn.started_at || null,
    completedAt: turn.completed_at || null,
  };
}

function emitTurnEvent(event: AgentEvent): void {
  if (event.type === 'user_message' || event.type === 'turn_queued') {
    const turn = event.turnId ? sqlite.prepare('SELECT options FROM conversation_turns WHERE id = ?').get(event.turnId) as { options: string } | undefined : undefined;
    if (turn) Object.assign(event, { attachments: publicAttachmentRefs(JSON.parse(turn.options || '{}').attachments) });
  }
  eventBus.emit(event);
}

function publicAttachmentRefs(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(({ providerPath: _path, dataBase64: _data, ...ref }) => ref) : [];
}

function resolveTurnAttachments(options: Record<string, any>, workspaceId: string): Record<string, any> {
  const normalized = normalizeOrchestratorRequestOptions(options);
  if (options.externalMcpRoles !== undefined) externalMcp.validateRoles(workspaceId, options.externalMcpRoles);
  return { ...options, ...normalized, attachments: attachmentStore.resolve(normalized.attachmentIds, workspaceId) };
}

function activeRunIsResearchOnly(missionId: string): boolean {
  const rows = sqlite.prepare(`SELECT r.status, r.plan_id, t.assigned_role AS role
    FROM mission_runs r
    LEFT JOIN tasks t ON t.mission_id = r.mission_id AND t.plan_id = r.plan_id
    WHERE r.mission_id = ? AND r.status IN ('starting', 'running', 'stopping')`).all(missionId) as Array<{ status: string; plan_id: string | null; role: string | null }>;
  if (rows.length === 0) return false;
  if (rows.some((row) => row.status === 'starting' || row.plan_id === null)) return true;
  return rows.every((row) => row.role === 'researcher');
}

function applyMissionPolicyAtTurnClaim(missionId: string, options: Record<string, any>): void {
  if (!hasExplicitAutomationPolicy(options)) return;
  const current = sqlite.prepare('SELECT execution_mode, automation_policy FROM missions WHERE id = ?').get(missionId) as {
    execution_mode: MissionExecutionMode;
    automation_policy: unknown;
  } | undefined;
  if (!current) throw new Error('Mission not found while claiming the queued turn.');
  const policy = normalizeAutomationPolicy(options, parseStoredAutomationPolicy(current.automation_policy));
  const selectedMode = requestedExecutionMode(options) || current.execution_mode || executionModeForNewMission(options, policy);
  sqlite.prepare('UPDATE missions SET execution_mode = ?, automation_policy = ?, updated_at = ? WHERE id = ?')
    .run(selectedMode, JSON.stringify(policy), new Date().toISOString(), missionId);
}

async function startDurableTurn(command: any, turn: any): Promise<void> {
  const now = new Date().toISOString();
  const runId = crypto.randomUUID();
  let stage: MissionStartStage = 'durability';
  try {
    sqlite.transaction(() => {
      const commandState = sqlite.prepare('SELECT status FROM mission_commands WHERE id = ?').get(command.id) as { status: string } | undefined;
      if (commandState?.status !== 'processing') throw new Error('The queued command is no longer claimable.');
      const transitioned = sqlite.prepare("UPDATE conversation_turns SET status = 'starting', started_at = ? WHERE id = ? AND status IN ('queued', 'pending_priority')")
        .run(now, turn.id) as { changes: number };
      if (transitioned.changes !== 1) throw new Error('The queued turn was cancelled before execution started.');
      sqlite.prepare("INSERT INTO mission_runs (id, mission_id, turn_id, command_id, status, started_at, heartbeat_at) VALUES (?, ?, ?, ?, 'starting', ?, ?)")
        .run(runId, command.mission_id, turn.id, command.id, now, now);
      sqlite.prepare("UPDATE missions SET active_run_id = ?, status = CASE WHEN status = 'cancelled' THEN status ELSE 'planning' END, completed_at = CASE WHEN status = 'cancelled' THEN completed_at ELSE NULL END, updated_at = ? WHERE id = ?")
        .run(runId, now, command.mission_id);
    })();
    const mission = await workspaceManager.getMission(command.mission_id);
    if (!mission) throw new Error('Mission not found while resolving attachments.');
    const options = resolveTurnAttachments(turn.options ? JSON.parse(turn.options) : {}, mission.workspaceId);
    stage = 'routing';
    emitTurnEvent({ id: crypto.randomUUID(), type: 'user_message', missionId: command.mission_id, turnId: turn.id,
      content: turn.content, clientMessageId: options.clientMessageId, timestamp: now });
    emitTurnEvent({ id: crypto.randomUUID(), type: 'turn_started', missionId: command.mission_id, turnId: turn.id, runId,
      content: turn.content, delivery: turn.delivery, timestamp: now });
    await configureMissionRouting(command.mission_id, options);
    stage = 'orchestration';
    const result = await orchestrator.startMission(command.mission_id, turn.content, { ...supervisorStartOptions(options), turnId: turn.id, runId });
    sqlite.transaction(() => {
      const run = sqlite.prepare("SELECT status FROM mission_runs WHERE id = ? AND mission_id = ?").get(runId, command.mission_id) as { status: string } | undefined;
      const mission = sqlite.prepare('SELECT active_run_id FROM missions WHERE id = ?').get(command.mission_id) as { active_run_id: string | null } | undefined;
      if (run?.status !== 'starting' || mission?.active_run_id !== runId) return;
      sqlite.prepare("UPDATE mission_commands SET status = 'completed', processed_at = ? WHERE id = ? AND status = 'processing'").run(new Date().toISOString(), command.id);
      sqlite.prepare("UPDATE conversation_turns SET status = 'running' WHERE id = ? AND status = 'starting'").run(turn.id);
      sqlite.prepare("UPDATE mission_runs SET status = 'running', plan_id = ?, heartbeat_at = ? WHERE id = ? AND status = 'starting'")
        .run(result.planId || null, new Date().toISOString(), runId);
    })();
  } catch (error: any) {
    const failedAt = new Date().toISOString();
    const failure = formatMissionStartError(stage, error);
    sqlite.transaction(() => {
      sqlite.prepare("UPDATE mission_commands SET status = 'failed', processed_at = ?, error = ? WHERE id = ? AND status = 'processing'").run(failedAt, failure, command.id);
      sqlite.prepare("UPDATE conversation_turns SET status = 'failed', completed_at = ? WHERE id = ? AND status IN ('starting', 'running')").run(failedAt, turn.id);
      sqlite.prepare("UPDATE mission_runs SET status = 'failed', completed_at = ?, error = ? WHERE id = ? AND status IN ('starting', 'running', 'stopping')").run(failedAt, failure, runId);
      sqlite.prepare("UPDATE missions SET active_run_id = NULL, status = CASE WHEN status IN ('completed', 'cancelled') THEN status ELSE 'failed' END, completed_at = CASE WHEN status IN ('completed', 'cancelled') THEN completed_at ELSE ? END, updated_at = ? WHERE id = ? AND active_run_id = ?")
        .run(failedAt, failedAt, command.mission_id, runId);
    })();
    throw error;
  }
}

function drainMissionCommands(missionId: string): Promise<void> {
  const existing = missionDrains.get(missionId);
  if (existing) return existing;
  const drain = (async () => {
    while (true) {
      const mission = await workspaceManager.getMission(missionId);
      if (!mission || !DRAINABLE_MISSION_STATUSES.has(String(mission.status))) return;
      const claimed = sqlite.transaction(() => {
        const activeRun = sqlite.prepare("SELECT id FROM mission_runs WHERE mission_id = ? AND status IN ('starting', 'running', 'stopping') LIMIT 1").get(missionId);
        if (activeRun) return null;
        const candidate = sqlite.prepare(`SELECT * FROM mission_commands WHERE mission_id = ? AND status = 'pending'
          ORDER BY priority DESC, created_at, id LIMIT 1`).get(missionId) as any;
        if (!candidate) return null;
        const turn = sqlite.prepare('SELECT options FROM conversation_turns WHERE id = ?').get(candidate.turn_id) as { options: unknown } | undefined;
        if (!turn) {
          sqlite.prepare("UPDATE mission_commands SET status = 'failed', processed_at = ?, error = 'Conversation turn is missing' WHERE id = ? AND status = 'pending'")
            .run(new Date().toISOString(), candidate.id);
          return null;
        }
        const claim = sqlite.prepare("UPDATE mission_commands SET status = 'processing', claimed_at = ?, attempt_count = attempt_count + 1 WHERE id = ? AND status = 'pending'")
          .run(new Date().toISOString(), candidate.id) as { changes: number };
        if (claim.changes !== 1) return null;
        const options = typeof turn.options === 'string' ? JSON.parse(turn.options || '{}') : (isRecord(turn.options) ? turn.options : {});
        applyMissionPolicyAtTurnClaim(missionId, options);
        return candidate;
      })();
      const command = claimed as any;
      if (!command) return;
      const turn = sqlite.prepare('SELECT * FROM conversation_turns WHERE id = ?').get(command.turn_id) as any;
      if (!turn) {
        sqlite.prepare("UPDATE mission_commands SET status = 'failed', processed_at = ?, error = 'Conversation turn is missing' WHERE id = ?")
          .run(new Date().toISOString(), command.id);
        continue;
      }
      await trackMissionTurn(missionId, () => startDurableTurn(command, turn));
      const active = sqlite.prepare("SELECT id FROM mission_runs WHERE mission_id = ? AND status IN ('starting', 'running', 'stopping') LIMIT 1").get(missionId);
      if (active) return;
    }
  })().catch((error) => console.warn('[API Gateway] Failed to drain mission command:', error))
    .finally(() => missionDrains.delete(missionId));
  missionDrains.set(missionId, drain);
  return drain;
}

async function startMissionWithDurability(missionId: string, content: string, options: Record<string, any>, idempotencyKey?: string): Promise<any> {
  const requestHash = turnRequestHash(missionId, content, 'start', options);
  if (idempotencyKey) {
    const existing = sqlite.prepare('SELECT * FROM conversation_turns WHERE mission_id = ? AND idempotency_key = ?').get(missionId, idempotencyKey) as any;
    if (existing) {
      if (existing.request_hash !== requestHash) throw Object.assign(new Error('Idempotency key was already used for a different start.'), { statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
      return { accepted: true, duplicate: true, missionId, turnId: existing.id, turn: turnDto(existing) };
    }
  }
  const now = new Date().toISOString();
  const turnId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  let stage: MissionStartStage = 'durability';
  try {
    sqlite.transaction(() => {
      const activeRun = sqlite.prepare("SELECT id FROM mission_runs WHERE mission_id = ? AND status IN ('starting', 'running', 'stopping') LIMIT 1").get(missionId);
      if (activeRun) {
        const error = new Error('The current conversation turn is still running. Queue a follow-up instead.');
        Object.assign(error, { code: 'TURN_ALREADY_RUNNING' });
        throw error;
      }
      applyMissionPolicyAtTurnClaim(missionId, options);
      sqlite.prepare(`INSERT INTO conversation_turns
        (id, mission_id, content, delivery, options, status, created_at, started_at, idempotency_key, request_hash)
        VALUES (?, ?, ?, 'queue', ?, 'starting', ?, ?, ?, ?)`).run(turnId, missionId, content, JSON.stringify(options), now, now, idempotencyKey || null, requestHash);
      sqlite.prepare(`INSERT INTO mission_runs (id, mission_id, turn_id, status, started_at, heartbeat_at)
        VALUES (?, ?, ?, 'starting', ?, ?)`).run(runId, missionId, turnId, now, now);
      sqlite.prepare("UPDATE missions SET active_run_id = ?, status = CASE WHEN status = 'cancelled' THEN status ELSE 'planning' END, completed_at = CASE WHEN status = 'cancelled' THEN completed_at ELSE NULL END, updated_at = ? WHERE id = ?")
        .run(runId, now, missionId);
    })();
    emitTurnEvent({ id: crypto.randomUUID(), type: 'user_message', missionId, turnId,
      clientMessageId: options.clientMessageId, content, timestamp: now });
    emitTurnEvent({ id: crypto.randomUUID(), type: 'turn_started', missionId, turnId, runId,
      content, delivery: 'queue', timestamp: now });
    stage = 'orchestration';
    const result = await orchestrator.startMission(missionId, content, { ...supervisorStartOptions(options), turnId, runId });
    sqlite.transaction(() => {
      const run = sqlite.prepare("SELECT status FROM mission_runs WHERE id = ? AND mission_id = ?").get(runId, missionId) as { status: string } | undefined;
      const mission = sqlite.prepare('SELECT active_run_id FROM missions WHERE id = ?').get(missionId) as { active_run_id: string | null } | undefined;
      if (run?.status !== 'starting' || mission?.active_run_id !== runId) return;
      sqlite.prepare("UPDATE conversation_turns SET status = 'running' WHERE id = ? AND status = 'starting'").run(turnId);
      sqlite.prepare("UPDATE mission_runs SET status = 'running', plan_id = ?, heartbeat_at = ? WHERE id = ? AND status = 'starting'")
        .run(result.planId || null, new Date().toISOString(), runId);
    })();
    return result;
  } catch (error: any) {
    const failedAt = new Date().toISOString();
    const failure = formatMissionStartError(stage, error);
    sqlite.transaction(() => {
      sqlite.prepare("UPDATE conversation_turns SET status = 'failed', completed_at = ? WHERE id = ? AND status IN ('starting', 'running')").run(failedAt, turnId);
      sqlite.prepare("UPDATE mission_runs SET status = 'failed', completed_at = ?, error = ? WHERE id = ? AND status IN ('starting', 'running', 'stopping')")
        .run(failedAt, failure, runId);
      sqlite.prepare("UPDATE missions SET active_run_id = NULL, status = CASE WHEN status IN ('completed', 'cancelled') THEN status ELSE 'failed' END, completed_at = CASE WHEN status IN ('completed', 'cancelled') THEN completed_at ELSE ? END, updated_at = ? WHERE id = ? AND active_run_id = ?")
        .run(failedAt, failedAt, missionId, runId);
    })();
    throw error;
  }
}

type DurableMissionRetryContext = {
  missionId: string;
  planId: string;
  taskIds: string[];
  turnId: string;
  commandId: string;
  runId: string;
};

function missionRetryError(message: string, statusCode = 400, code = 'MISSION_RETRY_UNAVAILABLE'): GatewayError {
  const error = new Error(message) as GatewayError;
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function createDurableMissionRetry(missionId: string, requestedTaskIds?: string[]): DurableMissionRetryContext {
  if (isDeletionFenced('mission', missionId)) {
    throw missionRetryError('Conversation deletion is in progress.', 409, 'DELETION_IN_PROGRESS');
  }

  const now = new Date().toISOString();
  const turnId = crypto.randomUUID();
  const commandId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const retryContent = requestedTaskIds?.length ? 'Retry selected failed mission tasks.' : 'Retry failed mission tasks.';
  const previousOptions = sqlite.prepare(`SELECT t.options FROM conversation_turns t JOIN mission_runs r ON r.turn_id = t.id
    WHERE r.mission_id = ? AND r.plan_id = (SELECT plan_id FROM missions WHERE id = ?) ORDER BY r.started_at DESC LIMIT 1`).get(missionId, missionId) as { options: string } | undefined;
  const retryMission = sqlite.prepare('SELECT workspace_id FROM missions WHERE id = ?').get(missionId) as { workspace_id: string } | undefined;
  const inheritedOptions = previousOptions && retryMission ? resolveTurnAttachments(JSON.parse(previousOptions.options || '{}'), retryMission.workspace_id) : {};
  if (inheritedOptions.workMode === 'plan') throw missionRetryError('Plan-only turns cannot dispatch retry workers. Start an execute or research turn.');
  const retryOptions = { ...inheritedOptions, retryTaskIds: requestedTaskIds || null };
  const requestHash = turnRequestHash(missionId, retryContent, 'queue', retryOptions);

  return sqlite.transaction(() => {
    const mission = sqlite.prepare(`SELECT id, status, plan_id, active_run_id
      FROM missions WHERE id = ?`).get(missionId) as {
      id: string;
      status: string;
      plan_id: string | null;
      active_run_id: string | null;
    } | undefined;
    if (!mission) throw missionRetryError('Mission not found', 404, 'MISSION_NOT_FOUND');
    if (mission.status !== 'failed' && mission.status !== 'blocked') {
      throw missionRetryError(`Mission '${missionId}' is ${mission.status} and cannot be retried.`);
    }
    const activeRun = sqlite.prepare(`SELECT id FROM mission_runs
      WHERE mission_id = ? AND status IN ('starting', 'running', 'stopping') LIMIT 1`).get(missionId);
    if (activeRun || mission.active_run_id) {
      throw missionRetryError('The mission already has an active orchestration run.', 409, 'MISSION_RETRY_CONFLICT');
    }
    const pendingCommand = sqlite.prepare(`SELECT id FROM mission_commands
      WHERE mission_id = ? AND status IN ('pending', 'processing') LIMIT 1`).get(missionId);
    if (pendingCommand) {
      throw missionRetryError('The mission already has a queued command.', 409, 'MISSION_RETRY_CONFLICT');
    }
    if (!mission.plan_id) throw missionRetryError('The mission has no current plan to retry.');

    const retryableStatuses = new Set(['rejected', 'blocked', 'revision_requested', 'failed']);
    const planTasks = sqlite.prepare(`SELECT id, plan_id, status FROM tasks
      WHERE mission_id = ? AND plan_id = ?`).all(missionId, mission.plan_id) as Array<{
      id: string;
      plan_id: string;
      status: string;
    }>;
    const taskById = new Map(planTasks.map((task) => [task.id, task]));
    const taskIds = requestedTaskIds
      ? [...new Set(requestedTaskIds)]
      : planTasks.filter((task) => retryableStatuses.has(task.status)).map((task) => task.id);
    if (taskIds.length === 0) throw missionRetryError('The mission has no failed or blocked task to retry.');
    for (const taskId of taskIds) {
      const task = taskById.get(taskId);
      if (!task) throw missionRetryError(`Task '${taskId}' does not belong to the mission's current plan.`);
      if (!retryableStatuses.has(task.status)) {
        throw missionRetryError(`Task '${taskId}' is ${task.status} and cannot be retried.`);
      }
    }
    const activeTask = planTasks.find((task) => ['claimed', 'running', 'review', 'verified', 'applied'].includes(task.status));
    if (activeTask) {
      throw missionRetryError(`Task '${activeTask.id}' is still active and cannot be retried with this mission.`, 409, 'MISSION_RETRY_CONFLICT');
    }
    const activeAttempt = sqlite.prepare(`SELECT id FROM task_attempts
      WHERE mission_id = ? AND status IN ('claimed', 'running') LIMIT 1`).get(missionId);
    if (activeAttempt) {
      throw missionRetryError('The mission still has an active task attempt.', 409, 'MISSION_RETRY_CONFLICT');
    }

    sqlite.prepare(`INSERT INTO conversation_turns
      (id, mission_id, content, delivery, options, status, request_hash, command_id, created_at, started_at)
      VALUES (?, ?, ?, 'queue', ?, 'starting', ?, ?, ?, ?)`).run(
      turnId, missionId, retryContent, JSON.stringify(retryOptions), requestHash, commandId, now, now,
    );
    sqlite.prepare(`INSERT INTO mission_commands
      (id, mission_id, turn_id, type, status, priority, claimed_at, attempt_count, request_hash, created_at)
      VALUES (?, ?, ?, 'queue', 'processing', 0, ?, 1, ?, ?)`).run(
      commandId, missionId, turnId, now, requestHash, now,
    );
    sqlite.prepare(`INSERT INTO mission_runs
      (id, mission_id, turn_id, command_id, status, plan_id, started_at, heartbeat_at)
      VALUES (?, ?, ?, ?, 'starting', ?, ?, ?)`).run(
      runId, missionId, turnId, commandId, mission.plan_id, now, now,
    );
    const updated = sqlite.prepare(`UPDATE missions SET active_run_id = ?, status = 'running',
      completed_at = NULL, updated_at = ?
      WHERE id = ? AND status IN ('failed', 'blocked') AND active_run_id IS NULL`).run(runId, now, missionId) as { changes: number };
    if (updated.changes !== 1) {
      throw missionRetryError('The mission changed before retry could be claimed.', 409, 'MISSION_RETRY_CONFLICT');
    }
    return { missionId, planId: mission.plan_id, taskIds, turnId, commandId, runId };
  })();
}

async function retryMissionTasksWithDurability(missionId: string, requestedTaskIds?: string[]): Promise<{
  context: DurableMissionRetryContext;
  tasks: any[];
}> {
  const context = createDurableMissionRetry(missionId, requestedTaskIds);
  const startedAt = new Date().toISOString();
  emitTurnEvent({ id: crypto.randomUUID(), type: 'turn_started', missionId, turnId: context.turnId,
    runId: context.runId, content: requestedTaskIds?.length ? 'Retry selected failed mission tasks.' : 'Retry failed mission tasks.',
    delivery: 'queue', timestamp: startedAt });
  try {
    const tasks = await orchestrator.retryTasks(missionId, context.taskIds, {
      runId: context.runId, turnId: context.turnId, planId: context.planId,
    });
    const completedAt = new Date().toISOString();
    sqlite.transaction(() => {
      sqlite.prepare(`UPDATE mission_commands SET status = 'completed', processed_at = ?
        WHERE id = ? AND status = 'processing'`).run(completedAt, context.commandId);
      sqlite.prepare(`UPDATE conversation_turns SET status = 'running'
        WHERE id = ? AND status = 'starting'`).run(context.turnId);
      sqlite.prepare(`UPDATE mission_runs SET status = 'running', heartbeat_at = ?
        WHERE id = ? AND status = 'starting'`).run(completedAt, context.runId);
    })();
    return { context, tasks: Array.isArray(tasks) ? tasks : [] };
  } catch (error) {
    const failedAt = new Date().toISOString();
    const failure = error instanceof Error ? error.message : String(error);
    orchestrator.cancelRun(missionId, context.runId);
    await runtimeHost.stopMission(missionId, context.runId).catch(() => undefined);
    const failedOwnedRun = sqlite.transaction(() => {
      sqlite.prepare(`UPDATE mission_commands SET status = 'failed', processed_at = ?, error = ?
        WHERE id = ? AND status = 'processing'`).run(failedAt, failure, context.commandId);
      sqlite.prepare(`UPDATE conversation_turns SET status = 'failed', completed_at = ?
        WHERE id = ? AND status IN ('starting', 'running')`).run(failedAt, context.turnId);
      sqlite.prepare(`UPDATE mission_runs SET status = 'failed', completed_at = ?, error = ?
        WHERE id = ? AND status IN ('starting', 'running', 'stopping')`).run(failedAt, failure, context.runId);
      for (const taskId of context.taskIds) {
        sqlite.prepare(`UPDATE tasks SET status = 'rejected', completed_at = ?, updated_at = ?
          WHERE id = ? AND mission_id = ? AND plan_id = ? AND status IN ('claimed', 'running', 'review')
          AND EXISTS (SELECT 1 FROM missions WHERE id = ? AND active_run_id = ?)`)
          .run(failedAt, failedAt, taskId, missionId, context.planId, missionId, context.runId);
      }
      const changed = sqlite.prepare(`UPDATE missions SET active_run_id = NULL,
        status = CASE WHEN status IN ('completed', 'cancelled') THEN status ELSE 'failed' END,
        completed_at = CASE WHEN status IN ('completed', 'cancelled') THEN completed_at ELSE ? END,
        updated_at = ? WHERE id = ? AND active_run_id = ? AND status NOT IN ('completed', 'cancelled')`).run(failedAt, failedAt, missionId, context.runId);
      return changed.changes === 1;
    })();
    if (failedOwnedRun) emitTurnEvent({ id: crypto.randomUUID(), type: 'mission_failed', missionId,
      runId: context.runId, turnId: context.turnId, failedTaskId: null, reason: `Task retry could not start: ${failure}`, timestamp: failedAt });
    throw error;
  }
}

async function createQueuedMissionStart(params: {
  workspaceId: string;
  promptText: string;
  automationPolicy: import('@atris-agent-code/domain').MissionAutomationPolicy;
  teamTemplate: string;
  options: Record<string, any>;
  idempotencyKey?: string;
}): Promise<Record<string, unknown>> {
  const perform = async (): Promise<Record<string, unknown>> => {
    const existing = params.idempotencyKey
      ? sqlite.prepare('SELECT * FROM conversation_turns WHERE idempotency_key = ?').get(params.idempotencyKey) as any
      : null;
    if (existing) {
      if (!missionStartRequestMatches(existing, params.promptText, params.options)) {
        const error = new Error('Idempotency key was already used for a different mission start request.');
        Object.assign(error, { code: 'IDEMPOTENCY_KEY_REUSED' });
        throw error;
      }
      const existingMission = await workspaceManager.getMission(existing.mission_id);
      if (!existingMission) {
        const error = new Error('The idempotent mission start points to a missing mission.');
        Object.assign(error, { code: 'IDEMPOTENCY_RECORD_INVALID' });
        throw error;
      }
      setImmediate(() => void drainMissionCommands(existing.mission_id));
      return queuedMissionStartDto(existingMission, existing, { id: existing.command_id || null }, true);
    }

    const missionId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const now = new Date().toISOString();
    const requestHash = missionStartRequestHash(missionId, params.promptText, params.options);
    await workspaceManager.createMission({
      id: missionId,
      workspaceId: params.workspaceId,
      title: params.promptText,
      description: params.promptText,
      status: 'planning',
      executionMode: params.options.executionMode || 'balanced',
      automationPolicy: params.automationPolicy,
      teamTemplateId: params.teamTemplate || 'default-core-dev-team',
    });
    try {
      sqlite.transaction(() => {
        if (params.idempotencyKey) {
          const raced = sqlite.prepare('SELECT mission_id FROM conversation_turns WHERE idempotency_key = ?').get(params.idempotencyKey);
          if (raced) {
            const error = new Error('Idempotency key was already used for a different mission start request.');
            Object.assign(error, { code: 'IDEMPOTENCY_RECORD_RACED' });
            throw error;
          }
        }
        sqlite.prepare(`INSERT INTO conversation_turns
          (id, mission_id, content, delivery, options, status, idempotency_key, request_hash, command_id, created_at)
          VALUES (?, ?, ?, 'queue', ?, 'queued', ?, ?, ?, ?)`).run(
          turnId,
          missionId,
          params.promptText,
          JSON.stringify(params.options),
          params.idempotencyKey || null,
          requestHash,
          commandId,
          now,
        );
        sqlite.prepare(`INSERT INTO mission_commands
          (id, mission_id, turn_id, type, status, priority, request_hash, created_at)
          VALUES (?, ?, ?, 'start', 'pending', 0, ?, ?)`).run(commandId, missionId, turnId, requestHash, now);
      })();
    } catch (error: any) {
      if (error?.code === 'IDEMPOTENCY_RECORD_RACED' && params.idempotencyKey) {
        const raced = sqlite.prepare('SELECT * FROM conversation_turns WHERE idempotency_key = ?').get(params.idempotencyKey) as any;
        if (raced && missionStartRequestMatches(raced, params.promptText, params.options)) {
          sqlite.prepare('DELETE FROM missions WHERE id = ? AND active_run_id IS NULL').run(missionId);
          const racedMission = await workspaceManager.getMission(raced.mission_id);
          if (racedMission) {
            setImmediate(() => void drainMissionCommands(raced.mission_id));
            return queuedMissionStartDto(racedMission, raced, { id: raced.command_id || null }, true);
          }
        }
        sqlite.prepare('DELETE FROM missions WHERE id = ? AND active_run_id IS NULL').run(missionId);
        const conflict = new Error('Idempotency key was already used for a different mission start request.');
        Object.assign(conflict, { code: 'IDEMPOTENCY_KEY_REUSED' });
        throw conflict;
      }
      const failedAt = new Date().toISOString();
      sqlite.prepare("UPDATE missions SET status = 'failed', completed_at = ?, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled')")
        .run(failedAt, failedAt, missionId);
      throw error;
    }

    const turn = sqlite.prepare('SELECT * FROM conversation_turns WHERE id = ?').get(turnId) as any;
    const command = sqlite.prepare('SELECT * FROM mission_commands WHERE id = ?').get(commandId) as any;
    const mission = await workspaceManager.getMission(missionId);
    if (!turn || !command || !mission) throw new Error('Mission start was accepted but its durable records could not be reloaded.');
    emitTurnEvent({ id: crypto.randomUUID(), type: 'turn_queued', missionId, turnId, content: params.promptText,
      delivery: 'queue', priorityPending: false, clientMessageId: params.options.clientMessageId || undefined, timestamp: now });
    setImmediate(() => void drainMissionCommands(missionId));
    return queuedMissionStartDto(mission, turn, command);
  };

  if (!params.idempotencyKey) return perform();
  const previous = missionStartIdempotencyOperations.get(params.idempotencyKey);
  if (previous) await previous.catch(() => undefined);
  const existingAfterWait = missionStartIdempotencyOperations.get(params.idempotencyKey);
  if (existingAfterWait) await existingAfterWait.catch(() => undefined);
  const operation = perform();
  missionStartIdempotencyOperations.set(params.idempotencyKey, operation);
  try {
    return await operation;
  } finally {
    if (missionStartIdempotencyOperations.get(params.idempotencyKey) === operation) {
      missionStartIdempotencyOperations.delete(params.idempotencyKey);
    }
  }
}

eventBus.on('*', (event) => {
  if (event.type !== 'mission_completed' && event.type !== 'mission_failed') return;
  const completedAt = event.timestamp;
  const shouldDrain = sqlite.transaction(() => {
    const run = event.runId
      ? (sqlite.prepare("SELECT id, turn_id, command_id FROM mission_runs WHERE id = ? AND mission_id = ? AND status IN ('starting', 'running', 'stopping')")
          .get(event.runId, event.missionId) as { id: string; turn_id: string | null; command_id: string | null } | undefined)
      : (sqlite.prepare("SELECT id, turn_id, command_id FROM mission_runs WHERE mission_id = ? AND status IN ('starting', 'running', 'stopping') ORDER BY started_at DESC LIMIT 1")
          .get(event.missionId) as { id: string; turn_id: string | null; command_id: string | null } | undefined);
    if (!run) return !event.runId;
    const terminalStatus = event.type === 'mission_completed' ? 'completed' : 'failed';
    if (run.command_id) sqlite.prepare("UPDATE mission_commands SET status = ?, processed_at = ? WHERE id = ? AND status = 'processing'")
      .run(terminalStatus, completedAt, run.command_id);
    sqlite.prepare("UPDATE mission_runs SET status = ?, completed_at = ? WHERE id = ?")
      .run(terminalStatus, completedAt, run.id);
    if (run.turn_id) sqlite.prepare('UPDATE conversation_turns SET status = ?, completed_at = ? WHERE id = ?')
      .run(terminalStatus, completedAt, run.turn_id);
    sqlite.prepare('UPDATE missions SET active_run_id = NULL WHERE id = ? AND active_run_id = ?').run(event.missionId, run.id);
    return true;
  })();
  if (shouldDrain) setImmediate(() => void drainMissionCommands(event.missionId));
});

async function cleanupMissionResources(missionId: string): Promise<void> {
  await runtimeHost.stopMission(missionId).catch(() => undefined);
  await (workspaceManager as WorkspaceManager & { removeMissionWorktrees(missionId: string): Promise<void> }).removeMissionWorktrees(missionId);
  await workspaceManager.deleteRoleExecutionPolicies('mission', missionId);
  runtimeHost.clearMissionRoutingPreference(missionId, false);
}

// Routing was persisted before this boundary. Child-only preferences must not
// also become the supervisor's own model selection.
export function supervisorStartOptions(options: Record<string, any>): Record<string, any> {
  const childScope = options.routeScope === 'subagents'
    || (options.routeScope === 'role' && typeof options.orchestratorModelCatalogId === 'string' && String(options.routeRole || options.targetRole).toLowerCase() !== 'orchestrator');
  if (!childScope) return options;
  const { modelCatalogId: _model, accountProfileId: _account, reasoningLevel: _reasoning,
    fallbackCatalogIds: _fallbacks, routeSelectionMode: _mode, orchestratorModelCatalogId, orchestratorReasoningLevel, ...supervisorOptions } = options;
  return { ...supervisorOptions, modelCatalogId: orchestratorModelCatalogId, reasoningLevel: orchestratorReasoningLevel };
}

export async function configureMissionRouting(missionId: string, body: Record<string, any>): Promise<void> {
  if ((body.routeScope === 'subagents' || (body.routeScope === 'role' && String(body.routeRole || body.targetRole).toLowerCase() !== 'orchestrator')) && typeof body.orchestratorModelCatalogId === 'string' && body.orchestratorModelCatalogId.trim()) {
    await configureMissionRouting(missionId, {modelCatalogId:body.orchestratorModelCatalogId,reasoningLevel:body.orchestratorReasoningLevel,routeScope:'role',routeRole:'orchestrator'});
  }
  const modelCatalogId = typeof body.modelCatalogId === 'string' && body.modelCatalogId ? body.modelCatalogId : undefined;
  const accountProfileId = typeof body.accountProfileId === 'string' && body.accountProfileId ? body.accountProfileId : undefined;
  const targetRole = typeof body.targetRole === 'string' ? body.targetRole.toLowerCase() : undefined;
  const routeRole = typeof body.routeRole === 'string' ? body.routeRole.toLowerCase() : targetRole;
  const routeScope = body.routeScope === 'mission' || body.routeScope === 'subagents'
    ? body.routeScope
    : body.routeScope === 'role'
      ? routeRole
      : modelCatalogId
        ? 'mission'
        : routeRole;
  const validSelectionModes = new Set(['auto', 'prefer', 'fixed']);
  const selectionMode = validSelectionModes.has(String(body.routeSelectionMode))
    ? String(body.routeSelectionMode)
    : modelCatalogId ? 'fixed' : 'prefer';
  const fallbackCatalogIds = normalizeFallbackCatalogIds(body.fallbackCatalogIds, modelCatalogId);

  if (!modelCatalogId && !accountProfileId && !body.reasoningLevel && fallbackCatalogIds.length === 0 && !body.externalMcpRoles) return;
  const preference = {
    ...(body.externalMcpRoles !== undefined ? {externalMcpRoles: body.externalMcpRoles} : {}),
    modelCatalogId,
    accountProfileId,
    reasoningLevel: typeof body.reasoningLevel === 'string' ? body.reasoningLevel.toLowerCase() as any : undefined,
    fallbackCatalogIds,
    selectionMode: selectionMode as any,
    scopeRole: routeScope as any,
    targetRole: targetRole as any,
  };
  const roles = routeScope === 'mission'
    ? ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'] as const
    : routeScope === 'subagents'
      ? ['builder', 'reviewer', 'researcher', 'qa'] as const
    : ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'].includes(String(routeScope))
      ? [routeScope as 'orchestrator' | 'builder' | 'reviewer' | 'researcher' | 'qa']
      : [];
  await Promise.all(roles.map((role) => workspaceManager.upsertRoleExecutionPolicy('mission', missionId, {
    role,
    modelCatalogId: preference.modelCatalogId,
    accountProfileId: preference.accountProfileId,
    reasoningLevel: preference.reasoningLevel,
    fallbackCatalogIds: preference.fallbackCatalogIds,
    selectionMode: preference.selectionMode,
  }, 'mission')));
  runtimeHost.setMissionRoutingPreference(missionId, preference);
}

// 4. REST API Routes
app.get('/health', async (_req: Request, res: Response) => {
  try {
    const accounts = await runtimeHost.discoverAccounts();
    res.json({
      status: 'ok',
      version: gatewayVersion(),
      localOnly: true,
      connectedAccounts: accounts.filter((profile) => profile.authStatus === 'connected').length,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[API Gateway] Health check failed:', error);
    res.status(503).json({
      status: 'degraded',
      version: gatewayVersion(),
      localOnly: true,
      error: error?.message || 'Health check failed',
      timestamp: new Date().toISOString(),
    });
  }
});

app.post('/api/workspaces', async (req: Request, res: Response) => {
  try {
    const { name, path: workspacePath, gitInitialized } = req.body;
    if (!name || !workspacePath) return void res.status(400).json({ error: 'name and path are required' });
    const resolvedPath = path.resolve(String(workspacePath));
    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
      return void res.status(400).json({ error: 'Workspace path must be an existing local directory.' });
    }
    const workspace = await workspaceManager.createWorkspace({ name, path: resolvedPath, gitInitialized });
    res.status(201).json(workspace);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to create workspace' });
  }
});

app.get('/api/workspaces', async (_req: Request, res: Response) => {
  try { res.json(await workspaceManager.listWorkspaces()); }
  catch (error: any) { res.status(500).json({ error: error?.message || 'Failed to list workspaces' }); }
});

app.get('/api/workspaces/:id', async (req: Request, res: Response) => {
  try {
    const workspace = await workspaceManager.getWorkspace(req.params.id);
    if (!workspace) return void res.status(404).json({ error: 'Workspace not found' });
    res.json(workspace);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to get workspace' });
  }
});

app.get('/api/workspaces/:id/trust', async (req: Request, res: Response) => {
  try {
    const workspaceId = routeParam(req.params.id);
    const workspace = await workspaceManager.getWorkspace(workspaceId);
    if (!workspace) return void res.status(404).json({ error: 'Workspace not found' });
    const rawRuntime = typeof req.query.runtimeType === 'string' ? req.query.runtimeType.trim() : '';
    if (!isTrustableCliRuntime(rawRuntime)) {
      return void res.status(400).json({ error: 'runtimeType must be antigravity or codex.' });
    }
    let safeTarget = canonicalizeTrustPath(workspace.path);
    const rawConversationId = typeof req.query.conversationId === 'string' ? req.query.conversationId.trim() : '';
    if (rawConversationId) {
      if (!/^[a-f0-9-]{36}$/i.test(rawConversationId)) {
        return void res.status(400).json({ error: 'Invalid conversationId.' });
      }
      try {
        const conv = manualConversationStore.conversation(rawConversationId);
        if (conv.workspaceId !== workspaceId) {
          return void res.status(400).json({ error: 'Conversation does not belong to this workspace.' });
        }
        if (manualConversationStore.hasChangeReview(conv.id)) {
          const scopedWork = manualConversationStore.changeReview.scope(conv.id, workspace.path).work;
          const managedRoot = path.resolve(gatewayDataPath.dataDir, 'manual-change-workspaces');
          const resolvedWork = path.resolve(scopedWork);
          if (!resolvedWork.startsWith(managedRoot + path.sep)) {
            return void res.status(400).json({ error: 'Invalid isolated conversation directory.' });
          }
          safeTarget = canonicalizeTrustPath(resolvedWork);
        }
      } catch {
        return void res.status(404).json({ error: 'Conversation not found.' });
      }
    }
    res.set('Cache-Control', 'no-store');
    res.json(workspaceTrustStore.isTrusted(workspaceId, rawRuntime, safeTarget));
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to check workspace trust' });
  }
});

app.post('/api/workspaces/:id/trust', async (req: Request, res: Response) => {
  try {
    const workspaceId = routeParam(req.params.id);
    const workspace = await workspaceManager.getWorkspace(workspaceId);
    if (!workspace) return void res.status(404).json({ error: 'Workspace not found' });
    const rawRuntime = typeof req.body?.runtimeType === 'string' ? req.body.runtimeType.trim() : 'all';
    if (rawRuntime !== 'all' && !isTrustableCliRuntime(rawRuntime)) {
      return void res.status(400).json({ error: 'runtimeType must be antigravity, codex, or all.' });
    }
    let safeTarget = canonicalizeTrustPath(workspace.path);
    const rawConversationId = typeof req.body?.conversationId === 'string' ? req.body.conversationId.trim() : '';
    if (rawConversationId) {
      if (!/^[a-f0-9-]{36}$/i.test(rawConversationId)) {
        return void res.status(400).json({ error: 'Invalid conversationId.' });
      }
      try {
        const conv = manualConversationStore.conversation(rawConversationId);
        if (conv.workspaceId !== workspaceId) {
          return void res.status(400).json({ error: 'Conversation does not belong to this workspace.' });
        }
        if (manualConversationStore.hasChangeReview(conv.id)) {
          const scopedWork = manualConversationStore.changeReview.scope(conv.id, workspace.path).work;
          const managedRoot = path.resolve(gatewayDataPath.dataDir, 'manual-change-workspaces');
          const resolvedWork = path.resolve(scopedWork);
          if (!resolvedWork.startsWith(managedRoot + path.sep)) {
            return void res.status(400).json({ error: 'Invalid isolated conversation directory.' });
          }
          safeTarget = canonicalizeTrustPath(resolvedWork);
        }
      } catch {
        return void res.status(404).json({ error: 'Conversation not found.' });
      }
    }
    if (!fs.existsSync(safeTarget) || !fs.statSync(safeTarget).isDirectory()) {
      return void res.status(400).json({ error: 'Workspace directory is unavailable.' });
    }
    res.json(workspaceTrustStore.grantTrust(workspaceId, rawRuntime, safeTarget));
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to save workspace trust' });
  }
});

app.delete('/api/workspaces/:id', async (req: Request, res: Response) => {
  try {
    const workspaceId = routeParam(req.params.id);
    const existingOperation = deletionStore.get('workspace', workspaceId);
    if (existingOperation) return void sendDeletionOutcome(res, await executeDeletion(existingOperation));
    const workspace = await workspaceManager.getWorkspace(workspaceId);
    if (!workspace) return void res.status(404).json({ error: 'Workspace not found' });
    const removeMemory = req.body?.removeMemory === true;

    const workspaceMissions = await workspaceManager.listMissions(workspaceId);
    const operation = deletionStore.begin('workspace', workspaceId, removeMemory, [
      `workspace-path:${workspace.path}`,
      ...workspaceMissions.map((mission) => `mission:${mission.id}`),
    ]);
    sendDeletionOutcome(res, await executeDeletion(operation));
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to remove workspace' });
  }
});

app.post('/api/missions', async (req: Request, res: Response) => {
  try {
    const { workspaceId, title, description, teamTemplateId, executionMode } = req.body;
    if (!workspaceId || !title) return void res.status(400).json({ error: 'workspaceId and title are required' });
    if (isDeletionFenced('workspace', workspaceId)) return void res.status(409).json({ code: 'DELETION_IN_PROGRESS', error: 'Workspace deletion is in progress.' });
    const mission = await workspaceManager.createMission({ workspaceId, title, description, teamTemplateId, executionMode });
    res.status(201).json(mission);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to create mission' });
  }
});

app.get('/api/missions', async (req: Request, res: Response) => {
  try {
    const missions = await workspaceManager.listMissions(req.query.workspaceId as string | undefined);
    const incompleteDeletions = deletionStore.listIncomplete();
    const missionDeletions = new Map<string, DeletionOperation>();
    const workspaceDeletions = new Map<string, DeletionOperation>();
    for (const op of incompleteDeletions) {
      if (op.targetType === 'mission') missionDeletions.set(op.targetId, op);
      else if (op.targetType === 'workspace') workspaceDeletions.set(op.targetId, op);
    }
    res.json(missions.map((mission) => ({
      ...mission,
      ...formatDeletionState(missionDeletions.get(mission.id) || workspaceDeletions.get(mission.workspaceId)),
    })));
  }
  catch (error: any) { res.status(500).json({ error: error?.message || 'Failed to list missions' }); }
});

app.get('/api/mission-commands', (req: Request, res: Response) => {
  try {
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId.trim() : '';
    if (!workspaceId) return void res.status(400).json({ error: 'workspaceId is required' });
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isInteger(requestedLimit) ? Math.min(100, Math.max(1, requestedLimit)) : 50;
    const cursorValue = typeof req.query.cursor === 'string' ? req.query.cursor : '';
    const cursor = cursorValue ? decodeMissionCommandCursor(cursorValue) : null;
    if (cursorValue && !cursor) return void res.status(400).json({ error: 'cursor is invalid' });
    const cursorClause = cursor
      ? ` AND (command.priority < ? OR (command.priority = ? AND (command.created_at > ?
          OR (command.created_at = ? AND command.id > ?))))`
      : '';
    const queryParams: Array<string | number> = [workspaceId];
    if (cursor) queryParams.push(cursor.priority, cursor.priority, cursor.createdAt, cursor.createdAt, cursor.commandId);
    queryParams.push(limit + 1);
    const rows = sqlite.prepare(`SELECT command.id, command.mission_id, command.type, command.status, command.priority,
        command.created_at, command.claimed_at, command.attempt_count, turn.content, turn.delivery, mission.title AS mission_title
      FROM mission_commands command
      JOIN conversation_turns turn ON turn.id = command.turn_id
      JOIN missions mission ON mission.id = command.mission_id
      WHERE mission.workspace_id = ? AND command.status IN ('pending', 'processing')
      ${cursorClause}
      ORDER BY command.priority DESC, command.created_at, command.id LIMIT ?`).all(...queryParams) as any[];
    const hasNext = rows.length > limit;
    const pageRows = hasNext ? rows.slice(0, limit) : rows;
    const last = pageRows[pageRows.length - 1];
    const nextCursor = hasNext && last
      ? encodeMissionCommandCursor({ priority: Number(last.priority), createdAt: last.created_at, commandId: last.id })
      : null;
    if (nextCursor) res.setHeader('X-Next-Cursor', nextCursor);
    res.json({
      items: pageRows.map((row) => ({
        id: row.id,
        missionId: row.mission_id,
        missionTitle: row.mission_title,
        type: row.type,
        delivery: row.delivery,
        status: row.status,
        priority: row.priority,
        claimedAt: row.claimed_at,
        attemptCount: row.attempt_count,
        preview: String(row.content || '').slice(0, 240),
        createdAt: row.created_at,
      })),
      nextCursor,
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to list queued mission commands' });
  }
});

app.get('/api/missions/:id', async (req: Request, res: Response) => {
  try {
    const missionId = routeParam(req.params.id);
    const state = await orchestrator.getMissionState(missionId);
    if (!state.mission) return void res.status(404).json({ error: 'Mission not found' });
    res.json({
      ...state,
      mission: {
        ...state.mission,
        recovery: missionRecoveryFor(missionId, state.mission.status, state.tasks),
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to get mission state' });
  }
});

app.patch('/api/missions/:id', async (req: Request, res: Response) => {
  try {
    const missionId = routeParam(req.params.id);
    const title = req.body?.title;
    if (typeof title !== 'string' || !title.trim() || title.length > 200) return void res.status(400).json({ error: 'Invalid conversation name.' });
    const mission = await workspaceManager.getMission(missionId);
    if (!mission) return void res.status(404).json({ error: 'Conversation not found' });
    if (isDeletionFenced('mission', missionId) || isDeletionFenced('workspace', mission.workspaceId)) return void res.status(409).json({ error: 'Conversation deletion is in progress.' });
    res.json(await workspaceManager.updateMission(missionId, { title: title.trim() }));
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to rename conversation' });
  }
});

app.delete('/api/missions/:id', async (req: Request, res: Response) => {
  try {
    const missionId = routeParam(req.params.id);
    const existingOperation = deletionStore.get('mission', missionId);
    if (existingOperation) {
      scheduleDeletion(existingOperation);
      return void sendDeletionOutcome(res, deletionStore.get('mission', missionId)!);
    }
    const mission = await workspaceManager.getMission(missionId);
    if (!mission) return void res.status(404).json({ error: 'Conversation not found' });

    const operation = deletionStore.begin('mission', missionId, false, [`mission:${missionId}`, `workspace:${mission.workspaceId}`]);
    scheduleDeletion(operation);
    sendDeletionOutcome(res, deletionStore.get('mission', missionId)!);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to delete conversation' });
  }
});

app.get('/api/missions/:id/deletion', async (req: Request, res: Response) => {
  try {
    const missionId = routeParam(req.params.id);
    let operation = deletionStore.get('mission', missionId);
    if (!operation) {
      const mission = await workspaceManager.getMission(missionId);
      const workspaceOperation = mission ? deletionStore.get('workspace', mission.workspaceId) : null;
      if (workspaceOperation && deletionMissionIds(workspaceOperation).includes(missionId)) operation = workspaceOperation;
    }
    if (!operation) return void res.status(404).json({ code: 'DELETION_NOT_FOUND', targetType: 'mission', targetId: missionId });
    sendDeletionOutcome(res, operation);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to get conversation deletion status' });
  }
});

app.post('/api/missions/:id/messages', async (req: Request, res: Response) => {
  try {
    const missionId = routeParam(req.params.id);
    if (isDeletionFenced('mission', missionId)) return void res.status(409).json({ code: 'DELETION_IN_PROGRESS', error: 'Conversation deletion is in progress.' });
    const mission = await workspaceManager.getMission(missionId);
    if (!mission) return void res.status(404).json({ error: 'Mission not found' });
    const content = (typeof req.body?.content === 'string' ? req.body.content.trim() : '')
      || (Array.isArray(req.body?.options?.attachmentIds) && req.body.options.attachmentIds.length ? 'Inspect the attached files.' : '');
    let delivery = String(req.body?.delivery || '');
    if (!content || !['steer', 'queue', 'stop_and_replan'].includes(delivery)) {
      return void res.status(400).json({ error: "content and delivery ('steer', 'queue', or 'stop_and_replan') are required" });
    }
    const requestedDelivery = delivery;
    const idempotencyKey = typeof req.header('Idempotency-Key') === 'string' ? req.header('Idempotency-Key')!.trim() : '';
    const staleCleanupStatuses = new Set(['blocked', 'failed', 'completed', 'cancelled', 'ready', 'draft']);
    const hasInMemoryRun = missionTurnOperations.has(missionId)
      || Boolean((orchestrator as any).lifecycleByMission?.has?.(missionId));
    let cleanedStaleRun = false;
    if (staleCleanupStatuses.has(String(mission.status)) && !hasInMemoryRun) {
      const staleRuns = sqlite.prepare("SELECT id, turn_id, command_id FROM mission_runs WHERE mission_id = ? AND status IN ('starting', 'running', 'stopping')")
        .all(missionId) as Array<{ id: string; turn_id: string | null; command_id: string | null }>;
      if (staleRuns.length > 0) {
        const staleClosedAt = new Date().toISOString();
        const staleTerminalStatus = mission.status === 'completed' || mission.status === 'cancelled' ? String(mission.status) : 'failed';
        sqlite.transaction(() => {
          for (const staleRun of staleRuns) {
            sqlite.prepare("UPDATE mission_runs SET status = ?, completed_at = COALESCE(completed_at, ?), error = COALESCE(error, 'Cleaned up stale orphaned run') WHERE id = ? AND status IN ('starting', 'running', 'stopping')")
              .run(staleTerminalStatus, staleClosedAt, staleRun.id);
            if (staleRun.turn_id) {
              sqlite.prepare("UPDATE conversation_turns SET status = ?, completed_at = COALESCE(completed_at, ?) WHERE id = ? AND status IN ('starting', 'running')")
                .run(staleTerminalStatus, staleClosedAt, staleRun.turn_id);
            }
            if (staleRun.command_id) {
              sqlite.prepare("UPDATE mission_commands SET status = ?, processed_at = COALESCE(processed_at, ?) WHERE id = ? AND status = 'processing'")
                .run(staleTerminalStatus, staleClosedAt, staleRun.command_id);
            }
            sqlite.prepare('UPDATE missions SET active_run_id = NULL WHERE id = ? AND active_run_id = ?').run(missionId, staleRun.id);
          }
        })();
        cleanedStaleRun = true;
      }
    }
    const hasDbActiveRun = Boolean(sqlite.prepare("SELECT id FROM mission_runs WHERE mission_id = ? AND status IN ('starting', 'running', 'stopping') LIMIT 1").get(missionId));
    const active = ACTIVE_MISSION_STATUSES.has(String(mission.status))
      && (String(mission.status) !== 'ready' || hasDbActiveRun || hasInMemoryRun);
    const turnId = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const now = new Date().toISOString();
    if (req.body?.options !== undefined && !isRecord(req.body.options)) {
      return void res.status(400).json({ code: 'INVALID_AUTOMATION_POLICY', error: 'options must be an object.' });
    }
    const requestedOptions = isRecord(req.body?.options) ? { ...req.body.options } : {};
    const clientMessageId = (typeof req.body?.clientMessageId === 'string' && req.body.clientMessageId.trim())
      || (typeof requestedOptions.clientMessageId === 'string' && requestedOptions.clientMessageId.trim())
      || idempotencyKey
      || undefined;
    if (delivery === 'stop_and_replan' && requestedOptions.attachmentIds === undefined) {
      const previous = sqlite.prepare(`SELECT t.options FROM conversation_turns t JOIN mission_runs r ON r.turn_id = t.id
        WHERE r.mission_id = ? ORDER BY r.started_at DESC LIMIT 1`).get(missionId) as { options: string } | undefined;
      if (previous) requestedOptions.attachmentIds = JSON.parse(previous.options || '{}').attachmentIds;
    }
    const agentProfileIds = normalizeAgentProfileIds(requestedOptions.agentProfileIds);
    const turnOptions = resolveTurnAttachments({
      ...requestedOptions,
      modelCatalogId: requestedOptions.modelCatalogId || requestedOptions.model || undefined,
      agentProfileIds,
      ...(clientMessageId ? { clientMessageId } : {}),
    }, mission.workspaceId);
    delete turnOptions.model;
    if (hasExplicitAutomationPolicy(turnOptions)) normalizeAutomationPolicy(turnOptions);
    await validateAgentProfileIds(agentProfileIds, missionId);
    const queuedImplementationFollowUp = active && delivery === 'steer' && activeRunIsResearchOnly(missionId)
      && hasExplicitImplementationIntent({
        userMessage: content,
        explicitCommand: turnOptions.command,
        explicitTargetRole: turnOptions.targetRole,
      });
    const queuedRoutingFollowUp = active && delivery === 'steer' && Boolean(
      turnOptions.modelCatalogId
      || turnOptions.accountProfileId
      || turnOptions.reasoningLevel
      || turnOptions.fallbackCatalogIds?.length
      || turnOptions.routeScope,
    );
    const queuedRequestOptions = active && delivery === 'steer' && Boolean(turnOptions.attachmentIds.length
      || requestedOptions.workMode !== undefined || requestedOptions.teamLaunch !== undefined || requestedOptions.orchestrationMode !== undefined);
    let deliveryDowngradeReason: string | undefined;
    if (queuedImplementationFollowUp) {
      delivery = 'queue';
      deliveryDowngradeReason = 'Active run is read-only research; implementation follow-up queued as a new turn.';
    } else if (queuedRoutingFollowUp) {
      delivery = 'queue';
      deliveryDowngradeReason = 'Message includes route or model overrides; queued as a new turn.';
    } else if (queuedRequestOptions) {
      delivery = 'queue';
      deliveryDowngradeReason = 'Message includes attachments or mode/launch overrides; queued as a new turn.';
    }
    const requestHash = turnRequestHash(missionId, content, requestedDelivery, turnOptions);
    if (idempotencyKey) {
      const existing = sqlite.prepare('SELECT * FROM conversation_turns WHERE mission_id = ? AND idempotency_key = ?')
        .get(missionId, idempotencyKey) as any;
      if (existing) {
        if (existing.request_hash && existing.request_hash !== requestHash) {
          return void res.status(409).json({ code: 'IDEMPOTENCY_KEY_REUSED', error: 'Idempotency key was already used for a different message.' });
        }
        return void res.status(200).json({
          ...turnDto(existing),
          requestedDelivery,
          effectiveDelivery: existing.delivery,
          ...(existing.delivery !== requestedDelivery && deliveryDowngradeReason ? { deliveryDowngradeReason } : {}),
        });
      }
    }
    const priorityPending = active && delivery === 'steer';
    const activeRun = priorityPending
      ? (sqlite.prepare("SELECT id, turn_id FROM mission_runs WHERE mission_id = ? AND status IN ('starting', 'running') ORDER BY started_at DESC LIMIT 1")
          .get(missionId) as { id: string; turn_id: string } | undefined)
      : undefined;
    if (priorityPending && !activeRun) throw new Error('Active run metadata is unavailable for steering.');
    const turnStatus = priorityPending ? 'pending_priority' : 'queued';
    const directiveId = priorityPending ? crypto.randomUUID() : undefined;
    sqlite.transaction(() => {
      sqlite.prepare(`INSERT INTO conversation_turns
        (id, mission_id, content, delivery, options, status, idempotency_key, request_hash, command_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(turnId, missionId, content, delivery, JSON.stringify(turnOptions), turnStatus, idempotencyKey || null, requestHash, commandId, now);
      sqlite.prepare(`INSERT INTO mission_commands
        (id, mission_id, turn_id, type, status, priority, request_hash, created_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`)
        .run(commandId, missionId, turnId, delivery, priorityPending ? 100 : delivery === 'stop_and_replan' ? 200 : 0, requestHash, now);
      if (directiveId) {
        sqlite.prepare(`INSERT INTO turn_directives
          (id, mission_id, turn_id, target_agent_id, delivery, content, attachment_ids_json, status, created_at)
          VALUES (?, ?, ?, NULL, 'steer', ?, ?, 'pending', ?)`)
          .run(directiveId, missionId, activeRun?.turn_id || turnId, content, JSON.stringify(turnOptions.attachmentIds || []), now);
      }
    })();
    if (!(priorityPending && activeRun)) {
      emitTurnEvent({ id: crypto.randomUUID(), type: 'turn_queued', missionId, turnId, content,
        delivery: delivery as any, priorityPending, clientMessageId, timestamp: now });
    }
    if (priorityPending && activeRun) {
      sqlite.prepare("UPDATE mission_commands SET status = 'processing', claimed_at = ?, attempt_count = attempt_count + 1 WHERE id = ? AND status = 'pending'")
        .run(now, commandId);
      emitTurnEvent({ id: crypto.randomUUID(), type: 'user_message', missionId, turnId,
        clientMessageId, content, timestamp: now });
      try {
        const applied = await orchestrator.steerActiveTurn({
          missionId,
          targetTurnId: activeRun.turn_id,
          content,
          attachmentIds: turnOptions.attachmentIds || [],
          directiveId,
        });
        const appliedAt = new Date().toISOString();
        sqlite.transaction(() => {
          sqlite.prepare("UPDATE mission_commands SET status = 'completed', processed_at = ? WHERE id = ?").run(appliedAt, commandId);
          sqlite.prepare("UPDATE conversation_turns SET status = 'completed', started_at = ?, completed_at = ? WHERE id = ?").run(appliedAt, appliedAt, turnId);
        })();
        emitTurnEvent({ id: crypto.randomUUID(), type: 'turn_steered', missionId, turnId, runId: activeRun.id,
          targetTurnId: activeRun.turn_id, clientMessageId, content, disposition: applied.boundary === 'future_tasks' ? 'applied_future_tasks' : 'applied_synthesis', timestamp: appliedAt });
      } catch (error: any) {
        sqlite.transaction(() => {
          sqlite.prepare("UPDATE mission_commands SET status = 'failed', processed_at = ?, error = ? WHERE id = ?").run(new Date().toISOString(), error?.message || String(error), commandId);
          sqlite.prepare("UPDATE conversation_turns SET status = 'failed', completed_at = ? WHERE id = ?").run(new Date().toISOString(), turnId);
        })();
        throw error;
      }
    }
    if (delivery === 'stop_and_replan') {
      const activeRuns = sqlite.prepare("SELECT id, turn_id, command_id FROM mission_runs WHERE mission_id = ? AND status IN ('starting', 'running', 'stopping')")
        .all(missionId) as Array<{ id: string; turn_id: string | null; command_id: string | null }>;
      const activeTurnIds = new Set<string>(activeRuns.map((run) => run.turn_id).filter((id): id is string => Boolean(id)));
      const activeTurns = sqlite.prepare("SELECT id FROM conversation_turns WHERE mission_id = ? AND status IN ('starting', 'running')")
        .all(missionId) as Array<{ id: string }>;
      for (const turn of activeTurns) activeTurnIds.add(turn.id);
      const activeCommandIds = new Set<string>(activeRuns.map((run) => run.command_id).filter((id): id is string => Boolean(id)));
      if (activeTurnIds.size > 0) {
        const placeholders = [...activeTurnIds].map(() => '?').join(', ');
        const commands = sqlite.prepare(`SELECT id FROM mission_commands WHERE mission_id = ? AND turn_id IN (${placeholders}) AND status IN ('pending', 'processing')`)
          .all(missionId, ...activeTurnIds) as Array<{ id: string }>;
        for (const command of commands) activeCommandIds.add(command.id);
      }
      const cancelRun = (orchestrator as any).cancelRun;
      if (typeof cancelRun === 'function') {
        for (const run of activeRuns) cancelRun.call(orchestrator, missionId, run.id);
        if (activeRuns.length === 0) cancelRun.call(orchestrator, missionId);
      }
      try {
        await runtimeHost.stopMission(missionId);
      } catch (error: any) {
        const failedAt = new Date().toISOString();
        sqlite.transaction(() => {
          sqlite.prepare("UPDATE mission_commands SET status = 'failed', processed_at = ?, error = ? WHERE id = ?").run(failedAt, error?.message || String(error), commandId);
          sqlite.prepare("UPDATE conversation_turns SET status = 'failed', completed_at = ? WHERE id = ?").run(failedAt, turnId);
        })();
        throw error;
      }
      const cancelledAt = new Date().toISOString();
      await workspaceManager.updateMission(missionId, { status: 'cancelled', completedAt: cancelledAt });
      await workspaceManager.cancelMissionTasks(missionId);
      sqlite.transaction(() => {
        for (const run of activeRuns) sqlite.prepare("UPDATE mission_runs SET status = 'cancelled', completed_at = ? WHERE id = ? AND status IN ('starting', 'running', 'stopping')")
          .run(cancelledAt, run.id);
        for (const turnIdToCancel of activeTurnIds) sqlite.prepare("UPDATE conversation_turns SET status = 'cancelled', completed_at = ? WHERE id = ? AND status IN ('starting', 'running')")
          .run(cancelledAt, turnIdToCancel);
        for (const activeCommandId of activeCommandIds) sqlite.prepare("UPDATE mission_commands SET status = 'cancelled', processed_at = ? WHERE id = ? AND status IN ('pending', 'processing')")
          .run(cancelledAt, activeCommandId);
        sqlite.prepare('UPDATE missions SET active_run_id = NULL WHERE id = ?').run(missionId);
      })();
      await waitForMissionTurns(missionId);
      await runtimeHost.stopMission(missionId);
      await workspaceManager.cancelMissionTasks(missionId);
      for (const activeTurn of activeTurns) emitTurnEvent({ id: crypto.randomUUID(), type: 'turn_cancelled',
        missionId, turnId: activeTurn.id, reason: 'Stopped for replanning', timestamp: cancelledAt });
      await workspaceManager.updateMission(missionId, { status: 'ready', completedAt: null });
      void drainMissionCommands(missionId);
    } else if (!active || cleanedStaleRun) {
      void drainMissionCommands(missionId);
    }
    res.status(202).json({
      ...turnDto(sqlite.prepare('SELECT * FROM conversation_turns WHERE id = ?').get(turnId), { id: commandId }),
      requestedDelivery,
      effectiveDelivery: delivery,
      ...(deliveryDowngradeReason ? { deliveryDowngradeReason } : {}),
      ...(queuedImplementationFollowUp || queuedRoutingFollowUp || queuedRequestOptions ? { requiresNewTurn: true, disposition: 'queued_new_turn' } : {}),
    });
  } catch (error: any) {
    const profileStatus = profileErrorStatus(error);
    if (profileStatus) return void res.status(profileStatus).json({ code: error?.code, error: error?.message || 'Invalid agent profile selection.' });
    if (error?.code === 'INVALID_AUTOMATION_POLICY') return void res.status(400).json({ code: error.code, error: error.message });
    if (String(error?.code) === 'SQLITE_CONSTRAINT_UNIQUE') {
      const missionId = routeParam(req.params.id);
      const key = String(req.header('Idempotency-Key') || '').trim();
      const existing = key ? sqlite.prepare('SELECT * FROM conversation_turns WHERE mission_id = ? AND idempotency_key = ?').get(missionId, key) as any : null;
      if (existing) {
        const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
        const requestedDelivery = String(req.body?.delivery || '');
        const mission = await workspaceManager.getMission(missionId);
        const requested = resolveTurnAttachments(req.body?.options && typeof req.body.options === 'object' ? { ...req.body.options } : {}, mission!.workspaceId);
        requested.modelCatalogId = requested.modelCatalogId || requested.model || undefined;
        delete requested.model;
        const conflictingClientMessageId = (typeof req.body?.clientMessageId === 'string' && req.body.clientMessageId.trim())
          || (typeof requested.clientMessageId === 'string' && requested.clientMessageId.trim())
          || key
          || undefined;
        if (conflictingClientMessageId) requested.clientMessageId = conflictingClientMessageId;
        if (existing.request_hash && existing.request_hash !== turnRequestHash(missionId, content, requestedDelivery, requested)) {
          return void res.status(409).json({ code: 'IDEMPOTENCY_KEY_REUSED', error: 'Idempotency key was already used for a different message.' });
        }
        return void res.status(200).json({
          ...turnDto(existing),
          requestedDelivery,
          effectiveDelivery: existing.delivery,
        });
      }
      return void res.status(409).json({ error: 'Idempotency key conflict' });
    }
    res.status(500).json({ error: error?.message || 'Failed to queue message' });
  }
});

installOrchestratorGraphRoutes(app, {
  sqlite,
  workspaceManager,
  runtimeHost,
  eventBus,
  attachmentStore,
  isDeletionFenced,
  turnDto,
  safeGetRuntimeCapabilities,
  orchestrator,
  retryMissionTasks: (missionId, taskIds) => trackMissionTurn(missionId, () => retryMissionTasksWithDurability(missionId, taskIds)),
});

app.post('/api/missions/:id/start', async (req: Request, res: Response) => {
  try {
    const missionId = routeParam(req.params.id);
    if (isDeletionFenced('mission', missionId)) return void res.status(409).json({ code: 'DELETION_IN_PROGRESS', error: 'Conversation deletion is in progress.' });
    const existingMission = await workspaceManager.getMission(missionId);
    if (!existingMission) return void res.status(404).json({ error: 'Mission not found' });
    const userRequest = req.body?.request || existingMission?.title || 'Execute Mission';
    const requestedPolicy = hasExplicitAutomationPolicy(req.body) ? normalizeAutomationPolicy(req.body, existingMission.automationPolicy || undefined) : undefined;
    const startOptions = resolveTurnAttachments(normalizeMissionStartOptions(req.body || {}, requestedPolicy), existingMission.workspaceId);
    await validateAgentProfileIds(startOptions.agentProfileIds, missionId);
    await configureMissionRouting(missionId, req.body || {});
    res.json(await trackMissionTurn(missionId, () => startMissionWithDurability(missionId, userRequest, startOptions, req.header('Idempotency-Key') || req.body?.clientMessageId)));
  } catch (error: any) {
    const message = error?.message || 'Failed to start mission';
    const profileStatus = profileErrorStatus(error);
    if (profileStatus) return void res.status(profileStatus).json({ code: error?.code, error: message });
    if (error?.code === 'TURN_ALREADY_RUNNING') {
      return void res.status(409).json({ code: 'TURN_ALREADY_RUNNING', error: message });
    }
    if (error?.code === 'INVALID_AUTOMATION_POLICY') return void res.status(400).json({ code: error.code, error: message });
    res.status(/^Invalid automation override:/.test(message) ? 400 : 500).json({ error: message });
  }
});

app.post('/api/missions/start', async (req: Request, res: Response) => {
  try {
    const {
      request,
      title,
      workspaceId,
      teamTemplate,
      trustMode,
      executionMode,
      automationSettings,
      automationOverrides,
      trustProfile,
      executionStrategy,
    } = req.body || {};
    const automationPolicy = normalizeAutomationPolicy({ trustMode, executionMode, automationSettings, automationOverrides, trustProfile, executionStrategy });
    const normalizedExecutionMode = executionModeForNewMission(req.body || {}, automationPolicy);
    const promptText = request || title || (Array.isArray(req.body?.attachmentIds) && req.body.attachmentIds.length ? 'Inspect the attached files.' : '');
    if (!promptText) return void res.status(400).json({ error: 'title or request is required' });

    let targetWorkspaceId = workspaceId;
    if (!targetWorkspaceId) {
      const existingWorkspaces = await workspaceManager.listWorkspaces();
      targetWorkspaceId = existingWorkspaces[0]?.id;
      if (!targetWorkspaceId) return void res.status(400).json({ error: 'Create or select a workspace before starting a mission.' });
    }
    if (isDeletionFenced('workspace', targetWorkspaceId)) return void res.status(409).json({ code: 'DELETION_IN_PROGRESS', error: 'Workspace deletion is in progress.' });

    const startOptions: Record<string, any> = {
      ...resolveTurnAttachments(normalizeMissionStartOptions(req.body || {}, automationPolicy), targetWorkspaceId),
      executionMode: normalizedExecutionMode,
      // Keep workspace scope in the idempotency fingerprint without relying on
      // the generated mission id, which would make retries impossible to match.
      workspaceId: targetWorkspaceId,
    };
    await validateAgentProfileIds(startOptions.agentProfileIds, undefined);
    const idempotencyKey = missionStartIdempotencyKey(req.header('Idempotency-Key') || req.body?.clientMessageId);
    const result = await createQueuedMissionStart({
      workspaceId: targetWorkspaceId,
      promptText,
      automationPolicy,
      teamTemplate: teamTemplate || 'default-core-dev-team',
      options: {
        ...startOptions,
      },
      idempotencyKey,
    });
    res.status(result.duplicate ? 200 : 202).json(result);
  } catch (error: any) {
    const message = error?.message || 'Failed to start mission';
    const profileStatus = profileErrorStatus(error);
    if (profileStatus) return void res.status(profileStatus).json({ code: error?.code, error: message });
    const status = error?.code === 'INVALID_AUTOMATION_POLICY'
      || /^Invalid automation override:/.test(message)
      || error?.code === 'IDEMPOTENCY_KEY_REUSED'
      || error?.code === 'IDEMPOTENCY_RECORD_INVALID' ? 400 : 500;
    res.status(status).json({ code: error?.code, error: message });
  }
});

app.get('/api/tasks/:id/diff', async (req: Request, res: Response) => {
  try {
    const taskId = routeParam(req.params.id);
    res.json({ diff: await mergeCoordinator.generateReviewPack(taskId) });
  } catch (error: any) { res.status(500).json({ error: error?.message || 'Failed to generate diff' }); }
});

app.get('/api/tasks/:id/changes', async (req: Request, res: Response) => {
  try {
    const id = routeParam(req.params.id);
    const task = await workspaceManager.getTask(id);
    if (!task || task.assignedRole !== 'builder') return void res.status(404).json({ error: 'Builder task not found.' });
    const live = liveProjectChanges.list(`builder:${id}`);
    if (live) return void res.json(live);
    const worktree = await workspaceManager.getWorktreeForTask(id);
    res.set('Cache-Control', 'no-store');
    const files = worktree && worktree.status !== 'abandoned' ? await stagedChanges.list(worktree.path, req.query.refresh === '1') : [];
    res.json({ mode: 'staged', files });
  } catch (error: any) { res.status(error.status || 500).json({ error: error.message || 'Could not list Builder changes.' }); }
});

app.get('/api/missions/:id/changes', async (req: Request, res: Response) => {
  try {
    const id = routeParam(req.params.id);
    const mission = await workspaceManager.getMission(id);
    if (!mission) return void res.status(404).json({ error: 'Mission not found.' });
    res.set('Cache-Control', 'no-store');
    const refresh = req.query.refresh === '1';
    const builders = (await workspaceManager.listTasks(id)).filter(task => task.assignedRole === 'builder' && task.planId === mission.planId).slice(0, 12);
    const summaries = await Promise.all(builders.map(async task => {
      const live = liveProjectChanges.list(`builder:${task.id}`);
      if (live) return { quality: live.quality, files: live.files.map(({ path, status, state }) => ({ path, status, state, taskId: task.id })) };
      const worktree = await workspaceManager.getWorktreeForTask(task.id);
      if (!worktree || worktree.status === 'abandoned') return { files: [] };
      const files = await stagedChanges.list(worktree.path, refresh).catch(error => {
        if (refresh) throw error;
        return stagedChanges.lastKnown(worktree.path, 15_000) || [];
      });
      return { files: files.map(({ path, status }) => ({ path, status, taskId: task.id })) };
    }));
    const files = summaries.flatMap(summary => summary.files as Array<{ path: string; status: string }>);
    res.json({ files, quality: summaries.some(summary => summary.quality === 'failed') ? 'failed' : undefined });
  } catch (error: any) { res.status(error.status || 500).json({ error: error.message || 'Could not list mission changes.' }); }
});

app.get('/api/tasks/:id/changes/file', async (req: Request, res: Response) => {
  try {
    const id = routeParam(req.params.id);
    const task = await workspaceManager.getTask(id);
    if (!task || task.assignedRole !== 'builder') return void res.status(404).json({ error: 'Builder task not found.' });
    const relative = typeof req.query.path === 'string' ? req.query.path : '';
    if (!relative || relative.length > 2048 || relative.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part))) {
      return void res.status(400).json({ error: 'Invalid workspace file path.' });
    }
    if (liveProjectChanges.get(`builder:${id}`)) {
      return void res.json(liveProjectChanges.preview(`builder:${id}`, relative, typeof req.query.revision === 'string' ? req.query.revision : ''));
    }
    const worktree = await workspaceManager.getWorktreeForTask(id);
    if (!worktree || worktree.status === 'abandoned') return void res.status(404).json({ error: 'Builder worktree is unavailable.' });
    res.set('Cache-Control', 'no-store');
    stagedChanges.invalidate(worktree.path);
    res.json(await workspaceManager.getWorktreeManager().getReviewFilePreview(worktree.path, relative));
  } catch (error: any) { res.status(error.status || 500).json({ error: error.message || 'Could not load this comparison.' }); }
});

app.post('/api/tasks/:id/changes/resolve', async (req: Request, res: Response) => {
  try {
    const id = routeParam(req.params.id);
    const task = await workspaceManager.getTask(id);
    if (!task || task.assignedRole !== 'builder') return void res.status(404).json({ error: 'Builder task not found.' });
    if (req.body?.action !== 'undo') return void res.status(400).json({ error: 'Choose Undo for live project changes.' });
    res.json(liveProjectChanges.undo(`builder:${id}`, liveUndoSelection(req.body.files)));
  } catch (error: any) { res.status(error.status || 500).json({ error: error.message || 'Could not undo changes.' }); }
});

app.get('/api/tasks/:id/worktree', async (req: Request, res: Response) => {
  try {
    const task = await workspaceManager.getTask(routeParam(req.params.id));
    if (!task) return void res.status(404).json({ error: 'Task not found' });
    if (!task.worktreeId) return void res.status(409).json({ error: 'This task does not have an isolated worktree yet.' });
    const requestedPath = typeof req.query.path === 'string' ? req.query.path : '';
    res.json(await workspaceManager.getWorktreeManager().inspectEntry(task.worktreeId, requestedPath));
  } catch (error: any) {
    const message = error?.message || 'Failed to inspect worktree';
    const status = /relative|escapes|symbolic/i.test(message) ? 400 : /ENOENT/.test(String(error?.code || message)) ? 404 : 500;
    res.status(status).json({ error: message });
  }
});

app.post('/api/tasks/:id/merge', async (req: Request, res: Response) => {
  try {
    const taskId = routeParam(req.params.id);
    const task = await workspaceManager.getTask(taskId);
    if (!task) return void res.status(404).json({ error: 'Task not found' });
    await orchestrator.assertWorkspaceWriteAllowed(task.missionId, task.planId);
    const mission = await workspaceManager.getMission(task.missionId);
    const policy = mission?.automationPolicy as any;
    const profile = policy?.profile === 'auto' || policy?.profile === 'review' || policy?.profile === 'ask'
      ? policy.profile
      : 'ask';
    const decision = actionBroker.authorize({
      action: 'workspaceApply',
      profile,
      overrides: policy?.overrides,
      boundary: 'workspace',
    });
    if (!decision.allowed || decision.requiresApproval) {
      return void res.status(409).json({ code: 'APPROVAL_REQUIRED', error: 'Workspace apply must continue through the mission approval flow.' });
    }
    const result = await publishOrApplyBuilder(taskId, {
      operationId: `direct-task-merge:${task.missionId}:${taskId}`,
      idempotencyKey: `direct-task-merge:${task.missionId}:${taskId}`,
    });
    if (!result.success) return void res.status(400).json({ error: result.output });
    res.json(result);
  } catch (error: any) {
    res.status(profileErrorStatus(error) || 500).json({ code: error?.code, error: error?.message || 'Failed to merge worktree' });
  }
});

app.get('/api/runtimes', async (_req, res) => {
  try {
    const statuses = await runtimeHost.discoverRuntimeStatuses();
    const caps = safeGetRuntimeCapabilities();
    res.json(statuses.map((status) => ({
      ...status,
      ...(caps[status.runtimeType] ? { adapterCapabilities: caps[status.runtimeType] } : {}),
    })));
  } catch (error: any) { res.status(500).json({ error: error?.message || 'Failed to discover runtimes' }); }
});

app.post('/api/runtimes/discover', async (_req, res) => {
  try { res.json(await runtimeHost.discoverRuntimeStatuses()); }
  catch (error: any) { res.status(500).json({ error: error?.message || 'Failed to probe runtimes' }); }
});

app.get('/api/accounts', async (_req, res) => {
  try { res.json(await runtimeHost.discoverAccounts()); }
  catch (error: any) { res.status(500).json({ error: error?.message || 'Failed to fetch account profiles' }); }
});

app.post('/api/accounts', async (req, res) => {
  try {
    const { runtimeType, provider, profileName, allowedRoles, schedulerAuto, authMethod, profileMode, endpointUrl, apiPreset } = req.body;
    if (!runtimeType || !profileName) return void res.status(400).json({ error: 'runtimeType and profileName are required' });
    const profile = await runtimeHost.createAccountProfile({
      runtimeType,
      provider,
      profileName,
      allowedRoles,
      schedulerAuto,
      authMethod,
      profileMode,
      ...(endpointUrl !== undefined ? { endpointUrl } : {}),
      ...(apiPreset !== undefined ? { apiPreset } : {}),
    } as Parameters<typeof runtimeHost.createAccountProfile>[0]);
    res.status(201).json(profile);
  } catch (error: any) {
    res.status(400).json({ error: error?.message || 'Failed to create account profile' });
  }
});

app.patch('/api/accounts/:id', async (req, res) => {
  try {
    const body = req.body || {};
    const { endpointUrl, apiPreset } = body;
    res.json(await runtimeHost.updateAccount(req.params.id, {
      ...body,
      ...(endpointUrl !== undefined ? { endpointUrl } : {}),
      ...(apiPreset !== undefined ? { apiPreset } : {}),
    }));
  }
  catch (error: any) { res.status(404).json({ error: error?.message || 'Failed to update account profile' }); }
});

app.delete('/api/accounts/:id', async (req, res) => {
  try {
    const deleted = await runtimeHost.deleteAccount(req.params.id);
    if (!deleted) return void res.status(404).json({ error: 'Account profile not found' });
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to delete account profile' });
  }
});

app.post('/api/accounts/:id/auth/begin', async (req, res) => {
  try {
    const { method, ...options } = req.body || {};
    if (!method) return void res.status(400).json({ error: 'method is required' });
    const result = await runtimeHost.beginAuthentication(req.params.id, method, options);
    if (result.status === 'failed') {
      return void res.status(400).json({ ...result, error: result.instructions || 'Authentication failed.' });
    }
    res.status(202).json(result);
  } catch (error: any) {
    res.status(400).json({ error: error?.message || 'Failed to start authentication' });
  }
});

app.get('/api/accounts/:id/auth/:authId', async (req, res) => {
  try { res.json(await runtimeHost.pollAuthentication(req.params.id, req.params.authId)); }
  catch (error: any) { res.status(404).json({ error: error?.message || 'Failed to poll authentication' }); }
});

app.post('/api/accounts/:id/verify', async (req, res) => {
  try { res.json(await runtimeHost.verifyAccount(req.params.id)); }
  catch (error: any) { res.status(400).json({ error: error?.message || 'Account verification failed' }); }
});

app.post('/api/accounts/:id/logout', async (req, res) => {
  try { res.json(await runtimeHost.logoutAccount(req.params.id)); }
  catch (error: any) { res.status(400).json({ error: error?.message || 'Runtime logout failed' }); }
});

app.post('/api/accounts/:id/models/refresh', async (req, res) => {
  try {
    const models = await runtimeHost.refreshModels(req.params.id);
    res.json({ models, refreshedAt: new Date().toISOString() });
  } catch (error: any) {
    res.status(400).json({ error: error?.message || 'Model discovery failed' });
  }
});

app.get('/api/models', async (req, res) => {
  try {
    const models = req.query.refresh === 'true' ? await runtimeHost.discoverModels() : runtimeHost.getCachedModels();
    res.json(models);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to load model catalog' });
  }
});

function normalizeProfileBindingInput(
  value: unknown,
  defaults: { scopeType?: string; scopeId?: string; role?: string } = {},
): Record<string, unknown> {
  if (!isRecord(value)) throw profileClientError('Agent profile binding must be a JSON object.');
  const scopeType = String(defaults.scopeType ?? value.scopeType ?? value.scope_type ?? '').trim().toLowerCase();
  const scopeId = String(defaults.scopeId ?? value.scopeId ?? value.scope_id ?? '').trim();
  const rawRole = String(defaults.role ?? value.role ?? value.agentRole ?? '').trim().toLowerCase();
  const profileId = String(value.profileId ?? value.profile_id ?? value.agentProfileId ?? '').trim();
  if (!PROFILE_SCOPE_TYPES.has(scopeType)) throw profileClientError('Binding scopeType must be global, workspace, or team_template.');
  if (!scopeId) throw profileClientError('Binding scopeId is required.');
  if (!isAgentRole(rawRole)) throw profileClientError('Binding role must be one of the fixed core roles.');
  if (!profileId) throw profileClientError('Binding profileId is required.');
  const rawOverride = value.override ?? value.profileOverride ?? value.profile_override;
  if (rawOverride !== undefined && !isRecord(rawOverride)) throw profileClientError('Binding override must be an object.');
  if (isRecord(rawOverride) && rawOverride.role !== undefined
    && (!isAgentRole(rawOverride.role) || String(rawOverride.role).toLowerCase() !== rawRole)) {
    throw profileClientError(`Binding override role must remain '${rawRole}'.`, 'PROFILE_ROLE_IMMUTABLE');
  }
  return {
    scopeType,
    scopeId,
    role: rawRole,
    profileId,
    isDefault: value.isDefault === true,
    ...(safeProfileOverride(rawOverride) ? { override: safeProfileOverride(rawOverride) } : {}),
  };
}

async function validateProfileForRole(profileId: string, role: AgentRole): Promise<Record<string, unknown>> {
  const stored = await getStoredAgentProfile(profileId);
  const safe = safeAgentProfile(stored);
  if (!safe) throw profileClientError(`Agent profile '${profileId}' was not found.`, 'AGENT_PROFILE_NOT_FOUND');
  if (safe.role !== role) throw profileClientError(`Agent profile '${profileId}' is assigned to fixed role '${safe.role}', not '${role}'.`, 'AGENT_PROFILE_ROLE_MISMATCH');
  if (safe.archivedAt) throw profileClientError(`Agent profile '${profileId}' is archived and cannot be selected.`, 'AGENT_PROFILE_ARCHIVED');
  return safe;
}

async function validateProfileBindingScope(scopeType: string, scopeId: string): Promise<void> {
  if (scopeType === 'workspace') {
    if (!await workspaceManager.getWorkspace(scopeId)) throw profileClientError('Workspace not found.', 'BINDING_SCOPE_NOT_FOUND');
    return;
  }
  if (scopeType === 'team_template') {
    if (!db.select().from((schema as any).teamTemplates).where(eq((schema as any).teamTemplates.id, scopeId)).get()) {
      throw profileClientError('Team template not found.', 'BINDING_SCOPE_NOT_FOUND');
    }
  }
}

async function sendAgentProfileList(res: Response, includeArchived = false): Promise<void> {
  const rows = await listStoredAgentProfiles(includeArchived);
  res.json(rows.map(safeAgentProfile).filter((profile): profile is Record<string, unknown> => Boolean(profile)));
}

async function sendAgentProfileBindings(res: Response, scopeType: string, scopeId: string): Promise<void> {
  const rows = await listStoredAgentProfileBindings(scopeType, scopeId);
  res.json(rows.map(safeProfileBinding).filter((binding): binding is Record<string, unknown> => Boolean(binding)));
}

async function createOrUpdateAgentProfileBinding(res: Response, value: unknown, defaults: { scopeType?: string; scopeId?: string; role?: string } = {}): Promise<void> {
  const binding = normalizeProfileBindingInput(value, defaults);
  await validateProfileBindingScope(String(binding.scopeType), String(binding.scopeId));
  await validateProfileForRole(String(binding.profileId), binding.role as AgentRole);
  const result = await bindStoredAgentProfile(binding);
  const safe = safeProfileBinding(result);
  if (!safe) throw profileStoreError('Profile binding was saved but could not be reloaded safely.');
  res.status(200).json(safe);
}

async function removeAgentProfileBinding(res: Response, scopeType: string, scopeId: string, role: string, profileId?: string): Promise<void> {
  if (!PROFILE_SCOPE_TYPES.has(scopeType) || (!isAgentRole(role) && !profileId)) throw profileClientError('Invalid profile binding scope or role.');
  await validateProfileBindingScope(scopeType, scopeId);
  if (profileId) {
    const profile = await workspaceManager.getAgentProfile(profileId);
    if (!profile || (isAgentRole(role) && profile.role !== role)) throw profileClientError('Profile binding does not match its fixed role.');
    await unbindStoredAgentProfile(scopeType, scopeId, profile.role, profileId);
    res.json({ success: true, scopeType, scopeId, profileId, role: profile.role });
    return;
  }
  await unbindStoredAgentProfile(scopeType, scopeId, role as AgentRole);
  res.json({ success: true, scopeType, scopeId, role: role.toLowerCase() });
}

// Named profiles are global resources. Every route below is protected by the
// AtrisHub session/Premium middleware installed above; only the safe projection
// leaves this process and no credentials or runtime config are serialized.
app.get('/api/agent-profiles/bindings', async (req, res) => {
  try {
    const scopeType = String(req.query.scopeType || req.query.scope_type || '').trim().toLowerCase();
    const scopeId = String(req.query.scopeId || req.query.scope_id || '').trim();
    if (!PROFILE_SCOPE_TYPES.has(scopeType) || !scopeId) throw profileClientError('scopeType and scopeId are required to list profile bindings.');
    await validateProfileBindingScope(scopeType, scopeId);
    await sendAgentProfileBindings(res, scopeType, scopeId);
  } catch (error: any) {
    const status = profileErrorStatus(error) || 500;
    res.status(status).json({ code: error?.code, error: error?.message || 'Failed to list agent profile bindings' });
  }
});

app.put('/api/agent-profiles/bindings', async (req, res) => {
  try { await createOrUpdateAgentProfileBinding(res, req.body); }
  catch (error: any) { const status = profileErrorStatus(error) || 500; res.status(status).json({ code: error?.code, error: error?.message || 'Failed to save agent profile binding' }); }
});
app.post('/api/agent-profiles/bindings', async (req, res) => {
  try { await createOrUpdateAgentProfileBinding(res, req.body); }
  catch (error: any) { const status = profileErrorStatus(error) || 500; res.status(status).json({ code: error?.code, error: error?.message || 'Failed to save agent profile binding' }); }
});
app.delete('/api/agent-profiles/bindings', async (req, res) => {
  try {
    const scopeType = String(req.query.scopeType || req.body?.scopeType || '').trim().toLowerCase();
    const scopeId = String(req.query.scopeId || req.body?.scopeId || '').trim();
    const role = String(req.query.role || req.body?.role || '').trim().toLowerCase();
    const profileId = String(req.query.profileId || req.query.agentProfileId || req.body?.profileId || req.body?.agentProfileId || '').trim() || undefined;
    await removeAgentProfileBinding(res, scopeType, scopeId, role, profileId);
  } catch (error: any) { const status = profileErrorStatus(error) || 500; res.status(status).json({ code: error?.code, error: error?.message || 'Failed to remove agent profile binding' }); }
});

app.get('/api/agent-profiles', async (req, res) => {
  try { await sendAgentProfileList(res, req.query.includeArchived === 'true'); }
  catch (error: any) { const status = profileErrorStatus(error) || 500; res.status(status).json({ code: error?.code, error: error?.message || 'Failed to list agent profiles' }); }
});

app.post('/api/agent-profiles', async (req, res) => {
  try {
    const profile = normalizeAgentProfileInput(req.body);
    const created = await callStoredProfileMutation('createAgentProfile', profile);
    const safe = safeAgentProfile(created);
    if (!safe) throw profileStoreError('Agent profile was saved but could not be reloaded safely.');
    res.status(201).json(safe);
  } catch (error: any) {
    const message = error?.message || 'Failed to create agent profile';
    const status = profileErrorStatus(error) || (String(error?.code).includes('UNIQUE') ? 409 : 500);
    res.status(status).json({ code: error?.code, error: message });
  }
});

app.get('/api/agent-profiles/:id', async (req, res) => {
  try {
    const profile = await getStoredAgentProfile(routeParam(req.params.id), req.query.includeArchived === 'true');
    const safe = safeAgentProfile(profile);
    if (!safe || (safe.archivedAt && req.query.includeArchived !== 'true')) return void res.status(404).json({ error: 'Agent profile not found.' });
    res.json(safe);
  } catch (error: any) { const status = profileErrorStatus(error) || 500; res.status(status).json({ code: error?.code, error: error?.message || 'Failed to get agent profile' }); }
});

app.patch('/api/agent-profiles/:id', async (req, res) => {
  try {
    const id = routeParam(req.params.id);
    const existing = await getStoredAgentProfile(id, true);
    const safeExisting = safeAgentProfile(existing);
    if (!safeExisting) return void res.status(404).json({ error: 'Agent profile not found.' });
    if (safeExisting.archivedAt) return void res.status(409).json({ code: 'AGENT_PROFILE_ARCHIVED', error: 'Archived agent profiles cannot be edited.' });
    const patch = normalizeAgentProfilePatch(req.body, safeExisting as unknown as AgentProfile);
    const updated = await callStoredProfileMutation('updateAgentProfile', id, patch);
    const safe = safeAgentProfile(updated);
    if (!safe) throw profileStoreError('Agent profile was updated but could not be reloaded safely.');
    res.json(safe);
  } catch (error: any) { const status = profileErrorStatus(error) || 500; res.status(status).json({ code: error?.code, error: error?.message || 'Failed to update agent profile' }); }
});

app.delete('/api/agent-profiles/:id', async (req, res) => {
  try {
    const id = routeParam(req.params.id);
    const existing = await getStoredAgentProfile(id, true);
    const safeExisting = safeAgentProfile(existing);
    if (!safeExisting) return void res.status(404).json({ error: 'Agent profile not found.' });
    if (safeExisting.archivedAt) return res.json(safeExisting);
    const archived = await callStoredProfileMutation('archiveAgentProfile', id);
    const safe = safeAgentProfile(archived);
    if (!safe) throw profileStoreError('Agent profile was archived but could not be reloaded safely.');
    res.json(safe);
  } catch (error: any) { const status = profileErrorStatus(error) || 500; res.status(status).json({ code: error?.code, error: error?.message || 'Failed to archive agent profile' }); }
});

async function nestedProfileBindingsGet(req: Request, res: Response, scopeType: 'workspace' | 'team_template'): Promise<void> {
  try {
    const scopeId = routeParam(req.params.id);
    await validateProfileBindingScope(scopeType, scopeId);
    await sendAgentProfileBindings(res, scopeType, scopeId);
  } catch (error: any) { const status = profileErrorStatus(error) || 500; res.status(status).json({ code: error?.code, error: error?.message || 'Failed to list agent profile bindings' }); }
}

async function nestedProfileBindingPut(req: Request, res: Response, scopeType: 'workspace' | 'team_template'): Promise<void> {
  try { await createOrUpdateAgentProfileBinding(res, req.body, { scopeType, scopeId: routeParam(req.params.id), role: routeParam(req.params.role) }); }
  catch (error: any) { const status = profileErrorStatus(error) || 500; res.status(status).json({ code: error?.code, error: error?.message || 'Failed to save agent profile binding' }); }
}

async function nestedProfileBindingDelete(req: Request, res: Response, scopeType: 'workspace' | 'team_template'): Promise<void> {
  try { await removeAgentProfileBinding(res, scopeType, routeParam(req.params.id), routeParam(req.params.role).toLowerCase()); }
  catch (error: any) { const status = profileErrorStatus(error) || 500; res.status(status).json({ code: error?.code, error: error?.message || 'Failed to remove agent profile binding' }); }
}

for (const scopeType of ['workspace', 'team_template'] as const) {
  const prefix = scopeType === 'workspace' ? '/api/workspaces' : '/api/team-templates';
  app.get(`${prefix}/:id/agent-profile-bindings`, (req, res) => void nestedProfileBindingsGet(req, res, scopeType));
  app.get(`${prefix}/:id/agent-profiles`, (req, res) => void nestedProfileBindingsGet(req, res, scopeType));
  app.put(`${prefix}/:id/agent-profile-bindings/:role`, (req, res) => void nestedProfileBindingPut(req, res, scopeType));
  app.put(`${prefix}/:id/agent-profiles/:role`, (req, res) => void nestedProfileBindingPut(req, res, scopeType));
  app.post(`${prefix}/:id/agent-profile-bindings/:role`, (req, res) => void nestedProfileBindingPut(req, res, scopeType));
  app.delete(`${prefix}/:id/agent-profile-bindings/:role`, (req, res) => void nestedProfileBindingDelete(req, res, scopeType));
  app.delete(`${prefix}/:id/agent-profiles/:role`, (req, res) => void nestedProfileBindingDelete(req, res, scopeType));
}

const validRoles = new Set(['orchestrator', 'builder', 'reviewer', 'researcher', 'qa']);
const validReasoning = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const validSelectionModes = new Set(['auto', 'prefer', 'fixed']);
const validPolicyScopes = new Set(['team_template', 'workspace', 'mission']);

function normalizeTeamRoles(roles: Array<Record<string, unknown>>): any[] {
  const seen = new Set<string>();
  return (Array.isArray(roles) ? roles : []).filter((role) => {
    const id = String(role?.role || '').toLowerCase();
    if (!validRoles.has(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  }).map((role) => {
    const canonicalRole = String(role.role).toLowerCase() as AgentRole;
    const modelCatalogId = String(role.modelCatalogId || role.modelProfileId || '').trim();
    const fallbackCatalogIds = normalizeFallbackCatalogIds(role.fallbackCatalogIds, modelCatalogId);
    const preferredReasoning = validReasoning.has(String(role.preferredReasoning)) ? String(role.preferredReasoning) : undefined;
    const routeSelectionMode = validSelectionModes.has(String(role.routeSelectionMode))
      ? String(role.routeSelectionMode)
      : modelCatalogId ? 'prefer' : 'auto';
    const rawProfile = role.profile ?? role.agentProfile;
    let profile: Record<string, unknown> | undefined;
    if (rawProfile !== undefined) {
      if (!isRecord(rawProfile)) throw profileClientError(`Profile for role '${canonicalRole}' must be an object.`);
      const profileId = cleanProfileString(role.profileId)
        || cleanProfileString(role.agentProfileId)
        || cleanProfileString(rawProfile.id)
        || cleanProfileString(rawProfile.profileId);
      if (!profileId) throw profileClientError(`Profile for role '${canonicalRole}' must include a profileId.`);
      profile = safeAgentProfile({ ...rawProfile, id: profileId, role: rawProfile.role ?? canonicalRole }) ?? undefined;
      if (!profile) throw profileClientError(`Profile for role '${canonicalRole}' is invalid.`);
      if (profile.role !== canonicalRole) throw profileClientError(`Profile for role '${canonicalRole}' is assigned to fixed role '${profile.role}'.`, 'AGENT_PROFILE_ROLE_MISMATCH');
    }
    const profileId = cleanProfileString(role.profileId)
      || cleanProfileString(role.agentProfileId)
      || (profile ? String(profile.id) : undefined);
    return {
      role: canonicalRole,
      modelProfileId: modelCatalogId,
      modelCatalogId,
      accountProfileId: String(role.accountProfileId || '').trim(),
      fallbackCatalogIds,
      preferredReasoning,
      routeSelectionMode,
      defaultCapabilities: Array.isArray(role.defaultCapabilities) ? role.defaultCapabilities.map(String) : [],
      accessLevel: String(role.accessLevel || 'read'),
      ...(profileId ? { profileId, agentProfileId: profileId } : {}),
      ...(profile ? { profile } : {}),
      ...(typeof role.isDefault === 'boolean' ? { isDefault: role.isDefault } : {}),
    };
  });
}

type NormalizedTemplateProfileFields = {
  agentProfiles?: Record<string, unknown>[];
  profiles?: Record<string, unknown>[];
  profileDefaults?: Partial<Record<AgentRole, string>>;
  defaultProfileIds?: Partial<Record<AgentRole, string>>;
};

function normalizeTemplateProfileFields(value: unknown): NormalizedTemplateProfileFields {
  if (!isRecord(value)) return {};
  const result: NormalizedTemplateProfileFields = {};
  for (const key of ['agentProfiles', 'profiles'] as const) {
    if (value[key] === undefined) continue;
    if (!Array.isArray(value[key])) throw profileClientError(`${key} must be an array.`);
    const profiles: Record<string, unknown>[] = [];
    for (const item of value[key]) {
      if (!isRecord(item)) throw profileClientError(`${key} entries must be objects.`);
      const id = cleanProfileString(item.id) || cleanProfileString(item.profileId);
      if (!id) throw profileClientError(`${key} entries must include a profile id.`);
      const profile = safeAgentProfile({ ...item, id });
      if (!profile) throw profileClientError(`${key} contains an invalid agent profile.`);
      profiles.push(profile);
    }
    result[key] = profiles;
  }
  for (const key of ['profileDefaults', 'defaultProfileIds'] as const) {
    if (value[key] === undefined) continue;
    if (!isRecord(value[key])) throw profileClientError(`${key} must be an object keyed by fixed agent roles.`);
    const ids: Partial<Record<AgentRole, string>> = {};
    for (const [rawRole, rawValue] of Object.entries(value[key])) {
      const role = rawRole.toLowerCase();
      if (!isAgentRole(role)) throw profileClientError(`Unknown agent profile role '${rawRole}'.`);
      const id = typeof rawValue === 'string'
        ? rawValue.trim()
        : isRecord(rawValue)
          ? cleanProfileString(rawValue.id) || cleanProfileString(rawValue.profileId) || ''
          : '';
      if (!id) throw profileClientError(`${key}.${role} must identify an agent profile.`);
      ids[role as AgentRole] = id;
    }
    result[key] = ids;
  }
  return result;
}

function profileIdForTemplateRole(
  role: AgentRole,
  roleEntry: Record<string, unknown> | undefined,
  profileFields: NormalizedTemplateProfileFields,
): string | undefined {
  return cleanProfileString(roleEntry?.profileId)
    || cleanProfileString(roleEntry?.agentProfileId)
    || profileFields.defaultProfileIds?.[role]
    || profileFields.profileDefaults?.[role]
    || (profileFields.agentProfiles || profileFields.profiles || []).find((profile) => profile.role === role)?.id as string | undefined;
}

async function readTeamTemplate(templateId: string): Promise<any | null> {
  const template = db.select().from((schema as any).teamTemplates)
    .where(eq((schema as any).teamTemplates.id, templateId)).get() as any;
  if (!template) return null;
  const roles = db.select().from((schema as any).teamRoles)
    .where(eq((schema as any).teamRoles.templateId, templateId)).all() as any[];
  const policies = db.select().from((schema as any).executionPolicies).where(and(
    eq((schema as any).executionPolicies.scopeType, 'team_template'),
    eq((schema as any).executionPolicies.scopeId, templateId),
  )).all() as any[];
  const byRole = new Map(policies.map((policy) => [policy.role, policy]));
  const profileBindings = await listStoredAgentProfileBindingsIfAvailable('team_template', templateId);
  const bindingsByRole = new Map<string, Record<string, unknown>>();
  for (const binding of profileBindings) {
    const safeBinding = safeProfileBinding(binding);
    if (safeBinding?.role) bindingsByRole.set(String(safeBinding.role), safeBinding);
  }
  const boundProfileRows = await Promise.all([...bindingsByRole.values()].map(async (binding) => {
    try { return safeAgentProfile(await getStoredAgentProfile(String(binding.profileId))); }
    catch { return null; }
  }));
  const boundProfiles = boundProfileRows.filter((profile): profile is Record<string, unknown> => Boolean(profile));
  const profileDefaults: Partial<Record<AgentRole, string>> = {};
  for (const binding of bindingsByRole.values()) {
    if (binding.isDefault === true && binding.role && binding.profileId) profileDefaults[binding.role as AgentRole] = String(binding.profileId);
  }
  const workerPolicy = resolveWorkerPoolPolicy(template);
  return {
    ...template,
    maxParallelAgents: workerPolicy.maxParallelAgents,
    workerPools: workerPolicy.pools,
    roles: roles.map((role) => {
      const policy = byRole.get(role.role) as any;
      const binding = bindingsByRole.get(String(role.role));
      return {
        ...role,
        modelCatalogId: policy?.modelCatalogId || role.modelProfileId || '',
        accountProfileId: policy?.accountProfileId || role.accountProfileId || '',
        fallbackCatalogIds: policy?.fallbackCatalogIds || [],
        preferredReasoning: policy?.reasoningLevel || undefined,
        routeSelectionMode: policy?.selectionMode || (role.modelProfileId ? 'prefer' : 'auto'),
        ...(binding?.profileId ? { profileId: binding.profileId, agentProfileId: binding.profileId } : {}),
        ...(binding?.override ? { profile: binding.override } : {}),
      };
    }),
    ...(boundProfiles.length ? { agentProfiles: boundProfiles, profiles: boundProfiles } : {}),
    ...(Object.keys(profileDefaults).length ? { profileDefaults, defaultProfileIds: profileDefaults } : {}),
  };
}

async function replaceTemplateRoles(templateId: string, inputRoles: any[], inputProfileFields: unknown = {}): Promise<void> {
  const roles = normalizeTeamRoles(inputRoles);
  const profileFields = normalizeTemplateProfileFields(inputProfileFields);
  const profileIdsByRole = new Map<AgentRole, string>();
  for (const role of roles) {
    const profileId = profileIdForTemplateRole(role.role as AgentRole, role, profileFields);
    if (profileId) profileIdsByRole.set(role.role as AgentRole, profileId);
  }
  const hasProfileData = profileIdsByRole.size > 0
    || Object.keys(profileFields.profileDefaults || {}).length > 0
    || Object.keys(profileFields.defaultProfileIds || {}).length > 0;
  const hasBindingStore = true;
  if (hasProfileData && !hasBindingStore) throw profileStoreError('Agent profile bindings are unavailable.');
  if (hasBindingStore) {
    for (const [role, profileId] of profileIdsByRole) {
      const stored = await getStoredAgentProfile(profileId);
      const safe = safeAgentProfile(stored);
      if (!safe) throw profileClientError(`Agent profile '${profileId}' was not found.`, 'AGENT_PROFILE_NOT_FOUND');
      if (safe.role !== role) throw profileClientError(`Agent profile '${profileId}' is assigned to fixed role '${safe.role}', not '${role}'.`, 'AGENT_PROFILE_ROLE_MISMATCH');
      if (safe.archivedAt) throw profileClientError(`Agent profile '${profileId}' is archived and cannot be bound.`, 'AGENT_PROFILE_ARCHIVED');
    }
  }
  db.delete((schema as any).teamRoles).where(eq((schema as any).teamRoles.templateId, templateId)).run();
  db.delete((schema as any).executionPolicies).where(and(
    eq((schema as any).executionPolicies.scopeType, 'team_template'),
    eq((schema as any).executionPolicies.scopeId, templateId),
  )).run();
  for (const role of roles) {
    db.insert((schema as any).teamRoles).values({
      id: crypto.randomUUID(),
      templateId,
      role: role.role,
      modelProfileId: role.modelCatalogId,
      accountProfileId: role.accountProfileId,
      defaultCapabilities: role.defaultCapabilities,
      accessLevel: role.accessLevel,
    }).run();
    db.insert((schema as any).executionPolicies).values({
      id: crypto.randomUUID(),
      scopeType: 'team_template',
      scopeId: templateId,
      role: role.role,
      modelCatalogId: role.modelCatalogId || null,
      accountProfileId: role.accountProfileId || null,
      reasoningLevel: role.preferredReasoning || null,
      fallbackCatalogIds: role.fallbackCatalogIds,
      selectionMode: role.routeSelectionMode,
      source: 'team_template',
      updatedAt: new Date().toISOString(),
    }).run();
  }
  if (hasBindingStore) {
    for (const role of AGENT_ROLES) await unbindStoredAgentProfile('team_template', templateId, role);
    for (const role of roles) {
      const profileId = profileIdsByRole.get(role.role as AgentRole);
      if (!profileId) continue;
      const isDefault = role.isDefault === true
        || profileFields.defaultProfileIds?.[role.role as AgentRole] === profileId
        || profileFields.profileDefaults?.[role.role as AgentRole] === profileId;
      await bindStoredAgentProfile({
        scopeType: 'team_template',
        scopeId: templateId,
        role: role.role,
        profileId,
        isDefault,
        override: safeProfileOverride(role.profile),
      });
    }
  }
}

app.get('/api/team-templates', async (_req, res) => {
  try {
    const templates = db.select().from((schema as any).teamTemplates).all() as any[];
    res.json(await Promise.all(templates.map((template) => readTeamTemplate(template.id))));
  } catch (error: any) {
    const profileStatus = profileErrorStatus(error);
    res.status(profileStatus || 500).json({ code: error?.code, error: error?.message || 'Failed to fetch team templates' });
  }
});

app.post('/api/team-templates', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const description = String(req.body?.description || '').trim();
    const roles = normalizeTeamRoles(req.body?.roles || []);
    const profileFields = normalizeTemplateProfileFields(req.body || {});
    if (!name) return void res.status(400).json({ error: 'Template name is required.' });
    if (!roles.length) return void res.status(400).json({ error: 'Select at least one valid agent role.' });
    const duplicate = (db.select().from((schema as any).teamTemplates).all() as any[])
      .some((template) => String(template.name).trim().toLowerCase() === name.toLowerCase());
    if (duplicate) return void res.status(409).json({ error: `A team template named '${name}' already exists.` });

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    sqlite.transaction(() => {
      const workerPolicy = resolveWorkerPoolPolicy(req.body);
      db.insert((schema as any).teamTemplates).values({ id, name, description, maxParallelAgents: workerPolicy.maxParallelAgents,
        workerPools: workerPolicy.pools, isDefault: false, createdAt: now }).run();
    })();
    await replaceTemplateRoles(id, roles, profileFields);
    res.status(201).json(await readTeamTemplate(id));
  } catch (error: any) {
    const profileStatus = profileErrorStatus(error);
    res.status(profileStatus || 500).json({ code: error?.code, error: error?.message || 'Failed to create team template' });
  }
});

app.patch('/api/team-templates/:id', async (req, res) => {
  try {
    const template = await readTeamTemplate(req.params.id);
    if (!template) return void res.status(404).json({ error: 'Team template not found.' });
    const name = String(req.body?.name ?? template.name).trim();
    const description = String(req.body?.description ?? template.description).trim();
    const roles = req.body?.roles === undefined ? template.roles : normalizeTeamRoles(req.body.roles);
    const profileFields = req.body?.roles === undefined
      ? normalizeTemplateProfileFields(template)
      : normalizeTemplateProfileFields(req.body || {});
    if (!name) return void res.status(400).json({ error: 'Template name is required.' });
    if (!roles.length) return void res.status(400).json({ error: 'Select at least one valid agent role.' });
    const duplicate = (db.select().from((schema as any).teamTemplates).all() as any[])
      .some((item) => item.id !== req.params.id && String(item.name).trim().toLowerCase() === name.toLowerCase());
    if (duplicate) return void res.status(409).json({ error: `A team template named '${name}' already exists.` });

    sqlite.transaction(() => {
      const workerPolicy = resolveWorkerPoolPolicy(req.body?.maxParallelAgents === undefined && req.body?.workerPools === undefined ? template : req.body);
      db.update((schema as any).teamTemplates).set({ name, description, maxParallelAgents: workerPolicy.maxParallelAgents, workerPools: workerPolicy.pools })
        .where(eq((schema as any).teamTemplates.id, req.params.id)).run();
    })();
    await replaceTemplateRoles(req.params.id, roles, profileFields);
    res.json(await readTeamTemplate(req.params.id));
  } catch (error: any) {
    const profileStatus = profileErrorStatus(error);
    res.status(profileStatus || 500).json({ code: error?.code, error: error?.message || 'Failed to update team template' });
  }
});

app.post('/api/team-templates/:id/default', async (req, res) => {
  try {
    if (!await readTeamTemplate(req.params.id)) return void res.status(404).json({ error: 'Team template not found.' });
    sqlite.transaction(() => {
      for (const template of db.select().from((schema as any).teamTemplates).all() as any[]) {
        db.update((schema as any).teamTemplates)
          .set({ isDefault: template.id === req.params.id })
          .where(eq((schema as any).teamTemplates.id, template.id)).run();
      }
    })();
    res.json(await readTeamTemplate(req.params.id));
  } catch (error: any) {
    const profileStatus = profileErrorStatus(error);
    res.status(profileStatus || 500).json({ code: error?.code, error: error?.message || 'Failed to set the default team template' });
  }
});

app.delete('/api/team-templates/:id', async (req, res) => {
  try {
    const template = await readTeamTemplate(req.params.id);
    if (!template) return void res.status(404).json({ error: 'Team template not found.' });
    if (template.isDefault) return void res.status(409).json({ error: 'The default template cannot be deleted. Set another template as default first.' });
    for (const role of AGENT_ROLES) await unbindStoredAgentProfile('team_template', req.params.id, role);
    sqlite.transaction(() => {
      db.delete((schema as any).executionPolicies).where(and(
        eq((schema as any).executionPolicies.scopeType, 'team_template'),
        eq((schema as any).executionPolicies.scopeId, req.params.id),
      )).run();
      db.delete((schema as any).teamRoles).where(eq((schema as any).teamRoles.templateId, req.params.id)).run();
      db.delete((schema as any).teamTemplates).where(eq((schema as any).teamTemplates.id, req.params.id)).run();
    })();
    res.json({ success: true });
  } catch (error: any) {
    const profileStatus = profileErrorStatus(error);
    res.status(profileStatus || 500).json({ code: error?.code, error: error?.message || 'Failed to delete team template' });
  }
});

app.get('/api/execution-policies/:scopeType/:scopeId', async (req, res) => {
  try {
    const scopeType = String(req.params.scopeType);
    if (!validPolicyScopes.has(scopeType)) return void res.status(400).json({ error: 'Invalid execution policy scope.' });
    res.json(await workspaceManager.listRoleExecutionPolicies(scopeType as any, req.params.scopeId));
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to load execution policies' });
  }
});

app.put('/api/execution-policies/:scopeType/:scopeId/:role', async (req, res) => {
  try {
    const scopeType = String(req.params.scopeType);
    const role = String(req.params.role).toLowerCase();
    if (!validPolicyScopes.has(scopeType) || !validRoles.has(role)) {
      return void res.status(400).json({ error: 'Invalid execution policy scope or role.' });
    }
    const modelCatalogId = String(req.body?.modelCatalogId || '').trim() || undefined;
    const fallbackCatalogIds = normalizeFallbackCatalogIds(req.body?.fallbackCatalogIds, modelCatalogId);
    const selectionMode = validSelectionModes.has(String(req.body?.selectionMode))
      ? String(req.body.selectionMode)
      : modelCatalogId ? 'prefer' : 'auto';
    const accountProfileId = String(req.body?.accountProfileId || '').trim() || undefined;
    if (selectionMode === 'fixed' && !modelCatalogId && !accountProfileId && fallbackCatalogIds.length === 0) {
      return void res.status(400).json({ error: 'Fixed routing requires a model, account, or explicit fallback route.' });
    }
    const reasoning = validReasoning.has(String(req.body?.reasoningLevel)) ? String(req.body.reasoningLevel) : undefined;
    await workspaceManager.upsertRoleExecutionPolicy(scopeType as any, req.params.scopeId, {
      role: role as any,
      selectionMode: selectionMode as any,
      modelCatalogId,
      accountProfileId,
      reasoningLevel: reasoning as any,
      fallbackCatalogIds,
    });
    res.json({ success: true, policies: await workspaceManager.listRoleExecutionPolicies(scopeType as any, req.params.scopeId) });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to save execution policy' });
  }
});

app.delete('/api/execution-policies/:scopeType/:scopeId', async (req, res) => {
  try {
    const scopeType = String(req.params.scopeType);
    if (!validPolicyScopes.has(scopeType)) return void res.status(400).json({ error: 'Invalid execution policy scope.' });
    await workspaceManager.deleteRoleExecutionPolicies(scopeType as any, req.params.scopeId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to clear execution policies' });
  }
});

app.get('/api/missions/:id/events', async (req, res) => {
  try {
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(500, Math.floor(requestedLimit))
      : 200;
    const isTail = req.query.tail === 'true' || req.query.tail === '1';
    const beforeSequenceRaw = req.query.beforeSequence;
    const beforeSequence = typeof beforeSequenceRaw === 'string' && beforeSequenceRaw.trim() !== ''
      ? Number(beforeSequenceRaw)
      : undefined;

    if (isTail || (beforeSequence !== undefined && Number.isFinite(beforeSequence))) {
      const rows = (beforeSequence !== undefined && Number.isFinite(beforeSequence)
        ? sqlite.prepare(`SELECT id, payload, sequence, schema_version FROM mission_events
            WHERE mission_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?`)
            .all(req.params.id, Math.floor(beforeSequence), limit + 1)
        : sqlite.prepare(`SELECT id, payload, sequence, schema_version FROM mission_events
            WHERE mission_id = ? ORDER BY sequence DESC LIMIT ?`)
            .all(req.params.id, limit + 1)) as Array<{ id: string; payload: string; sequence: number; schema_version: number }>;
      const hasMore = rows.length > limit;
      const visibleRows = (hasMore ? rows.slice(0, limit) : rows).reverse();
      res.setHeader('X-Has-More', String(hasMore));
      if (hasMore && visibleRows.length > 0) {
        res.setHeader('X-Earliest-Sequence', String(visibleRows[0].sequence));
      }
      res.json(visibleRows.map((row) => ({ ...JSON.parse(row.payload), sequence: row.sequence, schemaVersion: row.schema_version || 1 })));
      return;
    }

    const cursor = cursorFromQuery(req.query);
    const rows = sqlite.prepare(`SELECT id, payload, sequence, schema_version FROM mission_events
      WHERE mission_id = ? AND sequence > ? ORDER BY sequence LIMIT ?`)
      .all(req.params.id, cursor.sequence, limit + 1) as Array<{ id: string; payload: string; sequence: number; schema_version: number }>;
    const hasMore = rows.length > limit;
    const visibleRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore && visibleRows.length > 0
      ? encodeEventCursor({ sequence: visibleRows[visibleRows.length - 1].sequence, eventId: visibleRows[visibleRows.length - 1].id })
      : '';
    res.setHeader('X-Has-More', String(hasMore));
    if (nextCursor) res.setHeader('X-Next-Cursor', nextCursor);
    res.json(visibleRows.map((row) => ({ ...JSON.parse(row.payload), sequence: row.sequence, schemaVersion: row.schema_version || 1 })));
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to fetch mission events' });
  }
});

app.get('/api/missions/:id/artifacts', async (req, res) => {
  try {
    const rows = db.select().from((schema as any).artifacts)
      .where(eq((schema as any).artifacts.missionId, req.params.id)).all();
    res.json(rows);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to fetch mission artifacts' });
  }
});

app.get('/api/missions/:id/usage', (req, res) => {
  try {
    const telemetryRows = sqlite.prepare(`SELECT input_tokens AS inputTokens, output_tokens AS outputTokens,
      outcome, usage_available AS usageAvailable, usage_source AS usageSource, cost, currency,
      duration_ms AS durationMs, queue_wait_ms AS queueWaitMs, retry_count AS retryCount,
      worker_utilization AS workerUtilization, recorded_at AS recordedAt
      FROM runtime_telemetry WHERE mission_id = ? ORDER BY recorded_at`).all(req.params.id) as any[];
    const snapshotRows = db.select().from((schema as any).usageSnapshots)
      .where(eq((schema as any).usageSnapshots.missionId, req.params.id)).all() as any[];
    // Runtime telemetry is the authoritative source once available. Keep the
    // legacy snapshot fallback for missions created before telemetry v5.
    const rows = telemetryRows.length > 0 ? telemetryRows : snapshotRows;
    const inputTokens = rows.reduce((sum, row) => sum + Number(row.inputTokens || 0), 0);
    const outputTokens = rows.reduce((sum, row) => sum + Number(row.outputTokens || 0), 0);
    const costRows = rows.filter((row) => row.cost !== null && row.cost !== undefined && row.currency);
    const currencies = [...new Set(costRows.map((row) => row.currency))];
    const costsByCurrency = Object.fromEntries(currencies.map((currency) => [
      currency,
      costRows.filter((row) => row.currency === currency).reduce((sum, row) => sum + Number(row.cost), 0),
    ]));
    const completedCount = telemetryRows.filter((row) => row.outcome === 'completed').length;
    const failedCount = telemetryRows.filter((row) => row.outcome === 'failed').length;
    res.json({
      available: rows.length > 0,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      usageAvailable: telemetryRows.some((row) => Boolean(row.usageAvailable)),
      usageSource: telemetryRows.some((row) => Boolean(row.usageAvailable)) ? 'provider_reported' : 'unavailable',
      totalCost: currencies.length === 1 ? costsByCurrency[currencies[0]] : null,
      currency: currencies.length === 1 ? currencies[0] : null,
      costsByCurrency,
      snapshotCount: rows.length,
      lastRecordedAt: rows.map((row) => row.recordedAt).filter(Boolean).sort().at(-1) || null,
      telemetryCount: telemetryRows.length,
      totalDurationMs: telemetryRows.reduce((sum, row) => sum + Number(row.durationMs || 0), 0),
      totalQueueWaitMs: telemetryRows.reduce((sum, row) => sum + Number(row.queueWaitMs || 0), 0),
      retryCount: telemetryRows.reduce((sum, row) => sum + Number(row.retryCount || 0), 0),
      completedCount,
      failedCount,
      successRate: telemetryRows.length > 0 ? completedCount / telemetryRows.length : null,
      averageWorkerUtilization: telemetryRows.length > 0
        ? telemetryRows.reduce((sum, row) => sum + Number(row.workerUtilization || 0), 0) / telemetryRows.length
        : null,
    });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to fetch usage snapshots' });
  }
});

app.post('/api/missions/:id/cancel', async (req, res) => {
  try {
    const mission = await workspaceManager.getMission(req.params.id);
    if (!mission) return void res.status(404).json({ error: 'Mission not found' });
    const activeRuns = sqlite.prepare("SELECT id FROM mission_runs WHERE mission_id = ? AND status IN ('starting', 'running', 'stopping')")
      .all(req.params.id) as Array<{ id: string }>;
    const cancelRun = (orchestrator as any).cancelRun;
    if (typeof cancelRun === 'function') {
      for (const run of activeRuns) await cancelRun.call(orchestrator, req.params.id, run.id);
      if (activeRuns.length === 0) await cancelRun.call(orchestrator, req.params.id);
    }
    await runtimeHost.stopMission(req.params.id);
    await workspaceManager.cancelMissionTasks(req.params.id);
    const cancelledAt = new Date().toISOString();
    const cancelledTurns = sqlite.transaction(() => {
      const turns = sqlite.prepare("SELECT id FROM conversation_turns WHERE mission_id = ? AND status IN ('queued', 'pending_priority', 'starting', 'running')")
        .all(req.params.id) as Array<{ id: string }>;
      sqlite.prepare("UPDATE mission_commands SET status = 'cancelled', processed_at = ? WHERE mission_id = ? AND status IN ('pending', 'processing')")
        .run(cancelledAt, req.params.id);
      sqlite.prepare("UPDATE mission_runs SET status = 'cancelled', completed_at = ? WHERE mission_id = ? AND status IN ('starting', 'running', 'stopping')")
        .run(cancelledAt, req.params.id);
      sqlite.prepare("UPDATE conversation_turns SET status = 'cancelled', completed_at = ? WHERE mission_id = ? AND status IN ('queued', 'pending_priority', 'starting', 'running')")
        .run(cancelledAt, req.params.id);
      sqlite.prepare('UPDATE missions SET active_run_id = NULL WHERE id = ?').run(req.params.id);
      return turns;
    })();
    const updated = await workspaceManager.updateMission(req.params.id, { status: 'cancelled' });
    for (const turn of cancelledTurns) emitTurnEvent({ id: crypto.randomUUID(), type: 'turn_cancelled', missionId: req.params.id,
      turnId: turn.id, reason: 'Mission cancelled by the user', timestamp: cancelledAt });
    runtimeHost.clearMissionRoutingPreference(req.params.id, false);
    res.json(updated);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Failed to cancel mission' });
  }
});

app.post('/api/missions/:id/retry', async (req, res) => {
  try {
    const mission = await workspaceManager.getMission(req.params.id);
    if (!mission) return void res.status(404).json({ error: 'Mission not found' });
    if (isPostApplyVerificationPending(req.params.id)) {
      await orchestrator.retryPostApplyVerification(req.params.id);
      return void res.json({ success: true, verificationRetried: true, retriedTasks: [] });
    }
    if (claimUnappliedSiblingRetry(sqlite, req.params.id, (record) => {
      const policy = record.automation_policy ? JSON.parse(record.automation_policy) : null;
      const decision = actionBroker.authorize({ action: 'workspaceApply', boundary: 'workspace',
        profile: policy?.profile || (record.execution_mode === 'autonomous' ? 'auto' : 'ask'), overrides: policy?.overrides });
      if (!decision.allowed || decision.requiresApproval) throw new Error('Publication retry requires workspace apply approval under the current policy.');
    })) {
      try {
        await orchestrator.handleApprovalDecision(req.params.id, 'apply', true);
      } catch (error) {
        sqlite.prepare("UPDATE missions SET status = 'blocked', updated_at = ? WHERE id = ? AND status IN ('applying', 'verifying')")
          .run(new Date().toISOString(), req.params.id);
        throw error;
      }
      return void res.json({ success: true, publicationRetried: true, retriedTasks: [] });
    }
    const tasks = await workspaceManager.listTasks(req.params.id);
    const currentPlanId = mission.planId;
    const retryable = tasks.filter((task) => task.planId === currentPlanId
      && ['rejected', 'blocked', 'revision_requested', 'failed'].includes(task.status));
    if (retryable.length === 0) return void res.status(400).json({ error: 'The mission has no failed or blocked task to retry.' });
    await trackMissionTurn(req.params.id, () => retryMissionTasksWithDurability(req.params.id, retryable.map((task) => task.id)));
    res.json({ success: true, retriedTasks: retryable.map((task) => task.id) });
  } catch (error: any) {
    const status = profileErrorStatus(error) || 400;
    res.status(status).json({ code: error?.code, error: error?.message || 'Failed to retry mission' });
  }
});

app.post('/api/tasks/:id/retry', async (req, res) => {
  try {
    const task = await workspaceManager.getTask(req.params.id);
    if (!task) return void res.status(404).json({ error: 'Task not found' });
    if (isDeletionFenced('mission', task.missionId)) {
      return void res.status(409).json({ code: 'DELETION_IN_PROGRESS', error: 'Conversation deletion is in progress.' });
    }
    const result = await trackMissionTurn(task.missionId, () => retryMissionTasksWithDurability(task.missionId, [task.id]));
    const retriedTask = result.tasks[0];
    if (!retriedTask) throw missionRetryError('The task was not dispatched for retry.');
    res.json(retriedTask);
  }
  catch (error: any) {
    const status = profileErrorStatus(error) || 400;
    res.status(status).json({ code: error?.code, error: error?.message || 'Failed to retry task' });
  }
});

app.post('/api/missions/:id/retry-verification', async (req, res) => {
  try {
    if (!await workspaceManager.getMission(req.params.id)) return void res.status(404).json({ error: 'Mission not found' });
    if (!isPostApplyVerificationPending(req.params.id)) return void res.status(400).json({ error: 'The mission has no pending post-apply verification to retry.' });
    await orchestrator.retryPostApplyVerification(req.params.id);
    res.json({ success: true, verificationRetried: true });
  } catch (error: any) {
    res.status(400).json({ error: error?.message || 'Failed to retry verification' });
  }
});

function claimApproval(approvalId: string, decision: ApprovalDecision): any | null {
  return approvalOutbox.claim(approvalId, decision);
}

function deletionMissionIds(operation: DeletionOperation): string[] {
  return operation.targetType === 'mission' ? [operation.targetId]
    : operation.manifest.filter((item) => item.startsWith('mission:')).map((item) => item.slice(8));
}

function isDeletionFenced(targetType: 'mission' | 'workspace', targetId: string): boolean {
  return Boolean(deletionStore.get(targetType, targetId));
}

function fenceDeletionMission(missionId: string, stoppedAt: string): void {
  sqlite.transaction(() => {
    sqlite.prepare("UPDATE mission_commands SET status = 'cancelled', processed_at = ? WHERE mission_id = ? AND status IN ('pending', 'processing')").run(stoppedAt, missionId);
    sqlite.prepare("UPDATE conversation_turns SET status = 'cancelled', completed_at = ? WHERE mission_id = ? AND status IN ('queued', 'pending_priority', 'starting', 'running')").run(stoppedAt, missionId);
    sqlite.prepare("UPDATE mission_runs SET status = 'cancelled', completed_at = ? WHERE mission_id = ? AND status IN ('starting', 'running', 'stopping')").run(stoppedAt, missionId);
    sqlite.prepare("UPDATE missions SET status = 'cancelled', active_run_id = NULL, completed_at = COALESCE(completed_at, ?), updated_at = ? WHERE id = ?").run(stoppedAt, stoppedAt, missionId);
  })();
}

const deletionHandlers: DeletionHandlers = {
  stop: async (operation) => {
    const stoppedAt = new Date().toISOString();
    for (const missionId of deletionMissionIds(operation)) {
      const cancelRun = (orchestrator as any).cancelRun;
      if (typeof cancelRun === 'function') cancelRun.call(orchestrator, missionId);
      fenceDeletionMission(missionId, stoppedAt);
      await runtimeHost.stopMission(missionId);
      await workspaceManager.cancelMissionTasks(missionId);
    }
  },
  runtime: async (operation) => {
    for (const missionId of deletionMissionIds(operation)) {
      runtimeHost.clearMissionRoutingPreference(missionId, false);
    }
  },
  worktrees: async (operation) => {
    for (const missionId of deletionMissionIds(operation)) await workspaceManager.removeMissionWorktrees(missionId);
  },
  checkpoints: async (operation) => {
    if (operation.targetType !== 'workspace') return;
    const workspacePath = operation.manifest.find((item) => item.startsWith('workspace-path:'))?.slice(15);
    if (workspacePath) workspaceManager.removeWorkspaceCheckpoints(workspacePath);
  },
  policy: async (operation) => {
    for (const missionId of deletionMissionIds(operation)) await workspaceManager.deleteRoleExecutionPolicies('mission', missionId);
    if (operation.targetType === 'workspace') await workspaceManager.deleteRoleExecutionPolicies('workspace', operation.targetId);
  },
  memory: async (operation) => {
    if (operation.targetType !== 'workspace') return;
    const projectMemory = orchestrator.getProjectMemoryService();
    if (!projectMemory) return;
    if (operation.removeMemory) await projectMemory.removeWorkspaceProvenance(operation.targetId, deletionMissionIds(operation));
    else await projectMemory.detachWorkspace(operation.targetId);
  },
  relational: async (operation) => {
    if (operation.targetType === 'workspace') attachmentStore.cleanupWorkspace(operation.targetId);
    sqlite.prepare(`DELETE FROM ${operation.targetType === 'workspace' ? 'workspaces' : 'missions'} WHERE id = ?`).run(operation.targetId);
    for (const missionId of deletionMissionIds(operation)) missionSequenceCounters.delete(missionId);
  },
};

async function executeDeletion(operation: DeletionOperation): Promise<DeletionOperation> {
  return deletionStore.execute(operation, deletionHandlers);
}

const activeDeletionExecutions = new Map<string, Promise<void>>();

function scheduleDeletion(operation: DeletionOperation): void {
  if (activeDeletionExecutions.has(operation.id)) return;
  const execution = new Promise<void>((resolve) => {
    setImmediate(() => {
      void executeDeletion(operation)
        .catch((error) => {
          try {
            deletionStore.markRetryable(operation.id, error);
          } catch (persistError) {
            console.warn('[API-Gateway] Failed to persist unexpected deletion runner failure:', persistError);
          }
        })
        .finally(() => {
          activeDeletionExecutions.delete(operation.id);
          resolve();
        });
    });
  });
  activeDeletionExecutions.set(operation.id, execution);
}

function waitForDeletionExecutions(): Promise<void> {
  return Promise.allSettled([...activeDeletionExecutions.values()]).then(() => undefined);
}

function formatDeletionState(operation: DeletionOperation | null | undefined): { deletionState?: Record<string, unknown> } {
  if (!operation || operation.status === 'completed') return {};
  return {
    deletionState: {
      status: operation.status === 'retryable' ? 'retryable' : 'pending',
      operationId: operation.id,
      phase: operation.phase,
      progress: operation.progress,
      error: operation.error,
    },
  };
}

function deletionStateForMission(missionId: string, workspaceId: string): { deletionState?: Record<string, unknown> } {
  const operation = deletionStore.get('mission', missionId)
    || deletionStore.get('workspace', workspaceId);
  return formatDeletionState(operation);
}

function sendDeletionOutcome(res: Response, operation: DeletionOperation): void {
  const body = { operationId: operation.id, targetType: operation.targetType, targetId: operation.targetId,
    removeMemory: operation.removeMemory, phase: operation.phase, status: operation.status,
    progress: operation.progress, retryable: operation.status === 'retryable', error: operation.error };
  if (operation.status === 'completed') return void res.status(200).json({ success: true, ...body });
  if (operation.status === 'running' || operation.status === 'pending') return void res.status(202).json(body);
  res.status(503).json(body);
}

function finalizeApproval(approvalId: string, decision: ApprovalDecision): boolean {
  return approvalOutbox.finalize(approvalId, decision);
}

function failApproval(approvalId: string, error: unknown): void {
  approvalOutbox.fail(approvalId, error);
}

function reconcileApproval(approvalId: string, outcome: 'applied' | 'not_applied'): any | null {
  return approvalOutbox.reconcile(approvalId, outcome);
}

app.post('/api/missions/:id/candidates/:taskId/select', async (req, res) => {
  let claimedApproval: any | null = null;
  try {
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim()
      : 'Selected by the user from the Candidate board.';
    const pendingApprovals = (db.select().from((schema as any).approvals)
      .where(eq((schema as any).approvals.missionId, req.params.id)).all() as any[])
      .filter((approval) => approval.type === 'candidate_selection' && approval.status === 'pending');
    if (pendingApprovals.length > 0) {
      claimedApproval = claimApproval(pendingApprovals[0].id, 'approved');
      if (!claimedApproval) return void res.status(409).json({ error: 'Candidate approval is already being processed.' });
    }
    await orchestrator.selectCandidate(req.params.id, req.params.taskId, reason);
    const now = new Date().toISOString();
    if (claimedApproval) {
      if (!finalizeApproval(claimedApproval.id, 'approved')) throw new Error('Candidate approval finalization lost its claim.');
      eventBus.emit({
        id: crypto.randomUUID(),
        type: 'approval_responded',
        missionId: req.params.id,
        approvalId: claimedApproval.id,
        approved: true,
        decidedBy: 'user',
        timestamp: now,
      });
    }
    res.json({ success: true, selectedCandidateId: req.params.taskId });
  } catch (error: any) {
    if (claimedApproval) failApproval(claimedApproval.id, error);
    res.status(400).json({ error: error?.message || 'Failed to select candidate' });
  }
});

app.get('/api/missions/:id/approvals', async (req, res) => {
  try {
    res.json(db.select().from((schema as any).approvals)
      .where(eq((schema as any).approvals.missionId, req.params.id)).all());
  } catch {
    res.status(500).json({ error: 'Failed to fetch approvals' });
  }
});

app.post('/api/approvals/:id/decide', async (req, res) => {
  let claimedApproval: any | null = null;
  try {
    const decision = String(req.body?.decision || '').toLowerCase();
    if (!['approved', 'rejected'].includes(decision)) return void res.status(400).json({ error: "decision must be 'approved' or 'rejected'" });
    const existingApproval = (db.select().from((schema as any).approvals)
      .where(eq((schema as any).approvals.id, req.params.id)).all() as any[])[0];
    if (!existingApproval) return void res.status(404).json({ error: 'Approval not found' });
    if (existingApproval.status !== 'pending') return void res.status(409).json({ error: `Approval has already been ${existingApproval.status}.` });
    const approvalEvent = (existingApproval.type === 'plan' || existingApproval.type === 'worker_route' || existingApproval.type === 'apply')
      ? (sqlite.prepare("SELECT payload FROM mission_events WHERE mission_id = ? AND type = 'approval_requested' ORDER BY sequence DESC")
        .all(existingApproval.missionId) as { payload: string }[])
        .map((row) => JSON.parse(row.payload)).find((payload) => payload.approvalId === existingApproval.id)
      : undefined;
    if (existingApproval.type === 'plan' || existingApproval.type === 'worker_route') {
      const mission = await workspaceManager.getMission(existingApproval.missionId);
      if ((decision === 'approved' || existingApproval.runId || approvalEvent?.planId) && (!mission || mission.status !== 'waiting_for_approval'
        || (decision === 'approved' && !existingApproval.runId && !approvalEvent?.planId)
        || (existingApproval.runId && existingApproval.runId !== mission.activeRunId)
        || (approvalEvent?.planId && approvalEvent.planId !== mission.planId))) {
        return void res.status(409).json({ code: 'STALE_PLAN_APPROVAL', error: 'This approval no longer belongs to the current held plan.' });
      }
    }
    const rawApplyBinding = existingApproval.type === 'apply'
      ? ((approvalEvent?.candidateBinding && typeof approvalEvent.candidateBinding === 'object')
        ? approvalEvent.candidateBinding
        : (approvalEvent?.args && typeof approvalEvent.args === 'object' ? approvalEvent.args : null))
      : null;
    const boundCandidateId = typeof rawApplyBinding?.candidateId === 'string' && rawApplyBinding.candidateId.trim()
      ? rawApplyBinding.candidateId.trim()
      : undefined;
    const boundExpectedRevision = typeof rawApplyBinding?.expectedRevision === 'string' && rawApplyBinding.expectedRevision.trim()
      ? rawApplyBinding.expectedRevision.trim()
      : undefined;
    const boundPlanId = typeof rawApplyBinding?.planId === 'string' && rawApplyBinding.planId.trim()
      ? rawApplyBinding.planId.trim()
      : (typeof approvalEvent?.planId === 'string' && approvalEvent.planId.trim() ? approvalEvent.planId.trim() : undefined);
    const boundRunId = typeof rawApplyBinding?.runId === 'string' && rawApplyBinding.runId.trim()
      ? rawApplyBinding.runId.trim()
      : (typeof approvalEvent?.runId === 'string' && approvalEvent.runId.trim()
        ? approvalEvent.runId.trim()
        : (typeof existingApproval.runId === 'string' && existingApproval.runId.trim() ? existingApproval.runId.trim() : undefined));
    const isCandidateApplyApproval = existingApproval.type === 'apply' && Boolean(
      approvalEvent?.candidateBinding
      || rawApplyBinding?.candidateId
      || rawApplyBinding?.expectedRevision
      || approvalEvent?.origin === 'candidate_apply'
      || approvalEvent?.approvalKind === 'candidate_apply'
      || (typeof existingApproval.taskId === 'string' && existingApproval.taskId.trim())
      || (typeof approvalEvent?.taskId === 'string' && approvalEvent.taskId.trim())
      || (typeof req.body?.selectedCandidateId === 'string' && req.body.selectedCandidateId.trim())
      || !approvalEvent,
    );
    if (existingApproval.type === 'apply' && decision === 'approved' && isCandidateApplyApproval) {
      if (!boundCandidateId || !boundExpectedRevision) {
        return void res.status(409).json({
          code: 'MISSING_APPROVAL_BINDING',
          error: 'Apply approval is missing immutable candidate/revision binding.',
        });
      }
      const requestedSelectedCandidate = typeof req.body?.selectedCandidateId === 'string' && req.body.selectedCandidateId.trim()
        ? req.body.selectedCandidateId.trim()
        : undefined;
      if (requestedSelectedCandidate && requestedSelectedCandidate !== boundCandidateId) {
        return void res.status(409).json({
          code: 'STALE_APPROVAL_REVISION',
          error: `Apply approval is bound to candidate '${boundCandidateId}', not '${requestedSelectedCandidate}'.`,
        });
      }
      const mission = await workspaceManager.getMission(existingApproval.missionId);
      if (!mission
        || (boundPlanId && boundPlanId !== mission.planId)
        || (boundRunId && mission.activeRunId && boundRunId !== mission.activeRunId)) {
        return void res.status(409).json({
          code: 'STALE_APPROVAL_REVISION',
          error: 'This apply approval no longer belongs to the current plan or run.',
        });
      }
      const candidateTask = await workspaceManager.getTask(boundCandidateId);
      if (!candidateTask
        || candidateTask.missionId !== existingApproval.missionId
        || (boundPlanId && candidateTask.planId && candidateTask.planId !== boundPlanId)) {
        return void res.status(409).json({
          code: 'STALE_APPROVAL_REVISION',
          error: `Approved candidate '${boundCandidateId}' no longer exists in the current plan.`,
        });
      }
      let currentRevision: string | null = null;
      try {
        currentRevision = await resolveCandidateRevision({ workspaceManager } as any, existingApproval.missionId, candidateTask as Record<string, any>);
      } catch (revError: any) {
        return void res.status(409).json({
          code: 'STALE_APPROVAL_REVISION',
          error: revError?.message || `Candidate '${boundCandidateId}' worktree cannot be applied cleanly.`,
        });
      }
      if (!currentRevision || currentRevision !== boundExpectedRevision) {
        return void res.status(409).json({
          code: 'STALE_APPROVAL_REVISION',
          error: `Approval for candidate '${boundCandidateId}' is stale: expected revision '${boundExpectedRevision}', current revision is '${currentRevision ?? 'unavailable'}'.`,
        });
      }
    }
    claimedApproval = claimApproval(req.params.id, decision as 'approved' | 'rejected');
    if (!claimedApproval) return void res.status(409).json({ error: 'Approval is already being processed.' });
    const approval = claimedApproval;
    const approved = decision === 'approved';
    if (String(approval.id).includes(':')) {
      await runtimeHost.respondToRuntimeApproval(approval.id, approved ? 'approved' : 'rejected');
    } else {
      await orchestrator.handleApprovalDecision(approval.missionId, approval.type, approved, {
        selectedCandidateId: typeof req.body?.selectedCandidateId === 'string' ? req.body.selectedCandidateId : undefined,
        reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
        operationId: approval.operationId,
        idempotencyKey: approval.idempotencyKey,
        expectedRunId: boundRunId || approval.runId || undefined,
        expectedPlanId: boundPlanId || ((approval.type === 'plan' || approval.type === 'worker_route') ? approvalEvent?.planId : undefined),
        ...(boundCandidateId ? { candidateId: boundCandidateId } : {}),
        ...(boundExpectedRevision ? { expectedRevision: boundExpectedRevision } : {}),
      });
    }

    const now = new Date().toISOString();
    if (!finalizeApproval(approval.id, decision as 'approved' | 'rejected')) throw new Error('Approval finalization lost its claim.');
    eventBus.emit({
      id: crypto.randomUUID(),
      type: 'approval_responded',
      missionId: approval.missionId,
      approvalId: approval.id,
      approved,
      decidedBy: 'user',
      timestamp: now,
    });
    res.json({ success: true, decision });
  } catch (error: any) {
    if (claimedApproval) failApproval(claimedApproval.id, error);
    const status = typeof error?.status === 'number' ? error.status : 400;
    res.status(status).json({
      ...(typeof error?.code === 'string' && error.code ? { code: error.code } : {}),
      error: error?.message || 'Failed to decide approval',
    });
  }
});

interface SerializedAgentEvent {
  event: AgentEvent;
  json: string;
  bytes: number;
}

const serializedEventCache = new WeakMap<AgentEvent, { json: string; bytes: number }>();
function serializeEventForStream(event: AgentEvent): SerializedAgentEvent {
  let cached = serializedEventCache.get(event);
  if (!cached) {
    const json = JSON.stringify(event);
    cached = { json, bytes: Buffer.byteLength(json, 'utf8') };
    serializedEventCache.set(event, cached);
  }
  return { event, json: cached.json, bytes: cached.bytes };
}

app.get('/api/events/stream', localApiRateLimiter, (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const missionId = typeof req.query.missionId === 'string' ? req.query.missionId : undefined;
  let lastSequence = cursorFromQuery(req.query).sequence;
  let replaying = Boolean(missionId);
  let highWaterSequence = 0;
  let closed = false;
  const queue = new BoundedEventQueue<SerializedAgentEvent>({
    maxItems: 2_000,
    maxBytes: 8 * 1024 * 1024,
    sizeOf: (entry) => entry.bytes,
  });
  const writeEvent = (event: AgentEvent, preSerializedJson?: string): boolean => {
    if (missionId && event.missionId !== missionId) return true;
    const sequence = Number(event.sequence || 0);
    if (missionId && sequence && sequence <= lastSequence) return true;
    if (sequence) lastSequence = sequence;
    const json = preSerializedJson ?? serializeEventForStream(event).json;
    return res.write(`id: ${sequence || event.id}\nevent: ${event.type}\ndata: ${json}\n\n`);
  };
  const flush = () => {
    if (closed || res.writableEnded || res.writableNeedDrain || replaying) return;
    const dropped = queue.takeDroppedCount();
    if (dropped > 0 && !res.writableNeedDrain) {
      res.write(`event: stream_gap\ndata: ${JSON.stringify({ type: 'stream_gap', dropped, afterSequence: lastSequence })}\n\n`);
    }
    while (!res.writableNeedDrain && queue.length > 0) {
      const next = queue.dequeue(1)[0];
      if (next) writeEvent(next.event, next.json);
    }
    if (!res.writableNeedDrain && queue.length > 0) setImmediate(flush);
  };
  const enqueue = (event: AgentEvent) => {
    if (missionId && event.missionId !== missionId) return;
    if (replaying && Number(event.sequence || 0) <= highWaterSequence) return;
    queue.enqueue(serializeEventForStream(event));
    flush();
  };
  const unsubscribe = eventBus.on('*', (event: AgentEvent) => {
    enqueue(event);
  });
  const requestedSinceSequence = lastSequence;
  if (missionId) {
    const bounds = sqlite.prepare('SELECT MIN(sequence) AS min_sequence, COALESCE(MAX(sequence), 0) AS max_sequence FROM mission_events WHERE mission_id = ?')
      .get(missionId) as { min_sequence: number | null; max_sequence: number };
    highWaterSequence = Number(bounds.max_sequence);
    if (requestedSinceSequence > 0 && bounds.min_sequence !== null && Number(bounds.min_sequence) > requestedSinceSequence + 1 && highWaterSequence > requestedSinceSequence) {
      res.write(`event: stream_gap\ndata: ${JSON.stringify({
        type: 'stream_gap',
        reason: 'history_pruned',
        afterSequence: requestedSinceSequence,
        earliestAvailableSequence: Number(bounds.min_sequence),
        latestSequence: highWaterSequence,
      })}\n\n`);
    }
  }
  const onDrain = () => flush();
  res.on('drain', onDrain);
  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded && !res.writableNeedDrain) res.write(': heartbeat\n\n');
  }, 15_000);
  heartbeat.unref?.();
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    res.off('drain', onDrain);
    queue.clear();
    unsubscribe();
  };
  req.on('close', cleanup);
  res.on('error', cleanup);
  if (missionId) void (async () => {
    for (const rows of replayPages(lastSequence, highWaterSequence, (afterSequence, throughSequence) =>
      sqlite.prepare(`SELECT payload, sequence, schema_version FROM mission_events
        WHERE mission_id = ? AND sequence > ? AND sequence <= ? ORDER BY sequence LIMIT 1000`)
        .all(missionId, afterSequence, throughSequence) as Array<{ payload: string; sequence: number; schema_version: number }>)) {
      for (const row of rows) {
        if (closed || res.writableEnded) return;
        const event = { ...JSON.parse(row.payload), sequence: row.sequence, schemaVersion: row.schema_version || 1 } as AgentEvent;
        if (!writeEvent(event)) {
          await new Promise<void>((resolve) => {
            const done = () => {
              res.off('drain', done);
              req.off('close', done);
              res.off('error', done);
              resolve();
            };
            res.once('drain', done);
            req.once('close', done);
            res.once('error', done);
          });
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (closed || res.writableEnded) return;
    replaying = false;
    flush();
  })().catch((error) => {
    console.warn('[API Gateway] Failed to replay mission event stream:', error);
    cleanup();
    if (!res.writableEnded) res.end();
  });
});

app.post('/api/approvals/:id/reconcile', async (req, res) => {
  try {
    const outcome = String(req.body?.outcome || '').toLowerCase();
    if (outcome !== 'applied' && outcome !== 'not_applied') {
      return void res.status(400).json({ error: "outcome must be 'applied' or 'not_applied'" });
    }
    const reconciled = reconcileApproval(req.params.id, outcome);
    if (!reconciled) return void res.status(409).json({ error: 'Approval is not awaiting reconciliation.' });
    const approval = reconciled.approval;
    eventBus.emit({
      id: crypto.randomUUID(),
      type: 'approval_reconciled',
      missionId: approval.mission_id,
      approvalId: approval.id,
      outcome,
      timestamp: new Date().toISOString(),
    });
    if (outcome === 'applied') {
      eventBus.emit({
        id: crypto.randomUUID(),
        type: 'approval_responded',
        missionId: approval.mission_id,
        approvalId: approval.id,
        approved: approval.status === 'approved',
        decidedBy: 'user',
        timestamp: new Date().toISOString(),
      });
    }
    res.json({ success: true, outcome, approval });
  } catch (error: any) {
    res.status(400).json({ error: error?.message || 'Failed to reconcile approval' });
  }
});

const wss = new WebSocketServer({ noServer: true });

function rejectWebSocketUpgrade(socket: import('stream').Duplex, status: 400 | 401 | 403 | 503): void {
  const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 503 ? 'Service Unavailable' : 'Bad Request';
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

server.on('upgrade', async (request, socket, head) => {
  const onSocketError = () => {
    if (!socket.destroyed) socket.destroy();
  };
  socket.on('error', onSocketError);

  let pathname = '';
  try {
    pathname = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`).pathname;
  } catch {
    rejectWebSocketUpgrade(socket, 400);
    return;
  }

  if (pathname !== '/ws/events') {
    // There is no other upgrade route in this service. Do not leave unknown
    // upgrade sockets hanging or accidentally let them bypass auth.
    socket.destroy();
    return;
  }

  if (!authorizeRuntimeToken(RUNTIME_TOKEN, request.headers, request.url).ok) {
    rejectWebSocketUpgrade(socket, 401);
    return;
  }

  const token = extractBearerHeader(request.headers.authorization);
  if (!token) {
    rejectWebSocketUpgrade(socket, 401);
    return;
  }

  try {
    const authorization = await authService.authorizeWebSocket(token);
    if (socket.destroyed) return;
    if (!authorization.allowed) {
      rejectWebSocketUpgrade(socket, authorization.status as 401 | 403 | 503);
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      socket.off('error', onSocketError);
      wss.emit('connection', ws, request);
    });
  } catch {
    if (!socket.destroyed) rejectWebSocketUpgrade(socket, 503);
  }
});

wss.on('connection', (ws: WebSocket) => {
  console.log('[API-Gateway] WebSocket client connected');
  const queue = new BoundedEventQueue<SerializedAgentEvent>({
    maxItems: 2_000,
    maxBytes: 8 * 1024 * 1024,
    sizeOf: (entry) => entry.bytes,
  });
  const MAX_BUFFERED_BYTES = 1 * 1024 * 1024;
  let closed = false;
  let slowClientTimer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      if (!slowClientTimer) {
        slowClientTimer = setTimeout(() => {
          slowClientTimer = undefined;
          if (!closed && ws.readyState === WebSocket.OPEN && ws.bufferedAmount > MAX_BUFFERED_BYTES) {
            ws.close(1013, 'Client is too slow for the event stream.');
          }
        }, 1_000);
      }
      return;
    }
    if (slowClientTimer) {
      clearTimeout(slowClientTimer);
      slowClientTimer = undefined;
    }
    const dropped = queue.takeDroppedCount();
    if (dropped > 0 && ws.bufferedAmount <= MAX_BUFFERED_BYTES) {
      ws.send(JSON.stringify({ type: 'stream_gap', dropped }));
    }
    while (queue.length > 0 && ws.bufferedAmount <= MAX_BUFFERED_BYTES) {
      const entry = queue.dequeue(1)[0];
      if (entry) ws.send(entry.json);
    }
    if (queue.length > 0) setTimeout(flush, 25);
  };
  const unsubscribe = eventBus.on('*', (event: AgentEvent) => {
    queue.enqueue(serializeEventForStream(event));
    flush();
  });
  ws.on('close', () => {
    closed = true;
    if (slowClientTimer) clearTimeout(slowClientTimer);
    queue.clear();
    console.log('[API-Gateway] WebSocket client disconnected');
    unsubscribe();
  });
  ws.on('error', (err: unknown) => {
    closed = true;
    if (slowClientTimer) clearTimeout(slowClientTimer);
    queue.clear();
    console.error('[API-Gateway] WebSocket error:', err);
    unsubscribe();
  });
});

type MissionRecovery = {
  kind: 'publication_retry' | 'verification_retry' | 'task_retry';
  label: string;
  description: string;
};

function missionRecoveryFor(
  missionId: string,
  missionStatus: string,
  tasks: Array<{ status?: string | null }>,
): MissionRecovery | null {
  if (!['blocked', 'failed'].includes(String(missionStatus))) return null;
  if (isPostApplyVerificationPending(missionId)) {
    return {
      kind: 'verification_retry',
      label: 'Resume verification',
      description: 'The changes were applied; retry verification without rerunning completed agents.',
    };
  }

  const failure = sqlite.prepare("SELECT payload FROM mission_events WHERE mission_id = ? AND type = 'mission_failed' ORDER BY sequence DESC LIMIT 1")
    .get(missionId) as { payload?: string } | undefined;
  let reason = '';
  try { reason = failure?.payload ? String(JSON.parse(failure.payload).reason || '') : ''; } catch { /* Ignore malformed historical telemetry. */ }
  if (reason === LEGACY_FAILURE) {
    return {
      kind: 'publication_retry',
      label: 'Resume publication',
      description: 'Resume the existing Builder output without rerunning completed agents.',
    };
  }

  if (tasks.some((task) => ['blocked', 'failed', 'rejected', 'revision_requested'].includes(String(task.status)))) {
    return {
      kind: 'task_retry',
      label: 'Retry failed tasks',
      description: 'Retry only the failed or blocked tasks in the active plan.',
    };
  }
  return null;
}

const isMain = shouldAutoStartGateway();
function isPostApplyVerificationPending(missionId: string): boolean {
  const operation = sqlite.prepare(`SELECT 1 FROM apply_verification_operations
    WHERE mission_id = ? AND apply_phase = 'applied' AND verification_phase IN ('pending', 'blocked')`)
    .get(missionId);
  return Boolean(operation);
}

const startupAbortController = new AbortController();

export type { StartupRecoverySyncContext };

export const {
  recoverGatewayStartupSync,
  recoverGatewayStartupAsync,
  recoverGatewayStartup,
} = createStartupRecovery({
  sqlite,
  liveProjectChanges,
  deletionStore,
  deletionMissionIds,
  fenceDeletionMission,
  applyVerificationStore,
  approvalOutbox,
  executionStore,
  runtimeHost,
  orchestrator,
  eventBus,
  isPostApplyVerificationPending,
  drainMissionCommands,
  scheduleDeletion,
  startupAbortSignal: startupAbortController.signal,
  isShuttingDown: () => shutdownCoordinator.shuttingDown,
});

const startupSyncContext = recoverGatewayStartupSync();
let backgroundStartupRecovery: Promise<void> = Promise.resolve();
const startupRecovery: Promise<void> = process.env.NODE_ENV === 'test'
  ? recoverGatewayStartupAsync(startupSyncContext, { signal: startupAbortController.signal })
  : Promise.resolve();

export function startBackgroundStartupRecovery(): Promise<void> {
  if (process.env.NODE_ENV === 'test') return startupRecovery;
  backgroundStartupRecovery = recoverGatewayStartupAsync(startupSyncContext, { signal: startupAbortController.signal })
    .catch((error) => {
      console.error('[API-Gateway] Background startup recovery failed:', error);
    });
  return backgroundStartupRecovery;
}

if (isMain && process.env.NODE_ENV !== 'test' && !server.listening) {
  if (!shutdownCoordinator.shuttingDown) {
    server.listen(PORT, '127.0.0.1', () => {
      const ready = emitRuntimeReady(server, gatewayVersion());
      const origin = ready?.origin || `http://127.0.0.1:${PORT}`;
      console.log(`[API-Gateway] Server running on ${origin}`);
      console.log(`[API-Gateway] WebSocket stream ready at ${origin.replace(/^http:/, 'ws:')}/ws/events`);
      console.log(`[API-Gateway] SSE event stream ready at ${origin}/api/events/stream`);
      void startBackgroundStartupRecovery();
      const usageLimitsWarmTimer = setTimeout(() => {
        usageLimitsService.warmUp();
      }, 1500);
      usageLimitsWarmTimer.unref?.();
    });
  }
}

export { app, server, eventBus, workspaceManager, orchestrator, runtimeHost, shutdownCoordinator, startupRecovery, backgroundStartupRecovery, db, executionStore };

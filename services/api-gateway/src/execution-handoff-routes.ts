import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Application, Request, Response } from 'express';
import { redactSensitiveString, type LocalEventBus } from '@atris-agent-code/event-bus';
import type { AuthenticatedRequest } from './auth';
import type {
  ContinuationBarrierRecord,
  ContinuationOperationRecord,
  ExecutionStore,
  ExecutionThreadMode,
  ExecutionThreadRecord,
  PermissionPreferenceScopeType,
} from './execution-store';

const MAX_HANDOFF_SUMMARY_CHARS = 8_000;

export interface StartOrchestratorMissionCallbackInput {
  workspaceId: string;
  userId: string;
  sourceId: string;
  summary?: string;
  runtimeType: string;
  catalogId?: string | null;
  idempotencyKey?: string;
}

export interface StartOrchestratorMissionCallbackResult {
  missionId: string;
  threadId?: string;
}

export interface CreateManualConversationCallbackInput {
  workspaceId: string;
  userId: string;
  sourceId: string;
  summary?: string;
  runtimeType: string;
  catalogId?: string | null;
  idempotencyKey?: string;
}

export interface CreateManualConversationCallbackResult {
  conversationId: string;
  agentId?: string;
  threadId?: string;
}

export interface ResolvedHandoffSourceEntity {
  workspaceId: string;
  mode: ExecutionThreadMode;
  threadId?: string | null;
}

export interface ExecutionHandoffRoutesDeps {
  executionStore: ExecutionStore;
  sqlite?: Database.Database;
  eventBus?: LocalEventBus;
  resolveSourceEntity?: (input: {
    fromMode: ExecutionThreadMode;
    sourceId: string;
    workspaceId: string;
  }) => ResolvedHandoffSourceEntity | null | Promise<ResolvedHandoffSourceEntity | null>;
  onStartOrchestratorMission?: (
    input: StartOrchestratorMissionCallbackInput,
  ) => Promise<StartOrchestratorMissionCallbackResult>;
  onCreateManualConversation?: (
    input: CreateManualConversationCallbackInput,
  ) => Promise<CreateManualConversationCallbackResult>;
}

interface ExecutionThreadRow {
  id: string;
  workspace_id: string;
  mission_id: string | null;
  manual_conversation_id: string | null;
  parent_thread_id: string | null;
  mode: ExecutionThreadMode;
  transport: string;
  runtime_type: string;
  catalog_id: string | null;
  status: string;
  generation: number;
  created_at: string;
  updated_at: string;
}

interface ContinuationBarrierRow {
  id: string;
  mission_id: string | null;
  coordinator_thread_id: string;
  generation: number;
  condition: string;
  status: string;
  created_at: string;
  updated_at: string;
}

function resolveAuthenticatedUserId(req: Request): string | null {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.atrisAuth?.session?.user?.id;
  return typeof userId === 'string' && userId.trim() ? userId.trim() : null;
}

function optionalCleanString(value: unknown, maxLength = 256): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function isExecutionMode(value: unknown): value is ExecutionThreadMode {
  return value === 'direct' || value === 'orchestrator';
}

function routeParam(value: string | string[]): string {
  return Array.isArray(value) ? value[0] || '' : value;
}

function mapThreadRow(row: ExecutionThreadRow): ExecutionThreadRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    missionId: row.mission_id,
    manualConversationId: row.manual_conversation_id,
    parentThreadId: row.parent_thread_id,
    mode: row.mode,
    transport: row.transport,
    runtimeType: row.runtime_type,
    catalogId: row.catalog_id,
    status: row.status,
    generation: row.generation,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapBarrierRow(row: ContinuationBarrierRow): ContinuationBarrierRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    coordinatorThreadId: row.coordinator_thread_id,
    generation: row.generation,
    condition: row.condition,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sanitizeHandoffSummary(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw Object.assign(new Error('summary must be a string when provided.'), { status: 400 });
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const redacted = redactSensitiveString(trimmed);
  return redacted.length > MAX_HANDOFF_SUMMARY_CHARS
    ? redacted.slice(0, MAX_HANDOFF_SUMMARY_CHARS)
    : redacted;
}

function getSqlite(deps: ExecutionHandoffRoutesDeps): Database.Database | undefined {
  return deps.sqlite ?? (deps.executionStore as unknown as { sqlite?: Database.Database }).sqlite;
}

function hasSqliteTable(sqlite: Database.Database, tableName: string): boolean {
  const row = sqlite
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { found: number } | undefined;
  return Boolean(row?.found);
}

interface CachedHandoffResponse {
  fingerprint: string;
  status: number;
  body: Record<string, unknown>;
}

const MAX_IDEMPOTENCY_CACHE_ENTRIES = 500;

export function installExecutionHandoffRoutes(app: Application, deps: ExecutionHandoffRoutesDeps): void {
  const { executionStore, eventBus, resolveSourceEntity, onStartOrchestratorMission, onCreateManualConversation } = deps;
  const completedIdempotency = new Map<string, CachedHandoffResponse>();
  const inFlightIdempotency = new Map<string, Promise<CachedHandoffResponse>>();

  app.post('/api/execution/handoff', async (req: Request, res: Response) => {
    const userId = resolveAuthenticatedUserId(req);
    if (!userId) {
      res.status(401).json({ error: 'Authentication is required for execution handoff.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
      ? (req.body as Record<string, unknown>)
      : null;
    if (!body) {
      res.status(400).json({ error: 'Request body must be a JSON object.' });
      return;
    }

    const workspaceId = optionalCleanString(body.workspaceId, 256);
    if (!workspaceId) {
      res.status(400).json({ error: 'workspaceId is required.' });
      return;
    }

    if (!isExecutionMode(body.fromMode) || !isExecutionMode(body.toMode)) {
      res.status(400).json({ error: 'fromMode and toMode must each be "direct" or "orchestrator".' });
      return;
    }
    if (body.fromMode === body.toMode) {
      res.status(400).json({ error: 'fromMode and toMode must differ for execution handoff.' });
      return;
    }

    const explicitSourceId = optionalCleanString(body.sourceId, 256);
    const bodyAgentId = optionalCleanString(body.agentId, 256);
    const bodyConversationId = optionalCleanString(body.conversationId, 256);
    const bodyMissionId = optionalCleanString(body.missionId, 256);

    if (body.fromMode === 'orchestrator' && explicitSourceId && bodyMissionId && explicitSourceId !== bodyMissionId) {
      res.status(400).json({ error: 'sourceId and missionId do not match.' });
      return;
    }

    const sourceId = body.fromMode === 'orchestrator'
      ? (explicitSourceId || bodyMissionId)
      : (explicitSourceId || bodyAgentId || bodyConversationId);

    if (!sourceId) {
      res.status(400).json({ error: 'sourceId is required.' });
      return;
    }

    let summary: string | undefined;
    try {
      summary = sanitizeHandoffSummary(body.summary);
    } catch (error: any) {
      res.status(error?.status || 400).json({ error: error?.message || 'Invalid handoff summary.' });
      return;
    }

    const runtimeType = optionalCleanString(body.runtimeType, 64) || 'codex';
    const catalogId = optionalCleanString(body.catalogId, 512) ?? null;
    const parentThreadId = optionalCleanString(body.parentThreadId ?? body.sourceThreadId, 256) ?? null;
    const idempotencyKey = optionalCleanString(
      body.idempotencyKey ?? req.headers['idempotency-key'],
      256,
    );

    const sqlite = getSqlite(deps);

    // Server-side workspace, source, and parentThread validation BEFORE any mutation callback or DB write.
    if (sqlite) {
      const wsRow = sqlite
        .prepare('SELECT id FROM workspaces WHERE id = ?')
        .get(workspaceId) as { id: string } | undefined;
      if (!wsRow) {
        res.status(404).json({ error: `Workspace '${workspaceId}' was not found.` });
        return;
      }

      if (body.fromMode === 'orchestrator') {
        const missionRow = sqlite
          .prepare('SELECT id, workspace_id FROM missions WHERE id = ?')
          .get(sourceId) as { id: string; workspace_id: string } | undefined;
        if (!missionRow) {
          res.status(404).json({ error: `Source mission '${sourceId}' was not found.` });
          return;
        }
        if (missionRow.workspace_id !== workspaceId) {
          res.status(403).json({ error: 'Cross-workspace execution handoff is forbidden: mission belongs to another workspace.' });
          return;
        }
      } else if (hasSqliteTable(sqlite, 'manual_conversations')) {
        let resolvedWsId: string | null = null;
        let resolvedConvId: string | null = null;

        if (hasSqliteTable(sqlite, 'manual_agent_sessions')) {
          const agentRow = sqlite
            .prepare(`SELECT a.conversation_id, c.workspace_id
              FROM manual_agent_sessions a
              JOIN manual_conversations c ON c.id = a.conversation_id
              WHERE a.id = ?`)
            .get(sourceId) as { conversation_id: string; workspace_id: string } | undefined;
          if (agentRow) {
            resolvedWsId = agentRow.workspace_id;
            resolvedConvId = agentRow.conversation_id;
          }
        }

        if (!resolvedWsId) {
          const convRow = sqlite
            .prepare('SELECT id, workspace_id FROM manual_conversations WHERE id = ?')
            .get(sourceId) as { id: string; workspace_id: string } | undefined;
          if (convRow) {
            resolvedWsId = convRow.workspace_id;
            resolvedConvId = convRow.id;
          }
        }

        if (!resolvedWsId) {
          const threadSourceRow = sqlite
            .prepare('SELECT workspace_id, mode, manual_conversation_id FROM execution_threads WHERE id = ? OR manual_conversation_id = ? LIMIT 1')
            .get(sourceId, sourceId) as { workspace_id: string; mode: ExecutionThreadMode; manual_conversation_id: string | null } | undefined;
          if (threadSourceRow) {
            if (threadSourceRow.mode !== 'direct') {
              res.status(403).json({ error: `Source thread '${sourceId}' is not a direct execution thread.` });
              return;
            }
            resolvedWsId = threadSourceRow.workspace_id;
            resolvedConvId = threadSourceRow.manual_conversation_id;
          }
        }

        if (!resolvedWsId) {
          res.status(404).json({ error: `Source direct entity '${sourceId}' was not found.` });
          return;
        }
        if (resolvedWsId !== workspaceId) {
          res.status(403).json({ error: 'Cross-workspace execution handoff is forbidden: direct source belongs to another workspace.' });
          return;
        }
        if (bodyConversationId && resolvedConvId && bodyConversationId !== resolvedConvId) {
          res.status(403).json({ error: 'Source agent does not belong to the supplied conversationId.' });
          return;
        }
        if (bodyConversationId && !resolvedConvId) {
          const bodyConvRow = sqlite
            .prepare('SELECT workspace_id FROM manual_conversations WHERE id = ?')
            .get(bodyConversationId) as { workspace_id: string } | undefined;
          if (!bodyConvRow) {
            res.status(404).json({ error: `Source conversation '${bodyConversationId}' was not found.` });
            return;
          }
          if (bodyConvRow.workspace_id !== workspaceId) {
            res.status(403).json({ error: 'Cross-workspace execution handoff is forbidden: conversationId belongs to another workspace.' });
            return;
          }
        }
      } else {
        // Without manual_conversations table, still guard against any execution_thread mismatch.
        const threadSourceRow = sqlite
          .prepare('SELECT workspace_id, mode FROM execution_threads WHERE id = ? OR manual_conversation_id = ? LIMIT 1')
          .get(sourceId, sourceId) as { workspace_id: string; mode: ExecutionThreadMode } | undefined;
        if (threadSourceRow) {
          if (threadSourceRow.workspace_id !== workspaceId) {
            res.status(403).json({ error: 'Cross-workspace execution handoff is forbidden: source thread belongs to another workspace.' });
            return;
          }
          if (threadSourceRow.mode !== 'direct') {
            res.status(403).json({ error: `Source thread '${sourceId}' does not match fromMode 'direct'.` });
            return;
          }
        }
      }
    }

    let resolvedSource: ResolvedHandoffSourceEntity | null = null;
    if (resolveSourceEntity) {
      try {
        resolvedSource = await resolveSourceEntity({
          fromMode: body.fromMode,
          sourceId,
          workspaceId,
        });
      } catch (error: any) {
        res.status(error?.status || 500).json({ error: error?.message || 'Failed to resolve source entity.' });
        return;
      }

      if (!resolvedSource) {
        res.status(404).json({ error: `Source ${body.fromMode} entity '${sourceId}' was not found.` });
        return;
      }
      if (resolvedSource.workspaceId !== workspaceId) {
        res.status(403).json({ error: 'Cross-workspace execution handoff is forbidden: source belongs to another workspace.' });
        return;
      }
      if (resolvedSource.mode !== body.fromMode) {
        res.status(403).json({ error: `Source entity '${sourceId}' mode '${resolvedSource.mode}' does not match fromMode '${body.fromMode}'.` });
        return;
      }
    }

    if (parentThreadId) {
      const parentThread = executionStore.getExecutionThread(parentThreadId);
      if (!parentThread) {
        res.status(400).json({ error: `Parent execution thread '${parentThreadId}' was not found.` });
        return;
      }
      if (parentThread.workspaceId !== workspaceId) {
        res.status(403).json({ error: `Cross-workspace parentThreadId '${parentThreadId}' is forbidden.` });
        return;
      }
      if (parentThread.mode !== body.fromMode) {
        res.status(400).json({ error: `Parent execution thread '${parentThreadId}' mode '${parentThread.mode}' does not match fromMode '${body.fromMode}'.` });
        return;
      }
      if (resolvedSource?.threadId && resolvedSource.threadId !== parentThreadId) {
        res.status(403).json({ error: `parentThreadId '${parentThreadId}' does not match resolved source thread.` });
        return;
      }
    }

    const fromMode = body.fromMode;
    const toMode = body.toMode;
    const effectiveParentThreadId = parentThreadId ?? resolvedSource?.threadId ?? null;
    const idempotencyScopeKey = idempotencyKey ? `${userId}:${workspaceId}:${idempotencyKey}` : null;
    const requestFingerprint = JSON.stringify([
      fromMode,
      toMode,
      sourceId,
      effectiveParentThreadId,
      runtimeType,
      catalogId,
    ]);

    if (idempotencyScopeKey) {
      const completed = completedIdempotency.get(idempotencyScopeKey);
      if (completed) {
        if (completed.fingerprint !== requestFingerprint) {
          res.status(409).json({ error: 'Idempotency key conflicts with a different execution handoff request.' });
          return;
        }
        res.status(completed.status).json(completed.body);
        return;
      }

      const inFlight = inFlightIdempotency.get(idempotencyScopeKey);
      if (inFlight) {
        try {
          const outcome = await inFlight;
          if (outcome.fingerprint !== requestFingerprint) {
            res.status(409).json({ error: 'Idempotency key conflicts with a different execution handoff request.' });
            return;
          }
          res.status(outcome.status).json(outcome.body);
        } catch (error: any) {
          res.status(error?.status || 500).json({ error: error?.message || 'Failed to initialize handoff target.' });
        }
        return;
      }
    }

    const executeHandoff = async (): Promise<CachedHandoffResponse> => {
      let missionId: string | null = null;
      let manualConversationId: string | null = null;
      let createdAgentId: string | undefined;
      let callbackThreadId: string | undefined;

      if (toMode === 'orchestrator') {
        if (onStartOrchestratorMission) {
          const started = await onStartOrchestratorMission({
            workspaceId,
            userId,
            sourceId,
            ...(summary ? { summary } : {}),
            runtimeType,
            catalogId,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          });
          missionId = started.missionId;
          callbackThreadId = optionalCleanString(started.threadId, 256);
        } else {
          missionId = `mission-handoff-${randomUUID()}`;
        }
      } else {
        if (onCreateManualConversation) {
          const created = await onCreateManualConversation({
            workspaceId,
            userId,
            sourceId,
            ...(summary ? { summary } : {}),
            runtimeType,
            catalogId,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          });
          manualConversationId = created.conversationId;
          createdAgentId = created.agentId;
          callbackThreadId = optionalCleanString(created.threadId, 256);
        } else {
          manualConversationId = `manual-handoff-${randomUUID()}`;
        }
      }

      // P0-01 + P1-02: Never accept caller-supplied threadId. Preserve a server-created live coordinator
      // threadId returned by the server callback (when matching workspace/mode/mission), otherwise generate fresh.
      const existingCallbackThread = callbackThreadId ? executionStore.getExecutionThread(callbackThreadId) : null;
      if (
        existingCallbackThread
        && (
          existingCallbackThread.workspaceId !== workspaceId
          || existingCallbackThread.mode !== toMode
          || (toMode === 'orchestrator' && missionId && existingCallbackThread.missionId !== missionId)
        )
      ) {
        throw Object.assign(new Error(`Destination execution thread '${callbackThreadId}' conflicts with handoff scope.`), { status: 409 });
      }
      const targetThreadId = existingCallbackThread ? existingCallbackThread.id : randomUUID();
      if (!existingCallbackThread && executionStore.getExecutionThread(targetThreadId)) {
        throw Object.assign(new Error(`Destination execution thread '${targetThreadId}' already exists.`), { status: 409 });
      }
      const transport = existingCallbackThread?.transport
        || (toMode === 'orchestrator'
          ? 'persistent-rpc'
          : (optionalCleanString(body.transport, 64) || 'interactive-pty'));

      const persistHandoff = () => {
        const thread = executionStore.upsertExecutionThread({
          id: targetThreadId,
          workspaceId,
          missionId,
          manualConversationId,
          parentThreadId: effectiveParentThreadId,
          mode: toMode,
          transport,
          runtimeType: existingCallbackThread?.runtimeType || runtimeType,
          catalogId: existingCallbackThread?.catalogId ?? catalogId,
          status: existingCallbackThread?.status || 'idle',
          generation: existingCallbackThread?.generation ?? 1,
        });

        // SEC-02: Never carry over full_access confirmation across scopes.
        // Reuse only non-full-access preference if target already had one, else reset to 'supervised'.
        const targetScopeType: PermissionPreferenceScopeType = toMode === 'orchestrator'
          ? 'mission'
          : 'manual_agent';
        const targetEntityId = toMode === 'orchestrator'
          ? (missionId || targetThreadId)
          : (createdAgentId || manualConversationId || targetThreadId);
        const targetScopeKey = toMode === 'orchestrator'
          ? `mission:${targetEntityId}`
          : `manual:${targetEntityId}`;

        const existingTargetPref = executionStore.getPermissionPreference(targetScopeKey, userId);
        const targetPermissionMode = existingTargetPref && existingTargetPref.requestedMode !== 'full_access'
          ? existingTargetPref.requestedMode
          : 'supervised';

        const targetPreference = executionStore.upsertPermissionPreference({
          scopeKey: targetScopeKey,
          userId,
          scopeType: targetScopeType,
          workspaceId,
          sessionId: targetEntityId,
          runtimeType,
          requestedMode: targetPermissionMode,
          fullAccessConfirmation: null,
        });

        const threadPermission = executionStore.upsertPermissionPreference({
          scopeKey: `thread:${thread.id}`,
          userId,
          scopeType: 'thread',
          workspaceId,
          sessionId: thread.id,
          runtimeType,
          requestedMode: targetPermissionMode,
          fullAccessConfirmation: null,
        });

        executionStore.recordPolicySnapshot({
          threadId: thread.id,
          missionId: thread.missionId,
          requestedMode: targetPermissionMode,
          effectiveMode: toMode === 'orchestrator' ? 'read_only' : targetPermissionMode,
          canonicalRole: toMode === 'orchestrator' ? 'orchestrator' : 'builder',
          policy: {
            handoffFrom: fromMode,
            handoffTo: toMode,
            sourceId,
            requestedMode: targetPermissionMode,
            effectiveMode: toMode === 'orchestrator' ? 'read_only' : targetPermissionMode,
            fullAccessCarriedOver: false,
          },
          revision: threadPermission.revision,
        });

        return { thread, targetPreference };
      };

      const { thread, targetPreference } = sqlite
        ? sqlite.transaction(persistHandoff)()
        : persistHandoff();

      if (eventBus && missionId && summary) {
        eventBus.emit({
          id: randomUUID(),
          type: 'agent_context_attached',
          missionId,
          agentInstanceId: thread.id,
          label: `Handoff from ${fromMode} (${sourceId})`,
          sourceType: 'execution_handoff',
          sourceId,
          timestamp: new Date().toISOString(),
        });
      }

      return {
        fingerprint: requestFingerprint,
        status: 200,
        body: {
          ok: true,
          threadId: thread.id,
          missionId,
          conversationId: manualConversationId,
          agentId: createdAgentId ?? null,
          targetMode: toMode,
          ...(summary !== undefined ? { handoffSummary: summary } : {}),
          thread,
          handoff: {
            threadId: thread.id,
            fromMode,
            toMode,
            sourceId,
            ...(summary !== undefined ? { summary } : {}),
            missionId,
            manualConversationId,
            ...(createdAgentId ? { agentId: createdAgentId } : {}),
            requestedPermissionMode: targetPreference.requestedMode,
            fullAccessCarriedOver: false,
          },
        },
      };
    };

    const runPromise = executeHandoff();
    if (idempotencyScopeKey) {
      inFlightIdempotency.set(idempotencyScopeKey, runPromise);
    }

    try {
      const outcome = await runPromise;
      if (idempotencyScopeKey) {
        if (completedIdempotency.size >= MAX_IDEMPOTENCY_CACHE_ENTRIES) {
          const oldestKey = completedIdempotency.keys().next().value;
          if (oldestKey !== undefined) completedIdempotency.delete(oldestKey);
        }
        completedIdempotency.set(idempotencyScopeKey, outcome);
      }
      res.status(outcome.status).json(outcome.body);
    } catch (error: any) {
      res.status(error?.status || 500).json({ error: error?.message || 'Failed to initialize handoff target.' });
    } finally {
      if (idempotencyScopeKey) {
        inFlightIdempotency.delete(idempotencyScopeKey);
      }
    }
  });

  app.get('/api/execution/threads', (req: Request, res: Response) => {
    const userId = resolveAuthenticatedUserId(req);
    if (!userId) {
      res.status(401).json({ error: 'Authentication is required to list execution threads.' });
      return;
    }

    const workspaceId = optionalCleanString(req.query.workspaceId, 256);
    if (!workspaceId) {
      res.status(400).json({ error: 'workspaceId query parameter is required.' });
      return;
    }

    const sqlite = getSqlite(deps);
    if (!sqlite) {
      res.status(503).json({ error: 'SQLite database is unavailable.' });
      return;
    }

    const wsRow = sqlite
      .prepare('SELECT id FROM workspaces WHERE id = ?')
      .get(workspaceId) as { id: string } | undefined;
    if (!wsRow) {
      res.status(404).json({ error: `Workspace '${workspaceId}' was not found.` });
      return;
    }

    const rows = sqlite
      .prepare('SELECT * FROM execution_threads WHERE workspace_id = ? ORDER BY updated_at DESC, rowid DESC')
      .all(workspaceId) as ExecutionThreadRow[];

    res.json({
      workspaceId,
      threads: rows.map(mapThreadRow),
    });
  });

  app.get('/api/execution/threads/:id/summary', (req: Request, res: Response) => {
    const userId = resolveAuthenticatedUserId(req);
    if (!userId) {
      res.status(401).json({ error: 'Authentication is required to read execution thread summary.' });
      return;
    }

    const threadId = optionalCleanString(routeParam(req.params.id), 256);
    if (!threadId) {
      res.status(400).json({ error: 'Thread id is required.' });
      return;
    }

    const requestedWorkspaceId = optionalCleanString(req.query.workspaceId, 256);
    if (!requestedWorkspaceId) {
      res.status(400).json({ error: 'workspaceId query parameter is required to read execution thread summary.' });
      return;
    }
    const sqlite = getSqlite(deps);

    if (sqlite) {
      const wsRow = sqlite
        .prepare('SELECT id FROM workspaces WHERE id = ?')
        .get(requestedWorkspaceId) as { id: string } | undefined;
      if (!wsRow) {
        res.status(404).json({ error: `Workspace '${requestedWorkspaceId}' was not found.` });
        return;
      }
    }

    const thread = executionStore.getExecutionThread(threadId);
    if (!thread) {
      res.status(404).json({ error: `Execution thread '${threadId}' was not found.` });
      return;
    }

    if (thread.workspaceId !== requestedWorkspaceId) {
      res.status(403).json({ error: `Execution thread '${threadId}' does not belong to workspace '${requestedWorkspaceId}'.` });
      return;
    }

    if (sqlite) {
      const threadWsRow = sqlite
        .prepare('SELECT id FROM workspaces WHERE id = ?')
        .get(thread.workspaceId) as { id: string } | undefined;
      if (!threadWsRow) {
        res.status(404).json({ error: `Workspace '${thread.workspaceId}' for execution thread '${threadId}' was not found.` });
        return;
      }
    }

    const workerRuns = executionStore.listWorkerRunsByParent(thread.id);
    const operations: ContinuationOperationRecord[] = executionStore.listContinuationOperationsByThread(thread.id);
    let barriers: ContinuationBarrierRecord[] = [];
    if (sqlite) {
      const barrierRows = sqlite
        .prepare('SELECT * FROM continuation_barriers WHERE coordinator_thread_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(thread.id) as ContinuationBarrierRow[];
      barriers = barrierRows.map(mapBarrierRow);
    }

    res.json({
      thread,
      workerRuns,
      barriers,
      operations,
    });
  });
}

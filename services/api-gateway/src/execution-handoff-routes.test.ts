import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import Database from 'better-sqlite3';
import { migrateDatabase } from '@atris-agent-code/database';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import type { AuthenticatedRequest } from './auth';
import { ExecutionStore } from './execution-store';
import { installExecutionHandoffRoutes, type ExecutionHandoffRoutesDeps } from './execution-handoff-routes';

function seedWorkspace(sqlite: Database.Database, workspaceId: string): void {
  const now = new Date().toISOString();
  sqlite
    .prepare(`INSERT OR IGNORE INTO workspaces (id, name, path, git_initialized, created_at, updated_at)
      VALUES (?, ?, ?, 1, ?, ?)`)
    .run(workspaceId, `Workspace ${workspaceId}`, `/tmp/${workspaceId}`, now, now);
}

function seedMission(sqlite: Database.Database, missionId: string, workspaceId: string): void {
  const now = new Date().toISOString();
  seedWorkspace(sqlite, workspaceId);
  sqlite
    .prepare(`INSERT OR IGNORE INTO missions (id, workspace_id, title, description, status, team_template_id, execution_mode, created_at, updated_at)
      VALUES (?, ?, ?, '', 'running', 'default', 'balanced', ?, ?)`)
    .run(missionId, workspaceId, `Mission ${missionId}`, now, now);
}

function createTestServer(options?: {
  authenticatedUserId?: string | null;
  resolveSourceEntity?: ExecutionHandoffRoutesDeps['resolveSourceEntity'];
  onStartOrchestratorMission?: (input: any) => Promise<{ missionId: string; threadId?: string }>;
  onCreateManualConversation?: (input: any) => Promise<{ conversationId: string; agentId?: string; threadId?: string }>;
}) {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  migrateDatabase(sqlite as any);
  const executionStore = new ExecutionStore(sqlite);
  const eventBus = new LocalEventBus();
  const events: AgentEvent[] = [];
  eventBus.on('*', (event) => {
    events.push(event);
  });

  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const headerUser = req.headers['x-test-user-id'];
    const resolvedUserId =
      typeof headerUser === 'string' && headerUser.trim()
        ? headerUser.trim()
        : options?.authenticatedUserId === undefined
          ? 'user-1'
          : options.authenticatedUserId;

    if (resolvedUserId) {
      (req as AuthenticatedRequest).atrisAuth = {
        tokenHash: 'hash',
        stale: false,
        session: {
          user: { id: resolvedUserId },
          appAccess: { appId: 'agent', mode: 'PREMIUM', allowed: true, announcement: '', version: 1 },
        },
      };
    }
    next();
  });

  installExecutionHandoffRoutes(app, {
    executionStore,
    sqlite,
    eventBus,
    resolveSourceEntity: options?.resolveSourceEntity,
    onStartOrchestratorMission: options?.onStartOrchestratorMission,
    onCreateManualConversation: options?.onCreateManualConversation,
  });

  const server = http.createServer(app);
  return {
    sqlite,
    executionStore,
    events,
    async request(path: string, init?: RequestInit) {
      if (!server.listening) {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      }
      const addr = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          ...(init?.headers || {}),
        },
      });
      const json = await res.json().catch(() => null);
      return { status: res.status, json };
    },
    async close() {
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      sqlite.close();
    },
  };
}

test('Execution handoff & thread routes reject unauthenticated requests with 401', async () => {
  const ctx = createTestServer({ authenticatedUserId: null });
  try {
    const handoff = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-1',
        fromMode: 'direct',
        toMode: 'orchestrator',
        sourceId: 'manual-agent-1',
      }),
    });
    assert.equal(handoff.status, 401);

    const list = await ctx.request('/api/execution/threads?workspaceId=ws-1');
    assert.equal(list.status, 401);

    const summary = await ctx.request('/api/execution/threads/thread-1/summary');
    assert.equal(summary.status, 401);
  } finally {
    await ctx.close();
  }
});

test('POST /api/execution/handoff transitions direct -> orchestrator, redacts & bounds summary, and never carries over full_access', async () => {
  const missionCallbacks: any[] = [];
  const ctx = createTestServer({
    onStartOrchestratorMission: async (input) => {
      missionCallbacks.push(input);
      return { missionId: 'mission-handoff-1' };
    },
  });

  try {
    seedWorkspace(ctx.sqlite, 'ws-1');
    // Source manual scope had confirmed full_access.
    ctx.executionStore.upsertPermissionPreference({
      scopeKey: 'manual:manual-agent-1',
      userId: 'user-1',
      scopeType: 'manual_agent',
      workspaceId: 'ws-1',
      sessionId: 'manual-agent-1',
      runtimeType: 'codex',
      requestedMode: 'full_access',
      fullAccessConfirmation: {
        confirmed: true,
        userId: 'user-1',
        workspaceId: 'ws-1',
        sessionId: 'manual-agent-1',
        runtimeType: 'codex',
        policyRevision: 1,
        scope: 'manual',
        confirmedAt: '2026-12-16T00:00:00.000Z',
      },
    });

    const hugeSecretSummary = `Carry this Authorization: Bearer top-secret-token-xyz ${'A'.repeat(9_000)}`;
    const res = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-1',
        fromMode: 'direct',
        toMode: 'orchestrator',
        sourceId: 'manual-agent-1',
        summary: hugeSecretSummary,
        requestedPermissionMode: 'full_access',
        fullAccessConfirmation: { confirmed: true },
      }),
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.thread.mode, 'orchestrator');
    assert.equal(res.json.thread.missionId, 'mission-handoff-1');
    assert.equal(res.json.thread.transport, 'persistent-rpc');
    assert.equal(res.json.handoff.fullAccessCarriedOver, false);
    assert.equal(res.json.handoff.requestedPermissionMode, 'supervised');
    assert.ok(res.json.handoff.summary.length <= 8_000);
    assert.equal(res.json.handoff.summary.includes('top-secret-token-xyz'), false);
    assert.match(res.json.handoff.summary, /\[REDACTED/);

    assert.equal(missionCallbacks.length, 1);
    assert.equal(missionCallbacks[0].summary.includes('top-secret-token-xyz'), false);

    // Target mission permission preference and thread permission preference must NOT have full_access.
    const missionPref = ctx.executionStore.getPermissionPreference('mission:mission-handoff-1', 'user-1');
    assert.equal(missionPref?.requestedMode, 'supervised');
    assert.equal(missionPref?.fullAccessConfirmation, null);

    const threadPref = ctx.executionStore.getPermissionPreference(`thread:${res.json.thread.id}`, 'user-1');
    assert.equal(threadPref?.requestedMode, 'supervised');
    assert.equal(threadPref?.fullAccessConfirmation, null);

    // Policy snapshot records orchestrator read_only ceiling and no full_access carryover.
    const snap = ctx.executionStore.getLatestPolicySnapshot(res.json.thread.id);
    assert.equal(snap?.canonicalRole, 'orchestrator');
    assert.equal(snap?.effectiveMode, 'read_only');
  } finally {
    await ctx.close();
  }
});

test('POST /api/execution/handoff transitions orchestrator -> direct, keeps target non-full-access pref, and serves thread list + summary', async () => {
  const manualCallbacks: any[] = [];
  const ctx = createTestServer({
    onCreateManualConversation: async (input) => {
      manualCallbacks.push(input);
      return { conversationId: 'conv-handoff-2', agentId: 'agent-handoff-2' };
    },
  });

  try {
    seedWorkspace(ctx.sqlite, 'ws-2');
    seedMission(ctx.sqlite, 'mission-src-2', 'ws-2');
    // Source mission had full_access; target manual agent already had auto_safe (non-full-access).
    ctx.executionStore.upsertPermissionPreference({
      scopeKey: 'mission:mission-src-2',
      userId: 'user-1',
      scopeType: 'mission',
      workspaceId: 'ws-2',
      sessionId: 'mission-src-2',
      runtimeType: 'codex',
      requestedMode: 'full_access',
      fullAccessConfirmation: {
        confirmed: true,
        userId: 'user-1',
        workspaceId: 'ws-2',
        sessionId: 'mission-src-2',
        runtimeType: 'codex',
        policyRevision: 1,
        scope: 'orchestrator',
        confirmedAt: '2026-12-16T00:00:00.000Z',
      },
    });
    ctx.executionStore.upsertPermissionPreference({
      scopeKey: 'manual:agent-handoff-2',
      userId: 'user-1',
      scopeType: 'manual_agent',
      workspaceId: 'ws-2',
      sessionId: 'agent-handoff-2',
      runtimeType: 'codex',
      requestedMode: 'auto_safe',
    });

    const missingWs = await ctx.request('/api/execution/threads');
    assert.equal(missingWs.status, 400);

    const missingSummaryWs = await ctx.request('/api/execution/threads/does-not-exist/summary');
    assert.equal(missingSummaryWs.status, 400);

    const missingThread = await ctx.request('/api/execution/threads/does-not-exist/summary?workspaceId=ws-2');
    assert.equal(missingThread.status, 404);

    const handoff = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-2',
        fromMode: 'orchestrator',
        toMode: 'direct',
        sourceId: 'mission-src-2',
        summary: 'Continue interactively with sk-proj-secret1234567890abcdef',
      }),
    });
    assert.equal(handoff.status, 200);
    assert.equal(handoff.json.thread.mode, 'direct');
    assert.equal(handoff.json.thread.manualConversationId, 'conv-handoff-2');
    assert.equal(handoff.json.handoff.requestedPermissionMode, 'auto_safe');
    assert.equal(handoff.json.handoff.fullAccessCarriedOver, false);
    assert.equal(handoff.json.handoff.summary.includes('sk-proj-secret1234567890abcdef'), false);
    assert.equal(manualCallbacks.length, 1);

    // Record a worker run, barrier, and operation for summary inspection.
    const threadId = handoff.json.thread.id as string;
    ctx.executionStore.recordWorkerRun({
      id: 'wr-sum-1',
      parentThreadId: threadId,
      missionId: null,
      attemptId: 'att-sum-1',
      name: 'Helper',
      canonicalRole: 'researcher',
      runtimeType: 'codex',
      status: 'completed',
    });
    ctx.executionStore.registerContinuationBarrier({
      id: 'bar-sum-1',
      coordinatorThreadId: threadId,
      generation: 1,
      childAttemptIds: ['att-sum-1'],
    });

    const listRes = await ctx.request('/api/execution/threads?workspaceId=ws-2');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.threads.length, 1);
    assert.equal(listRes.json.threads[0].id, threadId);

    const sumRes = await ctx.request(`/api/execution/threads/${threadId}/summary?workspaceId=ws-2`);
    assert.equal(sumRes.status, 200);
    assert.equal(sumRes.json.thread.id, threadId);
    assert.equal(sumRes.json.workerRuns.length, 1);
    assert.equal(sumRes.json.barriers.length, 1);
    assert.equal(sumRes.json.operations.length, 1);
  } finally {
    await ctx.close();
  }
});

test('P0-01: Cross-workspace source is rejected with 403 BEFORE mutation callbacks run', async () => {
  let missionCallbackCalls = 0;
  let manualCallbackCalls = 0;
  const ctx = createTestServer({
    resolveSourceEntity: ({ sourceId }) => {
      if (sourceId === 'foreign-agent') {
        return { workspaceId: 'ws-other', mode: 'direct' };
      }
      return null;
    },
    onStartOrchestratorMission: async () => {
      missionCallbackCalls += 1;
      return { missionId: 'should-not-be-created' };
    },
    onCreateManualConversation: async () => {
      manualCallbackCalls += 1;
      return { conversationId: 'should-not-be-created' };
    },
  });

  try {
    seedWorkspace(ctx.sqlite, 'ws-a');
    seedWorkspace(ctx.sqlite, 'ws-b');
    seedMission(ctx.sqlite, 'mission-in-ws-b', 'ws-b');

    // Direct -> orchestrator with cross-workspace source resolved by resolveSourceEntity
    const crossDirect = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-a',
        fromMode: 'direct',
        toMode: 'orchestrator',
        sourceId: 'foreign-agent',
      }),
    });
    assert.equal(crossDirect.status, 403);
    assert.equal(missionCallbackCalls, 0);

    // Orchestrator -> direct with mission belonging to ws-b while claiming ws-a
    const crossMission = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-a',
        fromMode: 'orchestrator',
        toMode: 'direct',
        sourceId: 'mission-in-ws-b',
      }),
    });
    assert.equal(crossMission.status, 403);
    assert.equal(manualCallbackCalls, 0);

    // Unknown source rejected with 404 before callbacks
    const unknownSource = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-a',
        fromMode: 'direct',
        toMode: 'orchestrator',
        sourceId: 'missing-agent',
      }),
    });
    assert.equal(unknownSource.status, 404);
    assert.equal(missionCallbackCalls, 0);
  } finally {
    await ctx.close();
  }
});

test('P0-01: Foreign or mismatched parentThreadId is rejected before mutation callbacks run', async () => {
  let missionCallbackCalls = 0;
  const ctx = createTestServer({
    onStartOrchestratorMission: async () => {
      missionCallbackCalls += 1;
      return { missionId: 'mission-created' };
    },
  });

  try {
    seedWorkspace(ctx.sqlite, 'ws-a');
    seedWorkspace(ctx.sqlite, 'ws-b');
    ctx.executionStore.upsertExecutionThread({
      id: 'thread-in-ws-b',
      workspaceId: 'ws-b',
      mode: 'direct',
      transport: 'interactive-pty',
      runtimeType: 'codex',
      status: 'idle',
      generation: 1,
    });
    ctx.executionStore.upsertExecutionThread({
      id: 'thread-wrong-mode',
      workspaceId: 'ws-a',
      missionId: 'm-1',
      mode: 'orchestrator',
      transport: 'persistent-rpc',
      runtimeType: 'codex',
      status: 'idle',
      generation: 1,
    });

    const foreignParent = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-a',
        fromMode: 'direct',
        toMode: 'orchestrator',
        sourceId: 'agent-a',
        parentThreadId: 'thread-in-ws-b',
      }),
    });
    assert.equal(foreignParent.status, 403);
    assert.equal(missionCallbackCalls, 0);

    const wrongModeParent = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-a',
        fromMode: 'direct',
        toMode: 'orchestrator',
        sourceId: 'agent-a',
        parentThreadId: 'thread-wrong-mode',
      }),
    });
    assert.equal(wrongModeParent.status, 400);
    assert.equal(missionCallbackCalls, 0);

    const missingParent = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-a',
        fromMode: 'direct',
        toMode: 'orchestrator',
        sourceId: 'agent-a',
        parentThreadId: 'nonexistent-parent-thread',
      }),
    });
    assert.equal(missingParent.status, 400);
    assert.equal(missionCallbackCalls, 0);
  } finally {
    await ctx.close();
  }
});

test('P0-01: Caller-supplied threadId is ignored and server always generates a fresh destination threadId', async () => {
  const ctx = createTestServer({
    onStartOrchestratorMission: async () => ({
      missionId: 'mission-fresh-1',
      threadId: 'callback-suggested-thread',
    }),
  });

  try {
    seedWorkspace(ctx.sqlite, 'ws-a');
    seedWorkspace(ctx.sqlite, 'ws-victim');
    ctx.executionStore.upsertExecutionThread({
      id: 'victim-thread-id',
      workspaceId: 'ws-victim',
      missionId: 'victim-mission',
      mode: 'direct',
      transport: 'interactive-pty',
      runtimeType: 'codex',
      status: 'running',
      generation: 3,
    });

    const res = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-a',
        fromMode: 'direct',
        toMode: 'orchestrator',
        sourceId: 'agent-a',
        threadId: 'victim-thread-id',
      }),
    });

    assert.equal(res.status, 200);
    assert.notEqual(res.json.thread.id, 'victim-thread-id');
    assert.notEqual(res.json.thread.id, 'callback-suggested-thread');
    assert.equal(res.json.threadId, res.json.thread.id);
    assert.equal(res.json.targetMode, 'orchestrator');
    assert.equal(res.json.missionId, 'mission-fresh-1');

    // Victim thread in ws-victim must remain completely untouched.
    const victim = ctx.executionStore.getExecutionThread('victim-thread-id');
    assert.equal(victim?.workspaceId, 'ws-victim');
    assert.equal(victim?.missionId, 'victim-mission');
    assert.equal(victim?.mode, 'direct');
    assert.equal(victim?.generation, 3);
  } finally {
    await ctx.close();
  }
});

test('P0-01: Cross-workspace GET /api/execution/threads/:id/summary is rejected with 403', async () => {
  const ctx = createTestServer();
  try {
    seedWorkspace(ctx.sqlite, 'ws-owner');
    seedWorkspace(ctx.sqlite, 'ws-attacker');
    ctx.executionStore.upsertExecutionThread({
      id: 'thread-owned-1',
      workspaceId: 'ws-owner',
      missionId: 'm-owned',
      mode: 'orchestrator',
      transport: 'persistent-rpc',
      runtimeType: 'codex',
      status: 'running',
      generation: 1,
    });

    const crossSummary = await ctx.request('/api/execution/threads/thread-owned-1/summary?workspaceId=ws-attacker');
    assert.equal(crossSummary.status, 403);

    const validSummary = await ctx.request('/api/execution/threads/thread-owned-1/summary?workspaceId=ws-owner');
    assert.equal(validSummary.status, 200);
    assert.equal(validSummary.json.thread.id, 'thread-owned-1');
  } finally {
    await ctx.close();
  }
});

test('P0-01 / P1-01: Accepts desktop source identifiers (conversationId/agentId/missionId), returns top-level fields, and deduplicates idempotencyKey', async () => {
  let startMissionCalls = 0;
  const ctx = createTestServer({
    onStartOrchestratorMission: async (input) => {
      startMissionCalls += 1;
      assert.equal(input.idempotencyKey, 'idem-handoff-1');
      return { missionId: `mission-${startMissionCalls}` };
    },
  });

  try {
    seedWorkspace(ctx.sqlite, 'ws-desk');

    const first = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-desk',
        fromMode: 'direct',
        toMode: 'orchestrator',
        conversationId: 'conv-desk-1',
        agentId: 'agent-desk-1',
        summary: 'Handoff context',
        idempotencyKey: 'idem-handoff-1',
      }),
    });
    assert.equal(first.status, 200);
    assert.equal(first.json.missionId, 'mission-1');
    assert.equal(first.json.targetMode, 'orchestrator');
    assert.equal(first.json.handoffSummary, 'Handoff context');
    assert.equal(first.json.handoff.sourceId, 'agent-desk-1');

    // Retry with identical idempotencyKey returns cached result without calling callback again.
    const retry = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-desk',
        fromMode: 'direct',
        toMode: 'orchestrator',
        conversationId: 'conv-desk-1',
        agentId: 'agent-desk-1',
        summary: 'Handoff context',
        idempotencyKey: 'idem-handoff-1',
      }),
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.json.threadId, first.json.threadId);
    assert.equal(startMissionCalls, 1);

    // Conflicting payload with same idempotencyKey is rejected with 409.
    const conflict = await ctx.request('/api/execution/handoff', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-desk',
        fromMode: 'direct',
        toMode: 'orchestrator',
        conversationId: 'conv-desk-1',
        agentId: 'different-agent',
        idempotencyKey: 'idem-handoff-1',
      }),
    });
    assert.equal(conflict.status, 409);
  } finally {
    await ctx.close();
  }
});

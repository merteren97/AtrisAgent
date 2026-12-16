import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { migrateDatabase } from '@atris-agent-code/database';
import { ExecutionStore } from './execution-store';

function createTestStore(): { sqlite: Database.Database; store: ExecutionStore } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  migrateDatabase(sqlite as any);
  return { sqlite, store: new ExecutionStore(sqlite) };
}

test('ExecutionStore permission preferences auto-increment revision and safely store/clear fullAccessConfirmation', () => {
  const { sqlite, store } = createTestStore();
  try {
    assert.equal(store.getPermissionPreference('missing'), null);

    const confirmation = {
      confirmed: true as const,
      userId: 'user-1',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      runtimeType: 'codex' as const,
      policyRevision: 1,
      scope: 'manual' as const,
      confirmedAt: '2026-01-01T00:00:00.000Z',
    };

    const created = store.upsertPermissionPreference({
      scopeKey: 'manual:agent-1',
      scopeType: 'manual_agent',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      runtimeType: 'codex',
      requestedMode: 'full_access',
      fullAccessConfirmation: confirmation,
    });
    assert.equal(created.revision, 1);
    assert.equal(created.requestedMode, 'full_access');
    assert.deepEqual(created.fullAccessConfirmation, confirmation);

    // Explicit null clears fullAccessConfirmation and bumps revision.
    const cleared = store.upsertPermissionPreference({
      scopeKey: 'manual:agent-1',
      scopeType: 'manual_agent',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      runtimeType: 'codex',
      requestedMode: 'full_access',
      fullAccessConfirmation: null,
    });
    assert.equal(cleared.revision, 2);
    assert.equal(cleared.fullAccessConfirmation, null);

    // Re-confirm then downgrade mode: downgrading away from full_access clears confirmation.
    store.upsertPermissionPreference({
      scopeKey: 'manual:agent-1',
      scopeType: 'manual_agent',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      runtimeType: 'codex',
      requestedMode: 'full_access',
      fullAccessConfirmation: { ...confirmation, policyRevision: 3 },
    });
    const downgraded = store.upsertPermissionPreference({
      scopeKey: 'manual:agent-1',
      scopeType: 'manual_agent',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      runtimeType: 'codex',
      requestedMode: 'supervised',
    });
    assert.equal(downgraded.revision, 4);
    assert.equal(downgraded.requestedMode, 'supervised');
    assert.equal(downgraded.fullAccessConfirmation, null);

    // Corrupt JSON in DB fails closed to null.
    sqlite
      .prepare("UPDATE permission_preferences SET full_access_confirmed_json = '{bad-json' WHERE scope_key = 'manual:agent-1'")
      .run();
    assert.equal(store.getPermissionPreference('manual:agent-1')?.fullAccessConfirmation, null);
  } finally {
    sqlite.close();
  }
});

test('ExecutionStore records and retrieves latest policy snapshots by thread or worker run', () => {
  const { sqlite, store } = createTestStore();
  try {
    const snap1 = store.recordPolicySnapshot({
      threadId: 'thread-1',
      missionId: 'mission-1',
      requestedMode: 'supervised',
      effectiveMode: 'read_only',
      canonicalRole: 'reviewer',
      policy: { effectiveMode: 'read_only', filesystem: 'read-only' },
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const snap2 = store.recordPolicySnapshot({
      threadId: 'thread-1',
      workerRunId: 'worker-1',
      missionId: 'mission-1',
      requestedMode: 'auto_safe',
      effectiveMode: 'auto_safe',
      canonicalRole: 'builder',
      policy: { effectiveMode: 'auto_safe', filesystem: 'workspace-write' },
      revision: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    assert.ok(snap1.policyFingerprint.length === 64);
    assert.equal(store.getLatestPolicySnapshot('thread-1')?.id, snap2.id);
    assert.equal(store.getLatestPolicySnapshot('worker-1')?.id, snap2.id);
    assert.equal(store.getLatestPolicySnapshot('unknown'), null);
  } finally {
    sqlite.close();
  }
});

test('ExecutionStore manages execution threads and worker runs lifecycle', () => {
  const { sqlite, store } = createTestStore();
  try {
    const thread = store.upsertExecutionThread({
      id: 'thread-orch-1',
      workspaceId: 'ws-1',
      missionId: 'mission-1',
      mode: 'orchestrator',
      transport: 'persistent-rpc',
      runtimeType: 'codex',
      status: 'running',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(thread.generation, 1);

    const updatedThread = store.upsertExecutionThread({
      id: 'thread-orch-1',
      workspaceId: 'ws-1',
      mode: 'orchestrator',
      runtimeType: 'codex',
      status: 'idle',
      generation: 2,
      updatedAt: '2026-01-01T00:01:00.000Z',
    });
    assert.equal(updatedThread.createdAt, '2026-01-01T00:00:00.000Z');
    assert.equal(updatedThread.generation, 2);
    assert.equal(updatedThread.missionId, 'mission-1');

    const w1 = store.recordWorkerRun({
      id: 'wr-1',
      parentThreadId: 'thread-orch-1',
      missionId: 'mission-1',
      taskId: 'task-1',
      attemptId: 'att-1',
      name: 'Researcher',
      canonicalRole: 'researcher',
      runtimeType: 'claude_code',
      status: 'running',
    });
    const w2 = store.recordWorkerRun({
      id: 'wr-2',
      parentThreadId: 'thread-orch-1',
      missionId: 'mission-1',
      taskId: 'task-2',
      attemptId: 'att-2',
      name: 'Builder',
      canonicalRole: 'builder',
      runtimeType: 'codex',
      accessMode: 'workspace-write',
      isolation: 'worktree',
      status: 'starting',
    });
    assert.equal(store.listWorkerRunsByParent('thread-orch-1').length, 2);
    assert.equal(w1.completedAt, null);

    const completed = store.updateWorkerRunStatus('wr-1', {
      status: 'completed',
      outcome: 'completed',
    });
    assert.equal(completed?.status, 'completed');
    assert.equal(completed?.outcome, 'completed');
    assert.ok(completed?.completedAt);
    assert.equal(store.getWorkerRun('wr-2')?.isolation, 'worktree');
  } finally {
    sqlite.close();
  }
});

test('ExecutionStore continuation barriers evaluate pre-terminal children and deduplicate simultaneous completions', () => {
  const { sqlite, store } = createTestStore();
  try {
    // Child 1 already finished BEFORE barrier registration.
    store.recordWorkerRun({
      id: 'wr-pre-1',
      parentThreadId: 'coord-1',
      missionId: 'mission-1',
      attemptId: 'att-pre-1',
      name: 'Fast Researcher',
      canonicalRole: 'researcher',
      runtimeType: 'codex',
      status: 'completed',
      outcome: 'completed',
      completedAt: '2026-01-01T00:00:05.000Z',
    });
    // Child 2 is still running.
    store.recordWorkerRun({
      id: 'wr-run-2',
      parentThreadId: 'coord-1',
      missionId: 'mission-1',
      attemptId: 'att-run-2',
      name: 'Slow Reviewer',
      canonicalRole: 'reviewer',
      runtimeType: 'claude_code',
      status: 'running',
    });

    const reg = store.registerContinuationBarrier({
      id: 'barrier-1',
      missionId: 'mission-1',
      coordinatorThreadId: 'coord-1',
      generation: 3,
      childAttemptIds: ['att-pre-1', 'att-run-2', 'att-pre-1'],
    });
    assert.equal(reg.barrier.status, 'waiting');
    assert.equal(reg.dependencies.length, 2);
    assert.equal(reg.dependencies.find((d) => d.childAttemptId === 'att-pre-1')?.terminalStatus, 'completed');
    assert.equal(reg.dependencies.find((d) => d.childAttemptId === 'att-run-2')?.terminalStatus, null);
    assert.equal(reg.operation, null);

    // Duplicate terminal event for att-pre-1 does not trigger premature operation.
    const dupPre = store.recordChildAttemptTerminal('att-pre-1', 'completed');
    assert.equal(dupPre.updatedDependencies, 0);
    assert.equal(dupPre.triggeredOperations.length, 0);

    // Final child completes -> barrier becomes ready and enqueues exactly 1 operation.
    const done = store.recordChildAttemptTerminal('att-run-2', 'completed');
    assert.equal(done.updatedDependencies, 1);
    assert.equal(done.triggeredOperations.length, 1);
    const op = done.triggeredOperations[0];
    assert.equal(op.status, 'queued');
    assert.equal(op.generation, 3);
    assert.equal(store.getContinuationBarrier('barrier-1')?.status, 'ready');

    // Re-signaling terminal child never creates a second operation.
    const repeat = store.recordChildAttemptTerminal('att-run-2', 'failed');
    assert.equal(repeat.triggeredOperations.length, 0);
    assert.equal(store.listContinuationOperationsByThread('coord-1').length, 1);

    // Claim -> dispatch -> deliver state machine.
    const claimed = store.claimContinuationOperation(op.id);
    assert.equal(claimed?.status, 'claimed');
    assert.equal(store.claimContinuationOperation(op.id), null, 'cannot double-claim');

    const dispatched = store.markContinuationDispatched(op.id, 'provider-turn-42');
    assert.equal(dispatched?.status, 'dispatched');
    assert.equal(dispatched?.providerTurnId, 'provider-turn-42');

    const delivered = store.markContinuationDelivered(op.id);
    assert.equal(delivered?.status, 'delivered');

    // If all children are already terminal at registration time, barrier immediately readies + enqueues 1 op.
    const immediate = store.registerContinuationBarrier({
      id: 'barrier-immediate',
      missionId: 'mission-1',
      coordinatorThreadId: 'coord-2',
      generation: 1,
      childAttemptIds: ['att-pre-1'],
    });
    assert.equal(immediate.barrier.status, 'ready');
    assert.ok(immediate.operation);
    assert.equal(immediate.operation?.status, 'queued');

    // Idempotent re-registration returns existing barrier & operation without duplicating.
    const idempotent = store.registerContinuationBarrier({
      id: 'barrier-immediate',
      missionId: 'mission-1',
      coordinatorThreadId: 'coord-2',
      generation: 1,
      childAttemptIds: ['att-pre-1'],
    });
    assert.equal(idempotent.operation?.id, immediate.operation?.id);
    assert.equal(store.listContinuationOperationsByThread('coord-2').length, 1);
  } finally {
    sqlite.close();
  }
});

test('ExecutionStore supports reconcile_required and thread cancellation without cancelling dispatched ops', () => {
  const { sqlite, store } = createTestStore();
  try {
    store.registerContinuationBarrier({
      id: 'bar-queued',
      coordinatorThreadId: 'coord-cancel',
      generation: 1,
      childAttemptIds: ['att-c1'],
    });
    const res1 = store.recordChildAttemptTerminal('att-c1', 'completed');
    const opQueued = res1.triggeredOperations[0];

    store.registerContinuationBarrier({
      id: 'bar-dispatched',
      coordinatorThreadId: 'coord-cancel',
      generation: 2,
      childAttemptIds: ['att-c2'],
    });
    const res2 = store.recordChildAttemptTerminal('att-c2', 'completed');
    const opDispatched = res2.triggeredOperations[0];
    store.claimContinuationOperation(opDispatched.id);
    store.markContinuationDispatched(opDispatched.id, 'turn-in-flight');

    store.registerContinuationBarrier({
      id: 'bar-waiting',
      coordinatorThreadId: 'coord-cancel',
      generation: 3,
      childAttemptIds: ['att-c3'],
    });

    const cancelled = store.cancelPendingContinuationsForThread('coord-cancel', 'Thread reset');
    assert.equal(cancelled.cancelledOperations, 1);
    assert.equal(cancelled.cancelledBarriers, 2);
    assert.equal(store.getContinuationOperation(opQueued.id)?.status, 'cancelled');
    assert.equal(store.getContinuationOperation(opDispatched.id)?.status, 'dispatched');
    assert.equal(store.getContinuationBarrier('bar-waiting')?.status, 'cancelled');
    assert.equal(store.getContinuationBarrier('bar-dispatched')?.status, 'ready');

    const reconciled = store.markContinuationReconcileRequired(opDispatched.id, 'Lost turn outcome');
    assert.equal(reconciled?.status, 'reconcile_required');
    assert.equal(reconciled?.error, 'Lost turn outcome');
  } finally {
    sqlite.close();
  }
});

test('ExecutionStore idempotently imports legacy manual subagent JSON records and never resumes working state', () => {
  const { sqlite, store } = createTestStore();
  try {
    const legacyRecords = [
      {
        id: 'sub-working',
        parentAgentId: 'parent-1',
        name: 'Working Legacy',
        role: 'researcher',
        runtimeType: 'codex',
        modelCatalogId: 'codex:gpt-5',
        modelDisplayName: 'GPT-5',
        cwd: '/repo',
        accessMode: 'read-only',
        state: 'working',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:01:00.000Z',
      },
      {
        id: 'sub-completed',
        parentAgentId: 'parent-1',
        name: 'Done Legacy',
        role: 'builder',
        runtimeType: 'claude_code',
        accessMode: 'workspace-write',
        state: 'waiting',
        completedSignaled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:02:00.000Z',
        completedAt: '2026-01-01T00:02:00.000Z',
      },
      {
        id: 'sub-failed',
        parentAgentId: 'parent-1',
        name: 'Failed Legacy',
        role: 'qa',
        runtimeType: 'opencode',
        state: 'waiting',
        failed: true,
        error: 'Timed out',
      },
      {
        id: 'sub-killed',
        parentAgentId: 'parent-1',
        name: 'Killed Legacy',
        role: 'reviewer',
        runtimeType: 'codex',
        state: 'killed',
      },
    ];

    const first = store.importLegacyManualSubagentRecords('parent-1', legacyRecords);
    assert.equal(first.importedCount, 4);
    assert.equal(first.skippedCount, 0);

    const byName = new Map(store.listWorkerRunsByParent('parent-1').map((r) => [r.name, r]));
    assert.equal(byName.get('Working Legacy')?.status, 'stopped');
    assert.equal(byName.get('Working Legacy')?.outcome, 'stopped');
    assert.ok(byName.get('Working Legacy')?.completedAt);
    assert.equal(byName.get('Working Legacy')?.origin, 'legacy_json');
    assert.equal(byName.get('Done Legacy')?.status, 'completed');
    assert.equal(byName.get('Failed Legacy')?.status, 'failed');
    assert.equal(byName.get('Failed Legacy')?.error, 'Timed out');
    assert.equal(byName.get('Killed Legacy')?.status, 'killed');

    // Second import is completely idempotent.
    const second = store.importLegacyManualSubagentRecords('parent-1', legacyRecords);
    assert.equal(second.importedCount, 0);
    assert.equal(second.skippedCount, 4);
    assert.equal(store.listWorkerRunsByParent('parent-1').length, 4);
  } finally {
    sqlite.close();
  }
});

test('ExecutionStore updateWorkerRunStatus terminalizes outcome and resolves waiting continuation barriers transactionally', () => {
  const { sqlite, store } = createTestStore();
  try {
    store.recordWorkerRun({
      id: 'wr-term-1',
      parentThreadId: 'coord-term',
      missionId: 'mission-term',
      attemptId: 'att-term-1',
      name: 'Builder',
      canonicalRole: 'builder',
      runtimeType: 'codex',
      status: 'running',
      outcome: 'running',
    });
    store.registerContinuationBarrier({
      id: 'bar-term-1',
      missionId: 'mission-term',
      coordinatorThreadId: 'coord-term',
      generation: 1,
      childAttemptIds: ['att-term-1'],
    });

    assert.equal(store.getContinuationBarrier('bar-term-1')?.status, 'waiting');
    const updated = store.updateWorkerRunStatus('wr-term-1', { status: 'failed', error: 'boom' });
    assert.equal(updated?.status, 'failed');
    assert.equal(updated?.outcome, 'failed', 'Nonterminal running outcome must be replaced on terminal status');
    assert.equal(store.getContinuationBarrier('bar-term-1')?.status, 'ready');
    const ops = store.listContinuationOperationsByThread('coord-term');
    assert.equal(ops.length, 1);
    assert.equal(ops[0].status, 'queued');

    // User-scoped permission preferences remain isolated per userId
    store.upsertPermissionPreference({
      scopeKey: 'manual:shared-agent',
      userId: 'user-a',
      scopeType: 'manual_agent',
      workspaceId: 'ws-1',
      sessionId: 'shared-agent',
      runtimeType: 'codex',
      requestedMode: 'auto_safe',
    });
    assert.equal(store.getPermissionPreference('manual:shared-agent', 'user-a')?.requestedMode, 'auto_safe');
    assert.equal(store.getPermissionPreference('manual:shared-agent', 'user-b'), null);
    assert.equal(store.getPermissionPreference('manual:shared-agent'), null);
  } finally {
    sqlite.close();
  }
});

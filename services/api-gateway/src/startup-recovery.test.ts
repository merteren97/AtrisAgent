import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { migrateDatabase } from '@atris-agent-code/database';
import { ApplyVerificationOperationStore } from './apply-verification-operation';
import { ApprovalOutbox } from './approval-outbox';
import { DeletionOperationStore } from './deletion-operation';
import { ExecutionStore } from './execution-store';
import { createStartupRecovery } from './startup-recovery';

function createRecoveryHarness(sqlite: Database.Database) {
  const fencedMissions: Array<{ missionId: string; stoppedAt: string }> = [];
  const deletionStore = new DeletionOperationStore(sqlite);
  const applyVerificationStore = new ApplyVerificationOperationStore(sqlite);
  const approvalOutbox = new ApprovalOutbox(sqlite);
  const controller = new AbortController();

  const recovery = createStartupRecovery({
    sqlite,
    liveProjectChanges: { resume() {} } as any,
    deletionStore,
    deletionMissionIds: (op) => (op.targetType === 'mission' ? [op.targetId] : []),
    fenceDeletionMission: (missionId, stoppedAt) => {
      fencedMissions.push({ missionId, stoppedAt });
    },
    applyVerificationStore,
    approvalOutbox,
    runtimeHost: { reconcileStartup: async () => {} } as any,
    orchestrator: {
      handleTaskFailed: async () => {},
      recoverPendingCompletions: async () => {},
      retryPostApplyVerification: async () => {},
      reconcileMissionPlan: async () => {},
    } as any,
    eventBus: { emit: () => {} } as any,
    isPostApplyVerificationPending: () => false,
    drainMissionCommands: async () => {},
    scheduleDeletion: () => {},
    startupAbortSignal: controller.signal,
    isShuttingDown: () => false,
  });

  return { recovery, deletionStore, fencedMissions };
}

test('recoverGatewayStartupSync marks dispatched/claimed continuations reconcile_required, cancels deleting mission barriers, and interrupts active worker runs', () => {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  migrateDatabase(sqlite as any);

  try {
    const store = new ExecutionStore(sqlite);
    const { recovery, deletionStore, fencedMissions } = createRecoveryHarness(sqlite);

    // Seed workspace + missions so FK constraints on mission_runs/etc. are valid.
    sqlite
      .prepare("INSERT INTO workspaces (id, name, path, git_initialized, created_at, updated_at) VALUES ('ws-1', 'WS', '/tmp/ws', 0, 'now', 'now')")
      .run();
    sqlite
      .prepare("INSERT INTO missions (id, workspace_id, title, status, created_at, updated_at) VALUES ('mission-keep', 'ws-1', 'Keep', 'running', 'now', 'now'), ('mission-del', 'ws-1', 'Delete', 'running', 'now', 'now')")
      .run();

    // Mark mission-del as an in-progress deletion operation.
    deletionStore.begin('mission', 'mission-del', false, ['mission:mission-del']);

    // Worker runs: starting, running (with nonterminal outcome: 'running'), and already completed.
    store.recordWorkerRun({
      id: 'wr-starting',
      parentThreadId: 'coord-keep',
      missionId: 'mission-keep',
      attemptId: 'att-starting',
      name: 'Starting Worker',
      canonicalRole: 'researcher',
      runtimeType: 'codex',
      status: 'starting',
      outcome: 'running',
    });
    store.recordWorkerRun({
      id: 'wr-running',
      parentThreadId: 'coord-keep',
      missionId: 'mission-keep',
      attemptId: 'att-running',
      name: 'Running Worker',
      canonicalRole: 'builder',
      runtimeType: 'claude_code',
      status: 'running',
      outcome: 'running',
    });
    store.recordWorkerRun({
      id: 'wr-done',
      parentThreadId: 'coord-keep',
      missionId: 'mission-keep',
      attemptId: 'att-done',
      name: 'Done Worker',
      canonicalRole: 'reviewer',
      runtimeType: 'codex',
      status: 'completed',
      outcome: 'completed',
      completedAt: '2026-01-01T00:00:00.000Z',
    });

    // Waiting barrier dependent on active running worker (must become ready + enqueue 1 op on startup recovery).
    store.registerContinuationBarrier({
      id: 'bar-active-worker',
      missionId: 'mission-keep',
      coordinatorThreadId: 'coord-keep',
      generation: 4,
      childAttemptIds: ['att-running'],
    });
    // Waiting barrier belonging to mission-del dependent on an active worker -> must stay cancelled, never enqueue.
    store.recordWorkerRun({
      id: 'wr-del-running',
      parentThreadId: 'coord-del',
      missionId: 'mission-del',
      attemptId: 'att-del-wait',
      name: 'Deleting Active Worker',
      canonicalRole: 'builder',
      runtimeType: 'codex',
      status: 'running',
      outcome: 'running',
    });

    // 1. Dispatched continuation (provider turn may have executed) -> must become reconcile_required.
    store.registerContinuationBarrier({
      id: 'bar-dispatched',
      missionId: 'mission-keep',
      coordinatorThreadId: 'coord-keep',
      generation: 1,
      childAttemptIds: ['att-d1'],
    });
    const opDispatched = store.recordChildAttemptTerminal('att-d1', 'completed').triggeredOperations[0];
    store.claimContinuationOperation(opDispatched.id);
    store.markContinuationDispatched(opDispatched.id, 'turn-xyz');

    // 2. Claimed continuation (uncertain before dispatch) -> must become reconcile_required.
    store.registerContinuationBarrier({
      id: 'bar-claimed',
      missionId: 'mission-keep',
      coordinatorThreadId: 'coord-keep',
      generation: 2,
      childAttemptIds: ['att-c1'],
    });
    const opClaimed = store.recordChildAttemptTerminal('att-c1', 'completed').triggeredOperations[0];
    store.claimContinuationOperation(opClaimed.id);

    // 3. Queued continuation for non-deleting mission -> stays queued.
    store.registerContinuationBarrier({
      id: 'bar-queued',
      missionId: 'mission-keep',
      coordinatorThreadId: 'coord-keep',
      generation: 3,
      childAttemptIds: ['att-q1'],
    });
    const opQueued = store.recordChildAttemptTerminal('att-q1', 'completed').triggeredOperations[0];

    // 4. Pending barrier + queued continuation belonging to mission-del -> cancelled by deletion fence.
    store.registerContinuationBarrier({
      id: 'bar-del-waiting',
      missionId: 'mission-del',
      coordinatorThreadId: 'coord-del',
      generation: 1,
      childAttemptIds: ['att-del-wait'],
    });
    store.registerContinuationBarrier({
      id: 'bar-del-queued',
      missionId: 'mission-del',
      coordinatorThreadId: 'coord-del',
      generation: 2,
      childAttemptIds: ['att-del-done'],
    });
    const opDelQueued = store.recordChildAttemptTerminal('att-del-done', 'completed').triggeredOperations[0];

    const syncCtx = recovery.recoverGatewayStartupSync();
    assert.ok(syncCtx.deletingMissionIds.has('mission-del'));
    assert.equal(fencedMissions.length, 1);
    assert.equal(fencedMissions[0]?.missionId, 'mission-del');

    // Verify worker_runs reconciliation: never resurrected, active marked interrupted.
    const startingAfter = store.getWorkerRun('wr-starting')!;
    const runningAfter = store.getWorkerRun('wr-running')!;
    const doneAfter = store.getWorkerRun('wr-done')!;
    assert.equal(startingAfter.status, 'interrupted');
    assert.equal(startingAfter.outcome, 'interrupted');
    assert.equal(startingAfter.completedAt, syncCtx.recoveredAt);
    assert.equal(runningAfter.status, 'interrupted');
    assert.equal(runningAfter.outcome, 'interrupted', 'Nonterminal running outcome must be overwritten with interrupted');
    assert.equal(runningAfter.completedAt, syncCtx.recoveredAt);
    assert.equal(doneAfter.status, 'completed');
    assert.equal(doneAfter.completedAt, '2026-01-01T00:00:00.000Z');

    // Verify waiting barrier dependent on active worker transitioned to ready and enqueued 1 op.
    assert.equal(store.getContinuationBarrier('bar-active-worker')?.status, 'ready');
    const activeWorkerOps = store
      .listContinuationOperationsByThread('coord-keep')
      .filter((op) => op.barrierId === 'bar-active-worker');
    assert.equal(activeWorkerOps.length, 1);
    assert.equal(activeWorkerOps[0].status, 'queued');

    // Verify continuation_operations reconciliation.
    assert.equal(store.getContinuationOperation(opDispatched.id)?.status, 'reconcile_required');
    assert.equal(store.getContinuationOperation(opDispatched.id)?.providerTurnId, 'turn-xyz');
    assert.equal(store.getContinuationOperation(opClaimed.id)?.status, 'reconcile_required');
    assert.equal(store.getContinuationOperation(opQueued.id)?.status, 'queued');

    // Verify no duplicate operations were inserted for any barrier (4 pre-existing + 1 from bar-active-worker).
    assert.equal(
      (sqlite.prepare('SELECT COUNT(*) AS count FROM continuation_operations').get() as { count: number }).count,
      5,
    );

    // Verify deletingMissionIds cancelled pending barriers & queued ops and did NOT enqueue for wr-del-running.
    assert.equal(store.getContinuationBarrier('bar-del-waiting')?.status, 'cancelled');
    assert.equal(store.getContinuationBarrier('bar-del-queued')?.status, 'cancelled');
    assert.equal(store.getContinuationOperation(opDelQueued.id)?.status, 'cancelled');
    assert.equal(store.listContinuationOperationsByThread('coord-del').filter((o) => o.barrierId === 'bar-del-waiting').length, 0);

    // Re-running startup recovery is idempotent and never resets reconcile_required back to queued.
    recovery.recoverGatewayStartupSync();
    assert.equal(store.getContinuationOperation(opDispatched.id)?.status, 'reconcile_required');
    assert.equal(store.getContinuationOperation(opClaimed.id)?.status, 'reconcile_required');
    assert.equal(store.getContinuationOperation(opQueued.id)?.status, 'queued');
    assert.equal(store.getContinuationOperation(opDelQueued.id)?.status, 'cancelled');
    assert.equal(store.listContinuationOperationsByThread('coord-keep').filter((op) => op.barrierId === 'bar-active-worker').length, 1);
  } finally {
    sqlite.close();
  }
});

test('recoverGatewayStartupSync remains backward-compatible when v31 execution tables are absent', () => {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE deletion_operations (
      id TEXT PRIMARY KEY, target_type TEXT NOT NULL, target_id TEXT NOT NULL, remove_memory INTEGER NOT NULL DEFAULT 0,
      phase TEXT NOT NULL DEFAULT 'stop', status TEXT NOT NULL DEFAULT 'pending', manifest TEXT NOT NULL DEFAULT '[]',
      progress TEXT NOT NULL DEFAULT '{}', error TEXT, owner_token TEXT, lease_expires_at TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
    );
    CREATE TABLE apply_verification_operations (
      id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, plan_id TEXT NOT NULL, run_id TEXT, idempotency_key TEXT NOT NULL,
      apply_phase TEXT NOT NULL DEFAULT 'pending', verification_phase TEXT NOT NULL DEFAULT 'pending',
      builder_task_ids TEXT NOT NULL, applied_task_ids TEXT NOT NULL DEFAULT '[]',
      verification_passed INTEGER, summary TEXT, evidence TEXT, error TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
    );
    CREATE TABLE mission_commands (id TEXT PRIMARY KEY, status TEXT, processed_at TEXT, error TEXT);
    CREATE TABLE conversation_turns (id TEXT PRIMARY KEY, status TEXT, completed_at TEXT);
    CREATE TABLE mission_runs (id TEXT PRIMARY KEY, status TEXT, completed_at TEXT, heartbeat_at TEXT, error TEXT);
    CREATE TABLE missions (id TEXT PRIMARY KEY, active_run_id TEXT, status TEXT, completed_at TEXT);
    CREATE TABLE approvals (
      id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, task_id TEXT, run_id TEXT, type TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', status TEXT DEFAULT 'pending', decided_by TEXT,
      requested_decision TEXT, claimed_at TEXT, attempt_count INTEGER NOT NULL DEFAULT 0,
      execution_error TEXT, created_at TEXT NOT NULL, decided_at TEXT
    );
    CREATE TABLE approval_operations (
      approval_id TEXT PRIMARY KEY, decision TEXT NOT NULL, status TEXT NOT NULL,
      operation_type TEXT NOT NULL DEFAULT 'approval', resource_id TEXT, idempotency_key TEXT,
      result TEXT, started_at TEXT NOT NULL, completed_at TEXT, reconciled_at TEXT,
      reconcile_attempts INTEGER NOT NULL DEFAULT 0, error TEXT
    );
  `);

  try {
    const { recovery } = createRecoveryHarness(sqlite);
    assert.doesNotThrow(() => recovery.recoverGatewayStartupSync());
  } finally {
    sqlite.close();
  }
});

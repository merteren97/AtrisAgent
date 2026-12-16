import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { ApplyVerificationOperationStore, executeApplyVerificationOperation } from './apply-verification-operation';

function database(withMissionPlanUnique = true): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE apply_verification_operations (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, plan_id TEXT NOT NULL, run_id TEXT,
    idempotency_key TEXT NOT NULL UNIQUE, apply_phase TEXT NOT NULL, verification_phase TEXT NOT NULL,
    builder_task_ids TEXT NOT NULL, applied_task_ids TEXT NOT NULL, verification_passed INTEGER,
    summary TEXT, evidence TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT${withMissionPlanUnique ? ', UNIQUE(mission_id, plan_id)' : ''});`);
  return db;
}

async function main(): Promise<void> {
  const context = { missionId: 'mission', planId: 'plan', runId: 'run', builderTaskIds: ['builder'] };
  {
    const db = database();
    const store = new ApplyVerificationOperationStore(db);
    let applies = 0;
    let verifies = 0;
    const execute = () => executeApplyVerificationOperation(store, context,
      async () => { applies += 1; return { success: true }; },
      async () => { verifies += 1; return { passed: true, summary: 'passed', evidence: ['check'] }; });
    const first = await execute();
    const duplicate = await execute();
    assert.equal(first.operationId, duplicate.operationId);
    assert.equal(first.operationId, 'apply-verify:mission:plan', 'legacy unbound operation preserves mission:plan identity');
    assert.equal(applies, 1, 'duplicate retry never reapplies');
    assert.equal(verifies, 1, 'completed verification is idempotent');
    db.close();
  }
  {
    const db = database();
    const store = new ApplyVerificationOperationStore(db);
    const operation = store.ensure(context);
    assert.equal(store.claimApply(operation.operationId), true);
    store.recoverInterrupted();
    let applies = 0;
    await assert.rejects(() => executeApplyVerificationOperation(store, context,
      async () => { applies += 1; return { success: true }; }, async () => ({ passed: true, summary: 'x', evidence: ['x'] })), /reconciliation/);
    assert.equal(applies, 0, 'apply-before-record crash is blocked and never replayed');
    db.close();
  }
  {
    const db = database();
    const store = new ApplyVerificationOperationStore(db);
    const operation = store.ensure(context);
    assert(store.claimApply(operation.operationId));
    store.recordApplied(operation.operationId, ['builder']);
    assert.equal(store.claimVerification(operation.operationId), true);
    assert.equal(store.claimVerification(operation.operationId), false, 'verification has one atomic claimant');
    store.recoverInterrupted();
    assert.equal(store.claimVerification(operation.operationId), true, 'restart converts running verification to retryable blocked');
    db.close();
  }

  // P1-11: Candidate A's completed apply operation is NEVER reused for Candidate B (with UNIQUE(mission_id, plan_id))
  {
    const db = database(true);
    const store = new ApplyVerificationOperationStore(db);
    const candA = {
      missionId: 'mission-p1-11',
      planId: 'plan-p1-11',
      runId: 'run-1',
      candidateId: 'builder-a',
      expectedRevision: 'rev-a-1111',
      builderTaskIds: ['builder-a'],
      allowAutoCommit: false,
    };
    const candB = {
      missionId: 'mission-p1-11',
      planId: 'plan-p1-11',
      runId: 'run-1',
      candidateId: 'builder-b',
      expectedRevision: 'rev-b-2222',
      builderTaskIds: ['builder-b'],
      allowAutoCommit: false,
    };
    const appliedLog: Array<{ taskId: string; expectedRevision?: string; allowAutoCommit?: boolean }> = [];
    const resA = await executeApplyVerificationOperation(
      store,
      candA,
      async (taskId, op) => {
        appliedLog.push({ taskId, expectedRevision: op.expectedRevision, allowAutoCommit: op.allowAutoCommit });
        return { success: true };
      },
      async () => ({ passed: true, summary: 'Candidate A ok', evidence: ['a.test'] }),
    );
    assert.equal(resA.passed, true);
    assert.deepEqual(resA.appliedTaskIds, ['builder-a']);
    assert.equal(appliedLog[0]?.expectedRevision, 'rev-a-1111');
    assert.equal(appliedLog[0]?.allowAutoCommit, false);
    assert.notEqual(resA.operationId, 'apply-verify:mission-p1-11:plan-p1-11', 'candidate-bound operation includes scoped identity');

    await assert.rejects(
      () => executeApplyVerificationOperation(
        store,
        candB,
        async (taskId, op) => {
          appliedLog.push({ taskId, expectedRevision: op.expectedRevision, allowAutoCommit: op.allowAutoCommit });
          return { success: true };
        },
        async () => ({ passed: true, summary: 'Candidate B ok', evidence: ['b.test'] }),
      ),
      /does not match requested operation/,
      'Candidate B never reuses Candidate A completed apply operation under UNIQUE(mission_id, plan_id)',
    );
    assert.equal(appliedLog.length, 1, 'Candidate B mismatch did not silently return or apply');
    db.close();
  }

  // P1-11: Distinct candidate / revision / run scopes run independently when schema allows multiple operations per plan
  {
    const db = database(false);
    const store = new ApplyVerificationOperationStore(db);
    const candA = {
      missionId: 'mission-p1-11',
      planId: 'plan-p1-11',
      runId: 'run-1',
      candidateId: 'builder-a',
      expectedRevision: 'rev-a-1111',
      builderTaskIds: ['builder-a'],
      allowAutoCommit: false,
    };
    const candB = {
      missionId: 'mission-p1-11',
      planId: 'plan-p1-11',
      runId: 'run-1',
      candidateId: 'builder-b',
      expectedRevision: 'rev-b-2222',
      builderTaskIds: ['builder-b'],
      allowAutoCommit: false,
    };
    const candARev2 = { ...candA, expectedRevision: 'rev-a-3333' };
    const candARun2 = { ...candA, runId: 'run-2' };

    const applied: string[] = [];
    let verifies = 0;
    const runOp = (ctx: typeof candA) => executeApplyVerificationOperation(
      store,
      ctx,
      async (taskId) => { applied.push(`${ctx.runId}:${ctx.expectedRevision}:${taskId}`); return { success: true }; },
      async () => { verifies += 1; return { passed: true, summary: `ok ${ctx.candidateId}`, evidence: ['check'] }; },
    );

    const resA = await runOp(candA);
    const resB = await runOp(candB);
    const resARev2 = await runOp(candARev2);
    const resARun2 = await runOp(candARun2);

    assert.equal(new Set([resA.operationId, resB.operationId, resARev2.operationId, resARun2.operationId]).size, 4,
      'each (missionId, planId, runId, candidateId, expectedRevision) tuple gets a unique operationId');
    assert.deepEqual(resB.appliedTaskIds, ['builder-b']);
    assert.equal(applied.length, 4, 'Candidate B and new revisions/runs each execute apply instead of reusing Candidate A');
    assert.equal(verifies, 4, 'Candidate B and new revisions/runs each execute post-apply verification');

    // Exact replay of Candidate B is idempotent and does not reapply
    const replayB = await runOp(candB);
    assert.equal(replayB.operationId, resB.operationId);
    assert.equal(applied.length, 4);
    assert.equal(verifies, 4);

    // Tampered applied_task_ids (e.g. Candidate A recorded under Candidate B's row) is rejected
    db.prepare('UPDATE apply_verification_operations SET applied_task_ids = ? WHERE id = ?')
      .run(JSON.stringify(['builder-a']), resB.operationId);
    await assert.rejects(() => runOp(candB), /do not match expected tasks/);
    db.close();
  }

  console.log('apply-verification-operation tests passed');
}

void main();

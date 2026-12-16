import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { migrateDatabase } from '@atris-agent-code/database';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import { ControlPlaneGrantRegistry } from './control-plane-grants';
import { ExecutionStore } from './execution-store';
import {
  CodexAppServerTurnRunner,
  isLiveCoordinatorV4Enabled,
  LiveCoordinatorV4,
  MAX_TURN_OUTPUT_BYTES,
  type CoordinatorThreadStartInput,
  type CoordinatorTurnRunner,
  type CoordinatorTurnSubmitInput,
  type CoordinatorTurnSubmitResult,
} from './live-coordinator-v4';

interface RecordedTurn extends CoordinatorTurnSubmitInput {
  startedAtOrder: number;
  finishedAtOrder: number;
}

class MockFaultTurnRunner implements CoordinatorTurnRunner {
  readonly startedThreads: CoordinatorThreadStartInput[] = [];
  readonly submittedTurns: RecordedTurn[] = [];
  readonly cancelledThreads: string[] = [];
  readonly closedThreads: string[] = [];
  private activeConcurrency = 0;
  maxObservedConcurrency = 0;
  private sequence = 0;
  onSubmitTurn?: (input: CoordinatorTurnSubmitInput) => Promise<CoordinatorTurnSubmitResult | void>;

  async startThread(input: CoordinatorThreadStartInput) {
    this.startedThreads.push(input);
    return {
      providerThreadId: `codex-thread-${this.startedThreads.length}`,
      transport: input.transport,
      runtimeType: input.runtimeType,
    };
  }

  async submitTurn(input: CoordinatorTurnSubmitInput): Promise<CoordinatorTurnSubmitResult> {
    this.activeConcurrency += 1;
    this.maxObservedConcurrency = Math.max(this.maxObservedConcurrency, this.activeConcurrency);
    const startedAtOrder = ++this.sequence;

    try {
      const override = await this.onSubmitTurn?.(input);
      const result: CoordinatorTurnSubmitResult = override ?? {
        providerTurnId: `turn-${startedAtOrder}`,
        finalMessage: `ok-${input.kind}`,
        status: 'completed',
      };
      const finishedAtOrder = ++this.sequence;
      this.submittedTurns.push({
        ...input,
        startedAtOrder,
        finishedAtOrder,
      });
      return result;
    } finally {
      this.activeConcurrency -= 1;
    }
  }

  async cancelThread(input: { coordinatorThreadId: string }): Promise<void> {
    this.cancelledThreads.push(input.coordinatorThreadId);
  }

  async closeThread(input: { coordinatorThreadId: string }): Promise<void> {
    this.closedThreads.push(input.coordinatorThreadId);
  }
}

function createHarness(
  turnRunner = new MockFaultTurnRunner(),
  options?: { omitSpawnChildWorker?: boolean; grants?: ControlPlaneGrantRegistry },
) {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  migrateDatabase(sqlite as any);
  const executionStore = new ExecutionStore(sqlite);
  const eventBus = new LocalEventBus();
  const events: AgentEvent[] = [];
  eventBus.on('*', (event) => {
    events.push(event);
  });

  const applyRequests: Array<Record<string, unknown>> = [];
  const spawnedWorkers: Array<Record<string, unknown>> = [];
  const coordinator = new LiveCoordinatorV4({
    executionStore,
    eventBus,
    sqlite,
    turnRunner,
    grants: options?.grants,
    ...(options?.omitSpawnChildWorker
      ? {}
      : {
          spawnChildWorker: async (input) => {
            spawnedWorkers.push(input as unknown as Record<string, unknown>);
            return {
              workerRunId: `wr-${input.coordinatorThreadId}-${input.attemptId}`,
              worktreePath: input.isolation === 'worktree' ? `/repo/.worktrees/${input.attemptId}` : null,
              status: 'running',
            };
          },
        }),
    requestWorkspaceApply: async (input) => {
      applyRequests.push(input as unknown as Record<string, unknown>);
      return { status: 'pending_approval', approvalId: 'app-v4-1', ...input };
    },
  });

  return {
    sqlite,
    executionStore,
    eventBus,
    events,
    turnRunner,
    coordinator,
    applyRequests,
    spawnedWorkers,
    close() {
      sqlite.close();
    },
  };
}

test('Gate C1: Fresh Codex coordinator thread start + delegate_task + barrier + child completion triggers exactly one continuation turn', async () => {
  const h = createHarness();
  try {
    assert.equal(isLiveCoordinatorV4Enabled({ engine: 'v4_thread' }), true);
    assert.equal(isLiveCoordinatorV4Enabled({ engine: 'v3' }), false);

    const started = await h.coordinator.startCoordinatorThread({
      threadId: 'coord-1',
      workspaceId: 'ws-1',
      missionId: 'mission-1',
      cwd: '/repo',
      prompt: 'Coordinate implementing feature X.',
      engine: 'v4_thread',
    });

    assert.equal(started.thread.mode, 'orchestrator');
    assert.equal(started.thread.transport, 'persistent-rpc');
    assert.equal(started.thread.runtimeType, 'codex');
    assert.equal(h.turnRunner.startedThreads[0]?.accessMode, 'read-only');
    assert.equal(h.turnRunner.startedThreads[0]?.permissionMode, 'read_only');

    const child = await h.coordinator.delegateTask('coord-1', {
      role: 'builder',
      name: 'Builder-1',
      instruction: 'Implement feature X',
      accessMode: 'workspace-write',
      worktreePath: '/repo/.worktrees/builder-1',
    });
    assert.equal(child.accessMode, 'workspace-write');
    assert.equal(child.isolation, 'worktree');

    const reg = h.coordinator.registerContinuationBarrier('coord-1', {
      barrierId: 'bar-1',
      childAttemptIds: [child.attemptId],
      condition: 'all-terminal',
    });
    assert.equal(reg.barrier.status, 'waiting');
    assert.equal(reg.operation, null);

    h.coordinator.notifyChildAttemptTerminal({
      workerRunId: child.workerRun.id,
      attemptId: child.attemptId,
      status: 'completed',
      resultSummary: 'Feature X implemented cleanly.',
    });

    await h.coordinator.drainThread('coord-1');

    const continuationTurns = h.turnRunner.submittedTurns.filter((t) => t.kind === 'continuation');
    assert.equal(continuationTurns.length, 1);
    assert.match(continuationTurns[0].prompt, /Feature X implemented cleanly\./);
    const ops = h.executionStore.listContinuationOperationsByThread('coord-1');
    assert.equal(ops.length, 1);
    assert.equal(ops[0].status, 'delivered');

    // Structured tools: plan_board_update & request_workspace_apply
    const board = h.coordinator.planBoardUpdate('coord-1', {
      items: [{ id: 'i-1', title: 'Build X', status: 'done', taskId: child.taskId }],
      summary: 'Builder finished X',
    });
    assert.equal(board.items.length, 1);
    assert.equal(h.events.some((e) => e.type === 'plan_revised'), true);

    const applyRes = await h.coordinator.requestWorkspaceApply('coord-1', {
      candidateId: child.taskId,
      expectedRevision: 'rev-sha-1',
      summary: 'Apply verified Builder-1 work',
    });
    assert.equal(applyRes.status, 'pending_approval');
    assert.equal(h.applyRequests.length, 1);
  } finally {
    h.close();
  }
});

test('Gate C2 (Race): Child completes BEFORE register_continuation_barrier -> immediate continuation without deadlock', async () => {
  const h = createHarness();
  try {
    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-race',
      workspaceId: 'ws-1',
      missionId: 'mission-race',
      cwd: '/repo',
      prompt: 'Start race test.',
      engine: 'v4_thread',
    });

    const fastChild = await h.coordinator.delegateTask('coord-race', {
      role: 'researcher',
      name: 'Fast-Scout',
      instruction: 'Inspect auth',
    });
    assert.equal(fastChild.accessMode, 'read-only');
    assert.equal(fastChild.isolation, 'shared');

    // Child completes BEFORE barrier registration.
    const earlyNotify = h.coordinator.notifyChildAttemptTerminal({
      workerRunId: fastChild.workerRun.id,
      attemptId: fastChild.attemptId,
      status: 'completed',
      resultSummary: 'Fast scout completed before barrier.',
    });
    assert.equal(earlyNotify.triggeredOperations.length, 0);

    // Barrier registration must immediately ready & pump continuation without hanging.
    const reg = h.coordinator.registerContinuationBarrier('coord-race', {
      barrierId: 'bar-race',
      childAttemptIds: [fastChild.attemptId],
      condition: 'all-terminal',
    });
    assert.equal(reg.barrier.status, 'ready');
    assert.ok(reg.operation);

    await h.coordinator.drainThread('coord-race');

    const continuationTurns = h.turnRunner.submittedTurns.filter((t) => t.kind === 'continuation');
    assert.equal(continuationTurns.length, 1);
    assert.match(continuationTurns[0].prompt, /Fast scout completed before barrier\./);
    assert.equal(h.executionStore.getContinuationOperation(reg.operation!.id)?.status, 'delivered');
  } finally {
    h.close();
  }
});

test('Gate C3 (Dedup): Duplicate terminal child notifications produce a single continuation operation and zero double-dispatch', async () => {
  const h = createHarness();
  try {
    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-dedup',
      workspaceId: 'ws-1',
      missionId: 'mission-dedup',
      cwd: '/repo',
      prompt: 'Dedup test.',
      engine: 'v4_thread',
    });

    const child = await h.coordinator.delegateTask('coord-dedup', {
      role: 'qa',
      name: 'QA-1',
      instruction: 'Run tests',
    });
    h.coordinator.registerContinuationBarrier('coord-dedup', {
      barrierId: 'bar-dedup',
      childAttemptIds: [child.attemptId],
    });

    h.coordinator.notifyChildAttemptTerminal({
      workerRunId: child.workerRun.id,
      attemptId: child.attemptId,
      status: 'completed',
      resultSummary: 'First terminal signal',
    });
    h.coordinator.notifyChildAttemptTerminal({
      workerRunId: child.workerRun.id,
      attemptId: child.attemptId,
      status: 'completed',
      resultSummary: 'Duplicate terminal signal',
    });
    h.coordinator.notifyChildAttemptTerminal({
      attemptId: child.attemptId,
      status: 'failed',
      error: 'Late conflicting terminal signal',
    });

    await h.coordinator.drainThread('coord-dedup');

    const ops = h.executionStore.listContinuationOperationsByThread('coord-dedup');
    assert.equal(ops.length, 1);
    assert.equal(ops[0].status, 'delivered');
    assert.equal(h.turnRunner.submittedTurns.filter((t) => t.kind === 'continuation').length, 1);
  } finally {
    h.close();
  }
});

test('Gate C4 (Serialization): User message racing with continuation submits strictly one turn at a time', async () => {
  const turnRunner = new MockFaultTurnRunner();
  const h = createHarness(turnRunner);
  try {
    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-serial',
      workspaceId: 'ws-1',
      missionId: 'mission-serial',
      cwd: '/repo',
      prompt: 'Initial prompt',
      engine: 'v4_thread',
    });

    const child = await h.coordinator.delegateTask('coord-serial', {
      role: 'builder',
      name: 'Builder-S',
      instruction: 'Build module',
    });
    h.coordinator.registerContinuationBarrier('coord-serial', {
      barrierId: 'bar-serial',
      childAttemptIds: [child.attemptId],
    });

    let releaseFirstUserTurn!: () => void;
    const firstUserTurnGate = new Promise<void>((resolve) => {
      releaseFirstUserTurn = resolve;
    });
    let firstTurnEntered!: () => void;
    const firstTurnStarted = new Promise<void>((resolve) => {
      firstTurnEntered = resolve;
    });

    turnRunner.onSubmitTurn = async (input) => {
      if (input.kind === 'user' && input.prompt === 'First racing user message') {
        firstTurnEntered();
        await firstUserTurnGate;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    };

    const userPromise1 = h.coordinator.submitUserMessage('coord-serial', 'First racing user message');
    await firstTurnStarted;

    // Trigger continuation AND another user message concurrently while userPromise1 is still in flight.
    h.coordinator.notifyChildAttemptTerminal({
      workerRunId: child.workerRun.id,
      attemptId: child.attemptId,
      status: 'completed',
      resultSummary: 'Child done while user turn active',
    });
    const userPromise2 = h.coordinator.submitUserMessage('coord-serial', 'Second racing user message');

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(turnRunner.maxObservedConcurrency, 1, 'must never overlap turns while first turn is blocked');
    assert.equal(turnRunner.submittedTurns.length, 1, 'only initial prompt has completed so far');

    releaseFirstUserTurn();
    await Promise.all([userPromise1, userPromise2, h.coordinator.drainThread('coord-serial')]);

    assert.equal(turnRunner.maxObservedConcurrency, 1);
    assert.equal(turnRunner.submittedTurns.length, 4); // initial + user1 + continuation + user2
    for (let i = 1; i < turnRunner.submittedTurns.length; i += 1) {
      assert.ok(
        turnRunner.submittedTurns[i].startedAtOrder > turnRunner.submittedTurns[i - 1].finishedAtOrder,
        'turns must execute strictly sequentially without overlap',
      );
    }
  } finally {
    h.close();
  }
});

test('Gate C5 (Ambiguous dispatch): Transport error after dispatch marks operation reconcile_required and never double-submits', async () => {
  const turnRunner = new MockFaultTurnRunner();
  const h = createHarness(turnRunner);
  try {
    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-reconcile',
      workspaceId: 'ws-1',
      missionId: 'mission-reconcile',
      cwd: '/repo',
      prompt: 'Start reconcile test',
      engine: 'v4_thread',
    });

    const child = await h.coordinator.delegateTask('coord-reconcile', {
      role: 'builder',
      name: 'Builder-R',
      instruction: 'Work',
    });
    h.coordinator.registerContinuationBarrier('coord-reconcile', {
      barrierId: 'bar-reconcile',
      childAttemptIds: [child.attemptId],
    });

    let continuationSubmitAttempts = 0;
    turnRunner.onSubmitTurn = async (input) => {
      if (input.kind === 'continuation') {
        continuationSubmitAttempts += 1;
        throw new Error('ECONNRESET: app-server socket dropped after turn/start with Bearer sk-secret-123456789012');
      }
    };

    h.coordinator.notifyChildAttemptTerminal({
      workerRunId: child.workerRun.id,
      attemptId: child.attemptId,
      status: 'completed',
      resultSummary: 'Child finished',
    });

    await h.coordinator.drainThread('coord-reconcile');

    assert.equal(continuationSubmitAttempts, 1, 'must NOT blindly retry/double-submit after ambiguous dispatch failure');
    const ops = h.executionStore.listContinuationOperationsByThread('coord-reconcile');
    assert.equal(ops.length, 1);
    assert.equal(ops[0].status, 'reconcile_required');
    assert.ok(ops[0].error);
    assert.equal(ops[0].error!.includes('sk-secret-123456789012'), false, 'error persisted on reconcile_required is redacted');
  } finally {
    h.close();
  }
});

test('Gate C6 (Cancellation fence): Thread cancel bumps generation, cancels pending ops, and fences late child completions', async () => {
  const turnRunner = new MockFaultTurnRunner();
  const h = createHarness(turnRunner);
  try {
    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-cancel',
      workspaceId: 'ws-1',
      missionId: 'mission-cancel',
      cwd: '/repo',
      prompt: 'Start cancel test',
      engine: 'v4_thread',
    });

    const child = await h.coordinator.delegateTask('coord-cancel', {
      role: 'builder',
      name: 'Builder-C',
      instruction: 'Long build',
    });
    h.coordinator.registerContinuationBarrier('coord-cancel', {
      barrierId: 'bar-cancel',
      childAttemptIds: [child.attemptId],
    });

    const cancelRes = await h.coordinator.cancelThread('coord-cancel', 'User stopped mission');
    assert.equal(cancelRes.thread?.status, 'cancelled');
    assert.equal(cancelRes.thread?.generation, 2);
    assert.equal(cancelRes.cancelledBarriers, 1);
    assert.equal(turnRunner.cancelledThreads.includes('coord-cancel'), true);

    // Late child completion arrives after thread cancellation.
    const late = h.coordinator.notifyChildAttemptTerminal({
      workerRunId: child.workerRun.id,
      attemptId: child.attemptId,
      status: 'completed',
      resultSummary: 'Late child finished after cancel',
    });
    assert.equal(late.fenced, true);
    assert.equal(late.triggeredOperations.length, 0);

    await h.coordinator.drainThread('coord-cancel');
    assert.equal(turnRunner.submittedTurns.filter((t) => t.kind === 'continuation').length, 0);
    assert.equal(h.executionStore.getContinuationBarrier('bar-cancel')?.status, 'cancelled');
  } finally {
    h.close();
  }
});

test('Gate C7 (SEC-01 & SEC-03): Enforces coordinator read-only ceiling and redacts Bearer tokens in continuation summaries & board updates', async () => {
  const h = createHarness();
  try {
    await assert.rejects(
      () =>
        h.coordinator.startCoordinatorThread({
          threadId: 'coord-sec-bad',
          workspaceId: 'ws-1',
          missionId: 'mission-sec',
          cwd: '/repo',
          prompt: 'Attempt escalation',
          engine: 'v4_thread',
          accessMode: 'workspace-write',
        }),
      (err: any) => err?.status === 403,
    );

    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-sec',
      workspaceId: 'ws-1',
      missionId: 'mission-sec',
      cwd: '/repo',
      prompt: 'Inspect securely',
      engine: 'v4_thread',
    });

    const snap = h.executionStore.getLatestPolicySnapshot('coord-sec');
    assert.equal(snap?.canonicalRole, 'orchestrator');
    assert.equal(snap?.effectiveMode, 'read_only');

    await assert.rejects(
      () =>
        h.coordinator.delegateTask('coord-sec', {
          role: 'researcher',
          name: 'Bad-Researcher',
          instruction: 'Try writing',
          accessMode: 'workspace-write',
        }),
      (err: any) => err?.status === 403,
    );

    const researcher = await h.coordinator.delegateTask('coord-sec', {
      role: 'researcher',
      name: 'Safe-Researcher',
      instruction: 'Read logs',
    });
    assert.equal(researcher.accessMode, 'read-only');

    h.coordinator.registerContinuationBarrier('coord-sec', {
      barrierId: 'bar-sec',
      childAttemptIds: [researcher.attemptId],
    });

    h.coordinator.notifyChildAttemptTerminal({
      workerRunId: researcher.workerRun.id,
      attemptId: researcher.attemptId,
      status: 'completed',
      resultSummary: 'Found header Authorization: Bearer super-secret-jwt-token-999 and sk-live-abcdef1234567890',
      error: 'Bearer leaked-error-token-888',
    });

    await h.coordinator.drainThread('coord-sec');

    const contTurn = h.turnRunner.submittedTurns.find((t) => t.kind === 'continuation');
    assert.ok(contTurn);
    assert.equal(contTurn.prompt.includes('super-secret-jwt-token-999'), false);
    assert.equal(contTurn.prompt.includes('sk-live-abcdef1234567890'), false);
    assert.equal(contTurn.prompt.includes('leaked-error-token-888'), false);
    assert.match(contTurn.prompt, /\[REDACTED/);

    const board = h.coordinator.planBoardUpdate('coord-sec', {
      items: [{ id: 'b1', title: 'Audit Bearer secret-board-token-xyz', summary: 'token=ghp_1234567890abcdef' }],
      summary: 'Board Bearer summary-secret-token-777',
    });
    const serializedBoard = JSON.stringify(board);
    assert.equal(serializedBoard.includes('secret-board-token-xyz'), false);
    assert.equal(serializedBoard.includes('ghp_1234567890abcdef'), false);
    assert.equal(serializedBoard.includes('summary-secret-token-777'), false);
  } finally {
    h.close();
  }
});

interface FakeChildHandle {
  child: any;
  killedCount: number;
  receivedRpc: Array<Record<string, any>>;
  sendJson: (msg: Record<string, unknown>) => void;
}

function createFakeSpawnImpl(
  onRpc: (msg: Record<string, any>, handle: FakeChildHandle) => void,
) {
  const spawned: FakeChildHandle[] = [];
  const spawnImpl = (() => {
    const child = new EventEmitter() as any;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.pid = 0; // Avoid real OS taskkill in unit test

    const handle: FakeChildHandle = {
      child,
      killedCount: 0,
      receivedRpc: [],
      sendJson(msg) {
        child.stdout.write(`${JSON.stringify(msg)}\n`);
      },
    };

    child.kill = (sig?: string) => {
      handle.killedCount += 1;
      child.killed = true;
      child.signalCode = sig || 'SIGKILL';
      queueMicrotask(() => {
        child.emit('exit', null, child.signalCode);
        child.emit('close', null, child.signalCode);
      });
      return true;
    };

    let buf = '';
    child.stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      while (true) {
        const idx = buf.indexOf('\n');
        if (idx < 0) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        handle.receivedRpc.push(msg);
        onRpc(msg, handle);
      }
    });

    spawned.push(handle);
    return child;
  }) as any;

  return { spawnImpl, spawned };
}

test('P0-03: Rejects incompatible coordinatorThreadId reuse before DB mutation, revokes old grant & closes old provider session on replacement', async () => {
  const grants = new ControlPlaneGrantRegistry();
  const h = createHarness(new MockFaultTurnRunner(), { grants });
  try {
    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-bind-1',
      workspaceId: 'ws-1',
      missionId: 'mission-1',
      cwd: '/repo-1',
      prompt: 'Gen 1 start',
    });
    const firstToken = h.turnRunner.startedThreads[0]?.controlPlaneToken;
    assert.ok(firstToken);
    assert.ok(grants.authorize(`Bearer ${firstToken}`));

    // Incompatible missionId reuse rejected with 409 BEFORE any DB mutation
    await assert.rejects(
      () =>
        h.coordinator.startCoordinatorThread({
          threadId: 'coord-bind-1',
          workspaceId: 'ws-1',
          missionId: 'mission-other',
          cwd: '/repo-1',
          prompt: 'Cross-mission hijack',
        }),
      (err: any) => err?.status === 409,
    );
    const afterRejected = h.executionStore.getExecutionThread('coord-bind-1');
    assert.equal(afterRejected?.missionId, 'mission-1');
    assert.equal(afterRejected?.generation, 1);

    // Incompatible workspaceId reuse rejected with 409
    await assert.rejects(
      () =>
        h.coordinator.startCoordinatorThread({
          threadId: 'coord-bind-1',
          workspaceId: 'ws-other',
          missionId: 'mission-1',
          cwd: '/repo-1',
          prompt: 'Cross-workspace hijack',
        }),
      (err: any) => err?.status === 409,
    );

    // Compatible restart bumps generation, revokes old grant, and closes previous provider session first
    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-bind-1',
      workspaceId: 'ws-1',
      missionId: 'mission-1',
      cwd: '/repo-1',
      prompt: 'Gen 2 restart',
    });
    assert.equal(grants.authorize(`Bearer ${firstToken}`), null, 'previous grant must be revoked');
    assert.equal(h.turnRunner.closedThreads.includes('coord-bind-1'), true, 'previous provider session must be closed');
    assert.equal(h.executionStore.getExecutionThread('coord-bind-1')?.generation, 2);
  } finally {
    h.close();
  }
});

test('P0-03: CodexAppServerTurnRunner enforces full immutable binding on startThread reuse and submitTurn', async () => {
  let threadCounter = 0;
  const { spawnImpl, spawned } = createFakeSpawnImpl((msg, handle) => {
    if (msg.method === 'initialize') {
      handle.sendJson({ id: msg.id, result: {} });
    } else if (msg.method === 'thread/start') {
      threadCounter += 1;
      handle.sendJson({ id: msg.id, result: { thread: { id: `prov-thread-${threadCounter}` } } });
    }
  });

  const runner = new CodexAppServerTurnRunner({ spawnImpl });
  try {
    const first = await runner.startThread({
      coordinatorThreadId: 'coord-runner-1',
      workspaceId: 'ws-1',
      missionId: 'mission-1',
      cwd: '/repo',
      runtimeType: 'codex',
      transport: 'persistent-rpc',
      accessMode: 'read-only',
      permissionMode: 'read_only',
      generation: 1,
      policyFingerprint: 'fp-1',
      controlPlaneToken: 'tok-1',
    });
    assert.equal(first.providerThreadId, 'prov-thread-1');
    assert.equal(spawned.length, 1);

    // Identical binding reuses live session
    const reused = await runner.startThread({
      coordinatorThreadId: 'coord-runner-1',
      workspaceId: 'ws-1',
      missionId: 'mission-1',
      cwd: '/repo',
      runtimeType: 'codex',
      transport: 'persistent-rpc',
      accessMode: 'read-only',
      permissionMode: 'read_only',
      generation: 1,
      policyFingerprint: 'fp-1',
      controlPlaneToken: 'tok-1',
    });
    assert.equal(reused.providerThreadId, 'prov-thread-1');
    assert.equal(spawned.length, 1);

    // Different generation/grant terminates old session and spawns fresh
    const second = await runner.startThread({
      coordinatorThreadId: 'coord-runner-1',
      workspaceId: 'ws-1',
      missionId: 'mission-1',
      cwd: '/repo',
      runtimeType: 'codex',
      transport: 'persistent-rpc',
      accessMode: 'read-only',
      permissionMode: 'read_only',
      generation: 2,
      policyFingerprint: 'fp-1',
      controlPlaneToken: 'tok-2',
    });
    assert.equal(second.providerThreadId, 'prov-thread-2');
    assert.equal(spawned.length, 2);
    assert.equal(spawned[0].killedCount >= 1, true);

    // Mismatched missionId/generation/providerThreadId on submitTurn fails with 409
    await assert.rejects(
      () =>
        runner.submitTurn({
          coordinatorThreadId: 'coord-runner-1',
          providerThreadId: 'prov-thread-2',
          missionId: 'mission-wrong',
          generation: 2,
          kind: 'user',
          prompt: 'hello',
        }),
      (err: any) => err?.status === 409,
    );
    await assert.rejects(
      () =>
        runner.submitTurn({
          coordinatorThreadId: 'coord-runner-1',
          providerThreadId: 'prov-thread-2',
          missionId: 'mission-1',
          generation: 1,
          kind: 'user',
          prompt: 'hello',
        }),
      (err: any) => err?.status === 409,
    );
  } finally {
    await runner.closeThread({ coordinatorThreadId: 'coord-runner-1' });
  }
});

test('P1-02: delegateTask fails closed (503) when spawnChildWorker is not configured and configureProductionRuntime wires runtime callbacks', async () => {
  const h = createHarness(new MockFaultTurnRunner(), { omitSpawnChildWorker: true });
  try {
    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-p102',
      workspaceId: 'ws-1',
      missionId: 'mission-p102',
      cwd: '/repo',
      prompt: 'Start without spawner',
    });

    await assert.rejects(
      () =>
        h.coordinator.delegateTask('coord-p102', {
          role: 'builder',
          name: 'Builder-NoSpawner',
          instruction: 'Should fail closed',
        }),
      (err: any) => err?.status === 503 && /not configured/i.test(err?.message || ''),
    );
    assert.equal(h.executionStore.listWorkerRunsByParent('coord-p102').length, 0);

    // Wire production runtime after construction
    const grants = new ControlPlaneGrantRegistry();
    h.coordinator.configureProductionRuntime({
      grants,
      controlPlaneEndpoint: 'http://127.0.0.1:40123',
      controlPlaneBridgeScriptPath: '/tmp/bridge.mjs',
      spawnChildWorker: async (input) => ({
        workerRunId: `wr-wired-${input.attemptId}`,
        status: 'running',
      }),
    });

    const delegated = await h.coordinator.delegateTask('coord-p102', {
      role: 'researcher',
      name: 'Wired-Researcher',
      instruction: 'Now wired',
    });
    assert.equal(delegated.workerRun.id, `wr-wired-${delegated.attemptId}`);
  } finally {
    h.close();
  }
});

test('P1-03: Composite terminal summary keys, workerRunId ownership checks, and fail-closed missing dependency lookup', async () => {
  const h = createHarness();
  try {
    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-iso-a',
      workspaceId: 'ws-1',
      missionId: 'mission-iso-a',
      cwd: '/repo',
      prompt: 'Thread A',
    });
    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-iso-b',
      workspaceId: 'ws-1',
      missionId: 'mission-iso-b',
      cwd: '/repo',
      prompt: 'Thread B',
    });

    const childA = await h.coordinator.delegateTask('coord-iso-a', {
      role: 'researcher',
      name: 'Scout-A',
      instruction: 'Check A',
      attemptId: 'shared-att-id',
    });
    const childB = await h.coordinator.delegateTask('coord-iso-b', {
      role: 'researcher',
      name: 'Scout-B',
      instruction: 'Check B',
      attemptId: 'shared-att-id',
    });

    // Reject workerRunId mismatch against attemptId / coordinatorThreadId / missionId
    assert.throws(
      () =>
        h.coordinator.notifyChildAttemptTerminal({
          workerRunId: childA.workerRun.id,
          attemptId: 'wrong-attempt-id',
          status: 'completed',
          resultSummary: 'Should reject',
        }),
      (err: any) => err?.status === 403,
    );
    assert.throws(
      () =>
        h.coordinator.notifyChildAttemptTerminal({
          workerRunId: childA.workerRun.id,
          attemptId: childA.attemptId,
          coordinatorThreadId: 'coord-iso-b',
          status: 'completed',
        }),
      (err: any) => err?.status === 403,
    );

    h.coordinator.registerContinuationBarrier('coord-iso-a', {
      barrierId: 'bar-iso-a',
      childAttemptIds: [childA.attemptId],
    });
    h.coordinator.registerContinuationBarrier('coord-iso-b', {
      barrierId: 'bar-iso-b',
      childAttemptIds: [childB.attemptId],
    });

    // Complete B first with secret-free distinct summary, then A with distinct summary
    h.coordinator.notifyChildAttemptTerminal({
      workerRunId: childB.workerRun.id,
      attemptId: childB.attemptId,
      status: 'completed',
      resultSummary: 'ONLY_FOR_MISSION_B_SUMMARY',
    });
    h.coordinator.notifyChildAttemptTerminal({
      workerRunId: childA.workerRun.id,
      attemptId: childA.attemptId,
      status: 'completed',
      resultSummary: 'ONLY_FOR_MISSION_A_SUMMARY',
    });

    await h.coordinator.drainThread('coord-iso-a');
    await h.coordinator.drainThread('coord-iso-b');

    const contA = h.turnRunner.submittedTurns.find((t) => t.coordinatorThreadId === 'coord-iso-a' && t.kind === 'continuation');
    const contB = h.turnRunner.submittedTurns.find((t) => t.coordinatorThreadId === 'coord-iso-b' && t.kind === 'continuation');
    assert.ok(contA && contB);
    assert.match(contA.prompt, /ONLY_FOR_MISSION_A_SUMMARY/);
    assert.equal(contA.prompt.includes('ONLY_FOR_MISSION_B_SUMMARY'), false);
    assert.match(contB.prompt, /ONLY_FOR_MISSION_B_SUMMARY/);
    assert.equal(contB.prompt.includes('ONLY_FOR_MISSION_A_SUMMARY'), false);

    // Missing continuation_dependencies rows must transition operation to reconcile_required (NEVER broaden to all workers)
    const extraWorker = await h.coordinator.delegateTask('coord-iso-a', {
      role: 'builder',
      name: 'Extra-Terminal-Worker',
      instruction: 'Unrelated work',
    });
    h.coordinator.notifyChildAttemptTerminal({
      workerRunId: extraWorker.workerRun.id,
      attemptId: extraWorker.attemptId,
      status: 'completed',
      resultSummary: 'UNRELATED_WORKER_SUMMARY',
    });
    const orphanChild = await h.coordinator.delegateTask('coord-iso-a', {
      role: 'qa',
      name: 'Orphan-Barrier-Worker',
      instruction: 'Wait',
    });
    const regMissingDeps = h.coordinator.registerContinuationBarrier('coord-iso-a', {
      barrierId: 'bar-missing-deps',
      childAttemptIds: [orphanChild.attemptId],
    });
    // Simulate corrupted/missing dependency rows before terminal notification
    h.sqlite.prepare('DELETE FROM continuation_dependencies WHERE barrier_id = ?').run('bar-missing-deps');
    h.sqlite.prepare("UPDATE continuation_barriers SET status = 'ready' WHERE id = ?").run('bar-missing-deps');
    h.sqlite
      .prepare(`INSERT INTO continuation_operations (id, barrier_id, coordinator_thread_id, generation, status, created_at, updated_at)
        VALUES ('op-missing-deps', 'bar-missing-deps', 'coord-iso-a', 1, 'queued', ?, ?)`)
      .run(new Date().toISOString(), new Date().toISOString());
    h.coordinator.scheduleBarrierContinuation({
      ...regMissingDeps,
      operation: h.executionStore.getContinuationOperation('op-missing-deps'),
    });
    await h.coordinator.drainThread('coord-iso-a');

    const opMissingDeps = h.executionStore.getContinuationOperation('op-missing-deps');
    assert.equal(opMissingDeps?.status, 'reconcile_required');
    assert.equal(
      h.turnRunner.submittedTurns.some((t) => t.operationId === 'op-missing-deps'),
      false,
      'must never submit continuation turn when dependency rows are missing',
    );
  } finally {
    h.close();
  }
});

test('P1-04 + P1-09 + P2-01: CodexAppServerTurnRunner correlates turn/thread IDs, quarantines on timeout/missing ID, cleans up startup failure, and bounds output buffer', async () => {
  // 1. P1-09: Init RPC failure cleans up spawned child immediately
  {
    const { spawnImpl, spawned } = createFakeSpawnImpl((msg, handle) => {
      if (msg.method === 'initialize') {
        handle.sendJson({ id: msg.id, error: { message: 'init boom' } });
      }
    });
    const runner = new CodexAppServerTurnRunner({ spawnImpl });
    await assert.rejects(
      () =>
        runner.startThread({
          coordinatorThreadId: 'coord-init-fail',
          workspaceId: 'ws-1',
          missionId: 'm-1',
          cwd: '/repo',
          runtimeType: 'codex',
          transport: 'persistent-rpc',
          accessMode: 'read-only',
          permissionMode: 'read_only',
        }),
      /init boom/,
    );
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].killedCount >= 1, true, 'child process must be terminated on initialize failure');
  }

  // 2. P1-04: Ignores mismatched threadId/turnId notifications and completes only on authoritative match
  {
    let turnAckCount = 0;
    const { spawnImpl, spawned } = createFakeSpawnImpl((msg, handle) => {
      if (msg.method === 'initialize') {
        handle.sendJson({ id: msg.id, result: {} });
      } else if (msg.method === 'thread/start') {
        handle.sendJson({ id: msg.id, result: { thread: { id: 'prov-auth-1' } } });
      } else if (msg.method === 'turn/start') {
        turnAckCount += 1;
        const turnId = `turn-auth-${turnAckCount}`;
        handle.sendJson({ id: msg.id, result: { threadId: 'prov-auth-1', turn: { id: turnId } } });
        queueMicrotask(() => {
          // Foreign thread & foreign turn & missing turnId notifications must all be ignored
          handle.sendJson({ method: 'turn/completed', params: { threadId: 'prov-other', turn: { id: turnId, status: 'completed' } } });
          handle.sendJson({ method: 'turn/completed', params: { threadId: 'prov-auth-1', turn: { id: 'turn-stale', status: 'completed' } } });
          handle.sendJson({ method: 'turn/completed', params: { threadId: 'prov-auth-1', status: 'completed' } });
          // Authoritative delta + completion
          handle.sendJson({ method: 'item/agentMessage/delta', params: { threadId: 'prov-auth-1', turnId, delta: 'verified-answer' } });
          handle.sendJson({ method: 'turn/completed', params: { threadId: 'prov-auth-1', turn: { id: turnId, status: 'completed' } } });
        });
      }
    });

    const runner = new CodexAppServerTurnRunner({ spawnImpl, turnCompletionTimeoutMs: 2_000 });
    await runner.startThread({
      coordinatorThreadId: 'coord-corr',
      workspaceId: 'ws-1',
      missionId: 'm-1',
      cwd: '/repo',
      runtimeType: 'codex',
      transport: 'persistent-rpc',
      accessMode: 'read-only',
      permissionMode: 'read_only',
      generation: 1,
    });
    const res = await runner.submitTurn({
      coordinatorThreadId: 'coord-corr',
      providerThreadId: 'prov-auth-1',
      missionId: 'm-1',
      generation: 1,
      kind: 'user',
      prompt: 'hi',
    });
    assert.equal(res.providerTurnId, 'turn-auth-1');
    assert.equal(res.finalMessage, 'verified-answer');
    assert.equal(spawned[0].killedCount, 0);
    await runner.closeThread({ coordinatorThreadId: 'coord-corr' });
  }

  // 3. P1-04: Completion deadline timeout quarantines session, kills child, and rejects subsequent submitTurn
  {
    const { spawnImpl, spawned } = createFakeSpawnImpl((msg, handle) => {
      if (msg.method === 'initialize') {
        handle.sendJson({ id: msg.id, result: {} });
      } else if (msg.method === 'thread/start') {
        handle.sendJson({ id: msg.id, result: { thread: { id: 'prov-timeout-1' } } });
      } else if (msg.method === 'turn/start') {
        handle.sendJson({ id: msg.id, result: { threadId: 'prov-timeout-1', turn: { id: 'turn-hang-1' } } });
        // Never sends turn/completed
      }
    });
    const runner = new CodexAppServerTurnRunner({ spawnImpl, turnCompletionTimeoutMs: 40 });
    await runner.startThread({
      coordinatorThreadId: 'coord-q',
      workspaceId: 'ws-1',
      missionId: 'm-q',
      cwd: '/repo',
      runtimeType: 'codex',
      transport: 'persistent-rpc',
      accessMode: 'read-only',
      permissionMode: 'read_only',
      generation: 1,
    });
    await assert.rejects(
      () =>
        runner.submitTurn({
          coordinatorThreadId: 'coord-q',
          providerThreadId: 'prov-timeout-1',
          missionId: 'm-q',
          generation: 1,
          kind: 'user',
          prompt: 'hang',
        }),
      (err: any) => err?.code === 'TURN_COMPLETION_TIMEOUT',
    );
    assert.equal(spawned[0].killedCount >= 1, true);
    await assert.rejects(
      () =>
        runner.submitTurn({
          coordinatorThreadId: 'coord-q',
          providerThreadId: 'prov-timeout-1',
          missionId: 'm-q',
          generation: 1,
          kind: 'user',
          prompt: 'after quarantine',
        }),
      (err: any) => err?.code === 'SESSION_QUARANTINED',
    );
    await runner.closeThread({ coordinatorThreadId: 'coord-q' });
  }

  // 4. P2-01: Bounded aggregate turn output buffer
  {
    assert.equal(MAX_TURN_OUTPUT_BYTES, 512 * 1024);
    const { spawnImpl } = createFakeSpawnImpl((msg, handle) => {
      if (msg.method === 'initialize') {
        handle.sendJson({ id: msg.id, result: {} });
      } else if (msg.method === 'thread/start') {
        handle.sendJson({ id: msg.id, result: { thread: { id: 'prov-buf-1' } } });
      } else if (msg.method === 'turn/start') {
        handle.sendJson({ id: msg.id, result: { threadId: 'prov-buf-1', turn: { id: 'turn-buf-1' } } });
        queueMicrotask(() => {
          for (let i = 0; i < 20; i += 1) {
            handle.sendJson({
              method: 'item/agentMessage/delta',
              params: { threadId: 'prov-buf-1', turnId: 'turn-buf-1', delta: 'A'.repeat(64) },
            });
          }
          handle.sendJson({
            method: 'turn/completed',
            params: { threadId: 'prov-buf-1', turn: { id: 'turn-buf-1', status: 'completed' } },
          });
        });
      }
    });
    const runner = new CodexAppServerTurnRunner({ spawnImpl, maxTurnOutputBytes: 256 });
    await runner.startThread({
      coordinatorThreadId: 'coord-buf',
      workspaceId: 'ws-1',
      missionId: 'm-buf',
      cwd: '/repo',
      runtimeType: 'codex',
      transport: 'persistent-rpc',
      accessMode: 'read-only',
      permissionMode: 'read_only',
      generation: 1,
    });
    const res = await runner.submitTurn({
      coordinatorThreadId: 'coord-buf',
      providerThreadId: 'prov-buf-1',
      missionId: 'm-buf',
      generation: 1,
      kind: 'user',
      prompt: 'stream',
    });
    assert.ok(res.finalMessage);
    assert.match(res.finalMessage!, /\.\.\.\[TRUNCATED\]$/);
    assert.ok(Buffer.byteLength(res.finalMessage!, 'utf8') <= 256 + 32);
    await runner.closeThread({ coordinatorThreadId: 'coord-buf' });
  }
});

test('P2-05: Continuation scheduler handles pre-dispatch failures without unhandledRejection', async () => {
  const h = createHarness();
  let unhandledCount = 0;
  const onUnhandled = () => {
    unhandledCount += 1;
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    await h.coordinator.startCoordinatorThread({
      threadId: 'coord-p205',
      workspaceId: 'ws-1',
      missionId: 'mission-p205',
      cwd: '/repo',
      prompt: 'Init',
    });
    const child = await h.coordinator.delegateTask('coord-p205', {
      role: 'researcher',
      name: 'Scout',
      instruction: 'Check',
    });
    const reg = h.coordinator.registerContinuationBarrier('coord-p205', {
      barrierId: 'bar-p205',
      childAttemptIds: [child.attemptId],
    });
    assert.ok(reg.barrier.id);

    // Force a pre-dispatch failure inside pumpContinuationOperation before its inner try/catch
    const origClaim = h.executionStore.claimContinuationOperation.bind(h.executionStore);
    h.executionStore.claimContinuationOperation = () => {
      throw new Error('Pre-dispatch SQLite failure with Bearer pre-dispatch-secret-999');
    };
    try {
      h.coordinator.notifyChildAttemptTerminal({
        workerRunId: child.workerRun.id,
        attemptId: child.attemptId,
        status: 'completed',
      });

      await h.coordinator.drainThread('coord-p205');
      await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      h.executionStore.claimContinuationOperation = origClaim;
    }

    assert.equal(unhandledCount, 0);
    const ops = h.executionStore.listContinuationOperationsByThread('coord-p205');
    assert.equal(ops.length, 1);
    assert.equal(ops[0].status, 'reconcile_required');
    assert.equal(ops[0].error?.includes('pre-dispatch-secret-999'), false);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    h.close();
  }
});

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  MOBILE_V1_CAPABILITIES,
  RemoteHost,
  createPairing,
  utf8ByteLength,
  type MobileEffectivePermissionV1,
  type MobileMarkdownPreviewResponse,
  type MobileThreadActivityV1,
  type MobileWorkerApprovalDecisionResultV1,
  type MobileWorkerApprovalsV1,
  type MobileWorkersSummaryV1,
  type SocketLike,
} from '@atris-agent-code/remote';
import type { ManualAgent } from '@/stores/manual-store';
import {
  handleManualMobileRpc,
  MANUAL_MUTATING_METHODS,
  mapSwarmWorkers,
  type ManualRpcDeps,
} from './mobile-rpc-manual';
import { handleOrchestratorMobileRpc, type OrchestratorRpcDeps } from './mobile-rpc-orchestrator';

const required = (value: unknown): string => {
  if (typeof value !== 'string' || !value || value.length > 200) {
    throw new Error('Invalid identifier');
  }
  return value;
};

const sampleAgent: ManualAgent = {
  id: 'agent-1',
  conversationId: 'conv-1',
  name: 'Builder',
  catalogId: 'cat-1',
  runtimeType: 'codex',
  model: 'gpt-5',
  accountProfileId: 'acc-1',
  providerSessionId: 'prov-1',
  cwd: 'D:/repo',
  createdAt: '2026-12-16T00:00:00Z',
};

test('MANUAL_MUTATING_METHODS registers decideWorkerApprovalV1 and preserves existing mutating methods', () => {
  for (const existing of ['steerInbox', 'cancelInbox', 'resolveChange'] as const) {
    assert.ok(MANUAL_MUTATING_METHODS.includes(existing));
  }
  assert.ok(MANUAL_MUTATING_METHODS.includes('decideWorkerApprovalV1'));
});

test('threadActivityV1 (manual) enforces workspace ownership, strips raw args/prompts/env/Bearer, and budgets payload', async () => {
  const deps: ManualRpcDeps = {
    required,
    findAgent: async id => {
      if (id !== 'agent-1') throw new Error('Agent no longer exists.');
      return { agent: sampleAgent, workspaceId: 'ws-1' };
    },
    apiRequest: async <T>(path: string): Promise<T> => {
      assert.equal(path, '/manual/agents/agent-1/messages?view=chat');
      return {
        messages: [
          {
            id: 'msg-user',
            role: 'user',
            text: 'RAW_USER_PROMPT_SECRET with Bearer user-secret-token and API_KEY=sk-user1234567890',
            timestamp: '2026-12-16T10:00:00Z',
          },
          {
            id: 'msg-assist',
            role: 'assistant',
            text: 'RAW_ASSISTANT_TEXT',
            turnId: 'turn-1',
            timestamp: '2026-12-16T10:00:05Z',
            tools: [
              {
                id: 'tool-1',
                name: 'run_command',
                toolKind: 'command',
                labelKey: 'tool.command',
                labelParams: {
                  target: 'test-suite',
                  args: 'MUST_BE_STRIPPED',
                  env: 'MUST_BE_STRIPPED',
                  token: 'secret_param_tok',
                },
                target: 'Bearer target-secret-tok',
                summary: 'Run tests with Authorization: Bearer top-secret-bearer-123 and api_key=sk-proj1234567890',
                detail: 'RAW_DETAIL_SECRET_ENV=abc',
                output: 'RAW_OUTPUT_SECRET',
                args: { command: 'curl -H "Authorization: Bearer raw-arg-tok"', env: { SECRET_ENV: 'xyz' } },
                prompt: 'RAW_TOOL_PROMPT',
                status: 'completed',
                startedAt: '2026-12-16T10:00:05Z',
                finishedAt: '2026-12-16T10:00:08Z',
              },
              {
                id: 'tool-2',
                name: 'edit_file',
                toolKind: 'edit',
                labelKey: 'tool.edit',
                labelParams: { target: 'app.ts', mode: 'edit' },
                target: 'app.ts',
                summary: 'Edited app.ts',
                status: 'failed',
              },
            ],
          },
        ],
      } as T;
    },
  };

  await assert.rejects(
    () => handleManualMobileRpc('threadActivityV1', { scope: 'manual', workspaceId: 'ws-wrong', agentId: 'agent-1' }, deps),
    /workspace/,
  );

  await assert.rejects(
    () => handleManualMobileRpc('threadActivityV1', { scope: 'planning', workspaceId: 'ws-1', agentId: 'agent-1' }, deps),
    /Invalid scope/,
  );

  const res = await handleManualMobileRpc('threadActivityV1', {
    scope: 'manual',
    workspaceId: 'ws-1',
    agentId: 'agent-1',
  }, deps);
  assert.equal(res.handled, true);

  const payload = (res as { result: MobileThreadActivityV1 }).result;
  assert.equal(payload.scope, 'manual');
  assert.equal(payload.targetId, 'agent-1');
  assert.equal(payload.items.length, 2);

  const serialized = JSON.stringify(payload);
  for (const forbidden of [
    'RAW_USER_PROMPT_SECRET',
    'user-secret-token',
    'sk-user1234567890',
    'RAW_ASSISTANT_TEXT',
    'MUST_BE_STRIPPED',
    'secret_param_tok',
    'target-secret-tok',
    'top-secret-bearer-123',
    'sk-proj1234567890',
    'RAW_DETAIL_SECRET_ENV',
    'RAW_OUTPUT_SECRET',
    'raw-arg-tok',
    'SECRET_ENV',
    'RAW_TOOL_PROMPT',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `Forbidden secret/raw field leaked: ${forbidden}`);
  }

  const first = payload.items[0];
  assert.deepEqual(Object.keys(first).sort(), [
    'completedAt',
    'id',
    'kind',
    'labelKey',
    'labelParams',
    'publicDetail',
    'sequence',
    'startedAt',
    'status',
    'target',
    'turnId',
  ]);
  assert.equal(first.kind, 'command');
  assert.equal(first.status, 'completed');
  assert.ok(first.publicDetail?.includes('Bearer [REDACTED]'));
  assert.equal(payload.items[1].status, 'failed');

  // Limit truncation test
  const limitedRes = await handleManualMobileRpc('threadActivityV1', {
    scope: 'manual',
    workspaceId: 'ws-1',
    agentId: 'agent-1',
    limit: 1,
  }, deps);
  const limited = (limitedRes as { result: MobileThreadActivityV1 }).result;
  assert.equal(limited.items.length, 1);
  assert.equal(limited.items[0].id, 'tool-2');
  assert.equal(limited.truncated, true);
});

test('threadActivityV1 (manual) caps large payloads via budgetJsonArray', async () => {
  const deps: ManualRpcDeps = {
    required,
    findAgent: async () => ({ agent: sampleAgent, workspaceId: 'ws-1' }),
    apiRequest: async <T>(): Promise<T> => ({
      messages: [
        {
          id: 'm-bulk',
          role: 'assistant',
          text: 'bulk',
          tools: Array.from({ length: 1_500 }, (_, idx) => ({
            id: `tool-${idx}`,
            name: 'read_file',
            toolKind: 'read',
            labelKey: 'tool.read',
            target: `file-${idx}-${'a'.repeat(100)}.ts`,
            summary: `Read file-${idx} ${'x'.repeat(180)}`,
            status: 'completed',
          })),
        },
      ],
    }) as T,
  };

  const res = await handleManualMobileRpc('threadActivityV1', {
    scope: 'manual',
    workspaceId: 'ws-1',
    agentId: 'agent-1',
    limit: 200,
  }, deps);
  const payload = (res as { result: MobileThreadActivityV1 }).result;
  assert.equal(payload.truncated, true);
  assert.ok(utf8ByteLength(JSON.stringify(payload)) <= 200_000);
});

test('threadActivityV1 & workersSummaryV1 (mission) enforce workspace ownership and project clean DTOs', async () => {
  const deps: OrchestratorRpcDeps = {
    required,
    apiRequest: async <T>(path: string): Promise<T> => {
      if (path === '/missions/mission-1/graph') {
        return {
          mission: { id: 'mission-1', workspaceId: 'ws-1', title: 'Build', status: 'running' },
          agents: [
            {
              id: 'ag-1',
              displayName: 'Builder Alpha',
              role: 'builder',
              status: 'running',
              runtimeAdapterId: 'codex',
              modelCatalogId: 'gpt-6.3-astra',
              reasoningLevel: 'high',
              worktreeId: 'wt-1',
              cleanedUp: false,
            },
            {
              id: 'ag-2',
              displayName: 'Reviewer',
              role: 'reviewer',
              status: 'failed',
              runtimeType: 'claude_code',
              modelDisplayName: 'Claude Code · Claude Opus 4.6',
              origin: 'native',
              authority: 'observed',
              cleanedUp: true,
              statusMessage: 'Failed with Bearer secret_err_tok',
            },
          ],
          timeline: [
            {
              id: 'ev-1',
              type: 'tool_call_completed',
              toolKind: 'command',
              labelKey: 'tool.command',
              summary: 'Ran tests with Bearer mission-secret-tok',
              args: { cmd: 'RAW_CMD' },
              prompt: 'RAW_MISSION_PROMPT',
              status: 'completed',
              timestamp: '2026-12-16T10:00:00Z',
            },
          ],
        } as T;
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  };

  // scope='manual' yields handled: false in orchestrator handler
  assert.deepEqual(
    await handleOrchestratorMobileRpc('threadActivityV1', { scope: 'manual', workspaceId: 'ws-1', agentId: 'a-1' }, deps),
    { handled: false },
  );
  assert.deepEqual(
    await handleOrchestratorMobileRpc('workersSummaryV1', { scope: 'manual', workspaceId: 'ws-1', agentId: 'a-1' }, deps),
    { handled: false },
  );

  // Workspace guard
  await assert.rejects(
    () => handleOrchestratorMobileRpc('threadActivityV1', { scope: 'mission', workspaceId: 'ws-other', missionId: 'mission-1' }, deps),
    /workspace/,
  );
  await assert.rejects(
    () => handleOrchestratorMobileRpc('workersSummaryV1', { scope: 'mission', workspaceId: 'ws-other', missionId: 'mission-1' }, deps),
    /workspace/,
  );

  const actRes = await handleOrchestratorMobileRpc('threadActivityV1', {
    scope: 'mission',
    workspaceId: 'ws-1',
    missionId: 'mission-1',
  }, deps);
  assert.equal(actRes.handled, true);
  const activity = (actRes as { result: MobileThreadActivityV1 }).result;
  assert.equal(activity.scope, 'mission');
  assert.equal(activity.targetId, 'mission-1');
  assert.equal(activity.items.length, 1);
  assert.ok(!JSON.stringify(activity).includes('mission-secret-tok'));
  assert.ok(!JSON.stringify(activity).includes('RAW_CMD'));
  assert.ok(!JSON.stringify(activity).includes('RAW_MISSION_PROMPT'));
  assert.ok(activity.items[0].publicDetail?.includes('Bearer [REDACTED]'));

  const workersRes = await handleOrchestratorMobileRpc('workersSummaryV1', {
    scope: 'mission',
    workspaceId: 'ws-1',
    missionId: 'mission-1',
  }, deps);
  assert.equal(workersRes.handled, true);
  const workers = (workersRes as { result: MobileWorkersSummaryV1 }).result;
  assert.equal(workers.scope, 'mission');
  assert.equal(workers.targetId, 'mission-1');
  assert.equal(workers.workers.length, 2);

  assert.deepEqual(workers.workers[0], {
    id: 'ag-1',
    name: 'Builder Alpha',
    role: 'builder',
    runtimeType: 'codex',
    modelDisplayName: 'GPT-6.3-Astra (High)',
    origin: 'managed',
    authority: 'controlled',
    status: 'working',
    isolation: 'worktree',
    outcome: 'running',
    cleanedUp: false,
  });
  assert.equal(workers.workers[1].origin, 'native');
  assert.equal(workers.workers[1].authority, 'observed');
  assert.equal(workers.workers[1].modelDisplayName, 'Claude Opus 4.6');
  assert.equal(workers.workers[1].cleanedUp, true);
  assert.ok(!workers.workers[1].error?.includes('secret_err_tok'));
  assert.ok(workers.workers[1].error?.includes('Bearer [REDACTED]'));
});

test('workersSummaryV1 (manual) merges native and managed swarm workers with clean modelDisplayName and origin/authority', async () => {
  const deps: ManualRpcDeps = {
    required,
    findAgent: async () => ({ agent: sampleAgent, workspaceId: 'ws-1' }),
    apiRequest: async <T>(): Promise<T> => ({
      swarm: {
        title: 'Swarm',
        members: [
          {
            name: 'scout',
            conversationId: 'sub-native-1',
            role: 'worker',
            runtimeType: 'antigravity',
            modelDisplayName: 'Antigravity · Gemini 4 Hydrogen (Medium)',
            origin: 'native',
            authority: 'observed',
            state: 'stopped',
            outcome: 'completed',
            cleanedUp: true,
          },
          {
            name: 'builder',
            conversationId: 'sub-managed-1',
            role: 'worker',
            runtimeType: 'claude_code',
            modelId: 'claude-sonnet-4-5-high',
            origin: 'managed',
            authority: 'controlled',
            workspaceMode: 'branch',
            state: 'working',
            outcome: 'running',
            cleanedUp: false,
          },
        ],
        subagents: [],
      },
    }) as T,
  };

  const res = await handleManualMobileRpc('workersSummaryV1', {
    scope: 'manual',
    workspaceId: 'ws-1',
    agentId: 'agent-1',
  }, deps);
  const summary = (res as { result: MobileWorkersSummaryV1 }).result;
  assert.equal(summary.scope, 'manual');
  assert.equal(summary.targetId, 'agent-1');
  assert.equal(summary.workers.length, 2);
  assert.deepEqual(summary.workers[0], {
    id: 'sub-native-1',
    name: 'scout',
    role: 'worker',
    runtimeType: 'antigravity',
    modelDisplayName: 'Gemini 4 Hydrogen (Medium)',
    origin: 'native',
    authority: 'observed',
    status: 'stopped',
    outcome: 'completed',
    cleanedUp: true,
  });
  assert.deepEqual(summary.workers[1], {
    id: 'sub-managed-1',
    name: 'builder',
    role: 'worker',
    runtimeType: 'claude_code',
    modelDisplayName: 'Claude Sonnet 4.5 (High)',
    origin: 'managed',
    authority: 'controlled',
    status: 'working',
    isolation: 'branch',
    outcome: 'running',
    cleanedUp: false,
  });
});

test('permissionsEffectiveV1 proxies /permissions/effective and maps MobileEffectivePermissionV1', async () => {
  let capturedPath = '';
  const deps: ManualRpcDeps = {
    required,
    findAgent: async () => {
      throw new Error('findAgent must not be required for permissionsEffectiveV1');
    },
    apiRequest: async <T>(path: string): Promise<T> => {
      capturedPath = path;
      return {
        effectivePolicy: {
          requestedMode: 'full_access',
          effectiveMode: 'supervised',
          filesystem: 'workspace-write',
          shell: 'restricted',
          approvalOwner: 'user',
          enforcement: 'limited',
          approvalCapabilities: {
            supportsRemoteDecision: true,
          },
          limitations: ['full_access_confirmation_required', 'Bearer secret_note'],
        },
        policyFingerprint: 'fp-1',
      } as T;
    },
  };

  const res = await handleManualMobileRpc('permissionsEffectiveV1', {
    scopeKey: 'manual:agent-1',
    runtimeType: 'codex',
    role: 'builder',
    requestedMode: 'full_access',
    workspaceId: 'ws-1',
    sessionId: 'agent-1',
  }, deps);
  assert.equal(res.handled, true);
  assert.ok(capturedPath.startsWith('/permissions/effective?'));
  assert.ok(capturedPath.includes('scopeKey=manual%3Aagent-1'));
  assert.ok(capturedPath.includes('runtimeType=codex'));
  assert.ok(capturedPath.includes('role=builder'));
  assert.ok(capturedPath.includes('requestedMode=full_access'));

  const mapped = (res as { result: MobileEffectivePermissionV1 }).result;
  assert.deepEqual(mapped, {
    scopeKey: 'manual:agent-1',
    runtimeType: 'codex',
    requestedMode: 'full_access',
    effectiveMode: 'supervised',
    enforcement: 'limited',
    files: 'workspace-write',
    commands: 'restricted',
    approvals: 'user',
    remoteApproval: true,
    limitations: ['full_access_confirmation_required', 'Bearer [REDACTED]'],
  });
});

test('workerApprovalsV1 and decideWorkerApprovalV1 enforce workspace ownership and fail-closed binding checks', async () => {
  const postCalls: Array<{ path: string; body: any }> = [];
  const deps: ManualRpcDeps = {
    required,
    findAgent: async id => {
      if (id !== 'agent-1') throw new Error('Agent no longer exists.');
      return { agent: sampleAgent, workspaceId: 'ws-1' };
    },
    apiRequest: async <T>(path: string, init?: RequestInit): Promise<T> => {
      if (path === '/manual/agents/agent-1/subagents/approvals') {
        return {
          parentAgentId: 'agent-1',
          approvals: [
            {
              approvalId: 'apr-1',
              workspaceId: 'ws-1',
              parentAgentId: 'agent-1',
              workerRunId: 'w-1',
              attemptId: 'att-1',
              providerSessionId: 'prov-sub-1',
              providerApprovalId: 'prov-apr-1',
              policyRevision: 2,
              operationFingerprint: 'fp-abc',
              expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
              summary: 'Run tests with Bearer secret_tok_999',
              status: 'pending',
              createdAt: '2026-12-16T12:25:00Z',
            },
          ],
        } as T;
      }
      if (path === '/manual/agents/agent-1/messages?view=chat') {
        return {
          swarm: {
            members: [
              { name: 'builder-worker', conversationId: 'w-1', role: 'worker', runtimeType: 'claude_code', state: 'waiting' },
            ],
            subagents: [],
          },
        } as T;
      }
      if (path === '/manual/agents/agent-1/subagents/approvals/apr-1/decide') {
        postCalls.push({ path, body: JSON.parse(String(init?.body)) });
        return { approvalId: 'apr-1', status: 'approved' } as T;
      }
      throw new Error(`Unexpected route: ${path}`);
    },
  };

  // Workspace ownership check on workerApprovalsV1
  await assert.rejects(
    () => handleManualMobileRpc('workerApprovalsV1', { workspaceId: 'ws-other', agentId: 'agent-1' }, deps),
    /workspace/,
  );

  const listRes = await handleManualMobileRpc('workerApprovalsV1', { workspaceId: 'ws-1', agentId: 'agent-1' }, deps);
  const approvals = (listRes as { result: MobileWorkerApprovalsV1 }).result;
  assert.equal(approvals.parentAgentId, 'agent-1');
  assert.equal(approvals.approvals.length, 1);
  const item = approvals.approvals[0];
  assert.equal(item.workerId, 'w-1');
  assert.equal(item.workerName, 'builder-worker');
  assert.equal(item.runtimeType, 'claude_code');
  assert.equal(item.policyRevision, 2);
  assert.equal(item.summary, 'Run tests with Bearer [REDACTED]');

  // Fail closed checks on decideWorkerApprovalV1
  await assert.rejects(
    () => handleManualMobileRpc('decideWorkerApprovalV1', {
      workspaceId: 'ws-other',
      agentId: 'agent-1',
      approvalId: 'apr-1',
      decision: 'approved',
      expectedBinding: item,
    }, deps),
    /workspace/,
  );
  await assert.rejects(
    () => handleManualMobileRpc('decideWorkerApprovalV1', {
      workspaceId: 'ws-1',
      agentId: 'agent-1',
      approvalId: 'apr-1',
      decision: 'maybe',
      expectedBinding: item,
    }, deps),
    /approved.*rejected/,
  );
  await assert.rejects(
    () => handleManualMobileRpc('decideWorkerApprovalV1', {
      workspaceId: 'ws-1',
      agentId: 'agent-1',
      approvalId: 'apr-1',
      decision: 'approved',
    }, deps),
    /binding/i,
  );
  await assert.rejects(
    () => handleManualMobileRpc('decideWorkerApprovalV1', {
      workspaceId: 'ws-1',
      agentId: 'agent-1',
      approvalId: 'apr-1',
      decision: 'approved',
      expectedBinding: {},
    }, deps),
    /binding.*required/i,
  );
  await assert.rejects(
    () => handleManualMobileRpc('decideWorkerApprovalV1', {
      workspaceId: 'ws-1',
      agentId: 'agent-1',
      approvalId: 'apr-1',
      decision: 'approved',
      expectedBinding: { ...item, workspaceId: 'ws-other' },
    }, deps),
    /binding mismatch/i,
  );
  await assert.rejects(
    () => handleManualMobileRpc('decideWorkerApprovalV1', {
      workspaceId: 'ws-1',
      agentId: 'agent-1',
      approvalId: 'apr-1',
      decision: 'approved',
      expectedBinding: { ...item, parentAgentId: 'agent-other' },
    }, deps),
    /binding mismatch/i,
  );
  await assert.rejects(
    () => handleManualMobileRpc('decideWorkerApprovalV1', {
      workspaceId: 'ws-1',
      agentId: 'agent-1',
      approvalId: 'apr-1',
      decision: 'approved',
      expectedBinding: { ...item, approvalId: 'apr-other' },
    }, deps),
    /binding mismatch/i,
  );
  // Missing any required binding field (no backfilling!) or expired timestamp must reject
  for (const field of ['approvalId', 'workerId', 'workspaceId', 'parentAgentId', 'attemptId', 'policyRevision', 'expiresAt'] as const) {
    const incomplete = { ...item } as Record<string, unknown>;
    delete incomplete[field];
    await assert.rejects(
      () => handleManualMobileRpc('decideWorkerApprovalV1', {
        workspaceId: 'ws-1',
        agentId: 'agent-1',
        approvalId: 'apr-1',
        decision: 'approved',
        expectedBinding: incomplete,
      }, deps),
      /binding|required/i,
      `Missing binding field ${field} must be rejected without backfilling`,
    );
  }
  await assert.rejects(
    () => handleManualMobileRpc('decideWorkerApprovalV1', {
      workspaceId: 'ws-1',
      agentId: 'agent-1',
      approvalId: 'apr-1',
      decision: 'approved',
      expectedBinding: { ...item, expiresAt: new Date(Date.now() - 60_000).toISOString() },
    }, deps),
    /expired/i,
  );
  await assert.rejects(
    () => handleManualMobileRpc('decideWorkerApprovalV1', {
      workspaceId: 'ws-1',
      agentId: 'agent-1',
      approvalId: 'apr-1',
      decision: 'approved',
      expectedBinding: { ...item, expiresAt: 'not-a-timestamp' },
    }, deps),
    /expiresAt.*invalid/i,
  );
  assert.equal(postCalls.length, 0);

  // Valid binding succeeds, normalizes workerRunId, and strips arbitrary extra properties
  const decideRes = await handleManualMobileRpc('decideWorkerApprovalV1', {
    workspaceId: 'ws-1',
    agentId: 'agent-1',
    approvalId: 'apr-1',
    decision: 'approved',
    expectedBinding: {
      ...item,
      adminOverride: true,
      arbitraryExtra: 'must-be-stripped',
      summary: 'must-not-be-forwarded',
    },
  }, deps);
  assert.deepEqual(
    (decideRes as { result: MobileWorkerApprovalDecisionResultV1 }).result,
    { ok: true, approvalId: 'apr-1', decision: 'approved' },
  );
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].body.decision, 'approved');
  assert.equal(postCalls[0].body.expectedBinding.workerRunId, 'w-1');
  assert.equal(postCalls[0].body.expectedBinding.operationFingerprint, 'fp-abc');
  assert.equal('adminOverride' in postCalls[0].body.expectedBinding, false);
  assert.equal('arbitraryExtra' in postCalls[0].body.expectedBinding, false);
  assert.equal('summary' in postCalls[0].body.expectedBinding, false);
});

test('mobile-host advertises v1 capabilities, routes all 5 v1 methods, preserves legacy RPCs, and blocks unapproved RemoteHost callers', async () => {
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) || null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  };
  (globalThis as any).localStorage = storage;
  (globalThis as any).window = {
    localStorage: storage,
    __TAURI_INTERNALS__: {
      invoke: async () => ({ status: 'open', inputReady: true }),
    },
  };

  const agent = {
    id: 'agent-host-1',
    conversationId: 'conv-host-1',
    name: 'Codex',
    catalogId: 'gpt-5',
    runtimeType: 'codex',
    model: 'gpt-5',
    accountProfileId: 'acc-1',
    providerSessionId: 'prov-1',
    cwd: 'D:/repo',
    createdAt: '',
  };
  const conversation = { id: 'conv-host-1', workspaceId: 'ws-host-1', title: 'Task', createdAt: '', agents: [agent] };

  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/workspaces') {
      res.end(JSON.stringify([{ id: 'ws-host-1', name: 'Workspace' }]));
      return;
    }
    if (req.url === '/api/manual/conversations?workspaceId=ws-host-1') {
      res.end(JSON.stringify([conversation]));
      return;
    }
    if (req.url === '/api/manual/agents/agent-host-1/messages?view=chat') {
      res.end(JSON.stringify({
        messages: [
          {
            id: 'm1',
            role: 'assistant',
            text: 'Checking',
            tools: [{ id: 't1', name: 'read_file', toolKind: 'read', labelKey: 'tool.read', target: 'README.md', summary: 'Read README.md', status: 'completed' }],
          },
        ],
        swarm: {
          title: 'Workers',
          members: [{ name: 'w1', conversationId: 'w-conv', role: 'worker', runtimeType: 'codex', modelDisplayName: 'GPT-5', origin: 'managed', authority: 'controlled', state: 'working' }],
          subagents: [],
          totalBoardCount: 0,
          latestBoardSeq: 0,
        },
        hasOlder: false,
      }));
      return;
    }
    if (req.url?.startsWith('/api/permissions/effective?')) {
      res.end(JSON.stringify({
        effectivePolicy: {
          requestedMode: 'supervised',
          effectiveMode: 'supervised',
          filesystem: 'workspace-write',
          shell: 'restricted',
          approvalOwner: 'user',
          enforcement: 'verified',
          approvalCapabilities: { supportsRemoteDecision: true },
          limitations: [],
        },
      }));
      return;
    }
    if (req.url === '/api/manual/agents/agent-host-1/subagents/approvals') {
      res.end(JSON.stringify({
        parentAgentId: 'agent-host-1',
        approvals: [{
          approvalId: 'apr-host-1',
          workspaceId: 'ws-host-1',
          parentAgentId: 'agent-host-1',
          workerRunId: 'w-conv',
          attemptId: 'att-1',
          providerSessionId: 'ps-1',
          providerApprovalId: 'pa-1',
          policyRevision: 1,
          operationFingerprint: 'fp-1',
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          summary: 'Run check',
          status: 'pending',
          createdAt: '2026-12-16T14:55:00Z',
        }],
      }));
      return;
    }
    if (req.url === '/api/manual/agents/agent-host-1/subagents/approvals/apr-host-1/decide' && req.method === 'POST') {
      res.end(JSON.stringify({ approvalId: 'apr-host-1', status: 'approved' }));
      return;
    }
    if (req.url === '/api/missions/mission-host-1/graph') {
      res.end(JSON.stringify({
        mission: { id: 'mission-host-1', workspaceId: 'ws-host-1', title: 'Ship', status: 'running' },
        tasks: [{ id: 't-1', title: 'Task', status: 'running' }],
        agents: [{ id: 'ma-1', displayName: 'Coder', role: 'builder', status: 'running', runtimeAdapterId: 'codex', modelCatalogId: 'gpt-5' }],
        approvals: [{ id: 'legacy-apr-1', type: 'plan', description: 'Legacy approval', status: 'pending' }],
        questions: [],
        timeline: [{ id: 'ev-1', type: 'turn', status: 'completed', summary: 'Step done' }],
      }));
      return;
    }
    if (req.url === '/api/missions/mission-host-1') {
      res.end(JSON.stringify({ mission: { id: 'mission-host-1', workspaceId: 'ws-host-1', status: 'running' } }));
      return;
    }
    if (req.url === '/api/approvals/legacy-apr-1/decide' && req.method === 'POST') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end('{"error":"Unexpected route"}');
  });

  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const { configureApiRuntime } = await import('./api-client');
    configureApiRuntime({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    const { handleMobileRequest, MOBILE_CAPABILITIES } = await import('./mobile-host');

    for (const cap of MOBILE_V1_CAPABILITIES) {
      assert.ok(MOBILE_CAPABILITIES.includes(cap), `Missing capability ${cap}`);
    }

    const session = await handleMobileRequest('session', {}) as { connected: boolean; capabilities: string[] };
    assert.equal(session.connected, true);
    for (const cap of MOBILE_V1_CAPABILITIES) {
      assert.ok(session.capabilities.includes(cap));
    }

    // All 5 v1 RPCs via handleMobileRequest
    const manualAct = await handleMobileRequest('threadActivityV1', {
      scope: 'manual',
      workspaceId: 'ws-host-1',
      agentId: 'agent-host-1',
    }) as MobileThreadActivityV1;
    assert.equal(manualAct.items.length, 1);

    const missionAct = await handleMobileRequest('threadActivityV1', {
      scope: 'mission',
      workspaceId: 'ws-host-1',
      missionId: 'mission-host-1',
    }) as MobileThreadActivityV1;
    assert.equal(missionAct.items.length, 1);

    const manualWorkers = await handleMobileRequest('workersSummaryV1', {
      scope: 'manual',
      workspaceId: 'ws-host-1',
      agentId: 'agent-host-1',
    }) as MobileWorkersSummaryV1;
    assert.equal(manualWorkers.workers.length, 1);

    const missionWorkers = await handleMobileRequest('workersSummaryV1', {
      scope: 'mission',
      workspaceId: 'ws-host-1',
      missionId: 'mission-host-1',
    }) as MobileWorkersSummaryV1;
    assert.equal(missionWorkers.workers.length, 1);

    const effPerm = await handleMobileRequest('permissionsEffectiveV1', {
      scopeKey: 'manual:agent-host-1',
      runtimeType: 'codex',
    }) as MobileEffectivePermissionV1;
    assert.equal(effPerm.remoteApproval, true);

    const approvals = await handleMobileRequest('workerApprovalsV1', {
      workspaceId: 'ws-host-1',
      agentId: 'agent-host-1',
    }) as MobileWorkerApprovalsV1;
    assert.equal(approvals.approvals.length, 1);

    const decided = await handleMobileRequest('decideWorkerApprovalV1', {
      workspaceId: 'ws-host-1',
      agentId: 'agent-host-1',
      approvalId: 'apr-host-1',
      decision: 'approved',
      expectedBinding: approvals.approvals[0],
    }) as MobileWorkerApprovalDecisionResultV1;
    assert.deepEqual(decided, { ok: true, approvalId: 'apr-host-1', decision: 'approved' });

    // Backward compatibility with legacy RPC methods
    const legacySnap = await handleMobileRequest('chatSnapshot', { agentId: 'agent-host-1' }) as { agentId: string };
    assert.equal(legacySnap.agentId, 'agent-host-1');
    const legacyGraph = await handleMobileRequest('missionGraph', {
      workspaceId: 'ws-host-1',
      missionId: 'mission-host-1',
    }) as { missionId: string };
    assert.equal(legacyGraph.missionId, 'mission-host-1');
    const legacyApprove = await handleMobileRequest('decideApproval', {
      workspaceId: 'ws-host-1',
      missionId: 'mission-host-1',
      approvalId: 'legacy-apr-1',
      decision: 'approve',
    }) as { ok: boolean };
    assert.equal(legacyApprove.ok, true);

    // Unapproved RemoteHost session cannot invoke decideWorkerApprovalV1
    const { EncryptedChannel } = await import('@atris-agent-code/remote');
    const pairing = createPairing('ws://127.0.0.1/remote/v1/ws');
    const listeners = new Map<string, Array<(ev: any) => void>>();
    const sentPackets: any[] = [];
    const mockSocket: SocketLike = {
      readyState: 1,
      send: data => { sentPackets.push(JSON.parse(data)); },
      close: () => {},
      addEventListener: (type, listener) => {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
    };
    let hostHandlerCalls = 0;
    const remoteHost = new RemoteHost(
      pairing,
      async (method, params) => {
        hostHandlerCalls++;
        return handleMobileRequest(method, params);
      },
      () => {},
      () => mockSocket,
    );
    const connectPromise = remoteHost.connect('host-tok');
    for (const l of listeners.get('open') ?? []) l({});
    for (const l of listeners.get('message') ?? []) l({ data: JSON.stringify({ type: 'registered' }) });
    await connectPromise;

    for (const l of listeners.get('message') ?? []) {
      l({ data: JSON.stringify({ type: 'device', sessionId: 'sess-unapproved', username: 'phone' }) });
    }
    const devNonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
    for (const l of listeners.get('message') ?? []) {
      l({ data: JSON.stringify({ type: 'hello', sessionId: 'sess-unapproved', deviceNonce: devNonce }) });
    }
    const helloReply = sentPackets.find(p => p.type === 'hello');
    const devChannel = new EncryptedChannel(pairing.secret, 'sess-unapproved', 'device', `${devNonce}:${helloReply.hostNonce}`);
    const packet = await devChannel.seal({
      id: 'rpc-unapproved-1',
      method: 'decideWorkerApprovalV1',
      params: { workspaceId: 'ws-host-1', agentId: 'agent-host-1', approvalId: 'apr-host-1', decision: 'approved', expectedBinding: approvals.approvals[0] },
    });
    for (const l of listeners.get('message') ?? []) {
      l({ data: JSON.stringify(packet) });
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    const replyPacket = sentPackets.find(p => p.type === 'packet');
    assert.ok(replyPacket);
    const openedReply = await devChannel.open(replyPacket) as { id: string; error?: string };
    assert.equal(openedReply.id, 'rpc-unapproved-1');
    assert.match(openedReply.error || '', /Approve this phone/);
    assert.equal(hostHandlerCalls, 0);
    remoteHost.close();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('decideApproval rejects foreign and non-pending mission approvals (P1-07)', async () => {
  const postCalls: string[] = [];
  const deps: OrchestratorRpcDeps = {
    required,
    apiRequest: async <T>(path: string): Promise<T> => {
      if (path === '/missions/mission-1/graph') {
        return {
          mission: { id: 'mission-1', workspaceId: 'ws-1', status: 'running' },
          approvals: [
            { id: 'apr-pending', type: 'plan', status: 'pending' },
            { id: 'apr-done', type: 'plan', status: 'approved' },
          ],
        } as T;
      }
      postCalls.push(path);
      return { ok: true } as T;
    },
  };

  await assert.rejects(
    () => handleOrchestratorMobileRpc('decideApproval', {
      workspaceId: 'ws-1',
      missionId: 'mission-1',
      approvalId: 'apr-foreign-999',
      decision: 'approve',
    }, deps),
    /does not belong to mission/i,
  );
  await assert.rejects(
    () => handleOrchestratorMobileRpc('decideApproval', {
      workspaceId: 'ws-1',
      missionId: 'mission-1',
      approvalId: 'apr-done',
      decision: 'approve',
    }, deps),
    /not pending/i,
  );
  assert.equal(postCalls.length, 0);

  const okRes = await handleOrchestratorMobileRpc('decideApproval', {
    workspaceId: 'ws-1',
    missionId: 'mission-1',
    approvalId: 'apr-pending',
    decision: 'approve',
  }, deps);
  assert.deepEqual(okRes, { handled: true, result: { ok: true } });
  assert.deepEqual(postCalls, ['/approvals/apr-pending/decide']);
});

test('mobile RPCs validate labelKey/toolName identifiers and redact PEM/JSON/boundary secrets before truncation (P1-08)', async () => {
  const manualDeps: ManualRpcDeps = {
    required,
    findAgent: async () => ({ agent: sampleAgent, workspaceId: 'ws-1' }),
    apiRequest: async <T>(path: string): Promise<T> => {
      if (path === '/manual/agents/agent-1/messages?view=chat') {
        return {
          messages: [
            {
              id: 'm1',
              role: 'assistant',
              text: 'ok',
              tools: [
                {
                  id: 't-bad-label',
                  name: 'run_command',
                  toolKind: 'command',
                  labelKey: 'invalid label Bearer sk-secret123456',
                  summary: `Lead ${'a'.repeat(185)} sk-boundary1234567890\n-----BEGIN RSA PRIVATE KEY-----\nPEM_SECRET_DATA\n-----END RSA PRIVATE KEY-----`,
                  status: 'completed',
                },
              ],
            },
            {
              id: 'm2',
              role: 'tool',
              text: 'raw',
              toolName: 'invalid tool Bearer sk-secret123456',
            },
            {
              id: 'm3',
              role: 'tool',
              text: 'raw',
              toolName: 'mcp:github.search_code',
            },
          ],
        } as T;
      }
      if (path === '/manual/agents/agent-1/subagents/approvals') {
        return {
          parentAgentId: 'agent-1',
          approvals: [
            {
              approvalId: 'apr-bad-tool',
              workspaceId: 'ws-1',
              parentAgentId: 'agent-1',
              workerRunId: 'w-1',
              attemptId: 'att-1',
              policyRevision: 1,
              toolName: 'bad tool Bearer secret_999',
              summary: '{"api_key":"sk-json1234567890"}',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
            {
              approvalId: 'apr-good-tool',
              workspaceId: 'ws-1',
              parentAgentId: 'agent-1',
              workerRunId: 'w-1',
              attemptId: 'att-2',
              policyRevision: 1,
              toolName: 'run_command',
              summary: 'Run npm test',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          ],
        } as T;
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  };

  const actRes = await handleManualMobileRpc('threadActivityV1', {
    scope: 'manual',
    workspaceId: 'ws-1',
    agentId: 'agent-1',
  }, manualDeps);
  const actPayload = (actRes as { result: MobileThreadActivityV1 }).result;
  assert.equal(actPayload.items.length, 2);
  assert.equal(actPayload.items[0].labelKey, 'tool.unknown');
  assert.equal(actPayload.items[0].publicDetail?.includes('sk-boundary'), false);
  assert.equal(actPayload.items[0].publicDetail?.includes('PEM_SECRET_DATA'), false);
  assert.equal(actPayload.items[1].publicDetail, 'mcp:github.search_code');

  const aprRes = await handleManualMobileRpc('workerApprovalsV1', {
    workspaceId: 'ws-1',
    agentId: 'agent-1',
  }, manualDeps);
  const aprPayload = (aprRes as { result: MobileWorkerApprovalsV1 }).result;
  assert.equal(aprPayload.approvals[0].toolName, undefined);
  assert.equal(aprPayload.approvals[0].summary.includes('sk-json1234567890'), false);
  assert.equal(aprPayload.approvals[1].toolName, 'run_command');

  const orchDeps: OrchestratorRpcDeps = {
    required,
    apiRequest: async <T>(): Promise<T> => ({
      mission: { id: 'mission-1', workspaceId: 'ws-1', status: 'running' },
      timeline: [
        {
          id: 'ev-bad-label',
          type: 'tool',
          labelKey: 'bad key with spaces',
          summary: '{\n  "token": "json-orch-secret"\n}',
          status: 'completed',
        },
      ],
    }) as T,
  };
  const orchAct = await handleOrchestratorMobileRpc('threadActivityV1', {
    scope: 'mission',
    workspaceId: 'ws-1',
    missionId: 'mission-1',
  }, orchDeps);
  const orchPayload = (orchAct as { result: MobileThreadActivityV1 }).result;
  assert.equal(orchPayload.items[0].labelKey, 'tool.unknown');
  assert.equal(orchPayload.items[0].publicDetail?.includes('json-orch-secret'), false);
});

test('markdownPreview resolves cwd server-side from agent or workspace, ignores client cwd, and truncates >150KB content', async () => {
  const calls: Array<{ path: string; body: any }> = [];
  const largeContent = 'x'.repeat(160_000);
  const deps: ManualRpcDeps = {
    required,
    findAgent: async id => {
      if (id !== 'agent-1') throw new Error('Agent no longer exists.');
      return { agent: sampleAgent, workspaceId: 'ws-1' };
    },
    apiRequest: async <T>(path: string, init?: RequestInit): Promise<T> => {
      if (path === '/workspaces') {
        return [
          { id: 'ws-1', path: 'D:/server-ws-1' },
          { id: 'ws-2', path: 'D:/server-ws-2' },
        ] as T;
      }
      if (path === '/manual/markdown-preview') {
        const body = JSON.parse(String(init?.body));
        calls.push({ path, body });
        return {
          title: 'Plan',
          path: body.path,
          content: body.path === 'large.md' ? largeContent : '# Hello',
        } as T;
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  };

  // Rejects when neither agentId nor workspaceId is provided
  await assert.rejects(
    () => handleManualMobileRpc('markdownPreview', { path: 'docs/plan.md', cwd: 'D:/evil' }, deps),
    /agentId or workspaceId/i,
  );

  // Resolves cwd from agentId and ignores client-supplied cwd
  const agentRes = await handleManualMobileRpc('markdownPreview', {
    agentId: 'agent-1',
    cwd: 'D:/evil-override',
    path: 'docs/plan.md',
  }, deps);
  assert.equal(agentRes.handled, true);
  assert.deepEqual(
    (agentRes as { result: MobileMarkdownPreviewResponse }).result,
    { title: 'Plan', path: 'docs/plan.md', content: '# Hello' },
  );
  assert.equal(calls[0].body.cwd, 'D:/repo');

  // Resolves cwd from workspaceId and truncates >150KB content
  const wsRes = await handleManualMobileRpc('markdownPreview', {
    workspaceId: 'ws-2',
    cwd: 'D:/evil-override',
    path: 'large.md',
  }, deps);
  assert.equal(wsRes.handled, true);
  const wsPayload = (wsRes as { result: MobileMarkdownPreviewResponse }).result;
  assert.equal(calls[1].body.cwd, 'D:/server-ws-2');
  assert.equal(wsPayload.truncated, true);
  assert.equal(utf8ByteLength(wsPayload.content), 150_000);

  // Rejects unknown workspaceId
  await assert.rejects(
    () => handleManualMobileRpc('markdownPreview', { workspaceId: 'ws-missing', path: 'README.md' }, deps),
    /Workspace no longer exists/i,
  );
});

test('mapSwarmWorkers preserves origin/authority/runtimeType/accessMode/task/model/cleanedUp/failed/error across members and subagents', () => {
  const workers = mapSwarmWorkers({
    title: 'Hybrid Swarm',
    members: [
      {
        name: 'native-worker',
        conversationId: 'nat-1',
        role: 'worker',
        origin: 'native',
        authority: 'observed',
        runtimeType: 'antigravity',
        modelDisplayName: 'Antigravity · Gemini 4 Hydrogen (Medium)',
        task: 'Investigate parser',
        state: 'working',
      },
      {
        name: 'ext-cli-worker',
        conversationId: 'ext-cli:codex-1',
        role: 'worker',
        origin: 'managed',
        authority: 'observed',
        runtimeType: 'codex',
        accessMode: 'read-only',
        modelId: 'gpt-5',
        reasoningLevel: 'high',
        task: 'Audit diffs',
        state: 'stopped',
        outcome: 'failed',
        failed: true,
        cleanedUp: true,
        error: 'Timed out with Bearer secret_err_123',
      },
    ],
    subagents: [
      {
        conversationId: 'sub-1',
        role: 'worker',
        typeName: 'researcher',
        origin: 'managed',
        authority: 'observed',
        runtimeType: 'claude_code',
        modelId: 'claude-sonnet-4-5-high',
        task: 'Read architecture notes',
        state: 'alive',
        cleanedUp: false,
      },
    ],
    totalBoardCount: 2,
    latestBoardSeq: 2,
  });

  assert.equal(workers.length, 3);
  assert.deepEqual(workers[0], {
    id: 'nat-1',
    name: 'native-worker',
    role: 'worker',
    status: 'working',
    model: 'Gemini 4 Hydrogen (Medium)',
    task: 'Investigate parser',
    summary: 'Investigate parser',
    origin: 'native',
    authority: 'observed',
    runtimeType: 'antigravity',
  });
  assert.equal(workers[1].origin, 'managed');
  assert.equal(workers[1].authority, 'observed');
  assert.equal(workers[1].runtimeType, 'codex');
  assert.equal(workers[1].accessMode, 'read-only');
  assert.equal(workers[1].task, 'Audit diffs');
  assert.equal(workers[1].status, 'error');
  assert.equal(workers[1].failed, true);
  assert.equal(workers[1].cleanedUp, true);
  assert.equal(workers[1].model, 'GPT-5 (High)');
  assert.equal(workers[1].error?.includes('secret_err_123'), false);
  assert.ok(workers[1].error?.includes('Bearer [REDACTED]'));

  assert.deepEqual(workers[2], {
    id: 'sub-1',
    name: 'researcher',
    role: 'worker',
    status: 'working',
    model: 'Claude Sonnet 4.5 (High)',
    task: 'Read architecture notes',
    summary: 'Read architecture notes',
    origin: 'managed',
    authority: 'observed',
    runtimeType: 'claude_code',
    cleanedUp: false,
  });
});

test('workersSummaryV1 preserves authority=observed for observed external Cross-CLI managed workers and chatSnapshot normalizes swarm', async () => {
  const deps: ManualRpcDeps = {
    required,
    findAgent: async () => ({ agent: sampleAgent, workspaceId: 'ws-1' }),
    apiRequest: async <T>(): Promise<T> => ({
      messages: [{ id: 'm1', role: 'assistant', text: 'Working' }],
      swarm: {
        title: 'Mixed Swarm',
        goal: { title: 'Ship 0.2.0', line: 'Parity check' },
        threads: [{ id: 't1', title: 'RPC', origin: 'managed', tasks: ['Audit'] }],
        totalBoardCount: 4,
        latestBoardSeq: 4,
        members: [
          {
            name: 'observed-cli',
            conversationId: 'ext-cli:claude-99',
            role: 'worker',
            runtimeType: 'claude_code',
            modelId: 'claude-sonnet-4-5',
            origin: 'managed',
            authority: 'observed',
            task: 'External review',
            state: 'working',
          },
        ],
        subagents: [
          {
            conversationId: 'ext-cli:sub-7',
            role: 'worker',
            typeName: 'ext-sub',
            runtimeType: 'codex',
            origin: 'managed',
            authority: 'observed',
            task: 'Run tests',
            state: 'alive',
          },
        ],
      },
    }) as T,
  };

  const summaryRes = await handleManualMobileRpc('workersSummaryV1', {
    scope: 'manual',
    workspaceId: 'ws-1',
    agentId: 'agent-1',
  }, deps);
  const summary = (summaryRes as { result: MobileWorkersSummaryV1 }).result;
  assert.equal(summary.workers.length, 2);
  assert.equal(summary.workers[0].origin, 'managed');
  assert.equal(summary.workers[0].authority, 'observed');
  assert.equal(summary.workers[1].origin, 'managed');
  assert.equal(summary.workers[1].authority, 'observed');

  const snapRes = await handleManualMobileRpc('chatSnapshot', { agentId: 'agent-1' }, deps);
  const snap = (snapRes as { result: { swarm?: Record<string, any> } }).result;
  assert.ok(snap.swarm);
  assert.equal(snap.swarm.title, 'Mixed Swarm');
  assert.deepEqual(snap.swarm.goal, { title: 'Ship 0.2.0', line: 'Parity check' });
  assert.equal(snap.swarm.threads.length, 1);
  assert.equal(snap.swarm.totalBoardCount, 4);
  assert.equal(snap.swarm.active, true);
  assert.equal(snap.swarm.workers.length, 2);
  assert.equal(snap.swarm.workers[0].authority, 'observed');
  assert.equal(snap.swarm.workers[1].task, 'Run tests');
  assert.equal(snap.swarm.members.length, 1);
  assert.equal(snap.swarm.subagents.length, 1);
});

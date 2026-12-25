import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import assert from 'node:assert/strict';
import type { CodexPermissionMode } from '@atris-agent-code/domain';
import { CodexAdapter, buildCodexAppServerArgs, buildCodexExecArgs } from './codex-adapter';
import type { SpawnAgentOptions } from './base-adapter';

function assertEqual(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}\nExpected: ${JSON.stringify(expected)}\nActual: ${JSON.stringify(actual)}`);
  }
  console.log(`[PASS] ${message}`);
}

assertEqual(
  buildCodexExecArgs(
    { role: 'builder', accessMode: 'workspace-write', model: 'gpt-builder', reasoningLevel: 'high' },
    'Implement the task',
    ['-c', 'mcp_servers.atris.enabled=true'],
  ),
  [
    'exec', '--json', '--sandbox', 'workspace-write',
    '-c', 'approval_policy="never"', '--skip-git-repo-check',
    '-c', 'mcp_servers.atris.enabled=true',
    '--model', 'gpt-builder', '-c', 'model_reasoning_effort="high"',
    '--', 'Implement the task',
  ],
  'Builder Codex args explicitly preserve workspace-write, noninteractive approval, model, reasoning, and control-plane configuration',
);

assertEqual(
  buildCodexExecArgs(
    { role: 'researcher', accessMode: 'read-only', model: 'gpt-research', reasoningLevel: 'medium' },
    'Research the task',
  ),
  [
    'exec', '--json', '--sandbox', 'read-only',
    '-c', 'approval_policy="never"', '--skip-git-repo-check',
    '--model', 'gpt-research', '-c', 'model_reasoning_effort="medium"',
    '--', 'Research the task',
  ],
  'Researcher Codex args explicitly preserve read-only, noninteractive approval, model, and reasoning configuration',
);

for (const role of ['orchestrator', 'researcher', 'reviewer', 'qa', 'builder', 'unknown-role', undefined]) {
  const sandbox = role === 'builder' ? 'workspace-write' : 'read-only';
  const expected = ['exec', '--json', '--sandbox', sandbox, '-c', 'approval_policy="never"', '--skip-git-repo-check', '--', 'Task'];
  assertEqual(buildCodexExecArgs({ role }, 'Task'), expected, `${role || 'Default'} role enforces positive-grant permission policy`);
  assertEqual(buildCodexExecArgs({ role, planningControls: {} }, 'Task'), expected, `${role || 'Default'} role with empty planning controls enforces positive-grant policy`);
}
for (const role of ['orchestrator', 'researcher', 'reviewer', 'qa', 'unknown-role', undefined]) {
  assertEqual(
    buildCodexExecArgs({ role, accessMode: 'workspace-write' }, 'Task')[3],
    'read-only',
    `${String(role)} cannot escalate via accessMode: 'workspace-write' without explicit server grant`,
  );
}
assertEqual(
  buildCodexExecArgs({ role: 'builder', accessMode: 'read-only' }, 'Task')[3],
  'read-only',
  'Builder may narrow accessMode to read-only',
);
assertEqual(
  buildCodexExecArgs({ role: 'researcher', accessMode: 'workspace-write', planningScope: { workspaceId: 'w', planId: 'p', mode: 'planning_only' } }, 'Task')[3],
  'workspace-write',
  'planning_only explicit server grant preserves workspace-write for planning chat',
);
assertEqual(
  buildCodexExecArgs({ role: 'orchestrator', accessMode: 'workspace-write', explicitWriteGrant: true }, 'Task')[3],
  'workspace-write',
  'Explicit server write grant overrides default read-only ceiling when authorized',
);

const modes: Array<[CodexPermissionMode, string, string, string]> = [
  ['read-only', 'read-only', 'on-request', 'user'],
  ['ask-for-approval', 'workspace-write', 'on-request', 'user'],
  ['approve-for-me', 'workspace-write', 'on-request', 'auto_review'],
  ['full-access', 'danger-full-access', 'never', 'user'],
];
for (const [mode, sandbox, policy, reviewer] of modes) {
  const prompt = 'Implement and verify plan';
  const fullAccessExtras: Partial<SpawnAgentOptions> = mode === 'full-access'
    ? {
      sessionId: 's-codex-mode',
      policyRevision: 1,
      expectedFullAccessScope: {
        userId: 'u-1',
        workspaceId: 'w',
        sessionId: 's-codex-mode',
        runtimeType: 'codex',
        policyRevision: 1,
        scope: 'planning',
      },
      fullAccessConfirmation: {
        confirmed: true,
        userId: 'u-1',
        workspaceId: 'w',
        sessionId: 's-codex-mode',
        runtimeType: 'codex',
        policyRevision: 1,
        scope: 'planning',
        confirmedAt: '2026-12-16T00:00:00.000Z',
      },
    }
    : {};
  assertEqual(
    buildCodexExecArgs(
      { role: 'builder', accessMode: 'workspace-write', planningControls: { codexPermissionMode: mode }, model: 'chosen-model', reasoningLevel: 'high', ...fullAccessExtras },
      prompt,
      ['-c', 'mcp_servers.atris.enabled=true'],
    ),
    ['exec', '--json', '--sandbox', sandbox, '-c', `approval_policy="${policy}"`, '-c', `approvals_reviewer="${reviewer}"`, '--skip-git-repo-check', '-c', 'mcp_servers.atris.enabled=true', '--model', 'chosen-model', '-c', 'model_reasoning_effort="high"', '--', prompt],
    `${mode} applies to writable builder with exact exec-supported arguments and preserves prompt/config`,
  );
  assertEqual(
    buildCodexExecArgs(
      { role: 'researcher', accessMode: 'workspace-write', planningScope: { workspaceId: 'w', planId: 'p', mode: 'planning_only' }, planningControls: { codexPermissionMode: mode }, model: 'chosen-model', reasoningLevel: 'high', ...fullAccessExtras },
      prompt,
      ['-c', 'mcp_servers.atris.enabled=true'],
    ),
    ['exec', '--json', '--sandbox', sandbox, '-c', `approval_policy="${policy}"`, '-c', `approvals_reviewer="${reviewer}"`, '--skip-git-repo-check', '-c', 'mcp_servers.atris.enabled=true', '--model', 'chosen-model', '-c', 'model_reasoning_effort="high"', '--', prompt],
    `${mode} applies to planning_only explicit write grant`,
  );
}

for (const mode of ['ask-for-approval', 'approve-for-me', 'full-access'] as const) {
  for (const role of ['researcher', 'orchestrator', 'reviewer', 'qa']) {
    assertEqual(
      buildCodexExecArgs({ role, planningControls: { codexPermissionMode: mode } }, 'Inspect')[3],
      'read-only',
      `Read-only role '${role}' stays read-only even when planningControls.codexPermissionMode is '${mode}'`,
    );
    assertEqual(
      buildCodexAppServerArgs({ role, planningControls: { codexPermissionMode: mode } }, 'D:\\repo')
        .find((arg) => arg.startsWith('sandbox_mode=')),
      'sandbox_mode="read-only"',
      `App-server read-only role '${role}' stays read-only even with '${mode}'`,
    );
  }
  assertEqual(
    buildCodexExecArgs({ role: 'builder', accessMode: 'read-only', planningControls: { codexPermissionMode: mode } }, 'Inspect')[3],
    'read-only',
    `Explicit accessMode: 'read-only' on builder stays read-only even when planningControls.codexPermissionMode is '${mode}'`,
  );
}

for (const value of ['', 'never', 'danger-full-access', 'FULL-ACCESS', 'full-access" --dangerously-bypass-approvals-and-sandbox', null, 1, {}, ['full-access']]) {
  assert.throws(() => buildCodexExecArgs({ planningControls: { codexPermissionMode: value as CodexPermissionMode } }, 'Task'), /^Error: Invalid Codex permission mode\.$/);
}
assertEqual(
  buildCodexExecArgs({ planningControls: { codexPermissionMode: 'read-only', approval_policy: 'never', args: ['--dangerously-bypass-approvals-and-sandbox'] } as SpawnAgentOptions['planningControls'] }, 'Task'),
  ['exec', '--json', '--sandbox', 'read-only', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="user"', '--skip-git-repo-check', '--', 'Task'],
  'Unknown planning control keys cannot inject flags or override approval policy',
);

// Stub only help/capability probes. Every spawn below must reject before launching
// a process or preparing the control plane; no provider/model calls are made.
const adapter = new CodexAdapter();
let help = '--json --sandbox --config --approve-for-me';
let helpCalls = 0;
let capabilityCalls = 0;
(adapter as any).commandHelp = async (args: string[], profileId?: string) => {
  assert.deepEqual(args, ['exec', '--help']);
  assert.equal(profileId, 'test-profile');
  helpCalls++;
  return help;
};
adapter.probeCapabilities = async () => {
  capabilityCalls++;
  return { structuredEventStreaming: true, interactiveApproval: false } as Awaited<ReturnType<CodexAdapter['probeCapabilities']>>;
};
const spawnOptions: SpawnAgentOptions = { taskId: 'task', missionId: 'mission', prompt: 'Task', profileId: 'test-profile' };
await assert.rejects(adapter.spawnAgent({ ...spawnOptions, planningControls: { codexPermissionMode: 'injected' as CodexPermissionMode } }), /Invalid Codex permission mode/);
assert.equal(capabilityCalls, 0, 'Invalid modes fail before discovery or flag construction');
assert.equal(helpCalls, 0);
for (const [mode] of modes) {
  await (adapter as any).assertPlanningPermissionsSupported(mode, 'test-profile');
}
for (const missingHelp of ['', '--json --config', '--json --sandbox']) {
  help = missingHelp;
  for (const [mode] of modes) {
    await assert.rejects(adapter.spawnAgent({ ...spawnOptions, planningControls: { codexPermissionMode: mode } }), /does not expose --sandbox and --config/);
  }
}
help = '--json --sandbox --config';
await assert.rejects(adapter.spawnAgent({ ...spawnOptions, planningControls: { codexPermissionMode: 'approve-for-me' } }), /does not expose --approve-for-me/);
for (const mode of ['read-only', 'ask-for-approval', 'full-access'] as const) {
  await (adapter as any).assertPlanningPermissionsSupported(mode, 'test-profile');
}
await assert.rejects(adapter.respondToApproval(), /configured before the run/);
assert.equal(adapter.isSessionAlive('task'), false);
console.log('[PASS] Planning permissions use help capability probes, fail closed when unsupported, and cannot apply interactive approvals in flight');

const stream = new CodexAdapter() as any;
const output: any[] = [];
stream.emitEvent = (event: unknown) => output.push(event);
stream.sessionContext.set('session', {missionId: 'mission', taskId: 'task'});
const state = {sessionId: 'session', threadId: 'thread', activeTurnId: 'turn', preserveProviderSession: true};
const notify = (method: string, params: unknown) => stream.handleAppServerMessage(state, {method, params});
notify('turn/completed', {threadId: 'helper', turn: {status: 'completed'}});
notify('turn/completed', {turn: {id: 'old', status: 'completed'}});
notify('item/agentMessage/delta', {phase: 'analysis', delta: 'private'});
for (const delta of ['a', 'a', 'bc']) notify('item/agentMessage/delta', {itemId: 'one', delta});
notify('item/completed', {item: {type: 'agentMessage', id: 'one', text: 'aabc!'}});
for (const [type, text] of [['item.updated', 'a'], ['item.updated', 'aa'], ['item.completed', 'aabc!']]) {
  stream.handleJsonLine('session', JSON.stringify({type, item: {type: 'agent_message', id: 'two', text}}));
}
assert.equal(output.map(e => e.content).join(''), 'aabc!aabc!');
notify('turn/completed', {turn: {id: 'turn', status: 'interrupted'}});
assert.equal(output.at(-1).type, 'task_failed');

// The first prompt must be sent exactly once even when thread/resume returns
// a JSONL frame larger than 2 MiB and splits a UTF-8 character between reads.
const stdout = new PassThrough();
const stdin = new PassThrough();
const child = Object.assign(new EventEmitter(), { stdout, stdin, stderr: new PassThrough(), exitCode: null });
const requests: string[] = [];
stdin.on('data', chunk => {
  const { method, id, params } = JSON.parse(chunk.toString());
  requests.push(method);
  if (!id) return;
  if (method === 'thread/resume') {
    const frame = Buffer.from(JSON.stringify({id, result: { thread: { history: 'x'.repeat(3 * 1024 * 1024), id: 'thread-?' } }}) + '\n');
    const split = frame.indexOf('?') + 1;
    stdout.write(frame.subarray(0, split));
    stdout.write(frame.subarray(split));
    return;
  }
  if (method === 'turn/start') {
    assert.equal(params.threadId, 'thread-?');
    assert.equal(params.input[0].text, 'Task');
  }
  stdout.write(JSON.stringify({id, result: method === 'turn/start' ? {turn: {id: 't'}} : {}}) + '\n');
});
const resumed = new CodexAdapter(undefined, (() => child) as any);
resumed.probeCapabilities = adapter.probeCapabilities;
await resumed.spawnAgent({...spawnOptions, enableCoordinationMcp: false, providerSessionId: 'thread-?'});
assert.deepEqual(requests, ['initialize', 'initialized', 'thread/resume', 'turn/start']);
child.emit('close', 0, null);

// Phase 1 hardening: Codex app-server trusts worktree + parent readableRoots, maps trustProfile,
// classifies MCP tool approval requests, and replies explicitly to non-approval server RPCs.
{
  const appArgs = buildCodexAppServerArgs(
    {
      role: 'builder',
      accessMode: 'workspace-write',
      readableRoots: ['D:\\repo', 'D:\\repo\\.git'],
      trustProfile: 'ask',
    },
    'D:\\repo\\.atris-worktrees\\wt-1',
    ['-c', 'mcp_servers.atris.tools.task_get_diff.approval_mode="approve"'],
  );
  assert.ok(appArgs.includes('projects."D:\\\\repo\\\\.atris-worktrees\\\\wt-1".trust_level="trusted"'), 'trusts worktree cwd');
  assert.ok(appArgs.includes('projects."D:\\\\repo".trust_level="trusted"'), 'trusts parent repo root from readableRoots');
  assert.ok(appArgs.includes('projects."D:\\\\repo\\\\.git".trust_level="trusted"'), 'trusts git common dir from readableRoots');
  assert.ok(appArgs.includes('approval_policy="on-request"'), 'maps trustProfile ask to approval_policy=on-request');

  const reviewArgs = buildCodexAppServerArgs(
    { role: 'reviewer', accessMode: 'read-only', trustProfile: 'review' },
    'D:\\repo\\.atris-worktrees\\wt-1',
  );
  assert.ok(reviewArgs.includes('sandbox_mode="read-only"') && reviewArgs.includes('approval_policy="never"'), 'read-only review profile uses read-only sandbox + never approval policy');

  const rpcAdapter = new CodexAdapter() as any;
  const emitted: any[] = [];
  const written: any[] = [];
  rpcAdapter.emitEvent = (ev: unknown) => emitted.push(ev);
  rpcAdapter.sessionContext.set('rpc-s1', { missionId: 'm-rpc', taskId: 't-rpc' });
  const rpcState = {
    sessionId: 'rpc-s1',
    threadId: 'thr-rpc',
    closed: false,
    pendingRpc: new Map(),
    pendingApprovals: new Map(),
    child: {
      stdin: {
        destroyed: false,
        write: (chunk: string) => {
          written.push(JSON.parse(chunk));
          return true;
        },
      },
    },
  };
  rpcAdapter.handleAppServerMessage(rpcState, {
    id: 'mcp-req-1',
    method: 'mcpServer/toolCall/requestApproval',
    params: { serverName: 'atris', toolName: 'agent_spawn', reason: 'Spawn specialist' },
  });
  const mcpApproval = emitted.find((e) => e.type === 'approval_requested');
  assert.equal(mcpApproval?.approvalType, 'mcp_tool');
  assert.equal(mcpApproval?.toolName, 'agent_spawn');

  rpcAdapter.handleAppServerMessage(rpcState, {
    id: 'elicit-1',
    method: 'mcpServer/elicitation/request',
    params: { message: 'Need input' },
  });
  assert.deepEqual(written.find((m) => m.id === 'elicit-1'), { id: 'elicit-1', result: { action: 'decline' } });

  rpcAdapter.handleAppServerMessage(rpcState, {
    id: 'unknown-1',
    method: 'custom/unknownRequest',
    params: {},
  });
  assert.equal(written.find((m) => m.id === 'unknown-1')?.error?.code, -32601);
  console.log('[PASS] Codex app-server readableRoots trust, trustProfile mapping, MCP approval classification, and server RPC handling');
}

// Phase P1B: Unified permissionMode mapping, auto_safe -> auto_review, read-only ceiling, and full_access confirmation clamping
{
  const autoSafeExec = buildCodexExecArgs(
    { role: 'builder', accessMode: 'workspace-write', permissionMode: 'auto_safe' },
    'Implement safely',
  );
  assert.ok(autoSafeExec.includes('workspace-write'));
  assert.ok(autoSafeExec.includes('approval_policy="on-request"'));
  assert.ok(autoSafeExec.includes('approvals_reviewer="auto_review"'), 'Codex auto_safe emits approvals_reviewer="auto_review"');

  const autoSafeApp = buildCodexAppServerArgs(
    { role: 'builder', accessMode: 'workspace-write', permissionMode: 'auto_safe' },
    'D:\\repo',
  );
  assert.ok(autoSafeApp.includes('approvals_reviewer="auto_review"'), 'Codex app-server auto_safe emits approvals_reviewer="auto_review"');

  const unconfirmedFullExec = buildCodexExecArgs(
    { role: 'builder', accessMode: 'workspace-write', permissionMode: 'full_access' },
    'Unconfirmed full access',
  );
  assert.ok(!unconfirmedFullExec.includes('danger-full-access'), 'unconfirmed full_access never emits danger-full-access');
  assert.ok(unconfirmedFullExec.includes('workspace-write') && unconfirmedFullExec.includes('approval_policy="on-request"'));

  const clampedReviewer = buildCodexAppServerArgs(
    {
      role: 'reviewer',
      accessMode: 'workspace-write',
      permissionMode: 'full_access',
      sessionId: 's-codex-1',
      policyRevision: 1,
      fullAccessConfirmation: {
        confirmed: true,
        userId: 'u1',
        workspaceId: 'w1',
        sessionId: 's-codex-1',
        runtimeType: 'codex',
        policyRevision: 1,
        scope: 'manual',
        confirmedAt: '2026-12-16T00:00:00Z',
      },
    },
    'D:\\repo',
  );
  assert.ok(clampedReviewer.includes('sandbox_mode="read-only"'), 'read-only role stays clamped to read-only even with full_access');

  // P1-01: Legacy planningControls.codexPermissionMode='full-access' and missing/mismatched expectedFullAccessScope clamp to workspace-write + on-request
  const legacyFullExec = buildCodexExecArgs(
    { role: 'builder', accessMode: 'workspace-write', planningControls: { codexPermissionMode: 'full-access' } },
    'Legacy unconfirmed full-access',
  );
  assert.ok(!legacyFullExec.includes('danger-full-access'), 'legacy planningControls full-access without confirmation clamps away from danger-full-access');
  assert.ok(legacyFullExec.includes('workspace-write') && legacyFullExec.includes('approval_policy="on-request"'));

  const legacyFullApp = buildCodexAppServerArgs(
    { role: 'builder', accessMode: 'workspace-write', planningControls: { codexPermissionMode: 'full-access' } },
    'D:\\repo',
  );
  assert.ok(legacyFullApp.includes('sandbox_mode="workspace-write"'), 'app-server legacy full-access without confirmation clamps to workspace-write');
  assert.ok(legacyFullApp.includes('approval_policy="on-request"'));

  const missingExpectedUserExec = buildCodexExecArgs(
    {
      role: 'builder',
      accessMode: 'workspace-write',
      permissionMode: 'full_access',
      sessionId: 's-codex-neg',
      policyRevision: 1,
      expectedFullAccessScope: { workspaceId: 'w1', sessionId: 's-codex-neg', policyRevision: 1, scope: 'manual' },
      fullAccessConfirmation: {
        confirmed: true, userId: 'u1', workspaceId: 'w1', sessionId: 's-codex-neg',
        runtimeType: 'codex', policyRevision: 1, scope: 'manual', confirmedAt: '2026-12-16T00:00:00Z',
      },
    },
    'Missing expected userId',
  );
  assert.ok(!missingExpectedUserExec.includes('danger-full-access'), 'missing expected userId cannot self-validate from fullAccessConfirmation');
  assert.ok(missingExpectedUserExec.includes('workspace-write') && missingExpectedUserExec.includes('approval_policy="on-request"'));

  const mismatchedExpectedExec = buildCodexExecArgs(
    {
      role: 'builder',
      accessMode: 'workspace-write',
      permissionMode: 'full_access',
      sessionId: 's-codex-neg-2',
      policyRevision: 1,
      expectedFullAccessScope: { userId: 'u-server', workspaceId: 'w1', sessionId: 's-codex-neg-2', policyRevision: 1, scope: 'manual' },
      fullAccessConfirmation: {
        confirmed: true, userId: 'u-other', workspaceId: 'w1', sessionId: 's-codex-neg-2',
        runtimeType: 'codex', policyRevision: 1, scope: 'manual', confirmedAt: '2026-12-16T00:00:00Z',
      },
    },
    'Mismatched userId',
  );
  assert.ok(!mismatchedExpectedExec.includes('danger-full-access'), 'mismatched expectedFullAccessScope clamps to workspace-write');

  const validFullExec = buildCodexExecArgs(
    {
      role: 'builder',
      accessMode: 'workspace-write',
      permissionMode: 'full_access',
      sessionId: 's-codex-pos',
      policyRevision: 2,
      expectedFullAccessScope: { userId: 'u1', workspaceId: 'w1', sessionId: 's-codex-pos', runtimeType: 'codex', policyRevision: 2, scope: 'manual' },
      fullAccessConfirmation: {
        confirmed: true, userId: 'u1', workspaceId: 'w1', sessionId: 's-codex-pos',
        runtimeType: 'codex', policyRevision: 2, scope: 'manual', confirmedAt: '2026-12-16T00:00:00Z',
      },
    },
    'Valid full access',
  );
  assert.ok(validFullExec.includes('danger-full-access') && validFullExec.includes('approval_policy="never"'));
  console.log('[PASS] Codex Phase P1B unified permission translation and full_access clamping');
}

// Regression tests: dash-prefixed prompt separator, turn/started ordering, PascalCase items,
// non-retryable error cleanup, BOM stripping, activeTurnId==='active' steer guard,
// and no exec fallback after app-server initialize succeeds.
{
  const dashArgs = buildCodexExecArgs({ role: 'builder', reasoningLevel: 'high' }, '--help me fix this');
  assert.equal(dashArgs.at(-2), '--');
  assert.equal(dashArgs.at(-1), '--help me fix this');

  const reg = new CodexAdapter() as any;
  const regEvents: any[] = [];
  reg.emitEvent = (ev: unknown) => regEvents.push(ev);
  reg.activeSessions.set('reg-s1', { id: 'reg-s1', agentInstanceId: 'reg-s1', runtimeSessionId: 'thr-reg', startedAt: '', endedAt: null });
  reg.sessionContext.set('reg-s1', { missionId: 'm-reg', taskId: 't-reg' });
  const regChild = Object.assign(new EventEmitter(), { exitCode: null, killed: false, stdin: new PassThrough() });
  const regState = {
    sessionId: 'reg-s1',
    threadId: 'thr-reg',
    activeTurnId: 'old-turn',
    closed: false,
    pendingRpc: new Map(),
    pendingApprovals: new Map(),
    cleanupControlPlane: () => undefined,
    child: regChild,
  };
  reg.appServerBySession.set('reg-s1', regState);

  // turn/started with a new turnId must update activeTurnId (never dropped by old turnId filter)
  reg.handleAppServerMessage(regState, { method: 'turn/started', params: { threadId: 'thr-reg', turn: { id: 'new-turn' } } });
  assert.equal(regState.activeTurnId, 'new-turn');

  // PascalCase item types and content[] text extraction
  reg.handleAppServerMessage(regState, {
    method: 'item/completed',
    params: {
      turnId: 'new-turn',
      item: {
        type: 'AgentMessage',
        id: 'pascal-1',
        content: [{ Text: 'Hello ' }, { output_text: 'PascalCase' }],
      },
    },
  });
  assert.ok(regEvents.some((e) => e.type === 'text_delta' && e.content === 'Hello PascalCase'));

  // BOM-prefixed JSON line parses cleanly
  reg.handleJsonLine('reg-s1', '\uFEFF' + JSON.stringify({
    type: 'item.completed',
    item: { type: 'reasoning', text: 'BOM thought' },
  }));
  assert.ok(regEvents.some((e) => e.type === 'agent_thought' && e.thought === 'BOM thought'));

  // sendInput rejects steering when activeTurnId === 'active'
  regState.activeTurnId = 'active';
  await assert.rejects(reg.sendInput('reg-s1', { type: 'text', content: 'steer' }), /turn id is not yet confirmed/i);

  // Terminal non-retryable error is never dropped by turnId mismatch and cleans up session
  regState.activeTurnId = 'new-turn';
  reg.handleAppServerMessage(regState, {
    method: 'error',
    params: { turnId: 'other-turn', willRetry: false, error: { message: 'fatal rpc error' } },
  });
  assert.ok(regEvents.some((e) => e.type === 'task_failed' && e.error === 'fatal rpc error'));
  assert.equal(reg.activeSessions.has('reg-s1'), false);
  assert.equal(reg.appServerBySession.has('reg-s1'), false);

  // thread/resume failure after initialize must NOT fall back to codex exec
  let fallbackSpawnCount = 0;
  const noFallback = new CodexAdapter(undefined, ((_cmd: string, args: string[]) => {
    fallbackSpawnCount += 1;
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stdin: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, killed: false,
      kill(this: any) { this.killed = true; this.exitCode = 0; queueMicrotask(() => this.emit('close', 0, null)); return true; },
    });
    if (args[0] === 'app-server') {
      child.stdin.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split(/\r?\n/).filter(Boolean)) {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            child.stdout.write(JSON.stringify({ id: msg.id, result: { serverInfo: { name: 'codex' } } }) + '\n');
          } else if (msg.method === 'thread/resume') {
            child.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'rollout missing' } }) + '\n');
          }
        }
      });
    }
    return child as any;
  }) as any);
  noFallback.probeCapabilities = async () => ({
    structuredEventStreaming: true, sessionResume: true, modelSelection: true,
    reasoningControl: true, toolCallEvents: true, interactiveApproval: true,
    usageInfo: true, cancellation: true, worktreeAwareness: true,
    headlessAuth: true, nativeSubAgent: false,
  });
  await assert.rejects(
    noFallback.spawnAgent({
      missionId: 'm-nf', taskId: 't-nf', role: 'builder', prompt: 'Resume',
      cwd: process.cwd(), providerSessionId: 'thr-missing', enableCoordinationMcp: false,
    }),
    /rollout missing/,
  );
  assert.equal(fallbackSpawnCount, 1, 'must not spawn codex exec fallback after app-server initialize succeeded');
  console.log('[PASS] Codex regression tests (dash separator, turn/started, PascalCase, BOM, error cleanup, no post-init fallback)');
}

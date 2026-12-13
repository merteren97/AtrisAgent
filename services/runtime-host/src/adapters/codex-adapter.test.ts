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
    'Implement the task',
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
    'Research the task',
  ],
  'Researcher Codex args explicitly preserve read-only, noninteractive approval, model, and reasoning configuration',
);

for (const role of ['orchestrator', 'researcher', 'reviewer', 'qa', 'builder', undefined]) {
  const sandbox = role && role !== 'builder' ? 'read-only' : 'workspace-write';
  const expected = ['exec', '--json', '--sandbox', sandbox, '-c', 'approval_policy="never"', '--skip-git-repo-check', 'Task'];
  assertEqual(buildCodexExecArgs({ role }, 'Task'), expected, `${role || 'Default'} role retains existing root permission policy`);
  assertEqual(buildCodexExecArgs({ role, planningControls: {} }, 'Task'), expected, `${role || 'Default'} role with empty planning controls retains existing policy`);
}
assertEqual(
  buildCodexExecArgs({ role: 'orchestrator', accessMode: 'workspace-write' }, 'Task')[3],
  'workspace-write',
  'Existing explicit accessMode still overrides root role defaults',
);

const modes: Array<[CodexPermissionMode, string, string, string]> = [
  ['read-only', 'read-only', 'on-request', 'user'],
  ['ask-for-approval', 'workspace-write', 'on-request', 'user'],
  ['approve-for-me', 'workspace-write', 'on-request', 'auto_review'],
  ['full-access', 'danger-full-access', 'never', 'user'],
];
for (const [mode, sandbox, policy, reviewer] of modes) {
  for (const role of ['researcher', 'orchestrator', 'builder']) {
    const prompt = 'Research only; do not modify content';
    assertEqual(
      buildCodexExecArgs({ role, accessMode: 'read-only', planningControls: { codexPermissionMode: mode }, model: 'chosen-model', reasoningLevel: 'high' }, prompt, ['-c', 'mcp_servers.atris.enabled=true']),
      ['exec', '--json', '--sandbox', sandbox, '-c', `approval_policy="${policy}"`, '-c', `approvals_reviewer="${reviewer}"`, '--skip-git-repo-check', '-c', 'mcp_servers.atris.enabled=true', '--model', 'chosen-model', '-c', 'model_reasoning_effort="high"', prompt],
      `${mode} explicitly overrides ${role} sandbox defaults with exact exec-supported arguments and preserves prompt/config`,
    );
  }
}

for (const value of ['', 'never', 'danger-full-access', 'FULL-ACCESS', 'full-access" --dangerously-bypass-approvals-and-sandbox', null, 1, {}, ['full-access']]) {
  assert.throws(() => buildCodexExecArgs({ planningControls: { codexPermissionMode: value as CodexPermissionMode } }, 'Task'), /^Error: Invalid Codex permission mode\.$/);
}
assertEqual(
  buildCodexExecArgs({ planningControls: { codexPermissionMode: 'read-only', approval_policy: 'never', args: ['--dangerously-bypass-approvals-and-sandbox'] } as SpawnAgentOptions['planningControls'] }, 'Task'),
  ['exec', '--json', '--sandbox', 'read-only', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="user"', '--skip-git-repo-check', 'Task'],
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

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcess } from 'child_process';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import { AntigravityAdapter } from './antigravity-adapter';
import {
  extractAntigravityStderrDiagnostics,
  formatAntigravityErrorDiagnostics,
  isUnityMcpToolName,
  parseAntigravityStreamLine,
} from './antigravity-stream';

function createFakeChild(): {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
} {
  const proc = new EventEmitter() as ChildProcess & EventEmitter;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  Object.assign(proc, {
    stdout,
    stderr,
    stdin,
    pid: 4242,
    killed: false,
    exitCode: null,
    signalCode: null,
    kill() {
      (proc as any).killed = true;
      return true;
    },
  });
  return {
    child: proc,
    stdout,
    stderr,
    emitClose(code: number | null, signal: NodeJS.Signals | null = null) {
      (proc as any).exitCode = code;
      (proc as any).signalCode = signal;
      proc.emit('close', code, signal);
    },
  };
}

function createSpawnTestAdapter(spawnCount: { value: number }, fakeChild: ChildProcess) {
  const bus = new LocalEventBus();
  const events: AgentEvent[] = [];
  bus.on('*', (event) => {
    events.push(event);
  });
  const adapter = new AntigravityAdapter(
    bus,
    {
      getHelpText: async () => 'Options:\n  --print, -p\n  --output-format stream-json\n  --sandbox\n  --mode',
      runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    },
    async () => {
      spawnCount.value += 1;
      return fakeChild;
    },
  );
  adapter.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
  return { adapter, events };
}

test('result INVALID_ARGUMENT/400 preserves code and exposes sanitized fieldViolations without leaking secrets', () => {
  const secretToken = 'REDACTION_TEST_VALUE_ONLY';
  const rawPromptSecret = 'PRIVATE_USER_PROMPT_DO_NOT_LEAK';
  const parsed = parseAntigravityStreamLine(JSON.stringify({
    event: 'result',
    result: {
      status: 'FAILED',
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message: `Invalid request using Bearer ${secretToken}`,
        apiKey: secretToken,
        request: { contents: [{ text: rawPromptSecret }] },
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.BadRequest',
            fieldViolations: [
              { field: 'tools[0].function_declarations[2].parameters', description: 'Must be an object schema.' },
              { field: 'headers.authorization', description: `Bearer ${secretToken}` },
            ],
          },
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'INVALID_SCHEMA',
            domain: 'googleapis.com',
            metadata: { leaked_secret: secretToken, raw_body: rawPromptSecret },
          },
        ],
      },
    },
  }));

  assert.equal(parsed.kind, 'result');
  if (parsed.kind !== 'result') return;
  assert.equal(parsed.success, false);
  assert.equal(parsed.errorCode, 400);
  assert.equal(parsed.errorStatus, 'INVALID_ARGUMENT');
  assert.ok(parsed.error?.includes('INVALID_ARGUMENT (400)'));
  assert.ok(parsed.error?.includes('tools[0].function_declarations[2].parameters: Must be an object schema.'));
  assert.ok(parsed.error?.includes('headers.authorization: [REDACTED]'));
  assert.ok(parsed.error?.includes('reason=INVALID_SCHEMA'));
  assert.ok(parsed.error?.includes('domain=googleapis.com'));
  assert.ok(!parsed.error?.includes(secretToken));
  assert.ok(!parsed.error?.includes(rawPromptSecret));
});

test('unhandled event:error stream line maps to terminal failure result with diagnostics', () => {
  const parsed = parseAntigravityStreamLine(JSON.stringify({
    event: 'error',
    conversation_id: 'conv-err-1',
    error: {
      code: 400,
      status: 'INVALID_ARGUMENT',
      message: 'Request contains an invalid argument.',
      details: [
        {
          fieldViolations: [
            { field: 'contents[0].parts[1].function_response.name', description: 'Must be non-empty.' },
          ],
        },
      ],
    },
  }));

  assert.equal(parsed.kind, 'result');
  if (parsed.kind !== 'result') return;
  assert.equal(parsed.success, false);
  assert.equal(parsed.errorCode, 400);
  assert.equal(parsed.errorStatus, 'INVALID_ARGUMENT');
  assert.equal(parsed.conversationId, 'conv-err-1');
  assert.ok(parsed.error?.includes('INVALID_ARGUMENT (400)'));
  assert.ok(parsed.error?.includes('contents[0].parts[1].function_response.name: Must be non-empty.'));
});

test('plain non-structured failure error stays unchanged and plain stderr returns undefined diagnostics', () => {
  const parsed = parseAntigravityStreamLine(JSON.stringify({
    event: 'result',
    result: { status: 'FAILED', error: { message: 'runtime failed' } },
  }));
  assert.equal(parsed.kind, 'result');
  if (parsed.kind === 'result') {
    assert.equal(parsed.success, false);
    assert.equal(parsed.error, 'runtime failed');
    assert.equal(parsed.errorDiagnostics, undefined);
  }
  assert.equal(extractAntigravityStderrDiagnostics('some ordinary warning line'), undefined);
});

test('distinguishes Unity MCP tool errors in step updates and error formatting', () => {
  assert.equal(isUnityMcpToolName('mcp__unity__run_tests'), true);
  assert.equal(isUnityMcpToolName('unity_mcp_get_scene'), true);
  assert.equal(isUnityMcpToolName('read_file'), false);

  const step = parseAntigravityStreamLine(JSON.stringify({
    event: 'step_update',
    step_update: {
      step_index: 3,
      step_type: 'tool_call',
      state: 'FAILED',
      tool_name: 'mcp__unity__run_tests',
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message: 'Unknown test filter.',
        details: [
          {
            fieldViolations: [{ field: 'filter.mode', description: 'Must be EditMode or PlayMode.' }],
          },
        ],
      },
    },
  }));
  assert.equal(step.kind, 'step');
  if (step.kind !== 'step') return;
  assert.equal(step.errorDiagnostics?.isUnityMcpToolError, true);
  assert.equal(step.errorDiagnostics?.isInvalidArgument, true);
  assert.ok(step.error?.includes('[Unity MCP tool error: mcp__unity__run_tests]'));
  assert.ok(step.error?.includes('INVALID_ARGUMENT (400)'));
  assert.ok(step.error?.includes('filter.mode: Must be EditMode or PlayMode.'));

  const formatted = formatAntigravityErrorDiagnostics(step.errorDiagnostics!);
  assert.ok(formatted.includes('[Unity MCP tool error: mcp__unity__run_tests]'));
});

test('adapter handles unhandled event:error without retrying and preserves error code', async () => {
  const spawnCount = { value: 0 };
  const fake = createFakeChild();
  const { adapter, events } = createSpawnTestAdapter(spawnCount, fake.child);

  const session = await adapter.spawnAgent({
    missionId: 'm-diag-1',
    taskId: 't-diag-1',
    role: 'builder',
    prompt: 'hello',
    cwd: process.cwd(),
  });

  fake.stdout.write(`${JSON.stringify({
    event: 'error',
    error: {
      code: 400,
      status: 'INVALID_ARGUMENT',
      message: 'Bad request payload.',
      details: [{ fieldViolations: [{ field: 'tools[0].parameters', description: 'Invalid JSON schema' }] }],
    },
  })}\n`);
  fake.emitClose(1);

  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(spawnCount.value, 1, 'must not automatically retry on INVALID_ARGUMENT/400');
  const failedEvents = events.filter((event) => event.type === 'task_failed' && event.agentInstanceId === session.id);
  assert.equal(failedEvents.length, 1);
  const failed = failedEvents[0] as Extract<AgentEvent, { type: 'task_failed' }>;
  assert.ok(failed.error.includes('INVALID_ARGUMENT (400)'));
  assert.ok(failed.error.includes('tools[0].parameters: Invalid JSON schema'));
});

test('adapter enriches generic result failure with sanitized stderr structured diagnostics', async () => {
  const secretValue = 'AIzaSyTestSecretKeyValue1234567890abcd';
  const rawBodyMarker = 'SENSITIVE_PAYLOAD_MARKER_XYZ';
  const spawnCount = { value: 0 };
  const fake = createFakeChild();
  const { adapter, events } = createSpawnTestAdapter(spawnCount, fake.child);

  const session = await adapter.spawnAgent({
    missionId: 'm-diag-2',
    taskId: 't-diag-2',
    role: 'builder',
    prompt: 'hello',
    cwd: process.cwd(),
  });

  fake.stderr.write(`API error: ${JSON.stringify({
    error: {
      code: 400,
      status: 'INVALID_ARGUMENT',
      message: 'Request contains an invalid argument.',
      api_key: secretValue,
      request: { contents: [{ text: rawBodyMarker }] },
      details: [{ fieldViolations: [{ field: 'contents[0].parts[0].text', description: 'Invalid encoding' }] }],
    },
  })}\n`);
  fake.stdout.write(`${JSON.stringify({
    event: 'result',
    result: { status: 'FAILED', error: { message: 'Request failed' } },
  })}\n`);
  fake.emitClose(1);

  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(spawnCount.value, 1);
  const failed = events.find((event) => event.type === 'task_failed' && event.agentInstanceId === session.id) as Extract<AgentEvent, { type: 'task_failed' }>;
  assert.ok(failed);
  assert.ok(failed.error.includes('INVALID_ARGUMENT (400)'));
  assert.ok(failed.error.includes('contents[0].parts[0].text: Invalid encoding'));
  assert.ok(!failed.error.includes(secretValue));
  assert.ok(!failed.error.includes(rawBodyMarker));
});

test('adapter non-zero exit replaces raw structured stderr JSON with sanitized diagnostics', async () => {
  const secretValue = 'sk-never-leak-this-secret-987654321';
  const rawBodyMarker = 'RAW_CONTEXT_NEVER_LEAK';
  const spawnCount = { value: 0 };
  const fake = createFakeChild();
  const { adapter, events } = createSpawnTestAdapter(spawnCount, fake.child);

  const session = await adapter.spawnAgent({
    missionId: 'm-diag-3',
    taskId: 't-diag-3',
    role: 'builder',
    prompt: 'hello',
    cwd: process.cwd(),
  });

  fake.stderr.write(`${JSON.stringify({
    error: {
      code: 400,
      status: 'INVALID_ARGUMENT',
      message: `Invalid request (key=${secretValue})`,
      request: { contents: [{ text: rawBodyMarker }] },
      details: [{ fieldViolations: [{ field: 'tools[1].name', description: 'Contains invalid characters' }] }],
    },
  })}\n`);
  fake.emitClose(1);

  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(spawnCount.value, 1);
  const failed = events.find((event) => event.type === 'task_failed' && event.agentInstanceId === session.id) as Extract<AgentEvent, { type: 'task_failed' }>;
  assert.ok(failed);
  assert.equal(failed.exitCode, 1);
  assert.ok(failed.error.includes('INVALID_ARGUMENT (400)'));
  assert.ok(failed.error.includes('tools[1].name: Contains invalid characters'));
  assert.ok(!failed.error.includes(secretValue));
  assert.ok(!failed.error.includes(rawBodyMarker));
});

test('adapter tags Unity MCP tool step errors in tool_call_completed events', async () => {
  const spawnCount = { value: 0 };
  const fake = createFakeChild();
  const { adapter, events } = createSpawnTestAdapter(spawnCount, fake.child);

  const session = await adapter.spawnAgent({
    missionId: 'm-diag-4',
    taskId: 't-diag-4',
    role: 'builder',
    prompt: 'hello',
    cwd: process.cwd(),
  });

  fake.stdout.write(`${JSON.stringify({
    event: 'step_update',
    step_update: {
      step_index: 1,
      step_type: 'tool_call',
      state: 'ERROR',
      tool_name: 'mcp_unity_scene_query',
      error: 'Scene bridge disconnected',
    },
  })}\n`);
  fake.emitClose(0);

  await new Promise((resolve) => setTimeout(resolve, 25));

  const toolDone = events.find(
    (event) => event.type === 'tool_call_completed' && event.agentInstanceId === session.id,
  ) as Extract<AgentEvent, { type: 'tool_call_completed' }>;
  assert.ok(toolDone);
  assert.equal(toolDone.success, false);
  assert.ok(String(toolDone.result).includes('[Unity MCP tool error: mcp_unity_scene_query]'));
  assert.ok(String(toolDone.result).includes('Scene bridge disconnected'));
});

test('preserves whitespace-only streaming deltas for text and thinking', () => {
  const stepSpace = parseAntigravityStreamLine(JSON.stringify({
    event: 'step_update',
    step_update: { step_index: 1, step_type: 'agent_response', text_delta: ' ', thinking_delta: '\n' },
  }));
  assert.equal(stepSpace.kind, 'step');
  if (stepSpace.kind !== 'step') return;
  assert.equal(stepSpace.content, ' ');
  assert.equal(stepSpace.contentIsDelta, true);
  assert.equal(stepSpace.thinking, '\n');
});

test('result envelope handles non-standard statuses and explicit failure overrides success:true', () => {
  const ok = parseAntigravityStreamLine(JSON.stringify({ event: 'result', result: { status: 'ok', response: 'hi' } }));
  assert.equal(ok.kind, 'result');
  if (ok.kind === 'result') assert.equal(ok.success, true);

  for (const status of ['incomplete', 'partial', 'timeout', 'max_turns', 'interrupted', 'aborted']) {
    const res = parseAntigravityStreamLine(JSON.stringify({ event: 'result', result: { status, success: true } }));
    assert.equal(res.kind, 'result', `status ${status} must not be malformed`);
    if (res.kind === 'result') assert.equal(res.success, false, `status ${status} must infer success: false`);
  }

  const structuredNoMsg = parseAntigravityStreamLine(JSON.stringify({
    event: 'result',
    result: { status: 'FAILED', error: { status: 'RESOURCE_EXHAUSTED', code: 429 } },
  }));
  assert.equal(structuredNoMsg.kind, 'result');
  if (structuredNoMsg.kind === 'result') {
    assert.equal(structuredNoMsg.success, false);
    assert.ok(structuredNoMsg.error?.includes('RESOURCE_EXHAUSTED'));
  }

  const unknownStatus = parseAntigravityStreamLine(JSON.stringify({
    event: 'result',
    result: { status: 'pending' },
  }));
  assert.equal(unknownStatus.kind, 'malformed');
});

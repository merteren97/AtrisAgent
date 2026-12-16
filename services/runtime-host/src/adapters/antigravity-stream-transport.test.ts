import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AntigravityStreamTransport,
  MAX_QUEUED_TURNS,
  MAX_STREAM_BUFFER_CHARS,
  MAX_TURN_OUTPUT_CHARS,
  buildAntigravityStreamArgs,
  canonicalizeAntigravityCwd,
  type AntigravityTransportTerminalOutcome,
} from './antigravity-stream-transport';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atris agy-ğüş-'));
const workspaceA = path.join(tempRoot, 'ws alpha');
const workspaceB = path.join(tempRoot, 'ws beta');
fs.mkdirSync(workspaceA, { recursive: true });
fs.mkdirSync(workspaceB, { recursive: true });

const mockChildScript = path.join(tempRoot, 'mock agy child.cjs');
fs.writeFileSync(
  mockChildScript,
  [
    "'use strict';",
    "const readline = require('node:readline');",
    "const args = process.argv.slice(2);",
    "const mode = process.env.MOCK_AGY_MODE || 'normal';",
    "if (mode === 'hang_silent') {",
    "  setInterval(() => {}, 1000);",
    "}",
    "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
    "if (mode === 'init_immediate') {",
    "  send({ event: 'init', conversation_id: 'conv-init-1', init: { cwd: process.cwd(), args } });",
    "} else if (mode === 'session_event') {",
    "  send({ event: 'session', session_id: 'conv-session-2' });",
    "}",
    "let turnNum = 0;",
    "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', (line) => {",
    "  if (!line.trim()) return;",
    "  let msg;",
    "  try { msg = JSON.parse(line); } catch { return; }",
    "  if (msg.event !== 'user' || !msg.message || !msg.message.content) return;",
    "  turnNum += 1;",
    "  const prompt = String(msg.message.content);",
    "  if (prompt === 'SPLIT_UTF8') {",
    "    const full = JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'Merhaba ğüşiöç 🚀' } }) + '\\n';",
    "    const buf = Buffer.from(full, 'utf8');",
    "    const splitIdx = buf.indexOf(Buffer.from('ğ', 'utf8')) + 1;",
    "    process.stdout.write(buf.subarray(0, splitIdx));",
    "    setTimeout(() => {",
    "      process.stdout.write(buf.subarray(splitIdx));",
    "      send({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-init-1', response: 'Merhaba ğüşiöç 🚀' } });",
    "    }, 15);",
    "    return;",
    "  }",
    "  if (prompt === 'OVERSIZE_LINE') {",
    "    const oversized = 'x'.repeat(" + String(MAX_STREAM_BUFFER_CHARS + 1024) + ") + '\\n';",
    "    process.stdout.write(oversized);",
    "    send({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'after-oversize' } });",
    "    send({ event: 'result', result: { status: 'SUCCESS', response: 'after-oversize' } });",
    "    return;",
    "  }",
    "  if (prompt === 'CRASH_MID_TURN') {",
    "    send({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'RUNNING', text_delta: 'partial' } });",
    "    process.stderr.write('simulated fatal crash\\n');",
    "    setTimeout(() => process.exit(7), 20);",
    "    return;",
    "  }",
    "  if (prompt === 'HOLD_TURN') {",
    "    send({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'RUNNING', text_delta: 'working...' } });",
    "    return;",
    "  }",
    "  if (prompt.startsWith('DELAY:')) {",
    "    setTimeout(() => {",
    "      send({ event: 'step_update', step_update: { step_index: turnNum, step_type: 'agent_response', state: 'DONE', text_delta: 'reply-' + turnNum + ':' + prompt } });",
    "      send({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-init-1', response: 'reply-' + turnNum + ':' + prompt } });",
    "    }, 35);",
    "    return;",
    "  }",
    "  send({ event: 'step_update', step_update: { step_index: turnNum, step_type: 'agent_response', state: 'DONE', text_delta: 'pid=' + process.pid + ' turn=' + turnNum + ' ' + prompt } });",
    "  send({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-init-1', response: 'pid=' + process.pid + ' turn=' + turnNum + ' ' + prompt } });",
    "});",
  ].join('\n'),
  'utf8',
);

const mockAgyShim = path.join(tempRoot, process.platform === 'win32' ? 'mock agy.ps1' : 'mock-agy');
if (process.platform === 'win32') {
  fs.writeFileSync(
    mockAgyShim,
    `\uFEFF& ${JSON.stringify(process.execPath)} ${JSON.stringify(mockChildScript)} @args\r\nexit $LASTEXITCODE\r\n`,
    'utf8',
  );
} else {
  fs.writeFileSync(
    mockAgyShim,
    `#!/bin/sh\nexec "${process.execPath}" "${mockChildScript}" "$@"\n`,
    'utf8',
  );
  fs.chmodSync(mockAgyShim, 0o755);
}

test.after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Ignore Windows lock during test teardown.
  }
});

test('never passes --effort to Antigravity CLI', () => {
  assert.throws(
    () => buildAntigravityStreamArgs(['--sandbox', '--effort', 'high']),
    /does not accept `--effort`/,
  );
  assert.throws(
    () => buildAntigravityStreamArgs(['--effort=medium']),
    /does not accept `--effort`/,
  );
  assert.throws(
    () => new AntigravityStreamTransport({
      executable: mockAgyShim,
      args: ['--effort', 'high'],
      cwd: workspaceA,
      profileId: 'default',
      policyFingerprint: 'fp-1',
    }),
    /does not accept `--effort`/,
  );

  const built = buildAntigravityStreamArgs(['--sandbox', '--mode', 'plan', '--model', 'gemini-3.8-flash-high', '--print', 'ignored']);
  assert.deepEqual(built, [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--sandbox', '--mode', 'plan', '--model', 'gemini-3.8-flash-high',
  ]);
});

test('handles NDJSON handshake, multi-turn continuation without respawn, and split UTF-8 chunks', async () => {
  let handshakeId: string | undefined;
  const transport = new AntigravityStreamTransport({
    executable: mockAgyShim,
    args: ['--sandbox', '--mode', 'plan'],
    cwd: workspaceA,
    env: { MOCK_AGY_MODE: 'init_immediate' },
    profileId: 'prof-1',
    policyFingerprint: 'fp-alpha',
    onHandshake: (id) => { handshakeId = id; },
  });

  await transport.start({ waitForHandshake: true, handshakeTimeoutMs: 3_000 });
  assert.equal(transport.hasHandshake, true);
  assert.equal(transport.sessionId, 'conv-init-1');
  assert.equal(handshakeId, 'conv-init-1');
  const initialPid = transport.processPid;
  assert.ok(initialPid && initialPid > 0);

  const r1 = await transport.sendTurn('hello one');
  assert.equal(r1.providerSessionId, 'conv-init-1');
  const childPidMatch = /^pid=(\d+) turn=1 hello one$/.exec(r1.content);
  assert.ok(childPidMatch, `expected child pid output, got: ${r1.content}`);
  const innerChildPid = childPidMatch[1];

  const r2 = await transport.sendTurn('hello two', {
    profileId: 'prof-1',
    cwd: path.join(workspaceB, '..', 'ws alpha'),
    policyFingerprint: 'fp-alpha',
  });
  assert.equal(r2.content, `pid=${innerChildPid} turn=2 hello two`);
  assert.equal(transport.processPid, initialPid, 'continuation turn reuses live child process');

  const streamedDeltas: string[] = [];
  const r3 = await transport.sendTurn('SPLIT_UTF8', {
    onEvent: (parsed) => {
      if (parsed.kind === 'step' && parsed.content) streamedDeltas.push(parsed.content);
    },
  });
  assert.equal(r3.content, 'Merhaba ğüşiöç 🚀');
  assert.deepEqual(streamedDeltas, ['Merhaba ğüşiöç 🚀']);

  // Oversized line (> 2 MiB) is dropped safely without breaking subsequent NDJSON events.
  const r4 = await transport.sendTurn('OVERSIZE_LINE');
  assert.equal(r4.content, 'after-oversize');

  await transport.close();
  assert.equal(transport.isAlive, false);
});

test('tracks providerSessionId from session event and rejects cross-context continuation', async () => {
  const fullContext = {
    profileId: 'prof-a',
    canonicalCwd: canonicalizeAntigravityCwd(workspaceA),
    policyFingerprint: 'fp-a',
    model: 'gemini-3.8-flash-high',
    role: 'builder',
    missionId: 'm-a',
    controlPlaneKey: 'grant:alpha',
  };
  const transport = new AntigravityStreamTransport({
    executable: mockAgyShim,
    args: [],
    cwd: workspaceA,
    env: { MOCK_AGY_MODE: 'session_event' },
    profileId: fullContext.profileId,
    policyFingerprint: fullContext.policyFingerprint,
    model: fullContext.model,
    role: fullContext.role,
    missionId: fullContext.missionId,
    controlPlaneKey: fullContext.controlPlaneKey,
  });

  await transport.start({ waitForHandshake: true, handshakeTimeoutMs: 3_000 });
  assert.equal(transport.sessionId, 'conv-session-2');
  assert.equal(transport.matchesContext(fullContext), true);
  assert.equal(transport.matchesContext({ ...fullContext, profileId: 'prof-b' }), false);
  assert.equal(transport.matchesContext({ ...fullContext, canonicalCwd: canonicalizeAntigravityCwd(workspaceB) }), false);
  assert.equal(transport.matchesContext({ ...fullContext, policyFingerprint: 'fp-b' }), false);
  assert.equal(transport.matchesContext({ ...fullContext, model: 'gemini-3.8-flash-low' }), false);
  assert.equal(transport.matchesContext({ ...fullContext, role: 'reviewer' }), false);
  assert.equal(transport.matchesContext({ ...fullContext, missionId: 'm-b' }), false);
  assert.equal(transport.matchesContext({ ...fullContext, controlPlaneKey: 'grant:beta' }), false);
  // Incomplete contexts must always fail closed
  assert.equal(transport.matchesContext({ ...fullContext, policyFingerprint: '' }), false);
  assert.equal(transport.matchesContext({ ...fullContext, canonicalCwd: '' }), false);
  assert.equal(transport.matchesContext({ ...fullContext, controlPlaneKey: '' }), false);
  assert.equal(transport.matchesContext({ profileId: fullContext.profileId, canonicalCwd: fullContext.canonicalCwd, policyFingerprint: fullContext.policyFingerprint }), false);

  await assert.rejects(
    transport.sendTurn('cross-workspace', { cwd: workspaceB }),
    /context mismatch/,
  );
  await assert.rejects(
    transport.sendTurn('cross-policy', { policyFingerprint: 'fp-other' }),
    /context mismatch/,
  );
  await assert.rejects(
    transport.sendTurn('cross-role', { role: 'reviewer' }),
    /context mismatch/,
  );
  await assert.rejects(
    transport.sendTurn('cross-mission', { missionId: 'm-other' }),
    /context mismatch/,
  );
  await assert.rejects(
    transport.sendTurn('cross-grant', { controlPlaneKey: 'grant:other' }),
    /context mismatch/,
  );

  await transport.close();
});

test('serializes concurrent turns with queue policy and rejects with reject policy', async () => {
  const queuedTransport = new AntigravityStreamTransport({
    executable: mockAgyShim,
    args: [],
    cwd: workspaceA,
    env: { MOCK_AGY_MODE: 'init_immediate' },
    profileId: 'prof-q',
    policyFingerprint: 'fp-q',
    queuePolicy: 'queue',
  });
  await queuedTransport.start({ waitForHandshake: true });
  const p1 = queuedTransport.sendTurn('DELAY:first');
  const p2 = queuedTransport.sendTurn('DELAY:second');
  assert.equal(queuedTransport.isTurnActive, true);
  assert.equal(queuedTransport.queuedTurnCount, 1);
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.content, 'reply-1:DELAY:first');
  assert.equal(res2.content, 'reply-2:DELAY:second');
  await queuedTransport.close();

  const rejectTransport = new AntigravityStreamTransport({
    executable: mockAgyShim,
    args: [],
    cwd: workspaceA,
    env: { MOCK_AGY_MODE: 'init_immediate' },
    profileId: 'prof-r',
    policyFingerprint: 'fp-r',
    queuePolicy: 'reject',
  });
  await rejectTransport.start({ waitForHandshake: true });
  const first = rejectTransport.sendTurn('DELAY:only');
  await assert.rejects(
    rejectTransport.sendTurn('concurrent'),
    /already has an active turn/,
  );
  assert.equal((await first).content, 'reply-1:DELAY:only');
  await rejectTransport.close();
});

test('cancels cleanly, emits terminal outcome once, and reports unexpected disconnects once', async () => {
  const cancelOutcomes: AntigravityTransportTerminalOutcome[] = [];
  const cancelTransport = new AntigravityStreamTransport({
    executable: mockAgyShim,
    args: [],
    cwd: workspaceA,
    env: { MOCK_AGY_MODE: 'init_immediate' },
    profileId: 'prof-c',
    policyFingerprint: 'fp-c',
    onTerminal: (outcome) => { cancelOutcomes.push(outcome); },
  });
  await cancelTransport.start({ waitForHandshake: true });
  const activeTurn = cancelTransport.sendTurn('HOLD_TURN');
  const queuedTurn = cancelTransport.sendTurn('QUEUED_TURN');
  await new Promise((r) => setTimeout(r, 30));

  const activeTurnCheck = assert.rejects(activeTurn, /user aborted/);
  const queuedTurnCheck = assert.rejects(queuedTurn, /user aborted/);
  await Promise.all([
    cancelTransport.cancel('user aborted'),
    cancelTransport.cancel('duplicate cancel'),
  ]);
  await activeTurnCheck;
  await queuedTurnCheck;
  assert.equal(cancelOutcomes.length, 1);
  assert.equal(cancelOutcomes[0].kind, 'cancelled');
  assert.equal(cancelTransport.isAlive, false);

  const crashOutcomes: AntigravityTransportTerminalOutcome[] = [];
  const crashTransport = new AntigravityStreamTransport({
    executable: mockAgyShim,
    args: [],
    cwd: workspaceA,
    env: { MOCK_AGY_MODE: 'init_immediate' },
    profileId: 'prof-crash',
    policyFingerprint: 'fp-crash',
    onTerminal: (outcome) => { crashOutcomes.push(outcome); },
  });
  await crashTransport.start({ waitForHandshake: true });
  await assert.rejects(
    crashTransport.sendTurn('CRASH_MID_TURN'),
    /exited with code 7[\s\S]*simulated fatal crash/,
  );
  assert.equal(crashOutcomes.length, 1);
  assert.equal(crashOutcomes[0].kind, 'failed');
  assert.equal(crashTransport.isAlive, false);
});

test('P1-08: redacts Bearer secrets split across stderr chunks via carryover buffer', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const fakeChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 99101,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill() { this.killed = true; return true; },
  });

  const stderrChunks: string[] = [];
  const transport = new AntigravityStreamTransport({
    executable: 'mock-agy',
    cwd: workspaceA,
    profileId: 'prof-redact',
    policyFingerprint: 'fp-redact',
    model: 'gemini-3.8-flash-high',
    role: 'builder',
    missionId: 'm-redact',
    controlPlaneKey: 'none',
    spawnProcess: (async () => fakeChild as any) as any,
    terminateProcess: (async () => { fakeChild.exitCode = 0; }) as any,
    onStderr: (chunk) => { stderrChunks.push(chunk); },
  });

  await transport.start();
  const turnPromise = transport.sendTurn('hello');

  // Split "Authorization: Bearer secret_split_token" right after "Bearer " across two chunks
  fakeChild.stderr.write(Buffer.from('Authorization: Bearer ', 'utf8'));
  assert.equal(stderrChunks.join('').includes('secret_split_token'), false);
  fakeChild.stderr.write(Buffer.from('secret_split_token\n', 'utf8'));
  fakeChild.exitCode = 1;
  fakeChild.emit('close', 1, null);

  await assert.rejects(turnPromise, (err: Error) => {
    assert.equal(err.message.includes('secret_split_token'), false, 'secret split across chunks must not leak into error');
    assert.equal(err.message.includes('[REDACTED]'), true, 'redacted marker should be present');
    return true;
  });
  const combinedStderr = stderrChunks.join('');
  assert.equal(combinedStderr.includes('secret_split_token'), false, 'secret split across chunks must not leak to onStderr');
  assert.equal(combinedStderr.includes('[REDACTED]'), true);
});

test('P1-09: startup cancellation terminates newly spawned child immediately without leaking', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  let resolveSpawn!: (child: any) => void;
  const fakeChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 99102,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill() { this.killed = true; return true; },
  });
  const terminatedPids: number[] = [];

  const transport = new AntigravityStreamTransport({
    executable: 'mock-agy',
    cwd: workspaceA,
    profileId: 'prof-cancel-race',
    policyFingerprint: 'fp-cancel',
    model: 'gemini-3.8-flash-high',
    role: 'builder',
    missionId: 'm-cancel',
    controlPlaneKey: 'none',
    spawnProcess: (() => new Promise((resolve) => { resolveSpawn = resolve; })) as any,
    terminateProcess: (async (child: any) => {
      terminatedPids.push(child.pid);
      child.exitCode = 0;
    }) as any,
  });

  const startPromise = transport.start();
  const cancelPromise = transport.cancel('aborted while spawning');
  // Resolve spawn after cancel was initiated
  resolveSpawn(fakeChild);

  await assert.rejects(startPromise, /cancelled|closed/i);
  await cancelPromise;
  assert.deepEqual(terminatedPids, [99102], 'child spawned during in-flight cancel must be terminated immediately');
});

test('P2-01: caps aggregate per-turn output and rejects queued turn overflow cleanly', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const fakeChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 99103,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill() { this.killed = true; return true; },
  });

  const transport = new AntigravityStreamTransport({
    executable: 'mock-agy',
    cwd: workspaceA,
    profileId: 'prof-cap',
    policyFingerprint: 'fp-cap',
    model: 'gemini-3.8-flash-high',
    role: 'builder',
    missionId: 'm-cap',
    controlPlaneKey: 'none',
    queuePolicy: 'queue',
    spawnProcess: (async () => fakeChild as any) as any,
    terminateProcess: (async (child: any) => {
      child.exitCode = 0;
      queueMicrotask(() => child.emit('close', 0, null));
    }) as any,
  });

  await transport.start();

  // Check aggregate output cap (512 KiB)
  const bigChunk = 'A'.repeat(128 * 1024);
  const bigTurn = transport.sendTurn('big');
  for (let i = 0; i < 6; i += 1) {
    fakeChild.stdout.write(`${JSON.stringify({
      event: 'step_update',
      step_update: { step_index: i + 1, step_type: 'agent_response', state: 'RUNNING', text_delta: bigChunk },
    })}\n`);
  }
  fakeChild.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } })}\n`);
  const bigResult = await bigTurn;
  assert.equal(bigResult.content.length, MAX_TURN_OUTPUT_CHARS);

  // Check queue cap (MAX_QUEUED_TURNS = 16)
  const active = transport.sendTurn('active');
  const queued: Promise<any>[] = [];
  for (let i = 0; i < MAX_QUEUED_TURNS; i += 1) {
    queued.push(transport.sendTurn(`queued-${i}`));
  }
  await assert.rejects(
    transport.sendTurn('overflow'),
    /queue limit/i,
  );

  await transport.cancel('done');
  await Promise.allSettled([active, ...queued]);
});

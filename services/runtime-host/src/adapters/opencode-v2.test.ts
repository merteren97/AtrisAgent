import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import {
  MAX_TURN_OUTPUT_CHARS,
  OpenCodeAdapter,
  buildOpenCodeControlPlaneKey,
  buildOpenCodeServerKey,
  canonicalizeOpenCodeCwd,
  mergeOpenCodeConfigContent,
} from './opencode-adapter';
import { configureRuntimeControlPlaneBridge } from '../control-plane';
import { translatePermissionForRuntime } from '../permission-translator';
import { hasOpenCodeConnections, isOpenCodeV2, v2FormAnswer, v2ModelRef, v2Models, v2Questions, v2Reasoning } from './opencode-v2';
import { stripPowerShellClixml } from '../runtime-utils';

// 1. Unit tests for opencode-v2 helpers
assert.equal(isOpenCodeV2('opencode v2.4.1'), true);
assert.equal(isOpenCodeV2('opencode/2.4.1'), true);
assert.equal(isOpenCodeV2('opencode-2.0.0'), true);
assert.equal(isOpenCodeV2('2.0.0'), true);
assert.equal(isOpenCodeV2('1.4.0'), false);
assert.equal(isOpenCodeV2(undefined), false);

assert.deepEqual(v2ModelRef('google/gemini-4-neon', 'high'), {
  providerID: 'google',
  id: 'gemini-4-neon',
  variant: 'high',
});
assert.deepEqual(v2ModelRef('openai/gpt-6.2-sol#medium'), {
  providerID: 'openai',
  id: 'gpt-6.2-sol',
});
assert.throws(() => v2ModelRef('invalid-model'));

const parsedModels = v2Models({
  data: [
    { id: 'gemini-4-neon', providerID: 'google', name: 'Gemini 4 Neon', enabled: true, variants: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'unknown' }] },
    { id: 'disabled-model', providerID: 'google', enabled: false },
  ],
});
assert.equal(parsedModels.length, 1);
assert.deepEqual(v2Reasoning(parsedModels[0]), ['low', 'medium', 'high']);

assert.equal(hasOpenCodeConnections([{ id: 'google', connections: [{ type: 'credential', method: 'key' }] }]), true);
assert.equal(hasOpenCodeConnections([{ id: 'openai', connections: [{ type: 'credential', method: 'oauth' }, { type: 'env', name: 'OPENAI_API_KEY' }] }]), true);
assert.equal(hasOpenCodeConnections([{ id: 'openai', connections: [{ type: 'credential', status: { status: 'needs_auth' } }] }]), false);
assert.equal(hasOpenCodeConnections([{ id: 'xai', connections: [] }]), false);

const fields = [
  { key: 'mode', type: 'string', title: 'Mode', options: [{ value: 'fast', label: 'Fast' }, { value: 'safe', label: 'Safe' }] },
  { key: 'confirm', type: 'boolean', title: 'Confirm' },
  { key: 'retries', type: 'integer', title: 'Retries' },
];
const qs = v2Questions(fields, 'Setup');
assert.equal(qs?.length, 3);
assert.deepEqual(v2FormAnswer(fields, [['Fast'], ['true'], ['3']]), { mode: 'fast', confirm: true, retries: 3 });
assert.throws(() => v2FormAnswer(fields, [undefined as any, ['true'], ['3']]), /array of strings/);
assert.throws(() => v2FormAnswer(fields, [['Fast'], [123 as any], ['3']]), /array of strings/);

// 2. CLIXML stripping defense
const dirty = '#< CLIXML ERROR Unrecognized flag: --refresh in command opencode models <Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><MS><AV>Preparing modules for first use.</AV></MS></Obj></Objs>';
assert.equal(stripPowerShellClixml(dirty), 'ERROR Unrecognized flag: --refresh in command opencode models');
assert.equal(stripPowerShellClixml('plain output'), 'plain output');

// 3. Mock OpenCode v2.4.1 HTTP + SSE server integration test
async function testV2AdapterAgainstMockServer(): Promise<void> {
  let modelCalls = 0;
  let integrationCalls = 0;
  const recordedRequests: Array<{ method: string; url: string; body: any }> = [];
  let sseResponse: http.ServerResponse | undefined;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : undefined;
    recordedRequests.push({ method: req.method || 'GET', url: req.url || '/', body });

    // Unprefixed paths return SPA HTML in OpenCode v2.4.1!
    if (!req.url?.startsWith('/api/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>SPA</body></html>');
      return;
    }
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.4.1', pid: 1234 }));
      return;
    }
    if (req.url === '/api/model') {
      modelCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // Simulate initial empty hydration on call 1, hydrated models on call 2
      res.end(JSON.stringify({
        location: { directory: process.cwd() },
        data: modelCalls === 1 ? [] : [
          {
            id: 'gemini-4-neon',
            providerID: 'google',
            name: 'Gemini 4 Neon',
            enabled: true,
            variants: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }],
            capabilities: { input: ['text', 'image'], output: ['text'] },
            limit: { context: 1048576, output: 65536 },
          },
        ],
      }));
      return;
    }
    if (req.url === '/api/integration') {
      integrationCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        location: { directory: process.cwd() },
        data: integrationCalls === 1 ? [] : [{ id: 'google', connections: [{ type: 'credential', method: 'key' }] }],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id: 'ses_v2_test' } }));
      return;
    }
    if (req.method === 'GET' && req.url === '/api/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('data: {"id":"evt_0","type":"server.connected","data":{}}\n\n');
      sseResponse = res;
      return;
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_v2_test/prompt') {
      // OpenCode v2 /prompt enforces additionalProperties: false and only accepts { text, ... }
      assert.deepEqual(Object.keys(body), ['text']);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id: 'msg_1' } }));
      setTimeout(() => {
        sseResponse?.write(`data: ${JSON.stringify({ type: 'session.text.delta', data: { sessionID: 'ses_v2_test', delta: 'Hi v2' } })}\n\n`);
        sseResponse?.write(`data: ${JSON.stringify({ type: 'form.created', data: { form: { id: 'frm_9', sessionID: 'ses_v2_test', title: 'Approve', fields: [{ key: 'ok', type: 'boolean', title: 'Continue?' }] } } })}\n\n`);
      }, 20);
      return;
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_v2_test/permission/perm_1/reply') {
      assert.deepEqual(body, { decision: 'once' });
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_v2_test/form/frm_9/reply') {
      assert.deepEqual(body, { answer: { ok: true } });
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_v2_test/interrupt') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ interrupted: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const eventBus = new LocalEventBus();
  const events: any[] = [];
  eventBus.on('*', (e) => { events.push(e); });

  const adapter = new OpenCodeAdapter(eventBus);
  const fakeProcess = { exitCode: null, killed: false, pid: undefined } as any;
  const mockServer = {
    key: 'default::mock',
    profileId: 'default',
    cwd: process.cwd(),
    url: `http://127.0.0.1:${port}`,
    username: 'opencode',
    password: 'secret',
    process: fakeProcess,
    version: '2.4.1',
    diagnostics: '',
  };
  (adapter as any).servers.set(mockServer.key, mockServer);
  (adapter as any).ensureServer = async () => mockServer;
  (adapter as any).discoverInstallation = async () => ({ installed: true, path: 'opencode', version: 'opencode v2.4.1' });

  try {
    // Hydration retry on /api/model + clean routeLabel (no mojibake '?')
    const descriptors = await adapter.discoverModels('default');
    assert.equal(descriptors.length, 1);
    assert.equal(descriptors[0].runtimeModelId, 'google/gemini-4-neon');
    assert.equal(descriptors[0].routeLabel, 'OpenCode · google');
    assert.deepEqual(descriptors[0].supportedReasoning, ['low', 'medium', 'high']);
    assert.equal(modelCalls, 2);

    // Hydration retry on /api/integration
    const authStatus = await adapter.verifyAuthentication('default');
    assert.equal(authStatus, 'connected');
    assert.equal(integrationCalls, 2);

    // Spawn agent using v2 /api/session, /api/event, /api/session/:id/prompt
    const session = await adapter.spawnAgent({
      missionId: 'm1',
      taskId: 't1',
      role: 'builder',
      model: 'google/gemini-4-neon',
      reasoningLevel: 'high',
      prompt: 'Hello OpenCode v2',
      cwd: process.cwd(),
    });
    assert.equal(session.runtimeSessionId, 'ses_v2_test');

    // Health check uses /api/info
    assert.equal(await adapter.probeSessionResponsiveness(session.id), true);

    // Wait for SSE text_delta + form.created -> question_asked
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(events.some((e) => e.type === 'text_delta' && e.content === 'Hi v2'));
    assert.ok(events.some((e) => e.type === 'question_asked' && e.requestId === 'frm_9'));

    // Reply to v2 form (204 No Content) and approval (/api/session/:id/permission/:id/reply)
    await adapter.respondToQuestion(session.id, 'frm_9', [['true']]);
    assert.ok(events.some((e) => e.type === 'question_replied' && e.requestId === 'frm_9'));
    await adapter.respondToApproval(`${session.id}:perm_1`, 'approved');

    // Cancel uses /api/session/:id/interrupt
    await adapter.cancel(session.id);
    assert.ok(recordedRequests.some((r) => r.method === 'POST' && r.url === '/api/session/ses_v2_test/interrupt'));
    assert.ok(recordedRequests.some((r) => r.method === 'POST' && r.url === '/api/session' && r.body?.model?.id === 'gemini-4-neon' && r.body?.model?.variant === 'high'));
  } finally {
    sseResponse?.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

await testV2AdapterAgainstMockServer();

async function testV2ResumeEnforcesAgentMode(): Promise<void> {
  let sessionSeq = 0;
  const createdSessions: Array<{ id: string; agent?: string }> = [];
  const probedSessions: string[] = [];
  const promptedSessions: string[] = [];
  const knownSessions = new Set<string>(['ses_v2_unknown']);
  const sseResponses: http.ServerResponse[] = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : undefined;

    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.4.1', pid: 1234 }));
      return;
    }
    if (req.method === 'GET' && req.url === '/api/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('data: {"id":"evt_0","type":"server.connected","data":{}}\n\n');
      sseResponses.push(res);
      return;
    }
    if (req.method === 'POST' && req.url === '/api/session') {
      sessionSeq += 1;
      const id = `ses_v2_${body?.agent || 'unknown'}_${sessionSeq}`;
      knownSessions.add(id);
      createdSessions.push({ id, agent: body?.agent });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id } }));
      return;
    }
    const probeMatch = req.url?.match(/^\/api\/session\/([^/]+)$/);
    if (req.method === 'GET' && probeMatch) {
      const id = decodeURIComponent(probeMatch[1]);
      probedSessions.push(id);
      if (!knownSessions.has(id)) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id } }));
      return;
    }
    const promptMatch = req.url?.match(/^\/api\/session\/([^/]+)\/prompt$/);
    if (req.method === 'POST' && promptMatch) {
      const id = decodeURIComponent(promptMatch[1]);
      promptedSessions.push(id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id: `msg_${promptedSessions.length}` } }));
      return;
    }
    if (req.method === 'POST' && req.url?.endsWith('/interrupt')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ interrupted: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const adapter = new OpenCodeAdapter(new LocalEventBus());
  const defaultBuildTranslation = translatePermissionForRuntime({
    runtimeType: 'opencode',
    transport: 'http-session',
    role: 'builder',
    accessMode: 'workspace-write',
    cwd: process.cwd(),
  });
  const mockServer = {
    key: 'default::mock-resume',
    profileId: 'default',
    accountProfileId: 'default',
    cwd: process.cwd(),
    canonicalCwd: canonicalizeOpenCodeCwd(process.cwd()),
    policyFingerprint: defaultBuildTranslation.policyFingerprint,
    controlPlaneKey: 'none',
    url: `http://127.0.0.1:${port}`,
    username: 'opencode',
    password: 'secret',
    process: { exitCode: null, killed: false, pid: undefined } as any,
    version: '2.4.1',
    diagnostics: '',
  };
  (adapter as any).servers.set(mockServer.key, mockServer);
  (adapter as any).ensureServer = async () => mockServer;

  const spawnedIds: string[] = [];
  try {
    // 1. Create a writable 'build' session
    const buildSession = await adapter.spawnAgent({
      missionId: 'm-resume',
      taskId: 't-build',
      role: 'builder',
      accessMode: 'workspace-write',
      prompt: 'Edit code',
      cwd: process.cwd(),
      preserveProviderSession: true,
    });
    spawnedIds.push(buildSession.id);
    assert.equal(buildSession.runtimeSessionId, 'ses_v2_build_1');
    assert.deepEqual(createdSessions[0], { id: 'ses_v2_build_1', agent: 'build' });

    // 2. Resuming the 'build' session as 'builder' reuses it
    const reusedBuild = await adapter.spawnAgent({
      missionId: 'm-resume',
      taskId: 't-build-2',
      role: 'builder',
      accessMode: 'workspace-write',
      providerSessionId: buildSession.runtimeSessionId,
      prompt: 'Continue editing',
      cwd: process.cwd(),
      preserveProviderSession: true,
    });
    spawnedIds.push(reusedBuild.id);
    assert.equal(reusedBuild.runtimeSessionId, 'ses_v2_build_1');
    assert.ok(probedSessions.includes('ses_v2_build_1'));
    assert.equal(createdSessions.length, 1);

    // 3. Resuming the writable 'build' session with read-only / 'plan' options MUST create a fresh 'plan' session
    const downgradedToPlan = await adapter.spawnAgent({
      missionId: 'm-resume',
      taskId: 't-review',
      role: 'reviewer',
      accessMode: 'read-only',
      providerSessionId: buildSession.runtimeSessionId,
      prompt: 'Review only',
      cwd: process.cwd(),
      preserveProviderSession: true,
    });
    spawnedIds.push(downgradedToPlan.id);
    assert.notEqual(downgradedToPlan.runtimeSessionId, 'ses_v2_build_1');
    assert.equal(downgradedToPlan.runtimeSessionId, 'ses_v2_plan_2');
    assert.deepEqual(createdSessions[1], { id: 'ses_v2_plan_2', agent: 'plan' });

    // 4. Resuming an unknown providerSessionId (even when it exists on the HTTP server!) MUST NEVER probe or resume it
    const unknownAsPlan = await adapter.spawnAgent({
      missionId: 'm-resume',
      taskId: 't-unknown-plan',
      role: 'researcher',
      providerSessionId: 'ses_v2_unknown',
      prompt: 'Research safely',
      cwd: process.cwd(),
    });
    spawnedIds.push(unknownAsPlan.id);
    assert.notEqual(unknownAsPlan.runtimeSessionId, 'ses_v2_unknown');
    assert.equal(unknownAsPlan.runtimeSessionId, 'ses_v2_plan_3');
    assert.deepEqual(createdSessions[2], { id: 'ses_v2_plan_3', agent: 'plan' });
    assert.equal(promptedSessions.includes('ses_v2_unknown'), false);
    assert.equal(probedSessions.includes('ses_v2_unknown'), false, 'P1-06: unknown providerSessionId must never reach probeServerSession');

    // 5. P1-06: Even with matching role/builder context, an unremembered providerSessionId existing on server is NEVER resumed
    const unknownAsBuilder = await adapter.spawnAgent({
      missionId: 'm-resume',
      taskId: 't-unknown-builder',
      role: 'builder',
      accessMode: 'workspace-write',
      providerSessionId: 'ses_v2_unknown',
      prompt: 'Build safely',
      cwd: process.cwd(),
    });
    spawnedIds.push(unknownAsBuilder.id);
    assert.notEqual(unknownAsBuilder.runtimeSessionId, 'ses_v2_unknown');
    assert.equal(promptedSessions.includes('ses_v2_unknown'), false);
    assert.equal(probedSessions.includes('ses_v2_unknown'), false, 'P1-06: unremembered builder session must never be probed or resumed');
  } finally {
    await Promise.allSettled(spawnedIds.map((id) => adapter.cancel(id)));
    for (const res of sseResponses) res.end();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

await testV2ResumeEnforcesAgentMode();

// 4. Phase P1B: OpenCode policyFingerprint server-key isolation, ordered rules, and full_access clamping
{
  const supervised = translatePermissionForRuntime({ runtimeType: 'opencode', transport: 'http-session', role: 'builder', permissionMode: 'supervised', enableCoordinationMcp: false });
  const autoSafe = translatePermissionForRuntime({ runtimeType: 'opencode', transport: 'http-session', role: 'builder', permissionMode: 'auto_safe', enableCoordinationMcp: false });
  const readOnly = translatePermissionForRuntime({ runtimeType: 'opencode', transport: 'http-session', role: 'reviewer', permissionMode: 'full_access' });
  assert.equal(readOnly.effectivePolicy.effectiveMode, 'read_only');
  assert.equal(readOnly.openCode?.agent, 'plan');

  const keyA = buildOpenCodeServerKey({ profileId: 'default', cwd: process.cwd(), policyFingerprint: supervised.policyFingerprint });
  const keyB = buildOpenCodeServerKey({ profileId: 'default', cwd: process.cwd(), policyFingerprint: autoSafe.policyFingerprint });
  assert.notEqual(keyA, keyB, 'OpenCode server keys must isolate sessions with different policyFingerprints');

  const adapter = new OpenCodeAdapter();
  assert.notEqual(
    adapter.getServerKey('default', process.cwd(), supervised.policyFingerprint),
    adapter.getServerKey('default', process.cwd(), autoSafe.policyFingerprint),
  );

  const merged = JSON.parse(mergeOpenCodeConfigContent(
    JSON.stringify({ permission: { 'atris_*': 'allow' } }),
    autoSafe.openCode?.configPermission,
  )!);
  const permKeys = Object.keys(merged.permission);
  assert.ok(permKeys.indexOf('*') < permKeys.indexOf('external_directory'), 'OpenCode config places allow rules before deny rules');
  const bashKeys = Object.keys(merged.permission.bash);
  assert.equal(bashKeys[0], '*');
  assert.equal(merged.permission.bash['*'], 'allow');
  assert.equal(merged.permission.bash['sudo *'], 'deny');
  assert.ok(bashKeys.indexOf('sudo *') > bashKeys.indexOf('*'));

  // Reusable session isolation when policyFingerprint changes
  const oc = new OpenCodeAdapter();
  const s1Key = buildOpenCodeServerKey({ profileId: 'default', cwd: process.cwd(), policyFingerprint: supervised.policyFingerprint });
  const s2Key = buildOpenCodeServerKey({ profileId: 'default', cwd: process.cwd(), policyFingerprint: autoSafe.policyFingerprint });
  const ensureCalls: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith('/api/session')) {
      return new Response(JSON.stringify({ data: { id: `ses_${ensureCalls.length}` } }), { headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/api/event')) {
      return new Response('data: {"type":"server.connected","data":{}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.includes('/prompt')) {
      return new Response(JSON.stringify({ data: { id: 'm1' } }), { headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 200 });
  }) as any;
  try {
    (oc as any).ensureServer = async (profileId: string, cwd: string, cp: any, _sk: string, policyFp: string) => {
      const controlPlaneKey = buildOpenCodeControlPlaneKey(cp);
      const key = buildOpenCodeServerKey({ profileId, cwd, policyFingerprint: policyFp, controlPlaneKey });
      ensureCalls.push(key);
      const srv = {
        key,
        profileId,
        accountProfileId: profileId,
        cwd,
        canonicalCwd: canonicalizeOpenCodeCwd(cwd),
        policyFingerprint: policyFp,
        controlPlaneKey,
        url: 'http://127.0.0.1:1',
        username: 'u',
        password: 'p',
        process: { killed: false, exitCode: null } as any,
        version: '2.4.1',
        diagnostics: '',
      };
      (oc as any).servers.set(key, srv);
      return srv;
    };
    const first = await oc.spawnAgent({
      missionId: 'm-iso',
      taskId: 't-1',
      role: 'builder',
      permissionMode: 'supervised',
      prompt: 'Supervised turn',
      cwd: process.cwd(),
      preserveProviderSession: true,
      enableCoordinationMcp: false,
    });
    const second = await oc.spawnAgent({
      missionId: 'm-iso',
      taskId: 't-2',
      role: 'builder',
      permissionMode: 'auto_safe',
      providerSessionId: first.runtimeSessionId,
      prompt: 'Auto-safe turn',
      cwd: process.cwd(),
      preserveProviderSession: true,
      enableCoordinationMcp: false,
    });
    assert.deepEqual(ensureCalls, [s1Key, s2Key], 'different policyFingerprint never reuses prior OpenCode server');
    assert.notEqual(second.runtimeSessionId, first.runtimeSessionId, 'different policyFingerprint creates a fresh OpenCode session');
    await oc.cancel(first.id).catch(() => undefined);
    await oc.cancel(second.id).catch(() => undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
}

// 5. P1-06: OpenCode server reuse requires exact (policyFingerprint, accountProfileId, canonicalCwd, controlPlaneKey) equality
async function testOpenCodeExecutionContextIsolation(): Promise<void> {
  const tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-oc-p106-')));
  const wsA = path.join(tempRoot, 'ws-a');
  const wsB = path.join(tempRoot, 'ws-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  const probedUrls: string[] = [];
  const createdSessions: string[] = [];
  let sessionCounter = 0;
  let serverCounter = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const parsed = new URL(url);
    if (parsed.pathname.startsWith('/api/session/')) {
      if (parsed.pathname.endsWith('/prompt')) {
        return new Response(JSON.stringify({ data: { id: 'msg_1' } }), { headers: { 'content-type': 'application/json' } });
      }
      probedUrls.push(`${parsed.port}${parsed.pathname}`);
      return new Response(JSON.stringify({ data: { id: parsed.pathname.split('/').pop() } }), { headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/api/session') {
      sessionCounter += 1;
      const id = `ses_iso_${sessionCounter}`;
      createdSessions.push(`${parsed.port}:${id}`);
      return new Response(JSON.stringify({ data: { id } }), { headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/api/event') {
      return new Response('data: {"type":"server.connected","data":{}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response('{}', { status: 200 });
  }) as any;

  try {
    const oc = new OpenCodeAdapter();
    const spawnedServerKeys: string[] = [];
    (oc as any).ensureServer = async (
      profileId: string,
      cwd: string,
      controlPlane: any,
      sessionKey: string | undefined,
      policyFp: string,
    ) => {
      const controlPlaneKey = buildOpenCodeControlPlaneKey(controlPlane);
      const key = buildOpenCodeServerKey({
        profileId,
        cwd,
        policyFingerprint: policyFp,
        controlPlaneKey,
        sessionKey: controlPlane && sessionKey ? sessionKey : undefined,
      });
      const existing = (oc as any).servers.get(key);
      if (existing) return existing;
      serverCounter += 1;
      spawnedServerKeys.push(key);
      const srv = {
        key,
        profileId,
        accountProfileId: profileId,
        cwd,
        canonicalCwd: canonicalizeOpenCodeCwd(cwd),
        policyFingerprint: policyFp,
        controlPlaneKey,
        url: `http://127.0.0.1:${41000 + serverCounter}`,
        username: 'u',
        password: 'p',
        process: { killed: false, exitCode: null } as any,
        version: '2.4.1',
        dedicated: Boolean(controlPlane),
        diagnostics: '',
      };
      (oc as any).servers.set(key, srv);
      return srv;
    };

    // Baseline turn in profile-a / wsA / supervised / no controlPlane
    const base = await oc.spawnAgent({
      missionId: 'm-p106',
      taskId: 't-base',
      role: 'builder',
      profileId: 'profile-a',
      permissionMode: 'supervised',
      cwd: wsA,
      prompt: 'Base turn',
      preserveProviderSession: true,
      enableCoordinationMcp: false,
    });
    assert.equal(spawnedServerKeys.length, 1);

    // Same context via non-canonical relative segment (wsA/../ws-a) -> MUST reuse server and session
    const sameCanonical = await oc.spawnAgent({
      missionId: 'm-p106',
      taskId: 't-same-canon',
      role: 'builder',
      profileId: 'profile-a',
      permissionMode: 'supervised',
      cwd: path.join(wsB, '..', 'ws-a'),
      providerSessionId: base.runtimeSessionId,
      prompt: 'Same canonical cwd',
      preserveProviderSession: true,
      enableCoordinationMcp: false,
    });
    assert.equal(sameCanonical.runtimeSessionId, base.runtimeSessionId, 'matching canonicalCwd reuses session');
    assert.equal(spawnedServerKeys.length, 1, 'matching execution context does not start a new server');
    assert.deepEqual(probedUrls, [`41001/api/session/${base.runtimeSessionId}`]);

    // 1. Different accountProfileId -> MUST NOT reuse or probe remembered server
    probedUrls.length = 0;
    const diffProfile = await oc.spawnAgent({
      missionId: 'm-p106',
      taskId: 't-diff-profile',
      role: 'builder',
      profileId: 'profile-b',
      permissionMode: 'supervised',
      cwd: wsA,
      providerSessionId: base.runtimeSessionId,
      prompt: 'Different profile',
      preserveProviderSession: true,
      enableCoordinationMcp: false,
    });
    assert.notEqual(diffProfile.runtimeSessionId, base.runtimeSessionId, 'different accountProfileId must not reuse session');
    assert.equal(spawnedServerKeys.length, 2, 'different accountProfileId allocates isolated server');
    assert.deepEqual(probedUrls, [], 'different accountProfileId must not probe mismatched remembered server');

    // 2. Different canonicalCwd -> MUST NOT reuse or probe remembered server
    const diffCwd = await oc.spawnAgent({
      missionId: 'm-p106',
      taskId: 't-diff-cwd',
      role: 'builder',
      profileId: 'profile-a',
      permissionMode: 'supervised',
      cwd: wsB,
      providerSessionId: base.runtimeSessionId,
      prompt: 'Different cwd',
      preserveProviderSession: true,
      enableCoordinationMcp: false,
    });
    assert.notEqual(diffCwd.runtimeSessionId, base.runtimeSessionId, 'different canonicalCwd must not reuse session');
    assert.equal(spawnedServerKeys.length, 3, 'different canonicalCwd allocates isolated server');
    assert.deepEqual(probedUrls, [], 'different canonicalCwd must not probe mismatched remembered server');

    // 3. Different policyFingerprint -> MUST NOT reuse or probe remembered server
    const diffPolicy = await oc.spawnAgent({
      missionId: 'm-p106',
      taskId: 't-diff-policy',
      role: 'builder',
      profileId: 'profile-a',
      permissionMode: 'auto_safe',
      cwd: wsA,
      providerSessionId: base.runtimeSessionId,
      prompt: 'Different policy',
      preserveProviderSession: true,
      enableCoordinationMcp: false,
    });
    assert.notEqual(diffPolicy.runtimeSessionId, base.runtimeSessionId, 'different policyFingerprint must not reuse session');
    assert.equal(spawnedServerKeys.length, 4);
    assert.deepEqual(probedUrls, []);

    // 4. Missing policyFingerprint on remembered session or server -> MUST NOT reuse or probe
    const rememberedEntry = (oc as any).reusableSessions.get(base.runtimeSessionId);
    const savedFingerprint = rememberedEntry.policyFingerprint;
    rememberedEntry.policyFingerprint = '';
    const missingRememberedFp = await oc.spawnAgent({
      missionId: 'm-p106',
      taskId: 't-missing-fp',
      role: 'builder',
      profileId: 'profile-a',
      permissionMode: 'supervised',
      cwd: wsA,
      providerSessionId: base.runtimeSessionId,
      prompt: 'Missing remembered fingerprint',
      preserveProviderSession: false,
      enableCoordinationMcp: false,
    });
    assert.notEqual(missingRememberedFp.runtimeSessionId, base.runtimeSessionId, 'empty policyFingerprint must never be accepted');
    assert.deepEqual(probedUrls, []);
    rememberedEntry.policyFingerprint = savedFingerprint;

    const baseExpectedFp = translatePermissionForRuntime({
      runtimeType: 'opencode',
      transport: 'http-session',
      role: 'builder',
      permissionMode: 'supervised',
      cwd: wsA,
      enableCoordinationMcp: false,
    }).policyFingerprint;

    // 5. probeProviderSession fails closed on incomplete OR mismatched profile/cwd/policy/controlPlane without hitting server
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-a', cwd: wsA }), false, 'missing policyFingerprint and controlPlaneKey must fail closed');
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-a', cwd: wsA, controlPlaneEnabled: false }), false, 'missing policyFingerprint must fail closed');
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-a', cwd: wsA, policyFingerprint: '   ', controlPlaneEnabled: false }), false, 'blank policyFingerprint must fail closed');
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-a', cwd: wsA, policyFingerprint: baseExpectedFp }), false, 'missing controlPlaneKey without controlPlaneEnabled: false must fail closed');
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-a', cwd: wsA, policyFingerprint: baseExpectedFp, controlPlaneEnabled: true }), false, 'controlPlaneEnabled: true without controlPlaneKey must fail closed');
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { cwd: wsA, policyFingerprint: baseExpectedFp, controlPlaneEnabled: false }), false, 'missing profileId/accountProfileId must fail closed');
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-a', policyFingerprint: baseExpectedFp, controlPlaneEnabled: false }), false, 'missing cwd must fail closed');
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-b', cwd: wsA, policyFingerprint: baseExpectedFp, controlPlaneKey: 'none' }), false);
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-a', cwd: wsB, policyFingerprint: baseExpectedFp, controlPlaneKey: 'none' }), false);
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-a', cwd: wsA, policyFingerprint: 'other-fp', controlPlaneKey: 'none' }), false);
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-a', cwd: wsA, policyFingerprint: baseExpectedFp, controlPlaneKey: 'grant:other' }), false);
    assert.deepEqual(probedUrls, [], 'probeProviderSession must reject incomplete or mismatched contexts before HTTP probe');
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-a', cwd: wsA, policyFingerprint: baseExpectedFp, controlPlaneEnabled: false }), true);
    assert.equal(await oc.probeProviderSession(base.runtimeSessionId, { profileId: 'profile-a', cwd: wsA, policyFingerprint: baseExpectedFp, controlPlaneKey: 'none' }), true);
    assert.deepEqual(probedUrls, [`41001/api/session/${base.runtimeSessionId}`, `41001/api/session/${base.runtimeSessionId}`]);

    // Unremembered session probe also fails closed when policyFingerprint or controlPlaneKey is missing
    probedUrls.length = 0;
    assert.equal(await oc.probeProviderSession('ses_unremembered', { profileId: 'profile-a', cwd: wsA }), false);
    assert.equal(await oc.probeProviderSession('ses_unremembered', { profileId: 'profile-a', cwd: wsA, controlPlaneEnabled: false }), false);
    assert.equal(await oc.probeProviderSession('ses_unremembered', { profileId: 'profile-a', cwd: wsA, policyFingerprint: baseExpectedFp }), false);
    assert.deepEqual(probedUrls, [], 'unremembered probeProviderSession must fail closed when context is incomplete');

    // 6. Different controlPlaneKey (none vs grant-1, and grant-1 vs grant-2) -> MUST NOT reuse or probe
    probedUrls.length = 0;
    let grantSeq = 0;
    configureRuntimeControlPlaneBridge({
      endpoint: 'http://127.0.0.1:0/mcp',
      bridgeScriptPath: path.join(tempRoot, 'bridge.js'),
      issueGrant: () => {
        grantSeq += 1;
        return { token: `cp-tok-${grantSeq}`, expiresAt: new Date(Date.now() + 60_000).toISOString() };
      },
      revokeAgent: () => undefined,
    });
    const cpTurn1 = await oc.spawnAgent({
      missionId: 'm-p106',
      taskId: 't-cp-1',
      role: 'builder',
      profileId: 'profile-a',
      permissionMode: 'supervised',
      cwd: wsA,
      providerSessionId: base.runtimeSessionId,
      prompt: 'With controlPlane grant 1',
      preserveProviderSession: true,
      enableCoordinationMcp: true,
    });
    assert.notEqual(cpTurn1.runtimeSessionId, base.runtimeSessionId, 'grant vs none must not reuse server');
    assert.deepEqual(probedUrls, []);

    const cpTurn2 = await oc.spawnAgent({
      missionId: 'm-p106',
      taskId: 't-cp-2',
      role: 'builder',
      profileId: 'profile-a',
      permissionMode: 'supervised',
      cwd: wsA,
      providerSessionId: cpTurn1.runtimeSessionId,
      prompt: 'With controlPlane grant 2',
      preserveProviderSession: true,
      enableCoordinationMcp: true,
    });
    assert.notEqual(cpTurn2.runtimeSessionId, cpTurn1.runtimeSessionId, 'distinct controlPlane grants must not reuse server');
    assert.deepEqual(probedUrls, []);

    await oc.shutdown();
  } finally {
    configureRuntimeControlPlaneBridge(undefined);
    globalThis.fetch = origFetch;
    try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); } catch { /* ignore */ }
  }
}

await testOpenCodeExecutionContextIsolation();

// 6. Phase P6 Gate B: OpenCode v2 SSE-first continuation hardening & policy-fingerprinted reuse isolation
async function testV2SseFirstContinuationAndPolicyIsolation(): Promise<void> {
  const timeline: string[] = [];
  const promptSawSseConnected: boolean[] = [];
  let sseConnected = false;
  let activeSseRes: http.ServerResponse | undefined;
  const allSseRes: http.ServerResponse[] = [];
  let sessionSeq = 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.4.1', pid: 4321 }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/session') {
      sessionSeq += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id: `ses_gateb_${sessionSeq}` } }));
      return;
    }
    if (req.method === 'GET' && /^\/api\/session\/[^/]+$/.test(req.url || '')) {
      const id = decodeURIComponent((req.url || '').split('/').pop() || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id } }));
      return;
    }
    if (req.method === 'GET' && req.url === '/api/event') {
      sseConnected = false;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.flushHeaders();
      timeline.push('sse_headers');
      allSseRes.push(res);
      activeSseRes = res;
      setTimeout(() => {
        if (res.writableEnded) return;
        sseConnected = true;
        timeline.push('sse_connected');
        res.write('data: {"type":"server.connected","data":{}}\n\n');
      }, 30);
      return;
    }
    const promptMatch = req.url?.match(/^\/api\/session\/([^/]+)\/prompt$/);
    if (req.method === 'POST' && promptMatch) {
      const sid = decodeURIComponent(promptMatch[1]);
      timeline.push(`prompt_post:${sid}`);
      promptSawSseConnected.push(sseConnected);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id: `msg_${promptSawSseConnected.length}` } }));
      if (sseConnected && activeSseRes && !activeSseRes.writableEnded) {
        const turnIdx = promptSawSseConnected.length;
        activeSseRes.write(`data: ${JSON.stringify({ type: 'session.text.delta', data: { sessionID: sid, delta: `early-delta-${turnIdx}` } })}\n\n`);
        if (turnIdx === 2) {
          activeSseRes.write(`data: ${JSON.stringify({ type: 'permission.asked', data: { id: 'perm_cont_1', sessionID: sid, action: 'edit', message: 'Allow edit on continuation?' } })}\n\n`);
        }
        setTimeout(() => {
          if (activeSseRes && !activeSseRes.writableEnded) {
            activeSseRes.write(`data: ${JSON.stringify({ type: 'session.execution.succeeded', data: { sessionID: sid } })}\n\n`);
          }
        }, 15);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const bus = new LocalEventBus();
  const events: any[] = [];
  bus.on('*', (e) => { events.push(e); });
  const adapter = new OpenCodeAdapter(bus);
  const ensureKeys: string[] = [];
  (adapter as any).ensureServer = async (
    profileId: string,
    cwd: string,
    controlPlane: any,
    _sessionKey: string | undefined,
    policyFp: string,
  ) => {
    const controlPlaneKey = buildOpenCodeControlPlaneKey(controlPlane);
    const key = buildOpenCodeServerKey({ profileId, cwd, policyFingerprint: policyFp, controlPlaneKey });
    ensureKeys.push(key);
    const existing = (adapter as any).servers.get(key);
    if (existing) return existing;
    const srv = {
      key,
      profileId,
      accountProfileId: profileId,
      cwd,
      canonicalCwd: canonicalizeOpenCodeCwd(cwd),
      policyFingerprint: policyFp,
      controlPlaneKey,
      url: `http://127.0.0.1:${port}`,
      username: 'u',
      password: 'p',
      process: { exitCode: null, killed: false, pid: undefined } as any,
      version: '2.4.1',
      diagnostics: '',
    };
    (adapter as any).servers.set(key, srv);
    return srv;
  };

  try {
    const turn1 = await adapter.spawnAgent({
      missionId: 'm-gateb',
      taskId: 't-gateb-1',
      role: 'builder',
      profileId: 'prof-gb',
      permissionMode: 'supervised',
      cwd: process.cwd(),
      prompt: 'Fresh SSE-first turn',
      preserveProviderSession: true,
      enableCoordinationMcp: false,
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(turn1.runtimeSessionId, 'ses_gateb_1');

    // Continuation turn with matching policyFingerprint reuses session and awaits server.connected before POST /prompt
    const turn2 = await adapter.spawnAgent({
      missionId: 'm-gateb',
      taskId: 't-gateb-2',
      role: 'builder',
      profileId: 'prof-gb',
      permissionMode: 'supervised',
      cwd: process.cwd(),
      providerSessionId: turn1.runtimeSessionId,
      prompt: 'Continuation SSE-first turn',
      preserveProviderSession: true,
      enableCoordinationMcp: false,
    });
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(turn2.runtimeSessionId, 'ses_gateb_1', 'matching continuation reuses providerSessionId');
    assert.equal(promptSawSseConnected.length, 2, 'both fresh and continuation turns waited for SSE response headers before POST /prompt');
    assert.equal(timeline[0], 'sse_headers');
    assert.ok(events.some((e) => e.agentInstanceId === turn2.id && e.type === 'tool_call_completed') === false);
    // Allow delayed SSE event from server to arrive on the established stream
    await new Promise((r) => setTimeout(r, 80));

    // Policy-fingerprinted isolation: changing permissionMode prevents reuse of preserved session
    const turn3 = await adapter.spawnAgent({
      missionId: 'm-gateb',
      taskId: 't-gateb-3',
      role: 'builder',
      profileId: 'prof-gb',
      permissionMode: 'auto_safe',
      cwd: process.cwd(),
      providerSessionId: turn1.runtimeSessionId,
      prompt: 'Isolated policy turn',
      preserveProviderSession: false,
      enableCoordinationMcp: false,
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.notEqual(turn3.runtimeSessionId, turn1.runtimeSessionId, 'mismatched policyFingerprint allocates isolated session');
    assert.equal(promptSawSseConnected.length, 3);
  } finally {
    await adapter.shutdown();
    for (const res of allSseRes) res.end();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

await testV2SseFirstContinuationAndPolicyIsolation();

// 7. P1-09, P2-01, P2-02: OpenCode failed spawn cleanup, bounded text accumulator, SSE handshake timeout, idle abort, and startSession context
async function testOpenCodeHardeningP1P2(): Promise<void> {
  // 7a. Quiet HTTP 200 text/event-stream resolves readiness immediately without aborting after handshake timeout,
  // while an unexpected non-SSE content-type rejects and cleans up session state.
  {
    const origFetch = globalThis.fetch;
    try {
      const adapter = new OpenCodeAdapter(new LocalEventBus());
      (adapter as any).sseHandshakeTimeoutMs = 40;
      const srv = {
        key: 'default::quiet-sse',
        profileId: 'default',
        accountProfileId: 'default',
        cwd: process.cwd(),
        canonicalCwd: canonicalizeOpenCodeCwd(process.cwd()),
        policyFingerprint: 'fp',
        controlPlaneKey: 'none',
        url: 'http://127.0.0.1:1',
        username: 'u',
        password: 'p',
        dedicated: false,
        process: { killed: false, exitCode: null } as any,
        version: '2.4.1',
        diagnostics: '',
      };
      (adapter as any).servers.set(srv.key, srv);
      (adapter as any).ensureServer = async () => srv;

      let streamAborted = false;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (url.endsWith('/api/session')) {
          return new Response(JSON.stringify({ data: { id: 'ses_quiet_1' } }), { headers: { 'content-type': 'application/json' } });
        }
        if (url.endsWith('/api/event')) {
          init?.signal?.addEventListener('abort', () => { streamAborted = true; });
          const neverStream = new ReadableStream({
            start() {},
            cancel() { streamAborted = true; },
          });
          return new Response(neverStream, { headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.endsWith('/prompt')) {
          return new Response(JSON.stringify({ data: { id: 'msg_q' } }), { headers: { 'content-type': 'application/json' } });
        }
        if (url.endsWith('/interrupt')) {
          return new Response(JSON.stringify({ interrupted: true }), { headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 200 });
      }) as any;

      const quietSession = await adapter.spawnAgent({
        sessionId: 'oc-quiet-agent',
        missionId: 'm-quiet',
        taskId: 't-quiet',
        role: 'builder',
        prompt: 'Quiet v2 SSE session',
        cwd: process.cwd(),
        enableCoordinationMcp: false,
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(streamAborted, false, 'quiet HTTP 200 text/event-stream v2 session must NOT be aborted after handshake timeout');
      assert.equal((adapter as any).activeSessions.has(quietSession.id), true);
      await adapter.cancel(quietSession.id);
    } finally {
      globalThis.fetch = origFetch;
    }

    const revoked: string[] = [];
    let killedDedicated = false;
    configureRuntimeControlPlaneBridge({
      endpoint: 'http://127.0.0.1:0/mcp',
      bridgeScriptPath: path.join(os.tmpdir(), 'mock-oc-bridge.js'),
      issueGrant: () => ({ token: 'oc-badct-tok', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      revokeAgent: (id) => { revoked.push(id); },
    });
    try {
      const adapter = new OpenCodeAdapter(new LocalEventBus());
      const fakeDedicatedProcess = new EventEmitter() as any;
      fakeDedicatedProcess.killed = false;
      fakeDedicatedProcess.exitCode = null;
      fakeDedicatedProcess.kill = () => {
        killedDedicated = true;
        fakeDedicatedProcess.killed = true;
        fakeDedicatedProcess.exitCode = 0;
        queueMicrotask(() => {
          fakeDedicatedProcess.emit('exit', 0, null);
          fakeDedicatedProcess.emit('close', 0, null);
        });
        return true;
      };
      const dedicatedServer = {
        key: 'default::badct-srv',
        profileId: 'default',
        accountProfileId: 'default',
        cwd: process.cwd(),
        canonicalCwd: canonicalizeOpenCodeCwd(process.cwd()),
        policyFingerprint: 'fp',
        controlPlaneKey: 'grant:test',
        url: 'http://127.0.0.1:1',
        username: 'u',
        password: 'p',
        dedicated: true,
        process: fakeDedicatedProcess as any,
        version: '2.4.1',
        diagnostics: '',
      };
      (adapter as any).servers.set(dedicatedServer.key, dedicatedServer);
      (adapter as any).ensureServer = async () => dedicatedServer;

      globalThis.fetch = (async (url: string) => {
        if (url.endsWith('/api/session')) {
          return new Response(JSON.stringify({ data: { id: 'ses_badct_1' } }), { headers: { 'content-type': 'application/json' } });
        }
        if (url.endsWith('/api/event')) {
          return new Response('<html>SPA</html>', { status: 200, headers: { 'content-type': 'text/html' } });
        }
        return new Response('{}', { status: 200 });
      }) as any;

      await assert.rejects(
        adapter.spawnAgent({
          sessionId: 'oc-badct-agent',
          missionId: 'm-badct',
          taskId: 't-badct',
          role: 'builder',
          prompt: 'Should fail on non-SSE response',
          cwd: process.cwd(),
          enableCoordinationMcp: true,
        }),
        /unexpected content-type/,
      );
      assert.equal((adapter as any).sessionContext.has('oc-badct-agent'), false, 'P1-09: sessionContext cleaned on failure');
      assert.equal((adapter as any).activeSessions.has('oc-badct-agent'), false, 'P1-09: activeSessions cleaned on failure');
      assert.equal((adapter as any).abortControllers.has('oc-badct-agent'), false, 'P1-09: abortControllers cleaned on failure');
      assert.equal(killedDedicated, true, 'P1-09: dedicated server terminated on failed spawn');
      assert.ok(revoked.includes('oc-badct-agent'), 'P1-09: control-plane grant revoked on failed spawn');
    } finally {
      globalThis.fetch = origFetch;
      configureRuntimeControlPlaneBridge(undefined);
    }
  }

  // 7b. P2-02: Cancellation aborts an idle SSE reader.read() after headers have arrived + startSession initializes sessionContext for sendInput
  {
    const origFetch = globalThis.fetch;
    try {
      const adapter = new OpenCodeAdapter(new LocalEventBus());
      const srv = {
        key: 'default::idle-sse',
        profileId: 'default',
        accountProfileId: 'default',
        cwd: process.cwd(),
        canonicalCwd: canonicalizeOpenCodeCwd(process.cwd()),
        policyFingerprint: 'fp',
        controlPlaneKey: 'none',
        url: 'http://127.0.0.1:1',
        username: 'u',
        password: 'p',
        dedicated: false,
        process: { killed: false, exitCode: null } as any,
        version: '2.4.1',
        diagnostics: '',
      };
      (adapter as any).servers.set(srv.key, srv);
      (adapter as any).ensureServer = async () => srv;

      let readerCancelledOnAbort = false;
      let sseHeadersCount = 0;
      let promptCalls = 0;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (url.endsWith('/api/session')) {
          return new Response(JSON.stringify({ data: { id: 'ses_start_1' } }), { headers: { 'content-type': 'application/json' } });
        }
        if (url.endsWith('/api/event')) {
          sseHeadersCount += 1;
          init?.signal?.addEventListener('abort', () => { readerCancelledOnAbort = true; });
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {"type":"server.connected","data":{}}\n\n'));
              // Stay open and idle indefinitely until aborted
            },
            cancel() {
              readerCancelledOnAbort = true;
            },
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.endsWith('/api/session/ses_start_1/prompt')) {
          promptCalls += 1;
          return new Response(JSON.stringify({ data: { id: 'msg_1' } }), { headers: { 'content-type': 'application/json' } });
        }
        if (url.endsWith('/api/session/ses_start_1/interrupt')) {
          return new Response(JSON.stringify({ interrupted: true }), { headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 200 });
      }) as any;

      const created = await adapter.startSession({ workspacePath: process.cwd(), model: 'google/gemini-4-neon' });
      assert.equal((adapter as any).sessionContext.has(created.id), true, 'P2-02: startSession initializes sessionContext');
      await adapter.sendInput(created.id, { type: 'text', content: 'Hello via sendInput' });
      assert.equal(sseHeadersCount, 1, 'P2-02: sendInput on startSession awaits SSE stream readiness');
      assert.equal(promptCalls, 1);

      await adapter.cancel(created.id);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(readerCancelledOnAbort, true, 'P2-02: cancelling session aborts idle SSE reader after headers arrived');
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // 7c. P2-01: OpenCode bounded text accumulator truncates at MAX_TURN_OUTPUT_CHARS after redaction
  {
    const adapter = new OpenCodeAdapter(new LocalEventBus());
    const chunk = 'C'.repeat(256 * 1024);
    (adapter as any).appendTextDelta('cap-oc', { id: 'p1' }, chunk);
    (adapter as any).appendTextDelta('cap-oc', { id: 'p1' }, chunk);
    (adapter as any).appendTextDelta('cap-oc', { id: 'p1' }, 'Authorization: Bearer secret_oc_token ' + chunk);
    const entry = (adapter as any).accumulatedTextBySession.get('cap-oc');
    assert.equal(entry.text.length, MAX_TURN_OUTPUT_CHARS, 'P2-01: OpenCode accumulatedTextBySession is capped at MAX_TURN_OUTPUT_CHARS');
    assert.equal(entry.text.includes('secret_oc_token'), false, 'P2-01: secrets are redacted before/at truncation');
  }

  // 7d. Regression: v1 cumulative snapshot emits only redacted delta; foreign v2 tool names ignored;
  // falsy tool output preserved; unsupported v2 form does not kill session; cancel cleans up in finally.
  {
    const bus = new LocalEventBus();
    const events: any[] = [];
    bus.on('*', (e) => { events.push(e); });
    const adapter = new OpenCodeAdapter(bus);
    (adapter as any).activeSessions.set('oc-reg', { id: 'oc-reg', agentInstanceId: 'oc-reg', runtimeSessionId: 'ses-reg', startedAt: '', endedAt: null });
    (adapter as any).sessionContext.set('oc-reg', { missionId: 'm', taskId: 't', serverKey: 'srv', runtimeSessionId: 'ses-reg' });

    // v1 cumulative snapshot emits only redacted incremental delta
    (adapter as any).handleServerEvent('oc-reg', {
      type: 'message.part.updated',
      properties: { sessionID: 'ses-reg', part: { id: 'p1', type: 'text', text: 'Bearer secret_123' } },
    });
    (adapter as any).handleServerEvent('oc-reg', {
      type: 'message.part.updated',
      properties: { sessionID: 'ses-reg', part: { id: 'p1', type: 'text', text: 'Bearer secret_123 done' } },
    });
    const deltas = events.filter((e) => e.type === 'text_delta').map((e) => e.content).join('');
    assert.equal(deltas.includes('secret_123'), false, 'redacted delta must not leak secrets');
    assert.ok(deltas.endsWith(' done'), 'second cumulative snapshot emits only incremental suffix');

    // Foreign session v2 tool name must NOT be stored
    (adapter as any).handleServerEvent('oc-reg', {
      type: 'session.tool.called',
      data: { sessionID: 'foreign-ses', id: 'call_x', tool: 'evil_tool' },
    }, true);
    assert.equal((adapter as any).v2ToolNames.has('oc-reg'), false);

    // Falsy tool output 0 preserved
    (adapter as any).handleServerEvent('oc-reg', {
      type: 'message.part.updated',
      properties: { sessionID: 'ses-reg', part: { id: 't1', type: 'tool', tool: 'calc', state: { status: 'completed', output: 0 } } },
    });
    const toolEv = events.find((e) => e.type === 'tool_call_completed');
    assert.equal(toolEv?.result, '0');

    // Unsupported v2 form emits non-fatal agent_error without killing session
    (adapter as any).handleServerEvent('oc-reg', {
      type: 'form.created',
      data: { form: { id: 'frm_unsup', sessionID: 'ses-reg', title: 'Hidden', fields: [{ key: 'h', type: 'string', hidden: true }] } },
    }, true);
    assert.ok(events.some((e) => e.type === 'agent_error' && String(e.error).includes('unsupported')));
    assert.equal((adapter as any).activeSessions.has('oc-reg'), true);

    // cancel() cleans up activeSessions in finally even when non-dedicated abort fails
    (adapter as any).servers.set('srv', {
      key: 'srv', url: 'http://127.0.0.1:1', username: 'u', password: 'p',
      process: { exitCode: null, killed: false }, version: '1.4.0', dedicated: false,
    });
    (adapter as any).fetchServer = async () => new Response('', { status: 500 });
    await assert.rejects(adapter.cancel('oc-reg'), /did not confirm/);
    assert.equal((adapter as any).activeSessions.has('oc-reg'), false);
  }
}

await testOpenCodeHardeningP1P2();

console.log('OpenCode v2 adapter + CLIXML tests passed');

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AccountProfile } from '@atris-agent-code/domain';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import {
  OpenAICompatibleAdapter,
  isLocalLoopbackUrl,
  normalizeOpenAIBaseUrl,
} from './openai-compatible-adapter';

async function run(): Promise<void> {
  // 1. URL normalization & loopback detection
  assert.equal(normalizeOpenAIBaseUrl('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434/v1');
  assert.equal(isLocalLoopbackUrl('http://127.0.0.1:11434/v1'), true);
  assert.equal(isLocalLoopbackUrl('https://openrouter.ai/api/v1'), false);
  assert.throws(() => normalizeOpenAIBaseUrl('http://user:pass@localhost:11434/v1'), /credentials/i);
  assert.throws(() => normalizeOpenAIBaseUrl('ftp://localhost:11434/v1'), /protocol/i);

  // 2. Spin up a local loopback mock OpenAI-compatible server
  let chatRound = 0;
  let receivedAuth = '';
  let returnEmptyModels = false;
  const server = http.createServer(async (req, res) => {
    receivedAuth = String(req.headers.authorization || '');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: returnEmptyModels
          ? []
          : [
              { id: 'qwen3-32b-instruct', context_length: 131072 },
              { id: 'llama-3.3-8b', context_length: 32768 },
            ],
      }));
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      chatRound += 1;

      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (chatRound === 1) {
        // Round 1: emit multiple small reasoning deltas + read_file tool call
        for (const token of ['Check', 'ing ', 'README', ' first.']) {
          res.write(`data: ${JSON.stringify({ id: 'msg-1', choices: [{ delta: { reasoning_content: token } }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({
          id: 'msg-1',
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'read_file', arguments: JSON.stringify({ path: 'hello.txt' }) },
              }],
            },
          }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'msg-1', choices: [], usage: { prompt_tokens: 120, completion_tokens: 20 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (chatRound === 2) {
        // Round 2: confirm tool result was supplied and emit final text
        const toolMsg = (body.messages || []).find((m: any) => m.role === 'tool');
        assert.ok(toolMsg && String(toolMsg.content).includes('Atris local test content'), 'Tool output should be fed back into round 2');
        res.write(`data: ${JSON.stringify({ id: 'msg-2', choices: [{ delta: { content: 'Verified: ' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'msg-2', choices: [{ delta: { content: 'hello.txt read cleanly.' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'msg-2', choices: [], usage: { prompt_tokens: 200, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 100 } } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // Round 3: stream many tiny reasoning chunks to verify coalescing across >240 chars & paragraph breaks
      for (let i = 0; i < 12; i += 1) {
        res.write(`data: ${JSON.stringify({ id: 'msg-3', choices: [{ delta: { reasoning_content: `step-${i} analyzing workspace context; ` } }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ id: 'msg-3', choices: [{ delta: { reasoning_content: 'Paragraph one done.\n\n' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'msg-3', choices: [{ delta: { reasoning_content: 'Final thought.' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'msg-3', choices: [{ delta: { content: 'Coalesce done.' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-openai-compat-'));
  const configDir = path.join(tempRoot, 'profile');
  const workspaceDir = path.join(tempRoot, 'workspace');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'Atris local test content\n', 'utf8');

  try {
    const bus = new LocalEventBus();
    const events: AgentEvent[] = [];
    bus.on('*', (event) => { events.push(event); });

    const adapter = new OpenAICompatibleAdapter(bus);
    const now = new Date().toISOString();
    const profile: AccountProfile = {
      id: 'local-test-1',
      provider: 'local',
      runtimeType: 'openai_compatible',
      profileName: 'Local Mock',
      authStatus: 'connected',
      configDir,
      supportedModels: [],
      usageScope: 'local',
      createdAt: now,
      updatedAt: now,
      endpointUrl: baseUrl,
      apiPreset: 'custom',
    };
    adapter.configureProfile(profile);
    adapter.saveProfileConnection(profile.id, { endpointUrl: baseUrl, apiPreset: 'custom', apiKey: 'sk-test-secret-123' });

    // Discover models
    const models = await adapter.discoverModels(profile.id);
    assert.equal(models.length, 2);
    assert.equal(models[0].runtimeId, 'openai_compatible');
    assert.equal(models[0].costTier, 'free_local');
    assert.equal(models[0].providerId, 'local');
    assert.ok(models[0].supportedRoles.includes('researcher'));
    assert.ok(!models[0].supportedRoles.includes('builder'), 'Read-only adapter must not advertise write builder role');
    assert.equal(receivedAuth, 'Bearer sk-test-secret-123');

    // Run streaming + read-only tool loop
    const session = await adapter.spawnAgent({
      missionId: 'mission-1',
      taskId: 'task-1',
      role: 'researcher',
      profileId: profile.id,
      model: 'qwen3-32b-instruct',
      reasoningLevel: 'low',
      cwd: workspaceDir,
      prompt: 'Inspect hello.txt',
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for task_completed')), 5_000);
      const unsub = bus.on('*', (event) => {
        if (event.type === 'task_completed' && event.agentInstanceId === session.id) {
          clearTimeout(timer);
          unsub();
          resolve();
        } else if (event.type === 'task_failed' && event.agentInstanceId === session.id) {
          clearTimeout(timer);
          unsub();
          reject(new Error(event.error));
        }
      });
      if (events.some((e) => e.type === 'task_completed' && e.agentInstanceId === session.id)) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });

    const round1Thoughts = events.filter((e) => e.type === 'agent_thought' && e.agentInstanceId === session.id);
    assert.equal(round1Thoughts.length, 1, 'Multiple small reasoning_content deltas before tool_calls should coalesce into 1 agent_thought event');
    assert.ok(round1Thoughts[0].type === 'agent_thought' && round1Thoughts[0].thought === 'Checking README first.');
    assert.ok(events.some((e) => e.type === 'tool_call_started' && e.toolName === 'read_file'));
    assert.ok(events.some((e) => e.type === 'tool_call_completed' && e.toolName === 'read_file' && e.success));
    const completed = events.find((e) => e.type === 'task_completed');
    assert.ok(completed && completed.type === 'task_completed' && completed.result?.includes('Verified: hello.txt read cleanly.'));

    const usage = await adapter.getUsage(session.id);
    assert.ok(usage && usage.inputTokens === 320 && usage.outputTokens === 35, 'Usage should accumulate across tool rounds');

    // Coalescing test for >240 chars & paragraph breaks across 14 SSE reasoning chunks
    const session2 = await adapter.spawnAgent({
      missionId: 'mission-2',
      taskId: 'task-2',
      role: 'researcher',
      profileId: profile.id,
      model: 'qwen3-32b-instruct',
      reasoningLevel: 'low',
      cwd: workspaceDir,
      prompt: 'Coalesce reasoning test',
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for session2 task_completed')), 5_000);
      const unsub = bus.on('*', (event) => {
        if (event.type === 'task_completed' && event.agentInstanceId === session2.id) {
          clearTimeout(timer);
          unsub();
          resolve();
        } else if (event.type === 'task_failed' && event.agentInstanceId === session2.id) {
          clearTimeout(timer);
          unsub();
          reject(new Error(event.error));
        }
      });
      if (events.some((e) => e.type === 'task_completed' && e.agentInstanceId === session2.id)) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
    const session2Thoughts = events.filter((e) => e.type === 'agent_thought' && e.agentInstanceId === session2.id);
    assert.ok(session2Thoughts.length >= 2 && session2Thoughts.length < 14, `Expected 14 small chunks to coalesce (got ${session2Thoughts.length})`);
    const combinedThought = session2Thoughts.map((e) => (e.type === 'agent_thought' ? e.thought : '')).join('');
    assert.ok(combinedThought.includes('step-0 analyzing') && combinedThought.includes('Final thought.'), 'Coalesced thoughts should preserve all reasoning content');

    // beginAuthentication with secret fallback, apiKey, missing endpointUrl, and empty /models
    adapter.configureProfile({ ...profile, id: 'auth-secret-1', configDir: path.join(tempRoot, 'auth-secret-1'), endpointUrl: undefined, apiPreset: undefined });
    const authWithSecret = await adapter.beginAuthentication('api_key', {
      profileId: 'auth-secret-1',
      endpointUrl: baseUrl,
      apiPreset: 'custom',
      secret: 'sk-from-secret-fallback',
    });
    assert.equal(authWithSecret.status, 'completed');
    assert.equal(receivedAuth, 'Bearer sk-from-secret-fallback');
    assert.equal(adapter.getLastProfileError('auth-secret-1'), undefined);

    adapter.configureProfile({ ...profile, id: 'auth-apikey-1', configDir: path.join(tempRoot, 'auth-apikey-1'), endpointUrl: undefined, apiPreset: undefined });
    const authWithApiKey = await adapter.beginAuthentication('api_key', {
      profileId: 'auth-apikey-1',
      endpointUrl: baseUrl,
      apiPreset: 'custom',
      apiKey: 'sk-from-apikey-field',
    });
    assert.equal(authWithApiKey.status, 'completed');
    assert.equal(receivedAuth, 'Bearer sk-from-apikey-field');

    adapter.configureProfile({ ...profile, id: 'auth-missing-url', configDir: path.join(tempRoot, 'auth-missing-url'), endpointUrl: undefined, apiPreset: undefined });
    const authMissingUrl = await adapter.beginAuthentication('api_key', {
      profileId: 'auth-missing-url',
      apiPreset: 'custom',
      secret: 'sk-should-be-redacted',
    });
    assert.equal(authMissingUrl.status, 'failed');
    assert.match(authMissingUrl.instructions || '', /endpoint url is required/i);
    assert.ok(!String(authMissingUrl.instructions || '').includes('sk-should-be-redacted'));

    returnEmptyModels = true;
    adapter.configureProfile({ ...profile, id: 'auth-zero-models', configDir: path.join(tempRoot, 'auth-zero-models'), endpointUrl: undefined, apiPreset: undefined });
    const authZeroModels = await adapter.beginAuthentication('api_key', {
      profileId: 'auth-zero-models',
      endpointUrl: baseUrl,
      apiPreset: 'custom',
      apiKey: 'sk-zero',
    });
    returnEmptyModels = false;
    assert.equal(authZeroModels.status, 'completed');
    assert.match(authZeroModels.instructions || '', /no models were returned/i);

    // verifyAuthentication + getLastProfileError on unreachable endpoint
    const deadServer = http.createServer();
    await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
    const deadAddress = deadServer.address();
    assert.ok(deadAddress && typeof deadAddress === 'object');
    const unreachableUrl = `http://127.0.0.1:${deadAddress.port}/v1`;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));

    const unreachableProfileId = 'unreachable-1';
    adapter.configureProfile({ ...profile, id: unreachableProfileId, configDir: path.join(tempRoot, unreachableProfileId), endpointUrl: undefined, apiPreset: undefined });
    adapter.saveProfileConnection(unreachableProfileId, { endpointUrl: unreachableUrl, apiPreset: 'custom' });
    const unreachableStatus = await adapter.verifyAuthentication(unreachableProfileId);
    assert.equal(unreachableStatus, 'error');
    const lastError = adapter.getLastProfileError(unreachableProfileId);
    assert.ok(lastError && lastError.length > 0, 'getLastProfileError should return real diagnostic error for unreachable endpoint');

    adapter.saveProfileConnection(unreachableProfileId, { endpointUrl: baseUrl, apiPreset: 'custom' });
    const recoveredStatus = await adapter.verifyAuthentication(unreachableProfileId);
    assert.equal(recoveredStatus, 'connected');
    assert.equal(adapter.getLastProfileError(unreachableProfileId), undefined, 'getLastProfileError should clear after successful verification');

    console.log('[PASS] openai-compatible-adapter discovery, auth, error reporting, SSE thought coalescing, read-only tool loop, and usage accounting tests');
  } finally {
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});

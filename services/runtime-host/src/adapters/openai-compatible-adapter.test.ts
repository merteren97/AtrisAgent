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
  const server = http.createServer(async (req, res) => {
    receivedAuth = String(req.headers.authorization || '');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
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
        // Round 1: emit reasoning + read_file tool call
        res.write(`data: ${JSON.stringify({ id: 'msg-1', choices: [{ delta: { reasoning_content: 'Checking README first.' } }] })}\n\n`);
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

    assert.ok(events.some((e) => e.type === 'agent_thought' && e.thought.includes('Checking README')));
    assert.ok(events.some((e) => e.type === 'tool_call_started' && e.toolName === 'read_file'));
    assert.ok(events.some((e) => e.type === 'tool_call_completed' && e.toolName === 'read_file' && e.success));
    const completed = events.find((e) => e.type === 'task_completed');
    assert.ok(completed && completed.type === 'task_completed' && completed.result?.includes('Verified: hello.txt read cleanly.'));

    const usage = await adapter.getUsage(session.id);
    assert.ok(usage && usage.inputTokens === 320 && usage.outputTokens === 35, 'Usage should accumulate across tool rounds');

    console.log('[PASS] openai-compatible-adapter discovery, SSE streaming, read-only tool loop, and usage accounting tests');
  } finally {
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});

import assert from 'node:assert/strict';
import { utf8ByteLength } from '@atris-agent-code/remote';
import type { ManualAgent } from '@/stores/manual-store';
import { handleManualMobileRpc, MANUAL_MUTATING_METHODS, type ManualRpcDeps } from './mobile-rpc-manual';
import { handleOrchestratorMobileRpc, ORCHESTRATOR_MUTATING_METHODS, type OrchestratorRpcDeps } from './mobile-rpc-orchestrator';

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
  runtimeType: 'opencode',
  model: 'gpt-5',
  accountProfileId: 'acc-1',
  providerSessionId: 'prov-1',
  cwd: 'D:/repo',
  createdAt: '2026-12-01T10:00:00Z',
};

async function testManualRpc() {
  assert.deepEqual([...MANUAL_MUTATING_METHODS], ['steerInbox', 'cancelInbox', 'resolveChange']);

  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const deps: ManualRpcDeps = {
    required,
    findAgent: async id => {
      assert.equal(id, 'agent-1');
      return { agent: sampleAgent, workspaceId: 'ws-1' };
    },
    apiRequest: async <T>(path: string, init?: RequestInit): Promise<T> => {
      calls.push({ path, init });
      if (path.startsWith('/manual/agents/agent-1/messages')) {
        const bigOutput = `\u001b[31m${'x'.repeat(5_000)}\u001b[0m`;
        const tools = Array.from({ length: 30 }, (_, index) => ({
          id: `tool-${index}`,
          name: 'bash',
          summary: `\u001b[32mok-${index}\u001b[0m`,
          detail: bigOutput,
          output: bigOutput,
          status: index === 0 ? 'failed' : 'completed',
        }));
        return {
          messages: [
            {
              id: 'm-1',
              role: 'user',
              text: 'Fix this\n\nAttached files (1):\n- "readme.md": "D:/repo/readme.md"',
              timestamp: '2026-12-01T10:01:00Z',
            },
            {
              id: 'm-2',
              role: 'assistant',
              text: 'Working on it',
              thinking: 't'.repeat(8_000),
              thinkingTokens: 1200,
              model: 'gpt-5',
              tools,
            },
            ...Array.from({ length: 35 }, (_, idx) => ({
              id: `m-bulk-${idx}`,
              role: 'assistant',
              text: 'Z'.repeat(15_000),
            })),
          ],
          questions: [{ id: 'q-1' }],
          inbox: [{ id: 'in-1', text: 'queued', delivery: 'queue' }],
          steerCapabilities: { mode: 'opencode_v2_inbox' },
          swarm: {
            title: 'Swarm',
            members: [{ name: 'worker-1', conversationId: 'c-2', role: 'worker', state: 'working' }],
            subagents: [],
            totalBoardCount: 2,
            latestBoardSeq: 2,
          },
          hasOlder: true,
        } as T;
      }
      if (path.startsWith('/manual/agents/agent-1/swarm/board')) {
        return {
          messages: Array.from({ length: 50 }, (_, idx) => ({
            seq: idx + 1,
            agent: 'worker-1',
            text: 'B'.repeat(8_000),
          })),
          totalCount: 50,
          hasMore: false,
          oldestSeq: 1,
          latestSeq: 50,
        } as T;
      }
      if (path.startsWith('/manual/agents/agent-1/subagents/sub-1/messages')) {
        return {
          messages: [{ id: 'sm-1', role: 'assistant', text: 'Subagent reply' }],
          hasOlder: false,
        } as T;
      }
      if (path.startsWith('/manual/conversations/conv-1/changes/file')) {
        return {
          path: 'src/app.ts',
          diff: 'D'.repeat(200_000),
        } as T;
      }
      if (path.startsWith('/manual/conversations/conv-1/changes/resolve')) {
        return { completed: ['src/app.ts'] } as T;
      }
      if (path.startsWith('/manual/conversations/conv-1/changes')) {
        return {
          workspaceId: 'ws-1',
          branch: 'main',
          files: Array.from({ length: 500 }, (_, idx) => ({
            path: `src/file-${idx}-${'p'.repeat(350)}.ts`,
            status: 'modified',
          })),
        } as T;
      }
      if (path.includes('/inbox/in-1/steer')) {
        return { ok: true } as T;
      }
      return undefined as T;
    },
  };

  // Unhandled method returns handled: false without calling findAgent
  assert.deepEqual(await handleManualMobileRpc('unknownMethod', {}, deps), { handled: false });

  // chatSnapshot: attachment parsing, ANSI stripping, tool truncation, thinking cap, 350KB cap
  const snapshotRes = await handleManualMobileRpc('chatSnapshot', { agentId: 'agent-1', anchor: 'm-2', older: true }, deps);
  assert.equal(snapshotRes.handled, true);
  assert.ok(calls[0].path.includes('anchor=m-2'));
  assert.ok(calls[0].path.includes('older=1'));
  const snapshotBytes = utf8ByteLength(JSON.stringify(snapshotRes.result));
  assert.ok(snapshotBytes <= 350_000, `chatSnapshot exceeded 350KB: ${snapshotBytes}`);
  const snapshot = snapshotRes.result as { messages: Array<Record<string, any>>; truncated: boolean; hasOlder: boolean };
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.hasOlder, true);

  // Verify small-payload snapshot preserves attachments, thinking cap, ANSI strip, max 25 tools
  const smallDeps: ManualRpcDeps = {
    ...deps,
    apiRequest: async <T>(path: string): Promise<T> => {
      if (path.startsWith('/manual/agents/agent-1/messages')) {
        return {
          messages: [
            {
              id: 'm-1',
              role: 'user',
              text: 'Hello\n\nAttached files (1):\n- "a.txt": "D:/repo/a.txt"',
              timestamp: '2026-12-01T10:01:00Z',
            },
            {
              id: 'm-2',
              role: 'assistant',
              text: 'Done',
              thinking: 't'.repeat(8_000),
              thinkingTokens: 500,
              tools: Array.from({ length: 30 }, (_, idx) => ({
                id: `t-${idx}`,
                name: 'bash',
                summary: '\u001b[32mok\u001b[0m',
                detail: `\u001b[31m${'d'.repeat(5_000)}\u001b[0m`,
                output: `\u001b[31m${'o'.repeat(5_000)}\u001b[0m`,
                status: idx === 0 ? 'failed' : 'completed',
              })),
            },
          ],
          hasOlder: false,
        } as T;
      }
      return {} as T;
    },
  };
  const smallSnap = (await handleManualMobileRpc('chatSnapshot', { agentId: 'agent-1' }, smallDeps)) as {
    handled: true;
    result: { messages: Array<Record<string, any>> };
  };
  assert.equal(smallSnap.result.messages[0].text, 'Hello');
  assert.deepEqual(smallSnap.result.messages[0].attachments, [{ name: 'a.txt', path: 'D:/repo/a.txt' }]);
  assert.equal(utf8ByteLength(smallSnap.result.messages[1].thinking), 4_096);
  assert.equal(smallSnap.result.messages[1].tools.length, 25);
  assert.equal(smallSnap.result.messages[1].tools[0].status, 'error');
  assert.equal(smallSnap.result.messages[1].tools[0].summary, 'ok');
  assert.equal(utf8ByteLength(smallSnap.result.messages[1].tools[0].detail), 2_048);
  assert.equal(utf8ByteLength(smallSnap.result.messages[1].tools[0].output), 2_048);

  // steerInbox & cancelInbox
  const steerRes = await handleManualMobileRpc('steerInbox', { agentId: 'agent-1', inboxId: 'in-1' }, deps);
  assert.deepEqual(steerRes, { handled: true, result: { ok: true } });
  const cancelRes = await handleManualMobileRpc('cancelInbox', { agentId: 'agent-1', inboxId: 'in-1' }, deps);
  assert.deepEqual(cancelRes, { handled: true, result: { ok: true } });

  // swarmBoard <= 250KB
  const swarmRes = await handleManualMobileRpc('swarmBoard', { agentId: 'agent-1' }, deps);
  assert.equal(swarmRes.handled, true);
  assert.ok(utf8ByteLength(JSON.stringify(swarmRes.result)) <= 250_000);
  const swarmPayload = swarmRes.result as { members: unknown[]; truncated: boolean };
  assert.equal(swarmPayload.members.length, 1);
  assert.equal(swarmPayload.truncated, true);

  // subagentMessages
  const subRes = await handleManualMobileRpc('subagentMessages', { agentId: 'agent-1', conversationId: 'sub-1' }, deps);
  assert.equal(subRes.handled, true);

  // changesSummary <= 150KB
  const changesRes = await handleManualMobileRpc('changesSummary', { agentId: 'agent-1' }, deps);
  assert.equal(changesRes.handled, true);
  assert.ok(utf8ByteLength(JSON.stringify(changesRes.result)) <= 150_000);
  assert.equal((changesRes.result as { truncated: boolean }).truncated, true);

  // changeFileDiff <= 120KB
  const diffRes = await handleManualMobileRpc('changeFileDiff', { agentId: 'agent-1', path: 'src/app.ts' }, deps);
  assert.equal(diffRes.handled, true);
  const diffPayload = diffRes.result as { diff: string; truncated: boolean };
  assert.equal(utf8ByteLength(diffPayload.diff), 120_000);
  assert.equal(diffPayload.truncated, true);

  // resolveChange validation + proxy
  await assert.rejects(() => handleManualMobileRpc('resolveChange', { agentId: 'agent-1', path: 'src/app.ts', action: 'invalid' }, deps));
  const resolveRes = await handleManualMobileRpc('resolveChange', { agentId: 'agent-1', path: 'src/app.ts', action: 'approve' }, deps);
  assert.deepEqual(resolveRes, { handled: true, result: { completed: ['src/app.ts'] } });
}

async function testOrchestratorRpc() {
  assert.deepEqual([...ORCHESTRATOR_MUTATING_METHODS], ['missionSend', 'replyMissionQuestion', 'decideApproval']);

  const requests: Array<{ path: string; body?: unknown }> = [];
  const deps: OrchestratorRpcDeps = {
    required,
    apiRequest: async <T>(path: string, init?: RequestInit): Promise<T> => {
      requests.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === '/missions/mission-1/graph') {
        return {
          mission: { id: 'mission-1', workspaceId: 'ws-1', title: 'Ship feature', status: 'running' },
          tasks: Array.from({ length: 400 }, (_, idx) => ({
            id: `task-${idx}`,
            title: `Task ${idx} ${'x'.repeat(1_000)}`,
            status: 'in_progress',
            assignedAgentId: 'a-1',
            dependsOn: ['task-0'],
          })),
          agents: [{ id: 'a-1', displayName: 'Coder', status: 'running', taskId: 'task-0' }],
          approvals: [{ id: 'app-1', type: 'plan', description: 'Approve plan', status: 'pending' }],
          questions: [{ questionId: 'q-1', prompt: 'Which DB?', agentInstanceId: 'a-1', status: 'pending' }],
          timeline: Array.from({ length: 60 }, (_, idx) => ({ id: `ev-${idx}`, kind: 'turn' })),
        } as T;
      }
      if (path === '/missions/mission-1') {
        return { mission: { id: 'mission-1', workspaceId: 'ws-1', status: 'running' } } as T;
      }
      if (path === '/insights/usage-limits') {
        return { providers: [{ name: 'openai', remaining: 90 }] } as T;
      }
      return { ok: true } as T;
    },
  };

  assert.deepEqual(await handleOrchestratorMobileRpc('other', {}, deps), { handled: false });

  // Workspace ownership guard on missionGraph
  await assert.rejects(
    () => handleOrchestratorMobileRpc('missionGraph', { workspaceId: 'ws-other', missionId: 'mission-1' }, deps),
    /workspace/,
  );

  // missionGraph byte budget & timeline cap (<= 40)
  const graphRes = await handleOrchestratorMobileRpc('missionGraph', { workspaceId: 'ws-1', missionId: 'mission-1' }, deps);
  assert.equal(graphRes.handled, true);
  assert.ok(utf8ByteLength(JSON.stringify(graphRes.result)) <= 350_000);
  const graph = graphRes.result as { timeline: unknown[]; truncated: boolean; tasks: Array<{ status: string }> };
  assert.ok(graph.timeline.length <= 40);
  assert.equal(graph.truncated, true);
  assert.equal(graph.tasks[0].status, 'in-progress');

  // missionSend (mission-level and agent-level)
  await handleOrchestratorMobileRpc('missionSend', { workspaceId: 'ws-1', missionId: 'mission-1', text: 'Focus on tests' }, deps);
  await handleOrchestratorMobileRpc('missionSend', { workspaceId: 'ws-1', missionId: 'mission-1', agentId: 'a-1', text: 'Check lint' }, deps);
  assert.ok(requests.some(r => r.path === '/missions/mission-1/messages'));
  assert.ok(requests.some(r => r.path === '/missions/mission-1/agents/a-1/messages'));

  // replyMissionQuestion validation & proxy
  await assert.rejects(() => handleOrchestratorMobileRpc('replyMissionQuestion', {
    workspaceId: 'ws-1', missionId: 'mission-1', questionId: 'q-1', answers: [],
  }, deps));
  await handleOrchestratorMobileRpc('replyMissionQuestion', {
    workspaceId: 'ws-1', missionId: 'mission-1', questionId: 'q-1', answers: [['Postgres']],
  }, deps);
  const replyReq = requests.find(r => r.path === '/missions/mission-1/questions/q-1/reply');
  assert.ok(replyReq);
  assert.deepEqual((replyReq.body as { answers: string[][] }).answers, [['Postgres']]);
  assert.equal(typeof (replyReq.body as { clientRequestId: string }).clientRequestId, 'string');

  // decideApproval validation & normalization
  await assert.rejects(() => handleOrchestratorMobileRpc('decideApproval', {
    workspaceId: 'ws-1', missionId: 'mission-1', approvalId: 'app-1', decision: 'maybe',
  }, deps));
  await handleOrchestratorMobileRpc('decideApproval', {
    workspaceId: 'ws-1', missionId: 'mission-1', approvalId: 'app-1', decision: 'approve', note: 'LGTM',
  }, deps);
  const decideReq = requests.find(r => r.path === '/approvals/app-1/decide');
  assert.deepEqual(decideReq?.body, { decision: 'approved', reason: 'LGTM' });

  // usageLimits success & fallback
  const limitsRes = await handleOrchestratorMobileRpc('usageLimits', {}, deps);
  assert.deepEqual(limitsRes, { handled: true, result: { providers: [{ name: 'openai', remaining: 90 }] } });

  const failingDeps: OrchestratorRpcDeps = {
    required,
    apiRequest: async () => { throw new Error('network down'); },
  };
  const fallbackLimits = await handleOrchestratorMobileRpc('usageLimits', {}, failingDeps);
  assert.deepEqual(fallbackLimits, { handled: true, result: { unavailable: true } });
}

async function main() {
  await testManualRpc();
  await testOrchestratorRpc();
}

void main();

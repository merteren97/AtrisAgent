import assert from 'node:assert/strict';
import { createRemoteAgentHost } from './remote-agent-host';

async function main() {
  const command = { id: 'request', workspaceId: 'project', conversationId: 'chat', agentId: 'agent', text: 'Hello' };
  let writes = 0;
  let status = 'open';
  let inputReady: boolean | null = true;
  const host = createRemoteAgentHost({
    conversations: async () => [{ id: 'chat', workspaceId: 'project', agents: [{ id: 'agent', conversationId: 'chat' }] }],
    terminalStatus: async () => ({ status, inputReady }),
    writeMessage: async (id, text) => { assert.equal(id, 'agent'); assert.equal(text, 'Hello'); writes++; },
  });
  assert.equal(await host.deliver({ ...command, workspaceId: 'another' }), 'unavailable');
  assert.equal(await host.deliver({ ...command, agentId: 'another' }), 'unavailable');
  status = 'closed';
  assert.equal(await host.deliver(command), 'unavailable');
  status = 'open'; inputReady = false;
  assert.equal(await host.deliver(command), 'unavailable');
  assert.equal(writes, 0);
  inputReady = true;
  assert.equal(await host.deliver(command), 'delivered');
  assert.equal(writes, 1);

  const turns: string[] = [];
  let activeTurn: string | undefined = 'turn-1';
  const codex = createRemoteAgentHost({
    conversations: async () => [{ id: 'chat', workspaceId: 'project', agents: [{ id: 'agent', conversationId: 'chat', runtimeType: 'codex' }] }],
    terminalStatus: async () => ({status:'open', inputReady:true}),
    codexActivity: async () => ({state:'working', steerTurnId:activeTurn}),
    writeMessage: async () => { throw new Error('Do not paste into an active turn'); },
    sendPrompt: async (_, text, delivery, turn) => { turns.push([text, delivery, turn].join('/')); },
  });
  assert.equal(await codex.deliver(command), 'delivered');
  activeTurn = undefined;
  assert.equal(await codex.deliver(command), 'unavailable');
  assert.deepEqual(turns, ['Hello/steer/turn-1']);

  // Non-auto delivery without sendPrompt is unavailable
  assert.equal(await host.deliver({ ...command, delivery: 'steer' }), 'unavailable');

  // OpenCode v2 / API-driven prompt routing
  const promptCalls: Array<{ id: string; text: string; delivery: string }> = [];
  let ptyWrites = 0;
  let currentRuntime = 'opencode';
  const hybridHost = createRemoteAgentHost({
    conversations: async () => [{
      id: 'chat',
      workspaceId: 'project',
      agents: [{ id: 'agent', conversationId: 'chat', runtimeType: currentRuntime }],
    }],
    terminalStatus: async () => ({ status: 'closed', inputReady: false }),
    writeMessage: async () => { ptyWrites++; },
    sendPrompt: async (id, text, delivery) => {
      promptCalls.push({ id, text, delivery });
      return { accepted: true };
    },
  });

  // OpenCode runtime uses sendPrompt even with default 'auto' delivery
  assert.equal(await hybridHost.deliver(command), 'delivered');
  assert.equal(await hybridHost.deliver({ ...command, delivery: 'queue' }), 'delivered');
  assert.equal(ptyWrites, 0);

  // Interactive PTY runtime uses sendPrompt when delivery is 'queue' or 'steer'
  currentRuntime = 'codex';
  assert.equal(await hybridHost.deliver({ ...command, delivery: 'steer' }), 'delivered');
  // Interactive PTY runtime falls back to terminalStatus + writeMessage when delivery is 'auto'
  assert.equal(await hybridHost.deliver(command), 'unavailable');

  assert.deepEqual(promptCalls, [
    { id: 'agent', text: 'Hello', delivery: 'auto' },
    { id: 'agent', text: 'Hello', delivery: 'queue' },
    { id: 'agent', text: 'Hello', delivery: 'steer' },
  ]);
}

void main();

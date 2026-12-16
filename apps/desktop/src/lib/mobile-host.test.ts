import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

async function main() {
  let startupPolls = 0;
  let writes = 0; let closed = 0; let terminal = 'open'; let activity = 'ready';
  const stored = new Map<string, string>();
  const secureSecrets = new Map<string, string>();
  const storage = { getItem: (key: string) => stored.get(key) || null, setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); } };
  (globalThis as any).localStorage = storage;
  (globalThis as any).window = { __TAURI_INTERNALS__: { invoke: async (command: string, args: any) => {
    if (command === 'manual_terminal_snapshot') return { status: terminal, inputReady: startupPolls-- <= 0 };
    if (command === 'manual_terminal_write') { assert.equal(args.id, 'agent'); assert.equal(args.paste, true); writes++; return; }
    if (command === 'manual_terminal_close') { closed++; return; }
    if (command === 'read_local_secret') return secureSecrets.get(args.secretRef) ?? null;
    if (command === 'store_local_secret') { secureSecrets.set(args.secretRef, args.value); return null; }
    if (command === 'delete_local_secret') { secureSecrets.delete(args.secretRef); return null; }
    throw new Error(`Unexpected native command: ${command}`);
  } } };
  (globalThis as any).window.localStorage = storage;
  const agent = { id: 'agent', conversationId: 'conversation', name: 'Codex', catalogId: 'model-a', runtimeType: 'codex', model: 'model-a', accountProfileId: 'account', providerSessionId: 'provider-session', cwd: 'test-workspace', createdAt: '' };
  const conversation = { id: 'conversation', workspaceId: 'workspace', title: 'Task', createdAt: '', agents: [agent] };
  let workspaceList: Array<{ id: string; name: string }> = [{ id: 'workspace', name: 'Project' }];
  let activityAt: string | undefined;
  let missionUpdatedAt: string | undefined;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/workspaces') { res.end(JSON.stringify(workspaceList)); return; }
    if (req.url === '/api/manual/conversations?workspaceId=workspace') { res.end(JSON.stringify([conversation])); return; }
    if (req.url?.startsWith('/api/manual/conversations?workspaceId=')) { res.end(JSON.stringify([])); return; }
    if (req.url === '/api/workspaces/workspace/plans') { res.end(JSON.stringify([{ id: 'plan', title: 'Plan', status: 'draft', archivedAt: null }, { id: 'old', title: 'Archived', status: 'ready', archivedAt: '2026-01-01' }])); return; }
    if (req.url?.startsWith('/api/workspaces/') && req.url.endsWith('/plans')) { res.end(JSON.stringify([])); return; }
    if (req.url === '/api/missions?workspaceId=workspace') { res.end(JSON.stringify([{ id: 'mission', title: 'Orchestration', status: 'running', description: 'private details', ...(missionUpdatedAt ? { updatedAt: missionUpdatedAt } : {}) }])); return; }
    if (req.url?.startsWith('/api/missions?workspaceId=')) { res.end(JSON.stringify([])); return; }
    if (req.url === '/api/workspaces/workspace/plans/plan/document?path=plan.md') { res.end(JSON.stringify({ content: '# Plan', revision: '1' })); return; }
    if (req.url === '/api/missions/mission') { res.end(JSON.stringify({ mission: { workspaceId: 'workspace', description: 'Mission description' }, tasks: [{ id: 'task', title: 'Test', status: 'running', description: 'Run tests' }] })); return; }
    if (req.url === '/api/manual/agents/agent/activity') { res.end(JSON.stringify({ state: activity, ...(activityAt ? { at: activityAt } : {}) })); return; }
    if (req.url === '/api/manual/agents/agent/messages') { res.end(JSON.stringify({ messages: [{ id: 'message', role: 'assistant', text: 'Persisted provider history' }] })); return; }
    res.statusCode = 404; res.end('{"error":"Unexpected test route"}');
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const { configureApiRuntime } = await import('./api-client');
    configureApiRuntime({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    const { useAccountStore } = await import('@/stores/account-store');
    useAccountStore.setState({ discoveredModels: [{ catalogId: 'model-a', name: 'Codex Model', accountProfileId: 'account', runtimeType: 'codex', available: true, availability: 'available', supportedReasoning: ['high'] }] as any });
    const { handleMobileRequest } = await import('./mobile-host');
    const projects = await handleMobileRequest('workspaces', {}) as any[];
    assert.equal(projects[0].agents[0].id, 'agent');
    assert.equal(projects[0].agents[0].status, 'idle');
    assert.deepEqual(projects[0].plans, [{ id: 'plan', title: 'Plan', status: 'draft' }]);
    assert.deepEqual(projects[0].missions, [{ id: 'mission', title: 'Orchestration', status: 'running' }]);
    assert.deepEqual(await handleMobileRequest('planDetail', { workspaceId: 'workspace', planId: 'plan' }), { content: '# Plan', truncated: false });
    await assert.rejects(handleMobileRequest('planDetail', { workspaceId: 'workspace', planId: 'old' }), /no longer exists/);
    assert.deepEqual(await handleMobileRequest('missionDetail', { workspaceId: 'workspace', missionId: 'mission' }), { description: 'Mission description', tasks: [{ id: 'task', title: 'Test', status: 'running', description: 'Run tests' }] });
    await assert.rejects(handleMobileRequest('missionDetail', { workspaceId: 'wrong', missionId: 'mission' }), /no longer exists/);
    assert.deepEqual(await handleMobileRequest('messages', { agentId: 'agent' }), [{ id: 'message', role: 'assistant', text: 'Persisted provider history' }]);
    const command = { agentId: 'agent', workspaceId: 'workspace', conversationId: 'conversation', id: 'request-1', text: 'Continue' };
    await assert.rejects(handleMobileRequest('send', { ...command, workspaceId: 'wrong' }), /context changed/);
    assert.equal(writes, 0);
    startupPolls = 2;
    assert.deepEqual(await handleMobileRequest('send', command), { status: 'delivered' });
    assert.deepEqual(await handleMobileRequest('send', command), { status: 'delivered' });
    assert.equal(writes, 1);
    assert.equal(startupPolls, -1, 'wait for terminal readiness before the first write');
    activity = 'attention';
    assert.deepEqual(await handleMobileRequest('send', { ...command, id: 'waiting' }), { status: 'rejected', reason: 'unavailable' });
    assert.equal(writes, 1);
    terminal = 'closed';
    assert.deepEqual(await handleMobileRequest('send', { ...command, id: 'request-2' }), { status: 'rejected', reason: 'unavailable' });
    assert.equal(writes, 1);
    terminal = 'open'; activity = 'working';
    await assert.rejects(handleMobileRequest('setModel', { agentId: 'agent', expectedModelId: 'model-a', modelId: 'model-a', reasoning: 'high' }), /current turn/);
    await assert.rejects(handleMobileRequest('setModel', { agentId: 'agent', expectedModelId: 'model-a', modelId: 'model-a', reasoning: 'invalid' }), /reasoning/);
    assert.equal(closed, 0, 'Rejected model changes must not close a native session');
    await assert.rejects(handleMobileRequest('send', { ...command, agentId: 'missing' }), /no longer exists/);
    await assert.rejects(handleMobileRequest('arbitrary-command', { agentId: 'agent' }), /Unsupported/);

    // Persisted desktop mobile host state survives disconnectMobileHost and is cleared by stopMobileHost.
    const { disconnectMobileHost, restoreMobileHost, revokeMobile, startMobileHost, stopMobileHost, useMobileHost } = await import('./mobile-host');
    const persisted = {
      hostId: '11111111-1111-4111-8111-111111111111',
      secret: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      relay: 'ws://127.0.0.1:4190/remote/v1/ws',
      approvedDevices: [{ id: 'sess-1', username: 'owner', approved: true, online: false, deviceId: 'phone-1' }],
    };
    // Legacy plaintext localStorage entry must migrate into OS secure storage and be purged from localStorage.
    storage.setItem('atris.desktop.mobile-host.v1', JSON.stringify(persisted));
    disconnectMobileHost();
    // restoreMobileHost migrates from legacy localStorage into secureSecrets and restores initialApprovedDevices.
    await restoreMobileHost('owner-token');
    assert.equal(storage.getItem('atris.desktop.mobile-host.v1'), null, 'legacy plaintext localStorage secret must be purged after migration');
    assert.ok(secureSecrets.get('session:mobile-host-v1'), 'migrated pairing must be stored in OS secure storage');
    assert.equal(useMobileHost.getState().devices.length, 1);
    assert.equal(useMobileHost.getState().devices[0].deviceId, 'phone-1');
    assert.equal(useMobileHost.getState().expiresAt, 0, 'restoreMobileHost must use expiresAt: 0');
    disconnectMobileHost();
    assert.ok(secureSecrets.get('session:mobile-host-v1'), 'disconnectMobileHost must preserve persisted pairing in secure storage');
    stopMobileHost();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(secureSecrets.get('session:mobile-host-v1'), undefined, 'stopMobileHost must clear persisted pairing from secure storage');

    // Mock window event listeners for wake triggers & fake sockets for disconnect/reconnect/4009 tests.
    const windowListeners = new Map<string, Set<() => void>>();
    (globalThis as any).window.addEventListener = (type: string, listener: () => void) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type)!.add(listener);
    };
    (globalThis as any).window.removeEventListener = (type: string, listener: () => void) => {
      windowListeners.get(type)?.delete(listener);
    };

    class FakeSocket {
      readyState = 0;
      sent: string[] = [];
      private listeners = new Map<string, Array<(event: any) => void>>();
      addEventListener(type: string, listener: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type)!.push(listener);
      }
      send(data: string) {
        this.sent.push(data);
        const parsed = JSON.parse(data);
        if (parsed.type === 'auth') {
          queueMicrotask(() => this.emit('message', { data: JSON.stringify({ type: 'registered' }) }));
        }
      }
      close() {
        this.readyState = 3;
      }
      emit(type: string, event: any) {
        if (type === 'open') this.readyState = 1;
        if (type === 'close') this.readyState = 3;
        for (const listener of this.listeners.get(type) || []) listener(event);
      }
    }

    const sockets: FakeSocket[] = [];
    const fakeFactory = () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      queueMicrotask(() => socket.emit('open', {}));
      return socket;
    };

    // 1. Unexpected relay disconnect preserves approvedDevices and reconnects with expiresAt: 0.
    secureSecrets.set('session:mobile-host-v1', JSON.stringify(persisted));
    await restoreMobileHost('owner-token', undefined, { socketFactory: fakeFactory });
    assert.equal(useMobileHost.getState().status, 'online');
    assert.equal(useMobileHost.getState().expiresAt, 0, 'silent restore must keep expiresAt: 0');
    assert.equal(useMobileHost.getState().code, '', 'silent restore must not expose a pairing code');

    sockets[0].emit('close', { code: 1006, reason: 'network drop' });
    assert.equal(useMobileHost.getState().status, 'reconnecting');
    assert.equal(useMobileHost.getState().expiresAt, 0);
    const afterUnexpectedClose = JSON.parse(secureSecrets.get('session:mobile-host-v1') || '{}');
    assert.equal(afterUnexpectedClose.approvedDevices.length, 1, 'unexpected disconnect must preserve persisted approvedDevices');
    assert.equal(afterUnexpectedClose.approvedDevices[0].deviceId, 'phone-1');

    // Trigger window 'online' wake event -> immediate reconnect with expiresAt: 0.
    for (const listener of windowListeners.get('online') || []) listener();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(sockets.length, 2, 'wake trigger should immediately open a new socket');
    assert.equal(useMobileHost.getState().status, 'online');
    assert.equal(useMobileHost.getState().expiresAt, 0, 'auto-reconnect must use expiresAt: 0');

    // 2. Close code 4009 (Host replaced) must NOT auto-reconnect and must preserve approvedDevices.
    sockets[1].emit('close', { code: 4009, reason: 'Host replaced' });
    assert.equal(useMobileHost.getState().status, 'error');
    assert.match(useMobileHost.getState().error, /another window/i);
    for (const listener of windowListeners.get('focus') || []) listener();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(sockets.length, 2, 'close code 4009 must not auto-reconnect');
    const after4009 = JSON.parse(secureSecrets.get('session:mobile-host-v1') || '{}');
    assert.equal(after4009.approvedDevices.length, 1, '4009 disconnect must preserve persisted approvedDevices');

    // 3. Explicit revokeMobile removes device from persisted approvedDevices and state.
    revokeMobile('sess-1');
    await new Promise(resolve => setTimeout(resolve, 10));
    const afterRevoke = JSON.parse(secureSecrets.get('session:mobile-host-v1') || '{}');
    assert.equal(afterRevoke.approvedDevices.length, 0, 'revokeMobile must remove device from persisted approvedDevices');
    assert.equal(useMobileHost.getState().devices.length, 0, 'revokeMobile must remove device from store state');

    // 4. Explicit openPairingWindow: true sets expiresAt > Date.now() and generates a pairing code.
    await startMobileHost('owner-token', persisted.relay, { openPairingWindow: true, socketFactory: fakeFactory });
    assert.equal(useMobileHost.getState().status, 'online');
    assert.ok(useMobileHost.getState().expiresAt > Date.now(), 'explicit openPairingWindow must set future expiresAt');
    assert.ok(useMobileHost.getState().code.startsWith('atrisagent:'), 'explicit openPairingWindow must generate pairing code');
    assert.equal(storage.getItem('atris.desktop.mobile-host.v1'), null, 'mobile host secret must never be written to localStorage');

    // Desktop workspace ordering, pinned flags, and activity/mission timestamps propagate to mobile.
    const { useWorkspaceStore } = await import('@/stores/workspace-store');
    workspaceList = [
      { id: 'ws-alpha', name: 'Alpha' },
      { id: 'workspace', name: 'Project' },
      { id: 'ws-pinned', name: 'Pinned Project' },
    ];
    activityAt = '2026-12-08T01:45:00.000Z';
    missionUpdatedAt = '2026-12-08T01:40:00.000Z';
    useWorkspaceStore.setState({
      workspaceOrder: ['ws-pinned', 'workspace', 'ws-alpha'],
      pinnedWorkspaceIds: ['ws-pinned'],
    });
    const orderedProjects = await handleMobileRequest('workspaces', {}) as any[];
    assert.deepEqual(
      orderedProjects.map(p => ({ id: p.id, pinned: p.pinned, orderIndex: p.orderIndex })),
      [
        { id: 'ws-pinned', pinned: true, orderIndex: 0 },
        { id: 'workspace', pinned: false, orderIndex: 1 },
        { id: 'ws-alpha', pinned: false, orderIndex: 2 },
      ],
    );
    assert.equal(orderedProjects[1].agents[0].updatedAt, '2026-12-08T01:45:00.000Z');
    assert.equal(orderedProjects[1].missions[0].updatedAt, '2026-12-08T01:40:00.000Z');
    workspaceList = [{ id: 'workspace', name: 'Project' }];
    activityAt = undefined;
    missionUpdatedAt = undefined;
    useWorkspaceStore.setState({ workspaceOrder: [], pinnedWorkspaceIds: [] });

    stopMobileHost();
    assert.equal(windowListeners.get('online')?.size ?? 0, 0, 'stopMobileHost must clean up wake listeners');
    assert.equal(windowListeners.get('focus')?.size ?? 0, 0, 'stopMobileHost must clean up focus listeners');
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}
void main();

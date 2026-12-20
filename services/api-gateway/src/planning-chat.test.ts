import assert from 'node:assert/strict';
import { manualCoordination } from './manual-coordination';
import { planningParentId } from './planning-chat';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { AccountProfile, CapabilitySnapshot, ModelDescriptor, RuntimeType } from '@atris-agent-code/domain';
import type { LocalEventBus } from '@atris-agent-code/event-bus';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import type { SpawnAgentOptions } from '@atris-agent-code/runtime-host';
import {
  PlanningChatController, extractPlanningUpdates, installPlanningChatRoutes,
  type PlanningChatAdapter, type PlanningChatOptions, type PlanningChatRecord, type PlanningChatState, type PlanningChatStorage,
} from './planning-chat';
import { PlanningStore } from './planning-store';
import type { PlanningConversation } from './planning-conversations';
import { isLocalDataRequest } from './local-data-access';
import { installManualConversations } from './manual-conversations';

class Storage implements PlanningChatStorage {
  conversations = new Map<string, PlanningConversation[]>();
  readConversations(w: string, p: string) { this.get(w, p); return structuredClone(this.conversations.get(JSON.stringify([w, p])) || []); }
  writeConversations(w: string, p: string, entries: PlanningConversation[]) { this.get(w, p); this.conversations.set(JSON.stringify([w, p]), structuredClone(entries)); }
  deleteConversationMessages(w: string, p: string, conversationId: string) {
    this.get(w, p);
    const key = this.key(w, p);
    const normalizedId = conversationId.toLowerCase();
    const records = this.journals.get(key) || [];
    const kept: PlanningChatRecord[] = [];
    const turnIds = new Set<string>();
    let deletedMessages = 0;
    for (const record of records) {
      const msgConvId = String(record.planningChat?.conversationId || 'default').toLowerCase();
      if (msgConvId === normalizedId) {
        deletedMessages += 1;
        if (typeof record.planningChat?.turnId === 'string') turnIds.add(record.planningChat.turnId);
      } else {
        kept.push(record);
      }
    }
    this.journals.set(key, kept);
    return { deletedMessages, turnIds: [...turnIds] };
  }
  journals = new Map<string, PlanningChatRecord[]>();
  documents = new Map<string, { content: string; revision: string }>();
  writes = 0;
  key(w: string, p: string) { return `${w}:${p}`; }
  workspace(w: string) { if (!['w', 'other-workspace'].includes(w)) throw Object.assign(new Error('Workspace not found'), { status: 404 }); return { path: process.cwd() }; }
  get(w: string, p: string) {
    this.workspace(w);
    if (!['p', 'other-plan'].includes(p)) throw Object.assign(new Error('Plan not found'), { status: 404 });
    return { documents: [{ path: 'plan.md' }, { path: 'research/context.md' }] };
  }
  listFiles() { return [{ path: 'plan.md' }, { path: 'research/context.md' }]; }
  readDocument(w: string, p: string, path: string) {
    const result = this.documents.get(`${this.key(w, p)}:${path}`);
    if (!result) throw Object.assign(new Error('Document not found'), { status: 404 });
    return { ...result };
  }
  writeDocument(w: string, p: string, input: { path: string; content: string; expectedRevision: string | null }) {
    const key = `${this.key(w, p)}:${input.path}`;
    if ((this.documents.get(key)?.revision ?? null) !== input.expectedRevision) throw Object.assign(new Error('Revision conflict'), { statusCode: 409, code: 'REVISION_CONFLICT' });
    this.writes += 1;
    const result = { content: input.content, revision: `revision-${this.writes}` };
    this.documents.set(key, result);
    return result;
  }
  readMessages(w: string, p: string) { return structuredClone(this.journals.get(this.key(w, p)) || []); }
  appendMessage(w: string, p: string, record: PlanningChatRecord) {
    const key = this.key(w, p);
    this.journals.set(key, [...(this.journals.get(key) || []), structuredClone(record)]);
  }
  seed() {
    for (const w of ['w', 'other-workspace']) for (const p of ['p', 'other-plan']) {
      this.documents.set(`${this.key(w, p)}:plan.md`, { content: `# Plan for ${w}/${p}`, revision: 'initial' });
      this.documents.set(`${this.key(w, p)}:research/context.md`, { content: `Research for ${w}/${p}`, revision: 'initial-research' });
    }
    return this;
  }
}

const capabilities = (): CapabilitySnapshot => ({ structuredEventStreaming: true, sessionResume: false, modelSelection: true,
  reasoningControl: true, toolCallEvents: true, interactiveApproval: false, usageInfo: false, cancellation: true,
  worktreeAwareness: true, headlessAuth: false, nativeSubAgent: false });

class Adapter implements PlanningChatAdapter {
  options?: SpawnAgentOptions;
  profile?: AccountProfile;
  cancelled: string[] = [];
  shutdowns = 0;
  caps = capabilities();
  spawnWait?: Promise<void>;
  cancelWait?: Promise<void>;
  shutdownWait?: Promise<void>;
  onSpawn?: (adapter: Adapter) => void;
  constructor(readonly bus: LocalEventBus) {}
  configureProfile(profile: AccountProfile) { this.profile = profile; }
  async probeCapabilities() { return this.caps; }
  async spawnAgent(options: SpawnAgentOptions) {
    this.options = options;
    this.emit('agent_started', { role: options.role, model: options.model });
    this.onSpawn?.(this);
    await this.spawnWait;
    return { id: options.sessionId!, agentInstanceId: options.sessionId!, runtimeSessionId: `native-${options.sessionId}`, startedAt: new Date().toISOString(), endedAt: null };
  }
  async cancel(sessionId: string) { this.cancelled.push(sessionId); await this.cancelWait; }
  async shutdown() { this.shutdowns += 1; await this.shutdownWait; }
  emit(type: string, data: Record<string, unknown> = {}) {
    assert(this.options);
    this.bus.emit({ id: `event-${Math.random()}`, type, missionId: this.options.missionId, taskId: this.options.taskId,
      agentInstanceId: this.options.sessionId!, timestamp: new Date().toISOString(), ...data } as AgentEvent);
  }
}

function fixture(runtime: RuntimeType = 'codex', store = new Storage().seed()) {
  const profile: AccountProfile = { id: 'account', provider: 'openai', runtimeType: runtime, profileName: 'Test account',
    authStatus: 'connected', configDir: '/fixture-config', supportedModels: [], usageScope: null, createdAt: '', updatedAt: '', profileMode: 'shared_cli' };
  const model: ModelDescriptor = { catalogId: 'catalog-route', runtimeId: runtime, accountProfileId: 'account', providerId: 'openai',
    runtimeModelId: 'provider-model', displayName: 'Test model', supportedRoles: ['researcher'], supportedReasoning: ['low', 'high'],
    inputModalities: ['text'], availability: 'available', source: 'discovered' };
  const adapters: Adapter[] = [];
  let configure: ((adapter: Adapter) => void) | undefined;
  const options: PlanningChatOptions = {
    store,
    runtimeHost: {
      getModelCatalogService: () => ({ resolveModelDescriptor: async (id: string) => id === model.catalogId || id === model.runtimeModelId ? { ...model } : undefined }) as any,
      getAccountProfileManager: () => ({ getProfileById: async (id: string) => id === profile.id ? { ...profile } : undefined }) as any,
    },
    createAdapter: (_runtime, bus) => { const adapter = new Adapter(bus); configure?.(adapter); adapters.push(adapter); return adapter; },
  };
  return { store, options, model, profile, adapters, configure: (callback: (adapter: Adapter) => void) => { configure = callback; }, controller: new PlanningChatController(options) };
}
const input = (id = 'client-1') => ({ id, text: 'Help me plan this feature.', catalogId: 'catalog-route', reasoning: 'high' });
const delay = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function until(predicate: () => boolean) {
  for (let count = 0; count < 100; count += 1) { if (predicate()) return; await delay(2); }
  assert.fail('Timed out waiting for fixture lifecycle');
}
const update = (path: string, content: string) => `\n\`\`\`atris-plan-update\n${JSON.stringify({ path, content })}\n\`\`\``;

// A provider can deliver thousands of events in one pipe read. Never perform a
// full-history rewrite/fsync for every token on the shared HTTP event loop.
{
  const f = fixture();
  try {
    await f.controller.send('w', 'p', input());
    await until(() => Boolean(f.adapters[0]?.options));
    const before = f.store.readMessages('w', 'p').length;
    for (let index = 0; index < 2_000; index += 1) {
      f.adapters[0].emit('text_delta', { content: index % 2 ? 'y' : 'x' });
      f.adapters[0].emit('tool_call_started', { toolName: `Read-${index}` });
    }
    assert(f.store.readMessages('w', 'p').length - before <= 2,
      'Burst streaming must coalesce persistence instead of blocking unrelated API requests with per-event writes');
    const state = f.controller.get('w', 'p');
    assert.equal(state.messages.at(-1)?.content, 'xy'.repeat(1_000));
    assert.equal(state.activity, 'Reading with Read-1999');
    f.adapters[0].emit('task_completed', { result: 'Codex turn completed' });
    assert.equal(f.controller.get('w', 'p').status, 'complete');
    assert.equal(f.controller.get('w', 'p').messages.at(-1)?.content, 'xy'.repeat(1_000));
  } finally { await f.controller.close(); }
}

// Real disk journal + real manual routes on the same HTTP server, under an
// ongoing provider event flood. No external CLI, account or user data is used.
{
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-planning-concurrency-')));
  const store = new PlanningStore(id => id === 'w' ? { id, path: temporary } : undefined);
  store.create('w', { id: 'p', title: 'Concurrency regression' });
  let journalWrites = 0;
  const append = store.appendMessage.bind(store);
  store.appendMessage = (...args) => { journalWrites += 1; return append(...args); };
  const sqlite = new Database(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON; CREATE TABLE workspaces (id TEXT PRIMARY KEY, path TEXT); CREATE TABLE missions (id TEXT PRIMARY KEY, workspace_id TEXT);');
  sqlite.prepare('INSERT INTO workspaces VALUES (?, ?)').run('w', temporary);
  const f = fixture();
  const app = express(); app.use(express.json());
  const controller = installPlanningChatRoutes(app, { ...f.options, store });
  const manual = installManualConversations(app, sqlite, f.options.runtimeHost as any, temporary);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let streaming: ReturnType<typeof setInterval> | undefined;
  let emitted = 0;
  const request = (route: string, method = 'GET', body?: unknown) => fetch(`${origin}/api${route}`, {
    method, signal: AbortSignal.timeout(3_000), headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    await controller.send('w', 'p', input());
    await until(() => Boolean(f.adapters[0]?.options));
    await controller.listConversations('w','p');
    const base='/planning/w/plans/p/chat/conversations/default';
    const exchange=manual.subagents.exchange;
    const team=planningParentId('w','p');
    const channel=exchange.open(team,'reviewer','Review',()=>{});
    const pending=exchange.ask(channel,[{question:'Release target?',options:[]}],'question',true);
    const early=await request(base+'/swarm');
    assert.equal(early.status,200);
    assert.deepEqual((await early.json() as any).questions,[]);
    const reply='/subagents/questions/'+pending.questionId;
    assert.notEqual((await request(base+reply,'POST',{answers:[['early']]})).status,200);
    exchange.escalate(team,pending.questionId);
    const escalated=await request(base+'/swarm');
    assert.equal((await escalated.json() as any).questions[0].questionId,pending.questionId);
    assert.notEqual((await request(base.replace('default',randomUUID())+reply,'POST',{answers:[['wrong']]})).status,200);
    assert.equal((await request(base+reply,'POST',{answers:[['desktop']]})).status,200);
    assert.deepEqual(await exchange.call(channel,'agent_wait_answer',{questionId:pending.questionId}),{status:'answered',answers:[['desktop']]});
    exchange.close(channel);
    streaming = setInterval(() => {
      if (emitted >= 10_000) return;
      for (let index = 0; index < 100; index += 1) {
        f.adapters[0].emit('text_delta', { content: emitted % 2 ? 'y' : 'x' });
        f.adapters[0].emit('tool_call_completed', { toolName: 'Read' });
        emitted += 1;
      }
    }, 5);
    await until(() => emitted > 0);
    for (let index = 0; index < 3; index += 1) {
      const id = randomUUID(); const agentId = randomUUID();
      assert.equal((await request('/manual/conversations', 'POST', { id, workspaceId: 'w' })).status, 200);
      assert.equal((await request(`/manual/conversations/${id}/agents`, 'POST', { id: agentId, catalogId: 'catalog-route' })).status, 200);
      const listed = await request('/manual/conversations?workspaceId=w');
      assert.equal(listed.status, 200);
      assert((await listed.json()).some((item: any) => item.id === id && item.agents.some((agent: any) => agent.id === agentId)));
      assert.equal((await request(`/manual/agents/${agentId}/messages`)).status, 200);
      assert.equal((await request(`/manual/agents/${agentId}`, 'DELETE')).status, 204);
      assert.equal((await request(`/manual/conversations/${id}`, 'DELETE')).status, 204);
    }
    await delay(180); // Exercise scheduled persistence without a chat poll/finish.
    assert(store.readMessages('w', 'p').some(record => record.planningChat?.kind === 'delta'));
    clearInterval(streaming); streaming = undefined;
    assert(emitted >= 100);
    assert(journalWrites < emitted / 10, 'Disk writes must scale with flush windows, not provider event count');
    f.adapters[0].emit('task_completed', { result: 'Codex turn completed' });
    const final = controller.get('w', 'p');
    assert.equal(final.status, 'complete');
    assert.equal(final.messages.at(-1)?.content, 'xy'.repeat(emitted / 2));
    assert.equal(new PlanningChatController({ ...f.options, store }).get('w', 'p').messages.at(-1)?.content, 'xy'.repeat(emitted / 2));
    console.log(`Planning/manual concurrency: ${emitted} text + ${emitted} activity events, ${journalWrites} journal writes; manual create/list/read/delete passed.`);
  } finally {
    if (streaming) clearInterval(streaming);
    await controller.close(); await manual.codexSessions.closeAll();
    await new Promise<void>(resolve => server.close(() => resolve()));
    sqlite.close(); fs.rmSync(temporary, { recursive: true, force: true });
  }
}

// Real HTTP acceptance, private adapter hooks during spawn, polling and explicit JSON writes.
{
  const f = fixture();
  f.configure(adapter => { adapter.onSpawn = a => a.emit('text_delta', { content: 'What is your primary goal?' }); });
  const app = express(); app.use(express.json());
  const controller = installPlanningChatRoutes(app, f.options);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/planning/w/plans/p/chat`;
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const response = await post('/messages', input());
    assert.equal(response.status, 202);
    const accepted = await response.json() as PlanningChatState;
    assert.equal(accepted.status, 'running');
    assert.equal(accepted.messages.filter(message => message.role === 'user').length, 1);
    await until(() => Boolean(f.adapters[0]?.options));
    const adapter = f.adapters[0];
    const options = adapter.options!;
    assert.equal(options.role, 'researcher'); assert.equal(options.accessMode, 'workspace-write');
    assert.equal(options.enableCoordinationMcp, true); assert.deepEqual(options.planningScope, { workspaceId: 'w', planId: 'p', mode: 'planning_only' }); assert.equal(options.providerSessionId, undefined);
    assert.equal(options.model, 'provider-model'); assert.equal(options.reasoningLevel, 'high'); assert.equal(options.profileId, 'account');
    assert.match(options.sessionId!, /^planning-/); assert.match(options.missionId, /^planning-only-/); assert.match(options.taskId, /^planning-turn-/);
    assert.equal(options.env?.CODEX_HOME, '/fixture-config');
    assert.match(options.prompt, /Plan for w\/p/); assert.match(options.prompt, /Research for w\/p/);
    const streaming = await (await fetch(base)).json() as PlanningChatState;
    assert.equal(streaming.status, 'running');
    assert.equal(streaming.messages.at(-1)?.content, 'What is your primary goal?');
    assert.equal(streaming.messages.at(-1)?.partial, true);
    const duplicate = await post('/messages', input());
    assert.equal(duplicate.status, 202); assert.equal((await duplicate.json()).turnId, accepted.turnId);
    assert.equal(f.adapters.length, 1);
    const queuedResp = await post('/messages', input('another-client'));
    assert.equal(queuedResp.status, 202);
    const queuedBody = await queuedResp.json() as PlanningChatState & { queued?: boolean; queuedItem?: { id: string } };
    assert.equal(queuedBody.queued, true);
    assert.equal(queuedBody.queuedItem?.id, 'another-client');
    assert.equal(queuedBody.queue?.length, 1);
    const removedResp = await fetch(`${base}/queue/another-client`, { method: 'DELETE' });
    assert.equal(removedResp.status, 200);
    assert.equal(((await removedResp.json()) as PlanningChatState).queue, undefined);
    assert.equal((await post('/messages', { ...input(), text: 'Different input' })).status, 409);
    assert.equal((await post('/stop', { turnId: 'stale-turn' })).status, 409);
    adapter.emit('tool_call_started', { toolName: 'Read' });
    assert.equal((await (await fetch(base)).json()).activity, 'Reading with Read');
    adapter.emit('task_completed', { result: 'Here is the plan.' + update('plan.md', '# Agreed plan') + update('research/new.md', '# Sources') });
    const complete = await (await fetch(base)).json() as PlanningChatState;
    assert.equal(complete.status, 'complete'); assert(complete.revision > streaming.revision);
    assert.equal(f.store.readDocument('w', 'p', 'plan.md').content, '# Agreed plan');
    assert.equal(f.store.readDocument('w', 'p', 'research/new.md').content, '# Sources');
    assert.deepEqual(complete.proposals.map(proposal => proposal.status), ['applied', 'applied']);
    assert.equal((await post(`/updates/${complete.proposals[0].id}/apply`, {})).status, 200, 'An applied proposal retry is idempotent');
    await post('/messages', input());
    assert.equal(f.adapters.length, 1, 'Completed client ID retry never creates a second turn');
    adapter.emit('task_completed', { result: update('plan.md', 'late overwrite') });
    assert.equal(f.store.readDocument('w', 'p', 'plan.md').content, '# Agreed plan');
  } finally {
    await controller.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

// Cancellation fences completion even while spawn itself is unresolved; a new turn can run independently.
{
  const f = fixture();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  f.configure(adapter => { adapter.spawnWait = wait; });
  const first = await f.controller.send('w', 'p', input());
  await until(() => Boolean(f.adapters[0]?.options));
  const old = f.adapters[0];
  assert.equal(f.controller.stop('w', 'p', first.turnId!).status, 'cancelled');
  old.emit('task_completed', { result: update('plan.md', 'Must not write') });
  assert.equal(f.store.writes, 0);
  f.configure(() => undefined);
  const second = await f.controller.send('w', 'p', input('client-2'));
  await until(() => Boolean(f.adapters[1]?.options));
  assert.notEqual(second.turnId, first.turnId);
  release(); await delay();
  assert(old.cancelled.length >= 2, 'Late spawn is cancelled again after resolving');
  assert.equal(old.bus.listenerCount(), 0);
  old.emit('text_delta', { content: 'late text' });
  old.emit('task_completed', { result: update('plan.md', 'Must not write either') });
  assert.equal(f.controller.get('w', 'p').turnId, second.turnId);
  f.adapters[1].emit('task_completed', { result: 'Which users should we prioritize?' });
  assert.equal(f.controller.get('w', 'p').status, 'complete');
  assert.equal(f.store.writes, 0, 'Conversational Markdown is never an implicit document replacement');
  await f.controller.close();
}

// Duplicate concurrent POST acceptance is serialized, and stop before launch incurs no provider work.
{
  const f = fixture();
  const [first, retry] = await Promise.all([f.controller.send('w', 'p', input()), f.controller.send('w', 'p', input())]);
  assert.equal(first.turnId, retry.turnId);
  assert.equal(f.controller.get('w', 'p').messages.filter(message => message.role === 'user').length, 1);
  f.controller.stop('w', 'p', first.turnId!);
  await delay(5);
  assert.equal(f.adapters.length, 0);
  await f.controller.close();
  await assert.rejects(f.controller.send('w', 'p', input('shutdown')), /shutting down/);
}

// Shutdown drains removed turns, late spawn, deferred cancellation and deferred shutdown.
for (const end of ['stop', 'complete', 'close'] as const) {
  const f = fixture();
  const spawn = deferred(); const cancel = deferred(); const shutdown = deferred();
  f.configure(adapter => { adapter.spawnWait = spawn.promise; adapter.cancelWait = cancel.promise; adapter.shutdownWait = shutdown.promise; });
  await f.controller.send('w', 'p', input());
  await until(() => Boolean(f.adapters[0]?.options));
  const adapter = f.adapters[0];
  if (end === 'stop') f.controller.stop('w', 'p');
  if (end === 'complete') adapter.emit('task_completed', { result: 'Finished before spawn resolved.' });
  let closed = false;
  const closing = f.controller.close().then(() => { closed = true; });
  assert.equal(f.controller.close(), f.controller.close(), 'Concurrent shutdown callers share the same drain');
  await delay(); assert.equal(closed, false);
  if (end === 'complete') {
    // Even when cleanup finishes first, an outstanding spawn still holds close open.
    cancel.resolve(); shutdown.resolve();
    await until(() => adapter.shutdowns === 1);
    await delay(); assert.equal(closed, false, 'Removed completed turn still owns an in-flight spawn');
    spawn.resolve();
  } else {
    spawn.resolve();
    await until(() => adapter.cancelled.length >= 2);
    await delay(); assert.equal(closed, false, 'Cancellation must settle before close');
    cancel.resolve();
    await until(() => adapter.shutdowns >= 2);
    await delay(); assert.equal(closed, false, 'Adapter shutdown must settle before close');
    shutdown.resolve();
  }
  await closing;
  assert.equal(adapter.shutdowns, 2, 'Late-spawn cleanup is drained as well as the initial cleanup');
  const journal = f.store.readMessages('w', 'p');
  f.store.appendMessage = () => { assert.fail('Late write after sqlite-equivalent shutdown'); };
  adapter.emit('text_delta', { content: 'late' });
  adapter.emit('task_completed', { result: update('plan.md', 'late overwrite') });
  await delay();
  assert.deepEqual(f.store.readMessages('w', 'p'), journal);
  assert.equal(f.store.writes, 0);
  assert.equal(adapter.bus.listenerCount(), 0);
  assert.throws(() => f.controller.get('w', 'p'), /shutting down/);
}

// Pending/queued account validation is included in close and cannot touch storage afterward.
{
  const f = fixture(); const validation = deferred();
  let validating = false;
  f.options.runtimeHost.getModelCatalogService = () => ({ resolveModelDescriptor: async () => {
    validating = true; await validation.promise; return f.model;
  } }) as any;
  const first = f.controller.send('w', 'p', input());
  const queued = f.controller.send('w', 'p', input('queued'));
  const rejected = Promise.all([assert.rejects(first, /shutting down/), assert.rejects(queued, /shutting down/)]);
  await until(() => validating);
  let closed = false;
  const closing = f.controller.close().then(() => { closed = true; });
  await delay(); assert.equal(closed, false);
  validation.resolve();
  await rejected; await closing;
  assert.equal(f.store.readMessages('w', 'p').length, 0);
  assert.equal(f.adapters.length, 0);
}

// CAS conflicts preserve both the user edit and durable proposal; explicit Apply is itself CAS-protected.
{
  const f = fixture();
  await f.controller.send('w', 'p', input());
  await until(() => Boolean(f.adapters[0]?.options));
  f.store.writeDocument('w', 'p', { path: 'plan.md', content: '# User edit', expectedRevision: 'initial' });
  f.adapters[0].emit('task_completed', { result: 'Proposed refinement.' + update('plan.md', '# AI proposal') });
  let state = f.controller.get('w', 'p');
  assert.equal(state.status, 'complete'); assert.equal(state.proposals[0].status, 'conflict');
  assert.equal(state.proposals[0].baseRevision, 'initial');
  assert.match(state.messages.at(-1)!.content, /current document is preserved/);
  assert.equal(f.store.readDocument('w', 'p', 'plan.md').content, '# User edit');
  const restarted = new PlanningChatController(f.options);
  const proposalId = state.proposals[0].id;
  assert.throws(() => restarted.apply('w', 'p', proposalId, undefined), /expectedRevision/);
  assert.throws(() => restarted.apply('w', 'p', proposalId, 'initial'), (error: any) => error.status === 409 && error.state.proposals[0].content === '# AI proposal');
  assert.throws(() => restarted.apply('w', 'other-plan', proposalId, 'initial'), /not found/);
  const revision = f.store.readDocument('w', 'p', 'plan.md').revision;
  state = restarted.apply('w', 'p', proposalId, revision);
  assert.equal(state.proposals[0].status, 'applied');
  assert.equal(f.store.readDocument('w', 'p', 'plan.md').content, '# AI proposal');
  assert.equal(f.store.writes, 2);
  restarted.apply('w', 'p', proposalId, revision);
  assert.equal(f.store.writes, 2);
  await f.controller.close(); await restarted.close();
}

// Crash recovery uses only durable journal data, including partial answer and client ID.
{
  const f = fixture();
  const running = await f.controller.send('w', 'p', input());
  await until(() => Boolean(f.adapters[0]?.options));
  f.adapters[0].emit('text_delta', { content: 'Partial answer before restart' });
  await until(() => f.store.readMessages('w', 'p').some(record => record.text === 'Partial answer before restart'));
  const diskCopy = new Storage().seed();
  diskCopy.journals = structuredClone(f.store.journals);
  const restartedFixture = fixture('codex', diskCopy);
  const recovered = restartedFixture.controller.get('w', 'p');
  assert.equal(recovered.status, 'interrupted'); assert.equal(recovered.turnId, running.turnId);
  assert.match(recovered.error!, /restarted/); assert.match(recovered.messages.at(-1)!.content, /before restart/);
  assert.equal((await restartedFixture.controller.send('w', 'p', input())).status, 'interrupted');
  assert.equal(restartedFixture.adapters.length, 0, 'An idempotent retry after restart cannot silently replay a paid provider turn');
  const resumed = await restartedFixture.controller.send('w', 'p', input('after-restart'));
  assert.equal(resumed.status, 'running');
  await until(() => Boolean(restartedFixture.adapters[0]?.options));
  assert.match(restartedFixture.adapters[0].options!.prompt, /Partial answer before restart/);
  await f.controller.close(); await restartedFixture.controller.close();
}

// Scheduled flush failures fence the turn rather than escaping a timer callback
// and terminating the shared gateway. Stop also drains the last buffered text.
{
  const f = fixture();
  const append = f.store.appendMessage.bind(f.store);
  let failed = false;
  f.store.appendMessage = (w, p, record) => {
    if (!failed && record.planningChat?.kind === 'delta') { failed = true; throw new Error('Disk write failed'); }
    append(w, p, record);
  };
  try {
    await f.controller.send('w', 'p', input());
    await until(() => Boolean(f.adapters[0]?.options));
    f.adapters[0].emit('text_delta', { content: 'Buffered answer' });
    await until(() => failed);
    const state = f.controller.get('w', 'p');
    assert.equal(state.status, 'failed'); assert.match(state.error!, /Disk write failed/);
    assert(f.adapters[0].cancelled.length);
    await f.controller.send('w', 'p', input('after-disk-failure'));
    await until(() => Boolean(f.adapters[1]?.options));
    f.adapters[1].emit('text_delta', { content: 'Keep on stop' });
    f.controller.stop('w', 'p');
    const reopened = new PlanningChatController(f.options);
    assert.equal(reopened.get('w', 'p').status, 'cancelled');
    assert.equal(reopened.get('w', 'p').messages.at(-1)?.content, 'Keep on stop');
    await reopened.close();
  } finally { await f.controller.close(); }
}

// Concurrent plan/workspace turns have disjoint sessions, prompts, private event buses and document writes.
{
  const f = fixture();
  await Promise.all([f.controller.send('w', 'p', input()), f.controller.send('w', 'other-plan', input()), f.controller.send('other-workspace', 'p', input())]);
  await until(() => f.adapters.filter(adapter => adapter.options).length === 3);
  assert.equal(new Set(f.adapters.map(adapter => adapter.options!.sessionId)).size, 3);
  assert.equal(new Set(f.adapters.map(adapter => adapter.bus)).size, 3);
  const second = f.adapters.find(adapter => adapter.options!.prompt.includes('Plan for w/other-plan'))!;
  second.emit('task_completed', { result: update('plan.md', '# Only second plan') });
  assert.equal(f.controller.get('w', 'other-plan').status, 'complete');
  assert.equal(f.controller.get('w', 'p').status, 'running');
  assert.equal(f.controller.get('other-workspace', 'p').status, 'running');
  assert.equal(f.store.readDocument('w', 'p', 'plan.md').revision, 'initial');
  assert.equal(f.store.readDocument('other-workspace', 'p', 'plan.md').revision, 'initial');
  await f.controller.close();
}

// Verified catalog/account/reasoning selection and actual provider capability failures are truthful.
{
  for (const roles of [['RESEARCHER'], ['Builder', 'Researcher'], ['researcher']]) {
    const f = fixture(); f.profile.allowedRoles = roles;
    await f.controller.send('w', 'p', input());
    await until(() => Boolean(f.adapters[0]?.options));
    assert.equal(f.adapters[0].options!.role, 'researcher');
    await f.controller.close();
  }
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.model.source = 'cached'; },
    (f: ReturnType<typeof fixture>) => { f.model.availability = 'unavailable'; },
    (f: ReturnType<typeof fixture>) => { f.profile.authStatus = 'login_required'; },
    (f: ReturnType<typeof fixture>) => { f.profile.runtimeType = 'opencode'; },
    (f: ReturnType<typeof fixture>) => { f.model.supportedReasoning = ['low']; },
    (f: ReturnType<typeof fixture>) => { f.profile.allowedRoles = ['qa']; },
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(f.controller.send('w', 'p', input()));
    assert.equal(f.store.readMessages('w', 'p').length, 0); assert.equal(f.adapters.length, 0);
  }
  const f = fixture();
  await assert.rejects(f.controller.send('w', 'p', { ...input(), catalogId: 'provider-model' }), /verified/);
  await assert.rejects(f.controller.send('w', 'p', { ...input(), catalogId: 'unknown' }), /verified/);
  await assert.rejects(f.controller.send('w', 'p', { ...input(), text: '' }), /message/);
  for (const runtime of ['codex', 'claude_code', 'opencode', 'antigravity'] as const) {
    const provider = fixture(runtime);
    provider.configure(adapter => { adapter.caps.structuredEventStreaming = false; });
    await provider.controller.send('w', 'p', input());
    await until(() => provider.controller.get('w', 'p').status === 'failed');
    assert.match(provider.controller.get('w', 'p').error!, /stream and cancel/);
    assert.equal(provider.adapters[0].options, undefined, 'Capability rejection precedes provider launch');
    await provider.controller.close();
    const supported = fixture(runtime);
    await supported.controller.send('w', 'p', input());
    await until(() => Boolean(supported.adapters[0]?.options));
    supported.adapters[0].emit('task_completed', { result: 'What are the requirements?' });
    assert.equal(supported.controller.get('w', 'p').status, 'complete');
    await supported.controller.close();
  }
}

// CodexAdapter normalizes provider snapshots. Repeated chunks must survive verbatim.
{
  const f = fixture('codex');
  await f.controller.send('w', 'p', input());
  await until(() => Boolean(f.adapters[0]?.options));
  for (const content of ['a', 'a', 'abc']) f.adapters[0].emit('text_delta', { content });
  f.adapters[0].emit('task_completed', { result: 'Codex turn completed' });
  assert.equal(f.controller.get('w', 'p').messages.at(-1)?.content, 'aaabc');
  await f.controller.close();
}

// Exercise the adapters' real output semantics: cumulative snapshots and OpenCode's completion marker.
{
  const f = fixture('opencode');
  await f.controller.send('w', 'p', input());
  await until(() => Boolean(f.adapters[0]?.options));
  const adapter = f.adapters[0];
  const answer = 'What would success look like?' + update('research/exploration.md', '# Findings');
  adapter.emit('text_delta', { content: answer.slice(0, 10) });
  adapter.emit('text_delta', { content: answer.slice(0, 20) });
  adapter.emit('text_delta', { content: answer });
  adapter.emit('task_completed', { result: 'OpenCode session completed' });
  const state = f.controller.get('w', 'p');
  assert.equal(state.status, 'complete');
  assert.equal(state.messages.find(message => message.role === 'assistant')!.content, answer);
  assert.equal(f.store.readDocument('w', 'p', 'research/exploration.md').content, '# Findings');
  await f.controller.close();
  const empty = fixture('opencode');
  await empty.controller.send('w', 'p', input()); await until(() => Boolean(empty.adapters[0]?.options));
  empty.adapters[0].emit('task_completed', { result: 'OpenCode session completed' });
  assert.equal(empty.controller.get('w', 'p').status, 'failed', 'Lifecycle markers are not fabricated assistant answers');
  await empty.controller.close();
  const agy = fixture('antigravity');
  agy.configure(adapter => { adapter.caps.reasoningControl = false; });
  await agy.controller.send('w', 'p', input()); await until(() => Boolean(agy.adapters[0]?.options));
  assert.equal(agy.adapters[0].options!.reasoningLevel, 'high', 'Verified Antigravity model routes can encode reasoning without --effort');
  await agy.controller.close();
}

// Bound portable prompts despite a large plan, research note and conversation history.
{
  const f = fixture();
  let fullPrompt = '';
  f.options.store.prepareChatPrompt = (_w, _p, _turn, prompt) => { fullPrompt = prompt; return path.join(process.cwd(), 'fixture-task.md'); };
  f.store.documents.set('w:p:plan.md', { content: '# Large plan\n' + 'p'.repeat(200_000), revision: 'large-plan' });
  f.store.documents.set('w:p:research/context.md', { content: '# Large research\n' + 'r'.repeat(200_000), revision: 'large-research' });
  for (let index = 0; index < 30; index += 1) {
    f.store.appendMessage('w', 'p', { id: `history-${index}`, role: 'user', text: `history-${index} ` + 'h'.repeat(16_000),
      createdAt: new Date().toISOString(), planningChat: { version: 1, kind: 'start', turnId: `old-${index}`, clientMessageId: `old-client-${index}`, catalogId: 'catalog-route', sessionId: 'old' } });
    f.store.appendMessage('w', 'p', { id: `done-${index}`, role: 'system', text: '', createdAt: new Date().toISOString(),
      planningChat: { version: 1, kind: 'state', turnId: `old-${index}`, status: 'complete' } });
  }
  await f.controller.send('w', 'p', input()); await until(() => Boolean(f.adapters[0]?.options));
  const prompt = f.adapters[0].options!.prompt;
  assert(prompt.length < 2_000); assert(fullPrompt.length < 80_000); assert.match(fullPrompt, /"truncated":true/);
  assert(!fullPrompt.includes('history-0 '), 'Old history is omitted from the task input');
  assert(fullPrompt.includes('history-29 '));
  await f.controller.close();
}

// Injected stores must opt into task files for large inputs; never silently truncate argv.
{
  const f = fixture();
  await assert.rejects(f.controller.send('w', 'p', { ...input(), text: 'u'.repeat(16_000) }), /file-backed planning prompt storage/);
  assert.equal(f.store.readMessages('w', 'p').length, 0);
  assert.equal(f.adapters.length, 0);
  await f.controller.close();
}

// Activity extends the inactivity deadline, but a separate ceiling still bounds a turn.
{
  const f = fixture('antigravity'); f.options.timeoutMs = 100; f.options.maxDurationMs = 2_000;
  try {
    await f.controller.send('w', 'p', input()); await until(() => Boolean(f.adapters[0]?.options));
    for (let index = 0; index < 5; index++) {
      await delay(35); f.adapters[0].emit('text_delta', { content: 'x'.repeat(index + 1) });
      assert.equal(f.controller.get('w', 'p').status, 'running');
    }
    await delay(120);
    const stopped = f.controller.get('w', 'p');
    assert.equal(stopped.status, 'failed'); assert.match(stopped.error!, /Last activity: Writing response/);
    assert.equal(stopped.messages.at(-1)?.content, 'xxxxx');
  } finally { await f.controller.close(); }
  const bounded = fixture(); bounded.options.timeoutMs = 1_000; bounded.options.maxDurationMs = 40;
  try {
    await bounded.controller.send('w', 'p', input());
    await until(() => bounded.controller.get('w', 'p').status === 'failed');
    assert.match(bounded.controller.get('w', 'p').error!, /maximum duration/);
  } finally { await bounded.controller.close(); }
}

// AI board output uses the real store's validator, durable proposals and revision fence.
{
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-ai-board-')));
  const store = new PlanningStore(id => id === 'w' ? { id, path: temporary } : undefined);
  store.create('w', { id: 'p', title: 'Dynamic workspace' });
  const f = fixture('antigravity');
  const controller = new PlanningChatController({ ...f.options, store });
  const board = { schemaVersion: 1, planId: 'p', updatedAt: '', summary: 'A focused project page.', appearance: { font: 'editorial', accent: 'sage', density: 'comfortable' }, sections: [{ id: 'discovery', title: 'Discovery', kind: 'research', body: 'Project-specific context', items: [{ id: 'validate', title: 'Validate first-run flow', status: 'idea', body: 'Acceptance: one useful result.' }] }] };
  try {
    await controller.send('w', 'p', input()); await until(() => Boolean(f.adapters[0]?.options));
    const filename = JSON.parse(f.adapters[0].options!.prompt.split('\n')[0].split('JSON quoted): ')[1]);
    const task = fs.readFileSync(filename, 'utf8');
    assert.match(task, /atris_workspace/); assert.match(task, /board_edit/);
    assert.match(task, /"path":"board\.json"/); assert.match(task, /retain existing IDs/i);
    f.adapters[0].emit('task_completed', { result: update('plan.md', '# Dynamic plan\n\n## Discovery\nValidate first-run flow.') + update('board.json', JSON.stringify(board)) });
    let state = controller.get('w', 'p');
    assert.equal(state.status, 'complete'); assert(state.proposals.every(item => item.status === 'applied'));
    assert.equal(store.readBoard('w', 'p')!.board.sections[0].items![0].title, 'Validate first-run flow');
    const first = store.readBoard('w', 'p')!;
    assert.deepEqual(first.board.appearance, board.appearance, 'AI appearance updates use the same persisted board protocol');
    assert.equal(first.board.summary, board.summary);
    await controller.send('w', 'p', input('board-conflict')); await until(() => Boolean(f.adapters[1]?.options));
    store.writeBoard('w', 'p', { board: { ...first.board, sections: [...first.board.sections, { id: 'manual', title: 'My own note', kind: 'note', body: 'Keep this.' }] }, expectedRevision: first.revision });
    f.adapters[1].emit('task_completed', { result: update('board.json', JSON.stringify({ ...board, sections: [{ ...board.sections[0], title: 'Revised discovery' }] })) });
    state = controller.get('w', 'p');
    const proposal = state.proposals.find(item => item.turnId === state.turnId)!;
    assert.equal(proposal.status, 'conflict'); assert.equal(store.readBoard('w', 'p')!.board.sections[1].title, 'My own note');
    controller.apply('w', 'p', proposal.id, store.readBoard('w', 'p')!.revision);
    assert.equal(store.readBoard('w', 'p')!.board.sections[0].title, 'Revised discovery');
    const document = store.readDocument('w', 'p', 'plan.md');
    const preserved = store.readBoard('w', 'p')!;
    await controller.send('w', 'p', input('invalid-board')); await until(() => Boolean(f.adapters[2]?.options));
    f.adapters[2].emit('task_completed', { result: update('plan.md', '# Must not be written') + update('board.json', JSON.stringify({ ...board, planId: 'another-plan' })) });
    assert.equal(controller.get('w', 'p').status, 'failed');
    assert.deepEqual(store.readDocument('w', 'p', 'plan.md'), document); assert.deepEqual(store.readBoard('w', 'p'), preserved);
    const restarted = new PlanningChatController({ ...f.options, store: new PlanningStore(id => id === 'w' ? { id, path: temporary } : undefined) });
    assert(restarted.get('w', 'p').proposals.some(item => item.id === proposal.id && item.status === 'applied'));
    await restarted.close();
  } finally { await controller.close(); fs.rmSync(temporary, { recursive: true, force: true }); }
}

// Large boards accept bounded field edits and preserve unrelated nodes and concurrent changes.
{
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-large-ai-board-')));
  const store = new PlanningStore(id => id === 'w' ? { id, path: temporary } : undefined);
  store.create('w', { id: 'p', title: 'Large board' });
  const f = fixture('antigravity');
  const controller = new PlanningChatController({ ...f.options, store });
  const items = Array.from({ length: 109 }, (_, index) => ({
    id: 'item-' + index, title: 'Card ' + index, status: 'idea',
    body: index === 108 ? 'FOCUSED BODY' : ('UNRELATED BODY ' + index + ' ').repeat(46),
  }));
  const board = { schemaVersion: 1, planId: 'p', updatedAt: '', sections: [{ id: 'work', kind: 'section', title: 'Work', items }] };
  const fence = '\u0060'.repeat(3);
  const edit = (changes: Record<string, unknown>, id = 'item-108') => '\n' + fence + 'atris-plan-update\n' + JSON.stringify({
    path: 'board.json', mode: 'edits', content: JSON.stringify([{ target: 'item', id, changes }]),
  }) + '\n' + fence + '\n';
  const send = async (index: number) => {
    await controller.send('w', 'p', { ...input('large-' + index), text: 'Edit “Card 108” (item ID: item-108; section path: work). Preserve other sections.\n\nUpdate its body.' });
    await until(() => Boolean(f.adapters[index]?.options));
  };
  try {
    store.writeBoard('w', 'p', { board, expectedRevision: store.readBoard('w', 'p')!.revision });
    const original = store.readBoard('w', 'p')!;
    assert(Buffer.byteLength(JSON.stringify(original.board)) > 90_000);
    await send(0);
    const filename = JSON.parse(f.adapters[0].options!.prompt.split('\n')[0].split('JSON quoted): ')[1]);
    const task = fs.readFileSync(filename, 'utf8');
    assert.match(task, /"path":"board.json","revision":"[^"]+","mode":"edits"/);
    assert.match(task, /FOCUSED BODY/);
    assert.doesNotMatch(task, /UNRELATED BODY 81/);
    assert(Buffer.byteLength(task) < 48_000);
    f.adapters[0].emit('task_completed', { result: edit({ body: 'Updated body' }) });
    let saved = store.readBoard('w', 'p')!;
    assert.deepEqual(saved.board.sections[0].items!.slice(0, -1), original.board.sections[0].items!.slice(0, -1));
    assert.equal(saved.board.sections[0].items!.at(-1)!.body, 'Updated body');
    assert.equal(controller.get('w', 'p').proposals.at(-1)?.status, 'applied');

    await send(1);
    saved.board.sections[0].items![0].title = 'Concurrent user change';
    const concurrent = store.writeBoard('w', 'p', { board: saved.board, expectedRevision: saved.revision });
    f.adapters[1].emit('task_completed', { result: edit({ status: 'done' }) });
    const proposal = controller.get('w', 'p').proposals.at(-1)!;
    assert.equal(proposal.status, 'conflict');
    assert.equal(proposal.mode, 'edits');
    assert.deepEqual(store.readBoard('w', 'p'), concurrent);
    await controller.close();
    const reopened = new PlanningChatController({ ...f.options, store });
    try {
      assert.equal(reopened.apply('w', 'p', proposal.id, concurrent.revision).proposals.at(-1)?.status, 'applied');
      saved = store.readBoard('w', 'p')!;
      assert.equal(saved.board.sections[0].items![0].title, 'Concurrent user change');
      assert.equal(saved.board.sections[0].items!.at(-1)!.status, 'done');

      for (const [index, unsafe] of [
        update('board.json', JSON.stringify(board)),
        edit({ body: 'Unseen content replacement' }, 'item-81'),
        edit({ children: [] }),
      ].entries()) {
        await reopened.send('w', 'p', { ...input('unsafe-' + index), text: 'Edit (item ID: item-108; section path: work). Preserve other sections.' });
        await until(() => Boolean(f.adapters[index + 2]?.options));
        const document = store.readDocument('w', 'p', 'plan.md');
        f.adapters[index + 2].emit('task_completed', { result: update('plan.md', 'Must remain unchanged') + unsafe });
        assert.equal(reopened.get('w', 'p').status, 'failed');
        assert.deepEqual(store.readBoard('w', 'p'), saved);
        assert.deepEqual(store.readDocument('w', 'p', 'plan.md'), document);
      }
    } finally { await reopened.close(); }
  } finally { await controller.close(); fs.rmSync(temporary, { recursive: true, force: true }); }
}

// Native approvals/questions are visibly rejected by cancelling the turn; no hidden waiting or auto-approval.
{
  for (const type of ['approval_requested', 'question_asked']) {
    const f = fixture();
    await f.controller.send('w', 'p', input());
    await until(() => Boolean(f.adapters[0]?.options));
    f.adapters[0].emit(type, { approvalId: 'approval', approvalType: 'tool', question: 'May I write?', requestId: 'question', questions: [] });
    const state = f.controller.get('w', 'p');
    assert.equal(state.status, 'failed'); assert.match(state.error!, /native/i);
    assert.match(state.messages.at(-1)!.content, /provider/i);
    assert(f.adapters[0].cancelled.length > 0);
    f.adapters[0].emit('task_completed', { result: update('plan.md', 'late') });
    assert.equal(f.store.writes, 0); await f.controller.close();
  }
  const f = fixture(); f.options.timeoutMs = 10;
  await f.controller.send('w', 'p', input());
  await until(() => f.controller.get('w', 'p').status === 'failed');
  assert.match(f.controller.get('w', 'p').error!, /timed out/);
  assert(f.adapters[0].cancelled.length > 0); await f.controller.close();
}

// Validate all structured blocks before writing any document; ordinary Markdown is inert.
{
  assert.deepEqual(extractPlanningUpdates('# Proposed plan\nA normal conversational answer.'), []);
  assert.deepEqual(extractPlanningUpdates('```json\n{"path":"plan.md","content":"inert"}\n```'), []);
  for (const output of [update('../outside.md', 'bad'), update('research/../../outside.md', 'bad'),
    update('plan.json', 'bad'), update('research/con.md', 'bad'), update('plan.md', 'first') + update('plan.md', 'second'),
    update('research/Note.md', 'first') + update('research/note.md', 'second'),
    '```atris-plan-update\nnot json\n```', '```atris-plan-update\n{"path":"plan.md"}',
    '```atris-plan-update\n{"path":"plan.md","content":23}\n```']) assert.throws(() => extractPlanningUpdates(output));
  const f = fixture();
  await f.controller.send('w', 'p', input()); await until(() => Boolean(f.adapters[0]?.options));
  f.adapters[0].emit('task_completed', { result: update('plan.md', 'valid first') + update('../outside.md', 'invalid second') });
  assert.equal(f.controller.get('w', 'p').status, 'failed'); assert.equal(f.store.writes, 0);
  await f.controller.close();
}

// Contract smoke test with the integrating agent's real file store, still using only a fake provider.
{
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-planning-chat-'));
  const resolveWorkspace = (id: string) => id === 'w' ? { id, path: temporary } : undefined;
  const store: PlanningChatStorage = new PlanningStore(resolveWorkspace);
  (store as PlanningStore).create('w', { id: 'p', title: 'Portable planning' });
  const f = fixture();
  const controller = new PlanningChatController({ ...f.options, store });
  try {
    const initial = store.readDocument('w', 'p', 'plan.md');
    const accepted = await controller.send('w', 'p', input());
    await until(() => Boolean(f.adapters[0]?.options));
    const wrapper = f.adapters[0].options!.prompt;
    const filename = JSON.parse(wrapper.split('\n')[0].split('JSON quoted): ')[1]);
    assert.match(fs.readFileSync(filename, 'utf8'), /sourcePath/);
    assert(wrapper.length < 2_000);
    f.adapters[0].emit('text_delta', { content: 'Persist this partial response.' });
    await controller.close();
    const reopenedStore: PlanningChatStorage = new PlanningStore(resolveWorkspace);
    const reopened = new PlanningChatController({ ...f.options, store: reopenedStore });
    assert.equal(reopened.get('w', 'p').status, 'interrupted');
    assert.equal(reopened.get('w', 'p').turnId, accepted.turnId);
    assert.equal(reopened.get('w', 'p').messages.at(-1)!.content, 'Persist this partial response.');
    assert.equal((await reopened.send('w', 'p', input())).turnId, accepted.turnId);
    await reopened.send('w', 'p', input('persisted-retry'));
    await until(() => Boolean(f.adapters[1]?.options));
    reopenedStore.writeDocument('w', 'p', { path: 'plan.md', content: '# External editor', expectedRevision: initial.revision });
    f.adapters[1].emit('task_completed', { result: update('plan.md', '# Preserved proposal') });
    const state = reopened.get('w', 'p');
    assert.equal(state.status, 'complete'); assert.equal(state.proposals[0].status, 'conflict');
    reopened.apply('w', 'p', state.proposals[0].id, reopenedStore.readDocument('w', 'p', 'plan.md').revision);
    assert.equal(reopenedStore.readDocument('w', 'p', 'plan.md').content, '# Preserved proposal');
    assert(reopenedStore.readMessages('w', 'p').some(record => record.planningChat?.kind === 'start'));
    await reopened.close();
  } finally {
    await controller.close(); fs.rmSync(temporary, { recursive: true, force: true });
  }
}

// All providers receive short argv while the real store preserves the entire bounded task.
for (const runtime of ['codex', 'claude_code', 'opencode', 'antigravity'] as const) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-chat-task-file-'));
  const store = new PlanningStore(id => id === 'w' ? { id, path: temporary } : undefined);
  const plan = '# Large plan\n' + 'p'.repeat(23_000);
  store.create('w', { id: 'p', title: 'Task file', content: plan });
  const research = '# Research\n' + 'r'.repeat(7_000);
  store.writeDocument('w', 'p', { path: 'research/context.md', content: research, expectedRevision: null });
  store.appendMessage('w', 'p', { id: 'history', role: 'user', text: 'h'.repeat(8_000), createdAt: new Date().toISOString(),
    planningChat: { version: 1, kind: 'start', turnId: 'prior', clientMessageId: 'prior', catalogId: 'catalog-route' } });
  store.appendMessage('w', 'p', { id: 'history-end', role: 'system', text: '', createdAt: new Date().toISOString(),
    planningChat: { version: 1, kind: 'state', turnId: 'prior', status: 'complete' } });
  const f = fixture(runtime);
  const controller = new PlanningChatController({ ...f.options, store });
  const spawn = deferred(); const cancel = deferred();
  f.configure(adapter => { adapter.spawnWait = spawn.promise; adapter.cancelWait = cancel.promise; });
  try {
    const text = 'User request: ' + 'ü🧭\\\"'.repeat(2_000) + ' FULL REQUEST END';
    const accepted = await controller.send('w', 'p', { ...input(), text });
    await until(() => Boolean(f.adapters[0]?.options));
    const wrapper = f.adapters[0].options!.prompt;
    assert(wrapper.length < 2_000, `${runtime}: argv stays bounded`);
    assert.match(wrapper, /planning/); assert.match(wrapper, /atris_workspace/);
    const filename = JSON.parse(wrapper.split('\n')[0].split('JSON quoted): ')[1]);
    assert(path.isAbsolute(filename)); assert.equal(fs.realpathSync(filename), filename);
    assert.equal(path.basename(filename), `${accepted.turnId}.md`);
    const task = fs.readFileSync(filename, 'utf8');
    assert(task.length > 45_000);
    const documents = task.split('Current documents (JSON lines):\n')[1].split('\n\nRecent conversation')[0].split('\n').map(line => JSON.parse(line));
    assert.equal(documents.find(document => document.path === 'plan.md').content, plan);
    assert.equal(documents.find(document => document.path === 'research/context.md').content, research);
    assert.equal(JSON.parse(task.split('Current user message (JSON string):\n')[1]), text, 'Full original user request lives on disk, without truncation');
    assert(task.includes('h'.repeat(8_000)), 'Full bounded history lives on disk');
    const files = store.listFiles('w', 'p');
    assert(!files.some(file => file.path.startsWith('chat/')));
    assert.throws(() => store.resolveFile('w', 'p', `chat/requests/${accepted.turnId}.md`));
    const execution = store.createExecution('w', 'p', { id: 'snapshot', target: 'manual', paths: files.map(file => file.path) });
    assert(!fs.existsSync(path.join(execution.snapshotPath, 'chat')));
    let released = false;
    const release = store.releaseChatPrompt.bind(store);
    store.releaseChatPrompt = (...args) => { released = true; release(...args); };
    controller.stop('w', 'p');
    const closing = controller.close();
    await delay(); assert.equal(released, false);
    spawn.resolve(); cancel.resolve();
    await closing;
    assert.equal(released, true, 'Task file is unpinned only after late spawn/cancel settle');
    assert.equal(fs.readFileSync(filename, 'utf8'), task, 'Current input retained for recovery after close');
  } finally {
    spawn.resolve(); cancel.resolve();
    await controller.close(); fs.rmSync(temporary, { recursive: true, force: true });
  }
}

// The exact tab HTTP contract and entitlement allowlist: only reads bypass Hub auth.
{
  const f = fixture(); const app = express(); app.use(express.json());
  const controller = installPlanningChatRoutes(app, f.options);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const root = '/api/planning/w/plans/p/chat/conversations';
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${root}`;
  const id = '40000000-0000-4000-8000-000000000001';
  const call = (suffix = '', method = 'GET', body?: unknown) => fetch(base + suffix, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  try {
    assert.deepEqual(await (await call()).json(), []);
    const created = await call('', 'POST', { id, catalogId: 'catalog-route', reasoning: 'high' });
    assert.equal(created.status, 200);
    assert.equal((await created.json()).creationFingerprint, undefined, 'Internal idempotency metadata is not public config');
    assert.equal((await call(`/${id}`, 'PATCH', { title: 'Renamed tab' })).status, 200);
    assert.equal((await (await call(`/${id}`)).json()).conversation.title, 'Renamed tab');
    assert.equal((await call(`/${id}/messages`, 'POST', input())).status, 202);
    assert.equal((await call(`/${id}`, 'PATCH', { closed: true })).status, 409);
    assert.equal((await call(`/${id}/approvals/stale/reply`, 'POST', { decision: 'deny', turnId: 'old' })).status, 409);
    assert.equal((await call(`/${id}/stop`, 'POST', {})).status, 200);
    assert.equal((await call(`/${id}/updates/missing/apply`, 'POST', { expectedRevision: null })).status, 404);
    assert.equal((await call(`/${id}`, 'PATCH', { closed: true })).status, 200);
    assert.equal((await call(`/${id}`, 'PATCH', { closed: false })).status, 200);
    for (const method of ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE']) {
      for (const suffix of ['', `/${id}`, `/${id}/messages`, `/${id}/stop`, `/${id}/approvals/x/reply`]) {
        const allowed = isLocalDataRequest({ method, originalUrl: root + suffix, headers: { 'x-atris-runtime-token': 'local-fixture' } } as any, 'local-fixture');
        assert.equal(allowed, ['GET', 'HEAD'].includes(method) && ['', `/${id}`].includes(suffix));
      }
    }
  } finally { await controller.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

// Same-plan conversations share documents, never histories, locks, proposals, or native sessions.
{
  const f = fixture();
  const a = '10000000-0000-4000-8000-000000000001';
  const b = '10000000-0000-4000-8000-000000000002';
  const create = (id: string) => ({ id, title: 'Independent', catalogId: 'catalog-route', reasoning: 'high' });
  try {
    assert.deepEqual(await f.controller.listConversations('w', 'p'), []);
    // Workspace defaults are scoped by user, saved after a successful change and applied to new chats.
    const independent = fixture();
    const defaults = new Map<string, 'auto_safe' | 'supervised'>();
    independent.options.permissions = {
      workspacePermission: (workspace, user) => defaults.get(JSON.stringify([workspace,user])),
      saveWorkspacePermission: (workspace, user, mode) => defaults.set(JSON.stringify([workspace,user]),mode === 'auto_safe' ? mode : 'supervised'),
    };
    try {
      await independent.controller.createConversation('w','p',create(a),'alice');
      await independent.controller.updateConversation('w','p',a,{permissionMode:'auto_safe'},{userId:'alice'});
      assert.equal((await independent.controller.createConversation('w','p',create(b),'alice')).codexPermissionMode,'approve-for-me');
      const other = create('10000000-0000-4000-8000-000000000003');
      assert.equal((await independent.controller.createConversation('w','p',other,'bob')).codexPermissionMode,'ask-for-approval');
    } finally { await independent.controller.close(); }
    const [first, duplicate] = await Promise.all([f.controller.createConversation('w', 'p', create(a)), f.controller.createConversation('w', 'p', create(a))]);
    assert.deepEqual(first, duplicate);
    await assert.rejects(f.controller.createConversation('w', 'p', { ...create(a), title: 'Different' }), /different create/);
    await f.controller.createConversation('w', 'p', create(b));
    assert.throws(() => f.controller.conversation('w', 'other-plan', a), /not found/);
    assert.throws(() => f.controller.conversation('w', 'p', '../../unsafe'), /Invalid/);
    const one = f.controller.conversation('w', 'p', a); const two = f.controller.conversation('w', 'p', b);
    const [turnOne, turnTwo] = await Promise.all([one.send('w', 'p', { ...input(), text: 'Secret first topic' }), two.send('w', 'p', { ...input(), text: 'Unrelated second topic' })]);
    assert.notEqual(turnOne.turnId, turnTwo.turnId);
    await until(() => f.adapters.length === 2 && f.adapters.every(adapter => Boolean(adapter.options)));
    assert(!f.adapters[0].options!.prompt.includes('Unrelated second topic'));
    assert(!f.adapters[1].options!.prompt.includes('Secret first topic'));
    await assert.rejects(f.controller.updateConversation('w', 'p', a, { closed: true }), /Stop the active/);
    await f.controller.updateConversation('w', 'p', a, {
      codexPermissionMode: 'full-access',
      fullAccessConfirmation: {
        confirmed: true,
        userId: 'user-a',
        workspaceId: 'w',
        sessionId: a,
        runtimeType: 'codex',
        policyRevision: 2,
        scope: 'planning',
        confirmedAt: new Date().toISOString(),
      },
    }, { userId: 'user-a' });
    assert.equal(one.get('w', 'p').conversation?.codexPermissionMode, 'full-access', 'Preference saves for next turn');
    assert.equal(f.adapters[0].options!.planningControls?.codexPermissionMode, 'ask-for-approval');
    f.adapters[0].emit('task_completed', { result: 'First answer' + update('plan.md', '# First proposal') });
    f.adapters[1].emit('task_completed', { result: 'Second answer' + update('plan.md', '# Second proposal') });
    assert.equal(one.get('w', 'p').proposals[0].status, 'applied');
    assert.equal(two.get('w', 'p').proposals[0].status, 'conflict');
    assert.throws(() => one.apply('w', 'p', two.get('w', 'p').proposals[0].id, null), /not found/);
    assert(!two.get('w', 'p').messages.some(message => message.content.includes('Secret first topic')));
    assert.equal(f.controller.get('w', 'p').messages.length, 0, 'Legacy endpoint does not expose new tab histories');
    await f.controller.updateConversation('w', 'p', a, { closed: true });
    assert(one.get('w', 'p').conversation?.closedAt);
    await assert.rejects(one.send('w', 'p', input('closed')), /Reopen/);
    await f.controller.updateConversation('w', 'p', a, { closed: false, title: 'Reopened' });
    assert.equal(one.get('w', 'p').conversation?.closedAt, null);
    await assert.rejects(f.controller.updateConversation('w', 'p', a, { codexPermissionMode: 'full-access' }), /Scoped full_access confirmation/);
    await assert.rejects(f.controller.updateConversation('w', 'p', a, { codexPermissionMode: 'full-access', fullAccessConfirmed: true }, { userId: 'user-a' }), /Scoped full_access confirmation/);
    assert.equal((await f.controller.updateConversation('w', 'p', a, { permissionMode: 'supervised' })).codexPermissionMode, 'ask-for-approval');
    await assert.rejects(f.controller.updateConversation('w', 'p', a, { openCodeAutoApprove: true }), /OpenCode/);
    await f.controller.updateConversation('w', 'p', a, {
      codexPermissionMode: 'full-access',
      fullAccessConfirmation: {
        confirmed: true,
        userId: 'user-a',
        workspaceId: 'w',
        sessionId: a,
        runtimeType: 'codex',
        policyRevision: 4,
        scope: 'planning',
        confirmedAt: new Date().toISOString(),
      },
    }, { userId: 'user-a' });
    await one.send('w', 'p', input('full-access'));
    await until(() => Boolean(f.adapters[2]?.options));
    assert.equal(f.adapters[2].options!.planningControls?.codexPermissionMode, 'full-access');
    one.stop('w', 'p'); assert.equal(two.get('w', 'p').status, 'complete');
    f.model.runtimeModelId = 'updated-same-account-model';
    assert.equal((await f.controller.updateConversation('w', 'p', a, { catalogId: 'catalog-route' })).model, 'updated-same-account-model');
    f.profile.runtimeType = 'opencode'; f.model.runtimeId = 'opencode';
    await assert.rejects(f.controller.updateConversation('w', 'p', a, { catalogId: 'catalog-route' }), /independent session/);
    await assert.rejects(one.send('w', 'p', input('provider-change')), /independent session/);
  } finally { await f.controller.close(); }
}

// Real native approval replies: off waits visibly, deny stays native, retries deliver once, stale turns never route to a replacement.
for (const autoApprove of [false, true]) {
  const f = fixture('opencode'); const id = '20000000-0000-4000-8000-000000000001';
  const replies: Array<[string, string]> = [];
  const delivery = deferred();
  f.configure(adapter => {
    (adapter as PlanningChatAdapter).respondToApproval = async (id, decision) => { replies.push([id, decision]); await delivery.promise; };
  });
  try {
    await f.controller.createConversation('w', 'p', { id, catalogId: 'catalog-route', reasoning: 'high' });
    await f.controller.updateConversation('w', 'p', id, { openCodeAutoApprove: autoApprove });
    const engine = f.controller.conversation('w', 'p', id);
    const turn = await engine.send('w', 'p', input());
    await until(() => Boolean(f.adapters[0]?.options));
    f.adapters[0].emit('approval_requested', { approvalId: 'native-permission', toolName: 'read', description: 'Read local directory' });
    if (autoApprove) {
      await until(() => replies.length === 1); assert.deepEqual(replies[0], ['native-permission', 'approved']);
      delivery.resolve(); await delay();
    } else {
      assert.equal(replies.length, 0);
      assert.equal(engine.get('w', 'p').approvals?.[0].id, 'native-permission');
      await assert.rejects(engine.replyApproval('w', 'p', 'native-permission', { decision: 'allow', turnId: 'stale' }), /stale/);
      const first = engine.replyApproval('w', 'p', 'native-permission', { decision: 'deny', turnId: turn.turnId });
      const retry = engine.replyApproval('w', 'p', 'native-permission', { decision: 'deny', turnId: turn.turnId });
      await until(() => replies.length === 1);
      await assert.rejects(engine.replyApproval('w', 'p', 'native-permission', { decision: 'allow', turnId: turn.turnId }), /different decision/);
      delivery.resolve(); await Promise.all([first, retry]);
      assert.deepEqual(replies, [['native-permission', 'rejected']]);
    }
    engine.stop('w', 'p');
    await engine.send('w', 'p', input('replacement'));
    await assert.rejects(engine.replyApproval('w', 'p', 'native-permission', { decision: 'deny', turnId: turn.turnId }), /stale/);
    assert.equal(replies.length, 1);
  } finally { delivery.resolve(); await f.controller.close(); }
}

// Changing the OpenCode approval preference handles real pending requests and disabling it fences future requests.
{
  const f = fixture('opencode'); const id = '50000000-0000-4000-8000-000000000001';
  const replies: Array<[string, string]> = [];
  f.configure(adapter => { (adapter as PlanningChatAdapter).respondToApproval = async (id, decision) => { replies.push([id, decision]); }; });
  try {
    await f.controller.createConversation('w', 'p', { id, catalogId: 'catalog-route', reasoning: 'high' });
    const engine = f.controller.conversation('w', 'p', id);
    const turn = await engine.send('w', 'p', input()); await until(() => Boolean(f.adapters[0]?.options));
    f.adapters[0].emit('approval_requested', { approvalId: 'pending-before-enable', description: 'Read' });
    assert.equal(engine.get('w', 'p').approvals?.length, 1);
    await f.controller.updateConversation('w', 'p', id, { openCodeAutoApprove: true });
    await until(() => replies.length === 1);
    assert.deepEqual(replies[0], ['pending-before-enable', 'approved']);
    await f.controller.updateConversation('w', 'p', id, { openCodeAutoApprove: false });
    f.adapters[0].emit('approval_requested', { approvalId: 'pending-after-disable', description: 'Read' });
    await delay(); assert.equal(replies.length, 1);
    assert(engine.get('w', 'p').approvals?.some(approval => approval.id === 'pending-after-disable'));
    await engine.replyApproval('w', 'p', 'pending-after-disable', { decision: 'deny', turnId: turn.turnId });
    assert.deepEqual(replies[1], ['pending-after-disable', 'rejected']);
  } finally { await f.controller.close(); }
}

// Approval replies already in flight stay bound to their originating turn during stop/replacement.
{
  const f = fixture('opencode'); const gate = deferred(); const delivered: string[] = [];
  f.configure(adapter => { (adapter as PlanningChatAdapter).respondToApproval = async id => { delivered.push(adapter.options!.sessionId! + ':' + id); await gate.promise; }; });
  try {
    const turn = await f.controller.send('w', 'p', input());
    await until(() => Boolean(f.adapters[0]?.options));
    f.adapters[0].emit('approval_requested', { approvalId: 'racing', toolName: 'read', description: 'Read' });
    const replying = f.controller.replyApproval('w', 'p', 'racing', { turnId: turn.turnId, decision: 'allow' });
    const result = assert.rejects(replying, /ended while replying/);
    await until(() => delivered.length === 1);
    f.controller.stop('w', 'p');
    await f.controller.send('w', 'p', input('replacement'));
    gate.resolve(); await result;
    assert.equal(delivered.length, 1);
    assert(delivered[0].startsWith('planning-' + turn.turnId));
    assert.deepEqual(f.controller.get('w', 'p').approvals, []);
  } finally { gate.resolve(); await f.controller.close(); }
}
{
  const f = fixture('opencode');
  try {
    await f.controller.send('w', 'p', input()); await until(() => Boolean(f.adapters[0]?.options));
    f.adapters[0].emit('approval_requested', { approvalId: 'unsupported', description: 'Read' });
    assert.equal(f.controller.get('w', 'p').status, 'failed');
    assert.match(f.controller.get('w', 'p').error!, /cannot reply to native approvals/);
  } finally { await f.controller.close(); }
}

// Portable registry, legacy migration, attachment validation/fingerprints and restart recovery use real disk paths.
{
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-conversations-'));
  const store = new PlanningStore(id => id === 'w' ? { id, path: temporary } : undefined);
  store.create('w', { id: 'p', title: 'Threads' });
  const f = fixture(); const controller = new PlanningChatController({ ...f.options, store });
  const id = '30000000-0000-4000-8000-000000000001';
  try {
    assert.deepEqual(await controller.listConversations('w', 'p'), []);
    await controller.send('w', 'p', input());
    controller.stop('w', 'p');
    const legacy = (await controller.listConversations('w', 'p'))[0];
    assert.equal(legacy.id, 'default'); assert.equal(legacy.catalogId, 'catalog-route'); assert.equal(legacy.accountProfileId, 'account');
    await controller.createConversation('w', 'p', { id, catalogId: 'catalog-route', reasoning: 'high' });
    const engine = controller.conversation('w', 'p', id);
    const { Readable } = await import('node:stream');
    const asset = await store.importAsset('w', 'p', { filename: 'reference.txt', mimeType: 'text/plain', stream: Readable.from('Local reference') });
    for (const attachmentPaths of [['plan.md'], ['assets/../plan.md'], Array(11).fill(asset.path), ['assets/missing.txt']]) {
      await assert.rejects(engine.send('w', 'p', { ...input('bad-asset'), attachmentPaths }));
    }
    const oversized = Buffer.alloc(26 * 1024 * 1024); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(oversized);
    const largeAsset = await store.importAsset('w', 'p', { filename: 'oversized.png', mimeType: 'image/png', stream: Readable.from(oversized) });
    await assert.rejects(engine.send('w', 'p', { ...input('oversized'), attachmentPaths: [largeAsset.path] }), /25 MiB/);
    const sent = await engine.send('w', 'p', { ...input(), attachmentPaths: [asset.path] });
    await until(() => Boolean(f.adapters[0]?.options));
    const wrapper = f.adapters[0].options!.prompt;
    const filename = JSON.parse(wrapper.split('\n')[0].split('JSON quoted): ')[1]);
    assert(fs.readFileSync(filename, 'utf8').includes(JSON.stringify(store.resolveFile('w', 'p', asset.path).absolutePath)));
    assert.deepEqual(sent.messages[0].attachmentPaths, [asset.path]);
    await assert.rejects(engine.send('w', 'p', input()), /different input/);
    const registryFile = path.join(temporary, '.atris-plans', fs.readdirSync(path.join(temporary, '.atris-plans'))[0], 'chat', 'conversations.json');
    assert.equal(JSON.parse(fs.readFileSync(registryFile, 'utf8')).schemaVersion, 1);
    assert(store.readMessages('w', 'p').every(record => typeof record.planningChat?.conversationId === 'string'));
    await controller.close();
    const reopened = new PlanningChatController({ ...f.options, store: new PlanningStore(key => key === 'w' ? { id: key, path: temporary } : undefined) });
    try {
      assert.equal((await reopened.listConversations('w', 'p')).length, 2);
      const restored = reopened.conversation('w', 'p', id).get('w', 'p');
      assert.equal(restored.status, 'interrupted'); assert.equal(restored.turnId, sent.turnId);
      assert.deepEqual(restored.messages[0].attachmentPaths, [asset.path]);
      assert.equal(reopened.get('w', 'p').messages.length, 1);
    } finally { await reopened.close(); }
    assert.throws(() => store.writeConversations('w', 'p', [...store.readConversations('w', 'p'), { ...legacy, workspaceId: 'other-workspace' }]), /Invalid/);
  } finally { await controller.close(); fs.rmSync(temporary, { recursive: true, force: true }); }
}

// Antigravity agent_thought, tools, and ask_question support in Planning Chat.
{
  const f = fixture('antigravity');
  try {
    await f.controller.send('w', 'p', input());
    await until(() => Boolean(f.adapters[0]?.options));
    const adapter = f.adapters[0];
    adapter.emit('agent_thought', { thought: 'Inspecting project layout' });
    adapter.emit('agent_tool_call', {
      toolCallId: 'tool-1',
      toolName: 'read_file',
      args: { Path: '/repo/plan.md' },
    });
    let state = f.controller.get('w', 'p');
    assert.equal(state.activity, 'Read plan.md');
    assert.equal(state.messages.at(-1)?.thinking, 'Inspecting project layout');
    assert.equal(state.messages.at(-1)?.tools?.[0].summary, 'Read plan.md');
    assert.equal(state.messages.at(-1)?.tools?.[0].status, 'running');

    adapter.emit('agent_tool_call', {
      toolName: 'ask_question',
      args: {
        questions: JSON.stringify([
          { question: 'Which auth mode?', options: ['OAuth', 'API Key'] },
        ]),
      },
    });
    state = f.controller.get('w', 'p');
    assert.equal(state.activity, 'Waiting for your answer');
    assert.equal(state.questions?.length, 1);
    assert.equal(state.questions?.[0].questions[0].question, 'Which auth mode?');

    adapter.emit('task_completed', { result: 'Antigravity task completed' });
    state = f.controller.get('w', 'p');
    assert.equal(state.status, 'complete');
    assert.equal(state.questions?.length, 1, 'Pending questions remain visible on complete turn');
    assert.match(state.messages.at(-1)?.content || '', /Which auth mode\?/);
    assert.equal(state.messages.at(-1)?.tools?.[0].status, 'completed');

    // Sending a follow-up turn clears previous state.questions
    await f.controller.send('w', 'p', { ...input('follow-up'), text: 'Use OAuth' });
    state = f.controller.get('w', 'p');
    assert.equal(state.questions, undefined, 'New turn start clears prior questions');
  } finally { await f.controller.close(); }
}

// Antigravity incremental text_delta preservation, tool_call_completed re-parsing, failed tool cleanup, and queue/steer lifecycle.
{
  const f = fixture('antigravity');
  try {
    // 1. Streamed output is NOT overwritten by a shorter trailing result chunk; repeated short chunks are not sliced.
    await f.controller.send('w', 'p', input('trunc-1'));
    await until(() => Boolean(f.adapters[0]?.options));
    const a0 = f.adapters[0];
    a0.emit('text_delta', { content: 'a' });
    a0.emit('text_delta', { content: 'a' });
    a0.emit('text_delta', { content: ' Tamamlandıklarında olar' });
    a0.emit('text_delta', { content: 'ak derleyip güncelleyeceğim.' });
    a0.emit('tool_call_started', { toolCallId: 'sub-1', toolName: 'invoke_subagent', args: { Role: 'Researcher' } });
    a0.emit('tool_call_completed', {
      toolCallId: 'sub-1',
      toolName: 'invoke_subagent',
      success: true,
      result: '{"conversation_id":"11111111-1111-4111-8111-111111111111"}',
    });
    let st = f.controller.get('w', 'p');
    assert.equal(st.messages.at(-1)?.tools?.[0].subagent?.conversationId, '11111111-1111-4111-8111-111111111111');
    a0.emit('task_completed', { result: 'ak derleyip güncelleyeceğim.' });
    st = f.controller.get('w', 'p');
    assert.equal(st.messages.at(-1)?.content, 'aa Tamamlandıklarında olarak derleyip güncelleyeceğim.');

    // 2. Failed turn marks running tools as failed instead of leaving them stuck at running.
    await f.controller.send('w', 'p', input('fail-tools'));
    await until(() => Boolean(f.adapters[1]?.options));
    const a1 = f.adapters[1];
    a1.emit('agent_tool_call', { toolCallId: 'sub-stuck', toolName: 'invoke_subagent', args: { Role: 'Analyst' } });
    assert.equal(f.controller.get('w', 'p').messages.at(-1)?.tools?.[0].status, 'running');
    a1.emit('task_failed', { error: 'Timed out' });
    assert.equal(f.controller.get('w', 'p').messages.at(-1)?.tools?.[0].status, 'failed');

    // 3. Queue auto-flush on complete + Steer cancels active turn and immediately starts queued message.
    await f.controller.send('w', 'p', input('turn-1'));
    await until(() => Boolean(f.adapters[2]?.options));
    const q1 = await f.controller.send('w', 'p', { ...input('q-1'), text: 'Queued first' });
    const q2 = await f.controller.send('w', 'p', { ...input('q-2'), text: 'Steer second' });
    assert.equal(q1.queued, true);
    assert.equal(q2.queue?.length, 2);
    // Steer q-2 immediately: cancels turn-1 and starts q-2
    const steered = await f.controller.steerQueued('w', 'p', 'q-2');
    assert.equal(steered.status, 'running');
    assert.equal(steered.queue?.length, 1);
    assert.equal(steered.queue?.[0].id, 'q-1');
    await until(() => Boolean(f.adapters[3]?.options));
    assert(f.adapters[3].options!.prompt.includes('Steer second'));
    // Completing q-2 auto-flushes q-1
    f.adapters[3].emit('task_completed', { result: 'Steered done' });
    await until(() => f.adapters.length >= 5 && Boolean(f.adapters[4]?.options));
    assert(f.adapters[4].options!.prompt.includes('Queued first'));
    f.adapters[4].emit('task_completed', { result: 'Queued done' });
    assert.equal(f.controller.get('w', 'p').status, 'complete');
    assert.equal(f.controller.get('w', 'p').queue, undefined);
  } finally { await f.controller.close(); }
}

{
  // Plan title metadata in context(), new board fields in prompt(), and applying title/coverFit/navLabel/nav typography via atris-plan-update.
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-ai-board-style-')));
  const store = new PlanningStore(id => id === 'w' ? { id, path: temporary } : undefined);
  store.create('w', { id: 'p', title: 'Initial Display Title' });
  const f = fixture('antigravity');
  const controller = new PlanningChatController({ ...f.options, store });
  try {
    await controller.send('w', 'p', input('board-style'));
    await until(() => Boolean(f.adapters[0]?.options));
    const filename = JSON.parse(f.adapters[0].options!.prompt.split('\n')[0].split('JSON quoted): ')[1]);
    const task = fs.readFileSync(filename, 'utf8');
    assert.match(task, /"path":"plan\.json","title":"Initial Display Title"/);
    assert.match(task, /coverFit/);
    assert.match(task, /navLabel/);
    assert.match(task, /navFont/);
    assert.match(task, /items\[\]\.media/);
    const nextBoard = {
      schemaVersion: 1,
      planId: 'p',
      updatedAt: '',
      title: 'Refined Display Title',
      cover: 'assets/brand.png',
      coverFit: 'logo',
      navLabel: 'Outline',
      appearance: { font: 'editorial', accent: 'blue', density: 'compact', navFont: 'display', navSize: 'lg', navWeight: 'bold' },
      sections: [],
    };
    f.adapters[0].emit('task_completed', {
      result: 'Updated board styling.' + update('board.json', JSON.stringify(nextBoard)),
    });
    await until(() => controller.get('w', 'p').status === 'complete');
    const saved = store.readBoard('w', 'p')!;
    assert.equal(saved.board.title, 'Refined Display Title');
    assert.equal(saved.board.coverFit, 'logo');
    assert.equal(saved.board.navLabel, 'Outline');
    assert.deepEqual(saved.board.appearance, nextBoard.appearance);
    assert.equal(store.get('w', 'p').title, 'Refined Display Title');
  } finally {
    await controller.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

// Native JSON board updates, 4-backtick / nested code fences, full CRUD board edits, patch/append documents, and unblocked execution prompt.
{
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-planning-enhanced-')));
  const store = new PlanningStore(id => id === 'w' ? { id, path: temporary } : undefined);
  store.create('w', { id: 'p', title: 'Pots & Paws', content: '# Pots & Paws\n\n## Economy\nInitial economy spec.\n\n## Audio\nPending.\n' });
  const f = fixture('antigravity');
  f.profile.allowedRoles = ['builder']; // Builder-only account must be permitted in planning chat.
  const controller = new PlanningChatController({ ...f.options, store });
  try {
    // 1. Native JSON full board object (no double-escaping), 4-backtick fence, trailing comma, and patch mode on plan.md.
    await controller.send('w', 'p', input('enhanced-1'));
    await until(() => Boolean(f.adapters[0]?.options));
    const wrapper = f.adapters[0].options!.prompt;
    const filename = JSON.parse(wrapper.split('\n')[0].split('JSON quoted): ')[1]);
    const task = fs.readFileSync(filename, 'utf8');
    assert.doesNotMatch(wrapper, /Do not implement/i, 'Wrapper prompt must not forbid repository execution');
    assert.doesNotMatch(task, /Do not implement/i, 'Task prompt must not forbid repository execution');

    const nativeResponse = [
      'Updated plan and board with native JSON.',
      '````atris-plan-update',
      '{"path":"plan.md","mode":"patch","patches":[{"find":"Initial economy spec.","replace":"Harvest -> XP -> Market gold loop.\\n```csharp\\nint xp = 50;\\n```"}],}',
      '````',
      '```atris-plan-update',
      JSON.stringify({
        path: 'board.json',
        content: {
          schemaVersion: 1,
          planId: 'p',
          updatedAt: '',
          summary: 'Cozy balcony plant game',
          sections: [
            {
              id: 'economy',
              title: 'Economy & Loop',
              kind: 'section',
              items: [
                { id: 'harvest', title: 'Harvest XP', status: 'review', body: 'Formula: `round(50 * lv^1.45)`' },
              ],
            },
          ],
        },
      }),
      '```',
    ].join('\n');

    f.adapters[0].emit('task_completed', { result: nativeResponse });
    await until(() => controller.get('w', 'p').status === 'complete');
    assert.match(store.readDocument('w', 'p', 'plan.md').content, /Harvest -> XP -> Market gold loop/);
    assert.match(store.readDocument('w', 'p', 'plan.md').content, /int xp = 50;/);
    let savedBoard = store.readBoard('w', 'p')!;
    assert.equal(savedBoard.board.sections.length, 1);
    assert.equal(savedBoard.board.sections[0].items?.[0].id, 'harvest');

    // 2. Full CRUD board edits (add_section, add_item, update with bodyAppend, move, delete) + append mode on plan.md.
    await controller.send('w', 'p', input('enhanced-2'));
    await until(() => Boolean(f.adapters[1]?.options));
    const crudEdits = [
      { op: 'add_section', section: { id: 'unity-setup', title: 'Unity Setup', kind: 'checklist', items: [] } },
      { op: 'add_item', sectionId: 'unity-setup', item: { id: 'urp-2d', title: 'Configure URP 2D', status: 'in-progress', body: 'Lighting 2D' } },
      { op: 'add_item', sectionId: 'economy', item: { id: 'temp-item', title: 'Temporary', status: 'idea', body: '' } },
      { target: 'item', id: 'harvest', changes: { status: 'done', bodyAppend: 'Verified in Unity.' } },
      { op: 'move', target: 'item', id: 'temp-item', sectionId: 'unity-setup', index: 0 },
      { op: 'delete', target: 'item', id: 'temp-item' },
    ];
    const crudResponse = [
      'Applied CRUD board edits and appended research notes.',
      '```atris-plan-update',
      JSON.stringify({ path: 'board.json', content: crudEdits }), // mode auto-detected as 'edits' from array!
      '```',
      '```atris-plan-update',
      JSON.stringify({ path: 'plan.md', mode: 'append', content: '## Unity Setup\nProject initialized.' }),
      '```',
    ].join('\n');
    f.adapters[1].emit('task_completed', { result: crudResponse });
    await until(() => controller.get('w', 'p').status === 'complete');
    savedBoard = store.readBoard('w', 'p')!;
    assert.equal(savedBoard.board.sections.length, 2);
    assert.equal(savedBoard.board.sections[1].id, 'unity-setup');
    assert.equal(savedBoard.board.sections[1].items?.length, 1);
    assert.equal(savedBoard.board.sections[1].items?.[0].id, 'urp-2d');
    assert.equal(savedBoard.board.sections[0].items?.[0].status, 'done');
    assert.match(savedBoard.board.sections[0].items?.[0].body || '', /Verified in Unity\./);
    assert.match(store.readDocument('w', 'p', 'plan.md').content, /## Unity Setup\nProject initialized\./);
  } finally {
    await controller.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

// Stability regressions: unclosed/glued/tagged fences, exact-repeat Antigravity snapshots,
// agent_progressed keepalive, trailing-whitespace patch fallback, direct-edit modifiedPaths, and retryQueued.
{
  // 1. Unclosed fence at EOF with valid JSON, json tag, glued opening/closing fences.
  const unclosedValid = 'Summary done.\n```atris-plan-update\n{"path":"plan.md","content":"# Recovered plan"}';
  assert.deepEqual(extractPlanningUpdates(unclosedValid), [{ path: 'plan.md', content: '# Recovered plan' }]);

  const taggedAndGlued = 'Updated.```atris-plan-update json\n{"path":"plan.md","content":"# Tagged"}\n```';
  assert.deepEqual(extractPlanningUpdates(taggedAndGlued), [{ path: 'plan.md', content: '# Tagged' }]);

  const inlineClose = '```atris-plan-update\n{"path":"plan.md","content":"# Inline close"}```';
  assert.deepEqual(extractPlanningUpdates(inlineClose), [{ path: 'plan.md', content: '# Inline close' }]);

  // Genuinely truncated JSON inside unclosed fence must still fail.
  assert.throws(() => extractPlanningUpdates('```atris-plan-update\n{"path":"plan.md","content":"# Truncated'), /incomplete document update/);

  // 2. Exact-repeat Antigravity text_delta snapshot must not duplicate output or atris-plan-update blocks.
  const f = fixture('antigravity');
  try {
    await f.controller.send('w', 'p', input('dedup-1'));
    await until(() => Boolean(f.adapters[0]?.options));
    const snapshotPayload = 'Dokümantasyon güncellendi.\n```atris-plan-update\n{"path":"plan.md","content":"# Deduplicated Plan"}\n```';
    f.adapters[0].emit('text_delta', { content: snapshotPayload });
    f.adapters[0].emit('text_delta', { content: snapshotPayload }); // exact repeat on step done
    f.adapters[0].emit('task_completed', { result: 'Antigravity task completed' });
    const done = f.controller.get('w', 'p');
    assert.equal(done.status, 'complete', 'Exact-repeat Antigravity snapshot must not trigger duplicate-block failure');
    assert.equal(f.store.readDocument('w', 'p', 'plan.md').content, '# Deduplicated Plan');

    // 3. agent_progressed extends the inactivity timeout.
    f.options.timeoutMs = 100;
    f.options.maxDurationMs = 2_000;
    await f.controller.send('w', 'p', input('prog-1'));
    await until(() => Boolean(f.adapters[1]?.options));
    for (let i = 0; i < 4; i += 1) {
      await delay(40);
      f.adapters[1].emit('agent_progressed', { progress: `Step ${i}` });
      assert.equal(f.controller.get('w', 'p').status, 'running');
    }
    // Trailing-whitespace patch fallback + direct edit modifiedPaths
    f.store.documents.set('w:p:plan.md', { content: '# Plan  \nOld line   \nEnd', revision: 'ws-rev' });
    f.store.documents.set('w:p:research/context.md', { content: 'Directly edited by CLI tool', revision: 'direct-rev-2' });
    f.adapters[1].emit('task_completed', {
      result: 'Patched.\n```atris-plan-update\n{"path":"plan.md","mode":"patch","patches":[{"find":"Old line","replace":"New line"}]}\n```',
    });
    const patchedState = f.controller.get('w', 'p');
    assert.equal(patchedState.status, 'complete');
    assert.equal(patchedState.proposals.at(-1)?.status, 'conflict', 'Different revision from pre-turn snapshot triggers conflict as expected');
    assert.deepEqual(patchedState.modifiedPaths, ['plan.md', 'research/context.md']);
  } finally {
    await f.controller.close();
  }

  // 4. Trailing-whitespace fallback succeeds when revision matches.
  const f2 = fixture('antigravity');
  f2.store.documents.set('w:p:plan.md', { content: '# Plan  \nOld line   \nEnd', revision: 'ws-rev' });
  try {
    await f2.controller.send('w', 'p', input('ws-patch'));
    await until(() => Boolean(f2.adapters[0]?.options));
    f2.adapters[0].emit('task_completed', {
      result: 'Patched.\n```atris-plan-update\n{"path":"plan.md","mode":"patch","patches":[{"find":"Old line\\nEnd","replace":"New line\\nEnd"}]}\n```',
    });
    const st = f2.controller.get('w', 'p');
    assert.equal(st.status, 'complete');
    assert.equal(st.proposals.at(-1)?.status, 'applied');
    assert.equal(f2.store.readDocument('w', 'p', 'plan.md').content, '# Plan  \nNew line\nEnd');
  } finally {
    await f2.controller.close();
  }
  // 5. extractPlanningUpdates enhancements: array blocks, path normalization, board edits alias,
  // markdown replace/full modes, patch block merging, and specific actionable error messages.
  {
    const arrayBlock = [
      '```atris-plan-update',
      JSON.stringify([
        { path: './plan.md', mode: 'replace', content: '# Array Plan' },
        { path: 'research\\notes.md', mode: 'full', content: '# Notes' },
        { path: './board.json', edits: [{ target: 'item', id: 'a', changes: { status: 'done' } }] },
      ]),
      '```',
    ].join('\n');
    assert.deepEqual(extractPlanningUpdates(arrayBlock), [
      { path: 'plan.md', content: '# Array Plan' },
      { path: 'research/notes.md', content: '# Notes' },
      { path: 'board.json', content: JSON.stringify([{ target: 'item', id: 'a', changes: { status: 'done' } }]), mode: 'edits' },
    ]);

    // board.json with mode: "edits" and edits alias (no content)
    const boardEditsAlias = '```atris-plan-update\n' + JSON.stringify({
      path: 'board.json',
      mode: 'edits',
      edits: [{ op: 'delete', target: 'item', id: 'x' }],
    }) + '\n```';
    assert.deepEqual(extractPlanningUpdates(boardEditsAlias), [
      { path: 'board.json', content: JSON.stringify([{ op: 'delete', target: 'item', id: 'x' }]), mode: 'edits' },
    ]);

    // Merge multiple patch blocks targeting the same markdown path (case-insensitive)
    const mergedPatches = [
      '```atris-plan-update\n' + JSON.stringify({ path: 'research/Note.md', mode: 'patch', patches: [{ find: 'a', replace: 'b' }] }) + '\n```',
      '```atris-plan-update\n' + JSON.stringify({ path: 'research/note.md', mode: 'patch', patches: [{ find: 'c', replace: 'd' }] }) + '\n```',
    ].join('\n');
    assert.deepEqual(extractPlanningUpdates(mergedPatches), [
      {
        path: 'research/Note.md',
        mode: 'patch',
        content: JSON.stringify([{ find: 'a', replace: 'b' }, { find: 'c', replace: 'd' }]),
      },
    ]);

    // Specific actionable error messages
    assert.throws(() => extractPlanningUpdates('```atris-plan-update\n[]\n```'), /array block cannot be empty/);
    assert.throws(() => extractPlanningUpdates('```atris-plan-update\n[42]\n```'), /must be a JSON object/);
    assert.throws(() => extractPlanningUpdates(update('../outside.md', 'bad')), /Invalid document update path "\.\.\/outside\.md"/);
    assert.throws(() => extractPlanningUpdates(update('plan.md', 'a') + update('plan.md', 'b')), /Duplicate update block for "plan\.md"/);
    assert.throws(() => extractPlanningUpdates('```atris-plan-update\n{"path":"board.json","mode":"patch","content":{}}\n```'), /Invalid mode "patch" for "board\.json"/);
    assert.throws(() => extractPlanningUpdates('```atris-plan-update\n{"path":"plan.md","mode":"bogus","content":"x"}\n```'), /Unsupported mode "bogus" for "plan\.md"/);
    assert.throws(() => extractPlanningUpdates('```atris-plan-update\n{"path":"plan.md","mode":"replace","content":123}\n```'), /Missing or non-string "content" for "plan\.md"/);
    assert.throws(
      () => extractPlanningUpdates('```atris-plan-update\n' + JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ path: `research/doc${i}.md`, content: 'x' }))) + '\n```'),
      /9 document update blocks \(maximum 8\)/,
    );
    assert.throws(
      () => extractPlanningUpdates(
        '```atris-plan-update\n' + JSON.stringify({ path: 'plan.md', mode: 'patch', patches: Array.from({ length: 40 }, () => ({ find: 'a', replace: 'b' })) }) + '\n```'
        + '\n```atris-plan-update\n' + JSON.stringify({ path: 'plan.md', mode: 'patch', patches: Array.from({ length: 25 }, () => ({ find: 'c', replace: 'd' })) }) + '\n```',
      ),
      /Too many patches for "plan\.md" \(65; maximum 64\)/,
    );
  }

  // 6. Patch target mismatch fails clearly when revision is unchanged, and prompt() receives state.error on follow-up.
  const f3 = fixture('antigravity');
  f3.store.documents.set('w:p:plan.md', { content: '# Plan\nActual content\n', revision: 'rev-1' });
  try {
    await f3.controller.send('w', 'p', input('patch-miss'));
    await until(() => Boolean(f3.adapters[0]?.options));
    f3.adapters[0].emit('task_completed', {
      result: '```atris-plan-update\n{"path":"plan.md","mode":"patch","patches":[{"find":"Nonexistent line","replace":"New line"}]}\n```',
    });
    const failed = f3.controller.get('w', 'p');
    assert.equal(failed.status, 'failed');
    assert.match(failed.error || '', /Patch target for "plan\.md" was not found in the current document/);

    // Follow-up turn receives the diagnostic without replaying legacy JSON
    await f3.controller.send('w', 'p', { ...input('fix-it'), text: 'Fix & apply update' });
    await until(() => Boolean(f3.adapters[1]?.options));
    assert.match(
      f3.adapters[1].options!.prompt,
      /Previous turn failed: Patch target for "plan\.md" was not found in the current document/,
    );
    assert.doesNotMatch(f3.adapters[1].options!.prompt, /Nonexistent line/);
    f3.adapters[1].emit('task_completed', {
      result: 'Fixed.\n```atris-plan-update\n{"path":"plan.md","mode":"patch","patches":[{"find":"Actual content","replace":"Fixed content"}]}\n```',
    });
    assert.equal(f3.controller.get('w', 'p').status, 'complete');
    assert.equal(f3.store.readDocument('w', 'p', 'plan.md').content, '# Plan\nFixed content\n');
  } finally {
    await f3.controller.close();
  }

  // 7. Antigravity multi-step snapshot deduplication against output (cumulative, trailing, and embedded atris-plan-update).
  const f4 = fixture('antigravity');
  try {
    await f4.controller.send('w', 'p', input('multi-snap'));
    await until(() => Boolean(f4.adapters[0]?.options));
    const step1 = 'Step 1 analysis complete.\n```atris-plan-update\n{"path":"plan.md","content":"# Multi Step"}\n```';
    const step2Trail = '\nChecking remaining items in the workspace...';
    f4.adapters[0].emit('text_delta', { content: 'Step 1 analysis complete.' });
    f4.adapters[0].emit('text_delta', { content: '\n```atris-plan-update\n{"path":"plan.md","content":"# Multi Step"}\n```' });
    f4.adapters[0].emit('text_delta', { content: step2Trail });
    // Cumulative multi-step snapshot starting with output
    f4.adapters[0].emit('text_delta', { content: step1 + step2Trail + '\nFinalizing...' });
    // Trailing duplicate >= 24 chars
    f4.adapters[0].emit('text_delta', { content: step2Trail + '\nFinalizing...' });
    // Embedded atris-plan-update snapshot already present verbatim in output
    f4.adapters[0].emit('text_delta', { content: step1 });
    f4.adapters[0].emit('task_completed', { result: 'Antigravity task completed' });
    const done4 = f4.controller.get('w', 'p');
    assert.equal(done4.status, 'complete');
    assert.equal(f4.store.readDocument('w', 'p', 'plan.md').content, '# Multi Step');

    // Streaming two consecutive atris-plan-update blocks chunk-by-chunk must NOT drop the second opening fence
    await f4.controller.send('w', 'p', input('two-fences'));
    await until(() => Boolean(f4.adapters[1]?.options));
    f4.adapters[1].emit('text_delta', { content: 'Updating both.\n' });
    f4.adapters[1].emit('text_delta', { content: '```atris-plan-update\n' });
    f4.adapters[1].emit('text_delta', { content: '{"path":"plan.md","content":"# Two Fences"}\n```\n' });
    f4.adapters[1].emit('text_delta', { content: '```atris-plan-update\n' });
    f4.adapters[1].emit('text_delta', { content: '{"path":"research/two.md","content":"# Second Fence"}\n```' });
    f4.adapters[1].emit('task_completed', { result: 'Antigravity task completed' });
    const done4b = f4.controller.get('w', 'p');
    assert.equal(done4b.status, 'complete');
    assert.equal(f4.store.readDocument('w', 'p', 'plan.md').content, '# Two Fences');
    assert.equal(f4.store.readDocument('w', 'p', 'research/two.md').content, '# Second Fence');

    // Patching a non-existent file fails clearly instead of 409 conflict
    await f4.controller.send('w', 'p', input('patch-missing'));
    await until(() => Boolean(f4.adapters[2]?.options));
    f4.adapters[2].emit('task_completed', {
      result: '```atris-plan-update\n{"path":"research/missing.md","mode":"patch","patches":[{"find":"a","replace":"b"}]}\n```',
    });
    const missingPatchState = f4.controller.get('w', 'p');
    assert.equal(missingPatchState.status, 'failed');
    assert.match(missingPatchState.error || '', /Cannot patch "research\/missing\.md" because it does not exist yet/);
  } finally {
    await f4.controller.close();
  }

  // Planning chat enables atris_workspace MCP (planning_only) for codex/claude/antigravity/opencode
  // and detects board.json + new research/*.md edits made via MCP during the turn.
  {
    const mcpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-planning-chat-mcp-'));
    try {
      const wsDir = path.join(mcpRoot, 'ws');
      fs.mkdirSync(wsDir, { recursive: true });
      const realStore = new PlanningStore((id) => (id === 'w' ? { id: 'w', path: wsDir } : undefined));
      const created = realStore.create('w', { id: 'mcp-sync-plan', title: 'MCP Sync', content: '# MCP Sync\n' });
      const codexFixture = fixture('codex', realStore as any);
      manualCoordination.configure({endpoint:'http://127.0.0.1',script:'fixture'});
      manualCoordination.setSubagentManager({} as any);
      try {
        await codexFixture.controller.send('w', created.id, input('mcp-sync'));
        await until(() => Boolean(codexFixture.adapters[0]?.options) || codexFixture.controller.get('w',created.id).status==='failed');
        assert(codexFixture.adapters[0]?.options, codexFixture.controller.get('w', created.id).error ?? 'Expected Codex planning options');
        const opts = codexFixture.adapters[0].options!;
        assert.equal(opts.enableCoordinationMcp, true);
        assert.deepEqual(opts.planningScope, { workspaceId: 'w', planId: created.id, mode: 'planning_only' });
        const token=(opts as any).planningCoordinator();
        const first=manualCoordination.subagentParent('Bearer '+token);
        const previous=manualCoordination.planningOperations;
        try {
          manualCoordination.planningOperations={tools:[],async execute(scope,name,args){
            assert.equal(scope.planId,created.id);
            await scope.approve(name,args);
            return 'approved';
          }};
          for (const decision of ['allow','deny'] as const) {
            const result=manualCoordination.runPlanningTool('Bearer '+token,'workspace_run_command',{command:'whoami'});
            const check=decision==='allow'?result.then(value=>assert.equal(value,'approved')):assert.rejects(result,/denied/);
            const state=codexFixture.controller.get('w',created.id);
            assert.equal(state.activePermissionMode,'supervised');
            const approval=state.approvals![0];
            assert.match(approval.id,/^mcp-/);
            await codexFixture.controller.replyApproval('w',created.id,approval.id,{decision,turnId:approval.turnId});
            await check;
            assert.equal(codexFixture.controller.get('w',created.id).approvals?.length,0);
          }
        } finally {manualCoordination.planningOperations=previous;}
        assert.equal(first.agentId,planningParentId('w',created.id));
        assert.notEqual(first.agentId,planningParentId('w',created.id,'other'));
        assert.notEqual(first.agentId,planningParentId('w','other'));
        // Simulate MCP tool writes during the turn
        realStore.writeDocument('w', created.id, { path: 'research/mcp-note.md', content: '# Note\n', expectedRevision: null });
        realStore.patchBoard('w', created.id, {
          expectedRevision: realStore.readBoard('w', created.id)?.revision ?? null,
          edits: [{ op: 'add_section', section: { id: 'mcp-sec', title: 'MCP Section', kind: 'section', body: 'Body' } }],
        });
        codexFixture.adapters[0].emit('task_completed', { result: 'Updated via MCP tools.' });
        const done = codexFixture.controller.get('w', created.id);
        assert.equal(done.status, 'complete');
        assert(done.modifiedPaths?.includes('research/mcp-note.md'));
        assert(done.modifiedPaths?.includes('board.json'));

        assert.throws(()=>manualCoordination.subagentParent('Bearer '+token),/expired/);
        await codexFixture.controller.send('w', created.id, input('mcp-partial'));
        await until(() => Boolean(codexFixture.adapters[1]?.options));
        const nextToken=(codexFixture.adapters[1].options as any).planningCoordinator();
        assert.notEqual(token,nextToken);
        assert.equal(manualCoordination.subagentParent('Bearer '+nextToken).agentId,first.agentId);
        assert.equal(codexFixture.controller.get('w', created.id).modifiedPaths, undefined);
        realStore.writeDocument('w', created.id, { path: 'research/partial.md', content: 'Saved', expectedRevision: null });
        codexFixture.adapters[1].emit('task_failed', { error: 'Connection lost' });
        const failed = codexFixture.controller.get('w', created.id);
        assert.equal(failed.status, 'failed');
        assert.deepEqual(failed.modifiedPaths, ['research/partial.md']);
      } finally {
        await codexFixture.controller.close();
        manualCoordination.setSubagentManager(undefined);
        manualCoordination.configure(undefined);
      }

      const claudeFixture = fixture('claude_code', realStore as any);
      try {
        await claudeFixture.controller.send('w', created.id, input('claude-mcp'));
        await until(() => Boolean(claudeFixture.adapters[0]?.options));
        assert.equal(claudeFixture.adapters[0].options!.enableCoordinationMcp, true);
        assert.deepEqual(claudeFixture.adapters[0].options!.planningScope, { workspaceId: 'w', planId: created.id, mode: 'planning_only' });
        claudeFixture.adapters[0].emit('task_completed', { result: 'No changes.' });
      } finally {
        await claudeFixture.controller.close();
      }
    } finally {
      fs.rmSync(mcpRoot, { recursive: true, force: true });
    }
  }
}

// P1-02: Planning chat validates scoped fullAccessConfirmation when supplied, passes policyRevision,
// and downgrades unconfirmed persisted full-access across controller restarts.
{
  const f = fixture('codex');
  const convId = '30000000-0000-4000-8000-000000000001';
  try {
    await f.controller.createConversation('w', 'p', { id: convId, catalogId: 'catalog-route', reasoning: 'high' });

    // Boolean-only fullAccessConfirmed: true without scoped confirmation must reject
    await assert.rejects(
      f.controller.updateConversation('w', 'p', convId, {
        codexPermissionMode: 'full-access',
        fullAccessConfirmed: true,
      }, { userId: 'user-a' }),
      /Scoped full_access confirmation/,
    );

    // Spoofed/wrong-scope fullAccessConfirmation must reject
    await assert.rejects(
      f.controller.updateConversation('w', 'p', convId, {
        codexPermissionMode: 'full-access',
        fullAccessConfirmation: {
          confirmed: true,
          userId: 'user-a',
          workspaceId: 'w',
          sessionId: convId,
          runtimeType: 'codex',
          policyRevision: 2,
          scope: 'manual',
          confirmedAt: new Date().toISOString(),
        },
      }, { userId: 'user-a' }),
      /Scoped full_access confirmation/,
    );

    // Wrong userId must reject
    await assert.rejects(
      f.controller.updateConversation('w', 'p', convId, {
        codexPermissionMode: 'full-access',
        fullAccessConfirmation: {
          confirmed: true,
          userId: 'user-other',
          workspaceId: 'w',
          sessionId: convId,
          runtimeType: 'codex',
          policyRevision: 2,
          scope: 'planning',
          confirmedAt: new Date().toISOString(),
        },
      }, { userId: 'user-a' }),
      /Scoped full_access confirmation/,
    );

    // Valid scoped planning confirmation succeeds and passes authoritative policyRevision into spawnAgent
    await f.controller.updateConversation('w', 'p', convId, {
      codexPermissionMode: 'full-access',
      fullAccessConfirmation: {
        confirmed: true,
        userId: 'user-a',
        workspaceId: 'w',
        sessionId: convId,
        runtimeType: 'codex',
        policyRevision: 2,
        scope: 'planning',
        confirmedAt: new Date().toISOString(),
      },
    }, { userId: 'user-a' });

    const eng = f.controller.conversation('w', 'p', convId);
    await eng.send('w', 'p', input('with-scoped-confirm'));
    await until(() => Boolean(f.adapters[0]?.options));
    assert.equal(f.adapters[0].options!.planningControls?.codexPermissionMode, 'full-access');
    assert.equal(f.adapters[0].options!.policyRevision, 2);
    f.adapters[0].emit('task_completed', { result: 'Done' });
  } finally {
    await f.controller.close();
  }

  // Fresh controller loading persisted full-access from disk without fresh session confirmation downgrades to ask-for-approval
  const restarted = new PlanningChatController(f.options);
  try {
    const eng2 = restarted.conversation('w', 'p', convId);
    await eng2.send('w', 'p', input('after-restart'));
    await until(() => Boolean(f.adapters[1]?.options));
    assert.equal(f.adapters[1].options!.planningControls?.codexPermissionMode, 'ask-for-approval');
    f.adapters[1].emit('task_completed', { result: 'Safe' });
  } finally {
    await restarted.close();
  }
}

// Per-turn prompt budgeting, narrow-read guidance, history deduplication, and 400/INVALID_ARGUMENT checkpoint.
{
  const f = fixture('antigravity');
  let fullPrompt = '';
  f.options.store.prepareChatPrompt = (_w, _p, _turn, prompt) => {
    fullPrompt = prompt;
    return path.join(process.cwd(), 'fixture-budget-task.md');
  };
  f.store.documents.set('w:p:plan.md', { content: '# Big plan\n' + 'p'.repeat(120_000), revision: 'rev-plan-big' });
  f.store.documents.set('w:p:research/context.md', { content: '# Big research\n' + 'r'.repeat(80_000), revision: 'rev-res-big' });
  const largeRequest = 'Large planning request marker: KEEP_ME_INTACT. ' + 'x'.repeat(12_500);
  // Seed consecutive duplicate messages and a trailing duplicate of the current request
  for (let i = 0; i < 6; i += 1) {
    f.store.appendMessage('w', 'p', {
      id: `dup-u-${i}`, role: 'user', text: 'Repeated question about architecture', createdAt: new Date().toISOString(),
      planningChat: { version: 1, kind: 'start', turnId: `t-dup-${i}`, clientMessageId: `c-dup-${i}`, catalogId: 'catalog-route', sessionId: 'old' },
    });
    f.store.appendMessage('w', 'p', {
      id: `dup-done-${i}`, role: 'system', text: '', createdAt: new Date().toISOString(),
      planningChat: { version: 1, kind: 'state', turnId: `t-dup-${i}`, status: 'complete' },
    });
  }
  f.store.appendMessage('w', 'p', {
    id: 'trailing-retry-user', role: 'user', text: largeRequest, createdAt: new Date().toISOString(),
    planningChat: { version: 1, kind: 'start', turnId: 't-trailing', clientMessageId: 'c-trailing', catalogId: 'catalog-route', sessionId: 'old' },
  });
  f.store.appendMessage('w', 'p', {
    id: 'trailing-retry-fail', role: 'system', text: '', createdAt: new Date().toISOString(),
    planningChat: { version: 1, kind: 'state', turnId: 't-trailing', status: 'failed', error: 'Error: 400 items exceeded limit' },
  });
  try {
    await f.controller.send('w', 'p', { ...input('budget-agy'), text: largeRequest });
    await until(() => Boolean(f.adapters[0]?.options));
    const wrapper = f.adapters[0].options!.prompt;
    assert(wrapper.length < 2_000);
    assert.match(wrapper, /1–2 simultaneous calls/);
    assert.match(fullPrompt, /1–2 simultaneous read calls/);
    assert.match(fullPrompt, /KEEP_ME_INTACT/, 'Current user request must never be dropped');
    assert.match(fullPrompt, /"revision":"rev-plan-big"/, 'Document revision must be preserved');
    assert.match(fullPrompt, /"truncated":true/);
    assert(fullPrompt.length < 48_000, `Expected tightly bounded Antigravity large-request prompt, got ${fullPrompt.length}`);
    // Consecutive duplicate user messages collapse to one occurrence
    const repeatedCount = (fullPrompt.match(/Repeated question about architecture/g) || []).length;
    assert.equal(repeatedCount, 1, 'Consecutive duplicate history messages must be deduplicated');
    // Trailing duplicate of the current user request is not repeated inside history JSON
    const markerCount = (fullPrompt.match(/KEEP_ME_INTACT/g) || []).length;
    assert.equal(markerCount, 1, 'Current user request must not be duplicated in recent history');
    // Non-400/INVALID_ARGUMENT error ("400 items exceeded limit") must not trigger checkpoint wording
    assert.doesNotMatch(fullPrompt, /Prior turn checkpoint/);
    assert.match(fullPrompt, /Previous turn failed: Error: 400 items exceeded limit/);
    f.adapters[0].emit('task_completed', { result: 'Bounded response.' });
  } finally {
    await f.controller.close();
  }

  // 400/INVALID_ARGUMENT failure produces a compact checkpoint using journal tools & modifiedPaths without raw outputs.
  const fcp = fixture('antigravity');
  let resumePrompt = '';
  fcp.options.store.prepareChatPrompt = (_w, _p, _turn, prompt) => {
    resumePrompt = prompt;
    return path.join(process.cwd(), 'fixture-checkpoint-task.md');
  };
  try {
    await fcp.controller.send('w', 'p', input('cp-fail'));
    await until(() => Boolean(fcp.adapters[0]?.options));
    fcp.adapters[0].emit('tool_call_started', { toolCallId: 'tc-1', toolName: 'read_file', args: { Path: 'plan.md' } });
    fcp.adapters[0].emit('tool_call_completed', { toolCallId: 'tc-1', toolName: 'read_file', success: true, result: 'RAW_SECRET_OUTPUT_SHOULD_NOT_APPEAR' });
    fcp.adapters[0].emit('tool_call_started', { toolCallId: 'tc-2', toolName: 'write_file', args: { Path: 'research/context.md' } });
    fcp.adapters[0].emit('tool_call_completed', { toolCallId: 'tc-2', toolName: 'write_file', success: true, result: 'ANOTHER_RAW_OUTPUT_OMIT' });
    fcp.adapters[0].emit('tool_call_started', { toolCallId: 'tc-3', toolName: 'run_command', args: { CommandLine: 'echo fail' } });
    fcp.store.documents.set('w:p:research/context.md', { content: 'Updated before 400', revision: 'rev-after-write' });
    fcp.adapters[0].emit('task_failed', { error: '400 INVALID_ARGUMENT: Request payload exceeds limit' });
    const failedState = fcp.controller.get('w', 'p');
    assert.equal(failedState.status, 'failed');
    assert.deepEqual(failedState.modifiedPaths, ['research/context.md']);

    await fcp.controller.send('w', 'p', { ...input('cp-resume'), text: 'Continue safely from where we stopped.' });
    await until(() => Boolean(fcp.adapters[1]?.options));
    assert.match(resumePrompt, /Prior turn checkpoint \(failed with 400 INVALID_ARGUMENT/);
    assert.match(resumePrompt, /Completed operations recorded in journal/);
    assert.match(resumePrompt, /read_file/);
    assert.match(resumePrompt, /write_file/);
    assert.match(resumePrompt, /Incomplete\/failed tool records in prior turn: 1\./);
    assert.match(resumePrompt, /Modified paths detected: research\/context\.md\./);
    assert.match(resumePrompt, /Verify current file\/board state with narrow reads/);
    assert.match(resumePrompt, /Do not automatically replay completed or side-effecting operations\./);
    assert.doesNotMatch(resumePrompt, /RAW_SECRET_OUTPUT_SHOULD_NOT_APPEAR/);
    assert.doesNotMatch(resumePrompt, /ANOTHER_RAW_OUTPUT_OMIT/);
    fcp.adapters[1].emit('task_completed', { result: 'Verified and resumed.' });
  } finally {
    await fcp.controller.close();
  }
}

// Permanent delete of a single CLOSED planning conversation over HTTP, using real disk PlanningStore.
{
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-planning-delete-')));
  const store = new PlanningStore(id => id === 'w' ? { id, path: temporary } : undefined);
  store.create('w', { id: 'p', title: 'Delete target plan' });
  store.create('w', { id: 'other-plan', title: 'Other plan' });
  const f = fixture();
  const app = express();
  app.use(express.json());
  const controller = installPlanningChatRoutes(app, { ...f.options, store });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const reqJson = async (route: string, method = 'GET', body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const convA = '90000000-0000-4000-8000-000000000001';
  const convB = '90000000-0000-4000-8000-000000000002';
  const base = '/planning/w/plans/p/chat/conversations';
  try {
    // Seed plan content to verify it is never touched by conversation delete.
    const planBefore = store.readDocument('w', 'p', 'plan.md');
    const boardBefore = store.readBoard('w', 'p');

    // Create two conversations in plan 'p' and send turns.
    await reqJson(base, 'POST', { id: convA, title: 'To delete', catalogId: 'catalog-route', reasoning: 'high' });
    await reqJson(base, 'POST', { id: convB, title: 'Keep alive', catalogId: 'catalog-route', reasoning: 'high' });
    // Also seed a legacy 'default' conversation.
    await controller.send('w', 'p', { ...input('def-1'), text: 'Default thread message' });
    await until(() => Boolean(f.adapters[0]?.options));
    f.adapters[0].emit('task_completed', { result: 'Default reply' });
    await controller.listConversations('w', 'p');

    // Start convA and verify running delete is rejected (409).
    const startA = await reqJson(`${base}/${convA}/messages`, 'POST', { ...input('a-1'), text: 'Conv A turn' });
    assert.equal(startA.status, 202);
    await until(() => f.adapters.length >= 2 && Boolean(f.adapters[1]?.options));
    const deleteRunning = await reqJson(`${base}/${convA}`, 'DELETE');
    assert.equal(deleteRunning.status, 409, 'Running conversation must be rejected');

    // Finish convA turn, verify open delete is rejected (409).
    f.adapters[1].emit('task_completed', { result: 'Conv A reply' });
    const turnAId = startA.body.turnId as string;
    const deleteOpen = await reqJson(`${base}/${convA}`, 'DELETE');
    assert.equal(deleteOpen.status, 409, 'Open conversation must be rejected');

    // Send a turn in convB to ensure sibling data survives.
    const startB = await reqJson(`${base}/${convB}/messages`, 'POST', { ...input('b-1'), text: 'Conv B turn' });
    assert.equal(startB.status, 202);
    await until(() => f.adapters.length >= 3 && Boolean(f.adapters[2]?.options));
    f.adapters[2].emit('task_completed', { result: 'Conv B reply' });

    // Invalid ID -> 400.
    assert.equal((await reqJson(`${base}/not-a-uuid`, 'DELETE')).status, 400);
    // Cross-plan target -> 404.
    assert.equal((await reqJson(`/planning/w/plans/other-plan/chat/conversations/${convA}`, 'DELETE')).status, 404);
    // Missing conversation -> 404.
    assert.equal((await reqJson(`${base}/90000000-0000-4000-8000-000000000099`, 'DELETE')).status, 404);

    // Close convA and verify the prepared prompt file exists before delete.
    const planDir = path.join(temporary, '.atris-plans', fs.readdirSync(path.join(temporary, '.atris-plans')).find(name => name.endsWith('--p'))!);
    const promptA = path.join(planDir, 'chat', 'requests', `${turnAId.toLowerCase()}.md`);
    assert(fs.existsSync(promptA), 'Prompt file should exist before deleting conversation');
    const closeA = await reqJson(`${base}/${convA}`, 'PATCH', { closed: true });
    assert.equal(closeA.status, 200);
    assert(closeA.body.closedAt);

    // Delete closed convA -> 200 with exact response shape.
    const deletedA = await reqJson(`${base}/${convA}`, 'DELETE');
    assert.equal(deletedA.status, 200);
    assert.equal(deletedA.body.deleted, true);
    assert.equal(deletedA.body.workspaceId, 'w');
    assert.equal(deletedA.body.planId, 'p');
    assert.equal(deletedA.body.conversationId, convA);
    assert(typeof deletedA.body.deletedMessages === 'number' && deletedA.body.deletedMessages > 0);

    // Prompt file removed; sibling conversation, default, plan.md, board untouched.
    assert(!fs.existsSync(promptA), 'Deleted conversation prompt file should be removed');
    const listedAfterA = await reqJson(base, 'GET');
    assert.equal(listedAfterA.status, 200);
    assert(!listedAfterA.body.some((item: any) => item.conversationId === convA || item.id === convA));
    assert(listedAfterA.body.some((item: any) => item.id === convB));
    assert(listedAfterA.body.some((item: any) => item.id === 'default'));
    const convBState = await reqJson(`${base}/${convB}`, 'GET');
    assert.equal(convBState.status, 200);
    assert(convBState.body.messages.some((m: any) => m.content === 'Conv B turn'));
    assert.equal(store.readDocument('w', 'p', 'plan.md').revision, planBefore.revision);
    assert.equal(store.readBoard('w', 'p')?.revision, boardBefore?.revision);

    // Second delete returns 404.
    assert.equal((await reqJson(`${base}/${convA}`, 'DELETE')).status, 404);

    // Close and delete 'default'; verify listConversations does not resurrect it.
    await reqJson(`${base}/default`, 'PATCH', { closed: true });
    const deletedDefault = await reqJson(`${base}/default`, 'DELETE');
    assert.equal(deletedDefault.status, 200);
    assert.deepEqual(
      { deleted: deletedDefault.body.deleted, workspaceId: deletedDefault.body.workspaceId, planId: deletedDefault.body.planId, conversationId: deletedDefault.body.conversationId },
      { deleted: true, workspaceId: 'w', planId: 'p', conversationId: 'default' },
    );
    assert(deletedDefault.body.deletedMessages > 0);
    const listedAfterDefault = await reqJson(base, 'GET');
    assert.deepEqual(listedAfterDefault.body.map((item: any) => item.id), [convB]);

    // Close convB, reopen gateway (cold in-memory controller), and delete convB directly from disk.
    await reqJson(`${base}/${convB}`, 'PATCH', { closed: true });
    await controller.close();
    const reopened = new PlanningChatController({ ...f.options, store: new PlanningStore(id => id === 'w' ? { id, path: temporary } : undefined) });
    try {
      const deletedB = await reopened.deleteConversation('w', 'p', convB);
      assert.equal(deletedB.deleted, true);
      assert.equal(deletedB.conversationId, convB);
      assert(deletedB.deletedMessages > 0);
      assert.deepEqual(await reopened.listConversations('w', 'p'), []);
      assert.deepEqual(store.readMessages('w', 'p'), []);
    } finally {
      await reopened.close();
    }
  } finally {
    await controller.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

console.log('Planning chat: HTTP lifecycle, restart, CAS proposals, cancellation, model validation, independent conversations, archive/reopen, controls, native approval replies and portable attachments passed. No provider processes launched.');

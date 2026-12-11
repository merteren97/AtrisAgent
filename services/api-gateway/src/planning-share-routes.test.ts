import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import rateLimit from 'express-rate-limit';
import Database from 'better-sqlite3';
import { migrateDatabase } from '@atris-agent-code/database';
import { AtrisAuthService, installAuthRoutes } from './auth';
import { ManualConversationStore } from './manual-conversations';
import { installPlanningRoutes } from './planning-routes';
import { installPlanningShareRoutes } from './planning-share-routes';
import { installPlanningShareWorkspaceRoutes } from './planning-share-workspaces';
import { PlanningStore } from './planning-store';
import { createRuntimeTokenMiddleware } from './runtime-protocol';

test('shared edit retries the exact operation and keeps pending content scoped to its signed-in account', async t => {
  const sql = new Database(':memory:');
  migrateDatabase(sql as unknown as Parameters<typeof migrateDatabase>[0]);
  let upstreamAvailable = false;
  const calls: Array<{ token: string | null; match: string | null; body: unknown }> = [];
  const auth = new AtrisAuthService({ fetchImpl: async (input, init) => {
    const url = new URL(input.toString());
    const headers = new Headers(init?.headers);
    const token = headers.get('authorization');
    if (!token) return Response.json({}, { status: 401 });
    if (url.pathname === '/api/auth/me') return Response.json({ user: { id: token.slice(7) }, membership: { plan: 'Free', status: 'active' } });
    if (url.pathname === '/api/apps/agent/access') {
      return Response.json({ access: { appId: 'agent', mode: 'PREVIEW', allowed: true, version: 1, announcement: '' } });
    }
    assert.equal(url.pathname, '/api/agent/planning');
    calls.push({ token, match: headers.get('if-match'), body: JSON.parse(String(init?.body)) });
    return upstreamAvailable ? Response.json({ revision: 2 }) : Response.json({ error: 'unavailable' }, { status: 503 });
  } });
  const app = express();
  app.use(
    rateLimit({ windowMs: 60_000, limit: 2_000, standardHeaders: false, legacyHeaders: false }),
    createRuntimeTokenMiddleware('transport-token'),
  );
  app.use(express.json());
  installAuthRoutes(app, auth, 'transport-token');
  installPlanningShareRoutes(app, sql, auth);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    sql.close();
  });
  const id = randomUUID();
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/planning-shares?id=${id}`;
  const draft = { operationId: randomUUID(), baseRevision: 1, title: 'Shared', status: 'draft', markdown: '# Pending edit',
    research: [{ path: 'research/notes.md', markdown: '# Research' }] };
  const request = (user: string, method = 'GET', action = '', value?: unknown) => fetch(url + action, {
    method,
    headers: { 'X-Atris-Runtime-Token': 'transport-token', Authorization: `Bearer ${user}`, 'Content-Type': 'application/json' },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });

  assert.equal((await fetch(url + '&action=pending')).status, 401);
  assert.equal((await request('owner', 'PUT', '', { ...draft, research: [{ path: 'research/../other.md', markdown: 'bad' }] })).status, 400);
  assert.equal((await request('owner', 'PUT', '', draft)).status, 503);
  assert.deepEqual(await (await request('other', 'GET', '&action=pending')).json(), null);
  assert.deepEqual(await (await request('owner', 'GET', '&action=pending')).json(), draft);
  assert.equal((await request('owner', 'PUT', '', { ...draft, operationId: randomUUID() })).status, 409);

  upstreamAvailable = true;
  assert.deepEqual(await (await request('owner', 'PUT', '', draft)).json(), { revision: 2 });
  assert.deepEqual(await (await request('owner', 'GET', '&action=pending')).json(), null);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0].match, '"1"');
});

test('outbox coalesces undispatched writes, allows users/decline/leave, and normalizes avatar URLs', async t => {
  const sql = new Database(':memory:');
  migrateDatabase(sql as unknown as Parameters<typeof migrateDatabase>[0]);
  const calls: Array<{ method: string; query: string; match: string | null; body: unknown }> = [];
  const auth = new AtrisAuthService({
    baseUrl: 'https://atrishub.example',
    fetchImpl: async (input, init) => {
      const url = new URL(input.toString());
      const headers = new Headers(init?.headers);
      const token = headers.get('authorization');
      if (!token) return Response.json({}, { status: 401 });
      if (url.pathname === '/api/auth/me') return Response.json({ user: { id: token.slice(7) }, membership: { plan: 'Free', status: 'active' } });
      if (url.pathname === '/api/apps/agent/access') {
        return Response.json({ access: { appId: 'agent', mode: 'PREVIEW', allowed: true, version: 1, announcement: '' } });
      }
      assert.equal(url.pathname, '/api/agent/planning');
      const action = url.searchParams.get('action');
      calls.push({
        method: init?.method || 'GET',
        query: url.search,
        match: headers.get('if-match'),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (action === 'users') {
        return Response.json({
          users: [
            { id: 'u-1', email: 'mert@example.com', name: 'Mert', avatarUrl: '/uploads/profiles/mert.png' },
            { id: 'u-2', email: 'bad@example.com', name: 'Bad', avatarUrl: 'http://evil.example/a.png' },
          ],
        });
      }
      if (action === 'members') {
        return Response.json({
          members: [{ email: 'mert@example.com', role: 'editor', avatarUrl: '/uploads/profiles/mert.png' }],
        });
      }
      if (action === 'decline' || action === 'leave') {
        return Response.json({ ok: true, action });
      }
      if (init?.method === 'GET' && !url.searchParams.get('id')) {
        return Response.json({
          plans: [{ id: 'p-1', title: 'P', memberPreview: [{ name: 'Mert', avatarUrl: '/uploads/profiles/mert.png' }] }],
          next: null,
        });
      }
      if (init?.method === 'GET' && url.searchParams.get('id')) {
        return Response.json({
          id: url.searchParams.get('id'),
          title: 'P',
          memberPreview: [{ name: 'Mert', avatarUrl: '/uploads/profiles/mert.png' }],
        });
      }
      return Response.json({ revision: 4 });
    },
  });
  const app = express();
  app.use(
    rateLimit({ windowMs: 60_000, limit: 2_000, standardHeaders: false, legacyHeaders: false }),
    createRuntimeTokenMiddleware('transport-token'),
  );
  app.use(express.json());
  installAuthRoutes(app, auth, 'transport-token');
  installPlanningShareRoutes(app, sql, auth);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    sql.close();
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/planning-shares`;
  const req = (query: string, method = 'GET', body?: unknown) => fetch(`${base}${query}`, {
    method,
    headers: { 'X-Atris-Runtime-Token': 'transport-token', Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  // 1. Coalescing when dispatched = 0
  const planId = randomUUID();
  const initialOp = randomUUID();
  sql.prepare(
    'INSERT INTO planning_share_outbox (user_id, plan_id, operation_id, base_revision, payload, dispatched) VALUES (?, ?, ?, ?, ?, 0)',
  ).run('owner', planId, initialOp, 3, JSON.stringify({ operationId: initialOp, title: 'Old', status: 'draft', markdown: '# Old', research: [] }));

  const nextOp = randomUUID();
  const putRes = await req(`?id=${planId}`, 'PUT', {
    operationId: nextOp,
    baseRevision: 99,
    title: 'New',
    status: 'ready',
    markdown: '# New',
    research: [],
  });
  assert.equal(putRes.status, 200);
  assert.deepEqual(await putRes.json(), { revision: 4 });
  const putCall = calls.find(c => c.method === 'PUT')!;
  assert.equal(putCall.match, '"3"');
  const sentBody = putCall.body as { operationId: string; title: string; markdown: string };
  assert.notEqual(sentBody.operationId, initialOp);
  assert.equal(sentBody.title, 'New');
  assert.equal(sentBody.markdown, '# New');

  // 2. Allowlist: users, decline, leave + avatar normalization
  const usersRes = await req('?action=users&q=mer');
  assert.equal(usersRes.status, 200);
  assert.deepEqual(await usersRes.json(), {
    users: [
      { id: 'u-1', email: 'mert@example.com', name: 'Mert', avatarUrl: 'https://atrishub.example/uploads/profiles/mert.png' },
      { id: 'u-2', email: 'bad@example.com', name: 'Bad', avatarUrl: null },
    ],
  });
  assert.equal(calls.at(-1)?.query, '?action=users&q=mer');

  const membersRes = await req(`?id=${planId}&action=members`);
  assert.equal(membersRes.status, 200);
  assert.deepEqual(await membersRes.json(), {
    members: [{ email: 'mert@example.com', role: 'editor', avatarUrl: 'https://atrishub.example/uploads/profiles/mert.png' }],
  });

  const listRes = await req('');
  assert.equal(listRes.status, 200);
  assert.deepEqual(await listRes.json(), {
    plans: [{ id: 'p-1', title: 'P', memberPreview: [{ name: 'Mert', avatarUrl: 'https://atrishub.example/uploads/profiles/mert.png' }] }],
    next: null,
  });

  const getRes = await req(`?id=${planId}`);
  assert.equal(getRes.status, 200);
  assert.deepEqual(await getRes.json(), {
    id: planId,
    title: 'P',
    memberPreview: [{ name: 'Mert', avatarUrl: 'https://atrishub.example/uploads/profiles/mert.png' }],
  });

  assert.equal((await req(`?id=${planId}&action=decline`, 'POST')).status, 200);
  assert.equal((await req(`?id=${planId}&action=leave`, 'POST')).status, 200);
  assert.equal((await req(`?id=${planId}&action=users`, 'GET')).status, 400);
});

test('workspace links persist localPlanId, paginate without N+1, prune safely, and support local + shared executions & handoff', async t => {
  const sql = new Database(':memory:');
  migrateDatabase(sql as unknown as Parameters<typeof migrateDatabase>[0]);
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-plan-share-ws-'));
  const wsId = 'ws-share-1';
  sql.prepare(
    'INSERT INTO workspaces (id, name, path, git_initialized, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
  ).run(wsId, 'Share WS', wsDir, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

  const planA = randomUUID();
  const planB = randomUUID();
  const planDead = randomUUID();
  let failList = false;
  let getByIdCount = 0;

  const auth = new AtrisAuthService({
    baseUrl: 'https://atrishub.example',
    fetchImpl: async (input, init) => {
      const url = new URL(input.toString());
      const headers = new Headers(init?.headers);
      const token = headers.get('authorization');
      if (!token) return Response.json({}, { status: 401 });
      if (url.pathname === '/api/auth/me') return Response.json({ user: { id: token.slice(7) }, membership: { plan: 'Free', status: 'active' } });
      if (url.pathname === '/api/apps/agent/access') {
        return Response.json({ access: { appId: 'agent', mode: 'PREVIEW', allowed: true, version: 1, announcement: '' } });
      }
      assert.equal(url.pathname, '/api/agent/planning');
      const id = url.searchParams.get('id');
      const after = url.searchParams.get('after');
      if (id) {
        getByIdCount++;
        return Response.json({
          id,
          title: id === planA ? 'Plan A' : 'Plan B',
          status: 'ready',
          role: 'owner',
          revision: 2,
          updatedAt: '2026-01-01T00:00:00.000Z',
          markdown: '# Shared Plan\n\n- Step 1\n',
          research: [{ path: 'research/notes.md', markdown: '# Note' }],
          memberCount: 2,
          memberPreview: [{ name: 'Mert', avatarUrl: '/uploads/profiles/mert.png' }],
        });
      }
      if (failList) return Response.json({ error: 'upstream down' }, { status: 503 });
      if (!after) {
        return Response.json({
          plans: [{
            id: planA, title: 'Plan A', role: 'owner', status: 'ready', revision: 2,
            memberCount: 2, memberPreview: [{ name: 'Mert', avatarUrl: '/uploads/profiles/mert.png' }],
          }],
          next: planA,
        });
      }
      return Response.json({
        plans: [{
          id: planB, title: 'Plan B', role: 'editor', status: 'draft', revision: 1,
          memberCount: 1, memberPreview: [],
        }],
        next: null,
      });
    },
  });

  const store = new PlanningStore((id) => sql.prepare('SELECT id, path FROM workspaces WHERE id = ?').get(id) as { id: string; path: string } | undefined);
  const app = express();
  app.use(
    rateLimit({ windowMs: 60_000, limit: 2_000, standardHeaders: false, legacyHeaders: false }),
    createRuntimeTokenMiddleware('transport-token'),
  );
  app.use(express.json());
  installAuthRoutes(app, auth, 'transport-token');
  const manualStore = new ManualConversationStore(sql, wsDir);
  installPlanningRoutes(app, store, { sqlite: sql });
  installPlanningShareWorkspaceRoutes(app, sql, auth, undefined, {
    store,
    manualStore,
    runtimeHost: {} as never,
    sqlite: sql,
    startOrchestrator: async () => ({ missionId: 'mission-shared-1' }),
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    sql.close();
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = (pathname: string, method = 'GET', body?: unknown) => fetch(`${base}${pathname}`, {
    method,
    headers: { 'X-Atris-Runtime-Token': 'transport-token', Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  // 1. Link planA with localPlanId, and seed planB + planDead in SQLite
  const linkRes = await req(`/api/planning-share-workspaces/${wsId}/plans/${planA}/link`, 'POST', { localPlanId: 'local-plan-1' });
  assert.equal(linkRes.status, 200);
  sql.prepare('INSERT INTO planning_workspace_links (user_id, workspace_id, shared_plan_id) VALUES (?, ?, ?)').run('owner', wsId, planB);
  sql.prepare('INSERT INTO planning_workspace_links (user_id, workspace_id, shared_plan_id) VALUES (?, ?, ?)').run('owner', wsId, planDead);

  // 2. When remote list fails with 503, NEVER prune links
  failList = true;
  assert.equal((await req(`/api/planning-share-workspaces/${wsId}/plans`)).status, 503);
  assert.equal((sql.prepare('SELECT COUNT(*) AS count FROM planning_workspace_links').get() as { count: number }).count, 3);

  // 3. When remote list succeeds (2 pages), zero N+1 fetchPlan calls and dead link is pruned
  failList = false;
  getByIdCount = 0;
  const listRes = await req(`/api/planning-share-workspaces/${wsId}/plans`);
  assert.equal(listRes.status, 200);
  assert.equal(getByIdCount, 0);
  const listed = await listRes.json() as Array<{ id: string; localPlanId: string | null; memberCount: number; memberPreview: Array<{ avatarUrl: string | null }> }>;
  assert.equal(listed.length, 2);
  const itemA = listed.find(item => item.id === planA)!;
  assert.equal(itemA.localPlanId, 'local-plan-1');
  assert.equal(itemA.memberCount, 2);
  assert.equal(itemA.memberPreview[0]?.avatarUrl, 'https://atrishub.example/uploads/profiles/mert.png');
  assert.equal((sql.prepare('SELECT COUNT(*) AS count FROM planning_workspace_links').get() as { count: number }).count, 2);

  // 4. Shared plan handoff + shared executions endpoint
  const sharedExecId = randomUUID();
  const handoffRes = await req(`/api/planning-share-workspaces/${wsId}/plans/${planA}/handoff`, 'POST', {
    id: sharedExecId,
    target: 'orchestrator',
  });
  assert.equal(handoffRes.status, 202);
  const handoffBody = await handoffRes.json() as { executionId: string; missionId: string; source: { snapshotPath: string } };
  assert.equal(handoffBody.executionId, sharedExecId);
  assert.equal(handoffBody.missionId, 'mission-shared-1');
  assert.ok(fs.existsSync(path.join(handoffBody.source.snapshotPath, 'plan.md')));
  assert.ok(fs.existsSync(path.join(handoffBody.source.snapshotPath, 'request.json')));

  const sharedExecsRes = await req(`/api/planning-share-workspaces/${wsId}/plans/${planA}/executions`);
  assert.equal(sharedExecsRes.status, 200);
  const sharedExecs = await sharedExecsRes.json() as { executions: Array<{ executionId: string; target: string; targetId: string | null; planRevision: string | null; sharedRevision: number | null }> };
  assert.equal(sharedExecs.executions.length, 1);
  assert.equal(sharedExecs.executions[0].executionId, sharedExecId);
  assert.equal(sharedExecs.executions[0].target, 'orchestrator');
  assert.equal(sharedExecs.executions[0].targetId, 'mission-shared-1');
  assert.equal(sharedExecs.executions[0].sharedRevision, 2);
  assert.match(sharedExecs.executions[0].planRevision ?? '', /^[a-f0-9]{64}$/);

  // 5. Local plan executions endpoint
  const localPlan = store.create(wsId, { id: 'local-plan-1', title: 'Local Plan', content: '# Local' });
  const localExecId = randomUUID();
  store.createExecution(wsId, localPlan.id, { id: localExecId, target: 'manual' });
  const localExecsRes = await req(`/api/workspaces/${wsId}/plans/${localPlan.id}/executions`);
  assert.equal(localExecsRes.status, 200);
  const localExecs = await localExecsRes.json() as { executions: Array<{ executionId: string; target: string; planRevision: string | null }> };
  assert.equal(localExecs.executions.length, 1);
  assert.equal(localExecs.executions[0].executionId, localExecId);
  assert.equal(localExecs.executions[0].target, 'manual');
  assert.match(localExecs.executions[0].planRevision ?? '', /^[a-f0-9]{64}$/);

  const conversation = manualStore.create(wsId, 'Linked Manual');
  store.recordExecutionTarget(wsId, localPlan.id, localExecId, conversation.id);
  const localRuns = async () => (await (await req('/api/workspaces/' + wsId + '/plans/' + localPlan.id + '/executions')).json() as { executions: { targetId: string }[] }).executions;
  assert.deepEqual((await localRuns()).map(run => run.targetId), [conversation.id]);

  // A shared snapshot uses the same local Manual conversation lookup.
  const sharedManual = randomUUID();
  const sharedDir = path.join(path.dirname(handoffBody.source.snapshotPath), sharedManual);
  fs.mkdirSync(sharedDir);
  fs.writeFileSync(path.join(sharedDir, 'request.json'), JSON.stringify({
    schemaVersion: 1, id: sharedManual, target: 'manual', targetId: conversation.id, createdAt: new Date().toISOString(), files: [],
  }));
  const sharedRuns = async () => (await (await req('/api/planning-share-workspaces/' + wsId + '/plans/' + planA + '/executions')).json() as typeof sharedExecs).executions;
  assert.equal((await sharedRuns()).length, 2);
  manualStore.remove(conversation.id);
  assert.deepEqual(await localRuns(), []);
  assert.deepEqual(await sharedRuns(), sharedExecs.executions);
  assert.equal(store.getExecution(wsId, localPlan.id, localExecId).targetId, conversation.id);
  assert.ok(fs.existsSync(path.join(sharedDir, 'request.json')));
});

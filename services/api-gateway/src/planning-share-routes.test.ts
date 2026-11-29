import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import rateLimit from 'express-rate-limit';
import Database from 'better-sqlite3';
import { migrateDatabase } from '@atris-agent-code/database';
import { AtrisAuthService, installAuthRoutes } from './auth';
import { installPlanningShareRoutes } from './planning-share-routes';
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
  app.use(createRuntimeTokenMiddleware('transport-token'));
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 2_000, standardHeaders: false, legacyHeaders: false }));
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

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { AtrisAuthService } from './auth';
import { executePlanningMcpTool } from './planning-mcp-tools';
import { installPlanningRoutes } from './planning-routes';
import { installPlanningShareWorkspaceRoutes } from './planning-share-workspaces';
import { PlanningStore } from './planning-store';
import { SharedPlanSyncService, type SharedCloudPlan } from './shared-plan-sync';

async function startServer(app: express.Express): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-shared-plan-sync-'));
  const wsDir = path.join(root, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });

  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, path TEXT NOT NULL);
    CREATE TABLE planning_workspace_links (
      user_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      shared_plan_id TEXT NOT NULL,
      local_plan_id TEXT,
      PRIMARY KEY (user_id, workspace_id, shared_plan_id)
    );
  `);
  const wsId = 'ws-collab';
  sqlite.prepare('INSERT INTO workspaces (id, path) VALUES (?, ?)').run(wsId, wsDir);

  const sharedPlanId = 'e79ef96a-5b41-49d9-bea4-a610178f0abc';
  const ownerSharedId = 'a1b2c3d4-1111-4222-8333-444455556666';

  let hubOffline = false;
  let remotePlans: Record<string, SharedCloudPlan> = {
    [sharedPlanId]: {
      id: sharedPlanId,
      title: 'Grill Issue — Mobil Co-op',
      status: 'draft',
      role: 'editor',
      revision: 1,
      updatedAt: '2026-12-28T04:34:58.000Z',
      markdown: '# Grill Issue v1\n\nInitial draft.',
      research: [{ path: 'research/notes.md', markdown: '# Notes v1\n' }],
      board: {
        schemaVersion: 1,
        sections: [{ id: 'sec-1', title: 'Core', kind: 'section', body: 'Initial board v1' }],
      },
      assets: [],
    },
    [ownerSharedId]: {
      id: ownerSharedId,
      title: 'Owner Local Plan',
      status: 'draft',
      role: 'owner',
      revision: 2,
      updatedAt: '2026-12-28T05:00:00.000Z',
      markdown: '# Owner Plan v2\n\nUpdated remotely.',
      research: [],
      board: { schemaVersion: 1, sections: [] },
      assets: [],
    },
  };

  const mockFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.pathname === '/api/auth/me') {
      const authHeader = new Headers(init?.headers).get('authorization') || '';
      const userId = authHeader.includes('owner-token') ? 'owner-user' : 'collab-user';
      return new Response(JSON.stringify({ user: { id: userId, email: `${userId}@example.com` } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/api/apps/agent/access') {
      return new Response(
        JSON.stringify({ access: { appId: 'agent', mode: 'PREMIUM', allowed: true, announcement: '', version: 1 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.pathname === '/api/agent/planning') {
      if (hubOffline) {
        return new Response(JSON.stringify({ error: 'Hub offline' }), { status: 503 });
      }
      const id = url.searchParams.get('id');
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'GET' && !id) {
        return new Response(JSON.stringify({ plans: Object.values(remotePlans), next: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'GET' && id) {
        const plan = remotePlans[id];
        if (!plan) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        return new Response(JSON.stringify(plan), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'PUT' && id) {
        const plan = remotePlans[id];
        if (!plan) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        const ifMatch = new Headers(init?.headers).get('if-match');
        if (ifMatch !== `"${plan.revision}"`) {
          return new Response(JSON.stringify({ error: 'Conflict', code: 'REVISION_CONFLICT' }), { status: 412 });
        }
        const body = JSON.parse(String(init?.body || '{}'));
        const nextRev = plan.revision + 1;
        remotePlans[id] = {
          ...plan,
          title: body.title ?? plan.title,
          status: body.status ?? plan.status,
          markdown: body.markdown ?? plan.markdown,
          research: body.research ?? plan.research,
          board: body.board ?? plan.board,
          revision: nextRev,
          updatedAt: new Date().toISOString(),
        };
        return new Response(JSON.stringify({ revision: nextRev }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }
    return new Response('Not found', { status: 404 });
  };

  const auth = new AtrisAuthService({ baseUrl: 'https://hub.test', fetchImpl: mockFetch });
  const store = new PlanningStore((id) =>
    sqlite.prepare('SELECT id, path FROM workspaces WHERE id = ?').get(id) as { id: string; path: string } | undefined,
  );
  const syncService = new SharedPlanSyncService(sqlite, store, auth);

  const app = express();
  app.use(rateLimit({ windowMs: 60_000, limit: 2_000, standardHeaders: false, legacyHeaders: false }));
  app.use(express.json());
  app.use(auth.requireAuth);
  installPlanningRoutes(app, store, {
    sqlite,
    isReadOnlyPlan: (workspaceId, planId) => syncService.isViewerMirror(workspaceId, planId),
  });
  installPlanningShareWorkspaceRoutes(app, sqlite, auth, undefined, undefined, { syncService });
  const server = await startServer(app);

  try {
    const collabHeaders = { Authorization: 'Bearer collab-token', 'Content-Type': 'application/json' };
    const ownerHeaders = { Authorization: 'Bearer owner-token', 'Content-Type': 'application/json' };

    // 1. Collaborator links shared plan without localPlanId -> mirror auto-provisioned & hidden from local My Plans
    const linkRes = await fetch(`${server.origin}/api/planning-share-workspaces/${wsId}/plans/${sharedPlanId}/link`, {
      method: 'POST',
      headers: collabHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(linkRes.status, 200);
    const linkedBody = (await linkRes.json()) as { localPlanId?: string; planFilePath?: string; revision: number };
    assert.equal(linkedBody.revision, 1);
    assert.equal(linkedBody.localPlanId, `shared-${sharedPlanId}`);
    assert(linkedBody.planFilePath && fs.existsSync(linkedBody.planFilePath), 'Expected mirror plan.md on disk');
    assert.equal(store.list(wsId).length, 0, 'Collaborator mirror must not duplicate into local My plans list');

    // 2. Plan advances remotely on AtrisHub to v5
    remotePlans[sharedPlanId] = {
      ...remotePlans[sharedPlanId],
      revision: 5,
      updatedAt: '2026-12-29T02:30:00.000Z',
      markdown: '# Grill Issue v5\n\nMajor v5 architecture update!',
      research: [{ path: 'research/notes.md', markdown: '# Notes v5\n' }],
      board: {
        schemaVersion: 1,
        sections: [{ id: 'sec-1', title: 'Core v5', kind: 'section', body: 'Updated board v5' }],
      },
    };

    // 3. Manual agent calls plan_list -> sees the shared plan
    const listRes = (await executePlanningMcpTool({
      store,
      workspaceId: wsId,
      role: 'builder',
      tool: 'plan_list',
      args: {},
      allowWorkspacePlanSwitch: true,
      sharedPlanSync: syncService,
      activeHandoffPlanId: `shared:${sharedPlanId}`,
    })) as { plans: Array<{ planId: string; source: string; isActiveHandoff?: boolean }> };
    assert.equal(listRes.plans.length, 1);
    assert.equal(listRes.plans[0].planId, sharedPlanId);
    assert.equal(listRes.plans[0].source, 'shared');
    assert.equal(listRes.plans[0].isActiveHandoff, true);

    // 4. Manual agent calls plan_read with sharedPlanId -> live pulls v5 from Hub & returns v5!
    const readV5 = (await executePlanningMcpTool({
      store,
      workspaceId: wsId,
      role: 'builder',
      tool: 'plan_read',
      args: { path: 'plan.md', planId: sharedPlanId },
      allowWorkspacePlanSwitch: true,
      sharedPlanSync: syncService,
    })) as { content: string; revision: string; sharedRevision: number; syncedLive: boolean; planFilePath: string };
    assert.match(readV5.content, /Major v5 architecture update!/);
    assert.equal(readV5.sharedRevision, 5);
    assert.equal(readV5.syncedLive, true);
    assert.match(fs.readFileSync(readV5.planFilePath, 'utf8'), /Major v5 architecture update!/);

    // 5. Manual agent calls plan_read WITHOUT planId (auto-resolved via activeHandoffPlanId) -> still gets v5!
    const readAuto = (await executePlanningMcpTool({
      store,
      workspaceId: wsId,
      role: 'builder',
      tool: 'plan_read',
      args: { path: 'research/notes.md' },
      allowWorkspacePlanSwitch: true,
      sharedPlanSync: syncService,
      activeHandoffPlanId: `shared:${sharedPlanId}`,
    })) as { content: string; sharedRevision: number };
    assert.match(readAuto.content, /# Notes v5/);
    assert.equal(readAuto.sharedRevision, 5);

    // 6. Editor calls plan_patch via MCP -> updates local mirror AND pushes v5 -> v6 to AtrisHub!
    const patched = (await executePlanningMcpTool({
      store,
      workspaceId: wsId,
      role: 'builder',
      tool: 'plan_patch',
      args: {
        path: 'plan.md',
        planId: sharedPlanId,
        mode: 'append',
        expectedRevision: readV5.revision,
        content: '## Agent v6 Section\nAdded by AI.',
      },
      allowWorkspacePlanSwitch: true,
      sharedPlanSync: syncService,
    })) as { sharedRevision: number };
    assert.equal(patched.sharedRevision, 6);
    assert.equal(remotePlans[sharedPlanId].revision, 6);
    assert.match(remotePlans[sharedPlanId].markdown, /Added by AI\./);

    // 7. Assistant edits local mirror directly -> POST /sync-local { direction: 'push' } pushes v6 -> v7!
    const currentLocalDoc = store.readDocument(wsId, `shared-${sharedPlanId}`, 'plan.md');
    store.writeDocument(wsId, `shared-${sharedPlanId}`, {
      path: 'plan.md',
      content: `${currentLocalDoc.content}\n\n## Assistant v7 Note\n`,
      expectedRevision: currentLocalDoc.revision,
    });
    const pushRes = await fetch(`${server.origin}/api/planning-share-workspaces/${wsId}/plans/${sharedPlanId}/sync-local`, {
      method: 'POST',
      headers: collabHeaders,
      body: JSON.stringify({ direction: 'push' }),
    });
    assert.equal(pushRes.status, 200);
    const pushBody = (await pushRes.json()) as { pushed: boolean; revision: number };
    assert.equal(pushBody.pushed, true);
    assert.equal(pushBody.revision, 7);
    assert.equal(remotePlans[sharedPlanId].revision, 7);

    // 7b. Polling GET with unchanged revision (v7 === v7) must NOT revert unpushed local edits
    const localDocBeforePoll = store.readDocument(wsId, `shared-${sharedPlanId}`, 'plan.md');
    store.writeDocument(wsId, `shared-${sharedPlanId}`, {
      path: 'plan.md',
      content: `${localDocBeforePoll.content}\n\n## Unpushed Mid-Turn Edit\n`,
      expectedRevision: localDocBeforePoll.revision,
    });
    const pollRes = await fetch(`${server.origin}/api/planning-share-workspaces/${wsId}/plans/${sharedPlanId}`, {
      method: 'GET',
      headers: collabHeaders,
    });
    assert.equal(pollRes.status, 200);
    assert.match(
      store.readDocument(wsId, `shared-${sharedPlanId}`, 'plan.md').content,
      /Unpushed Mid-Turn Edit/,
      'Unchanged cloud revision poll must preserve unpushed local edits',
    );

    // 7c. Stale revision conflict: if remote advances to v8 while local mirror is at v7, push returns 409 (never clobbers v8)
    remotePlans[sharedPlanId] = {
      ...remotePlans[sharedPlanId],
      revision: 8,
      markdown: '# Grill Issue v8\n\nRemote collaborator edit v8!',
    };
    const conflictPush = await fetch(`${server.origin}/api/planning-share-workspaces/${wsId}/plans/${sharedPlanId}/sync-local`, {
      method: 'POST',
      headers: collabHeaders,
      body: JSON.stringify({ direction: 'push' }),
    });
    assert.equal(conflictPush.status, 409, 'Stale local mirror must return 409 conflict instead of clobbering v8');
    assert.match(remotePlans[sharedPlanId].markdown, /Remote collaborator edit v8!/);

    // Pull v8 cleanly to re-sync local mirror
    const pullV8 = await fetch(`${server.origin}/api/planning-share-workspaces/${wsId}/plans/${sharedPlanId}/sync-local`, {
      method: 'POST',
      headers: collabHeaders,
      body: JSON.stringify({ direction: 'pull' }),
    });
    assert.equal(pullV8.status, 200);
    assert.match(store.readDocument(wsId, `shared-${sharedPlanId}`, 'plan.md').content, /Remote collaborator edit v8!/);

    // 8. Offline fallback: when Hub returns 503, plan_read serves last synced disk mirror cleanly
    hubOffline = true;
    const offlineRead = (await executePlanningMcpTool({
      store,
      workspaceId: wsId,
      role: 'builder',
      tool: 'plan_read',
      args: { path: 'plan.md', planId: sharedPlanId },
      allowWorkspacePlanSwitch: true,
      sharedPlanSync: syncService,
    })) as { content: string; syncedLive: boolean; sharedRevision: number };
    assert.equal(offlineRead.syncedLive, false);
    assert.equal(offlineRead.sharedRevision, 8);
    assert.match(offlineRead.content, /Remote collaborator edit v8!/);
    hubOffline = false;

    // 9. Viewer role enforcement: viewer can read, cannot write via MCP OR local mirror REST routes
    remotePlans[sharedPlanId] = { ...remotePlans[sharedPlanId], role: 'viewer' };
    await executePlanningMcpTool({
      store,
      workspaceId: wsId,
      role: 'builder',
      tool: 'plan_read',
      args: { path: 'plan.md', planId: sharedPlanId },
      allowWorkspacePlanSwitch: true,
      sharedPlanSync: syncService,
    });
    assert.equal(syncService.isViewerMirror(wsId, `shared-${sharedPlanId}`), true);
    await assert.rejects(
      executePlanningMcpTool({
        store,
        workspaceId: wsId,
        role: 'builder',
        tool: 'plan_patch',
        args: { path: 'plan.md', planId: sharedPlanId, mode: 'append', expectedRevision: null, content: 'forbidden' },
        allowWorkspacePlanSwitch: true,
        sharedPlanSync: syncService,
      }),
      /read-only/i,
    );
    const viewerDirectWrite = await fetch(
      `${server.origin}/api/workspaces/${wsId}/plans/shared-${sharedPlanId}/document?path=plan.md`,
      {
        method: 'PUT',
        headers: collabHeaders,
        body: JSON.stringify({ content: 'bypass attempt', expectedRevision: null }),
      },
    );
    assert.equal(viewerDirectWrite.status, 403, 'Viewer must be blocked from mutating local mirror via REST routes');

    // 10. Collaborator unlinks -> auto-managed mirror is deleted cleanly
    const unlinkCollab = await fetch(`${server.origin}/api/planning-share-workspaces/${wsId}/plans/${sharedPlanId}/link`, {
      method: 'DELETE',
      headers: collabHeaders,
    });
    assert.equal(unlinkCollab.status, 200);
    assert.throws(() => store.get(wsId, `shared-${sharedPlanId}`), /not found/i);

    // 11. Owner's original local plan is mirrored on initial GET AND NEVER deleted on unlink!
    const ownerLocal = store.create(wsId, { id: 'owner-local-1', title: 'Owner Local Plan', content: '# Old local v1\n' });
    const ownerLinkRes = await fetch(`${server.origin}/api/planning-share-workspaces/${wsId}/plans/${ownerSharedId}/link`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ localPlanId: ownerLocal.id }),
    });
    assert.equal(ownerLinkRes.status, 200);
    assert.match(store.readDocument(wsId, ownerLocal.id, 'plan.md').content, /Owner Plan v2/);

    const ownerUnlinkRes = await fetch(`${server.origin}/api/planning-share-workspaces/${wsId}/plans/${ownerSharedId}/link`, {
      method: 'DELETE',
      headers: ownerHeaders,
    });
    assert.equal(ownerUnlinkRes.status, 200);
    assert.equal(store.get(wsId, ownerLocal.id).id, ownerLocal.id, 'Owner local plan must survive unlink');

    console.log('Shared plan sync & MCP live tests passed.');
  } finally {
    await server.close();
    sqlite.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

void run();

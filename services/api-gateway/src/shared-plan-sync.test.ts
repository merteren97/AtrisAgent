import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

  const remoteAssets = new Map<string, { bytes: Buffer; mimeType: string; digest: string }>();

  const mockFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.pathname === '/api/auth/me') {
      const authHeader = new Headers(init?.headers).get('authorization') || '';
      const userId = authHeader.includes('owner-token') ? 'owner-user' : 'collab-user';
      const displayName = userId === 'owner-user' ? 'Mert EREN' : 'Laz Collaborator';
      return new Response(
        JSON.stringify({
          user: {
            id: userId,
            name: displayName,
            email: `${userId}@example.com`,
            avatarUrl: `https://hub.test/avatars/${userId}.png`,
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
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
      const action = url.searchParams.get('action');
      const assetPath = url.searchParams.get('path');
      const method = (init?.method || 'GET').toUpperCase();
      if (action === 'asset' && id && assetPath) {
        const key = `${id}:${assetPath}`;
        if (method === 'PUT') {
          const bytes = Buffer.from(init?.body as Uint8Array);
          const digest = createHash('sha256').update(bytes).digest('hex');
          const mimeType = assetPath.endsWith('.png') ? 'image/png' : 'application/octet-stream';
          remoteAssets.set(key, { bytes, mimeType, digest });
          const plan = remotePlans[id];
          if (plan) {
            const others = (plan.assets ?? []).filter((a) => a.path !== assetPath);
            plan.assets = [...others, { path: assetPath, mimeType, byteSize: bytes.length, digest }];
          }
          return new Response(JSON.stringify({ path: assetPath, mimeType, byteSize: bytes.length, digest }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'GET') {
          const entry = remoteAssets.get(key);
          if (!entry) return new Response(JSON.stringify({ error: 'Asset not found' }), { status: 404 });
          return new Response(new Uint8Array(entry.bytes), {
            status: 200,
            headers: { 'Content-Type': entry.mimeType },
          });
        }
      }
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

    // 12. Schema v1 -> v2 lossless migration on disk
    const legacyDir = path.join(wsDir, '.atris-plans', 'legacy-plan--legacy-v1');
    fs.mkdirSync(path.join(legacyDir, 'board', 'content'), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, 'research'), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, 'chat'), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, '.history'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'plan.md'), '# Legacy v1 Plan\n');
    fs.writeFileSync(path.join(legacyDir, 'chat', 'messages.jsonl'), '');
    fs.writeFileSync(
      path.join(legacyDir, 'plan.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'legacy-v1',
        workspaceId: wsId,
        title: 'Legacy v1 Plan',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        status: 'draft',
        pinned: false,
        archivedAt: null,
      }),
    );
    fs.writeFileSync(path.join(legacyDir, 'board', 'content', 's1.md'), 'Legacy body');
    fs.writeFileSync(
      path.join(legacyDir, 'board', 'board.json'),
      JSON.stringify({
        schemaVersion: 1,
        planId: 'legacy-v1',
        updatedAt: '2026-01-01T00:00:00.000Z',
        sections: [{ id: 's1', title: 'Legacy Section', kind: 'section', bodyPath: 'board/content/s1.md' }],
      }),
    );
    const migratedMeta = store.get(wsId, 'legacy-v1');
    assert.equal(migratedMeta.schemaVersion, 2);
    const migratedBoard = store.readBoard(wsId, 'legacy-v1');
    assert(migratedBoard);
    assert.equal(migratedBoard.board.schemaVersion, 2);
    assert.equal(migratedBoard.board.sections[0].body, 'Legacy body');

    // 13. Timeline MCP tools (plan_attach_asset, board_edit auto-attribution anti-spoofing, plan_timeline_list)
    //     + sha256 blob upload/download across two users + 3-way OCC merge + offline queue + SSE live push!
    const v2SharedId = 'b2c3d4e5-2222-4333-8444-555566667777';
    remotePlans[v2SharedId] = {
      id: v2SharedId,
      title: 'Grill Issue Timeline Plan',
      status: 'draft',
      role: 'editor',
      revision: 1,
      updatedAt: '2026-12-29T00:00:00.000Z',
      markdown: '# Timeline Plan\n',
      research: [],
      board: {
        schemaVersion: 2,
        sections: [
          { id: 'updates', title: 'Updates', kind: 'timeline', body: 'Chronological updates', items: [] },
          { id: 'tasks', title: 'Tasks', kind: 'section', body: 'Feature tasks', items: [] },
        ],
      },
      assets: [],
      collaborators: [
        { userId: 'owner-user', displayName: 'Mert EREN', email: 'owner-user@example.com', avatarUrl: 'https://hub.test/avatars/owner-user.png', color: '#6366f1', role: 'owner' },
        { userId: 'collab-user', displayName: 'Laz Collaborator', email: 'collab-user@example.com', avatarUrl: 'https://hub.test/avatars/collab-user.png', color: '#10b981', role: 'editor' },
      ],
    };

    // Create a second workspace for User B (owner-user) to test cross-user blob download & live SSE sync
    const wsDirB = path.join(root, 'workspace-b');
    fs.mkdirSync(wsDirB, { recursive: true });
    const wsIdB = 'ws-owner-b';
    sqlite.prepare('INSERT INTO workspaces (id, path) VALUES (?, ?)').run(wsIdB, wsDirB);

    await fetch(`${server.origin}/api/planning-share-workspaces/${wsId}/plans/${v2SharedId}/link`, {
      method: 'POST',
      headers: collabHeaders,
      body: JSON.stringify({}),
    });
    await fetch(`${server.origin}/api/planning-share-workspaces/${wsIdB}/plans/${v2SharedId}/link`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({}),
    });

    // Write a valid 1x1 PNG in workspace A and attach via plan_attach_asset
    const png1x1 = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const shotPath = path.join(wsDir, 'grill-v5-shot.png');
    fs.writeFileSync(shotPath, png1x1);

    const attached = (await executePlanningMcpTool({
      store,
      workspaceId: wsId,
      role: 'builder',
      tool: 'plan_attach_asset',
      args: { planId: v2SharedId, localPath: 'grill-v5-shot.png', caption: 'Grill station v5 screenshot' },
      allowWorkspacePlanSwitch: true,
      sharedPlanSync: syncService,
    })) as { attachment: { id: string; path: string; sha256: string; width: number; height: number; caption: string }; synced: boolean };
    assert.equal(attached.synced, true);
    assert.equal(attached.attachment.width, 1);
    assert.equal(attached.attachment.height, 1);
    assert.equal(attached.attachment.sha256, createHash('sha256').update(png1x1).digest('hex'));

    // Subscribe User B to SSE events BEFORE User A posts the timeline update
    const sseEvents: Array<{ type: string; revision?: number }> = [];
    const unsubscribeB = syncService.subscribePlanEvents(
      'owner-user',
      'owner-token',
      wsIdB,
      v2SharedId,
      (evt) => sseEvents.push(evt),
      150,
    );

    // User A calls board_edit with SPOOFED createdBy -> server must stamp real authenticated user (collab-user)!
    const boardBefore = (await executePlanningMcpTool({
      store,
      workspaceId: wsId,
      role: 'builder',
      tool: 'board_read',
      args: { planId: v2SharedId },
      allowWorkspacePlanSwitch: true,
      sharedPlanSync: syncService,
    })) as { revision: string };
    const edited = (await executePlanningMcpTool({
      store,
      workspaceId: wsId,
      role: 'builder',
      tool: 'board_edit',
      args: {
        planId: v2SharedId,
        expectedRevision: boardBefore.revision,
        edits: [
          {
            op: 'add_item',
            sectionId: 'updates',
            item: {
              id: 'upd-v5',
              title: 'Grill heat sync shipped',
              status: 'done',
              body: '- Authoritative heat timers\n- Zero drift on reconnect',
              createdBy: { userId: 'spoofed-id', displayName: 'Fake Hacker' },
              meta: {
                commitRef: 'fe74d07',
                branch: 'main',
                testSummary: '49 passed, 0 failed',
                verdict: 'pass',
                tags: ['sync', 'netcode'],
              },
              attachments: [attached.attachment],
            },
          },
        ],
      },
      allowWorkspacePlanSwitch: true,
      sharedPlanSync: syncService,
    })) as { sharedRevision: number };
    assert.equal(edited.sharedRevision, 2);

    // Wait up to 2s for User B's SSE poller to detect revision 2 and download the sha256 image blob!
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !sseEvents.some((e) => e.type === 'plan_updated' && e.revision === 2)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    unsubscribeB();
    assert(sseEvents.some((e) => e.type === 'plan_updated' && e.revision === 2), 'User B SSE must receive plan_updated within 2s');

    // Verify User B's local mirror has the auto-downloaded PNG blob AND authentic createdBy!
    const userBBlob = store.readAssetBytes(wsIdB, `shared-${v2SharedId}`, attached.attachment.path);
    assert.equal(userBBlob.sha256, attached.attachment.sha256, 'User B must auto-download sha256-verified image blob');

    const timelineB = (await executePlanningMcpTool({
      store,
      workspaceId: wsIdB,
      role: 'builder',
      tool: 'plan_timeline_list',
      args: { planId: v2SharedId, authorUserId: 'collab-user', limit: 10 },
      allowWorkspacePlanSwitch: true,
      sharedPlanSync: syncService,
    })) as { items: Array<{ item: { id: string; createdBy?: { userId: string; displayName: string }; meta?: { commitRef?: string }; attachments?: Array<{ sha256?: string }> } }>; total: number };
    assert.equal(timelineB.total, 1);
    assert.equal(timelineB.items[0].item.id, 'upd-v5');
    assert.equal(timelineB.items[0].item.createdBy?.userId, 'collab-user', 'Spoofed createdBy must be overridden by server session user');
    assert.equal(timelineB.items[0].item.createdBy?.displayName, 'Laz Collaborator');
    assert.equal(timelineB.items[0].item.meta?.commitRef, 'fe74d07');
    assert.equal(timelineB.items[0].item.attachments?.[0]?.sha256, attached.attachment.sha256);

    // 14. 3-way OCC merge: User A and User B edit disjoint sections concurrently -> auto-merges cleanly!
    const boardBRev = store.readBoard(wsIdB, `shared-${v2SharedId}`)!;
    store.patchBoard(wsIdB, `shared-${v2SharedId}`, {
      expectedRevision: boardBRev.revision,
      edits: [{ op: 'add_item', sectionId: 'tasks', item: { id: 'task-b1', title: 'Owner task B', status: 'in-progress' } }],
    });
    // Meanwhile User A pushes a disjoint update to 'updates' section (advancing cloud rev 2 -> 3)
    const boardARev = store.readBoard(wsId, `shared-${v2SharedId}`)!;
    store.patchBoard(wsId, `shared-${v2SharedId}`, {
      expectedRevision: boardARev.revision,
      edits: [{ op: 'add_item', sectionId: 'updates', item: { id: 'upd-v6', title: 'Collab update A', status: 'done' } }],
    });
    const pushA = await syncService.pushLocalToCloud('collab-user', 'collab-token', wsId, v2SharedId);
    assert.equal(pushA.cloud.revision, 3);

    // Now User B pushes (local base was v2, cloud is v3, edits are disjoint!) -> auto-merges to v4!
    const pushBMerged = await syncService.pushLocalToCloud('owner-user', 'owner-token', wsIdB, v2SharedId);
    assert.equal(pushBMerged.pushed, true);
    assert.equal(pushBMerged.autoMerged, true, 'Disjoint concurrent board edits must 3-way auto-merge');
    assert.equal(pushBMerged.cloud.revision, 4);
    const mergedSections = pushBMerged.cloud.board!.sections;
    assert(mergedSections.find((s) => s.id === 'updates')?.items?.some((i) => i.id === 'upd-v6'), 'Merged board must keep User A item');
    assert(mergedSections.find((s) => s.id === 'tasks')?.items?.some((i) => i.id === 'task-b1'), 'Merged board must keep User B item');

    // 15. Offline write queue + automatic reconnect flush without data loss
    hubOffline = true;
    const boardOfflineBefore = store.readBoard(wsIdB, `shared-${v2SharedId}`)!;
    const offlineWrite = (await executePlanningMcpTool({
      store,
      workspaceId: wsIdB,
      role: 'builder',
      tool: 'board_edit',
      args: {
        planId: v2SharedId,
        expectedRevision: boardOfflineBefore.revision,
        edits: [{ op: 'add_item', sectionId: 'updates', item: { id: 'upd-offline', title: 'Offline timeline note', status: 'idea' } }],
      },
      allowWorkspacePlanSwitch: true,
      sharedPlanSync: syncService,
    })) as { queuedOffline?: boolean; pendingOps?: number };
    assert.equal(offlineWrite.queuedOffline, true, 'Offline write should queue instead of losing data');
    assert.equal(offlineWrite.pendingOps, 1);

    // Reconnect -> push flushes pendingOps back to 0 and advances cloud to v5
    hubOffline = false;
    const flushed = await syncService.pushLocalToCloud('owner-user', 'owner-token', wsIdB, v2SharedId);
    assert.equal(flushed.pushed, true);
    assert.equal(flushed.cloud.revision, 5);
    assert.equal(syncService.getSyncMetadata('owner-user', wsIdB, v2SharedId).pendingOps, 0);
    assert(
      remotePlans[v2SharedId].board?.sections.find((s) => s.id === 'updates')?.items?.some((i) => i.id === 'upd-offline'),
      'Offline edit must reach AtrisHub after reconnect',
    );

    // 16. Debounced push coalesces rapid back-to-back local auto-saves into a single cloud push
    const revBeforeDebounce = remotePlans[v2SharedId].revision;
    const docPath = `shared-${v2SharedId}`;
    const doc1 = store.readDocument(wsIdB, docPath, 'plan.md');
    store.writeDocument(wsIdB, docPath, { path: 'plan.md', content: '# Rapid Save 1', expectedRevision: doc1.revision });
    const p1 = syncService.scheduleDebouncedPush('owner-user', 'owner-token', wsIdB, v2SharedId, 80);
    const doc2 = store.readDocument(wsIdB, docPath, 'plan.md');
    store.writeDocument(wsIdB, docPath, { path: 'plan.md', content: '# Rapid Save 2', expectedRevision: doc2.revision });
    const p2 = syncService.scheduleDebouncedPush('owner-user', 'owner-token', wsIdB, v2SharedId, 80);
    const doc3 = store.readDocument(wsIdB, docPath, 'plan.md');
    store.writeDocument(wsIdB, docPath, { path: 'plan.md', content: '# Rapid Save Final', expectedRevision: doc3.revision });
    const p3 = syncService.scheduleDebouncedPush('owner-user', 'owner-token', wsIdB, v2SharedId, 80);

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.cloud.revision, revBeforeDebounce + 1, 'Rapid edits must coalesce into 1 revision bump');
    assert.equal(r2.cloud.revision, r1.cloud.revision);
    assert.equal(r3.cloud.revision, r1.cloud.revision);
    assert.equal(remotePlans[v2SharedId].markdown, '# Rapid Save Final', 'Coalesced push must carry latest state');

    // 16a. Explicit pushLocalToCloud cancels a pending debounced timer without double-pushing
    const revBeforeExplicit = remotePlans[v2SharedId].revision;
    const doc4 = store.readDocument(wsIdB, docPath, 'plan.md');
    store.writeDocument(wsIdB, docPath, { path: 'plan.md', content: '# Explicit Override Push', expectedRevision: doc4.revision });
    const pendingDebounced = syncService.scheduleDebouncedPush('owner-user', 'owner-token', wsIdB, v2SharedId, 120);
    const explicitResult = await syncService.pushLocalToCloud('owner-user', 'owner-token', wsIdB, v2SharedId);
    const debouncedSettled = await pendingDebounced;
    assert.equal(explicitResult.cloud.revision, revBeforeExplicit + 1, 'Explicit push should bump revision once');
    assert.equal(debouncedSettled.cloud.revision, explicitResult.cloud.revision, 'Cancelled debounced waiter should receive explicit push result');
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(remotePlans[v2SharedId].revision, revBeforeExplicit + 1, 'No stale redundant second push should fire after explicit push');

    // 16b. Failing debounced push rejects awaiting caller without emitting Node unhandledRejection
    let unhandledCount = 0;
    const onUnhandled = () => {
      unhandledCount += 1;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      hubOffline = true;
      const doc5 = store.readDocument(wsIdB, docPath, 'plan.md');
      store.writeDocument(wsIdB, docPath, { path: 'plan.md', content: '# Offline Debounced Save', expectedRevision: doc5.revision });
      const failingDebounced = syncService.scheduleDebouncedPush('owner-user', 'owner-token', wsIdB, v2SharedId, 40);
      await assert.rejects(failingDebounced);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(unhandledCount, 0, 'Failing debounced push must not emit unhandledRejection');
    } finally {
      hubOffline = false;
      process.off('unhandledRejection', onUnhandled);
    }

    syncService.dispose();

    console.log('Shared plan sync & MCP live tests passed.');
  } finally {
    await server.close();
    sqlite.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

void run();

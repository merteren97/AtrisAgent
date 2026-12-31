import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  GRANT_MAX_LIFETIME_MS,
  GRANT_PERSIST_INTERVAL_MS,
  GRANT_SLIDING_TTL_MS,
  ManualCoordination,
} from './manual-coordination';
import { ManualIntegrationGateway } from './manual-integration-gateway';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-coordination-'));
try {
  const coordination = new ManualCoordination();
  coordination.configure({endpoint:'http://127.0.0.1:1234',script:'bridge.mjs'});
  const a = coordination.issue({id:'a',cwd:root,name:'A',runtimeType:'codex'});
  const b = coordination.issue({id:'b',cwd:root,name:'B',runtimeType:'claude'});
  const call = (token: string, tool: string, args: Record<string, unknown> = {}) => coordination.call(`Bearer ${token}`, tool, args);
  call(a.token, 'workspace_claim_paths', {paths:['src/a.ts'],intent:'edit',agentId:'b'});
  const snapshot = call(b.token, 'workspace_get_state') as {claims: Array<{agentId:string}>};
  assert.equal(snapshot.claims[0].agentId, 'a');
  assert.throws(() => call(b.token, 'workspace_claim_paths', {paths:['src/a.ts'],intent:'edit'}), /conflict/);
  call(a.token,'workspace_send_message',{toAgentId:'b',body:'private message'});
  assert(!JSON.stringify(call(a.token,'workspace_get_state')).includes('private message'),'Workspace state does not expose other agents’ messages');
  assert.match(JSON.stringify(call(b.token,'workspace_read_messages')),/private message/);
  assert.throws(() => call('invalid', 'workspace_get_state'), /Invalid or expired/);
  assert.throws(() => coordination.call('Bearer ' + ' '.repeat(100_000) + a.token,'heartbeat',{}), /Invalid or expired/);
  assert.throws(() => coordination.call(`Bearer ${a.token}extra`,'heartbeat',{}), /Invalid or expired/);
  assert.throws(() => coordination.issue({id:'a',cwd:root,name:'A',runtimeType:'codex'}), /already has an active/);
  const claimId = (snapshot.claims[0] as {id?:string}).id!;
  assert.equal(coordination.live.clear(root,claimId),true);
  assert.match(JSON.stringify(call(a.token,'workspace_read_messages')),/cleared by the user/);
  coordination.revoke('a');
  assert.throws(() => call(a.token, 'workspace_get_state'), /Invalid or expired/);
  assert.equal((call(b.token, 'workspace_get_state') as {claims:unknown[]}).claims.length, 0);

  // Verify subagentParent carries authoritative workspaceId & policyRevision without silent path/rev-1 fallbacks
  const unannotatedParent = coordination.subagentParent(`Bearer ${b.token}`);
  assert.equal(unannotatedParent.workspaceId, undefined);
  assert.equal(unannotatedParent.policyRevision, undefined);

  const scoped = coordination.issue({
    id: 'c',
    cwd: root,
    name: 'C',
    runtimeType: 'codex',
    workspaceId: 'ws-real-1',
    policyRevision: 4,
  });
  const scopedParent = coordination.subagentParent(`Bearer ${scoped.token}`);
  assert.equal(scopedParent.workspaceId, 'ws-real-1');
  assert.equal(scopedParent.policyRevision, 4);
  coordination.updateAgentPolicyContext('c', { policyRevision: 5, maxAccessMode: 'read-only' });
  const updatedParent = coordination.subagentParent(`Bearer ${scoped.token}`);
  assert.equal(updatedParent.policyRevision, 5);
  assert.equal(updatedParent.maxAccessMode, 'read-only');
  coordination.revoke('c');

  // --- Sliding TTL & SQLite Persistence / Rehydration ---
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE manual_agent_sessions (id TEXT PRIMARY KEY)');
    db.prepare('INSERT INTO manual_agent_sessions (id) VALUES (?)').run('persist-1');
    db.prepare('INSERT INTO manual_agent_sessions (id) VALUES (?)').run('persist-deleted');
    db.prepare('INSERT INTO manual_agent_sessions (id) VALUES (?)').run('persist-revoked');

    const persistent = new ManualCoordination();
    persistent.setDatabase(db);
    persistent.configure({ endpoint: 'http://127.0.0.1:4321', script: 'bridge.mjs' });
    persistent.setParentContextResolver((agentId) =>
      agentId === 'persist-1' ? { workspaceId: 'ws-live', policyRevision: 9, maxAccessMode: 'workspace-write' } : undefined,
    );

    const g1 = persistent.issue({ id: 'persist-1', cwd: root, name: 'P1', runtimeType: 'codex' });
    const gDeleted = persistent.issue({ id: 'persist-deleted', cwd: root, name: 'PD', runtimeType: 'codex' });
    const gRevoked = persistent.issue({ id: 'persist-revoked', cwd: root, name: 'PR', runtimeType: 'codex' });

    // Ephemeral planning-turn operation grants must NOT be persisted.
    const gEphemeral = persistent.issue({
      id: 'ephemeral-op',
      cwd: root,
      name: 'EO',
      runtimeType: 'codex',
      planId: 'plan-1',
      operations: { autoEdit: false, signal: new AbortController().signal, approve: async () => undefined },
    });
    const persistedCount = (db.prepare('SELECT COUNT(*) as c FROM manual_coordination_grants').get() as { c: number }).c;
    assert.equal(persistedCount, 3);

    // Simulate sliding renewal on heartbeat after GRANT_PERSIST_INTERVAL_MS
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      const beforeRow = db.prepare('SELECT expires_at, max_expires_at FROM manual_coordination_grants WHERE agent_id = ?').get('persist-1') as {
        expires_at: number;
        max_expires_at: number;
      };
      assert(beforeRow.expires_at >= fakeNow + GRANT_SLIDING_TTL_MS - 1000);
      assert(beforeRow.max_expires_at >= fakeNow + GRANT_MAX_LIFETIME_MS - 1000);

      // Advance by 2 hours (> GRANT_PERSIST_INTERVAL_MS) and call heartbeat
      fakeNow += 2 * 60 * 60 * 1000;
      persistent.call(`Bearer ${g1.token}`, 'heartbeat', {});
      const afterRow = db.prepare('SELECT expires_at, updated_at FROM manual_coordination_grants WHERE agent_id = ?').get('persist-1') as {
        expires_at: number;
        updated_at: number;
      };
      assert.equal(afterRow.expires_at, fakeNow + GRANT_SLIDING_TTL_MS);
      assert.equal(afterRow.updated_at, fakeNow);

      // Advance by less than GRANT_PERSIST_INTERVAL_MS — DB write should be throttled
      const prevUpdated = afterRow.updated_at;
      fakeNow += GRANT_PERSIST_INTERVAL_MS - 10_000;
      persistent.integrationIdentity(`Bearer ${g1.token}`);
      const throttledRow = db.prepare('SELECT updated_at FROM manual_coordination_grants WHERE agent_id = ?').get('persist-1') as {
        updated_at: number;
      };
      assert.equal(throttledRow.updated_at, prevUpdated);

      // Delete one agent session, revoke another
      db.prepare('DELETE FROM manual_agent_sessions WHERE id = ?').run('persist-deleted');
      persistent.revokeToken(gRevoked.token);

      // Simulate clean gateway restart: configure(undefined) clears memory, preserves DB
      persistent.configure(undefined);
      persistent.configure({ endpoint: 'http://127.0.0.1:4321', script: 'bridge.mjs' });

      // Live grant rehydrates cleanly with refreshed parent context
      const rehydratedParent = persistent.subagentParent(`Bearer ${g1.token}`);
      assert.equal(rehydratedParent.agentId, 'persist-1');
      assert.equal(rehydratedParent.workspaceId, 'ws-live');
      assert.equal(rehydratedParent.policyRevision, 9);

      // Deleted agent session does NOT rehydrate
      assert.throws(() => persistent.call(`Bearer ${gDeleted.token}`, 'heartbeat', {}), /Invalid or expired/);
      // Revoked grant does NOT rehydrate
      assert.throws(() => persistent.call(`Bearer ${gRevoked.token}`, 'heartbeat', {}), /Invalid or expired/);
      // Ephemeral planning grant does NOT rehydrate
      assert.throws(() => persistent.call(`Bearer ${gEphemeral.token}`, 'heartbeat', {}), /Invalid or expired/);

      // Sliding TTL must be capped at maxExpiresAt
      fakeNow = beforeRow.max_expires_at + 1;
      assert.throws(() => persistent.call(`Bearer ${g1.token}`, 'heartbeat', {}), /Invalid or expired/);
    } finally {
      Date.now = realNow;
    }
  } finally {
    db.close();
  }

  // --- ManualIntegrationGateway: reopen expired session + compact schema descriptions ---
  const openedTokens: string[] = [];
  const closedTokens: string[] = [];
  const longDesc = 'A'.repeat(220) + ' extra words describing a GitHub tool in excessive detail.';
  const longPropDesc = 'B'.repeat(180) + ' nested property description.';
  const gateway = new ManualIntegrationGateway(
    {
      openGithub: async () => {
        const tok = `gh-tok-${openedTokens.length + 1}`;
        openedTokens.push(tok);
        return tok;
      },
      listTools: () => [
        {
          name: 'github__get_me',
          description: longDesc,
          inputSchema: {
            type: 'object',
            properties: {
              owner: { type: 'string', description: longPropDesc },
            },
            required: ['owner'],
          },
        },
      ],
      callTool: async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }),
      close: async (token) => { closedTokens.push(token); },
      closeAll: async () => undefined,
    },
    async () => 'pat',
  );

  const realNow2 = Date.now;
  let now2 = realNow2();
  Date.now = () => now2;
  try {
    await (async () => {
      const tools1 = await gateway.list({ agentId: 'a', cwd: root, sessionKey: 'sk1', expiresAt: now2 + 1000 });
      assert.equal(openedTokens.length, 1);
      assert.equal(tools1.length, 1);
      assert.equal(tools1[0].name, 'github__get_me');
      assert(String(tools1[0].description).length <= 140);
      const ownerProp = ((tools1[0].inputSchema as any).properties.owner) as { type: string; description: string };
      assert.equal(ownerProp.type, 'string');
      assert(ownerProp.description.length <= 120);
      assert.deepEqual((tools1[0].inputSchema as any).required, ['owner']);

      // Cached session expires, but identity grant was extended via sliding TTL -> reopen cleanly
      now2 += 2000;
      const tools2 = await gateway.list({ agentId: 'a', cwd: root, sessionKey: 'sk1', expiresAt: now2 + 60_000 });
      assert.equal(tools2.length, 1);
      assert.equal(openedTokens.length, 2);
      assert(closedTokens.includes('gh-tok-1'));
    })();
  } finally {
    Date.now = realNow2;
  }

  console.log('Manual coordination authorization passed');
} finally { fs.rmSync(root,{recursive:true,force:true}); }


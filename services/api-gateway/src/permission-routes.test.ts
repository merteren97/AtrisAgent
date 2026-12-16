import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import Database from 'better-sqlite3';
import { migrateDatabase } from '@atris-agent-code/database';
import type { FullAccessConfirmationScope, RuntimeAdapterCapabilities } from '@atris-agent-code/domain';
import type { AuthenticatedRequest } from './auth';
import { ExecutionStore } from './execution-store';
import { installPermissionRoutes } from './permission-routes';

function createTestServer(options?: { authenticatedUserId?: string | null }) {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  migrateDatabase(sqlite as any);
  const executionStore = new ExecutionStore(sqlite);

  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const headerUser = req.headers['x-test-user-id'];
    const resolvedUserId =
      typeof headerUser === 'string' && headerUser.trim()
        ? headerUser.trim()
        : options?.authenticatedUserId === undefined
          ? 'user-1'
          : options.authenticatedUserId;
    if (resolvedUserId) {
      (req as AuthenticatedRequest).atrisAuth = {
        tokenHash: 'hash',
        stale: false,
        session: {
          user: { id: resolvedUserId },
          appAccess: { appId: 'agent', mode: 'PREMIUM', allowed: true, announcement: '', version: 1 },
        },
      };
    }
    next();
  });

  const capabilities: Record<string, RuntimeAdapterCapabilities> = {
    codex: {
      liveSteer: true,
      interactiveApproval: true,
      sessionResume: true,
      reuseWhileAlive: true,
      nativeAttachments: true,
    },
    antigravity: {
      liveSteer: false,
      interactiveApproval: false,
      sessionResume: true,
      reuseWhileAlive: true,
      nativeAttachments: true,
    },
  };

  installPermissionRoutes(app, {
    executionStore,
    getRuntimeCapabilities: () => capabilities,
    platform: 'linux',
  });

  const server = http.createServer(app);
  return {
    sqlite,
    executionStore,
    server,
    async request(path: string, init?: RequestInit) {
      if (!server.listening) {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      }
      const addr = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          ...(init?.headers || {}),
        },
      });
      const json = await res.json().catch(() => null);
      return { status: res.status, json };
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      sqlite.close();
    },
  };
}

function makeConfirmation(overrides: Partial<FullAccessConfirmationScope> = {}): FullAccessConfirmationScope {
  return {
    confirmed: true,
    userId: 'user-1',
    workspaceId: 'ws-1',
    sessionId: 'agent-1',
    runtimeType: 'codex',
    policyRevision: 1,
    scope: 'manual',
    confirmedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

test('GET /api/permissions/preference returns default supervised revision 0 when unpersisted and persists updates', async () => {
  const ctx = createTestServer();
  try {
    const missing = await ctx.request('/api/permissions/preference');
    assert.equal(missing.status, 400);

    const initial = await ctx.request('/api/permissions/preference?scopeKey=manual:agent-1');
    assert.equal(initial.status, 200);
    assert.equal(initial.json.scopeKey, 'manual:agent-1');
    assert.equal(initial.json.requestedMode, 'supervised');
    assert.equal(initial.json.revision, 0);

    const saved = await ctx.request('/api/permissions/preference', {
      method: 'PUT',
      body: JSON.stringify({
        scopeKey: 'manual:agent-1',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'agent-1',
        runtimeType: 'codex',
        role: 'builder',
        requestedMode: 'auto_safe',
      }),
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.preference.requestedMode, 'auto_safe');
    assert.equal(saved.json.preference.revision, 1);
    assert.equal(saved.json.effectivePolicy.effectiveMode, 'auto_safe');

    const loaded = await ctx.request('/api/permissions/preference?scopeKey=manual:agent-1');
    assert.equal(loaded.status, 200);
    assert.equal(loaded.json.requestedMode, 'auto_safe');
    assert.equal(loaded.json.revision, 1);
  } finally {
    await ctx.close();
  }
});

test('PUT /api/permissions/preference enforces scoped full_access confirmation against authenticated user, session, runtime, scope, and revision', async () => {
  const ctx = createTestServer();
  try {
    // Missing confirmation -> 400
    const missingConf = await ctx.request('/api/permissions/preference', {
      method: 'PUT',
      body: JSON.stringify({
        scopeKey: 'manual:agent-1',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'agent-1',
        runtimeType: 'codex',
        requestedMode: 'full_access',
      }),
    });
    assert.equal(missingConf.status, 400);

    // Spoofed userId in confirmation -> 400
    const wrongUser = await ctx.request('/api/permissions/preference', {
      method: 'PUT',
      body: JSON.stringify({
        scopeKey: 'manual:agent-1',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'agent-1',
        runtimeType: 'codex',
        requestedMode: 'full_access',
        fullAccessConfirmation: makeConfirmation({ userId: 'attacker' }),
      }),
    });
    assert.equal(wrongUser.status, 400);

    // Wrong sessionId -> 400
    const wrongSession = await ctx.request('/api/permissions/preference', {
      method: 'PUT',
      body: JSON.stringify({
        scopeKey: 'manual:agent-1',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'agent-1',
        runtimeType: 'codex',
        requestedMode: 'full_access',
        fullAccessConfirmation: makeConfirmation({ sessionId: 'other-agent' }),
      }),
    });
    assert.equal(wrongSession.status, 400);

    // Wrong revision -> 400
    const wrongRevision = await ctx.request('/api/permissions/preference', {
      method: 'PUT',
      body: JSON.stringify({
        scopeKey: 'manual:agent-1',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'agent-1',
        runtimeType: 'codex',
        requestedMode: 'full_access',
        fullAccessConfirmation: makeConfirmation({ policyRevision: 2 }),
      }),
    });
    assert.equal(wrongRevision.status, 400);

    // Valid scoped confirmation for revision 1 -> 200
    const valid = await ctx.request('/api/permissions/preference', {
      method: 'PUT',
      body: JSON.stringify({
        scopeKey: 'manual:agent-1',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'agent-1',
        runtimeType: 'codex',
        role: 'builder',
        requestedMode: 'full_access',
        fullAccessConfirmation: makeConfirmation({ policyRevision: 1 }),
      }),
    });
    assert.equal(valid.status, 200);
    assert.equal(valid.json.preference.revision, 1);
    assert.equal(valid.json.effectivePolicy.effectiveMode, 'full_access');
    assert.equal(valid.json.effectivePolicy.filesystem, 'unrestricted');

    // Replaying revision 1 on next update (which expects revision 2) -> 400
    const replay = await ctx.request('/api/permissions/preference', {
      method: 'PUT',
      body: JSON.stringify({
        scopeKey: 'manual:agent-1',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'agent-1',
        runtimeType: 'codex',
        requestedMode: 'full_access',
        fullAccessConfirmation: makeConfirmation({ policyRevision: 1 }),
      }),
    });
    assert.equal(replay.status, 400);
  } finally {
    await ctx.close();
  }
});

test('PUT /api/permissions/preference rejects full_access when authenticated user identity is missing', async () => {
  const ctx = createTestServer({ authenticatedUserId: null });
  try {
    const res = await ctx.request('/api/permissions/preference', {
      method: 'PUT',
      body: JSON.stringify({
        scopeKey: 'manual:agent-1',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'agent-1',
        runtimeType: 'codex',
        requestedMode: 'full_access',
        fullAccessConfirmation: makeConfirmation(),
      }),
    });
    assert.equal(res.status, 400);
  } finally {
    await ctx.close();
  }
});

test('GET /api/permissions/effective derives userId server-side and returns live effectivePolicy + fingerprint', async () => {
  const ctx = createTestServer();
  try {
    // Save full_access for user-1
    const saved = await ctx.request('/api/permissions/preference', {
      method: 'PUT',
      body: JSON.stringify({
        scopeKey: 'manual:agent-1',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'agent-1',
        runtimeType: 'codex',
        role: 'builder',
        requestedMode: 'full_access',
        fullAccessConfirmation: makeConfirmation({ userId: 'user-1', policyRevision: 1 }),
      }),
    });
    assert.equal(saved.status, 200);

    // Same authenticated user-1 gets verified full_access
    const sameUser = await ctx.request(
      '/api/permissions/effective?runtimeType=codex&role=builder&scopeKey=manual:agent-1&scope=manual&workspaceId=ws-1&sessionId=agent-1',
    );
    assert.equal(sameUser.status, 200);
    assert.equal(sameUser.json.effectivePolicy.effectiveMode, 'full_access');
    assert.ok(sameUser.json.policyFingerprint);

    // Different authenticated user-2 passing ?userId=user-1 in query cannot read or spoof user-1's preference or confirmation
    const spoofed = await ctx.request(
      '/api/permissions/effective?runtimeType=codex&role=builder&scopeKey=manual:agent-1&scope=manual&workspaceId=ws-1&sessionId=agent-1&userId=user-1',
      { headers: { 'x-test-user-id': 'user-2' } },
    );
    assert.equal(spoofed.status, 200);
    assert.equal(spoofed.json.effectivePolicy.effectiveMode, 'supervised');

    const spoofedFullAccess = await ctx.request(
      '/api/permissions/effective?runtimeType=codex&role=builder&scopeKey=manual:agent-1&scope=manual&workspaceId=ws-1&sessionId=agent-1&requestedMode=full_access&userId=user-1',
      { headers: { 'x-test-user-id': 'user-2' } },
    );
    assert.equal(spoofedFullAccess.status, 200);
    assert.equal(spoofedFullAccess.json.effectivePolicy.effectiveMode, 'supervised');
    assert.ok(spoofedFullAccess.json.effectivePolicy.limitations.includes('full_access_confirmation_required'));

    // Antigravity supervised exposes honest limitations
    const agy = await ctx.request(
      '/api/permissions/effective?runtimeType=antigravity&role=builder&requestedMode=supervised',
    );
    assert.equal(agy.status, 200);
    assert.equal(agy.json.effectivePolicy.enforcement, 'limited');
    assert.ok(agy.json.effectivePolicy.limitations.includes('antigravity_headless_no_interactive_approval'));
  } finally {
    await ctx.close();
  }
});

test('Permission preferences isolate storage and retrieval across Hub users and reject unauthenticated GET', async () => {
  const unauthCtx = createTestServer({ authenticatedUserId: null });
  try {
    const unauthGet = await unauthCtx.request('/api/permissions/preference?scopeKey=manual:agent-1');
    assert.equal(unauthGet.status, 401);
  } finally {
    await unauthCtx.close();
  }

  const ctx = createTestServer();
  try {
    const user1Put = await ctx.request('/api/permissions/preference', {
      method: 'PUT',
      headers: { 'x-test-user-id': 'hub-user-1' },
      body: JSON.stringify({
        scopeKey: 'manual:shared-agent',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'shared-agent',
        runtimeType: 'codex',
        role: 'builder',
        requestedMode: 'full_access',
        fullAccessConfirmation: makeConfirmation({
          userId: 'hub-user-1',
          sessionId: 'shared-agent',
          policyRevision: 1,
        }),
      }),
    });
    assert.equal(user1Put.status, 200);
    assert.equal(user1Put.json.preference.requestedMode, 'full_access');

    // User 2 cannot read User 1's preference or confirmation metadata
    const user2Get = await ctx.request('/api/permissions/preference?scopeKey=manual:shared-agent', {
      headers: { 'x-test-user-id': 'hub-user-2' },
    });
    assert.equal(user2Get.status, 200);
    assert.equal(user2Get.json.requestedMode, 'supervised');
    assert.equal(user2Get.json.fullAccessConfirmation, null);
    assert.equal(user2Get.json.revision, 0);

    // User 2 saving their own preference does NOT overwrite User 1's preference
    const user2Put = await ctx.request('/api/permissions/preference', {
      method: 'PUT',
      headers: { 'x-test-user-id': 'hub-user-2' },
      body: JSON.stringify({
        scopeKey: 'manual:shared-agent',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'shared-agent',
        runtimeType: 'codex',
        role: 'builder',
        requestedMode: 'read_only',
      }),
    });
    assert.equal(user2Put.status, 200);
    assert.equal(user2Put.json.preference.revision, 1);

    const user1Get = await ctx.request('/api/permissions/preference?scopeKey=manual:shared-agent', {
      headers: { 'x-test-user-id': 'hub-user-1' },
    });
    assert.equal(user1Get.status, 200);
    assert.equal(user1Get.json.requestedMode, 'full_access');
    assert.equal(user1Get.json.fullAccessConfirmation?.userId, 'hub-user-1');
    assert.equal(user1Get.json.revision, 1);
  } finally {
    await ctx.close();
  }
});

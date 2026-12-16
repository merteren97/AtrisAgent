import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '@/lib/api-client';
import { translate } from '@/stores/language-store';
import {
  ExecutionModeControl,
  UnifiedWorkspaceBar,
  formatCoordinatorSummary,
  requestExecutionHandoff,
} from './UnifiedWorkspaceBar';

test('UnifiedWorkspaceBar keeps settings in Direct and avoids duplicate Orchestrator controls', () => {
  const directHtml = renderToStaticMarkup(
    createElement(UnifiedWorkspaceBar, {
      mode: 'direct',
      onModeChange: () => {},
      canHandoff: true,
      onHandoff: () => {},
      coordinatorLabel: 'Codex · GPT-5.3 Codex (high)',
      isolated: false,
      permissionProps: {
        scopeKey: 'manual:agent-1',
        scopeType: 'manual_agent',
        runtimeType: 'codex',
        role: 'builder',
        scope: 'manual',
        initialMode: 'supervised',
      },
    }),
  );

  assert.match(directHtml, /data-control-group="mode"/);
  assert.match(directHtml, /data-control-group="team-routes"/);
  assert.match(directHtml, /data-control-group="permissions-isolation"/);
  assert.match(directHtml, /role="tablist"/);
  assert.match(directHtml, /Direct/);
  assert.match(directHtml, /Orchestrator/);
  assert.match(directHtml, /Hand off to Orchestrator/);
  assert.match(directHtml, /Codex · GPT-5\.3 Codex \(high\)/);
  assert.match(directHtml, /Team Defaults/);
  assert.match(directHtml, /Workspace/);
  assert.match(directHtml, /Supervised/);

  const orchestratorHtml = renderToStaticMarkup(
    createElement(UnifiedWorkspaceBar, {
      mode: 'orchestrator',
      onModeChange: () => {},
      canHandoff: true,
      onHandoff: () => {},
      coordinatorLabel: 'Claude Code · Claude Sonnet 4.6 (medium)',
      layoutPreset: 'split',
      onLayoutPresetChange: () => {},
      layoutMissionActive: true,
      isolated: true,
      activeWorkersCount: 3,
      missionStatus: 'running',
      permissionProps: {
        scopeKey: 'mission:m-1',
        scopeType: 'mission',
        runtimeType: 'claude_code',
        role: 'builder',
        scope: 'orchestrator',
        isolated: true,
        initialMode: 'auto_safe',
      },
    }),
  );

  assert.match(orchestratorHtml, /data-control-group="mode"/);
  assert.doesNotMatch(orchestratorHtml, /data-control-group="team-routes"/);
  assert.match(orchestratorHtml, /data-control-group="permissions-isolation"/);
  assert.match(orchestratorHtml, /Open in Direct/);
  assert.match(orchestratorHtml, /Chat/);
  assert.match(orchestratorHtml, /Split/);
  assert.match(orchestratorHtml, /Canvas/);
  assert.doesNotMatch(orchestratorHtml, /Claude Code · Claude Sonnet 4\.6 \(medium\)/);
  assert.doesNotMatch(orchestratorHtml, /Team Defaults/);
  assert.doesNotMatch(orchestratorHtml, /Isolated worktree/);
  assert.match(orchestratorHtml, /3 active/);
  assert.match(orchestratorHtml, /running/);
  assert.doesNotMatch(orchestratorHtml, /Auto-safe/);
});

test('UnifiedWorkspaceBar enforces Tailwind v4 semantic tokens without hardcoded amber, emerald, or zinc classes', () => {
  const html = renderToStaticMarkup(
    createElement(UnifiedWorkspaceBar, {
      mode: 'orchestrator',
      onModeChange: () => {},
      canHandoff: true,
      onHandoff: () => {},
      coordinatorLabel: 'Codex · GPT-5.3 Codex (high)',
      isV4Thread: true,
      isolated: true,
      activeWorkersCount: 2,
      missionStatus: 'waiting_for_approval',
      pendingApprovalsCount: 2,
      onJumpToApproval: () => {},
      permissionProps: {
        scopeKey: 'mission:m-semantic',
        scopeType: 'mission',
        runtimeType: 'codex',
        role: 'builder',
        scope: 'orchestrator',
        isolated: true,
        initialMode: 'supervised',
      },
    }),
  );

  assert.doesNotMatch(html, /\b(amber|emerald|zinc)-/);
  assert.match(html, /border-warning\/40/);
  assert.match(html, /bg-warning\/10/);
  assert.match(html, /text-warning/);
});

test('UnifiedWorkspaceBar renders Pending Approval and Live v4 badges when active', () => {
  const singularHtml = renderToStaticMarkup(
    createElement(UnifiedWorkspaceBar, {
      mode: 'orchestrator',
      onModeChange: () => {},
      coordinatorLabel: 'Auto',
      isV4Thread: true,
      pendingApprovalsCount: 1,
      onJumpToApproval: () => {},
    }),
  );

  assert.match(singularHtml, /1 Pending Approval/);
  assert.match(singularHtml, /Live v4/);

  const pluralHtml = renderToStaticMarkup(
    createElement(UnifiedWorkspaceBar, {
      mode: 'orchestrator',
      onModeChange: () => {},
      coordinatorLabel: 'Auto',
      isV4Thread: false,
      pendingApprovalsCount: 3,
      onJumpToApproval: () => {},
    }),
  );

  assert.match(pluralHtml, /3 Pending Approvals/);
  assert.doesNotMatch(pluralHtml, /Live v4/);
});

test('ExecutionModeControl renders handingOff state and Turkish translations resolve cleanly', () => {
  const handingOffHtml = renderToStaticMarkup(
    createElement(ExecutionModeControl, {
      mode: 'direct',
      onModeChange: () => {},
      canHandoff: true,
      handingOff: true,
      onHandoff: () => {},
    }),
  );
  assert.match(handingOffHtml, /Handing off…/);

  assert.equal(translate('tr', 'Direct'), 'Doğrudan');
  assert.equal(translate('tr', 'Orchestrator'), 'Orkestratör');
  assert.equal(translate('tr', 'Hand off to Orchestrator'), 'Orkestratöre devret');
  assert.equal(translate('tr', 'Open in Direct'), 'Doğrudan modda aç');
  assert.equal(translate('tr', 'Handing off…'), 'Devrediliyor…');
  assert.equal(translate('tr', 'Team Defaults'), 'Ekip Varsayılanları');
  assert.equal(translate('tr', 'Isolated worktree'), 'Yalıtılmış çalışma ağacı');
  assert.equal(translate('tr', 'Workspace'), 'Çalışma alanı');
  assert.equal(translate('tr', 'Live v4'), 'Canlı v4');
  assert.equal(translate('tr', 'Workspace mode'), 'Çalışma alanı modu');
  assert.equal(translate('tr', '{count} Pending Approval', { count: 1 }), '1 Bekleyen Onay');
  assert.equal(
    formatCoordinatorSummary({
      runtimeType: 'codex',
      model: 'GPT-5.3 Codex',
      reasoning: 'xhigh',
      t: (key) => translate('tr', key),
    }),
    'Codex · GPT-5.3 Codex (Çok yüksek)',
  );
});

test('requestExecutionHandoff serializes gateway contract, parses nested handoff responses in both directions, and isolates fallback to 404/501', async () => {
  const calls: Array<{ pathname: string; payload: Record<string, unknown> }> = [];
  const stableKey = '11111111-2222-4333-8444-555555555555';

  // 1. Direct -> Orchestrator with actual gateway nested { thread, handoff } response
  const toOrchestratorResult = await requestExecutionHandoff(
    {
      fromMode: 'direct',
      toMode: 'orchestrator',
      workspaceId: 'ws-1',
      conversationId: 'conv-1',
      agentId: 'agent-1',
      idempotencyKey: stableKey,
      summary: 'Continue task in orchestrator',
      runtimeType: 'codex',
      catalogId: 'codex:gpt-5.3',
    },
    async (pathname, payload) => {
      calls.push({ pathname, payload });
      return {
        ok: true,
        thread: {
          id: 'exec-thread-1',
          workspaceId: 'ws-1',
          missionId: 'mission-42',
          manualConversationId: null,
          mode: 'orchestrator',
        },
        handoff: {
          id: 'handoff-1',
          fromMode: 'direct',
          toMode: 'orchestrator',
          sourceId: 'agent-1',
          missionId: 'mission-42',
          manualConversationId: null,
        },
      };
    },
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/execution/handoff');
  assert.deepEqual(calls[0].payload, {
    workspaceId: 'ws-1',
    fromMode: 'direct',
    toMode: 'orchestrator',
    sourceId: 'agent-1',
    idempotencyKey: stableKey,
    summary: 'Continue task in orchestrator',
    runtimeType: 'codex',
    catalogId: 'codex:gpt-5.3',
  });
  assert.equal(toOrchestratorResult.ok, true);
  assert.equal(toOrchestratorResult.fallback, false);
  assert.equal(toOrchestratorResult.targetMode, 'orchestrator');
  assert.equal(toOrchestratorResult.missionId, 'mission-42');
  assert.equal(toOrchestratorResult.threadId, 'handoff-1');

  // 2. Orchestrator -> Direct with actual gateway nested { thread, handoff } response and auto-generated UUID idempotencyKey
  const toDirectResult = await requestExecutionHandoff(
    {
      fromMode: 'orchestrator',
      toMode: 'direct',
      workspaceId: 'ws-1',
      missionId: 'mission-42',
    },
    async (pathname, payload) => {
      calls.push({ pathname, payload });
      return {
        ok: true,
        thread: {
          id: 'exec-thread-2',
          workspaceId: 'ws-1',
          missionId: null,
          manualConversationId: 'conv-handoff-9',
          mode: 'direct',
        },
        handoff: {
          fromMode: 'orchestrator',
          toMode: 'direct',
          sourceId: 'mission-42',
          missionId: null,
          manualConversationId: 'conv-handoff-9',
          agentId: 'agent-handoff-9',
        },
      };
    },
  );

  assert.equal(calls[1].payload.sourceId, 'mission-42');
  assert.equal(calls[1].payload.workspaceId, 'ws-1');
  assert.equal(calls[1].payload.fromMode, 'orchestrator');
  assert.equal(calls[1].payload.toMode, 'direct');
  assert.match(String(calls[1].payload.idempotencyKey), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(toDirectResult.ok, true);
  assert.equal(toDirectResult.fallback, false);
  assert.equal(toDirectResult.targetMode, 'direct');
  assert.equal(toDirectResult.threadId, 'exec-thread-2');
  assert.equal(toDirectResult.conversationId, 'conv-handoff-9');
  assert.equal(toDirectResult.agentId, 'agent-handoff-9');

  // 3. Top-level response shape remains supported
  const topLevelResult = await requestExecutionHandoff(
    {
      fromMode: 'direct',
      toMode: 'orchestrator',
      workspaceId: 'ws-1',
      conversationId: 'conv-top',
    },
    async () => ({
      threadId: 'thread-top',
      missionId: 'mission-top',
    }),
  );
  assert.equal(topLevelResult.ok, true);
  assert.equal(topLevelResult.threadId, 'thread-top');
  assert.equal(topLevelResult.missionId, 'mission-top');

  // 4. Explicit 404 and 501 unsupported endpoints gracefully fall back
  for (const status of [404, 501]) {
    const unsupportedResult = await requestExecutionHandoff(
      {
        fromMode: 'orchestrator',
        toMode: 'direct',
        workspaceId: 'ws-1',
        missionId: 'mission-42',
      },
      async () => {
        throw new ApiError('Route not supported', status);
      },
    );
    assert.equal(unsupportedResult.ok, true);
    assert.equal(unsupportedResult.fallback, true);
    assert.equal(unsupportedResult.uncertain, false);
    assert.equal(unsupportedResult.targetMode, 'direct');
  }

  // 5. HTTP 5xx and network/timeout errors must return ok: false, uncertain: true (NEVER fallback: true)
  for (const err of [
    new ApiError('Internal server error', 500),
    new ApiError('Bad gateway', 502),
    new ApiError('Service unavailable', 503),
    new TypeError('Failed to fetch'),
  ]) {
    const uncertainResult = await requestExecutionHandoff(
      {
        fromMode: 'direct',
        toMode: 'orchestrator',
        workspaceId: 'ws-1',
        conversationId: 'conv-1',
      },
      async () => {
        throw err;
      },
    );
    assert.equal(uncertainResult.ok, false);
    assert.equal(uncertainResult.fallback, false);
    assert.equal(uncertainResult.uncertain, true);
    assert.equal(uncertainResult.targetMode, 'orchestrator');
    assert.ok(uncertainResult.error);
  }

  // 6. Explicit 400 error returns ok: false, uncertain: false without throwing unhandled error
  const badRequestResult = await requestExecutionHandoff(
    {
      fromMode: 'direct',
      toMode: 'orchestrator',
      workspaceId: 'ws-1',
      conversationId: 'conv-1',
    },
    async () => {
      throw new ApiError('Invalid handoff state', 400);
    },
  );
  assert.equal(badRequestResult.ok, false);
  assert.equal(badRequestResult.fallback, false);
  assert.equal(badRequestResult.uncertain, false);
  assert.equal(badRequestResult.error, 'Invalid handoff state');

  // 7. Missing sourceId fails client-side before posting
  const missingSourceResult = await requestExecutionHandoff(
    {
      fromMode: 'direct',
      toMode: 'orchestrator',
      workspaceId: 'ws-1',
    },
    async () => {
      throw new Error('Should not post without sourceId');
    },
  );
  assert.equal(missingSourceResult.ok, false);
  assert.equal(missingSourceResult.fallback, false);
  assert.equal(missingSourceResult.uncertain, false);
  assert.match(missingSourceResult.error || '', /sourceId/);
});

test('UnifiedWorkspaceBar shows coordinator role without duplicating the composer permission picker and renders uncertain handoff errors', () => {
  const v4Html = renderToStaticMarkup(
    createElement(UnifiedWorkspaceBar, {
      mode: 'orchestrator',
      onModeChange: () => {},
      coordinatorLabel: 'Codex · GPT-5.3 Codex (high)',
      isV4Thread: true,
      handoffError: 'Gateway timed out',
      handoffUncertain: true,
      permissionProps: {
        scopeKey: 'mission:m-v4',
        scopeType: 'mission',
        runtimeType: 'codex',
        role: 'builder',
        scope: 'orchestrator',
        initialMode: 'auto_safe',
      },
    }),
  );

  assert.match(v4Html, /Coordinator: Read-only/);
  assert.doesNotMatch(v4Html, /Permission mode:/);
  assert.match(v4Html, /data-handoff-uncertain="true"/);
  assert.match(v4Html, /Handoff status is uncertain/);
  assert.match(v4Html, /text-warning/);
  assert.doesNotMatch(v4Html, /\b(amber|emerald|zinc)-/);
});

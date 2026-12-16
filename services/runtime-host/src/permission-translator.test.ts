import assert from 'node:assert/strict';
import type { FullAccessConfirmationScope, RuntimeType, UnifiedPermissionMode } from '@atris-agent-code/domain';
import {
  getRuntimeApprovalCapabilities,
  translatePermissionForRuntime,
} from './permission-translator';

function makeConfirmation(
  overrides: Partial<FullAccessConfirmationScope> = {},
): FullAccessConfirmationScope {
  return {
    confirmed: true,
    userId: 'user-1',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    runtimeType: 'codex',
    policyRevision: 1,
    scope: 'manual',
    confirmedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

// 1. Approval capabilities matrix per runtime & transport
{
  for (const transport of ['app-server', 'persistent-rpc'] as const) {
    assert.deepEqual(getRuntimeApprovalCapabilities('codex', transport), {
      emitsRequests: true,
      supportsDecision: true,
      supportsCancellation: true,
      supportsPendingReconciliation: true,
      supportsRemoteDecision: true,
    });
  }
  for (const transport of ['exec', 'resumable-process', '', '   ', 'unknown', undefined] as const) {
    assert.deepEqual(getRuntimeApprovalCapabilities('codex', transport), {
      emitsRequests: false,
      supportsDecision: false,
      supportsCancellation: false,
      supportsPendingReconciliation: false,
      supportsRemoteDecision: false,
    });
  }
  for (const transport of ['http-session', 'serve'] as const) {
    assert.deepEqual(getRuntimeApprovalCapabilities('opencode', transport), {
      emitsRequests: true,
      supportsDecision: true,
      supportsCancellation: true,
      supportsPendingReconciliation: true,
      supportsRemoteDecision: true,
    });
  }
  for (const transport of ['exec', 'app-server', '', '   ', 'unknown', undefined] as const) {
    assert.deepEqual(getRuntimeApprovalCapabilities('opencode', transport), {
      emitsRequests: false,
      supportsDecision: false,
      supportsCancellation: false,
      supportsPendingReconciliation: false,
      supportsRemoteDecision: false,
    });
  }
  for (const runtime of ['antigravity', 'claude_code', 'openai_compatible'] as const) {
    assert.deepEqual(getRuntimeApprovalCapabilities(runtime), {
      emitsRequests: false,
      supportsDecision: false,
      supportsCancellation: false,
      supportsPendingReconciliation: false,
      supportsRemoteDecision: false,
    });
  }

  // translatePermissionForRuntime also fails closed when transport is missing/unknown
  assert.equal(
    translatePermissionForRuntime({ runtimeType: 'codex', role: 'builder', permissionMode: 'supervised' })
      .effectivePolicy.approvalCapabilities.supportsDecision,
    false,
  );
  assert.equal(
    translatePermissionForRuntime({ runtimeType: 'opencode', role: 'builder', permissionMode: 'supervised' })
      .effectivePolicy.approvalCapabilities.supportsDecision,
    false,
  );
  assert.equal(
    translatePermissionForRuntime({ runtimeType: 'opencode', transport: 'unknown', role: 'builder', permissionMode: 'supervised' })
      .effectivePolicy.approvalCapabilities.supportsDecision,
    false,
  );
}

// 2. SEC-01: Read-only & unknown roles stay clamped across all 4 CLIs even when full_access is requested
{
  const runtimes: RuntimeType[] = ['codex', 'antigravity', 'claude_code', 'opencode'];
  const readOnlyRoles = ['orchestrator', 'reviewer', 'researcher', 'qa', 'unknown-role', undefined];
  for (const runtimeType of runtimes) {
    for (const role of readOnlyRoles) {
      const translated = translatePermissionForRuntime({
        runtimeType,
        role,
        permissionMode: 'full_access',
        accessMode: 'workspace-write',
        userId: 'user-1',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
        policyRevision: 1,
        executionScope: 'manual',
        fullAccessConfirmation: makeConfirmation({ runtimeType }),
        capabilities: { supportsDangerouslySkipPermissions: true, supportsAutoMode: true, supportsClaudeAutoMode: true },
      });
      assert.equal(translated.effectivePolicy.requestedMode, 'full_access');
      assert.equal(translated.effectivePolicy.effectiveMode, 'read_only');
      assert.equal(translated.effectivePolicy.filesystem, 'read-only');
      assert.ok(translated.effectivePolicy.limitations.includes('read_only_role_ceiling'));

      if (runtimeType === 'codex') {
        assert.equal(translated.codex?.sandbox, 'read-only');
        assert.equal(translated.codex?.approvalPolicy, 'on-request');
        assert.equal(translated.codex?.approvalsReviewer, 'user');
      } else if (runtimeType === 'antigravity') {
        assert.deepEqual(translated.antigravity?.cliArgs, ['--sandbox', '--mode', 'plan']);
      } else if (runtimeType === 'claude_code') {
        assert.equal(translated.claudeCode?.permissionMode, 'plan');
        assert.ok(!translated.claudeCode?.allowedTools.includes('Edit'));
        assert.ok(!translated.claudeCode?.allowedTools.includes('Write'));
      } else if (runtimeType === 'opencode') {
        assert.equal(translated.openCode?.agent, 'plan');
        assert.equal(translated.openCode?.configPermission.edit, 'deny');
        assert.equal(translated.openCode?.configPermission.bash, 'deny');
      }
    }
  }
}

// 3. SEC-03: full_access without valid scoped confirmation clamps down to supervised & never emits unrestricted flags
{
  const runtimes: RuntimeType[] = ['codex', 'antigravity', 'claude_code', 'opencode'];
  for (const runtimeType of runtimes) {
    const missingConf = translatePermissionForRuntime({
      runtimeType,
      role: 'builder',
      permissionMode: 'full_access',
      userId: 'user-1',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      policyRevision: 1,
      capabilities: { supportsDangerouslySkipPermissions: true },
    });
    assert.equal(missingConf.effectivePolicy.requestedMode, 'full_access');
    assert.equal(missingConf.effectivePolicy.effectiveMode, 'supervised');
    assert.ok(missingConf.effectivePolicy.limitations.includes('full_access_confirmation_required'));

    const wrongSessionConf = translatePermissionForRuntime({
      runtimeType,
      role: 'builder',
      permissionMode: 'full_access',
      userId: 'user-1',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      policyRevision: 1,
      executionScope: 'manual',
      fullAccessConfirmation: makeConfirmation({ runtimeType, sessionId: 'other-session' }),
      capabilities: { supportsDangerouslySkipPermissions: true },
    });
    assert.equal(wrongSessionConf.effectivePolicy.effectiveMode, 'supervised');
    assert.ok(wrongSessionConf.effectivePolicy.limitations.includes('full_access_confirmation_required'));

    // P1-01: Missing or empty independent server-authoritative scope fields must NEVER self-validate from fullAccessConfirmation
    const selfValidationCases: Array<{ label: string; overrides: Record<string, unknown> }> = [
      { label: 'missing userId', overrides: { userId: undefined } },
      { label: 'empty userId', overrides: { userId: '   ' } },
      { label: 'missing workspaceId', overrides: { workspaceId: undefined } },
      { label: 'empty workspaceId', overrides: { workspaceId: '' } },
      { label: 'missing workspaceId even with planningScope', overrides: { workspaceId: undefined, planningScope: { workspaceId: 'ws-1', planId: 'p-1', mode: 'planning_only' } } },
      { label: 'missing sessionId', overrides: { sessionId: undefined } },
      { label: 'missing policyRevision', overrides: { policyRevision: undefined } },
      { label: 'missing executionScope', overrides: { executionScope: undefined } },
      { label: 'mismatched executionScope', overrides: { executionScope: 'orchestrator' } },
    ];
    for (const testCase of selfValidationCases) {
      const clamped = translatePermissionForRuntime({
        runtimeType,
        role: 'builder',
        permissionMode: 'full_access',
        userId: 'user-1',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
        policyRevision: 1,
        executionScope: 'manual',
        fullAccessConfirmation: makeConfirmation({ runtimeType }),
        capabilities: { supportsDangerouslySkipPermissions: true },
        ...testCase.overrides,
      });
      assert.equal(
        clamped.effectivePolicy.effectiveMode,
        'supervised',
        `${runtimeType}: ${testCase.label} must clamp full_access to supervised`,
      );
      assert.ok(
        clamped.effectivePolicy.limitations.includes('full_access_confirmation_required'),
        `${runtimeType}: ${testCase.label} must emit full_access_confirmation_required`,
      );
    }

    const childWorkerConf = translatePermissionForRuntime({
      runtimeType,
      role: 'builder',
      permissionMode: 'full_access',
      userId: 'user-1',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      policyRevision: 1,
      executionScope: 'manual',
      isChildWorker: true,
      fullAccessConfirmation: makeConfirmation({ runtimeType }),
      capabilities: { supportsDangerouslySkipPermissions: true },
    });
    assert.equal(childWorkerConf.effectivePolicy.effectiveMode, 'supervised');
    assert.ok(childWorkerConf.effectivePolicy.limitations.includes('full_access_child_worker_blocked'));

    if (runtimeType === 'codex') {
      assert.notEqual(missingConf.codex?.sandbox, 'danger-full-access');
    } else if (runtimeType === 'antigravity') {
      assert.equal(missingConf.antigravity?.dangerouslySkipPermissions, false);
      assert.ok(!missingConf.antigravity?.cliArgs.includes('--dangerously-skip-permissions'));
    } else if (runtimeType === 'claude_code') {
      assert.notEqual(missingConf.claudeCode?.permissionMode, 'bypassPermissions');
    } else if (runtimeType === 'opencode') {
      assert.notEqual(missingConf.openCode?.configPermission.bash, 'allow');
    }
  }
}

// 4. Codex mode matrix & transport honesty
{
  const readOnly = translatePermissionForRuntime({ runtimeType: 'codex', role: 'builder', permissionMode: 'read_only' });
  assert.equal(readOnly.codex?.sandbox, 'read-only');
  assert.equal(readOnly.codex?.approvalPolicy, 'on-request');
  assert.equal(readOnly.codex?.approvalsReviewer, 'user');

  const supervisedApp = translatePermissionForRuntime({ runtimeType: 'codex', transport: 'app-server', role: 'builder', permissionMode: 'supervised' });
  assert.equal(supervisedApp.codex?.sandbox, 'workspace-write');
  assert.equal(supervisedApp.codex?.approvalPolicy, 'on-request');
  assert.equal(supervisedApp.codex?.approvalsReviewer, 'user');
  assert.equal(supervisedApp.effectivePolicy.enforcement, 'verified');
  assert.equal(supervisedApp.effectivePolicy.approvalCapabilities.supportsDecision, true);

  const supervisedExec = translatePermissionForRuntime({ runtimeType: 'codex', transport: 'exec', role: 'builder', permissionMode: 'supervised' });
  assert.equal(supervisedExec.effectivePolicy.enforcement, 'limited');
  assert.equal(supervisedExec.effectivePolicy.approvalCapabilities.supportsDecision, false);
  assert.ok(supervisedExec.effectivePolicy.limitations.includes('codex_exec_no_interactive_approval_callback'));

  const autoSafe = translatePermissionForRuntime({ runtimeType: 'codex', role: 'builder', permissionMode: 'auto_safe' });
  assert.equal(autoSafe.codex?.sandbox, 'workspace-write');
  assert.equal(autoSafe.codex?.approvalPolicy, 'on-request');
  assert.equal(autoSafe.codex?.approvalsReviewer, 'auto_review');
  assert.equal(autoSafe.effectivePolicy.approvalOwner, 'provider');

  const fullAccess = translatePermissionForRuntime({
    runtimeType: 'codex',
    role: 'builder',
    permissionMode: 'full_access',
    userId: 'user-1',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    policyRevision: 1,
    executionScope: 'manual',
    fullAccessConfirmation: makeConfirmation({ runtimeType: 'codex' }),
  });
  assert.equal(fullAccess.effectivePolicy.effectiveMode, 'full_access');
  assert.equal(fullAccess.codex?.sandbox, 'danger-full-access');
  assert.equal(fullAccess.codex?.approvalPolicy, 'never');

  // Legacy planningControls.codexPermissionMode === 'full-access' must NOT bypass confirmation
  const legacyCodexUnconfirmed = translatePermissionForRuntime({
    runtimeType: 'codex',
    role: 'builder',
    accessMode: 'workspace-write',
    planningControls: { codexPermissionMode: 'full-access' },
  });
  assert.equal(legacyCodexUnconfirmed.effectivePolicy.requestedMode, 'full_access');
  assert.equal(legacyCodexUnconfirmed.effectivePolicy.effectiveMode, 'supervised');
  assert.equal(legacyCodexUnconfirmed.codex?.sandbox, 'workspace-write');
  assert.equal(legacyCodexUnconfirmed.codex?.approvalPolicy, 'on-request');
  assert.ok(legacyCodexUnconfirmed.effectivePolicy.limitations.includes('full_access_confirmation_required'));

  const legacyCodexConfirmed = translatePermissionForRuntime({
    runtimeType: 'codex',
    role: 'builder',
    accessMode: 'workspace-write',
    planningControls: { codexPermissionMode: 'full-access' },
    userId: 'user-1',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    policyRevision: 1,
    executionScope: 'planning',
    fullAccessConfirmation: makeConfirmation({ runtimeType: 'codex', scope: 'planning' }),
  });
  assert.equal(legacyCodexConfirmed.effectivePolicy.effectiveMode, 'full_access');
  assert.equal(legacyCodexConfirmed.codex?.sandbox, 'danger-full-access');
}

// 5. Antigravity mode matrix, probe-gating, and Win32 / headless limitations
{
  const supervisedWin32 = translatePermissionForRuntime({
    runtimeType: 'antigravity',
    role: 'builder',
    permissionMode: 'supervised',
    platform: 'win32',
  });
  assert.deepEqual(supervisedWin32.antigravity?.cliArgs, ['--sandbox', '--mode', 'accept-edits']);
  assert.equal(supervisedWin32.effectivePolicy.enforcement, 'limited');
  assert.equal(supervisedWin32.effectivePolicy.approvalCapabilities.supportsDecision, false);
  assert.ok(supervisedWin32.effectivePolicy.limitations.includes('antigravity_headless_no_interactive_approval'));
  assert.ok(supervisedWin32.effectivePolicy.limitations.includes('win32_sandbox_isolation_unverified'));

  const autoWithoutProbe = translatePermissionForRuntime({
    runtimeType: 'antigravity',
    role: 'builder',
    permissionMode: 'auto_safe',
    platform: 'linux',
    capabilities: { supportsAutoMode: false },
  });
  assert.equal(autoWithoutProbe.effectivePolicy.effectiveMode, 'auto_safe');
  assert.equal(autoWithoutProbe.effectivePolicy.enforcement, 'limited');
  assert.deepEqual(autoWithoutProbe.antigravity?.cliArgs, ['--sandbox', '--mode', 'accept-edits']);
  assert.ok(autoWithoutProbe.effectivePolicy.limitations.includes('antigravity_auto_mode_unsupported_fallback_accept_edits'));

  const autoWithProbe = translatePermissionForRuntime({
    runtimeType: 'antigravity',
    role: 'builder',
    permissionMode: 'auto_safe',
    platform: 'linux',
    capabilities: { supportsAutoMode: true },
  });
  assert.equal(autoWithProbe.effectivePolicy.enforcement, 'verified');
  assert.deepEqual(autoWithProbe.antigravity?.cliArgs, ['--sandbox', '--mode', 'auto']);

  const fullWithoutProbe = translatePermissionForRuntime({
    runtimeType: 'antigravity',
    role: 'builder',
    permissionMode: 'full_access',
    userId: 'user-1',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    policyRevision: 1,
    executionScope: 'manual',
    fullAccessConfirmation: makeConfirmation({ runtimeType: 'antigravity' }),
    capabilities: { supportsDangerouslySkipPermissions: false },
  });
  assert.equal(fullWithoutProbe.effectivePolicy.effectiveMode, 'supervised');
  assert.deepEqual(fullWithoutProbe.antigravity?.cliArgs, ['--sandbox', '--mode', 'accept-edits']);
  assert.ok(fullWithoutProbe.effectivePolicy.limitations.includes('antigravity_dangerously_skip_permissions_unsupported'));

  const fullWithProbe = translatePermissionForRuntime({
    runtimeType: 'antigravity',
    role: 'builder',
    permissionMode: 'full_access',
    userId: 'user-1',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    policyRevision: 1,
    executionScope: 'manual',
    fullAccessConfirmation: makeConfirmation({ runtimeType: 'antigravity' }),
    capabilities: { supportsDangerouslySkipPermissions: true },
  });
  assert.equal(fullWithProbe.effectivePolicy.effectiveMode, 'full_access');
  assert.deepEqual(fullWithProbe.antigravity?.cliArgs, ['--dangerously-skip-permissions']);
}

// 6. Claude Code mode matrix: never emits 'default', enforces worktree check for acceptEdits in supervised
{
  const modes: UnifiedPermissionMode[] = ['read_only', 'supervised', 'auto_safe', 'full_access'];
  for (const mode of modes) {
    const res = translatePermissionForRuntime({
      runtimeType: 'claude_code',
      role: 'builder',
      permissionMode: mode,
      userId: 'user-1',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      policyRevision: 1,
      executionScope: 'manual',
      fullAccessConfirmation: makeConfirmation({ runtimeType: 'claude_code' }),
    });
    assert.notEqual(res.claudeCode?.permissionMode as string, 'default');
    assert.equal(res.effectivePolicy.approvalCapabilities.supportsDecision, false);
  }

  const supervisedShared = translatePermissionForRuntime({
    runtimeType: 'claude_code',
    role: 'builder',
    permissionMode: 'supervised',
    isolated: false,
  });
  assert.equal(supervisedShared.claudeCode?.permissionMode, 'dontAsk');
  assert.equal(supervisedShared.effectivePolicy.enforcement, 'limited');
  assert.ok(supervisedShared.effectivePolicy.limitations.includes('claude_headless_dont_ask_fail_closed'));

  const supervisedWorktree = translatePermissionForRuntime({
    runtimeType: 'claude_code',
    role: 'builder',
    permissionMode: 'supervised',
    isolated: true,
    worktreePath: '/tmp/wt-1',
  });
  assert.equal(supervisedWorktree.claudeCode?.permissionMode, 'acceptEdits');
  assert.equal(supervisedWorktree.effectivePolicy.enforcement, 'limited');
  assert.ok(supervisedWorktree.effectivePolicy.limitations.includes('claude_headless_no_permission_prompt_callback'));

  const autoSafeProbed = translatePermissionForRuntime({
    runtimeType: 'claude_code',
    role: 'builder',
    permissionMode: 'auto_safe',
    capabilities: { supportsClaudeAutoMode: true },
  });
  assert.equal(autoSafeProbed.claudeCode?.permissionMode, 'auto');
  assert.ok(autoSafeProbed.claudeCode?.allowedTools.includes('Edit'));

  const fullConfirmed = translatePermissionForRuntime({
    runtimeType: 'claude_code',
    role: 'builder',
    permissionMode: 'full_access',
    userId: 'user-1',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    policyRevision: 1,
    executionScope: 'manual',
    fullAccessConfirmation: makeConfirmation({ runtimeType: 'claude_code' }),
  });
  assert.equal(fullConfirmed.claudeCode?.permissionMode, 'bypassPermissions');
}

// 7. OpenCode ordered permission rules (allow first, deny last) & deterministic policyFingerprint isolation
{
  const readOnly = translatePermissionForRuntime({ runtimeType: 'opencode', transport: 'http-session', role: 'reviewer', permissionMode: 'read_only' });
  const supervised = translatePermissionForRuntime({ runtimeType: 'opencode', transport: 'http-session', role: 'builder', permissionMode: 'supervised' });
  const autoSafe = translatePermissionForRuntime({ runtimeType: 'opencode', transport: 'http-session', role: 'builder', permissionMode: 'auto_safe' });
  const autoSafeDup = translatePermissionForRuntime({ runtimeType: 'opencode', transport: 'http-session', role: 'builder', permissionMode: 'auto_safe' });
  const fullAccess = translatePermissionForRuntime({
    runtimeType: 'opencode',
    transport: 'http-session',
    role: 'builder',
    permissionMode: 'full_access',
    userId: 'user-1',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    policyRevision: 1,
    executionScope: 'manual',
    fullAccessConfirmation: makeConfirmation({ runtimeType: 'opencode' }),
  });

  assert.equal(autoSafe.policyFingerprint, autoSafeDup.policyFingerprint);
  assert.equal(
    new Set([readOnly.policyFingerprint, supervised.policyFingerprint, autoSafe.policyFingerprint, fullAccess.policyFingerprint]).size,
    4,
    'distinct OpenCode policies must produce distinct policyFingerprints',
  );

  assert.equal(supervised.openCode?.agent, 'build');
  assert.equal(supervised.effectivePolicy.approvalCapabilities.supportsDecision, true);
  assert.equal(supervised.openCode?.configPermission.edit, 'ask');
  assert.equal(supervised.openCode?.configPermission.bash, 'ask');

  const readRules = Object.entries(autoSafe.openCode?.configPermission.read as Record<string, string>);
  assert.deepEqual(readRules[0], ['*', 'allow'], 'OpenCode auto_safe places allow rule first');
  assert.equal(readRules.find(([k]) => k === '.env.*')?.[1], 'deny');
  assert.ok(readRules.findIndex(([k]) => k === '.env.*') > 0, 'deny rules appear after allow rule');

  const bashRules = Object.entries(autoSafe.openCode?.configPermission.bash as Record<string, string>);
  assert.deepEqual(bashRules[0], ['*', 'allow']);
  assert.equal(bashRules.find(([k]) => k === 'sudo *')?.[1], 'deny');
  assert.ok(bashRules.findIndex(([k]) => k === 'sudo *') > 0);
}

console.log('Permission translator unit tests passed.');

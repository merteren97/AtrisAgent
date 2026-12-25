import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AGENT_ROLES,
  UNIFIED_PERMISSION_MODES,
  type AgentRole,
  type EffectiveExecutionPolicy,
  type RuntimeType,
  type UnifiedPermissionMode,
} from '@atris-agent-code/domain';
import {
  computeLocalEffectivePolicy,
  EffectiveProtectionPanel,
  executePermissionModeTransition,
  PermissionModePopoverBody,
  PermissionModeSelector,
  UNIFIED_MODE_OPTIONS,
} from './PermissionModeSelector';

function expectedEffectivePolicy(params: {
  runtimeType: RuntimeType;
  role: AgentRole | string | undefined;
  requestedMode: UnifiedPermissionMode;
  platform?: 'linux' | 'win32';
  isolated?: boolean;
  fullAccessConfirmed?: boolean;
  transport?: 'app-server' | 'exec' | 'resumable-process' | 'http-session' | 'print';
  capabilities?: {
    supportsAutoMode?: boolean;
    supportsDangerouslySkipPermissions?: boolean;
    supportsApproveForMe?: boolean;
    supportsClaudeAutoMode?: boolean;
    nativeSubAgent?: boolean;
  };
}): EffectiveExecutionPolicy {
  const {
    runtimeType,
    role,
    requestedMode,
    platform = 'linux',
    isolated = false,
    fullAccessConfirmed = false,
    transport,
    capabilities,
  } = params;
  const knownRoles = new Set<string>(AGENT_ROLES);
  const roleTrimmed = typeof role === 'string' ? role.trim().toLowerCase() : '';
  const canonicalRole: AgentRole = knownRoles.has(roleTrimmed) ? (roleTrimmed as AgentRole) : 'researcher';
  const limitations: string[] = [];

  let effectiveMode: UnifiedPermissionMode = requestedMode;
  if (canonicalRole !== 'builder' && effectiveMode !== 'read_only') {
    effectiveMode = 'read_only';
    limitations.push('read_only_role_ceiling');
  }
  if (effectiveMode === 'full_access' && !fullAccessConfirmed) {
    limitations.push('full_access_confirmation_required');
    effectiveMode = 'supervised';
  }

  const isCodexExec = runtimeType === 'codex' && (transport === 'exec' || transport === 'resumable-process');
  const supportsApproval = (runtimeType === 'codex' && !isCodexExec) || runtimeType === 'opencode';
  const approvalCapabilities = {
    emitsRequests: supportsApproval,
    supportsDecision: supportsApproval,
    supportsCancellation: supportsApproval,
    supportsPendingReconciliation: supportsApproval,
    supportsRemoteDecision: supportsApproval,
  };

  let enforcement: EffectiveExecutionPolicy['enforcement'] = 'verified';
  let filesystem: EffectiveExecutionPolicy['filesystem'] =
    effectiveMode === 'full_access' ? 'unrestricted' : effectiveMode === 'read_only' ? 'read-only' : 'workspace-write';
  let shell: EffectiveExecutionPolicy['shell'] =
    effectiveMode === 'read_only' ? 'restricted' : 'provider-managed';
  let network: EffectiveExecutionPolicy['network'] =
    effectiveMode === 'full_access' ? 'provider-managed' : 'restricted';
  let approvalOwner: EffectiveExecutionPolicy['approvalOwner'] = 'provider';
  let isolation: EffectiveExecutionPolicy['isolation'] = isolated ? 'worktree' : 'shared';

  if (runtimeType === 'codex') {
    if (!isolated && effectiveMode !== 'full_access') isolation = 'external-sandbox';
    if (effectiveMode === 'read_only') {
      approvalOwner = isCodexExec ? 'none' : 'user';
    } else if (effectiveMode === 'supervised') {
      approvalOwner = isCodexExec ? 'none' : 'user';
      if (isCodexExec) {
        enforcement = 'limited';
        limitations.push('codex_exec_no_interactive_approval_callback');
      }
    } else if (effectiveMode === 'auto_safe') {
      approvalOwner = 'provider';
      if (isCodexExec && capabilities?.supportsApproveForMe === false) {
        enforcement = 'limited';
        limitations.push('codex_exec_approve_for_me_unverified');
      }
    } else {
      approvalOwner = 'none';
    }
  } else if (runtimeType === 'antigravity') {
    if (!isolated && effectiveMode !== 'full_access') isolation = 'external-sandbox';
    approvalOwner = effectiveMode === 'full_access' ? 'none' : 'provider';
    if (effectiveMode === 'full_access' && !capabilities?.supportsDangerouslySkipPermissions) {
      effectiveMode = 'supervised';
      filesystem = 'workspace-write';
      shell = 'provider-managed';
      network = 'restricted';
      approvalOwner = 'provider';
      isolation = isolated ? 'worktree' : 'external-sandbox';
      limitations.push('antigravity_dangerously_skip_permissions_unsupported');
    }
    if (effectiveMode === 'read_only') {
      if (platform === 'win32') {
        enforcement = 'limited';
        limitations.push('win32_sandbox_isolation_unverified');
      }
    } else if (effectiveMode === 'supervised') {
      enforcement = 'limited';
      limitations.push('antigravity_headless_no_interactive_approval');
      if (platform === 'win32') limitations.push('win32_sandbox_isolation_unverified');
    } else if (effectiveMode === 'auto_safe') {
      if (capabilities?.supportsAutoMode) {
        if (platform === 'win32') {
          enforcement = 'limited';
          limitations.push('win32_sandbox_isolation_unverified');
        }
      } else {
        enforcement = 'limited';
        limitations.push('antigravity_auto_mode_unsupported_fallback_accept_edits');
        if (platform === 'win32') limitations.push('win32_sandbox_isolation_unverified');
      }
    } else {
      network = 'provider-managed';
      approvalOwner = 'none';
    }
  } else if (runtimeType === 'claude_code') {
    if (effectiveMode === 'read_only') {
      // Mirrors resolveClaudeAllowedTools: qa, reviewer, and researcher retain restricted shell / read-only git.
      shell = roleTrimmed === 'qa' || roleTrimmed === 'reviewer' || roleTrimmed === 'researcher'
        ? 'restricted'
        : 'disabled';
      approvalOwner = 'provider';
    } else if (effectiveMode === 'supervised') {
      approvalOwner = 'provider';
      enforcement = 'limited';
      limitations.push('claude_headless_no_permission_prompt_callback');
      if (!isolated) limitations.push('claude_headless_dont_ask_fail_closed');
    } else if (effectiveMode === 'auto_safe') {
      approvalOwner = 'provider';
      if (!capabilities?.supportsClaudeAutoMode) {
        enforcement = 'limited';
        limitations.push('claude_auto_mode_unavailable_fallback_accept_edits');
        limitations.push('claude_headless_no_permission_prompt_callback');
      }
    } else {
      approvalOwner = 'none';
    }
  } else if (runtimeType === 'opencode') {
    if (effectiveMode === 'read_only') {
      shell = 'disabled';
      network = 'disabled';
      approvalOwner = 'provider';
    } else if (effectiveMode === 'supervised') {
      approvalOwner = 'user';
    } else if (effectiveMode === 'auto_safe') {
      approvalOwner = 'provider';
    } else {
      approvalOwner = 'none';
    }
  } else {
    if (effectiveMode === 'read_only') {
      shell = 'disabled';
      network = 'disabled';
    } else if (effectiveMode === 'supervised') {
      enforcement = 'limited';
      limitations.push('runtime_lacks_interactive_approval_callback');
    }
    approvalOwner = effectiveMode === 'full_access' ? 'none' : 'provider';
  }

  return {
    requestedMode,
    effectiveMode,
    canonicalRole,
    filesystem,
    shell,
    network,
    approvalOwner,
    delegation: capabilities?.nativeSubAgent ? 'hybrid' : 'managed',
    isolation,
    enforcement,
    approvalCapabilities,
    limitations,
    revision: 1,
  };
}

test('UNIFIED_MODE_OPTIONS defines all 4 canonical permission presets', () => {
  assert.deepEqual(
    UNIFIED_MODE_OPTIONS.map((m) => m.id),
    ['read_only', 'supervised', 'auto_safe', 'full_access'],
  );
});

test('computeLocalEffectivePolicy enforces role ceiling, scoped full_access confirmation, and honest runtime limitations', () => {
  const readOnlyRole = computeLocalEffectivePolicy({
    runtimeType: 'codex',
    role: 'researcher',
    requestedMode: 'auto_safe',
    platform: 'linux',
  });
  assert.equal(readOnlyRole.effectiveMode, 'read_only');
  assert.equal(readOnlyRole.filesystem, 'read-only');
  assert.ok(readOnlyRole.limitations.includes('read_only_role_ceiling'));

  const unconfirmedFull = computeLocalEffectivePolicy({
    runtimeType: 'codex',
    role: 'builder',
    requestedMode: 'full_access',
    fullAccessConfirmed: false,
    platform: 'linux',
  });
  assert.equal(unconfirmedFull.effectiveMode, 'supervised');
  assert.ok(unconfirmedFull.limitations.includes('full_access_confirmation_required'));

  const confirmedFull = computeLocalEffectivePolicy({
    runtimeType: 'codex',
    role: 'builder',
    requestedMode: 'full_access',
    fullAccessConfirmed: true,
    platform: 'linux',
  });
  assert.equal(confirmedFull.effectiveMode, 'full_access');
  assert.equal(confirmedFull.filesystem, 'unrestricted');
  assert.equal(confirmedFull.approvalOwner, 'none');

  const agyWin32 = computeLocalEffectivePolicy({
    runtimeType: 'antigravity',
    role: 'builder',
    requestedMode: 'supervised',
    platform: 'win32',
  });
  assert.equal(agyWin32.enforcement, 'limited');
  assert.equal(agyWin32.approvalCapabilities.supportsRemoteDecision, false);
  assert.ok(agyWin32.limitations.includes('antigravity_headless_no_interactive_approval'));
  assert.ok(agyWin32.limitations.includes('win32_sandbox_isolation_unverified'));

  const claudeSupervised = computeLocalEffectivePolicy({
    runtimeType: 'claude_code',
    role: 'builder',
    requestedMode: 'supervised',
    isolated: false,
    platform: 'linux',
  });
  assert.equal(claudeSupervised.enforcement, 'limited');
  assert.ok(claudeSupervised.limitations.includes('claude_headless_no_permission_prompt_callback'));
  assert.ok(claudeSupervised.limitations.includes('claude_headless_dont_ask_fail_closed'));

  const openCodeSupervised = computeLocalEffectivePolicy({
    runtimeType: 'opencode',
    role: 'builder',
    requestedMode: 'supervised',
    platform: 'linux',
  });
  assert.equal(openCodeSupervised.enforcement, 'verified');
  assert.equal(openCodeSupervised.approvalOwner, 'user');
  assert.equal(openCodeSupervised.approvalCapabilities.supportsRemoteDecision, true);
});

test('computeLocalEffectivePolicy matches translatePermissionForRuntime across every role, mode, runtime, and variant', () => {
  const runtimes: RuntimeType[] = ['codex', 'antigravity', 'claude_code', 'opencode', 'openai_compatible'];
  const roles: Array<AgentRole | string | undefined> = [...AGENT_ROLES, 'unknown-role', undefined];
  const platforms: Array<'linux' | 'win32'> = ['linux', 'win32'];
  const bools = [false, true];

  for (const runtimeType of runtimes) {
    for (const role of roles) {
      for (const requestedMode of UNIFIED_PERMISSION_MODES) {
        for (const platform of platforms) {
          for (const isolated of bools) {
            for (const fullAccessConfirmed of bools) {
              const capabilities = {
                supportsAutoMode: isolated,
                supportsDangerouslySkipPermissions: fullAccessConfirmed,
                supportsApproveForMe: isolated,
                supportsClaudeAutoMode: isolated,
                nativeSubAgent: isolated,
              };
              const transport = runtimeType === 'codex'
                ? (isolated ? 'app-server' : 'exec')
                : undefined;

              const actual = computeLocalEffectivePolicy({
                runtimeType,
                role,
                requestedMode,
                platform,
                isolated,
                fullAccessConfirmed,
                transport,
                capabilities,
              });
              const expected = expectedEffectivePolicy({
                runtimeType,
                role,
                requestedMode,
                platform,
                isolated,
                fullAccessConfirmed,
                transport,
                capabilities,
              });

              assert.deepEqual(
                actual,
                expected,
                `Parity mismatch for runtime=${runtimeType} role=${String(role)} mode=${requestedMode} platform=${platform} isolated=${isolated} fullAccessConfirmed=${fullAccessConfirmed}`,
              );
            }
          }
        }
      }
    }
  }

  // Explicit Claude Code read_only shell parity check for reviewer, researcher, qa, builder, orchestrator.
  assert.equal(
    computeLocalEffectivePolicy({ runtimeType: 'claude_code', role: 'reviewer', requestedMode: 'read_only' }).shell,
    'restricted',
  );
  assert.equal(
    computeLocalEffectivePolicy({ runtimeType: 'claude_code', role: 'researcher', requestedMode: 'read_only' }).shell,
    'restricted',
  );
  assert.equal(
    computeLocalEffectivePolicy({ runtimeType: 'claude_code', role: 'qa', requestedMode: 'read_only' }).shell,
    'restricted',
  );
  assert.equal(
    computeLocalEffectivePolicy({ runtimeType: 'claude_code', role: 'builder', requestedMode: 'read_only' }).shell,
    'disabled',
  );
  assert.equal(
    computeLocalEffectivePolicy({ runtimeType: 'claude_code', role: 'orchestrator', requestedMode: 'read_only' }).shell,
    'disabled',
  );
});

test('PermissionModeSelector and EffectiveProtectionPanel render semantic tokens and honest protection rows', () => {
  const triggerHtml = renderToStaticMarkup(
    createElement(PermissionModeSelector, {
      scopeKey: 'manual:agent-1',
      scopeType: 'manual_agent',
      runtimeType: 'antigravity',
      role: 'builder',
      initialMode: 'supervised',
    }),
  );
  assert.match(triggerHtml, /Supervised/);
  assert.match(triggerHtml, /Permission mode: Supervised/);

  const policy = computeLocalEffectivePolicy({
    runtimeType: 'antigravity',
    role: 'builder',
    requestedMode: 'supervised',
    platform: 'win32',
  });
  const panelHtml = renderToStaticMarkup(
    createElement(EffectiveProtectionPanel, { policy }),
  );
  assert.match(panelHtml, /Effective protection/);
  assert.match(panelHtml, /Workspace only/);
  assert.match(panelHtml, /Provider-managed/);
  assert.match(panelHtml, /Provider auto-review/);
  assert.match(panelHtml, /Limited/);
  assert.match(panelHtml, /text-warning/);
  assert.match(panelHtml, /Unavailable/);
  assert.match(panelHtml, /Antigravity runs without an interactive approval callback/);
  assert.doesNotMatch(panelHtml, /amber-400|emerald-400/);

  const verifiedOpenCode = computeLocalEffectivePolicy({
    runtimeType: 'opencode',
    role: 'builder',
    requestedMode: 'supervised',
    platform: 'linux',
  });
  const verifiedHtml = renderToStaticMarkup(
    createElement(EffectiveProtectionPanel, { policy: verifiedOpenCode }),
  );
  assert.match(verifiedHtml, /Verified/);
  assert.match(verifiedHtml, /text-success/);
  assert.match(verifiedHtml, /Available/);
});

test('PermissionModeSelector distinguishes live runtime mode vs saved preference and disables unsupported modes', () => {
  // OpenCode live: only supervised & auto_safe are supported; read_only & full_access are disabled.
  const openCodeTrigger = renderToStaticMarkup(
    createElement(PermissionModeSelector, {
      scopeKey: 'manual:opencode-1',
      scopeType: 'manual_agent',
      runtimeType: 'opencode',
      role: 'builder',
      live: true,
      initialMode: 'read_only',
      liveMode: 'supervised',
      supportedLiveModes: ['supervised', 'auto_safe'],
    }),
  );
  assert.match(openCodeTrigger, />Supervised</);
  assert.match(openCodeTrigger, /Live runtime mode: Supervised · Saved preference: Read-only/);
  assert.doesNotMatch(openCodeTrigger, /Live: Supervised · Saved: Read-only/);

  const openCodePopover = renderToStaticMarkup(
    createElement(PermissionModePopoverBody, {
      runtimeType: 'opencode',
      live: true,
      disabled: false,
      saving: false,
      applyingLive: false,
      draftMode: 'supervised',
      savedMode: 'read_only',
      liveMode: 'supervised',
      pendingMode: null,
      supportedLiveModes: ['supervised', 'auto_safe'],
      liveControlAvailable: true,
      fullAccessConfirmed: false,
      previewPolicy: computeLocalEffectivePolicy({
        runtimeType: 'opencode',
        role: 'builder',
        requestedMode: 'supervised',
        platform: 'linux',
      }),
      onSelectDraft: () => {},
      onToggleFullAccessConfirmed: () => {},
      onCancel: () => {},
      onApplySelection: () => {},
    }),
  );
  assert.match(openCodePopover, /data-testid="live-runtime-mode"[^>]*>Supervised</);
  assert.match(openCodePopover, /data-testid="saved-preference-mode"[^>]*>Read-only</);
  assert.match(openCodePopover, /Not live-enforced by OpenCode manual session/);
  assert.match(openCodePopover, /<details[^>]*class="[^"]*"[^>]*>/);
  assert.doesNotMatch(openCodePopover, /<details[^>]*open=/);
  const disabledRadios = openCodePopover.match(/role="radio"[^>]*disabled=""/g) ?? [];
  assert.equal(disabledRadios.length, 2, 'read_only and full_access must be disabled for OpenCode manual');
  assert.match(openCodePopover, /Unavailable/);
  assert.match(openCodePopover, /Apply now/);

  // Claude Code & Antigravity live: no live transition supported; never claims live enforcement on trigger.
  for (const runtimeType of ['claude_code', 'antigravity'] as const) {
    const terminalTrigger = renderToStaticMarkup(
      createElement(PermissionModeSelector, {
        scopeKey: `manual:${runtimeType}-1`,
        scopeType: 'manual_agent',
        runtimeType,
        role: 'builder',
        live: true,
        initialMode: 'full_access',
        supportedLiveModes: [],
      }),
    );
    assert.match(terminalTrigger, />Full access</);
    assert.doesNotMatch(terminalTrigger, /Terminal · Saved: Full access/);
    assert.match(terminalTrigger, /Live runtime mode: Managed in terminal · Saved preference: Full access/);
    assert.doesNotMatch(terminalTrigger, /text-destructive|text-success/, 'un-enforced manual session must not display destructive/success shield colors');

    const terminalPopover = renderToStaticMarkup(
      createElement(PermissionModePopoverBody, {
        runtimeType,
        live: true,
        disabled: false,
        saving: false,
        applyingLive: false,
        draftMode: 'read_only',
        savedMode: 'supervised',
        liveMode: undefined,
        pendingMode: 'read_only',
        supportedLiveModes: [],
        liveControlAvailable: false,
        fullAccessConfirmed: false,
        previewPolicy: computeLocalEffectivePolicy({
          runtimeType,
          role: 'builder',
          requestedMode: 'read_only',
          platform: 'linux',
        }),
        error: 'Simulated failure',
        onSelectDraft: () => {},
        onToggleFullAccessConfirmed: () => {},
        onCancel: () => {},
        onApplySelection: () => {},
      }),
    );
    assert.match(terminalPopover, /data-testid="live-runtime-mode"[^>]*>Managed in terminal</);
    assert.match(terminalPopover, /data-testid="saved-preference-mode"[^>]*>Supervised</);
    assert.match(terminalPopover, /data-testid="pending-transition-mode"[^>]*>Read-only</);
    assert.match(terminalPopover, /data-testid="saved-preference-only-notice"[^>]*>Live approvals are managed in terminal\.</);
    assert.match(terminalPopover, />Save</);
    assert.doesNotMatch(terminalPopover, /Apply now/);
    assert.match(terminalPopover, /role="alert"[^>]*>Simulated failure</);
  }
});

test('executePermissionModeTransition runs runtime transition before persistence and never mutates liveMode on failure', async () => {
  const t = (key: string, vars?: Record<string, string | number>) =>
    vars ? key.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? '')) : key;

  // 1. Failed runtime transition leaves both liveMode and savedMode untouched and never calls persistPreference.
  let liveMode: UnifiedPermissionMode = 'supervised';
  let savedMode: UnifiedPermissionMode = 'supervised';
  let persistCalls = 0;
  await assert.rejects(
    () =>
      executePermissionModeTransition({
        draftMode: 'auto_safe',
        applyLive: true,
        fullAccessConfirmed: false,
        supportedLiveModes: ['read_only', 'supervised', 'auto_safe', 'full_access'],
        localEffective: computeLocalEffectivePolicy({
          runtimeType: 'codex',
          role: 'builder',
          requestedMode: 'auto_safe',
          platform: 'linux',
        }),
        scopeKey: 'manual:codex-1',
        scopeType: 'manual_agent',
        runtimeType: 'codex',
        role: 'builder',
        scope: 'manual',
        isolated: false,
        revision: 1,
        t,
        onApplyMode: async () => {
          throw new Error('Codex thread/settings/update failed');
        },
        persistPreference: async () => {
          persistCalls += 1;
          throw new Error('should not be called');
        },
        onLiveConfirmed: (mode) => {
          liveMode = mode;
        },
        onSavedConfirmed: (saved) => {
          savedMode = saved.preference.requestedMode;
        },
      }),
    /Codex thread\/settings\/update failed/,
  );
  assert.equal(liveMode, 'supervised');
  assert.equal(savedMode, 'supervised');
  assert.equal(persistCalls, 0);

  // 2. Successful runtime transition calls onApplyMode FIRST, confirms liveMode, then persists saved preference.
  const order: string[] = [];
  await executePermissionModeTransition({
    draftMode: 'auto_safe',
    applyLive: true,
    fullAccessConfirmed: false,
    supportedLiveModes: ['read_only', 'supervised', 'auto_safe', 'full_access'],
    localEffective: computeLocalEffectivePolicy({
      runtimeType: 'codex',
      role: 'builder',
      requestedMode: 'auto_safe',
      platform: 'linux',
    }),
    scopeKey: 'manual:codex-1',
    scopeType: 'manual_agent',
    runtimeType: 'codex',
    role: 'builder',
    scope: 'manual',
    isolated: false,
    revision: 1,
    t,
    onApplyMode: async () => {
      order.push('runtime');
    },
    persistPreference: async () => {
      order.push('persist');
      return {
        preference: {
          scopeKey: 'manual:codex-1',
          scopeType: 'manual_agent',
          workspaceId: 'ws-1',
          sessionId: 'codex-1',
          runtimeType: 'codex',
          requestedMode: 'auto_safe',
          fullAccessConfirmation: null,
          revision: 2,
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
        effectivePolicy: computeLocalEffectivePolicy({
          runtimeType: 'codex',
          role: 'builder',
          requestedMode: 'auto_safe',
          platform: 'linux',
        }),
      };
    },
    onLiveConfirmed: (mode) => {
      order.push('liveConfirmed');
      liveMode = mode;
    },
    onSavedConfirmed: (saved) => {
      order.push('savedConfirmed');
      savedMode = saved.preference.requestedMode;
    },
  });
  assert.deepEqual(order, ['runtime', 'liveConfirmed', 'persist', 'savedConfirmed']);
  assert.equal(liveMode, 'auto_safe');
  assert.equal(savedMode, 'auto_safe');

  // 3. Unsupported live transition rejects before touching runtime or persistence.
  let unsupportedApplyCalls = 0;
  await assert.rejects(
    () =>
      executePermissionModeTransition({
        draftMode: 'read_only',
        applyLive: true,
        fullAccessConfirmed: false,
        supportedLiveModes: ['supervised', 'auto_safe'],
        localEffective: computeLocalEffectivePolicy({
          runtimeType: 'opencode',
          role: 'builder',
          requestedMode: 'read_only',
          platform: 'linux',
        }),
        scopeKey: 'manual:opencode-1',
        scopeType: 'manual_agent',
        runtimeType: 'opencode',
        role: 'builder',
        scope: 'manual',
        isolated: false,
        revision: 2,
        t,
        onApplyMode: async () => {
          unsupportedApplyCalls += 1;
        },
        persistPreference: async () => {
          unsupportedApplyCalls += 1;
          throw new Error('should not be called');
        },
      }),
    /Live transition is not supported/,
  );
  assert.equal(unsupportedApplyCalls, 0);
  assert.equal(liveMode, 'auto_safe');

  // 4. Save-only transition (applyLive: false) updates savedMode without mutating liveMode.
  await executePermissionModeTransition({
    draftMode: 'read_only',
    applyLive: false,
    fullAccessConfirmed: false,
    supportedLiveModes: ['read_only', 'supervised', 'auto_safe', 'full_access'],
    localEffective: computeLocalEffectivePolicy({
      runtimeType: 'codex',
      role: 'builder',
      requestedMode: 'read_only',
      platform: 'linux',
    }),
    scopeKey: 'manual:codex-1',
    scopeType: 'manual_agent',
    runtimeType: 'codex',
    role: 'builder',
    scope: 'manual',
    isolated: false,
    revision: 2,
    t,
    onApplyMode: async (_mode, ctx) => {
      assert.equal(ctx.applyLive, false);
    },
    persistPreference: async () => ({
      preference: {
        scopeKey: 'manual:codex-1',
        scopeType: 'manual_agent',
        workspaceId: 'ws-1',
        sessionId: 'codex-1',
        runtimeType: 'codex',
        requestedMode: 'read_only',
        fullAccessConfirmation: null,
        revision: 3,
        updatedAt: '2026-12-16T00:01:00.000Z',
      },
      effectivePolicy: computeLocalEffectivePolicy({
        runtimeType: 'codex',
        role: 'builder',
        requestedMode: 'read_only',
        platform: 'linux',
      }),
    }),
    onLiveConfirmed: (mode) => {
      liveMode = mode;
    },
    onSavedConfirmed: (saved) => {
      savedMode = saved.preference.requestedMode;
    },
  });
  assert.equal(liveMode, 'auto_safe', 'save-only must not mutate liveMode');
  assert.equal(savedMode, 'read_only');
});

test('Codex full access passes the scoped confirmation to the live adapter and preference store', async () => {
  const policy = computeLocalEffectivePolicy({
    runtimeType: 'codex', role: 'builder', requestedMode: 'full_access', fullAccessConfirmed: true,
  });
  let applied = false;
  await executePermissionModeTransition({
    draftMode: 'full_access', applyLive: true, fullAccessConfirmed: true,
    supportedLiveModes: ['full_access'], localEffective: policy,
    workspaceId: 'ws', sessionId: 'agent', scopeKey: 'manual:agent', scopeType: 'manual_agent',
    runtimeType: 'codex', role: 'builder', scope: 'manual', isolated: false, revision: 3,
    t: key => key, resolveUserId: async () => 'user',
    onApplyMode: (_, ctx) => {
      const c = ctx.fullAccessConfirmation;
      assert.ok(c?.confirmed);
      assert.equal(c.userId, 'user');
      assert.equal(c.workspaceId, 'ws');
      assert.equal(c.sessionId, 'agent');
      assert.equal(c.policyRevision, 4);
      applied = true;
    },
    persistPreference: async payload => {
      assert.ok(applied);
      assert.ok(payload.fullAccessConfirmation);
      return {
        preference: { scopeKey: 'manual:agent', scopeType: 'manual_agent', workspaceId: 'ws',
          sessionId: 'agent', runtimeType: 'codex', requestedMode: 'full_access',
          fullAccessConfirmation: null, revision: 4, updatedAt: new Date().toISOString() },
        effectivePolicy: policy,
      };
    },
  });
  assert.ok(applied);
});

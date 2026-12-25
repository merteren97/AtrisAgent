import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Eye, Loader2, Shield, ShieldAlert, ShieldCheck } from 'lucide-react';
import { Popover } from 'radix-ui';
import {
  isKnownAgentRole,
  type AgentRole,
  type ApprovalCapabilities,
  type EffectiveExecutionPolicy,
  type FullAccessConfirmationScope,
  type RuntimeAdapterCapabilities,
  type RuntimeType,
  type SessionTransport,
  type UnifiedPermissionMode,
} from '@atris-agent-code/domain';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api-client';
import { cn } from '@/lib/utils';
import { useI18n } from '@/stores/language-store';

export interface PermissionPreferenceResponse {
  scopeKey: string;
  scopeType: 'workspace' | 'manual_agent' | 'mission' | 'thread';
  workspaceId: string | null;
  sessionId: string | null;
  runtimeType: string | null;
  requestedMode: UnifiedPermissionMode;
  fullAccessConfirmation: FullAccessConfirmationScope | Record<string, unknown> | null;
  revision: number;
  updatedAt: string;
}

export interface PermissionModeOption {
  id: UnifiedPermissionMode;
  label: string;
  description: string;
}

export const UNIFIED_MODE_OPTIONS: readonly PermissionModeOption[] = [
  {
    id: 'read_only',
    label: 'Read-only',
    description: 'Read workspace files and analyze code. Edits and commands are disabled.',
  },
  {
    id: 'supervised',
    label: 'Supervised',
    description: 'Work inside the workspace. Ask before elevated or risky actions.',
  },
  {
    id: 'auto_safe',
    label: 'Auto-safe',
    description: 'Apply safe workspace edits and checks automatically within policy limits.',
  },
  {
    id: 'full_access',
    label: 'Full access',
    description: 'Allow unsandboxed filesystem, command, and network access without prompts.',
  },
] as const;

export const PERMISSION_LIMITATION_MESSAGES: Record<string, string> = {
  invalid_permission_mode_clamped: 'Unrecognized permission mode was safely clamped to Read-only.',
  read_only_role_ceiling: 'This role is read-only; workspace edits stay disabled regardless of mode.',
  explicit_read_only_access_mode: 'Access is pinned to read-only for this session.',
  full_access_child_worker_blocked: 'Child workers never inherit Full access and stay bounded.',
  full_access_confirmation_required: 'Full access stays clamped to Supervised until scoped confirmation is checked.',
  codex_exec_no_interactive_approval_callback: 'Codex exec transport has no interactive approval callback.',
  codex_exec_approve_for_me_unverified: 'Codex auto-review is unverified on exec transport.',
  antigravity_dangerously_skip_permissions_unsupported: 'This Antigravity CLI version does not support skipping permissions; kept in Supervised mode.',
  win32_sandbox_isolation_unverified: 'OS-level sandbox isolation is unverified on Windows for this CLI.',
  antigravity_headless_no_interactive_approval: 'Antigravity runs without an interactive approval callback in Chat; approvals occur in Code.',
  antigravity_auto_mode_unsupported_fallback_accept_edits: 'This Antigravity CLI version lacks --mode auto; falling back to accept-edits.',
  claude_headless_no_permission_prompt_callback: 'Claude Code headless mode cannot forward live permission prompts to Chat.',
  claude_headless_dont_ask_fail_closed: 'Without worktree isolation, Claude Code uses dontAsk fail-closed permissions.',
  claude_auto_mode_unavailable_fallback_accept_edits: 'Claude Code auto mode is unavailable; falling back to acceptEdits.',
  runtime_lacks_interactive_approval_callback: 'This runtime does not emit interactive approval requests.',
};

export function formatLimitationText(code: string, t: (key: string) => string): string {
  const message = PERMISSION_LIMITATION_MESSAGES[code];
  return message ? t(message) : code;
}

export interface LocalPolicyPreviewInput {
  runtimeType: RuntimeType;
  transport?: SessionTransport | 'app-server' | 'exec' | 'print';
  role?: AgentRole | string;
  requestedMode: UnifiedPermissionMode;
  accessMode?: 'read-only' | 'workspace-write';
  isolated?: boolean;
  fullAccessConfirmed?: boolean;
  platform?: string;
  capabilities?: Partial<RuntimeAdapterCapabilities> & {
    supportsAutoMode?: boolean;
    supportsDangerouslySkipPermissions?: boolean;
    supportsApproveForMe?: boolean;
    supportsClaudeAutoMode?: boolean;
    nativeSubAgent?: boolean;
  };
  profileCapabilities?: string[];
  revision?: number;
}

const ALL_UNIFIED_MODES: readonly UnifiedPermissionMode[] = [
  'read_only',
  'supervised',
  'auto_safe',
  'full_access',
];
const SHELL_CAPABILITY_HINTS = new Set(['run_command', 'testing', 'build', 'lint']);

export function detectClientPlatform(): 'win32' | 'darwin' | 'linux' {
  if (typeof navigator !== 'undefined') {
    const raw = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
    if (raw.includes('win')) return 'win32';
    if (raw.includes('mac')) return 'darwin';
  }
  return 'linux';
}

function getLocalApprovalCapabilities(
  runtimeType: RuntimeType,
  transport?: SessionTransport | 'app-server' | 'exec' | 'print',
): ApprovalCapabilities {
  if (runtimeType === 'codex') {
    if (transport === 'exec' || transport === 'resumable-process') {
      return {
        emitsRequests: false,
        supportsDecision: false,
        supportsCancellation: false,
        supportsPendingReconciliation: false,
        supportsRemoteDecision: false,
      };
    }
    return {
      emitsRequests: true,
      supportsDecision: true,
      supportsCancellation: true,
      supportsPendingReconciliation: true,
      supportsRemoteDecision: true,
    };
  }
  if (runtimeType === 'opencode') {
    return {
      emitsRequests: true,
      supportsDecision: true,
      supportsCancellation: true,
      supportsPendingReconciliation: true,
      supportsRemoteDecision: true,
    };
  }
  return {
    emitsRequests: false,
    supportsDecision: false,
    supportsCancellation: false,
    supportsPendingReconciliation: false,
    supportsRemoteDecision: false,
  };
}

function addLimitation(limitations: string[], code: string): void {
  if (!limitations.includes(code)) limitations.push(code);
}

/**
 * Pure client-side preview matching `translatePermissionForRuntime` so the
 * Effective protection panel responds instantaneously before/without server roundtrips.
 */
export function computeLocalEffectivePolicy(input: LocalPolicyPreviewInput): EffectiveExecutionPolicy {
  const limitations: string[] = [];
  const platform = input.platform ?? detectClientPlatform();
  const canonicalRole: AgentRole = isKnownAgentRole(input.role)
    ? (input.role.trim().toLowerCase() as AgentRole)
    : 'researcher';
  const effectiveAccessMode = input.accessMode === 'read-only' || canonicalRole !== 'builder'
    ? 'read-only'
    : 'workspace-write';

  let effectiveMode: UnifiedPermissionMode = input.requestedMode;
  if (effectiveAccessMode === 'read-only' && effectiveMode !== 'read_only') {
    effectiveMode = 'read_only';
    addLimitation(
      limitations,
      input.accessMode === 'read-only' && isKnownAgentRole(input.role)
        ? 'explicit_read_only_access_mode'
        : 'read_only_role_ceiling',
    );
  }

  if (effectiveMode === 'full_access' && !input.fullAccessConfirmed) {
    addLimitation(limitations, 'full_access_confirmation_required');
    effectiveMode = 'supervised';
  }

  const approvalCapabilities = getLocalApprovalCapabilities(input.runtimeType, input.transport);
  const isolated = Boolean(input.isolated);
  let enforcement: EffectiveExecutionPolicy['enforcement'] = 'verified';
  let filesystem: EffectiveExecutionPolicy['filesystem'] =
    effectiveMode === 'full_access'
      ? 'unrestricted'
      : effectiveMode === 'read_only'
        ? 'read-only'
        : 'workspace-write';
  let shell: EffectiveExecutionPolicy['shell'] =
    effectiveMode === 'read_only' ? 'restricted' : 'provider-managed';
  let network: EffectiveExecutionPolicy['network'] =
    effectiveMode === 'full_access' ? 'provider-managed' : 'restricted';
  let approvalOwner: EffectiveExecutionPolicy['approvalOwner'] = 'provider';
  let isolation: EffectiveExecutionPolicy['isolation'] = isolated ? 'worktree' : 'shared';

  if (input.runtimeType === 'codex') {
    const isExec = input.transport === 'exec' || input.transport === 'resumable-process';
    if (!isolated && effectiveMode !== 'full_access') isolation = 'external-sandbox';
    if (effectiveMode === 'read_only') {
      approvalOwner = isExec ? 'none' : 'user';
    } else if (effectiveMode === 'supervised') {
      approvalOwner = isExec ? 'none' : 'user';
      if (isExec) {
        enforcement = 'limited';
        addLimitation(limitations, 'codex_exec_no_interactive_approval_callback');
      }
    } else if (effectiveMode === 'auto_safe') {
      approvalOwner = 'provider';
      if (isExec && input.capabilities?.supportsApproveForMe === false) {
        enforcement = 'limited';
        addLimitation(limitations, 'codex_exec_approve_for_me_unverified');
      }
    } else {
      approvalOwner = 'none';
    }
  } else if (input.runtimeType === 'antigravity') {
    if (!isolated && effectiveMode !== 'full_access') isolation = 'external-sandbox';
    approvalOwner = effectiveMode === 'full_access' ? 'none' : 'provider';

    if (effectiveMode === 'full_access' && !input.capabilities?.supportsDangerouslySkipPermissions) {
      effectiveMode = 'supervised';
      filesystem = 'workspace-write';
      shell = 'provider-managed';
      network = 'restricted';
      approvalOwner = 'provider';
      isolation = isolated ? 'worktree' : 'external-sandbox';
      addLimitation(limitations, 'antigravity_dangerously_skip_permissions_unsupported');
    }

    if (effectiveMode === 'read_only') {
      if (platform === 'win32') {
        enforcement = 'limited';
        addLimitation(limitations, 'win32_sandbox_isolation_unverified');
      }
    } else if (effectiveMode === 'supervised') {
      enforcement = 'limited';
      addLimitation(limitations, 'antigravity_headless_no_interactive_approval');
      if (platform === 'win32') addLimitation(limitations, 'win32_sandbox_isolation_unverified');
    } else if (effectiveMode === 'auto_safe') {
      if (input.capabilities?.supportsAutoMode) {
        if (platform === 'win32') {
          enforcement = 'limited';
          addLimitation(limitations, 'win32_sandbox_isolation_unverified');
        }
      } else {
        enforcement = 'limited';
        addLimitation(limitations, 'antigravity_auto_mode_unsupported_fallback_accept_edits');
        if (platform === 'win32') addLimitation(limitations, 'win32_sandbox_isolation_unverified');
      }
    } else {
      network = 'provider-managed';
      approvalOwner = 'none';
    }
  } else if (input.runtimeType === 'claude_code') {
    const roleLower = String(input.role || '').trim().toLowerCase();
    const needsShellForQa = roleLower === 'qa' && (
      !input.profileCapabilities?.length
      || input.profileCapabilities.some((cap) => SHELL_CAPABILITY_HINTS.has(String(cap).toLowerCase()))
    );
    if (effectiveMode === 'read_only') {
      shell = needsShellForQa || roleLower === 'reviewer' || roleLower === 'researcher'
        ? 'restricted'
        : 'disabled';
      approvalOwner = 'provider';
    } else if (effectiveMode === 'supervised') {
      approvalOwner = 'provider';
      enforcement = 'limited';
      addLimitation(limitations, 'claude_headless_no_permission_prompt_callback');
      if (!isolated) addLimitation(limitations, 'claude_headless_dont_ask_fail_closed');
    } else if (effectiveMode === 'auto_safe') {
      approvalOwner = 'provider';
      if (!input.capabilities?.supportsClaudeAutoMode) {
        enforcement = 'limited';
        addLimitation(limitations, 'claude_auto_mode_unavailable_fallback_accept_edits');
        addLimitation(limitations, 'claude_headless_no_permission_prompt_callback');
      }
    } else {
      approvalOwner = 'none';
    }
  } else if (input.runtimeType === 'opencode') {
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
      addLimitation(limitations, 'runtime_lacks_interactive_approval_callback');
    }
    approvalOwner = effectiveMode === 'full_access' ? 'none' : 'provider';
  }

  return {
    requestedMode: input.requestedMode,
    effectiveMode,
    canonicalRole,
    filesystem,
    shell,
    network,
    approvalOwner,
    delegation: input.capabilities?.nativeSubAgent ? 'hybrid' : 'managed',
    isolation,
    enforcement,
    approvalCapabilities,
    limitations,
    revision: input.revision ?? 1,
  };
}

export function permissionModeLabel(mode: UnifiedPermissionMode): string {
  return UNIFIED_MODE_OPTIONS.find((item) => item.id === mode)?.label ?? 'Supervised';
}

function readStoredUserId(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  for (const storage of [window.localStorage, window.sessionStorage]) {
    try {
      const raw = storage?.getItem?.('atris_agent_user');
      if (!raw) continue;
      const parsed = JSON.parse(raw) as { id?: unknown } | null;
      if (parsed && typeof parsed.id === 'string' && parsed.id.trim()) {
        return parsed.id.trim();
      }
    } catch {
      // Ignore storage errors.
    }
  }
  return undefined;
}

async function resolveClientUserId(explicitUserId?: string): Promise<string | undefined> {
  if (explicitUserId?.trim()) return explicitUserId.trim();
  const stored = readStoredUserId();
  if (stored) return stored;
  try {
    const me = await apiRequest<{ user?: { id?: string } }>('/auth/me', { method: 'GET' });
    return me?.user?.id?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function EffectiveProtectionPanel({
  policy,
  compact = false,
}: {
  policy: EffectiveExecutionPolicy;
  compact?: boolean;
}) {
  const { t } = useI18n();

  const filesLabel = policy.filesystem === 'read-only'
    ? t('Read-only')
    : policy.filesystem === 'unrestricted'
      ? t('Unrestricted')
      : t('Workspace only');

  const commandsLabel = policy.shell === 'disabled'
    ? t('Disabled')
    : policy.shell === 'restricted'
      ? t('Restricted')
      : t('Provider-managed');

  const approvalsLabel = policy.approvalOwner === 'user'
    ? t('User')
    : policy.approvalOwner === 'provider'
      ? t('Provider auto-review')
      : policy.approvalOwner === 'atris'
        ? t('Atris policy')
        : t('None');

  const enforcementLabel = policy.enforcement === 'verified'
    ? t('Verified')
    : policy.enforcement === 'limited'
      ? t('Limited')
      : t('Unsupported');

  const enforcementClass = policy.enforcement === 'verified'
    ? 'text-success'
    : policy.enforcement === 'limited'
      ? 'text-warning'
      : 'text-destructive';

  const remoteLabel = policy.approvalCapabilities.supportsRemoteDecision
    ? t('Available')
    : t('Unavailable');

  return (
    <div
      data-testid="effective-protection-panel"
      className={cn(
        'rounded-xl border border-border bg-muted/30',
        compact ? 'space-y-2 p-2.5' : 'space-y-2.5 p-3',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          {t('Effective protection')}
        </span>
        {policy.effectiveMode !== policy.requestedMode && (
          <span className="text-[11px] font-medium text-warning">
            {t('Effective: {mode}', { mode: t(permissionModeLabel(policy.effectiveMode)) })}
          </span>
        )}
      </div>

      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{t('Files')}</dt>
        <dd className="text-right font-medium text-foreground">{filesLabel}</dd>

        <dt className="text-muted-foreground">{t('Commands')}</dt>
        <dd className="text-right font-medium text-foreground">{commandsLabel}</dd>

        <dt className="text-muted-foreground">{t('Approvals')}</dt>
        <dd className="text-right font-medium text-foreground">{approvalsLabel}</dd>

        <dt className="text-muted-foreground">{t('Enforcement')}</dt>
        <dd className={cn('text-right font-medium', enforcementClass)}>{enforcementLabel}</dd>

        <dt className="text-muted-foreground">{t('Remote approval')}</dt>
        <dd className="text-right font-medium text-foreground">{remoteLabel}</dd>
      </dl>

      {policy.limitations.length > 0 && (
        <ul
          aria-label={t('Protection limitations')}
          className="space-y-1 rounded-lg border border-warning/30 bg-warning/10 p-2 text-[11px] leading-relaxed text-foreground"
        >
          {policy.limitations.map((code) => (
            <li key={code} className="flex items-start gap-1.5">
              <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-warning" aria-hidden="true" />
              <span>{formatLimitationText(code, t)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export interface PermissionModeApplyContext {
  applyLive: boolean;
  fullAccessConfirmed: boolean;
  fullAccessConfirmation?: FullAccessConfirmationScope;
  preference?: PermissionPreferenceResponse;
  effectivePolicy: EffectiveExecutionPolicy;
}

export interface PermissionModeSelectorProps {
  scopeKey: string;
  scopeType: 'workspace' | 'manual_agent' | 'mission' | 'thread';
  runtimeType: RuntimeType;
  role?: AgentRole | string;
  scope?: FullAccessConfirmationScope['scope'];
  workspaceId?: string | null;
  sessionId?: string | null;
  userId?: string;
  transport?: SessionTransport | 'app-server' | 'exec' | 'print';
  isolated?: boolean;
  live?: boolean;
  disabled?: boolean;
  initialMode?: UnifiedPermissionMode;
  liveMode?: UnifiedPermissionMode;
  supportedLiveModes?: readonly UnifiedPermissionMode[];
  liveControlAvailable?: boolean;
  liveControlReason?: string;
  capabilities?: LocalPolicyPreviewInput['capabilities'];
  codexLiveAvailable?: boolean;
  codexApplying?: boolean;
  codexLiveReason?: string;
  onOpenRefresh?: () => void;
  onApplyMode?: (mode: UnifiedPermissionMode, context: PermissionModeApplyContext) => Promise<void> | void;
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'bottom' | 'left' | 'right';
  compactTrigger?: boolean;
  planningRevision?: number;
  onWorkspacePreference?: (mode: UnifiedPermissionMode) => void;
}

export interface PermissionModeTransitionParams {
  draftMode: UnifiedPermissionMode;
  applyLive: boolean;
  fullAccessConfirmed: boolean;
  supportedLiveModes: readonly UnifiedPermissionMode[];
  localEffective: EffectiveExecutionPolicy;
  userId?: string;
  workspaceId?: string | null;
  sessionId?: string | null;
  scopeKey: string;
  scopeType: PermissionModeSelectorProps['scopeType'];
  runtimeType: RuntimeType;
  role: AgentRole | string;
  scope: FullAccessConfirmationScope['scope'];
  transport?: PermissionModeSelectorProps['transport'];
  isolated: boolean;
  revision: number;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onApplyMode?: PermissionModeSelectorProps['onApplyMode'];
  resolveUserId?: (explicitUserId?: string) => Promise<string | undefined>;
  conversationPreference?: boolean;
  persistPreference?: (payload: Record<string, unknown>) => Promise<{
    preference: PermissionPreferenceResponse;
    effectivePolicy: EffectiveExecutionPolicy;
  }>;
  onLiveConfirmed?: (mode: UnifiedPermissionMode) => void;
  onSavedConfirmed?: (saved: {
    preference: PermissionPreferenceResponse;
    effectivePolicy: EffectiveExecutionPolicy;
  }) => void;
}

/**
 * Executes live runtime transition BEFORE persisting saved preference so failed
 * runtime transitions never leave misleading live or saved permission states.
 */
export async function executePermissionModeTransition(params: PermissionTransitionDepsOrParams): Promise<void> {
  const {
    draftMode,
    applyLive,
    fullAccessConfirmed,
    supportedLiveModes,
    localEffective,
    userId,
    workspaceId,
    sessionId,
    scopeKey,
    scopeType,
    runtimeType,
    role,
    scope,
    transport,
    isolated,
    revision,
    t,
    onApplyMode,
    resolveUserId = resolveClientUserId,
    persistPreference = (payload) =>
      apiRequest<{
        preference: PermissionPreferenceResponse;
        effectivePolicy: EffectiveExecutionPolicy;
      }>('/permissions/preference', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    onLiveConfirmed,
    onSavedConfirmed,
  } = params;

  if (applyLive && !supportedLiveModes.includes(draftMode)) {
    throw new Error(
      t('Live transition is not supported for {mode} in this session.', {
        mode: t(permissionModeLabel(draftMode)),
      }),
    );
  }

  let confirmation: FullAccessConfirmationScope | undefined;
  if (draftMode === 'full_access') {
    if (!fullAccessConfirmed) throw new Error(t('Confirm Full access before applying.'));
    const resolvedUserId = await resolveUserId(userId);
    if (!resolvedUserId) {
      throw new Error(t('Sign in to confirm Full access for this session.'));
    }
    confirmation = {
      confirmed: true,
      userId: resolvedUserId,
      workspaceId: workspaceId || 'workspace',
      sessionId: sessionId || scopeKey,
      runtimeType,
      policyRevision: revision + 1,
      scope,
      confirmedAt: new Date().toISOString(),
    };
  }

  await onApplyMode?.(draftMode, {
    applyLive,
    fullAccessConfirmed: draftMode === 'full_access' && fullAccessConfirmed,
    ...(confirmation ? { fullAccessConfirmation: confirmation } : {}),
    effectivePolicy: localEffective,
  });

  if (applyLive && onApplyMode) {
    onLiveConfirmed?.(draftMode);
  }

  if (params.conversationPreference) return;
  const saved = await persistPreference({
    scopeKey,
    scopeType,
    workspaceId: workspaceId ?? undefined,
    sessionId: sessionId ?? undefined,
    runtimeType,
    role,
    scope,
    transport,
    isolated,
    requestedMode: draftMode,
    ...(confirmation ? { fullAccessConfirmation: confirmation } : {}),
  });

  onSavedConfirmed?.(saved);
}

type PermissionTransitionDepsOrParams = PermissionModeTransitionParams;

export interface PermissionModePopoverBodyProps {
  runtimeType: RuntimeType;
  live: boolean;
  disabled: boolean;
  saving: boolean;
  applyingLive: boolean;
  draftMode: UnifiedPermissionMode;
  savedMode: UnifiedPermissionMode;
  liveMode?: UnifiedPermissionMode;
  pendingMode: UnifiedPermissionMode | null;
  supportedLiveModes: readonly UnifiedPermissionMode[];
  liveControlAvailable: boolean;
  liveControlReason?: string;
  codexApplying?: boolean;
  fullAccessConfirmed: boolean;
  previewPolicy: EffectiveExecutionPolicy;
  error?: string;
  onSelectDraft: (mode: UnifiedPermissionMode) => void;
  onToggleFullAccessConfirmed: (checked: boolean) => void;
  onCancel: () => void;
  onApplySelection: (applyLive: boolean) => void;
}

function runtimeDisplayName(runtimeType: RuntimeType, t: (key: string) => string): string {
  switch (runtimeType) {
    case 'claude_code':
      return 'Claude Code';
    case 'opencode':
      return 'OpenCode';
    case 'antigravity':
      return 'Antigravity';
    case 'codex':
      return 'Codex';
    default:
      return t('Local / API');
  }
}

function modeIconFor(mode: UnifiedPermissionMode) {
  switch (mode) {
    case 'read_only':
      return Eye;
    case 'auto_safe':
      return ShieldCheck;
    case 'full_access':
      return ShieldAlert;
    default:
      return Shield;
  }
}

export function PermissionModePopoverBody({
  runtimeType,
  live,
  disabled,
  saving,
  applyingLive,
  draftMode,
  savedMode,
  liveMode,
  pendingMode,
  supportedLiveModes,
  liveControlAvailable,
  liveControlReason,
  codexApplying = false,
  fullAccessConfirmed,
  previewPolicy,
  error,
  onSelectDraft,
  onToggleFullAccessConfirmed,
  onCancel,
  onApplySelection,
}: PermissionModePopoverBodyProps) {
  const { t } = useI18n();
  const supportsAnyLiveTransition = supportedLiveModes.length > 0;
  const isDraftLiveSupported = supportedLiveModes.includes(draftMode);
  const canApply = !saving
    && !disabled
    && (draftMode !== 'full_access' || fullAccessConfirmed)
    && (!supportsAnyLiveTransition || isDraftLiveSupported);

  const liveStatusText = !live
    ? t('Offline')
    : !supportsAnyLiveTransition
      ? t('Managed in terminal')
      : liveMode
        ? t(permissionModeLabel(liveMode))
        : t('Unverified');

  const headerStatusLabel = !live
    ? t('Offline')
    : !supportsAnyLiveTransition
      ? t('Terminal')
      : liveMode
        ? t('Live')
        : t('Unverified');

  const headerStatusClass = !live || !supportsAnyLiveTransition
    ? 'border-border/70 bg-muted/40 text-muted-foreground'
    : liveMode
      ? 'border-success/25 bg-success/10 text-success'
      : 'border-warning/25 bg-warning/10 text-warning';

  const enforcementLabel = previewPolicy.enforcement === 'verified'
    ? t('Verified')
    : previewPolicy.enforcement === 'limited'
      ? t('Limited')
      : t('Unsupported');

  const enforcementPillClass = previewPolicy.enforcement === 'verified'
    ? 'border-success/25 bg-success/10 text-success'
    : previewPolicy.enforcement === 'limited'
      ? 'border-warning/25 bg-warning/10 text-warning'
      : 'border-destructive/25 bg-destructive/10 text-destructive';

  const unsupportedReason = runtimeType === 'opencode'
    ? t('Not live-enforced by OpenCode manual session')
    : t('Not live-enforced by this session');

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold tracking-tight text-foreground">
          {t('Permission mode')}
        </span>
        <div className="flex items-center gap-1.5">
          <span className="rounded-md border border-border/70 bg-muted/35 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
            {runtimeDisplayName(runtimeType, t)}
          </span>
          <span className={cn('rounded-md border px-1.5 py-0.5 text-[10px] font-medium', headerStatusClass)}>
            {headerStatusLabel}
          </span>
        </div>
      </div>

      <div role="radiogroup" aria-label={t('Permission mode')} className="space-y-1.5">
        {UNIFIED_MODE_OPTIONS.map((option) => {
          const selected = draftMode === option.id;
          const modeLiveSupported = !supportsAnyLiveTransition || supportedLiveModes.includes(option.id);
          const optionDisabled = saving || disabled || !modeLiveSupported;
          const isLiveActive = Boolean(live && supportsAnyLiveTransition && liveMode === option.id);
          const isSavedActive = savedMode === option.id && (!isLiveActive || savedMode !== liveMode);
          const ModeIcon = modeIconFor(option.id);
          const iconTone = !modeLiveSupported
            ? 'text-muted-foreground/60'
            : option.id === 'full_access'
              ? 'text-destructive'
              : selected
                ? 'text-primary'
                : 'text-muted-foreground';

          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-disabled={optionDisabled || undefined}
              disabled={optionDisabled}
              onClick={() => {
                if (!modeLiveSupported) return;
                onSelectDraft(option.id);
              }}
              className={cn(
                'flex w-full items-start gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                !modeLiveSupported
                  ? 'cursor-not-allowed border-border/50 bg-muted/15 opacity-60'
                  : selected
                    ? 'border-primary/60 bg-primary/[0.06] shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.08)]'
                    : 'border-border/70 bg-transparent hover:border-border hover:bg-accent/50',
              )}
            >
              <span
                className={cn(
                  'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md',
                  selected && modeLiveSupported ? 'bg-primary/10' : 'bg-muted/40',
                )}
                aria-hidden="true"
              >
                <ModeIcon className={cn('h-3.5 w-3.5', iconTone)} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-foreground">
                  <span>{t(option.label)}</span>
                  {isLiveActive && (
                    <span className="rounded border border-success/30 bg-success/10 px-1.5 py-px text-[10px] font-medium leading-none text-success">
                      {t('Live')}
                    </span>
                  )}
                  {isSavedActive && (
                    <span className="rounded border border-border/80 bg-muted/50 px-1.5 py-px text-[10px] font-medium leading-none text-muted-foreground">
                      {t('Saved')}
                    </span>
                  )}
                  {!modeLiveSupported && (
                    <span className="rounded border border-border/70 bg-muted/40 px-1.5 py-px text-[10px] font-medium leading-none text-muted-foreground">
                      {t('Unavailable')}
                    </span>
                  )}
                </span>
                <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                  {t(option.description)}
                </span>
                {!modeLiveSupported && (
                  <span className="mt-1 block text-[10px] font-medium text-warning">
                    {unsupportedReason}
                  </span>
                )}
              </span>
              <span
                className={cn(
                  'mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors',
                  selected && modeLiveSupported
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border/90 bg-transparent',
                )}
                aria-hidden="true"
              >
                {selected && modeLiveSupported && <Check className="h-2.5 w-2.5" />}
              </span>
            </button>
          );
        })}
      </div>

      {draftMode === 'full_access' && (!supportsAnyLiveTransition || supportedLiveModes.includes('full_access')) && (
        <label className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-2.5 py-2 text-[11px] leading-snug text-foreground">
          <input
            type="checkbox"
            className="mt-0.5 shrink-0 accent-destructive"
            checked={fullAccessConfirmed}
            disabled={saving}
            onChange={(event) => onToggleFullAccessConfirmed(event.target.checked)}
          />
          <span>{t('I understand this allows unsandboxed actions for this session only')}</span>
        </label>
      )}

      {!supportsAnyLiveTransition && (
        <p
          data-testid="saved-preference-only-notice"
          className="px-0.5 text-[11px] leading-snug text-muted-foreground"
        >
          {t('Live approvals are managed in terminal.')}
        </p>
      )}

      <details className="group rounded-lg border border-border/70 bg-muted/20">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-1.5">
            <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" aria-hidden="true" />
            <span>{t('Details')}</span>
          </span>
          <span className={cn('rounded border px-1.5 py-px text-[10px] font-medium leading-none', enforcementPillClass)}>
            {enforcementLabel}
          </span>
        </summary>
        <div className="space-y-2 border-t border-border/60 p-2.5">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
            <dt className="text-muted-foreground">{t('Live runtime mode')}</dt>
            <dd data-testid="live-runtime-mode" className="text-right font-medium text-foreground">
              {liveStatusText}
            </dd>
            <dt className="text-muted-foreground">{t('Saved preference')}</dt>
            <dd data-testid="saved-preference-mode" className="text-right font-medium text-foreground">
              {t(permissionModeLabel(savedMode))}
            </dd>
            {pendingMode && (
              <>
                <dt className="text-muted-foreground">{t('Pending transition')}</dt>
                <dd data-testid="pending-transition-mode" className="text-right font-medium text-primary">
                  {t(permissionModeLabel(pendingMode))}
                </dd>
              </>
            )}
          </dl>
          <EffectiveProtectionPanel policy={previewPolicy} compact />
        </div>
      </details>

      {live && supportsAnyLiveTransition && !liveControlAvailable && (
        <p role="status" className="text-[11px] text-muted-foreground">
          {liveControlReason || t('Checking the live session…')}
        </p>
      )}

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border/70 pt-2.5">
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
          {t('Cancel')}
        </Button>
        {live && supportsAnyLiveTransition ? (
          <>
            {(runtimeType === 'codex' || !liveControlAvailable) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canApply}
                onClick={() => onApplySelection(false)}
              >
                {saving && !applyingLive && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                {t('Save for next open')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              disabled={!canApply || !liveControlAvailable || (runtimeType === 'codex' && codexApplying)}
              onClick={() => onApplySelection(true)}
            >
              {saving && applyingLive && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {t('Apply now')}
            </Button>
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            disabled={!canApply}
            onClick={() => onApplySelection(false)}
          >
            {saving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            {t('Save')}
          </Button>
        )}
      </div>
    </div>
  );
}

export function PermissionModeSelector({
  scopeKey,
  scopeType,
  runtimeType,
  role = 'builder',
  scope = 'manual',
  workspaceId,
  sessionId,
  userId,
  transport,
  isolated = false,
  live = false,
  disabled = false,
  initialMode = 'supervised',
  liveMode,
  supportedLiveModes,
  liveControlAvailable,
  liveControlReason,
  capabilities,
  codexLiveAvailable = false,
  codexApplying = false,
  codexLiveReason,
  onOpenRefresh,
  onApplyMode,
  align = 'end',
  side = 'top',
  compactTrigger = false,
  planningRevision,
  onWorkspacePreference,
}: PermissionModeSelectorProps) {
  const { t } = useI18n();
  const hasExplicitSupportedLiveModes = supportedLiveModes !== undefined;
  const effectiveSupportedLiveModes = supportedLiveModes ?? ALL_UNIFIED_MODES;
  const supportsAnyLiveTransition = effectiveSupportedLiveModes.length > 0;
  const effectiveLiveControlAvailable = liveControlAvailable ?? (runtimeType === 'codex' ? codexLiveAvailable : true);
  const effectiveLiveControlReason = liveControlReason ?? (runtimeType === 'codex' ? codexLiveReason : undefined);

  const [open, setOpen] = useState(false);
  const [savedMode, setSavedMode] = useState<UnifiedPermissionMode>(initialMode);
  const [confirmedLiveMode, setConfirmedLiveMode] = useState<UnifiedPermissionMode | undefined>(liveMode);
  const [pendingMode, setPendingMode] = useState<UnifiedPermissionMode | null>(null);
  const [draftMode, setDraftMode] = useState<UnifiedPermissionMode>(initialMode);
  const [revision, setRevision] = useState<number>(0);
  const [fullAccessConfirmed, setFullAccessConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [applyingLive, setApplyingLive] = useState(false);
  const [error, setError] = useState<string>();
  const [serverEffective, setServerEffective] = useState<EffectiveExecutionPolicy | null>(null);
  const hydratedRevisionRef = useRef<number>(0);

  // Sync authoritative live runtime mode reported by the parent runtime session.
  useEffect(() => {
    setConfirmedLiveMode(liveMode);
  }, [liveMode]);

  // Sync external initialMode (e.g. OpenCode autoApprove or Codex launch mode) when preference has not overridden it.
  useEffect(() => {
    if (hydratedRevisionRef.current === 0) {
      setSavedMode(initialMode);
      setDraftMode(initialMode);
    }
  }, [initialMode]);

  // Reset and load persisted preference when scopeKey changes.
  useEffect(() => {
    hydratedRevisionRef.current = 0;
    setSavedMode(initialMode);
    setConfirmedLiveMode(liveMode);
    setPendingMode(null);
    setDraftMode(liveMode ?? initialMode);
    setRevision(planningRevision ?? 0);
    setFullAccessConfirmed(false);
    setServerEffective(null);
    setError(undefined);

    if (planningRevision !== undefined || typeof window === 'undefined' || !scopeKey) return;
    let cancelled = false;
    void apiRequest<PermissionPreferenceResponse>(
      `/permissions/preference?scopeKey=${encodeURIComponent(scopeKey)}&scopeType=${encodeURIComponent(scopeType)}`,
      { method: 'GET' },
    )
      .then((record) => {
        if (cancelled || !record || hydratedRevisionRef.current > record.revision) return;
        setRevision(record.revision || 0);
        if (record.revision > 0) {
          hydratedRevisionRef.current = record.revision;
          if (scopeType === 'workspace' && record.requestedMode !== 'full_access') onWorkspacePreference?.(record.requestedMode);
          setSavedMode(record.requestedMode);
          setDraftMode(record.requestedMode);
        }
      })
      .catch(() => {
        // Offline or non-gateway unit render: keep initialMode cleanly.
      });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, scopeType, planningRevision]);

  // Refresh live effective policy preview from backend while popover is open.
  useEffect(() => {
    if (!open || typeof window === 'undefined') {
      setServerEffective(null);
      return;
    }
    onOpenRefresh?.();

    const controller = new AbortController();
    const params = new URLSearchParams({
      runtimeType,
      role: String(role),
      requestedMode: draftMode,
      scope,
    });
    if (scopeKey) params.set('scopeKey', scopeKey);
    if (workspaceId) params.set('workspaceId', workspaceId);
    if (sessionId) params.set('sessionId', sessionId);
    if (transport) params.set('transport', transport);
    if (isolated) params.set('isolated', 'true');

    // Only reuse server effectivePolicy when not unconfirmed full_access previewing locally.
    void apiRequest<{ effectivePolicy?: EffectiveExecutionPolicy }>(
      `/permissions/effective?${params.toString()}`,
      { method: 'GET', signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted && res?.effectivePolicy) {
          // If the user checked the scoped confirmation box locally for full_access before saving,
          // preserve honest local preview for confirmed full_access until Apply persists it.
          if (draftMode === 'full_access' && fullAccessConfirmed && res.effectivePolicy.effectiveMode !== 'full_access') {
            setServerEffective(null);
          } else {
            setServerEffective(res.effectivePolicy);
          }
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setServerEffective(null);
      });

    return () => controller.abort();
  }, [open, runtimeType, role, draftMode, scope, scopeKey, workspaceId, sessionId, transport, isolated, fullAccessConfirmed]);

  const effectiveLiveMode = live && supportsAnyLiveTransition ? (confirmedLiveMode ?? liveMode) : undefined;

  const localEffective = useMemo(
    () =>
      computeLocalEffectivePolicy({
        runtimeType,
        transport,
        role,
        requestedMode: draftMode,
        isolated,
        fullAccessConfirmed: draftMode === 'full_access' ? fullAccessConfirmed : false,
        capabilities,
        revision: Math.max(revision, 1),
      }),
    [runtimeType, transport, role, draftMode, isolated, fullAccessConfirmed, capabilities, revision],
  );

  const summaryMode = effectiveLiveMode ?? savedMode;
  const activeSummaryPolicy = useMemo(
    () =>
      computeLocalEffectivePolicy({
        runtimeType,
        transport,
        role,
        requestedMode: summaryMode,
        isolated,
        fullAccessConfirmed: summaryMode === 'full_access',
        capabilities,
        revision: Math.max(revision, 1),
      }),
    [runtimeType, transport, role, summaryMode, isolated, capabilities, revision],
  );

  const previewPolicy = serverEffective ?? localEffective;

  const canApply = !saving
    && !disabled
    && (draftMode !== 'full_access' || fullAccessConfirmed)
    && (!supportsAnyLiveTransition || effectiveSupportedLiveModes.includes(draftMode));

  const applySelection = async (applyLive: boolean) => {
    if (!canApply) return;
    setSaving(true);
    setApplyingLive(applyLive);
    setPendingMode(draftMode);
    setError(undefined);
    try {
      await executePermissionModeTransition({
        draftMode,
        applyLive,
        fullAccessConfirmed,
        supportedLiveModes: effectiveSupportedLiveModes,
        localEffective,
        userId,
        workspaceId,
        sessionId,
        scopeKey,
        scopeType,
        runtimeType,
        role,
        scope,
        transport,
        isolated,
        revision,
        t,
        onApplyMode,
        conversationPreference: planningRevision !== undefined,
        onLiveConfirmed: (confirmedMode) => {
          setConfirmedLiveMode(confirmedMode);
        },
        onSavedConfirmed: (saved) => {
          hydratedRevisionRef.current = saved.preference.revision;
          setRevision(saved.preference.revision);
          setSavedMode(saved.preference.requestedMode);
          setServerEffective(saved.effectivePolicy);
        },
      });
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      onOpenRefresh?.();
    } finally {
      setSaving(false);
      setApplyingLive(false);
      setPendingMode(null);
    }
  };

  const savedLabel = t(permissionModeLabel(savedMode));
  const liveLabel = effectiveLiveMode ? t(permissionModeLabel(effectiveLiveMode)) : undefined;

  const triggerText = pendingMode
    ? t('Applying…')
    : t(permissionModeLabel(summaryMode));

  const triggerTitleAndLabel = live
    ? t('Live runtime mode: {live} · Saved preference: {saved}', {
        live: !supportsAnyLiveTransition ? t('Managed in terminal') : liveLabel ?? t('Unverified'),
        saved: savedLabel,
      })
    : hasExplicitSupportedLiveModes
      ? t('Live runtime mode: {live} · Saved preference: {saved}', {
          live: t('Offline'),
          saved: savedLabel,
        })
      : t('Permission mode: {mode}', { mode: savedLabel });

  const iconMode = live && !supportsAnyLiveTransition
    ? 'supervised'
    : live && supportsAnyLiveTransition && !effectiveLiveMode
      ? 'supervised'
      : summaryMode;

  const TriggerIcon = pendingMode
    ? Loader2
    : iconMode === 'full_access'
      ? ShieldAlert
      : iconMode === 'auto_safe'
        ? ShieldCheck
        : Shield;

  const triggerIconClass = pendingMode
    ? 'animate-spin text-primary'
    : live && !supportsAnyLiveTransition
      ? 'text-muted-foreground'
      : live && supportsAnyLiveTransition && !effectiveLiveMode
        ? 'text-warning'
        : iconMode === 'full_access'
          ? 'text-destructive'
          : iconMode === 'auto_safe'
            ? activeSummaryPolicy.enforcement === 'verified'
              ? 'text-success'
              : 'text-warning'
            : activeSummaryPolicy.enforcement === 'unsupported'
              ? 'text-destructive'
              : 'text-muted-foreground';

  const showWarningDot = Boolean(
    !pendingMode && (
      (live && !supportsAnyLiveTransition)
      || (live && supportsAnyLiveTransition && !effectiveLiveMode)
      || (live && effectiveLiveMode && effectiveLiveMode !== savedMode)
      || activeSummaryPolicy.enforcement === 'limited'
    ),
  );

  return (
    <Popover.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (saving) return;
        setOpen(nextOpen);
        if (nextOpen) {
          const initialDraft = effectiveLiveMode
            ?? (supportsAnyLiveTransition && !effectiveSupportedLiveModes.includes(savedMode)
              ? effectiveSupportedLiveModes[0]
              : savedMode);
          setDraftMode(initialDraft);
          setFullAccessConfirmed(false);
          setError(undefined);
        }
      }}
    >
      <Popover.Trigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          data-command-permissions aria-label={triggerTitleAndLabel}
          title={triggerTitleAndLabel}
          className={cn(
            'h-8 gap-1.5 text-xs text-muted-foreground hover:text-foreground',
            compactTrigger ? 'px-2' : 'px-2.5',
          )}
        >
          <TriggerIcon className={cn('h-3.5 w-3.5 shrink-0', triggerIconClass)} />
          {!(compactTrigger && scope === 'planning') && <span className="truncate">{triggerText}</span>}
          {showWarningDot && (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
          )}
          {!(compactTrigger && scope === 'planning') && <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />}
        </Button>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Content
          align={align}
          side={side}
          sideOffset={8}
          collisionPadding={8}
          className="z-50 max-h-[min(85vh,740px,var(--radix-popover-content-available-height))] w-[min(352px,calc(100vw-1.5rem))] overflow-y-auto rounded-xl border border-border/80 bg-popover p-3.5 text-popover-foreground shadow-xl outline-none"
        >
          <PermissionModePopoverBody
            runtimeType={runtimeType}
            live={live}
            disabled={disabled}
            saving={saving}
            applyingLive={applyingLive}
            draftMode={draftMode}
            savedMode={savedMode}
            liveMode={effectiveLiveMode}
            pendingMode={pendingMode}
            supportedLiveModes={effectiveSupportedLiveModes}
            liveControlAvailable={effectiveLiveControlAvailable}
            liveControlReason={effectiveLiveControlReason}
            codexApplying={codexApplying}
            fullAccessConfirmed={fullAccessConfirmed}
            previewPolicy={previewPolicy}
            error={error}
            onSelectDraft={(nextMode) => {
              setDraftMode(nextMode);
              if (nextMode !== 'full_access') setFullAccessConfirmed(false);
              setError(undefined);
            }}
            onToggleFullAccessConfirmed={setFullAccessConfirmed}
            onCancel={() => setOpen(false)}
            onApplySelection={(applyLive) => void applySelection(applyLive)}
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

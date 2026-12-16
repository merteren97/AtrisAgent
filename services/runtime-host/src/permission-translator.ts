import { createHash } from 'node:crypto';
import {
  CODEX_PERMISSION_MODES,
  codexModeToUnifiedPermissionMode,
  isFullAccessConfirmationValid,
  isKnownAgentRole,
  isUnifiedPermissionMode,
  trustProfileToUnifiedPermissionMode,
  type AgentRole,
  type ApprovalCapabilities,
  type CodexPermissionMode,
  type EffectiveExecutionPolicy,
  type FullAccessConfirmationScope,
  type RuntimeType,
  type SessionTransport,
  type UnifiedPermissionMode,
} from '@atris-agent-code/domain';
import { resolveAdapterAccessMode, type SpawnAgentOptions } from './adapters/base-adapter';

export type ClaudeCliPermissionMode =
  | 'plan'
  | 'manual'
  | 'dontAsk'
  | 'acceptEdits'
  | 'auto'
  | 'bypassPermissions';

export type OpenCodePermissionAction = 'allow' | 'ask' | 'deny';
export type OpenCodePermissionRuleMap = Record<string, OpenCodePermissionAction | Record<string, OpenCodePermissionAction>>;

export interface CodexTranslatedPermission {
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  approvalPolicy: 'on-request' | 'never';
  approvalsReviewer: 'user' | 'auto_review';
  cliArgs: string[];
}

export interface AntigravityTranslatedPermission {
  mode?: 'plan' | 'accept-edits' | 'auto';
  sandbox: boolean;
  dangerouslySkipPermissions: boolean;
  cliArgs: string[];
}

export interface ClaudeCodeTranslatedPermission {
  permissionMode: ClaudeCliPermissionMode;
  allowedTools: string[];
}

export interface OpenCodeTranslatedPermission {
  agent: 'plan' | 'build';
  configPermission: OpenCodePermissionRuleMap;
}

export interface TranslatedRuntimePermission {
  effectivePolicy: EffectiveExecutionPolicy;
  policyFingerprint: string;
  codex?: CodexTranslatedPermission;
  antigravity?: AntigravityTranslatedPermission;
  claudeCode?: ClaudeCodeTranslatedPermission;
  openCode?: OpenCodeTranslatedPermission;
}

export interface PermissionTranslationCapabilities {
  supportsAutoMode?: boolean;
  supportsDangerouslySkipPermissions?: boolean;
  supportsApproveForMe?: boolean;
  supportsClaudeAutoMode?: boolean;
  reasoningControl?: boolean;
  nativeSubAgent?: boolean;
  interactiveApproval?: boolean;
}

export interface PermissionTranslationInput {
  runtimeType: RuntimeType;
  transport?: SessionTransport | 'app-server' | 'exec' | 'print' | string;
  role?: AgentRole | string;
  permissionMode?: UnifiedPermissionMode;
  accessMode?: 'read-only' | 'workspace-write';
  explicitWriteGrant?: boolean;
  planningScope?: SpawnAgentOptions['planningScope'];
  planningControls?: SpawnAgentOptions['planningControls'];
  trustProfile?: SpawnAgentOptions['trustProfile'];
  fullAccessConfirmation?: Partial<FullAccessConfirmationScope> | null;
  expectedFullAccessScope?: Partial<Omit<FullAccessConfirmationScope, 'confirmed' | 'confirmedAt'>>;
  confirmationExpected?: Partial<Omit<FullAccessConfirmationScope, 'confirmed' | 'confirmedAt'>>;
  userId?: string;
  workspaceId?: string;
  sessionId?: string;
  policyRevision?: number;
  executionScope?: FullAccessConfirmationScope['scope'];
  scope?: FullAccessConfirmationScope['scope'];
  isolated?: boolean;
  worktreePath?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
  capabilities?: PermissionTranslationCapabilities;
  profileCapabilities?: string[];
  enableCoordinationMcp?: boolean;
  isChildWorker?: boolean;
}

const CLAUDE_BUILDER_SAFE_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'Glob', 'Grep'] as const;
const CLAUDE_READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep'] as const;
const CLAUDE_READ_ONLY_GIT_TOOLS = [
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
] as const;
const SHELL_CAPABILITY_HINTS = new Set(['run_command', 'testing', 'build', 'lint']);

const NO_APPROVAL_CAPABILITIES: ApprovalCapabilities = {
  emitsRequests: false,
  supportsDecision: false,
  supportsCancellation: false,
  supportsPendingReconciliation: false,
  supportsRemoteDecision: false,
};

const FULL_APPROVAL_CAPABILITIES: ApprovalCapabilities = {
  emitsRequests: true,
  supportsDecision: true,
  supportsCancellation: true,
  supportsPendingReconciliation: true,
  supportsRemoteDecision: true,
};

export function getRuntimeApprovalCapabilities(
  runtimeType: RuntimeType,
  transport?: SessionTransport | 'app-server' | 'exec' | 'print' | string,
): ApprovalCapabilities {
  const normalizedTransport = typeof transport === 'string' ? transport.trim() : '';
  if (!normalizedTransport) {
    return { ...NO_APPROVAL_CAPABILITIES };
  }
  if (runtimeType === 'codex' && (normalizedTransport === 'persistent-rpc' || normalizedTransport === 'app-server')) {
    return { ...FULL_APPROVAL_CAPABILITIES };
  }
  if (runtimeType === 'opencode' && (normalizedTransport === 'http-session' || normalizedTransport === 'serve')) {
    return { ...FULL_APPROVAL_CAPABILITIES };
  }
  return { ...NO_APPROVAL_CAPABILITIES };
}

function validatePlanningCodexMode(mode: unknown): CodexPermissionMode | undefined {
  if (mode === undefined) return undefined;
  if (typeof mode !== 'string' || !CODEX_PERMISSION_MODES.includes(mode as CodexPermissionMode)) {
    throw new Error('Invalid Codex permission mode.');
  }
  return mode as CodexPermissionMode;
}

function resolveRequestedMode(
  input: PermissionTranslationInput,
  effectiveAccessMode: 'read-only' | 'workspace-write',
  limitations: string[],
): UnifiedPermissionMode {
  if (input.permissionMode !== undefined) {
    if (isUnifiedPermissionMode(input.permissionMode)) {
      return input.permissionMode;
    }
    limitations.push('invalid_permission_mode_clamped');
    return 'read_only';
  }
  const validatedCodexMode = validatePlanningCodexMode(input.planningControls?.codexPermissionMode);
  if (validatedCodexMode !== undefined) {
    return codexModeToUnifiedPermissionMode(validatedCodexMode);
  }
  if (input.accessMode === 'read-only') {
    return 'read_only';
  }
  if (input.trustProfile !== undefined) {
    return trustProfileToUnifiedPermissionMode(input.trustProfile);
  }
  return effectiveAccessMode === 'read-only' ? 'read_only' : 'supervised';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidExecutionScope(value: unknown): value is FullAccessConfirmationScope['scope'] {
  return value === 'manual' || value === 'orchestrator' || value === 'planning';
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isFullAccessAuthorized(input: PermissionTranslationInput): boolean {
  if (input.isChildWorker === true) {
    return false;
  }
  if (!input.fullAccessConfirmation) {
    return false;
  }

  const expectedRuntimeType = input.expectedFullAccessScope?.runtimeType ?? input.confirmationExpected?.runtimeType;
  if (expectedRuntimeType !== undefined && expectedRuntimeType !== input.runtimeType) {
    return false;
  }

  // Server-authoritative context must be independently supplied; never fall back to fullAccessConfirmation.
  const userId = input.expectedFullAccessScope?.userId ?? input.confirmationExpected?.userId ?? input.userId;
  const workspaceId = input.expectedFullAccessScope?.workspaceId ?? input.confirmationExpected?.workspaceId ?? input.workspaceId;
  const sessionId = input.expectedFullAccessScope?.sessionId ?? input.confirmationExpected?.sessionId ?? input.sessionId;
  const policyRevision = input.expectedFullAccessScope?.policyRevision ?? input.confirmationExpected?.policyRevision ?? input.policyRevision;
  const scope = input.expectedFullAccessScope?.scope
    ?? input.confirmationExpected?.scope
    ?? input.executionScope
    ?? input.scope;

  if (
    !isNonEmptyString(userId)
    || !isNonEmptyString(workspaceId)
    || !isNonEmptyString(sessionId)
    || !isPositiveInteger(policyRevision)
    || !isValidExecutionScope(scope)
  ) {
    return false;
  }

  const expected: Omit<FullAccessConfirmationScope, 'confirmed' | 'confirmedAt'> = {
    userId,
    workspaceId,
    sessionId,
    runtimeType: input.runtimeType,
    policyRevision,
    scope,
  };
  return isFullAccessConfirmationValid(input.fullAccessConfirmation, expected);
}

function resolveDelegation(input: PermissionTranslationInput, effectiveMode: UnifiedPermissionMode): EffectiveExecutionPolicy['delegation'] {
  if (input.enableCoordinationMcp === false && !input.capabilities?.nativeSubAgent) {
    return 'disabled';
  }
  if (effectiveMode === 'read_only' && input.enableCoordinationMcp === false) {
    return input.capabilities?.nativeSubAgent ? 'native' : 'disabled';
  }
  if (input.capabilities?.nativeSubAgent && input.enableCoordinationMcp !== false) {
    return 'hybrid';
  }
  if (input.capabilities?.nativeSubAgent) {
    return 'native';
  }
  return 'managed';
}

function resolveClaudeAllowedTools(
  input: PermissionTranslationInput,
  effectiveMode: UnifiedPermissionMode,
  explicitWriteGrant: boolean,
): string[] {
  const roleLower = String(input.role || '').trim().toLowerCase();
  const readOnly = effectiveMode === 'read_only';
  const needsShellForQa = roleLower === 'qa' && (
    !input.profileCapabilities?.length
    || input.profileCapabilities.some((cap) => SHELL_CAPABILITY_HINTS.has(String(cap).toLowerCase()))
  );

  if (!readOnly && (roleLower === 'builder' || explicitWriteGrant)) {
    return [...CLAUDE_BUILDER_SAFE_TOOLS];
  }
  if (needsShellForQa) {
    return ['Bash', ...CLAUDE_READ_ONLY_TOOLS];
  }
  if (roleLower === 'reviewer' || roleLower === 'researcher') {
    return [...CLAUDE_READ_ONLY_TOOLS, ...CLAUDE_READ_ONLY_GIT_TOOLS];
  }
  return [...CLAUDE_READ_ONLY_TOOLS];
}

function buildOpenCodePermissionConfig(mode: UnifiedPermissionMode): OpenCodePermissionRuleMap {
  if (mode === 'read_only') {
    return {
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      multiedit: 'deny',
      bash: 'deny',
      webfetch: 'deny',
    };
  }
  if (mode === 'supervised') {
    return {
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
      edit: 'ask',
      write: 'ask',
      patch: 'ask',
      multiedit: 'ask',
      bash: 'ask',
      webfetch: 'ask',
    };
  }
  if (mode === 'auto_safe') {
    // OpenCode evaluates rules in order with last-match-wins semantics:
    // broad allow rules MUST come first and explicit secret/dangerous-command deny rules LAST.
    return {
      '*': 'allow',
      read: {
        '*': 'allow',
        '.env': 'deny',
        '.env.*': 'deny',
        '*.env': 'deny',
        '*.pem': 'deny',
        '*.key': 'deny',
        '**/secrets/**': 'deny',
        '**/.ssh/**': 'deny',
      },
      edit: {
        '*': 'allow',
        '.env': 'deny',
        '.env.*': 'deny',
        '*.env': 'deny',
        '*.pem': 'deny',
        '*.key': 'deny',
        '**/secrets/**': 'deny',
        '**/.ssh/**': 'deny',
      },
      bash: {
        '*': 'allow',
        'rm -rf /': 'deny',
        'rm -rf /*': 'deny',
        'sudo *': 'deny',
        'curl * | sh*': 'deny',
        'curl * | bash*': 'deny',
        'wget * | sh*': 'deny',
        'git push --force*': 'deny',
        'git reset --hard*': 'deny',
        'mkfs*': 'deny',
        'dd if=*': 'deny',
        '*printenv*': 'deny',
      },
      external_directory: 'deny',
      doom_loop: 'deny',
    };
  }
  // full_access (only reachable with valid scoped confirmation)
  return {
    '*': 'allow',
    read: 'allow',
    edit: 'allow',
    write: 'allow',
    patch: 'allow',
    multiedit: 'allow',
    bash: 'allow',
    webfetch: 'allow',
    external_directory: 'allow',
  };
}

function addUniqueLimitation(limitations: string[], code: string): void {
  if (!limitations.includes(code)) {
    limitations.push(code);
  }
}

function computePolicyFingerprint(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

export function translatePermissionForRuntime(
  input: PermissionTranslationInput,
): TranslatedRuntimePermission {
  const limitations: string[] = [];
  const rawRevision = input.expectedFullAccessScope?.policyRevision
    ?? input.confirmationExpected?.policyRevision
    ?? input.policyRevision;
  const revision = Number.isFinite(rawRevision) && Number(rawRevision) > 0
    ? Math.floor(Number(rawRevision))
    : 1;
  const platform = input.platform ?? process.platform;
  const canonicalRole: AgentRole = isKnownAgentRole(input.role)
    ? (input.role.trim().toLowerCase() as AgentRole)
    : 'researcher';

  // SEC-01 Always Wins: resolve effective access ceiling before evaluating permission mode.
  const explicitWriteGrant = Boolean(input.explicitWriteGrant || input.planningScope?.mode === 'planning_only');
  const effectiveAccessMode = resolveAdapterAccessMode({
    role: input.role,
    accessMode: input.accessMode,
    planningScope: input.planningScope,
    explicitWriteGrant,
  });

  const requestedMode = resolveRequestedMode(input, effectiveAccessMode, limitations);
  let effectiveMode: UnifiedPermissionMode = requestedMode;

  if (effectiveAccessMode === 'read-only' && effectiveMode !== 'read_only') {
    effectiveMode = 'read_only';
    addUniqueLimitation(
      limitations,
      input.accessMode === 'read-only' && !isKnownAgentRole(input.role)
        ? 'read_only_role_ceiling'
        : input.accessMode === 'read-only'
          ? 'explicit_read_only_access_mode'
          : 'read_only_role_ceiling',
    );
  }

  // SEC-03: Scoped full_access confirmation & zero child-worker inheritance.
  if (effectiveMode === 'full_access' && !isFullAccessAuthorized(input)) {
    if (input.isChildWorker === true) {
      addUniqueLimitation(limitations, 'full_access_child_worker_blocked');
    }
    addUniqueLimitation(limitations, 'full_access_confirmation_required');
    effectiveMode = 'supervised';
  }

  const approvalCapabilities = getRuntimeApprovalCapabilities(input.runtimeType, input.transport);
  const isolated = Boolean(input.isolated || input.worktreePath);
  const delegation = resolveDelegation(input, effectiveMode);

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

  let codex: CodexTranslatedPermission | undefined;
  let antigravity: AntigravityTranslatedPermission | undefined;
  let claudeCode: ClaudeCodeTranslatedPermission | undefined;
  let openCode: OpenCodeTranslatedPermission | undefined;

  if (input.runtimeType === 'codex') {
    const isExecTransport = input.transport === 'exec' || input.transport === 'resumable-process';
    if (!isolated && effectiveMode !== 'full_access') {
      isolation = 'external-sandbox';
    }
    if (effectiveMode === 'read_only') {
      codex = {
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        cliArgs: ['--sandbox', 'read-only', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="user"'],
      };
      approvalOwner = isExecTransport ? 'none' : 'user';
    } else if (effectiveMode === 'supervised') {
      codex = {
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        cliArgs: ['--sandbox', 'workspace-write', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="user"'],
      };
      approvalOwner = isExecTransport ? 'none' : 'user';
      if (isExecTransport) {
        enforcement = 'limited';
        addUniqueLimitation(limitations, 'codex_exec_no_interactive_approval_callback');
      }
    } else if (effectiveMode === 'auto_safe') {
      codex = {
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        cliArgs: ['--sandbox', 'workspace-write', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"'],
      };
      approvalOwner = 'provider';
      if (isExecTransport && input.capabilities?.supportsApproveForMe === false) {
        enforcement = 'limited';
        addUniqueLimitation(limitations, 'codex_exec_approve_for_me_unverified');
      }
    } else {
      codex = {
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        cliArgs: ['--sandbox', 'danger-full-access', '-c', 'approval_policy="never"', '-c', 'approvals_reviewer="user"'],
      };
      approvalOwner = 'none';
    }
  } else if (input.runtimeType === 'antigravity') {
    if (!isolated && effectiveMode !== 'full_access') {
      isolation = 'external-sandbox';
    }
    approvalOwner = effectiveMode === 'full_access' ? 'none' : 'provider';

    if (effectiveMode === 'full_access' && !input.capabilities?.supportsDangerouslySkipPermissions) {
      effectiveMode = 'supervised';
      filesystem = 'workspace-write';
      shell = 'provider-managed';
      network = 'restricted';
      approvalOwner = 'provider';
      isolation = isolated ? 'worktree' : 'external-sandbox';
      addUniqueLimitation(limitations, 'antigravity_dangerously_skip_permissions_unsupported');
    }

    if (effectiveMode === 'read_only') {
      antigravity = {
        mode: 'plan',
        sandbox: true,
        dangerouslySkipPermissions: false,
        cliArgs: ['--sandbox', '--mode', 'plan'],
      };
      if (platform === 'win32') {
        enforcement = 'limited';
        addUniqueLimitation(limitations, 'win32_sandbox_isolation_unverified');
      }
    } else if (effectiveMode === 'supervised') {
      antigravity = {
        mode: 'accept-edits',
        sandbox: true,
        dangerouslySkipPermissions: false,
        cliArgs: ['--sandbox', '--mode', 'accept-edits'],
      };
      enforcement = 'limited';
      addUniqueLimitation(limitations, 'antigravity_headless_no_interactive_approval');
      if (platform === 'win32') {
        addUniqueLimitation(limitations, 'win32_sandbox_isolation_unverified');
      }
    } else if (effectiveMode === 'auto_safe') {
      if (input.capabilities?.supportsAutoMode) {
        antigravity = {
          mode: 'auto',
          sandbox: true,
          dangerouslySkipPermissions: false,
          cliArgs: ['--sandbox', '--mode', 'auto'],
        };
        if (platform === 'win32') {
          enforcement = 'limited';
          addUniqueLimitation(limitations, 'win32_sandbox_isolation_unverified');
        }
      } else {
        antigravity = {
          mode: 'accept-edits',
          sandbox: true,
          dangerouslySkipPermissions: false,
          cliArgs: ['--sandbox', '--mode', 'accept-edits'],
        };
        enforcement = 'limited';
        addUniqueLimitation(limitations, 'antigravity_auto_mode_unsupported_fallback_accept_edits');
        if (platform === 'win32') {
          addUniqueLimitation(limitations, 'win32_sandbox_isolation_unverified');
        }
      }
    } else {
      antigravity = {
        sandbox: false,
        dangerouslySkipPermissions: true,
        cliArgs: ['--dangerously-skip-permissions'],
      };
      network = 'provider-managed';
      approvalOwner = 'none';
    }
  } else if (input.runtimeType === 'claude_code') {
    const allowedTools = resolveClaudeAllowedTools(input, effectiveMode, explicitWriteGrant);
    if (effectiveMode === 'read_only') {
      shell = allowedTools.includes('Bash') || allowedTools.some((t) => t.startsWith('Bash('))
        ? 'restricted'
        : 'disabled';
      approvalOwner = 'provider';
      claudeCode = {
        permissionMode: 'plan',
        allowedTools,
      };
    } else if (effectiveMode === 'supervised') {
      approvalOwner = 'provider';
      enforcement = 'limited';
      addUniqueLimitation(limitations, 'claude_headless_no_permission_prompt_callback');
      if (isolated) {
        claudeCode = {
          permissionMode: 'acceptEdits',
          allowedTools,
        };
      } else {
        addUniqueLimitation(limitations, 'claude_headless_dont_ask_fail_closed');
        claudeCode = {
          permissionMode: 'dontAsk',
          allowedTools,
        };
      }
    } else if (effectiveMode === 'auto_safe') {
      approvalOwner = 'provider';
      if (input.capabilities?.supportsClaudeAutoMode) {
        claudeCode = {
          permissionMode: 'auto',
          allowedTools,
        };
      } else {
        enforcement = 'limited';
        addUniqueLimitation(limitations, 'claude_auto_mode_unavailable_fallback_accept_edits');
        addUniqueLimitation(limitations, 'claude_headless_no_permission_prompt_callback');
        claudeCode = {
          permissionMode: 'acceptEdits',
          allowedTools,
        };
      }
    } else {
      approvalOwner = 'none';
      claudeCode = {
        permissionMode: 'bypassPermissions',
        allowedTools,
      };
    }
  } else if (input.runtimeType === 'opencode') {
    const configPermission = buildOpenCodePermissionConfig(effectiveMode);
    if (effectiveMode === 'read_only') {
      shell = 'disabled';
      network = 'disabled';
      approvalOwner = 'provider';
      openCode = {
        agent: 'plan',
        configPermission,
      };
    } else if (effectiveMode === 'supervised') {
      approvalOwner = 'user';
      openCode = {
        agent: 'build',
        configPermission,
      };
    } else if (effectiveMode === 'auto_safe') {
      approvalOwner = 'provider';
      openCode = {
        agent: 'build',
        configPermission,
      };
    } else {
      approvalOwner = 'none';
      openCode = {
        agent: 'build',
        configPermission,
      };
    }
  } else {
    // openai_compatible or any non-CLI HTTP runtime
    if (effectiveMode === 'read_only') {
      shell = 'disabled';
      network = 'disabled';
    } else if (effectiveMode === 'supervised') {
      enforcement = 'limited';
      addUniqueLimitation(limitations, 'runtime_lacks_interactive_approval_callback');
    }
    approvalOwner = effectiveMode === 'full_access' ? 'none' : 'provider';
  }

  const effectivePolicy: EffectiveExecutionPolicy = {
    requestedMode,
    effectiveMode,
    canonicalRole,
    filesystem,
    shell,
    network,
    approvalOwner,
    delegation,
    isolation,
    enforcement,
    approvalCapabilities,
    limitations,
    revision,
  };

  const normalizedTransport = input.transport || (
    input.runtimeType === 'opencode'
      ? 'http-session'
      : input.runtimeType === 'antigravity'
        ? 'print'
        : input.runtimeType === 'claude_code'
          ? 'resumable-process'
          : input.runtimeType === 'codex'
            ? 'app-server'
            : 'default'
  );
  const policyFingerprint = computePolicyFingerprint({
    runtimeType: input.runtimeType,
    transport: normalizedTransport,
    effectivePolicy,
    codex,
    antigravity,
    claudeCode,
    openCode,
  });

  return {
    effectivePolicy,
    policyFingerprint,
    ...(codex ? { codex } : {}),
    ...(antigravity ? { antigravity } : {}),
    ...(claudeCode ? { claudeCode } : {}),
    ...(openCode ? { openCode } : {}),
  };
}

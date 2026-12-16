import type { AgentRole } from './agent';
import type { RuntimeType } from './account-profile';
import type { CodexPermissionMode } from './manual-permissions';
import type { TrustProfile } from './mission';

export const UNIFIED_PERMISSION_MODES = [
  'read_only',
  'supervised',
  'auto_safe',
  'full_access',
] as const;

export type UnifiedPermissionMode = (typeof UNIFIED_PERMISSION_MODES)[number];

export type SessionTransport =
  | 'interactive-pty'
  | 'persistent-rpc'
  | 'persistent-jsonl'
  | 'resumable-process'
  | 'http-session';

export interface ApprovalCapabilities {
  emitsRequests: boolean;
  supportsDecision: boolean;
  supportsCancellation: boolean;
  supportsPendingReconciliation: boolean;
  supportsRemoteDecision: boolean;
}

export interface FullAccessConfirmationScope {
  confirmed: true;
  userId: string;
  workspaceId: string;
  sessionId: string;
  runtimeType: RuntimeType;
  policyRevision: number;
  scope: 'manual' | 'orchestrator' | 'planning';
  confirmedAt: string;
}

export interface EffectiveExecutionPolicy {
  requestedMode: UnifiedPermissionMode;
  effectiveMode: UnifiedPermissionMode;
  canonicalRole: AgentRole;
  filesystem: 'read-only' | 'workspace-write' | 'unrestricted';
  shell: 'disabled' | 'restricted' | 'provider-managed';
  network: 'disabled' | 'restricted' | 'provider-managed';
  approvalOwner: 'user' | 'provider' | 'atris' | 'none';
  delegation: 'disabled' | 'managed' | 'native' | 'hybrid';
  isolation: 'shared' | 'worktree' | 'external-sandbox';
  enforcement: 'verified' | 'limited' | 'unsupported';
  approvalCapabilities: ApprovalCapabilities;
  limitations: string[];
  revision: number;
}

export interface DelegationEligibilityInput {
  parentRuntimeType: RuntimeType;
  targetRuntimeType: RuntimeType;
  canonicalRole: AgentRole;
  parentSupportsNativeSubagents: boolean;
  requiresWorktreeIsolation: boolean;
  requiresExactAccountOrModel: boolean;
  requiresIndependentApprovalControl: boolean;
  requiresDeterministicCancellation: boolean;
  requiresReviewOrQaGate: boolean;
  requiresAuditableApply: boolean;
}

export interface DelegationEligibilityDecision {
  route: 'native' | 'managed';
  reasons: string[];
}

export function isUnifiedPermissionMode(value: unknown): value is UnifiedPermissionMode {
  return typeof value === 'string' && (UNIFIED_PERMISSION_MODES as readonly string[]).includes(value);
}

export function normalizeUnifiedPermissionMode(
  value: unknown,
  fallback: UnifiedPermissionMode = 'supervised',
): UnifiedPermissionMode {
  return isUnifiedPermissionMode(value) ? value : fallback;
}

export function codexModeToUnifiedPermissionMode(mode?: CodexPermissionMode | null): UnifiedPermissionMode {
  switch (mode) {
    case 'read-only':
      return 'read_only';
    case 'approve-for-me':
      return 'auto_safe';
    case 'full-access':
      return 'full_access';
    case 'ask-for-approval':
    default:
      return 'supervised';
  }
}

export function unifiedPermissionModeToCodexMode(mode: UnifiedPermissionMode): CodexPermissionMode {
  switch (mode) {
    case 'read_only':
      return 'read-only';
    case 'auto_safe':
      return 'approve-for-me';
    case 'full_access':
      return 'full-access';
    case 'supervised':
    default:
      return 'ask-for-approval';
  }
}

export function trustProfileToUnifiedPermissionMode(profile?: TrustProfile | null): UnifiedPermissionMode {
  switch (profile) {
    case 'auto':
      return 'auto_safe';
    case 'ask':
    case 'review':
    default:
      return 'supervised';
  }
}

export function unifiedPermissionModeToTrustProfile(mode: UnifiedPermissionMode): TrustProfile {
  switch (mode) {
    case 'auto_safe':
    case 'full_access':
      return 'auto';
    case 'read_only':
    case 'supervised':
    default:
      return 'ask';
  }
}

/**
 * Validates that a full-access confirmation matches the exact user, workspace,
 * session, runtime, revision, and execution scope. Scoped confirmations are
 * never reusable across scopes and never inherited into child workers.
 */
export function isFullAccessConfirmationValid(
  confirmation: Partial<FullAccessConfirmationScope> | null | undefined,
  expected: Omit<FullAccessConfirmationScope, 'confirmed' | 'confirmedAt'>,
): confirmation is FullAccessConfirmationScope {
  if (!confirmation || confirmation.confirmed !== true) return false;
  if (!confirmation.userId || !confirmation.workspaceId || !confirmation.sessionId) return false;
  return (
    confirmation.userId === expected.userId
    && confirmation.workspaceId === expected.workspaceId
    && confirmation.sessionId === expected.sessionId
    && confirmation.runtimeType === expected.runtimeType
    && confirmation.policyRevision === expected.policyRevision
    && confirmation.scope === expected.scope
  );
}

/**
 * Capability-based native vs managed subagent routing decision.
 * Native same-CLI execution is only eligible when the provider can satisfy
 * every requested guarantee (e.g., best-effort same-CLI research).
 */
export function evaluateDelegationEligibility(
  input: DelegationEligibilityInput,
): DelegationEligibilityDecision {
  const reasons: string[] = [];

  if (input.parentRuntimeType !== input.targetRuntimeType) {
    reasons.push('cross_cli_provider');
  }
  if (!input.parentSupportsNativeSubagents) {
    reasons.push('parent_lacks_native_subagents');
  }
  if (input.requiresWorktreeIsolation) {
    reasons.push('mandatory_worktree_isolation');
  }
  if (input.requiresExactAccountOrModel) {
    reasons.push('guaranteed_account_or_model');
  }
  if (input.requiresIndependentApprovalControl) {
    reasons.push('independent_approval_control');
  }
  if (input.requiresDeterministicCancellation) {
    reasons.push('deterministic_cancellation');
  }
  if (input.requiresReviewOrQaGate) {
    reasons.push('required_review_or_qa_gate');
  }
  if (input.requiresAuditableApply) {
    reasons.push('auditable_mutation_and_apply');
  }
  if (input.canonicalRole === 'builder') {
    reasons.push('builder_requires_managed_isolation');
  }

  if (reasons.length > 0) {
    return { route: 'managed', reasons };
  }
  return { route: 'native', reasons: ['same_cli_informational_eligible'] };
}

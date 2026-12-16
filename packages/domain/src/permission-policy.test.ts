import assert from 'node:assert/strict';
import {
  codexModeToUnifiedPermissionMode,
  evaluateDelegationEligibility,
  isFullAccessConfirmationValid,
  isUnifiedPermissionMode,
  normalizeUnifiedPermissionMode,
  trustProfileToUnifiedPermissionMode,
  unifiedPermissionModeToCodexMode,
  unifiedPermissionModeToTrustProfile,
} from './permission-policy';

assert.equal(isUnifiedPermissionMode('auto_safe'), true);
assert.equal(isUnifiedPermissionMode('yolo'), false);
assert.equal(normalizeUnifiedPermissionMode('invalid', 'read_only'), 'read_only');

assert.equal(codexModeToUnifiedPermissionMode('read-only'), 'read_only');
assert.equal(codexModeToUnifiedPermissionMode('ask-for-approval'), 'supervised');
assert.equal(codexModeToUnifiedPermissionMode('approve-for-me'), 'auto_safe');
assert.equal(codexModeToUnifiedPermissionMode('full-access'), 'full_access');

assert.equal(unifiedPermissionModeToCodexMode('read_only'), 'read-only');
assert.equal(unifiedPermissionModeToCodexMode('supervised'), 'ask-for-approval');
assert.equal(unifiedPermissionModeToCodexMode('auto_safe'), 'approve-for-me');
assert.equal(unifiedPermissionModeToCodexMode('full_access'), 'full-access');

assert.equal(trustProfileToUnifiedPermissionMode('auto'), 'auto_safe');
assert.equal(trustProfileToUnifiedPermissionMode('ask'), 'supervised');
assert.equal(unifiedPermissionModeToTrustProfile('auto_safe'), 'auto');
assert.equal(unifiedPermissionModeToTrustProfile('read_only'), 'ask');

const expectedScope = {
  userId: 'u1',
  workspaceId: 'ws1',
  sessionId: 'sess1',
  runtimeType: 'codex' as const,
  policyRevision: 2,
  scope: 'manual' as const,
};
assert.equal(
  isFullAccessConfirmationValid(
    { ...expectedScope, confirmed: true, confirmedAt: '2026-12-16T00:00:00Z' },
    expectedScope,
  ),
  true,
);
assert.equal(
  isFullAccessConfirmationValid(
    { ...expectedScope, sessionId: 'other-session', confirmed: true, confirmedAt: '2026-12-16T00:00:00Z' },
    expectedScope,
  ),
  false,
  'Full-access confirmation must not be reusable across sessions',
);
assert.equal(
  isFullAccessConfirmationValid(
    { ...expectedScope, policyRevision: 1, confirmed: true, confirmedAt: '2026-12-16T00:00:00Z' },
    expectedScope,
  ),
  false,
  'Full-access confirmation must be invalidated on revision change',
);

const nativeResearch = evaluateDelegationEligibility({
  parentRuntimeType: 'antigravity',
  targetRuntimeType: 'antigravity',
  canonicalRole: 'researcher',
  parentSupportsNativeSubagents: true,
  requiresWorktreeIsolation: false,
  requiresExactAccountOrModel: false,
  requiresIndependentApprovalControl: false,
  requiresDeterministicCancellation: false,
  requiresReviewOrQaGate: false,
  requiresAuditableApply: false,
});
assert.equal(nativeResearch.route, 'native');

const managedBuilder = evaluateDelegationEligibility({
  parentRuntimeType: 'antigravity',
  targetRuntimeType: 'antigravity',
  canonicalRole: 'builder',
  parentSupportsNativeSubagents: true,
  requiresWorktreeIsolation: true,
  requiresExactAccountOrModel: false,
  requiresIndependentApprovalControl: false,
  requiresDeterministicCancellation: false,
  requiresReviewOrQaGate: true,
  requiresAuditableApply: true,
});
assert.equal(managedBuilder.route, 'managed');
assert.ok(managedBuilder.reasons.includes('mandatory_worktree_isolation'));
assert.ok(managedBuilder.reasons.includes('builder_requires_managed_isolation'));

const crossCliReview = evaluateDelegationEligibility({
  parentRuntimeType: 'antigravity',
  targetRuntimeType: 'codex',
  canonicalRole: 'reviewer',
  parentSupportsNativeSubagents: true,
  requiresWorktreeIsolation: false,
  requiresExactAccountOrModel: true,
  requiresIndependentApprovalControl: false,
  requiresDeterministicCancellation: false,
  requiresReviewOrQaGate: true,
  requiresAuditableApply: false,
});
assert.equal(crossCliReview.route, 'managed');
assert.ok(crossCliReview.reasons.includes('cross_cli_provider'));

console.log('Permission policy domain tests passed.');

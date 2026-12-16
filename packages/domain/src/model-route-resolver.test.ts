import assert from 'node:assert/strict';
import {
  extractReasoningHint,
  normalizeRuntimeTypeHint,
  resolveModelRouteHint,
  validateExecutableRoute,
  type ExecutableRouteCandidate,
  type ModelRouteCandidate,
} from './model-route-resolver';

const catalog: ModelRouteCandidate[] = [
  {
    catalogId: 'antigravity:acc-agy:gemini-4-neon-high',
    accountProfileId: 'acc-agy',
    runtimeId: 'antigravity',
    runtimeModelId: 'gemini-4-neon-high',
    displayName: 'Gemini 4 Neon (High)',
    routeLabel: 'Antigravity · Default',
    availability: 'available',
    supportedReasoning: ['medium', 'high'],
    defaultReasoning: 'high',
    supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
  },
  {
    catalogId: 'codex:acc-codex:gpt-5.2-codex',
    accountProfileId: 'acc-codex',
    runtimeId: 'codex',
    runtimeModelId: 'gpt-5.2-codex',
    displayName: 'GPT-5.2 Codex',
    routeLabel: 'Codex · Default',
    availability: 'available',
    supportedReasoning: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoning: 'high',
    supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
  },
  {
    catalogId: 'claude_code:acc-claude:claude-opus-4-6',
    accountProfileId: 'acc-claude',
    runtimeId: 'claude_code',
    runtimeModelId: 'claude-opus-4-6',
    displayName: 'Claude Opus 4.6',
    routeLabel: 'Claude Code · Default',
    availability: 'available',
    supportedReasoning: ['low', 'medium', 'high', 'max'],
    defaultReasoning: 'high',
    supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
  },
];

assert.equal(normalizeRuntimeTypeHint('Codex CLI'), 'codex');
assert.equal(normalizeRuntimeTypeHint('Claude Code'), 'claude_code');
assert.equal(normalizeRuntimeTypeHint('Antigravity CLI'), 'antigravity');
assert.equal(normalizeRuntimeTypeHint('OpenCode'), 'opencode');

assert.deepEqual(extractReasoningHint('GPT 5.2 medium'), { reasoning: 'medium', stripped: 'GPT 5.2' });
assert.deepEqual(extractReasoningHint('Claude Opus 4.6 yüksek'), { reasoning: 'high', stripped: 'Claude Opus 4.6' });

// Cross-CLI natural request: "GPT 5.2 medium" on Codex CLI
const codexMatch = resolveModelRouteHint({ model: 'GPT 5.2 medium', cli: 'Codex CLI' }, catalog);
assert.equal(codexMatch.ok, true);
if (codexMatch.ok) {
  assert.equal(codexMatch.model.catalogId, 'codex:acc-codex:gpt-5.2-codex');
  assert.equal(codexMatch.reasoningLevel, 'medium');
}

// Exact catalogId match
const exactMatch = resolveModelRouteHint({ modelCatalogId: 'claude_code:acc-claude:claude-opus-4-6', reasoningLevel: 'max' }, catalog);
assert.equal(exactMatch.ok, true);
if (exactMatch.ok) {
  assert.equal(exactMatch.model.runtimeId, 'claude_code');
  assert.equal(exactMatch.reasoningLevel, 'max');
  assert.equal(exactMatch.matchedBy, 'catalog_id');
}

// CLI-only match defaults to that CLI's first connected model
const cliOnly = resolveModelRouteHint({ cli: 'codex', reasoningLevel: 'low' }, catalog);
assert.equal(cliOnly.ok, true);
if (cliOnly.ok) {
  assert.equal(cliOnly.model.runtimeId, 'codex');
  assert.equal(cliOnly.reasoningLevel, 'low');
}

// Unconnected CLI fails closed with helpful suggestions
const missingCli = resolveModelRouteHint({ cli: 'opencode', model: 'qwen3' }, catalog);
assert.equal(missingCli.ok, false);
if (!missingCli.ok) {
  assert.match(missingCli.error, /OpenCode/i);
  assert.ok(missingCli.suggestions.length > 0);
}

// Non-existent model fails closed instead of silently picking an unrelated model
const unknownModel = resolveModelRouteHint({ model: 'nonexistent-zebra-99' }, catalog);
assert.equal(unknownModel.ok, false);

// Strict fail-closed executable route validation
const executableCatalog: ExecutableRouteCandidate[] = [
  ...catalog,
  {
    catalogId: 'opencode:acc-oc:gemini-4-neon-cached',
    accountProfileId: 'acc-oc',
    runtimeId: 'opencode',
    runtimeModelId: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    availability: 'unknown',
    supportedReasoning: ['medium', 'high'],
    defaultReasoning: 'medium',
    supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
  },
  {
    catalogId: 'codex:acc-codex:builder-only',
    accountProfileId: 'acc-codex',
    runtimeId: 'codex',
    runtimeModelId: 'builder-only',
    displayName: 'Builder Only',
    availability: 'available',
    supportedReasoning: ['medium'],
    defaultReasoning: 'medium',
    supportedRoles: ['builder'],
  },
  {
    catalogId: 'claude_code:acc-claude:offline-model',
    accountProfileId: 'acc-claude',
    runtimeId: 'claude_code',
    runtimeModelId: 'offline-model',
    displayName: 'Offline Model',
    availability: 'unavailable',
    supportedReasoning: ['high'],
    defaultReasoning: 'high',
    supportedRoles: ['orchestrator', 'builder'],
  },
  {
    catalogId: 'antigravity:acc-agy:antigravity-active-route',
    accountProfileId: 'acc-agy',
    runtimeId: 'antigravity',
    runtimeModelId: 'antigravity-active-route',
    displayName: 'Antigravity Active Route',
    availability: 'unknown',
    supportedReasoning: ['high'],
    defaultReasoning: 'high',
    supportedRoles: ['orchestrator', 'builder'],
  },
];

// Valid available route with role support succeeds
const validExec = validateExecutableRoute(
  { catalogId: 'codex:acc-codex:gpt-5.2-codex', requiredRole: 'orchestrator', reasoningLevel: 'medium' },
  executableCatalog,
);
assert.equal(validExec.ok, true);
if (validExec.ok) {
  assert.equal(validExec.model.catalogId, 'codex:acc-codex:gpt-5.2-codex');
  assert.equal(validExec.reasoningLevel, 'medium');
}

// Missing or empty catalogId fails closed
const missingId = validateExecutableRoute({ catalogId: '   ', requiredRole: 'builder' }, executableCatalog);
assert.equal(missingId.ok, false);
if (!missingId.ok) assert.equal(missingId.reason, 'missing_catalog_id');

// Non-existent catalogId fails closed
const notFound = validateExecutableRoute({ catalogId: 'codex:acc-codex:missing', requiredRole: 'builder' }, executableCatalog);
assert.equal(notFound.ok, false);
if (!notFound.ok) assert.equal(notFound.reason, 'not_found');

// Unavailable / disabled route fails closed
const unavailable = validateExecutableRoute({ catalogId: 'claude_code:acc-claude:offline-model', requiredRole: 'builder' }, executableCatalog);
assert.equal(unavailable.ok, false);
if (!unavailable.ok) assert.equal(unavailable.reason, 'unavailable');

// Cached unverified route (`availability === 'unknown'`) fails closed
const unverified = validateExecutableRoute({ catalogId: 'opencode:acc-oc:gemini-4-neon-cached', requiredRole: 'builder' }, executableCatalog);
assert.equal(unverified.ok, false);
if (!unverified.ok) assert.equal(unverified.reason, 'unverified_route');

// Synthetic Antigravity active-route requires explicit exemption to bypass unknown check
const activeDefaultBlocked = validateExecutableRoute({ catalogId: 'antigravity:acc-agy:antigravity-active-route', requiredRole: 'orchestrator' }, executableCatalog);
assert.equal(activeDefaultBlocked.ok, false);
const activeExemptAllowed = validateExecutableRoute({
  catalogId: 'antigravity:acc-agy:antigravity-active-route',
  requiredRole: 'orchestrator',
  allowAntigravityActiveRoute: true,
}, executableCatalog);
assert.equal(activeExemptAllowed.ok, true);

// Unsupported role fails closed
const wrongRole = validateExecutableRoute({ catalogId: 'codex:acc-codex:builder-only', requiredRole: 'orchestrator' }, executableCatalog);
assert.equal(wrongRole.ok, false);
if (!wrongRole.ok) assert.equal(wrongRole.reason, 'unsupported_role');

const multiRoleMissing = validateExecutableRoute(
  { catalogId: 'codex:acc-codex:builder-only', requiredRoles: ['builder', 'reviewer'] },
  executableCatalog,
);
assert.equal(multiRoleMissing.ok, false);
if (!multiRoleMissing.ok) assert.equal(multiRoleMissing.reason, 'unsupported_role');

// Candidate missing available/availability and supportedRoles/suitableRoles fails closed
const missingMetadataCatalog: ExecutableRouteCandidate[] = [
  ...executableCatalog,
  {
    catalogId: 'codex:acc-codex:missing-availability',
    accountProfileId: 'acc-codex',
    runtimeId: 'codex',
    runtimeModelId: 'missing-availability',
    displayName: 'Missing Availability',
    supportedRoles: ['qa'],
  },
  {
    catalogId: 'codex:acc-codex:missing-roles',
    accountProfileId: 'acc-codex',
    runtimeId: 'codex',
    runtimeModelId: 'missing-roles',
    displayName: 'Missing Roles',
    availability: 'available',
    supportedRoles: [],
    suitableRoles: [],
  },
  {
    catalogId: 'codex:acc-codex:missing-all-metadata',
    accountProfileId: 'acc-codex',
    runtimeId: 'codex',
    runtimeModelId: 'missing-all-metadata',
    displayName: 'Missing All Metadata',
  },
];

const missingAvailability = validateExecutableRoute(
  { catalogId: 'codex:acc-codex:missing-availability', requiredRole: 'qa' },
  missingMetadataCatalog,
);
assert.equal(missingAvailability.ok, false);
if (!missingAvailability.ok) assert.equal(missingAvailability.reason, 'unverified_route');

const missingRoles = validateExecutableRoute(
  { catalogId: 'codex:acc-codex:missing-roles', requiredRole: 'qa' },
  missingMetadataCatalog,
);
assert.equal(missingRoles.ok, false);
if (!missingRoles.ok) assert.equal(missingRoles.reason, 'unsupported_role');

const missingAllForQa = validateExecutableRoute(
  { catalogId: 'codex:acc-codex:missing-all-metadata', requiredRole: 'qa' },
  missingMetadataCatalog,
);
assert.equal(missingAllForQa.ok, false);
if (!missingAllForQa.ok) assert.equal(missingAllForQa.reason, 'unverified_route');

const missingAllNoRole = validateExecutableRoute(
  { catalogId: 'codex:acc-codex:missing-all-metadata' },
  missingMetadataCatalog,
);
assert.equal(missingAllNoRole.ok, false);
if (!missingAllNoRole.ok) assert.equal(missingAllNoRole.reason, 'unverified_route');

console.log('Model route resolver tests passed.');

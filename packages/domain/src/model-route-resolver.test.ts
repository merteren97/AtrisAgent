import assert from 'node:assert/strict';
import {
  extractReasoningHint,
  normalizeRuntimeTypeHint,
  resolveModelRouteHint,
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

console.log('Model route resolver tests passed.');

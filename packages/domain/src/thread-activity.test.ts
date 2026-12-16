import assert from 'node:assert/strict';
import {
  extractReasoningFromModelSlug,
  formatCleanModelDisplayName,
  stripCliPrefixFromModelLabel,
} from './thread-activity';

assert.equal(stripCliPrefixFromModelLabel('Codex · GPT-6.3-Astra (medium)'), 'GPT-6.3-Astra (medium)');
assert.equal(stripCliPrefixFromModelLabel('Antigravity · Gemini 4 Hydrogen (Medium)'), 'Gemini 4 Hydrogen (Medium)');
assert.equal(stripCliPrefixFromModelLabel('Claude Code · Claude Sonnet 5.5'), 'Claude Sonnet 5.5');

assert.equal(formatCleanModelDisplayName('gemini-4-hydrogen-medium'), 'Gemini 4 Hydrogen (Medium)');
assert.equal(formatCleanModelDisplayName('gemini-4-hydrogen-tiered-high'), 'Gemini 4 Hydrogen (High)');
assert.equal(formatCleanModelDisplayName('claude-opus-5-5-medium'), 'Claude Opus 5.5 (Medium)');
assert.equal(formatCleanModelDisplayName('gpt-6.3-astra', 'medium'), 'GPT-6.3-Astra (Medium)');
assert.equal(formatCleanModelDisplayName('openai/gpt-6.3-astra', 'high'), 'GPT-6.3-Astra (High)');
assert.equal(formatCleanModelDisplayName('Codex · GPT-5.2 (medium)'), 'GPT-5.2 (medium)');
assert.equal(formatCleanModelDisplayName('flash'), 'Flash (Fast)');
assert.equal(formatCleanModelDisplayName('inherit'), 'Inherited');

assert.equal(extractReasoningFromModelSlug('gemini-4-hydrogen-medium'), 'medium');
assert.equal(extractReasoningFromModelSlug('Gemini 4 Neon (High)'), 'high');
assert.equal(extractReasoningFromModelSlug('gpt-6.3-astra'), undefined);

console.log('Thread activity domain tests passed.');

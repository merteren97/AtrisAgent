import assert from 'node:assert/strict';
import test from 'node:test';
import type { ManualAgent } from '@/stores/manual-store';
import {
  activityNotice,
  conversationActivity,
  forgetManualActivity,
  markManualClosed,
  markManualLaunch,
  shouldUpdateActivityEntry,
  useManualActivity,
  type AgentActivity,
} from './manual-activity';

const codexAgent = (id = 'agent-1'): ManualAgent => ({
  id,
  conversationId: 'conv-1',
  cwd: '/workspace',
  name: 'Codex',
  runtimeType: 'codex',
  accountProfileId: 'acc-1',
  model: 'gpt-5',
  catalogId: 'codex:gpt-5',
  providerSessionId: 'thread-1',
  createdAt: '2026-01-01T00:00:00.000Z',
});

test('activityNotice and conversationActivity report attention while pending and clear when answered', () => {
  const now = Date.parse('2026-01-01T00:01:00.000Z');
  const attentionAt = '2026-01-01T00:00:55.000Z';
  const attentionItem: AgentActivity = {
    lifecycle: 'open',
    state: 'attention',
    at: attentionAt,
    checkedAt: now - 1000,
  };

  assert.equal(activityNotice(attentionItem, undefined, now), 'attention');
  assert.equal(activityNotice(attentionItem, `attention:${attentionAt}`, now), null);
  assert.deepEqual(
    conversationActivity([codexAgent()], { 'agent-1': attentionItem }, now),
    { text: 'Needs your attention', kind: 'attention' },
  );

  const workingItem: AgentActivity = {
    lifecycle: 'open',
    state: 'working',
    at: '2026-01-01T00:00:59.000Z',
    checkedAt: now,
  };
  assert.equal(activityNotice(workingItem, `attention:${attentionAt}`, now), null);
  assert.deepEqual(
    conversationActivity([codexAgent()], { 'agent-1': workingItem }, now),
    { text: 'Processing', kind: 'working' },
  );

  const completedItem: AgentActivity = {
    lifecycle: 'open',
    state: 'completed',
    at: '2026-01-01T00:00:59.000Z',
    checkedAt: now,
  };
  assert.equal(activityNotice(completedItem, `attention:${attentionAt}`, now), 'completed');
  assert.deepEqual(
    conversationActivity([codexAgent()], { 'agent-1': completedItem }, now),
    { text: 'Turns finished just now', kind: 'completed' },
  );
});

test('markManualLaunch, markManualClosed, and forgetManualActivity reset stale state', () => {
  useManualActivity.setState({
    agents: {
      'agent-1': { lifecycle: 'open', state: 'attention', at: '2026-01-01T00:00:00.000Z', checkedAt: Date.now() },
    },
    launched: {},
  });

  markManualLaunch('agent-1');
  assert.equal(useManualActivity.getState().agents['agent-1']?.state, 'unknown');
  assert.equal(useManualActivity.getState().agents['agent-1']?.lifecycle, 'open');

  markManualClosed('agent-1');
  assert.equal(useManualActivity.getState().agents['agent-1']?.state, 'unknown');
  assert.equal(useManualActivity.getState().agents['agent-1']?.lifecycle, 'closed');

  forgetManualActivity('agent-1');
  assert.equal(useManualActivity.getState().agents['agent-1'], undefined);
  assert.equal(useManualActivity.getState().launched['agent-1'], undefined);
});

test('shouldUpdateActivityEntry throttles unchanged polls for 8s unless queued prompts exist', () => {
  const base: AgentActivity = {
    lifecycle: 'open',
    state: 'completed',
    at: '2026-01-01T00:00:00.000Z',
    checkedAt: 1000,
  };
  const freshUnchanged: AgentActivity = { ...base, checkedAt: 4000 };
  const staleUnchanged: AgentActivity = { ...base, checkedAt: 9000 };
  const changedState: AgentActivity = { ...base, state: 'working', checkedAt: 2000 };

  assert.equal(shouldUpdateActivityEntry(base, freshUnchanged, false), false);
  assert.equal(shouldUpdateActivityEntry(base, freshUnchanged, true), true);
  assert.equal(shouldUpdateActivityEntry(base, staleUnchanged, false), true);
  assert.equal(shouldUpdateActivityEntry(base, changedState, false), true);
  assert.equal(shouldUpdateActivityEntry(undefined, freshUnchanged, false), true);
});

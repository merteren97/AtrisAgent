import assert from 'node:assert/strict';
import { normalizeColorPalette } from '../lib/theme-palettes';
import { normalizeAgentProfileSelections, useSettingsStore } from './settings-store';

assert.equal(useSettingsStore.getState().colorPalette, 'graphite', 'default colorPalette is graphite');
assert.equal(normalizeColorPalette(undefined), 'graphite', 'normalizeColorPalette(undefined) falls back to graphite');

assert.deepEqual(
  normalizeAgentProfileSelections({ orchestrator: ' orch-profile ', builder: 'builder-profile', admin: 'ignored', qa: '' }),
  { orchestrator: 'orch-profile', builder: 'builder-profile' },
  'persisted profile selections are limited to fixed roles',
);

useSettingsStore.setState({ agentProfileIds: {} });
useSettingsStore.getState().setAgentProfileId('reviewer', ' reviewer-profile ');
assert.deepEqual(useSettingsStore.getState().agentProfileIds, { reviewer: 'reviewer-profile' }, 'profile selection is trimmed and persisted in settings state');
useSettingsStore.getState().setAgentProfileId('reviewer', null);
assert.deepEqual(useSettingsStore.getState().agentProfileIds, {}, 'clearing a profile restores the runtime default');

console.log('settings agent profile tests passed');

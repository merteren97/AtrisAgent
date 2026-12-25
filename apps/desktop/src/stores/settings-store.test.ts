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

assert.equal(useSettingsStore.getState().chatWidthPreset, 'balanced', 'default chatWidthPreset is balanced');
assert.equal(useSettingsStore.getState().chatWidthPx, 860, 'default chatWidthPx is 860');
assert.equal(useSettingsStore.getState().alignComposerWithChat, true, 'composer aligns with chat width by default');
assert.equal(useSettingsStore.getState().chatFontSize, 14, 'default chatFontSize is 14');

useSettingsStore.getState().setChatWidthPx(940);
assert.equal(useSettingsStore.getState().chatWidthPreset, 'custom');
assert.equal(useSettingsStore.getState().chatWidthPx, 940);

useSettingsStore.getState().setChatWidthPreset('wide');
assert.equal(useSettingsStore.getState().chatWidthPreset, 'wide');
assert.equal(useSettingsStore.getState().chatWidthPx, 1060);

useSettingsStore.getState().setChatFontSize(17);
useSettingsStore.getState().setChatLineHeight('relaxed');
useSettingsStore.getState().setChatFontFamily('serif');
useSettingsStore.getState().setChatTextTone('high-clarity');
useSettingsStore.getState().setChatCustomTextColor('dark', '#F0F4F8');
assert.equal(useSettingsStore.getState().chatFontSize, 17);
assert.equal(useSettingsStore.getState().chatLineHeight, 'relaxed');
assert.equal(useSettingsStore.getState().chatFontFamily, 'serif');
assert.equal(useSettingsStore.getState().chatTextTone, 'high-clarity');
assert.equal(useSettingsStore.getState().chatCustomTextColorDark, '#f0f4f8');
assert.equal(useSettingsStore.getState().chatCustomTextColorLight, null);

useSettingsStore.getState().resetChatDisplay();
assert.equal(useSettingsStore.getState().chatWidthPreset, 'balanced');
assert.equal(useSettingsStore.getState().chatWidthPx, 860);
assert.equal(useSettingsStore.getState().chatFontSize, 14);
assert.equal(useSettingsStore.getState().chatCustomTextColorDark, null);

console.log('settings agent profile and chat display tests passed');

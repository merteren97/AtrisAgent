import assert from 'node:assert/strict';
import {
  CHAT_FONT_SIZE_MAX_PX,
  CHAT_FONT_SIZE_MIN_PX,
  CHAT_WIDTH_MAX_PX,
  CHAT_WIDTH_MIN_PX,
  clampChatFontSize,
  clampChatWidthPx,
  contrastRatio,
  DEFAULT_CHAT_DISPLAY_PREFERENCES,
  normalizeHexColor,
  presetForWidthPx,
  resolveChatDisplayCssVars,
} from './chat-display';

assert.equal(clampChatWidthPx(100), CHAT_WIDTH_MIN_PX, 'width clamps to minimum');
assert.equal(clampChatWidthPx(5000), CHAT_WIDTH_MAX_PX, 'width clamps to maximum');
assert.equal(clampChatWidthPx(853), 860, 'width snaps to 20px steps');
assert.equal(presetForWidthPx(740), 'focused');
assert.equal(presetForWidthPx(860), 'balanced');
assert.equal(presetForWidthPx(1060), 'wide');
assert.equal(presetForWidthPx(920), 'custom');

assert.equal(clampChatFontSize(8), CHAT_FONT_SIZE_MIN_PX);
assert.equal(clampChatFontSize(28), CHAT_FONT_SIZE_MAX_PX);
assert.equal(clampChatFontSize(15.6), 16);

assert.equal(normalizeHexColor('#ABC'), '#aabbcc');
assert.equal(normalizeHexColor(' #Ff00aa '), '#ff00aa');
assert.equal(normalizeHexColor('not-a-color'), null);

const defaultsDark = resolveChatDisplayCssVars(DEFAULT_CHAT_DISPLAY_PREFERENCES, 'dark');
assert.equal(defaultsDark['--chat-column-max-width'], '860px');
assert.equal(defaultsDark['--chat-composer-max-width'], '860px');
assert.equal(defaultsDark['--chat-font-size'], '14px');
assert.equal(defaultsDark['--chat-line-height'], '1.65');

const unalignedFull = resolveChatDisplayCssVars(
  {
    ...DEFAULT_CHAT_DISPLAY_PREFERENCES,
    chatWidthPreset: 'focused',
    chatWidthPx: 740,
    alignComposerWithChat: false,
    chatTextTone: 'high-clarity',
  },
  'dark',
);
assert.equal(unalignedFull['--chat-column-max-width'], '740px');
assert.equal(unalignedFull['--chat-composer-max-width'], '1152px');
assert.equal(unalignedFull['--chat-text-color'], '#f8fafc');

const modeScopedCustom = {
  ...DEFAULT_CHAT_DISPLAY_PREFERENCES,
  chatCustomTextColorDark: '#fef08a',
  chatCustomTextColorLight: null,
};
assert.equal(resolveChatDisplayCssVars(modeScopedCustom, 'dark')['--chat-text-color'], '#fef08a');
assert.equal(
  resolveChatDisplayCssVars(modeScopedCustom, 'light')['--chat-text-color'],
  'hsl(var(--foreground) / 0.92)',
  'dark custom color must not override light mode text color',
);

assert.ok(contrastRatio('#ffffff', '#15181c') > 15, 'white on dark canvas has high contrast');
assert.ok(contrastRatio('#202731', '#15181c') < 2, 'dark text on dark canvas has low contrast');

console.log('chat display preference tests passed');

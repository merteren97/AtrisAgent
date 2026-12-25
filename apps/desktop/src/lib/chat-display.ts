import { COLOR_PALETTES, type ColorPalette } from './theme-palettes';

export type ChatWidthPreset = 'focused' | 'balanced' | 'wide' | 'full' | 'custom';
export type ChatLineHeight = 'compact' | 'balanced' | 'relaxed';
export type ChatFontFamily = 'sans' | 'system' | 'serif' | 'mono';
export type ChatTextTone = 'standard' | 'high-clarity' | 'soft-warm';

export interface ChatDisplayPreferences {
  chatWidthPreset: ChatWidthPreset;
  chatWidthPx: number;
  alignComposerWithChat: boolean;
  chatFontSize: number;
  chatLineHeight: ChatLineHeight;
  chatFontFamily: ChatFontFamily;
  chatTextTone: ChatTextTone;
  chatCustomTextColorDark: string | null;
  chatCustomTextColorLight: string | null;
}

export const CHAT_WIDTH_MIN_PX = 620;
export const CHAT_WIDTH_MAX_PX = 1400;
export const CHAT_WIDTH_STEP_PX = 20;

export const CHAT_FONT_SIZE_MIN_PX = 12;
export const CHAT_FONT_SIZE_MAX_PX = 20;

export const CHAT_WIDTH_PRESETS: ReadonlyArray<{
  id: Exclude<ChatWidthPreset, 'custom'>;
  label: string;
  description: string;
  px: number | null;
}> = [
  { id: 'focused', label: 'Focused', description: 'Centered reading column', px: 740 },
  { id: 'balanced', label: 'Balanced', description: 'Comfortable margins on wide screens', px: 860 },
  { id: 'wide', label: 'Wide', description: 'More room for code & tables', px: 1060 },
  { id: 'full', label: 'Full', description: 'Use the full chat width', px: null },
];

export const CHAT_LINE_HEIGHT_OPTIONS: ReadonlyArray<{
  id: ChatLineHeight;
  label: string;
  value: number;
}> = [
  { id: 'compact', label: 'Compact', value: 1.5 },
  { id: 'balanced', label: 'Balanced', value: 1.65 },
  { id: 'relaxed', label: 'Relaxed', value: 1.85 },
];

export const CHAT_FONT_FAMILY_OPTIONS: ReadonlyArray<{
  id: ChatFontFamily;
  label: string;
  sample: string;
  stack: string;
}> = [
  {
    id: 'sans',
    label: 'Default Sans',
    sample: 'Inter',
    stack: "'Inter', ui-sans-serif, system-ui, sans-serif",
  },
  {
    id: 'system',
    label: 'System UI',
    sample: 'System',
    stack: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
  },
  {
    id: 'serif',
    label: 'Reading Serif',
    sample: 'Georgia',
    stack: "ui-serif, Georgia, Cambria, 'Times New Roman', Times, serif",
  },
  {
    id: 'mono',
    label: 'Monospace',
    sample: 'Mono',
    stack: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  },
];

export const CHAT_TEXT_TONE_OPTIONS: ReadonlyArray<{
  id: ChatTextTone;
  label: string;
  description: string;
}> = [
  { id: 'standard', label: 'Standard', description: 'Matches your active color palette' },
  { id: 'high-clarity', label: 'High clarity', description: 'Crisper, higher-contrast text and code' },
  { id: 'soft-warm', label: 'Soft warm', description: 'Gentler warm tint for long reading sessions' },
];

export const DEFAULT_CHAT_DISPLAY_PREFERENCES: ChatDisplayPreferences = {
  chatWidthPreset: 'balanced',
  chatWidthPx: 860,
  alignComposerWithChat: true,
  chatFontSize: 14,
  chatLineHeight: 'balanced',
  chatFontFamily: 'sans',
  chatTextTone: 'standard',
  chatCustomTextColorDark: null,
  chatCustomTextColorLight: null,
};

export function clampChatWidthPx(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_CHAT_DISPLAY_PREFERENCES.chatWidthPx;
  const snapped = Math.round(num / CHAT_WIDTH_STEP_PX) * CHAT_WIDTH_STEP_PX;
  return Math.max(CHAT_WIDTH_MIN_PX, Math.min(CHAT_WIDTH_MAX_PX, snapped));
}

export function clampChatFontSize(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_CHAT_DISPLAY_PREFERENCES.chatFontSize;
  return Math.max(CHAT_FONT_SIZE_MIN_PX, Math.min(CHAT_FONT_SIZE_MAX_PX, Math.round(num)));
}

export function normalizeChatWidthPreset(value: unknown): ChatWidthPreset {
  if (value === 'focused' || value === 'balanced' || value === 'wide' || value === 'full' || value === 'custom') {
    return value;
  }
  return DEFAULT_CHAT_DISPLAY_PREFERENCES.chatWidthPreset;
}

export function normalizeChatLineHeight(value: unknown): ChatLineHeight {
  if (value === 'compact' || value === 'balanced' || value === 'relaxed') return value;
  return DEFAULT_CHAT_DISPLAY_PREFERENCES.chatLineHeight;
}

export function normalizeChatFontFamily(value: unknown): ChatFontFamily {
  if (value === 'sans' || value === 'system' || value === 'serif' || value === 'mono') return value;
  return DEFAULT_CHAT_DISPLAY_PREFERENCES.chatFontFamily;
}

export function normalizeChatTextTone(value: unknown): ChatTextTone {
  if (value === 'standard' || value === 'high-clarity' || value === 'soft-warm') return value;
  return DEFAULT_CHAT_DISPLAY_PREFERENCES.chatTextTone;
}

export function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  if (/^#[0-9a-f]{3}$/.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return null;
}

export function presetForWidthPx(px: number): ChatWidthPreset {
  const clamped = clampChatWidthPx(px);
  const match = CHAT_WIDTH_PRESETS.find((preset) => preset.px === clamped);
  return match ? match.id : 'custom';
}

export function widthPxForPreset(preset: ChatWidthPreset, fallbackPx: number): number {
  const match = CHAT_WIDTH_PRESETS.find((item) => item.id === preset);
  if (match && match.px !== null) return match.px;
  return clampChatWidthPx(fallbackPx);
}

export function resolveChatDisplayCssVars(
  prefs: ChatDisplayPreferences,
  mode: 'light' | 'dark',
): Record<string, string> {
  const preset = normalizeChatWidthPreset(prefs.chatWidthPreset);
  const widthPx = widthPxForPreset(preset, prefs.chatWidthPx);
  const columnMaxWidth = preset === 'full' ? '100%' : `${widthPx}px`;
  const composerMaxWidth = prefs.alignComposerWithChat
    ? columnMaxWidth
    : preset === 'full'
      ? '100%'
      : '1152px';
  const fontSize = clampChatFontSize(prefs.chatFontSize);
  const lineHeightOption = CHAT_LINE_HEIGHT_OPTIONS.find((item) => item.id === normalizeChatLineHeight(prefs.chatLineHeight))
    ?? CHAT_LINE_HEIGHT_OPTIONS[1];
  const fontFamilyOption = CHAT_FONT_FAMILY_OPTIONS.find((item) => item.id === normalizeChatFontFamily(prefs.chatFontFamily))
    ?? CHAT_FONT_FAMILY_OPTIONS[0];
  const tone = normalizeChatTextTone(prefs.chatTextTone);
  const customHex = mode === 'dark'
    ? normalizeHexColor(prefs.chatCustomTextColorDark)
    : normalizeHexColor(prefs.chatCustomTextColorLight);

  let textColor: string;
  let headingColor: string;
  if (customHex) {
    textColor = customHex;
    headingColor = customHex;
  } else if (tone === 'high-clarity') {
    textColor = mode === 'dark' ? '#f8fafc' : '#0b1019';
    headingColor = mode === 'dark' ? '#ffffff' : '#05080f';
  } else if (tone === 'soft-warm') {
    textColor = mode === 'dark' ? '#ede6da' : '#2d2620';
    headingColor = mode === 'dark' ? '#f7f2e8' : '#1e1915';
  } else {
    textColor = 'hsl(var(--foreground) / 0.92)';
    headingColor = 'hsl(var(--foreground))';
  }

  return {
    '--chat-column-max-width': columnMaxWidth,
    '--chat-composer-max-width': composerMaxWidth,
    '--chat-font-size': `${fontSize}px`,
    '--chat-line-height': String(lineHeightOption.value),
    '--chat-font-family': fontFamilyOption.stack,
    '--chat-text-color': textColor,
    '--chat-heading-color': headingColor,
  };
}

function relativeLuminance(hex: string): number {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return 0;
  const r = parseInt(normalized.slice(1, 3), 16) / 255;
  const g = parseInt(normalized.slice(3, 5), 16) / 255;
  const b = parseInt(normalized.slice(5, 7), 16) / 255;
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

export function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = relativeLuminance(foregroundHex);
  const l2 = relativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function paletteCanvasHex(palette: ColorPalette, mode: 'light' | 'dark'): string {
  const entry = COLOR_PALETTES.find((item) => item.id === palette) ?? COLOR_PALETTES[0];
  return entry[mode].canvas;
}

export function paletteDefaultTextHex(palette: ColorPalette, mode: 'light' | 'dark'): string {
  const entry = COLOR_PALETTES.find((item) => item.id === palette) ?? COLOR_PALETTES[0];
  return entry[mode].text;
}

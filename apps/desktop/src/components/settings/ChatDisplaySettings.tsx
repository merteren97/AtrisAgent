import { useEffect, useMemo, useState } from 'react';
import { useTheme } from 'next-themes';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertTriangle,
  AlignCenter,
  Check,
  Minus,
  Plus,
  RotateCcw,
  Sparkles,
  Type,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import {
  CHAT_FONT_FAMILY_OPTIONS,
  CHAT_FONT_SIZE_MAX_PX,
  CHAT_FONT_SIZE_MIN_PX,
  CHAT_LINE_HEIGHT_OPTIONS,
  CHAT_TEXT_TONE_OPTIONS,
  CHAT_WIDTH_MAX_PX,
  CHAT_WIDTH_MIN_PX,
  CHAT_WIDTH_PRESETS,
  CHAT_WIDTH_STEP_PX,
  contrastRatio,
  DEFAULT_CHAT_DISPLAY_PREFERENCES,
  normalizeHexColor,
  paletteCanvasHex,
  paletteDefaultTextHex,
  type ChatWidthPreset,
} from '@/lib/chat-display';
import { useSettingsStore } from '@/stores/settings-store';
import { useI18n } from '@/stores/language-store';
import { cn } from '@/lib/utils';

const DARK_SWATCHES = ['#ffffff', '#e6edf3', '#ede6da', '#d8e8f8'];
const LIGHT_SWATCHES = ['#0b1019', '#1f2937', '#2d2620', '#123047'];

export function ChatDisplaySettings() {
  const { t } = useI18n();
  const { resolvedTheme } = useTheme();
  const mode: 'light' | 'dark' = resolvedTheme === 'light' ? 'light' : 'dark';

  const {
    colorPalette,
    chatWidthPreset,
    chatWidthPx,
    alignComposerWithChat,
    chatFontSize,
    chatLineHeight,
    chatFontFamily,
    chatTextTone,
    chatCustomTextColorDark,
    chatCustomTextColorLight,
    setChatWidthPreset,
    setChatWidthPx,
    setAlignComposerWithChat,
    setChatFontSize,
    setChatLineHeight,
    setChatFontFamily,
    setChatTextTone,
    setChatCustomTextColor,
    resetChatDisplay,
  } = useSettingsStore(
    useShallow((state) => ({
      colorPalette: state.colorPalette,
      chatWidthPreset: state.chatWidthPreset,
      chatWidthPx: state.chatWidthPx,
      alignComposerWithChat: state.alignComposerWithChat,
      chatFontSize: state.chatFontSize,
      chatLineHeight: state.chatLineHeight,
      chatFontFamily: state.chatFontFamily,
      chatTextTone: state.chatTextTone,
      chatCustomTextColorDark: state.chatCustomTextColorDark,
      chatCustomTextColorLight: state.chatCustomTextColorLight,
      setChatWidthPreset: state.setChatWidthPreset,
      setChatWidthPx: state.setChatWidthPx,
      setAlignComposerWithChat: state.setAlignComposerWithChat,
      setChatFontSize: state.setChatFontSize,
      setChatLineHeight: state.setChatLineHeight,
      setChatFontFamily: state.setChatFontFamily,
      setChatTextTone: state.setChatTextTone,
      setChatCustomTextColor: state.setChatCustomTextColor,
      resetChatDisplay: state.resetChatDisplay,
    })),
  );

  const activeCustomColor = mode === 'dark' ? chatCustomTextColorDark : chatCustomTextColorLight;
  const fallbackColor = paletteDefaultTextHex(colorPalette, mode);
  const pickerColor = activeCustomColor || fallbackColor;
  const [hexDraft, setHexDraft] = useState(pickerColor);

  useEffect(() => {
    setHexDraft(pickerColor);
  }, [pickerColor]);

  const isCustomized =
    chatWidthPreset !== DEFAULT_CHAT_DISPLAY_PREFERENCES.chatWidthPreset
    || chatWidthPx !== DEFAULT_CHAT_DISPLAY_PREFERENCES.chatWidthPx
    || alignComposerWithChat !== DEFAULT_CHAT_DISPLAY_PREFERENCES.alignComposerWithChat
    || chatFontSize !== DEFAULT_CHAT_DISPLAY_PREFERENCES.chatFontSize
    || chatLineHeight !== DEFAULT_CHAT_DISPLAY_PREFERENCES.chatLineHeight
    || chatFontFamily !== DEFAULT_CHAT_DISPLAY_PREFERENCES.chatFontFamily
    || chatTextTone !== DEFAULT_CHAT_DISPLAY_PREFERENCES.chatTextTone
    || chatCustomTextColorDark !== null
    || chatCustomTextColorLight !== null;

  const canvasHex = paletteCanvasHex(colorPalette, mode);
  const activeContrast = useMemo(() => {
    if (!activeCustomColor) return null;
    return contrastRatio(activeCustomColor, canvasHex);
  }, [activeCustomColor, canvasHex]);

  // Visual percentage inside the compact preview frame so width presets are immediately legible.
  const previewColumnPercent =
    chatWidthPreset === 'full'
      ? 100
      : Math.round(52 + ((chatWidthPx - CHAT_WIDTH_MIN_PX) / (CHAT_WIDTH_MAX_PX - CHAT_WIDTH_MIN_PX)) * 44);

  const quickSwatches = mode === 'dark' ? DARK_SWATCHES : LIGHT_SWATCHES;

  const handleHexChange = (raw: string) => {
    setHexDraft(raw);
    const normalized = normalizeHexColor(raw);
    if (normalized) {
      setChatCustomTextColor(mode, normalized);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <CardTitle className="flex items-center gap-2 text-base">
              <Type className="h-4 w-4 text-primary" />
              {t('Chat reading & typography')}
            </CardTitle>
            <CardDescription className="mt-1">
              {t('Customize reading width, centering, font size, spacing and text clarity across Manual, Orchestrator and Planning chats. Changes save automatically.')}
            </CardDescription>
          </div>
          {isCustomized && (
            <Button type="button" variant="outline" size="sm" className="h-8 shrink-0 gap-1.5 self-start text-xs" onClick={resetChatDisplay}>
              <RotateCcw className="h-3.5 w-3.5" />
              {t('Reset to defaults')}
            </Button>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-6">
        {/* Live interactive preview */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{t('Live chat preview')}</span>
            <span className="tabular-nums">
              {chatWidthPreset === 'full' ? t('Full width') : `${chatWidthPx} px`}
              {' · '}
              {chatFontSize} px
            </span>
          </div>
          <div
            data-chat-preview
            className="overflow-hidden rounded-xl border border-border bg-background p-3 sm:p-4"
          >
            <div
              className="mx-auto transition-[width] duration-150 motion-reduce:transition-none"
              style={{ width: `${previewColumnPercent}%` }}
            >
              <div className="space-y-3 rounded-lg border border-dashed border-border/70 bg-card/30 px-4 py-3">
                <div className="atris-chat-prose space-y-2">
                  <div data-chat-heading className="text-[1.07em] font-semibold leading-snug">
                    {t('Centered reading preview')}
                  </div>
                  <p data-chat-body className="m-0">
                    {t('Messages stay comfortably centered instead of hugging the screen edges. Inline code like')}{' '}
                    <code className="rounded border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[0.9em]">
                      manual_terminal.rs
                    </code>{' '}
                    {t('and headings scale together with your font settings.')}
                  </p>
                </div>
                <div className="ml-auto w-fit max-w-[85%] rounded-xl bg-secondary px-3 py-2">
                  <p className="atris-chat-prose m-0">{t('Looks much cleaner and easier to read.')}</p>
                </div>
              </div>
            </div>
            <div
              className="mx-auto mt-2.5 flex items-center justify-between rounded-lg border border-border/80 bg-card px-3 py-1.5 text-[11px] text-muted-foreground transition-[width] duration-150 motion-reduce:transition-none"
              style={{ width: alignComposerWithChat ? `${previewColumnPercent}%` : '100%' }}
            >
              <span className="truncate">{t('Message this agent…')}</span>
              <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                {alignComposerWithChat ? t('Aligned') : t('Wide')}
              </span>
            </div>
          </div>
        </div>

        {/* Reading width & centering */}
        <section className="space-y-3 border-t border-border pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="flex items-center gap-1.5 text-sm font-medium">
                <AlignCenter className="h-3.5 w-3.5 text-primary" />
                {t('Chat column width')}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t('Choose a centered reading width or fine-tune the exact column size.')}
              </p>
            </div>
            <Badge variant="secondary" className="tabular-nums">
              {chatWidthPreset === 'full' ? t('Full') : `${chatWidthPx} px`}
            </Badge>
          </div>

          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4" role="radiogroup" aria-label={t('Chat column width')}>
            {CHAT_WIDTH_PRESETS.map((preset) => {
              const selected = chatWidthPreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setChatWidthPreset(preset.id as ChatWidthPreset)}
                  className={cn(
                    'flex flex-col rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    selected ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted/30',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">{t(preset.label)}</span>
                    <span className="text-[11px] tabular-nums text-muted-foreground">
                      {preset.px ? `${preset.px}px` : '100%'}
                    </span>
                  </div>
                  <span className="mt-1 text-[11px] leading-snug text-muted-foreground">{t(preset.description)}</span>
                </button>
              );
            })}
          </div>

          <div className="rounded-xl border border-border/70 bg-muted/20 px-4 py-3">
            <div className="mb-2 flex items-center justify-between gap-2 text-xs">
              <label htmlFor="chat-width-slider" className="font-medium text-foreground">
                {t('Fine-tune width')}
              </label>
              <span className="tabular-nums text-muted-foreground">
                {chatWidthPreset === 'full'
                  ? t('Drag slider to set a custom centered width')
                  : `${chatWidthPx} px`}
              </span>
            </div>
            <input
              id="chat-width-slider"
              type="range"
              min={CHAT_WIDTH_MIN_PX}
              max={CHAT_WIDTH_MAX_PX}
              step={CHAT_WIDTH_STEP_PX}
              value={chatWidthPx}
              onChange={(event) => setChatWidthPx(Number(event.target.value))}
              className="h-2 w-full cursor-pointer accent-primary"
            />
            <div className="mt-1 flex justify-between text-[10px] tabular-nums text-muted-foreground">
              <span>{CHAT_WIDTH_MIN_PX}px</span>
              <span>860px</span>
              <span>1060px</span>
              <span>{CHAT_WIDTH_MAX_PX}px</span>
            </div>
          </div>

          <div className="flex items-center justify-between gap-4 rounded-xl border border-border/70 p-3.5">
            <div className="min-w-0">
              <div className="text-sm font-medium">{t('Align message box with chat width')}</div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {t('Keep the bottom composer and status bar centered at the same width as messages.')}
              </div>
            </div>
            <Switch checked={alignComposerWithChat} onCheckedChange={setAlignComposerWithChat} />
          </div>
        </section>

        {/* Typography: font size, line height, font family */}
        <section className="space-y-4 border-t border-border pt-5">
          <div>
            <p className="text-sm font-medium">{t('Font & spacing')}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('Adjust text size, line spacing and typeface for comfortable reading.')}
            </p>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            {/* Font size */}
            <div className="rounded-xl border border-border/70 p-3.5">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <label htmlFor="chat-font-size-slider" className="text-xs font-medium text-foreground">
                  {t('Font size')}
                </label>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="h-6 w-6"
                    aria-label={t('Decrease font size')}
                    disabled={chatFontSize <= CHAT_FONT_SIZE_MIN_PX}
                    onClick={() => setChatFontSize(chatFontSize - 1)}
                  >
                    <Minus className="h-3 w-3" />
                  </Button>
                  <span className="min-w-[3.25rem] text-center text-xs font-semibold tabular-nums">
                    {chatFontSize} px
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="h-6 w-6"
                    aria-label={t('Increase font size')}
                    disabled={chatFontSize >= CHAT_FONT_SIZE_MAX_PX}
                    onClick={() => setChatFontSize(chatFontSize + 1)}
                  >
                    <Plus className="h-3 w-3" />
                  </Button>
                </div>
              </div>
              <input
                id="chat-font-size-slider"
                type="range"
                min={CHAT_FONT_SIZE_MIN_PX}
                max={CHAT_FONT_SIZE_MAX_PX}
                step={1}
                value={chatFontSize}
                onChange={(event) => setChatFontSize(Number(event.target.value))}
                className="h-2 w-full cursor-pointer accent-primary"
              />
              <div className="mt-1 flex justify-between text-[10px] tabular-nums text-muted-foreground">
                <span>{CHAT_FONT_SIZE_MIN_PX}px</span>
                <span>14px</span>
                <span>16px</span>
                <span>{CHAT_FONT_SIZE_MAX_PX}px</span>
              </div>
            </div>

            {/* Line spacing */}
            <div className="flex flex-col justify-between rounded-xl border border-border/70 p-3.5">
              <div className="mb-2.5">
                <span className="text-xs font-medium text-foreground">{t('Line spacing')}</span>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {t('Controls vertical breathing room between lines of text.')}
                </p>
              </div>
              <div role="radiogroup" aria-label={t('Line spacing')} className="grid grid-cols-3 gap-1.5 rounded-lg border border-border bg-muted/30 p-1">
                {CHAT_LINE_HEIGHT_OPTIONS.map((option) => {
                  const selected = chatLineHeight === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setChatLineHeight(option.id)}
                      className={cn(
                        'rounded-md px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        selected
                          ? 'bg-background text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {t(option.label)}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Font family */}
          <div>
            <span className="mb-2 block text-xs font-medium text-foreground">{t('Font family')}</span>
            <div role="radiogroup" aria-label={t('Font family')} className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {CHAT_FONT_FAMILY_OPTIONS.map((option) => {
                const selected = chatFontFamily === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setChatFontFamily(option.id)}
                    className={cn(
                      'flex flex-col rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      selected ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted/30',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-base font-semibold text-foreground" style={{ fontFamily: option.stack }}>
                        Aa
                      </span>
                      {selected && <Check className="h-3.5 w-3.5 text-primary" />}
                    </div>
                    <span className="mt-1.5 text-xs font-medium text-foreground">{t(option.label)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        {/* Text clarity & optional Light/Dark-safe custom text color */}
        <section className="space-y-4 border-t border-border pt-5">
          <div>
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <Sparkles className="h-3.5 w-3.5 text-primary" />
              {t('Text clarity & color')}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('Choose a readability tone or set an optional custom text color for your current appearance mode.')}
            </p>
          </div>

          <div role="radiogroup" aria-label={t('Text clarity profile')} className="grid gap-2 sm:grid-cols-3">
            {CHAT_TEXT_TONE_OPTIONS.map((option) => {
              const selected = !activeCustomColor && chatTextTone === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => {
                    setChatTextTone(option.id);
                    if (activeCustomColor) setChatCustomTextColor(mode, null);
                  }}
                  className={cn(
                    'flex flex-col rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    selected ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted/30',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">{t(option.label)}</span>
                    {selected && <Check className="h-3.5 w-3.5 text-primary" />}
                  </div>
                  <span className="mt-1 text-[11px] leading-snug text-muted-foreground">{t(option.description)}</span>
                </button>
              );
            })}
          </div>

          {/* Custom text color (per Light/Dark mode) */}
          <div className="rounded-xl border border-border/70 p-3.5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {mode === 'dark' ? t('Custom text color (Dark mode)') : t('Custom text color (Light mode)')}
                  </span>
                  {activeCustomColor && activeContrast !== null && (
                    <Badge
                      variant={activeContrast >= 4.5 ? 'secondary' : 'destructive'}
                      className="h-5 gap-1 px-1.5 text-[10px] tabular-nums"
                    >
                      {activeContrast < 4.5 && <AlertTriangle className="h-3 w-3" />}
                      {activeContrast >= 7
                        ? `AAA ${activeContrast.toFixed(1)}:1`
                        : activeContrast >= 4.5
                          ? `AA ${activeContrast.toFixed(1)}:1`
                          : t('Low contrast ({ratio}:1)', { ratio: activeContrast.toFixed(1) })}
                    </Badge>
                  )}
                </div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {t('Saved separately for Light and Dark modes so switching themes stays legible.')}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1">
                  {quickSwatches.map((hex) => {
                    const selected = activeCustomColor === hex;
                    return (
                      <button
                        key={hex}
                        type="button"
                        aria-label={t('Use text color {color}', { color: hex })}
                        title={hex}
                        onClick={() => setChatCustomTextColor(mode, hex)}
                        className={cn(
                          'h-6 w-6 rounded-full border transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          selected ? 'ring-2 ring-primary ring-offset-2 ring-offset-background' : 'border-border',
                        )}
                        style={{ backgroundColor: hex }}
                      />
                    );
                  })}
                </div>

                <label className="flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-input bg-background px-2 text-xs">
                  <input
                    type="color"
                    aria-label={t('Pick custom chat text color')}
                    value={pickerColor}
                    onChange={(event) => setChatCustomTextColor(mode, event.target.value)}
                    className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0"
                  />
                  <input
                    type="text"
                    aria-label={t('Custom text color hex')}
                    value={hexDraft}
                    onChange={(event) => handleHexChange(event.target.value)}
                    maxLength={7}
                    className="w-[4.5rem] bg-transparent font-mono text-xs uppercase outline-none"
                  />
                </label>

                {activeCustomColor && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 px-2 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => setChatCustomTextColor(mode, null)}
                  >
                    {t('Use theme default')}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </section>
      </CardContent>
    </Card>
  );
}

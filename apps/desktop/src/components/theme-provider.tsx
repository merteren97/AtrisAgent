import { useLayoutEffect } from 'react';
import { ThemeProvider as NextThemesProvider, useTheme, type ThemeProviderProps } from 'next-themes';
import { useShallow } from 'zustand/react/shallow';
import { resolveChatDisplayCssVars } from '@/lib/chat-display';
import { useSettingsStore } from '@/stores/settings-store';

function PaletteSync() {
  const { resolvedTheme } = useTheme();
  const {
    palette,
    chatWidthPreset,
    chatWidthPx,
    alignComposerWithChat,
    chatFontSize,
    chatLineHeight,
    chatFontFamily,
    chatTextTone,
    chatCustomTextColorDark,
    chatCustomTextColorLight,
  } = useSettingsStore(
    useShallow((state) => ({
      palette: state.colorPalette,
      chatWidthPreset: state.chatWidthPreset,
      chatWidthPx: state.chatWidthPx,
      alignComposerWithChat: state.alignComposerWithChat,
      chatFontSize: state.chatFontSize,
      chatLineHeight: state.chatLineHeight,
      chatFontFamily: state.chatFontFamily,
      chatTextTone: state.chatTextTone,
      chatCustomTextColorDark: state.chatCustomTextColorDark,
      chatCustomTextColorLight: state.chatCustomTextColorLight,
    })),
  );

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.palette = palette;
    root.dataset.chatTone = chatTextTone;
    const mode = resolvedTheme === 'light' ? 'light' : 'dark';
    const vars = resolveChatDisplayCssVars(
      {
        chatWidthPreset,
        chatWidthPx,
        alignComposerWithChat,
        chatFontSize,
        chatLineHeight,
        chatFontFamily,
        chatTextTone,
        chatCustomTextColorDark,
        chatCustomTextColorLight,
      },
      mode,
    );
    // Layout & typography vars apply directly; text/heading color resolves through
    // CSS :root/.dark cascade so Light/Dark switches stay instant without stale colors.
    root.style.setProperty('--chat-column-max-width', vars['--chat-column-max-width']);
    root.style.setProperty('--chat-composer-max-width', vars['--chat-composer-max-width']);
    root.style.setProperty('--chat-font-size', vars['--chat-font-size']);
    root.style.setProperty('--chat-line-height', vars['--chat-line-height']);
    root.style.setProperty('--chat-font-family', vars['--chat-font-family']);
    if (chatCustomTextColorDark) root.style.setProperty('--chat-custom-text-dark', chatCustomTextColorDark);
    else root.style.removeProperty('--chat-custom-text-dark');
    if (chatCustomTextColorLight) root.style.setProperty('--chat-custom-text-light', chatCustomTextColorLight);
    else root.style.removeProperty('--chat-custom-text-light');
  }, [
    palette,
    resolvedTheme,
    chatWidthPreset,
    chatWidthPx,
    alignComposerWithChat,
    chatFontSize,
    chatLineHeight,
    chatFontFamily,
    chatTextTone,
    chatCustomTextColorDark,
    chatCustomTextColorLight,
  ]);

  return null;
}

export function ThemeProvider({ children, ...props }: ThemeProviderProps) {
  return <NextThemesProvider {...props}><PaletteSync />{children}</NextThemesProvider>;
}

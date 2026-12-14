import { useEffect, useState } from 'react';

export type ThemeMode = 'dark' | 'light' | 'system';
export type PaletteId = 'default' | 'graphite' | 'ocean' | 'forest' | 'copper';

export interface PaletteOption {
  id: PaletteId;
  label: string;
  swatch: string;
}

export const PALETTE_OPTIONS: readonly PaletteOption[] = [
  { id: 'graphite', label: 'Graphite', swatch: '#8b9eb2' },
  { id: 'default', label: 'Atris', swatch: '#7c5cff' },
  { id: 'ocean', label: 'Ocean', swatch: '#38bdf8' },
  { id: 'forest', label: 'Forest', swatch: '#34d399' },
  { id: 'copper', label: 'Copper', swatch: '#f59e0b' },
] as const;

const THEME_STORAGE_KEY = 'atris.mobile.theme.v1';
const PALETTE_STORAGE_KEY = 'atris.mobile.palette.v1';

const THEME_COLOR_HEX: Record<'dark' | 'light', Record<PaletteId, string>> = {
  dark: {
    default: '#0f1117',
    graphite: '#14171a',
    ocean: '#0c1922',
    forest: '#101e18',
    copper: '#1f1914',
  },
  light: {
    default: '#fafafa',
    graphite: '#f6f7f9',
    ocean: '#f4f9fc',
    forest: '#f5faf7',
    copper: '#fbf8f4',
  },
};

function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === 'dark' || value === 'light' || value === 'system';
}

function isValidPaletteId(value: unknown): value is PaletteId {
  return (
    value === 'default' ||
    value === 'graphite' ||
    value === 'ocean' ||
    value === 'forest' ||
    value === 'copper'
  );
}

function readStoredTheme(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isValidThemeMode(raw) ? raw : 'dark';
  } catch {
    return 'dark';
  }
}

function readStoredPalette(): PaletteId {
  try {
    const raw = window.localStorage.getItem(PALETTE_STORAGE_KEY);
    return isValidPaletteId(raw) ? raw : 'graphite';
  } catch {
    return 'graphite';
  }
}

function resolveAppearance(mode: ThemeMode): 'dark' | 'light' {
  if (mode === 'dark' || mode === 'light') return mode;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'dark';
}

function applyToDocument(mode: ThemeMode, palette: PaletteId): 'dark' | 'light' {
  const resolved = resolveAppearance(mode);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(resolved);
    root.setAttribute('data-palette', palette);

    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', THEME_COLOR_HEX[resolved][palette]);
    }
  }
  return resolved;
}

interface ThemeState {
  theme: ThemeMode;
  palette: PaletteId;
  resolvedTheme: 'dark' | 'light';
}

let currentState: ThemeState = {
  theme: typeof window !== 'undefined' ? readStoredTheme() : 'dark',
  palette: typeof window !== 'undefined' ? readStoredPalette() : 'graphite',
  resolvedTheme: 'dark',
};

const listeners = new Set<(state: ThemeState) => void>();
let mediaListenerInstalled = false;

function notify(): void {
  for (const listener of listeners) {
    listener(currentState);
  }
}

function updateState(nextTheme: ThemeMode, nextPalette: PaletteId): void {
  const resolvedTheme = applyToDocument(nextTheme, nextPalette);
  currentState = { theme: nextTheme, palette: nextPalette, resolvedTheme };
  notify();
}

export function initTheme(): ThemeState {
  const theme = readStoredTheme();
  const palette = readStoredPalette();
  const resolvedTheme = applyToDocument(theme, palette);
  currentState = { theme, palette, resolvedTheme };

  if (!mediaListenerInstalled && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mediaListenerInstalled = true;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      if (currentState.theme === 'system') {
        updateState('system', currentState.palette);
      }
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
    }
  }

  return currentState;
}

export function setThemeMode(theme: ThemeMode): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  updateState(theme, currentState.palette);
}

export function setPaletteId(palette: PaletteId): void {
  try {
    window.localStorage.setItem(PALETTE_STORAGE_KEY, palette);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  updateState(currentState.theme, palette);
}

export function useTheme(): {
  theme: ThemeMode;
  palette: PaletteId;
  resolvedTheme: 'dark' | 'light';
  setTheme: (theme: ThemeMode) => void;
  setPalette: (palette: PaletteId) => void;
  palettes: readonly PaletteOption[];
} {
  const [state, setState] = useState<ThemeState>(() => currentState);

  useEffect(() => {
    listeners.add(setState);
    setState(currentState);
    return () => {
      listeners.delete(setState);
    };
  }, []);

  return {
    theme: state.theme,
    palette: state.palette,
    resolvedTheme: state.resolvedTheme,
    setTheme: setThemeMode,
    setPalette: setPaletteId,
    palettes: PALETTE_OPTIONS,
  };
}

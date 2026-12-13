import { useCallback } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { Language, TranslationDictionary, TranslationVars } from '@/i18n/types';
import { coreTr } from '@/i18n/core';
import { settingsTr } from '@/i18n/settings';
import { chatTr } from '@/i18n/chat';
import { manualTr } from '@/i18n/manual';
import { orchestratorTr } from '@/i18n/orchestrator';
import { planningTr } from '@/i18n/planning';

export type { Language, TranslationVars };

interface LanguageState {
  language: Language;
  setLanguage: (lang: Language) => void;
}

function normalizeLanguage(value: unknown): Language {
  return value === 'tr' ? 'tr' : 'en';
}

function syncDocumentLanguage(lang: Language) {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = lang;
  }
}

export const useLanguageStore = create<LanguageState>()(
  persist(
    (set) => ({
      language: 'en',
      setLanguage: (lang) => {
        const normalized = normalizeLanguage(lang);
        syncDocumentLanguage(normalized);
        set({ language: normalized });
      },
    }),
    {
      name: 'atris-language-storage',
      onRehydrateStorage: () => (state) => {
        if (state) {
          syncDocumentLanguage(normalizeLanguage(state.language));
        }
      },
    },
  ),
);

syncDocumentLanguage(useLanguageStore.getState().language);

const trTranslations: TranslationDictionary = {
  ...coreTr,
  ...settingsTr,
  ...chatTr,
  ...manualTr,
  ...orchestratorTr,
  ...planningTr,
};

function interpolate(template: string, vars?: TranslationVars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) {
      return String(vars[key]);
    }
    return match;
  });
}

export function translate(lang: Language, key: string, vars?: TranslationVars): string {
  const template = lang === 'tr' ? (trTranslations[key] ?? key) : key;
  return interpolate(template, vars);
}

export function t(key: string, vars?: TranslationVars): string {
  return translate(useLanguageStore.getState().language, key, vars);
}

export function useI18n() {
  const language = useLanguageStore((state) => state.language);
  const setLanguage = useLanguageStore((state) => state.setLanguage);
  const tr = useCallback(
    (key: string, vars?: TranslationVars) => translate(language, key, vars),
    [language],
  );
  return {
    language,
    setLanguage,
    t: tr,
    isTurkish: language === 'tr',
    locale: language === 'tr' ? 'tr-TR' : 'en-US',
  };
}

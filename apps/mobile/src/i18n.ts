import { useCallback, useEffect, useState } from 'react';

export type Locale = 'en' | 'tr';

const LOCALE_STORAGE_KEY = 'atris.mobile.locale.v1';

const EN = {
  // Navigation
  'nav.workspaces': 'Workspaces',
  'nav.activity': 'Activity',
  'nav.plan': 'Plan',
  'nav.mission': 'Mission',
  'nav.chat': 'Chat',

  // Connection states
  'connection.connected': 'Connected',
  'connection.reconnecting': 'Reconnecting...',
  'connection.authRetrying': 'Restoring session...',
  'connection.desktopOffline': 'Desktop offline',
  'connection.pendingApproval': 'Waiting for desktop approval',
  'connection.reconnectNow': 'Reconnect now',
  'connection.desktopOfflineDetail': 'Keep AtrisAgent open and online on your computer.',
  'connection.pendingApprovalDetail': 'Approve this phone in AtrisAgent desktop settings.',

  // Manual mode
  'manual.thinking': 'Thinking',
  'manual.toolCalls': 'Tool calls',
  'manual.queue': 'Queue',
  'manual.steerNow': 'Steer now',
  'manual.cancel': 'Cancel',
  'manual.swarm': 'Swarm',
  'manual.changes': 'Changes',
  'manual.undo': 'Undo',
  'manual.loadOlder': 'Load older',
  'manual.needsInput': 'Needs input',
  'manual.attachments': 'Attachments',
  'manual.copy': 'Copy',
  'manual.copied': 'Copied',
  'manual.source': 'Source',
  'manual.diagram': 'Diagram',

  // Orchestrator mode
  'mission.overview': 'Overview',
  'mission.tasks': 'Tasks',
  'mission.agents': 'Agents',
  'mission.approvals': 'Approvals',
  'mission.questions': 'Questions',
  'mission.approve': 'Approve',
  'mission.reject': 'Reject',
  'mission.sendDirective': 'Send directive',

  // Planning mode
  'plan.board': 'Board',
  'plan.document': 'Document',
  'plan.chat': 'Chat',
  'plan.runs': 'Runs',
  'plan.idea': 'Idea',
  'plan.inProgress': 'In progress',
  'plan.review': 'Review',
  'plan.done': 'Done',
  'plan.blocked': 'Blocked',
  'plan.sections': 'Sections',
  'plan.toc': 'Table of contents',
  'plan.putToWork': 'Put plan to work',
  'plan.runUpdated': 'Run updated plan',
  'plan.applyToPlan': 'Apply to plan',
  'plan.updatedSinceLastRun': 'Plan updated since last run',

  // Account & Settings
  'settings.theme': 'Theme',
  'settings.themeDark': 'Dark',
  'settings.themeLight': 'Light',
  'settings.themeSystem': 'System',
  'settings.palette': 'Palette',
  'settings.language': 'Language',
  'settings.signOut': 'Sign out',
  'settings.unpair': 'Unpair',
  'settings.pairDesktop': 'Pair desktop',
  'settings.closePanel': 'Close panel',

  // Activity
  'activity.all': 'All',
  'activity.working': 'Working',
  'activity.missions': 'Missions',
  'activity.plans': 'Plans',
  'activity.ready': 'Ready',
  'activity.idle': 'Idle',
  'activity.error': 'Needs attention',
  'activity.offline': 'Offline',
  'activity.unknown': 'Unknown',
  'activity.justNow': 'Just now',
  'activity.minutesAgo': '{n}m ago',
  'activity.hoursAgo': '{n}h ago',
  'activity.daysAgo': '{n}d ago',
  'activity.subtitle': 'Most recent active agents, missions, and plans across your desktop workspaces.',
  'activity.openHint': 'Open this conversation to continue your work.',
  'activity.emptyAll': 'No activity yet. Open a workspace on desktop to get started.',
  'activity.emptyWaiting': 'No agents need input right now.',
  'activity.emptyWorking': 'No agents are currently working.',
  'activity.emptyMissions': 'No orchestrator missions across your workspaces.',
  'activity.emptyPlans': 'No plans across your workspaces.',

  // Workspaces
  'workspace.pinned': 'Pinned',
  'workspace.other': 'Other workspaces',
  'workspace.pinnedBadge': 'Pinned',
  'workspace.workingCount': '{n} working',
  'workspace.waitingCount': '{n} needs input',
  'workspace.errorCount': '{n} attention',
  'workspace.findPlaceholder': 'Find a workspace',
  'workspace.emptySearch': 'No matching workspaces.',
} as const;

export type TranslationKey = keyof typeof EN;

const TR: Record<TranslationKey, string> = {
  // Navigation
  'nav.workspaces': 'Çalışma Alanları',
  'nav.activity': 'Etkinlik',
  'nav.plan': 'Plan',
  'nav.mission': 'Görev',
  'nav.chat': 'Sohbet',

  // Connection states
  'connection.connected': 'Bağlı',
  'connection.reconnecting': 'Yeniden bağlanıyor...',
  'connection.authRetrying': 'Oturum yenileniyor...',
  'connection.desktopOffline': 'Masaüstü çevrimdışı',
  'connection.pendingApproval': 'Masaüstü onayı bekleniyor',
  'connection.reconnectNow': 'Şimdi bağlan',
  'connection.desktopOfflineDetail': 'Bilgisayarınızda AtrisAgent uygulamasını açık ve çevrimiçi tutun.',
  'connection.pendingApprovalDetail': 'Masaüstü AtrisAgent ayarlarından bu telefonu onaylayın.',

  // Manual mode
  'manual.thinking': 'Düşünüyor',
  'manual.toolCalls': 'Araç çağrıları',
  'manual.queue': 'Kuyruk',
  'manual.steerNow': 'Şimdi yönlendir',
  'manual.cancel': 'İptal',
  'manual.swarm': 'Sürü',
  'manual.changes': 'Değişiklikler',
  'manual.undo': 'Geri al',
  'manual.loadOlder': 'Eskileri yükle',
  'manual.needsInput': 'Yanıt bekliyor',
  'manual.attachments': 'Ekler',
  'manual.copy': 'Kopyala',
  'manual.copied': 'Kopyalandı',
  'manual.source': 'Kaynak',
  'manual.diagram': 'Diyagram',

  // Orchestrator mode
  'mission.overview': 'Genel Bakış',
  'mission.tasks': 'Görevler',
  'mission.agents': 'Ajanlar',
  'mission.approvals': 'Onaylar',
  'mission.questions': 'Sorular',
  'mission.approve': 'Onayla',
  'mission.reject': 'Reddet',
  'mission.sendDirective': 'Yönerge gönder',

  // Planning mode
  'plan.board': 'Pano',
  'plan.document': 'Belge',
  'plan.chat': 'Sohbet',
  'plan.runs': 'Çalıştırmalar',
  'plan.idea': 'Fikir',
  'plan.inProgress': 'Devam ediyor',
  'plan.review': 'İncelemede',
  'plan.done': 'Tamamlandı',
  'plan.blocked': 'Engellendi',
  'plan.sections': 'Bölümler',
  'plan.toc': 'İçindekiler',
  'plan.putToWork': 'Planı çalıştır',
  'plan.runUpdated': 'Güncel planı çalıştır',
  'plan.applyToPlan': 'Plana uygula',
  'plan.updatedSinceLastRun': 'Plan son çalıştırmadan beri güncellendi',

  // Account & Settings
  'settings.theme': 'Tema',
  'settings.themeDark': 'Koyu',
  'settings.themeLight': 'Açık',
  'settings.themeSystem': 'Sistem',
  'settings.palette': 'Palet',
  'settings.language': 'Dil',
  'settings.signOut': 'Çıkış yap',
  'settings.unpair': 'Eşleşmeyi kaldır',
  'settings.pairDesktop': 'Masaüstünü eşle',
  'settings.closePanel': 'Paneli kapat',

  // Activity
  'activity.all': 'Tümü',
  'activity.working': 'Çalışıyor',
  'activity.missions': 'Görevler',
  'activity.plans': 'Planlar',
  'activity.ready': 'Hazır',
  'activity.idle': 'Boşta',
  'activity.error': 'Dikkat gerekiyor',
  'activity.offline': 'Çevrimdışı',
  'activity.unknown': 'Bilinmiyor',
  'activity.justNow': 'Az önce',
  'activity.minutesAgo': '{n} dk önce',
  'activity.hoursAgo': '{n} sa önce',
  'activity.daysAgo': '{n} g önce',
  'activity.subtitle': 'Masaüstü çalışma alanlarınızdaki en son çalışan ajanlar, görevler ve planlar.',
  'activity.openHint': 'Çalışmanıza devam etmek için bu sohbeti açın.',
  'activity.emptyAll': 'Henüz etkinlik yok. Başlamak için masaüstünde bir çalışma alanı açın.',
  'activity.emptyWaiting': 'Şu anda yanıt bekleyen ajan yok.',
  'activity.emptyWorking': 'Şu anda çalışan ajan yok.',
  'activity.emptyMissions': 'Çalışma alanlarınızda orkestratör görevi yok.',
  'activity.emptyPlans': 'Çalışma alanlarınızda plan yok.',

  // Workspaces
  'workspace.pinned': 'Sabitlenenler',
  'workspace.other': 'Diğer çalışma alanları',
  'workspace.pinnedBadge': 'Sabitli',
  'workspace.workingCount': '{n} çalışıyor',
  'workspace.waitingCount': '{n} yanıt bekliyor',
  'workspace.errorCount': '{n} dikkat',
  'workspace.findPlaceholder': 'Çalışma alanı ara',
  'workspace.emptySearch': 'Eşleşen çalışma alanı bulunamadı.',
};

const DICTIONARIES: Record<Locale, Record<TranslationKey, string>> = {
  en: EN,
  tr: TR,
};

function readStoredLocale(): Locale {
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return raw === 'tr' ? 'tr' : 'en';
  } catch {
    return 'en';
  }
}

let currentLocale: Locale = typeof window !== 'undefined' ? readStoredLocale() : 'en';
const listeners = new Set<(locale: Locale) => void>();

export function setAppLocale(locale: Locale): void {
  currentLocale = locale;
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('lang', locale);
  }
  for (const listener of listeners) {
    listener(locale);
  }
}

export function translate(key: TranslationKey, locale: Locale = currentLocale): string {
  return DICTIONARIES[locale][key] ?? EN[key] ?? key;
}

export function useI18n(): {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: (key: TranslationKey) => string;
} {
  const [locale, setLocaleState] = useState<Locale>(() => currentLocale);

  useEffect(() => {
    listeners.add(setLocaleState);
    setLocaleState(currentLocale);
    return () => {
      listeners.delete(setLocaleState);
    };
  }, []);

  const t = useCallback((key: TranslationKey) => translate(key, locale), [locale]);

  return {
    locale,
    setLocale: setAppLocale,
    t,
  };
}

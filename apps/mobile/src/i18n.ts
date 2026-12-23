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
  'manual.steps': 'Steps',
  'manual.working': 'Working',
  'manual.failed': 'Failed',
  'manual.completed': 'Completed',
  'manual.pending': 'Pending',
  'manual.inspect': 'Inspect subagent',
  'manual.activity': 'Activity',
  'manual.firstUnconfirmed': 'First message delivery was not confirmed. Check the conversation before sending again.',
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
  'manual.crossCli': 'Cross-CLI',
  'manual.native': 'Native',
  'manual.workstreams': 'Workstreams',
  'manual.overview': 'Overview',
  'manual.boardFeed': 'Board feed',
  'manual.allWorkers': 'All workers',
  'manual.swarmActive': 'Swarm active',
  'manual.swarmIdle': 'Swarm idle',
  'manual.workers': 'Workers',
  'manual.active': 'active',
  'manual.roster': 'Roster',
  'manual.context': 'Chat context',
  'manual.loadedChars': 'Loaded characters',
  'manual.thoughts': 'Thoughts',
  'manual.insertDraft': 'Insert recovery draft',
  'manual.loadingDoc': 'Loading document…',
  'manual.docError': 'Could not load document.',
  'manual.docTruncated': 'Showing the first part of this long document.',
  'manual.workerApproval': 'Worker approval needed',
  'manual.sendPlaceholder': 'Send a message…',
  'manual.encryptedHint': 'Encrypted connection · Runs on your desktop',

  // Orchestrator mode
  'mission.overview': 'Overview',
  'mission.tasks': 'Tasks',
  'mission.agents': 'Agents',
  'mission.approvals': 'Approvals',
  'mission.questions': 'Questions',
  'mission.approve': 'Approve',
  'mission.reject': 'Reject',
  'mission.sendDirective': 'Send directive',
  'mission.actionsTab': 'Actions',
  'mission.answerPlaceholder': 'Type an answer…',
  'mission.submit': 'Submit',
  'mission.directivePlaceholder': 'Steer the mission or a worker…',
  'mission.allTargets': 'All / Mission',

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

  // App updates & sideloading
  'updates.title': 'App updates',
  'updates.available': 'Update available',
  'updates.newBadge': 'available',
  'updates.upToDate': 'Up to date',
  'updates.checkNow': 'Check',
  'updates.checking': 'Checking…',
  'updates.checkError': 'Could not check for updates right now.',
  'updates.downloadApk': 'Download Android APK',
  'updates.downloadIpa': 'Download iOS IPA',
  'updates.iosAndSource': 'iOS & Source',
  'updates.altstoreTitle': 'iOS AltStore / LiveContainer Source',
  'updates.copy': 'Copy',
  'updates.copySource': 'Copy source URL',
  'updates.altstoreHint': 'Paste this URL into LiveContainer, AltStore, or SideStore Sources once to receive every new iOS release automatically.',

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

  // New conversation
  'new.open': 'New conversation',
  'new.title': 'New conversation',
  'new.back': 'Back',
  'new.workspace': 'Workspace',
  'new.workspaceSwitch': 'Switch workspace',
  'new.loadingOptions': 'Loading options…',
  'new.optionsError': 'Could not load options from your desktop.',
  'new.retry': 'Retry',
  'new.upgradeTitle': 'Desktop update required',
  'new.upgradeBody': 'The connected desktop app needs an update before you can create conversations from your phone. Update AtrisAgent on your computer and reconnect.',
  'new.modeLabel': 'Workflow',
  'new.mode.manual': 'Manual',
  'new.mode.manualDesc': 'One agent, you steer',
  'new.mode.orchestrator': 'Orchestrator',
  'new.mode.orchestratorDesc': 'A team runs a mission',
  'new.mode.planning': 'Planning',
  'new.mode.planningDesc': 'Draft and refine a plan',
  'new.runtime': 'Runtime',
  'new.runtimeUnavailable': 'Unavailable',
  'new.runtimeConnected': 'Connected',
  'new.runtimeNotConnected': 'Not connected',
  'new.noRuntimes': 'No runtimes are available on this desktop.',
  'new.model': 'Model',
  'new.noModels': 'No models available for this runtime.',
  'new.effort': 'Effort',
  'new.effortDefault': 'Default',
  'new.options': 'Options',
  'new.worktree': 'Isolated git worktree',
  'new.worktreeHint': 'Work in a separate branch copy so your files stay untouched.',
  'new.sessionTitle': 'Session title',
  'new.sessionTitlePlaceholder': 'Optional',
  'new.firstPrompt': 'First message',
  'new.firstPromptPlaceholder': 'Optional: tell the agent what to do first',
  'new.startManual': 'Start Manual Session',
  'new.goal': 'Goal',
  'new.goalPlaceholder': 'Describe what the team should accomplish',
  'new.trust': 'Trust mode',
  'new.trust.ask': 'Ask',
  'new.trust.review': 'Review',
  'new.trust.auto': 'Auto',
  'new.trust.askDesc': 'Approve each step',
  'new.trust.reviewDesc': 'Review at checkpoints',
  'new.trust.autoDesc': 'Run on its own',
  'new.teamTemplate': 'Team template',
  'new.teamDefault': 'Default team',
  'new.advanced': 'Advanced',
  'new.workMode': 'Work mode',
  'new.work.auto': 'Auto',
  'new.work.research': 'Research',
  'new.work.plan': 'Plan',
  'new.work.execute': 'Execute',
  'new.startMission': 'Start Orchestrator Mission',
  'new.planTitle': 'Plan title',
  'new.planTitlePlaceholder': 'e.g. Release 2.0 rollout',
  'new.planIdea': 'Initial idea',
  'new.planIdeaPlaceholder': 'Optional: describe the idea to start brainstorming',
  'new.createPlan': 'Create Plan',
  'new.creating': 'Creating…',
  'new.errorGeneric': 'Could not create the conversation. Please try again.',
  'new.promptNotSent': 'The session was created, but the first message was not delivered. Send it from the chat.',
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
  'manual.steps': 'Adımlar',
  'manual.working': 'Çalışıyor',
  'manual.failed': 'Başarısız',
  'manual.completed': 'Tamamlandı',
  'manual.pending': 'Bekliyor',
  'manual.inspect': 'Alt ajanı incele',
  'manual.activity': 'İşlem',
  'manual.firstUnconfirmed': 'İlk mesajın teslimi doğrulanamadı. Tekrar göndermeden önce sohbeti kontrol edin.',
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
  'manual.crossCli': 'Çapraz CLI',
  'manual.native': 'Yerel',
  'manual.workstreams': 'İş Akışları',
  'manual.overview': 'Genel Bakış',
  'manual.boardFeed': 'Pano akışı',
  'manual.allWorkers': 'Tüm çalışanlar',
  'manual.swarmActive': 'Sürü etkin',
  'manual.swarmIdle': 'Sürü boşta',
  'manual.workers': 'Çalışanlar',
  'manual.active': 'aktif',
  'manual.roster': 'Kadro',
  'manual.context': 'Sohbet bağlamı',
  'manual.loadedChars': 'Yüklü karakterler',
  'manual.thoughts': 'Düşünceler',
  'manual.insertDraft': 'Taslağı ekle',
  'manual.loadingDoc': 'Belge yükleniyor…',
  'manual.docError': 'Belge yüklenemedi.',
  'manual.docTruncated': 'Bu uzun belgenin ilk bölümü gösteriliyor.',
  'manual.workerApproval': 'Çalışan onayı gerekiyor',
  'manual.sendPlaceholder': 'Mesaj yazın…',
  'manual.encryptedHint': 'Şifreli bağlantı · Masaüstünüzde çalışır',

  // Orchestrator mode
  'mission.overview': 'Genel Bakış',
  'mission.tasks': 'Görevler',
  'mission.agents': 'Ajanlar',
  'mission.approvals': 'Onaylar',
  'mission.questions': 'Sorular',
  'mission.approve': 'Onayla',
  'mission.reject': 'Reddet',
  'mission.sendDirective': 'Yönerge gönder',
  'mission.actionsTab': 'İşlemler',
  'mission.answerPlaceholder': 'Yanıtınızı yazın…',
  'mission.submit': 'Gönder',
  'mission.directivePlaceholder': 'Görevi veya çalışanı yönlendirin…',
  'mission.allTargets': 'Tümü / Görev',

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

  // App updates & sideloading
  'updates.title': 'Uygulama güncellemeleri',
  'updates.available': 'Güncelleme mevcut',
  'updates.newBadge': 'mevcut',
  'updates.upToDate': 'Güncel',
  'updates.checkNow': 'Kontrol et',
  'updates.checking': 'Kontrol ediliyor…',
  'updates.checkError': 'Güncellemeler şu an kontrol edilemedi.',
  'updates.downloadApk': 'Android APK İndir',
  'updates.downloadIpa': 'iOS IPA İndir',
  'updates.iosAndSource': 'iOS ve Kaynak',
  'updates.altstoreTitle': 'iOS AltStore / LiveContainer Kaynağı',
  'updates.copy': 'Kopyala',
  'updates.copySource': 'Kaynak URL kopyala',
  'updates.altstoreHint': 'Bu URL\'yi LiveContainer, AltStore veya SideStore kaynaklarına bir kez ekleyin; her yeni iOS sürümü otomatik görünsün.',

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

  // New conversation
  'new.open': 'Yeni konuşma',
  'new.title': 'Yeni konuşma',
  'new.back': 'Geri',
  'new.workspace': 'Çalışma alanı',
  'new.workspaceSwitch': 'Çalışma alanını değiştir',
  'new.loadingOptions': 'Seçenekler yükleniyor…',
  'new.optionsError': 'Masaüstünden seçenekler yüklenemedi.',
  'new.retry': 'Tekrar dene',
  'new.upgradeTitle': 'Masaüstü güncellemesi gerekli',
  'new.upgradeBody': 'Telefondan konuşma oluşturabilmek için bağlı masaüstü uygulamasının güncellenmesi gerekiyor. Bilgisayarında AtrisAgent’i güncelle ve yeniden bağlan.',
  'new.modeLabel': 'Çalışma biçimi',
  'new.mode.manual': 'Manuel',
  'new.mode.manualDesc': 'Tek ajan, yönlendirme sende',
  'new.mode.orchestrator': 'Orkestratör',
  'new.mode.orchestratorDesc': 'Bir ekip görevi yürütür',
  'new.mode.planning': 'Planlama',
  'new.mode.planningDesc': 'Plan taslağı oluştur ve geliştir',
  'new.runtime': 'Çalışma ortamı',
  'new.runtimeUnavailable': 'Kullanılamıyor',
  'new.runtimeConnected': 'Bağlı',
  'new.runtimeNotConnected': 'Bağlı değil',
  'new.noRuntimes': 'Bu masaüstünde kullanılabilir çalışma ortamı yok.',
  'new.model': 'Model',
  'new.noModels': 'Bu çalışma ortamı için model yok.',
  'new.effort': 'Efor',
  'new.effortDefault': 'Varsayılan',
  'new.options': 'Seçenekler',
  'new.worktree': 'İzole git worktree',
  'new.worktreeHint': 'Dosyalarına dokunmamak için ayrı bir dal kopyasında çalış.',
  'new.sessionTitle': 'Oturum başlığı',
  'new.sessionTitlePlaceholder': 'İsteğe bağlı',
  'new.firstPrompt': 'İlk mesaj',
  'new.firstPromptPlaceholder': 'İsteğe bağlı: ajana ilk olarak ne yapacağını söyle',
  'new.startManual': 'Manuel Oturumu Başlat',
  'new.goal': 'Hedef',
  'new.goalPlaceholder': 'Ekibin neyi başarması gerektiğini anlat',
  'new.trust': 'Güven modu',
  'new.trust.ask': 'Sor',
  'new.trust.review': 'İncele',
  'new.trust.auto': 'Otomatik',
  'new.trust.askDesc': 'Her adımı onayla',
  'new.trust.reviewDesc': 'Kontrol noktalarında incele',
  'new.trust.autoDesc': 'Kendi başına çalışsın',
  'new.teamTemplate': 'Ekip şablonu',
  'new.teamDefault': 'Varsayılan ekip',
  'new.advanced': 'Gelişmiş',
  'new.workMode': 'Çalışma modu',
  'new.work.auto': 'Otomatik',
  'new.work.research': 'Araştırma',
  'new.work.plan': 'Plan',
  'new.work.execute': 'Yürüt',
  'new.startMission': 'Orkestratör Görevini Başlat',
  'new.planTitle': 'Plan başlığı',
  'new.planTitlePlaceholder': 'ör. 2.0 sürüm yayını',
  'new.planIdea': 'İlk fikir',
  'new.planIdeaPlaceholder': 'İsteğe bağlı: beyin fırtınasını başlatmak için fikri anlat',
  'new.createPlan': 'Plan Oluştur',
  'new.creating': 'Oluşturuluyor…',
  'new.errorGeneric': 'Konuşma oluşturulamadı. Lütfen tekrar dene.',
  'new.promptNotSent': 'Oturum oluşturuldu ancak ilk mesaj iletilemedi. Sohbetten tekrar gönder.',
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

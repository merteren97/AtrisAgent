import { useMemo, useState, type ReactNode } from 'react';
import { useSettingsStore, type CloseBehavior, type UpdateBehavior } from '@/stores/settings-store';
import { useUpdateStore } from '@/stores/update-store';
import { useI18n } from '@/stores/language-store';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { ThemePaletteSelector } from '@/components/theme-palette-selector';
import { ChatDisplaySettings } from './ChatDisplaySettings';
import { ExecutionPolicyEditor } from './ExecutionPolicyEditor';
import { MobileConnection } from './MobileConnection';
import { OrchestratorDefaults } from '@/components/orchestrator/orchestrator-defaults';
import { cn } from '@/lib/utils';
import {
  Bell,
  Cpu,
  Download,
  KeyRound,
  Loader2,
  Minimize2,
  Palette,
  Power,
  RefreshCw,
  Rocket,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Terminal,
  X,
} from 'lucide-react';

type SettingsCategoryId = 'general' | 'appearance' | 'mobile' | 'models' | 'updates' | 'developer';

interface SettingsCategory {
  id: SettingsCategoryId;
  label: string;
  description: string;
  icon: typeof SlidersHorizontal;
}

const SETTINGS_CATEGORIES: ReadonlyArray<SettingsCategory> = [
  {
    id: 'general',
    label: 'General',
    description: 'Language, privacy and window behavior',
    icon: SlidersHorizontal,
  },
  {
    id: 'appearance',
    label: 'Appearance & Chat',
    description: 'Themes, chat width, fonts and text clarity',
    icon: Palette,
  },
  {
    id: 'mobile',
    label: 'Mobile',
    description: 'Pair phones and manage remote relay access',
    icon: Smartphone,
  },
  {
    id: 'models',
    label: 'Models & Automation',
    description: 'Orchestrator defaults, teams and routing',
    icon: Cpu,
  },
  {
    id: 'updates',
    label: 'Updates',
    description: 'Release checks and automatic installs',
    icon: RefreshCw,
  },
  {
    id: 'developer',
    label: 'Developer',
    description: 'Raw runtime logs and CLI accounts',
    icon: Terminal,
  },
];

const closeBehaviorOptions: Array<{
  value: CloseBehavior;
  title: string;
  description: string;
  icon: typeof Power;
}> = [
  {
    value: 'quit',
    title: 'Quit AtrisAgent',
    description: 'Close the desktop app and stop its local runtime completely.',
    icon: Power,
  },
  {
    value: 'tray',
    title: 'Minimize to tray',
    description: 'Hide the window while keeping AtrisAgent and active local work running. Use the tray menu to reopen or quit.',
    icon: Minimize2,
  },
];

const updateBehaviorOptions: Array<{
  value: UpdateBehavior;
  title: string;
  description: string;
  icon: typeof Bell;
}> = [
  {
    value: 'notify',
    title: 'Notify before installing',
    description: 'Check GitHub Releases when AtrisAgent starts and let you decide when to download and install a new version.',
    icon: Bell,
  },
  {
    value: 'automatic',
    title: 'Install automatically',
    description: 'Check on startup and automatically download, verify and install a newer signed release when one is available.',
    icon: Rocket,
  },
];

function updateStatusLabel(status: ReturnType<typeof useUpdateStore.getState>['status']): string {
  switch (status) {
    case 'checking': return 'Checking…';
    case 'available': return 'Update available';
    case 'up-to-date': return 'Up to date';
    case 'downloading': return 'Downloading…';
    case 'installing': return 'Installing…';
    case 'installed': return 'Installed';
    case 'error': return 'Update error';
    default: return 'Ready';
  }
}

interface SearchableSection {
  id: string;
  category: SettingsCategoryId;
  keywords: string;
  render: () => ReactNode;
}

export function SettingsView() {
  const {
    telemetryOptIn,
    setTelemetryOptIn,
    devMode,
    toggleDevMode,
    setActiveView,
    closeBehavior,
    setCloseBehavior,
    updateBehavior,
    setUpdateBehavior,
  } = useSettingsStore();
  const { language, setLanguage, t } = useI18n();
  const updateRuntime = useUpdateStore((state) => state.runtime);
  const updateStatus = useUpdateStore((state) => state.status);
  const availableUpdate = useUpdateStore((state) => state.availableUpdate);
  const updateError = useUpdateStore((state) => state.error);
  const checkForUpdates = useUpdateStore((state) => state.checkForUpdates);
  const installAvailableUpdate = useUpdateStore((state) => state.installAvailableUpdate);
  const updateBusy = updateStatus === 'checking' || updateStatus === 'downloading' || updateStatus === 'installing';

  const [activeCategory, setActiveCategory] = useState<SettingsCategoryId>('appearance');
  const [searchQuery, setSearchQuery] = useState('');

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const activeCategoryMeta = SETTINGS_CATEGORIES.find((cat) => cat.id === activeCategory) ?? SETTINGS_CATEGORIES[0];

  const sections: SearchableSection[] = useMemo(() => [
    {
      id: 'privacy-language',
      category: 'general',
      keywords: [
        'privacy', 'local', 'telemetry', 'diagnostics', 'language', 'english', 'turkish', 'türkçe',
        'gizlilik', 'dil', 'tanılama', 'arayüz', 'genel', 'general',
        t('Privacy & local operation'), t('Anonymous diagnostics'), t('Interface language'),
      ].join(' ').toLowerCase(),
      render: () => (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              {t('Privacy & local operation')}
            </CardTitle>
            <CardDescription>{t('AtrisAgent is local-first. Telemetry remains off unless you explicitly enable it.')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <SettingRow
              title={t('Interface language')}
              description={t('Language affects the desktop UI, not agent prompts or repository files.')}
            >
              <select
                value={language}
                onChange={(event) => setLanguage(event.target.value as 'en' | 'tr')}
                className="h-9 min-w-28 rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="en">English</option>
                <option value="tr">Türkçe</option>
              </select>
            </SettingRow>
            <SettingRow
              title={t('Anonymous diagnostics')}
              description={t('Allow non-secret crash and performance diagnostics. Prompts, source files and credentials are excluded.')}
            >
              <Switch checked={telemetryOptIn} onCheckedChange={setTelemetryOptIn} />
            </SettingRow>
          </CardContent>
        </Card>
      ),
    },
    {
      id: 'window-behavior',
      category: 'general',
      keywords: [
        'window', 'close', 'quit', 'tray', 'minimize', 'background',
        'pencere', 'kapat', 'çık', 'tepsi', 'arka plan', 'genel',
        t('Window & background behavior'), t('Quit AtrisAgent'), t('Minimize to tray'),
      ].join(' ').toLowerCase(),
      render: () => (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Power className="h-4 w-4 text-primary" />
              {t('Window & background behavior')}
            </CardTitle>
            <CardDescription>{t('Choose what AtrisAgent should do when you close its main window.')}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2">
            {closeBehaviorOptions.map((option) => {
              const Icon = option.icon;
              const active = closeBehavior === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setCloseBehavior(option.value)}
                  className={`rounded-xl border p-4 text-left transition-colors ${active ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted/30'}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${active ? 'border-primary/30 bg-primary/10 text-primary' : 'border-border bg-muted/30 text-muted-foreground'}`}>
                        <Icon className="h-4 w-4" aria-hidden="true" />
                      </span>
                      <span className="text-sm font-semibold">{t(option.title)}</span>
                    </div>
                    {active && <Badge>{t('Active')}</Badge>}
                  </div>
                  <p className="mt-3 text-xs leading-relaxed text-muted-foreground">{t(option.description)}</p>
                </button>
              );
            })}
          </CardContent>
        </Card>
      ),
    },
    {
      id: 'chat-display',
      category: 'appearance',
      keywords: [
        'chat', 'width', 'center', 'margin', 'column', 'font', 'size', 'typography', 'line', 'spacing',
        'family', 'serif', 'mono', 'sans', 'color', 'contrast', 'clarity', 'composer', 'reading',
        'sohbet', 'genişlik', 'ortala', 'kenar', 'yazı', 'boyut', 'tipografi', 'satır', 'aralık',
        'renk', 'netlik', 'kontrast', 'okuma', 'görünüm',
        t('Chat reading & typography'), t('Chat column width'), t('Font & spacing'), t('Text clarity & color'),
      ].join(' ').toLowerCase(),
      render: () => <ChatDisplaySettings />,
    },
    {
      id: 'themes-palettes',
      category: 'appearance',
      keywords: [
        'appearance', 'theme', 'dark', 'light', 'system', 'palette', 'graphite', 'iris', 'ocean', 'forest', 'copper',
        'görünüm', 'tema', 'koyu', 'açık', 'palet', 'renk',
        t('Appearance & themes'),
      ].join(' ').toLowerCase(),
      render: () => (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Palette className="h-4 w-4 text-primary" />
              {t('Appearance & themes')}
            </CardTitle>
            <CardDescription>{t('Choose the atmosphere that works best for your workspace.')}</CardDescription>
          </CardHeader>
          <CardContent>
            <ThemePaletteSelector />
          </CardContent>
        </Card>
      ),
    },
    {
      id: 'mobile-connection',
      category: 'mobile',
      keywords: [
        'mobile', 'phone', 'qr', 'pair', 'remote', 'relay',
        'mobil', 'telefon', 'eşleştir', 'uzaktan', 'aktarım',
        t('Mobile access'),
      ].join(' ').toLowerCase(),
      render: () => <MobileConnection />,
    },
    {
      id: 'orchestrator-defaults',
      category: 'models',
      keywords: [
        'orchestrator', 'defaults', 'model', 'reasoning', 'trust', 'team', 'specialist', 'automation', 'work mode',
        'orkestratör', 'varsayılan', 'akıl yürütme', 'güven', 'ekip', 'uzman', 'otomasyon',
        t('Manage teams & specialists'),
      ].join(' ').toLowerCase(),
      render: () => (
        <div className="space-y-4">
          <OrchestratorDefaults />
          <div className="flex justify-end">
            <Button variant="outline" onClick={() => setActiveView('agents')}>
              {t('Manage teams & specialists')}
            </Button>
          </div>
        </div>
      ),
    },
    {
      id: 'advanced-routing',
      category: 'models',
      keywords: [
        'routing', 'execution', 'policy', 'fallback', 'fixed', 'prefer', 'auto', 'role', 'model',
        'yönlendirme', 'politika', 'yedek', 'rol', 'gelişmiş',
        t('Advanced model routing'),
      ].join(' ').toLowerCase(),
      render: () => (
        <details className="rounded-xl border border-border bg-card">
          <summary className="cursor-pointer px-5 py-4 text-sm font-medium">
            {t('Advanced model routing')}
          </summary>
          <div className="p-4 pt-0">
            <ExecutionPolicyEditor />
          </div>
        </details>
      ),
    },
    {
      id: 'application-updates',
      category: 'updates',
      keywords: [
        'update', 'version', 'release', 'github', 'automatic', 'notify', 'install', 'download',
        'güncelleme', 'sürüm', 'otomatik', 'bildir', 'indir', 'yükle',
        t('Application updates'), t('Update channel'),
      ].join(' ').toLowerCase(),
      render: () => (
        <Card>
          <CardHeader>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <CardTitle className="flex items-center gap-2 text-base">
                  <RefreshCw className="h-4 w-4 text-primary" />
                  {t('Application updates')}
                </CardTitle>
                <CardDescription className="mt-1">
                  {t('Signed releases are checked from the official AtrisAgent GitHub Releases channel.')}
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">v{updateRuntime?.currentVersion || '—'}</Badge>
                <Badge variant={updateStatus === 'error' ? 'destructive' : 'outline'}>
                  {t(updateStatusLabel(updateStatus))}
                </Badge>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              {updateBehaviorOptions.map((option) => {
                const Icon = option.icon;
                const active = updateBehavior === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setUpdateBehavior(option.value)}
                    className={`rounded-xl border p-4 text-left transition-colors ${active ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted/30'}`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${active ? 'border-primary/30 bg-primary/10 text-primary' : 'border-border bg-muted/30 text-muted-foreground'}`}>
                          <Icon className="h-4 w-4" aria-hidden="true" />
                        </span>
                        <span className="text-sm font-semibold">{t(option.title)}</span>
                      </div>
                      {active && <Badge>{t('Active')}</Badge>}
                    </div>
                    <p className="mt-3 text-xs leading-relaxed text-muted-foreground">{t(option.description)}</p>
                  </button>
                );
              })}
            </div>

            <SettingRow
              title={t('Update channel')}
              description={updateRuntime?.configured
                ? availableUpdate
                  ? t('Stable GitHub Releases · current {current} · available {available}', {
                      current: updateRuntime.currentVersion,
                      available: availableUpdate.version,
                    })
                  : t('Stable GitHub Releases · current {current}', {
                      current: updateRuntime.currentVersion,
                    })
                : t('Updater signing is not configured in this development build. Signed release builds enable this automatically.')}
            >
              <div className="flex items-center gap-2">
                <Button variant="outline" disabled={updateBusy || !updateRuntime?.configured} onClick={() => void checkForUpdates(true)}>
                  {updateStatus === 'checking' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                  {t('Check now')}
                </Button>
                {availableUpdate && updateStatus === 'available' ? (
                  <Button onClick={() => void installAvailableUpdate()}>
                    <Download className="mr-2 h-4 w-4" />
                    {t('Update to {version}', { version: availableUpdate.version })}
                  </Button>
                ) : null}
              </div>
            </SettingRow>

            {updateError ? (
              <div className="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-xs leading-relaxed text-destructive">
                {updateError}
              </div>
            ) : null}
          </CardContent>
        </Card>
      ),
    },
    {
      id: 'developer-surfaces',
      category: 'developer',
      keywords: [
        'developer', 'dev', 'console', 'logs', 'events', 'cli', 'accounts', 'catalog', 'codex', 'claude', 'opencode', 'antigravity',
        'geliştirici', 'konsol', 'olaylar', 'hesaplar', 'katalog',
        t('Developer surfaces'), t('Developer Mode'), t('CLI accounts and model catalogs'),
      ].join(' ').toLowerCase(),
      render: () => (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Terminal className="h-4 w-4 text-amber-400" />
              {t('Developer surfaces')}
            </CardTitle>
            <CardDescription>{t('Raw console output is intentionally hidden from the normal mission experience.')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <SettingRow
              title={t('Developer Mode')}
              description={t('Reveal raw runtime events, session identifiers and console controls.')}
            >
              <Switch checked={devMode} onCheckedChange={toggleDevMode} />
            </SettingRow>
            <SettingRow
              title={t('CLI accounts and model catalogs')}
              description={t('Scan installed runtimes, run official login flows and refresh live account-scoped models.')}
            >
              <Button variant="outline" onClick={() => setActiveView('accounts')}>
                <KeyRound className="mr-2 h-4 w-4" />
                {t('Manage accounts')}
              </Button>
            </SettingRow>
          </CardContent>
        </Card>
      ),
    },
  ], [
    availableUpdate,
    checkForUpdates,
    closeBehavior,
    devMode,
    installAvailableUpdate,
    language,
    setActiveView,
    setCloseBehavior,
    setLanguage,
    setTelemetryOptIn,
    setUpdateBehavior,
    t,
    telemetryOptIn,
    toggleDevMode,
    updateBehavior,
    updateBusy,
    updateError,
    updateRuntime,
    updateStatus,
  ]);

  const visibleSections = useMemo(() => {
    if (!trimmedQuery) {
      return sections.filter((section) => section.category === activeCategory);
    }
    const tokens = trimmedQuery.split(/\s+/).filter(Boolean);
    return sections.filter((section) => tokens.every((token) => section.keywords.includes(token)));
  }, [activeCategory, sections, trimmedQuery]);

  const categoryMatchCounts = useMemo(() => {
    if (!trimmedQuery) return null;
    const counts = new Map<SettingsCategoryId, number>();
    for (const section of visibleSections) {
      counts.set(section.category, (counts.get(section.category) ?? 0) + 1);
    }
    return counts;
  }, [trimmedQuery, visibleSections]);

  return (
    <div className="atris-settings-shell flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="atris-settings-layout">
        {/* Left category sidebar (collapses to horizontal strip on narrow panes) */}
        <aside aria-label={t('Settings categories')} className="atris-settings-nav bg-card/30">
          <div className="space-y-3 p-3.5">
            <div>
              <h1 className="text-base font-semibold tracking-tight text-foreground">{t('Settings')}</h1>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {t('AtrisAgent preferences')}
              </p>
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={t('Search settings…')}
                aria-label={t('Search settings')}
                className="h-8 bg-background pl-8 pr-7 text-xs"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label={t('Clear search')}
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          <nav className="atris-settings-nav-list">
            {SETTINGS_CATEGORIES.map((category) => {
              const Icon = category.icon;
              const selected = !trimmedQuery && activeCategory === category.id;
              const matchCount = categoryMatchCounts?.get(category.id) ?? 0;
              const dimmed = Boolean(trimmedQuery && matchCount === 0);
              return (
                <button
                  key={category.id}
                  type="button"
                  aria-current={selected ? 'page' : undefined}
                  onClick={() => {
                    setActiveCategory(category.id);
                    if (trimmedQuery) setSearchQuery('');
                  }}
                  className={cn(
                    'atris-settings-nav-item flex shrink-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    selected
                      ? 'text-foreground'
                      : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                    dimmed && 'opacity-45',
                  )}
                >
                  <Icon className={cn('h-4 w-4 shrink-0', selected ? 'text-primary' : 'text-muted-foreground')} />
                  <span className="min-w-0 flex-1 truncate">{t(category.label)}</span>
                  {categoryMatchCounts && matchCount > 0 && (
                    <Badge variant="secondary" className="h-4 min-w-4 justify-center px-1 text-[10px] tabular-nums">
                      {matchCount}
                    </Badge>
                  )}
                </button>
              );
            })}
          </nav>
        </aside>

        {/* Right scrollable detail pane */}
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-6">
          <div className="mx-auto max-w-3xl space-y-5 pb-12">
            <header className="border-b border-border pb-4">
              {trimmedQuery ? (
                <>
                  <h2 className="text-lg font-semibold tracking-tight text-foreground">
                    {t('Search results for "{query}"', { query: searchQuery.trim() })}
                  </h2>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {visibleSections.length === 1
                      ? t('1 matching section')
                      : t('{count} matching sections', { count: visibleSections.length })}
                  </p>
                </>
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    <activeCategoryMeta.icon className="h-4 w-4 text-primary" />
                    <h2 className="text-lg font-semibold tracking-tight text-foreground">
                      {t(activeCategoryMeta.label)}
                    </h2>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t(activeCategoryMeta.description)}
                  </p>
                </>
              )}
            </header>

            {visibleSections.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border bg-card/40 px-6 py-10 text-center">
                <Search className="mx-auto h-6 w-6 text-muted-foreground/70" />
                <p className="mt-3 text-sm font-medium text-foreground">
                  {t('No settings match "{query}"', { query: searchQuery.trim() })}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('Try searching for width, font, color, theme, language, updates or mobile.')}
                </p>
                <Button type="button" variant="outline" size="sm" className="mt-4" onClick={() => setSearchQuery('')}>
                  {t('Clear search')}
                </Button>
              </div>
            ) : (
              visibleSections.map((section) => {
                const sectionCategory = SETTINGS_CATEGORIES.find((cat) => cat.id === section.category);
                return (
                  <div key={section.id} className="space-y-2">
                    {trimmedQuery && sectionCategory && (
                      <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                        <sectionCategory.icon className="h-3 w-3 text-primary" />
                        <span>{t(sectionCategory.label)}</span>
                      </div>
                    )}
                    {section.render()}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function SettingRow({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <div className="flex flex-col items-stretch gap-4 rounded-xl border border-border/70 p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <div className="min-w-0">
        <div className="text-sm font-medium">{title}</div>
        <div className="mt-1 text-xs text-muted-foreground">{description}</div>
      </div>
      <div className="flex shrink-0 justify-end">{children}</div>
    </div>
  );
}

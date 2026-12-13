import type { ReactNode } from 'react';
import { useSettingsStore, type CloseBehavior, type UpdateBehavior } from '@/stores/settings-store';
import { useUpdateStore } from '@/stores/update-store';
import { useI18n } from '@/stores/language-store';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { ThemePaletteSelector } from '@/components/theme-palette-selector';
import { ExecutionPolicyEditor } from './ExecutionPolicyEditor';
import { MobileConnection } from './MobileConnection';
import { OrchestratorDefaults } from '@/components/orchestrator/orchestrator-defaults';
import { Bell, Download, KeyRound, Loader2, Minimize2, MonitorCog, Palette, Power, RefreshCw, Rocket, ShieldCheck, Terminal } from 'lucide-react';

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

  return (
    <div className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden bg-background p-4 sm:p-6">
      <div className="mx-auto max-w-6xl space-y-6 pb-10">
        <header className="border-b border-border pb-5">
          <div className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-[0.18em] text-primary"><MonitorCog className="h-4 w-4" /> {t('Application settings')}</div>
          <h1 className="text-2xl font-semibold tracking-tight">{t('AtrisAgent preferences')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('Control local privacy, application behavior, updates, approval posture and role-specific runtime routing. Runtime accounts remain managed through verified CLI flows.')}</p>
        </header>

        <MobileConnection />

        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2 text-base"><Palette className="h-4 w-4 text-primary" /> {t('Appearance & themes')}</CardTitle><CardDescription>{t('Choose the atmosphere that works best for your workspace.')}</CardDescription></CardHeader>
          <CardContent><ThemePaletteSelector /></CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2 text-base"><ShieldCheck className="h-4 w-4 text-emerald-400" /> {t('Privacy & local operation')}</CardTitle><CardDescription>{t('AtrisAgent is local-first. Telemetry remains off unless you explicitly enable it.')}</CardDescription></CardHeader>
          <CardContent className="space-y-4">
            <SettingRow title={t('Anonymous diagnostics')} description={t('Allow non-secret crash and performance diagnostics. Prompts, source files and credentials are excluded.')}><Switch checked={telemetryOptIn} onCheckedChange={setTelemetryOptIn} /></SettingRow>
            <SettingRow title={t('Interface language')} description={t('Language affects the desktop UI, not agent prompts or repository files.')}><select value={language} onChange={(event) => setLanguage(event.target.value as 'en' | 'tr')} className="h-9 min-w-28 rounded-md border border-input bg-background px-3 text-sm"><option value="en">English</option><option value="tr">Türkçe</option></select></SettingRow>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base"><Power className="h-4 w-4 text-primary" /> {t('Window & background behavior')}</CardTitle>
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

        <Card>
          <CardHeader>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <CardTitle className="flex items-center gap-2 text-base"><RefreshCw className="h-4 w-4 text-primary" /> {t('Application updates')}</CardTitle>
                <CardDescription className="mt-1">{t('Signed releases are checked from the official AtrisAgent GitHub Releases channel.')}</CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">v{updateRuntime?.currentVersion || '—'}</Badge>
                <Badge variant={updateStatus === 'error' ? 'destructive' : 'outline'}>{t(updateStatusLabel(updateStatus))}</Badge>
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
                    <Download className="mr-2 h-4 w-4" />{t('Update to {version}', { version: availableUpdate.version })}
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

        <OrchestratorDefaults />
        <div className="flex justify-end"><Button variant="outline" onClick={() => setActiveView('agents')}>{t('Manage teams & specialists')}</Button></div>
        <details className="rounded-xl border border-border bg-card"><summary className="cursor-pointer px-5 py-4 text-sm font-medium">{t('Advanced model routing')}</summary><div className="p-4 pt-0"><ExecutionPolicyEditor /></div></details>

        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2 text-base"><Terminal className="h-4 w-4 text-amber-400" /> {t('Developer surfaces')}</CardTitle><CardDescription>{t('Raw console output is intentionally hidden from the normal mission experience.')}</CardDescription></CardHeader>
          <CardContent className="space-y-4">
            <SettingRow title={t('Developer Mode')} description={t('Reveal raw runtime events, session identifiers and console controls.')}><Switch checked={devMode} onCheckedChange={toggleDevMode} /></SettingRow>
            <SettingRow title={t('CLI accounts and model catalogs')} description={t('Scan installed runtimes, run official login flows and refresh live account-scoped models.')}><Button variant="outline" onClick={() => setActiveView('accounts')}><KeyRound className="mr-2 h-4 w-4" />{t('Manage accounts')}</Button></SettingRow>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function SettingRow({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <div className="flex flex-col items-stretch gap-4 rounded-xl border border-border/70 p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <div className="min-w-0"><div className="text-sm font-medium">{title}</div><div className="mt-1 text-xs text-muted-foreground">{description}</div></div>
      <div className="flex shrink-0 justify-end">{children}</div>
    </div>
  );
}

import { lazy, Suspense, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AppShell } from '@/components/layout/app-shell';
import { Sidebar } from '@/components/layout/sidebar';
import { Titlebar } from '@/components/layout/titlebar';
import { MissionStateStrip } from '@/components/mission/mission-state-strip';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { OnboardingModal } from '@/components/onboarding/OnboardingModal';
import { initEventListener, reconnectEventListener } from '@/lib/event-listener';
import { startConversationDeletionMonitor } from '@/lib/deletion-monitor';
import { checkApiHealth } from '@/lib/api-client';
import { recoverRuntimeConnection } from '@/lib/runtime-config';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useMissionStore } from '@/stores/mission-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useManualStore } from '@/stores/manual-store';
import { ThemeProvider } from '@/components/theme-provider';
import { ErrorBoundary } from '@/components/error-boundary';
import { CommandPalette } from '@/components/search/CommandPalette';
import { UpdateManager } from '@/components/update/UpdateManager';
import { useAccountStore } from '@/stores/account-store';
import { AuthSessionProvider, useAuthSession } from '@/lib/auth-session';
import { LoginView } from '@/components/auth/login-view';
import { AccessGate } from '@/components/auth/access-gate';
import { isTauriRuntime } from '@/lib/secure-storage';
import { Loader2 } from 'lucide-react';
import type { RuntimeBootstrap } from '@/lib/runtime-config';
import { disconnectMobileHost, restoreMobileHost } from '@/lib/mobile-host';
import { PlanningSourceBanner } from '@/components/planning/planning-source';
import { useI18n } from '@/stores/language-store';

const RUNTIME_HEALTH_INTERVAL_MS = 8_000;
const AnalyticsDashboard = lazy(() => import('@/components/analytics/Dashboard').then((module) => ({ default: module.AnalyticsDashboard })));
const SettingsView = lazy(() => import('@/components/settings/SettingsView').then((module) => ({ default: module.SettingsView })));
const AccountsView = lazy(() => import('@/components/accounts/AccountsView').then((module) => ({ default: module.AccountsView })));
const IntegrationsView = lazy(() => import('@/components/integrations/IntegrationsView').then((module) => ({ default: module.IntegrationsView })));
const AgentsView = lazy(() => import('@/components/agents/AgentsView').then((module) => ({ default: module.AgentsView })));
const DeveloperConsole = lazy(() => import('@/components/developer/DeveloperConsole').then((module) => ({ default: module.DeveloperConsole })));
const ManualWorkspace = lazy(() => import('@/components/manual/manual-workspace').then(module => ({ default: module.ManualWorkspace })));
const ConversationChoice = lazy(() => import('@/components/layout/workspace-home').then(module => ({ default: module.ConversationChoice })));
const PlanningWorkspace = lazy(() => import('@/components/planning/planning-workspace').then(module => ({ default: module.PlanningWorkspace })));
const OrchestratorWorkspace = lazy(() => import('@/components/orchestrator/orchestrator-workspace').then(module => ({ default: module.OrchestratorWorkspace })));
const LiveProcesses = lazy(() => import('@/components/processes/live-processes').then((module) => ({ default: module.LiveProcesses })));

function ViewLoading() {
  const { t } = useI18n();
  return <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground" role="status" aria-live="polite"><Loader2 className="mr-2 h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />{t('Loading view…')}</div>;
}

function AuthLoadingView() {
  const { t } = useI18n();
  return (
    <main className="flex min-h-screen items-center justify-center bg-background text-muted-foreground">
      <div className="flex items-center gap-2 text-sm" role="status" aria-live="polite">
        <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
        {t('Restoring your AtrisHub session…')}
      </div>
    </main>
  );
}

function WorkspaceApp() {
  const { t } = useI18n();
  const { shellState, session, error, isLoggingIn, isLoggingOut, login, logout, retry } = useAuthSession();
  const userId = session.user?.id ?? null;
  const fetchWorkspaces = useWorkspaceStore((state) => state.fetchWorkspaces);
  const fetchMissions = useMissionStore((state) => state.fetchMissions);
  const fetchCommandQueue = useMissionStore((state) => state.fetchCommandQueue);
  const activeView = useSettingsStore((state) => state.activeView);
  const devMode = useSettingsStore((state) => state.devMode);
  const activeMissionId = useMissionStore((state) => state.activeMissionId);
  const conversationMode = useManualStore(state => state.mode);
  const orchestrated = conversationMode === 'orchestrator';
  const [missionSurface, setMissionSurface] = useState<'chat' | 'processes'>('chat');

  useEffect(() => setMissionSurface('chat'), [activeMissionId]);
  useEffect(() => {
    if (shellState === 'workspace' && session.token) {
      void restoreMobileHost(session.token);
      return () => disconnectMobileHost();
    }
    if (shellState === 'signed-out' || shellState === 'premium-required') {
      disconnectMobileHost();
    }
    return undefined;
  }, [shellState, session.token]);

  useEffect(() => {
    if (shellState !== 'workspace') return undefined;
    let disposed = false;
    const disposeEvents = initEventListener();
    const disposeDeletions = startConversationDeletionMonitor();
    void Promise.allSettled([
      (async () => {
        await fetchWorkspaces();
        if (disposed) return;
        const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
        await Promise.allSettled([
          fetchMissions(workspaceId || undefined),
          workspaceId ? fetchCommandQueue(workspaceId) : Promise.resolve(),
        ]);
      })(),
      useAccountStore.getState().fetchAccounts({ refreshModels: true }),
    ]);
    return () => { disposed = true; disposeEvents(); disposeDeletions(); };
  }, [fetchCommandQueue, fetchWorkspaces, fetchMissions, shellState, userId]);

  useEffect(() => {
    if (shellState !== 'workspace') return undefined;
    let disposed = false;
    let timer: number | null = null;
    let probing = false;

    const schedule = () => {
      if (!disposed) timer = window.setTimeout(() => void probe(), RUNTIME_HEALTH_INTERVAL_MS);
    };

    const restoreClientState = async () => {
      await fetchWorkspaces();
      if (disposed) return;
      const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
      await Promise.allSettled([
        fetchMissions(workspaceId || undefined),
        useAccountStore.getState().fetchAccounts({ refreshModels: true }),
      ]);
    };

    const probe = async () => {
      if (disposed || probing) return;
      probing = true;
      try {
        const wasOffline = !useAccountStore.getState().serviceOnline;
        await checkApiHealth();
        if (!disposed) useAccountStore.getState().setServiceOnline(true);
        // The first workspace hydration can race the local gateway startup.
        // Once health recovers, reload the live catalog instead of leaving the
        // composer with the empty cache it received during that race.
        if (wasOffline && !disposed) await restoreClientState();
      } catch (healthError) {
        const liveTransportConnected = useMissionStore.getState().transportStatus === 'connected';
        if (!disposed && !liveTransportConnected) useAccountStore.getState().setServiceOnline(false, healthError instanceof Error ? healthError.message : t('Local service health check failed.'));
        try {
          const recovered = await recoverRuntimeConnection();
          if (disposed || recovered.status !== 'ready') return;
          await checkApiHealth();
          if (disposed) return;
          useAccountStore.getState().setServiceOnline(true);
          reconnectEventListener();
          await restoreClientState();
        } catch (recoveryError) {
          const liveTransportConnected = useMissionStore.getState().transportStatus === 'connected';
          if (!disposed && !liveTransportConnected) useAccountStore.getState().setServiceOnline(false, recoveryError instanceof Error ? recoveryError.message : t('Local runtime recovery failed.'));
        }
      } finally {
        probing = false;
        schedule();
      }
    };

    schedule();
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [fetchMissions, fetchWorkspaces, shellState, userId]);

  if (shellState === 'checking') return <AuthLoadingView />;
  if (shellState === 'signed-out') return <LoginView error={error} isLoading={isLoggingIn} onLogin={login} />;
  if (shellState === 'offline') {
    return <AccessGate session={session} offline error={error} isLoggingOut={isLoggingOut} onRetry={retry} onLogout={logout} />;
  }
  if (shellState === 'premium-required') {
    return <AccessGate session={session} error={error} isLoggingOut={isLoggingOut} onRetry={retry} onLogout={logout} />;
  }

  return (
    <>
      <OnboardingModal />
      <AppShell
        titlebar={<Titlebar />}
        sidebar={<Sidebar />}
        main={
           <main className="flex min-h-0 min-w-0 flex-1 flex-col">
             {session.appAccess?.announcement && <p role="status" className="shrink-0 border-b border-border bg-muted/40 px-4 py-2 text-xs">{session.appAccess.announcement}</p>}
              <CommandPalette />
              {activeView === 'chat' && (conversationMode === 'manual' || orchestrated) ? <PlanningSourceBanner /> : null}
             {activeView === 'chat' && orchestrated && activeMissionId ? (
               <Tabs value={missionSurface} onValueChange={(value) => setMissionSurface(value as 'chat' | 'processes')} className="shrink-0 gap-0 border-b border-border bg-background px-3">
                 <TabsList variant="line" className="h-9">
                   <TabsTrigger value="chat" className="h-8 px-3 text-xs">{t('Chat')}</TabsTrigger>
                   <TabsTrigger value="processes" className="h-8 px-3 text-xs">{t('Diagnostics')}</TabsTrigger>
                 </TabsList>
               </Tabs>
             ) : null}
             {activeView === 'chat' && orchestrated && missionSurface === 'chat' ? <MissionStateStrip /> : null}
             <ErrorBoundary scope="view" resetKey={`${activeView}:${conversationMode}:${missionSurface}:${activeMissionId || ''}`}>
               <Suspense fallback={<ViewLoading />}>
                 {activeView === 'dashboard' ? (
                   <AnalyticsDashboard />
                 ) : activeView === 'settings' ? (
                   <SettingsView />
                  ) : activeView === 'accounts' ? (
                    <AccountsView />
                  ) : activeView === 'integrations' ? (
                    <IntegrationsView />
                 ) : activeView === 'agents' ? (
                   <AgentsView />
                  ) : conversationMode === 'planning' ? (
                    <PlanningWorkspace />
                  ) : conversationMode === 'manual' ? (
                   <ManualWorkspace />
                 ) : conversationMode === 'choose' ? (
                   <ConversationChoice />
                 ) : (
                    missionSurface === 'processes' && activeMissionId ? <LiveProcesses /> : <OrchestratorWorkspace />
                 )}
               </Suspense>
             </ErrorBoundary>
             {devMode ? <ErrorBoundary scope="developer-console" fallback={null}><Suspense fallback={null}><DeveloperConsole /></Suspense></ErrorBoundary> : null}
          </main>
        }
      />
    </>
  );
}

function RuntimeStartupFailure({ error }: { error: string }) {
  const { t } = useI18n();
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-6 text-foreground">
      <section className="w-full max-w-md rounded-2xl border border-destructive/30 bg-card p-7 shadow-xl" role="alert">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-destructive">{t('Local runtime unavailable')}</p>
        <h1 className="mt-3 text-2xl font-semibold tracking-tight">{t('AtrisAgent could not start')}</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          {t('The packaged gateway did not become ready. Your AtrisHub credentials were not sent.')}
        </p>
        <p className="mt-4 rounded-lg border border-border bg-muted/30 px-3 py-2 font-mono text-xs text-muted-foreground">{error}</p>
        <button
          type="button"
          className="mt-6 inline-flex h-10 w-full items-center justify-center rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground transition hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => window.location.reload()}
        >
          {t('Retry runtime startup')}
        </button>
      </section>
    </main>
  );
}

export default function App({ runtime }: { runtime: RuntimeBootstrap }) {
  const closeBehavior = useSettingsStore((state) => state.closeBehavior);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void invoke('set_close_behavior', { behavior: closeBehavior }).catch((error) => {
      console.error('[AtrisAgent] Could not synchronize close behavior with the native shell.', error);
    });
  }, [closeBehavior]);

  return (
    <ErrorBoundary scope="root">
      <ThemeProvider attribute="class" defaultTheme="dark" enableSystem disableTransitionOnChange>
        <TooltipProvider>
          <UpdateManager />
          {runtime.status === 'failed' ? (
            <RuntimeStartupFailure error={runtime.error} />
          ) : (
            <AuthSessionProvider>
              <WorkspaceApp />
            </AuthSessionProvider>
          )}
        </TooltipProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

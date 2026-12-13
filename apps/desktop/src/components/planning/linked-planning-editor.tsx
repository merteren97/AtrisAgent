import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowLeft,
  ArrowRight,
  FileUp,
  Link2Off,
  Loader2,
  LogOut,
  MoreHorizontal,
  Send,
  TerminalSquare,
  Trash2,
  Workflow,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ApiError, apiRequest } from '@/lib/api-client';
import { useAuthSession } from '@/lib/auth-session';
import { uploadPlanningMedia } from '@/lib/planning-share-media';
import { isTauriRuntime } from '@/lib/secure-storage';
import { useAccountStore } from '@/stores/account-store';
import { useManualStore, type ManualAgent, type ManualConversation } from '@/stores/manual-store';
import { useMissionStore } from '@/stores/mission-store';
import { useOrchestratorPreferencesStore } from '@/stores/orchestrator-preferences-store';
import { useSettingsStore } from '@/stores/settings-store';
import {
  boardApi,
  planApi,
  planSyncDotClass,
  planSyncLabel,
  sharedPlanningWorkspace,
  usePlanningStore,
  type DocumentVersion,
  type PlanExecutionRecord,
  type PlanSyncState,
  type PlanningBoard,
  type PlanningBoardVersion,
  type PlanningFile,
  type PlanningSource,
} from '@/stores/planning-store';
import { PlanningBoardView } from './planning-board';
import { PlanningDocumentEditor } from './planning-document';
import { PlanningMedia } from './planning-media';
import { ShareTriggerButton } from './planning-sharing';
import { useI18n } from '@/stores/language-store';

type LinkedPlan = {
  title: string;
  status?: 'draft' | 'ready';
  role: 'owner' | 'editor' | 'viewer';
  revision: number;
  updatedAt?: string;
  assets?: PlanningFile[];
  research: Array<{ path: string; markdown: string }>;
  markdown: string;
  board?: Omit<PlanningBoard, 'planId' | 'updatedAt'> | null;
  memberCount?: number;
  memberPreview?: Array<{ email: string; name?: string | null; avatarUrl?: string | null }>;
};

const selectClass =
  'h-9 min-w-0 w-full rounded-lg border border-input bg-background px-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring';

const timeLabel = (iso: string, locale: string) => {
  try {
    return new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
};

export function LinkedPlanningEditor({
  workspaceId,
  planId,
  localPlanId,
  onBack,
}: {
  workspaceId: string;
  planId: string;
  localPlanId?: string | null;
  onBack: () => void;
}) {
  const userId = useAuthSession().session.user?.id;
  if (!userId) return null;
  const scope = sharedPlanningWorkspace(userId, workspaceId);
  return (
    <Editor
      key={scope + ':' + planId}
      rawWorkspaceId={workspaceId}
      workspaceId={scope}
      planId={planId}
      localPlanId={localPlanId}
      onBack={onBack}
    />
  );
}

function Editor({
  rawWorkspaceId,
  workspaceId,
  planId,
  localPlanId,
  onBack,
}: {
  rawWorkspaceId: string;
  workspaceId: string;
  planId: string;
  localPlanId?: string | null;
  onBack: () => void;
}) {
  const { t, locale } = useI18n();
  const store = usePlanningStore();
  const [plan, setPlan] = useState<LinkedPlan | null>(null);
  const [path, setPath] = useState('board');
  const [showFiles, setShowFiles] = useState(false);
  const [syncState, setSyncState] = useState<PlanSyncState>('synced');
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const [shareConfirmStop, setShareConfirmStop] = useState(false);

  // Living plan executions & handoff
  const [executions, setExecutions] = useState<PlanExecutionRecord[]>([]);
  const [executionOpen, setExecutionOpen] = useState(false);
  const [target, setTarget] = useState<'manual' | 'orchestrator'>('manual');
  const [model, setModel] = useState('');
  const [reasoning, setReasoning] = useState('');
  const [handoffPending, setHandoffPending] = useState(false);

  const models = useAccountStore((state) => state.discoveredModels);
  const availableModels = models.filter(
    (item) => item.available && ['claude_code', 'codex', 'opencode', 'antigravity'].includes(item.runtimeType),
  );
  const chosenModel = availableModels.find((item) => item.catalogId === model) || availableModels[0];

  const request = useRef(0);
  const base = planApi(workspaceId, planId);

  const loadExecutions = useCallback(async () => {
    try {
      const res = await apiRequest<{ executions: PlanExecutionRecord[] }>(base + '/executions');
      if (Array.isArray(res?.executions)) setExecutions(res.executions);
    } catch {
      // Optional endpoint
    }
  }, [base]);

  const refresh = useCallback(async (): Promise<LinkedPlan | null> => {
    const generation = ++request.current;
    try {
      const data = await apiRequest<LinkedPlan>(base);
      if (generation !== request.current) return null;
      setPlan(data);
      setError('');
      return data;
    } catch (cause) {
      if (generation !== request.current) return null;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        setPlan(null);
        if (cause.status === 403 || cause.status === 404) {
          usePlanningStore.getState().clearWorkspaceDrafts(workspaceId, planId);
        }
      }
      setError(cause instanceof Error ? cause.message : t('The shared plan is unavailable.'));
      return null;
    }
  }, [base, workspaceId, planId, t]);

  const mirrorCloudToLocal = useCallback(
    async (data: LinkedPlan, kind: 'board' | 'document', docPath?: string) => {
      if (!localPlanId || data.role === 'viewer') return;
      try {
        const localBase = planApi(rawWorkspaceId, localPlanId);
        if (kind === 'board' && data.board) {
          const localBoardVer = await apiRequest<PlanningBoardVersion | null>(
            boardApi(rawWorkspaceId, localPlanId),
          ).catch(() => null);
          await apiRequest(boardApi(rawWorkspaceId, localPlanId), {
            method: 'PUT',
            body: JSON.stringify({
              board: {
                ...data.board,
                planId: localPlanId,
                updatedAt: data.updatedAt || new Date().toISOString(),
              },
              expectedRevision: localBoardVer?.revision ?? null,
            }),
          });
        } else if (kind === 'document') {
          const targetPath = docPath || 'plan.md';
          const content =
            targetPath === 'plan.md'
              ? data.markdown
              : data.research.find((note) => note.path === targetPath)?.markdown;
          if (content === undefined) return;
          const query = new URLSearchParams({ path: targetPath }).toString();
          const localDoc = await apiRequest<DocumentVersion>(`${localBase}/document?${query}`).catch(() => null);
          if (localDoc?.content === content) return;
          await apiRequest(`${localBase}/document?${query}`, {
            method: 'PUT',
            body: JSON.stringify({ content, expectedRevision: localDoc?.revision ?? null }),
          });
        }
      } catch {
        // Best-effort mirror to local plan so cloud saves never fail on local disk issues
      }
    },
    [localPlanId, rawWorkspaceId],
  );

  const handleCloudSaved = useCallback(
    async (kind: 'board' | 'document', docPath?: string) => {
      const data = await refresh();
      if (data) {
        await mirrorCloudToLocal(data, kind, docPath);
      }
    },
    [refresh, mirrorCloudToLocal],
  );

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
        void loadExecutions();
      }
    };
    void refresh();
    void loadExecutions();
    const timer = setInterval(tick, 5_000);
    window.addEventListener('focus', tick);
    window.addEventListener('online', tick);
    return () => {
      request.current++;
      clearInterval(timer);
      window.removeEventListener('focus', tick);
      window.removeEventListener('online', tick);
    };
  }, [refresh, loadExecutions]);

  const assets = plan?.assets ?? [];
  const files: PlanningFile[] = [
    ...(plan?.research ?? []).map((note) => ({
      path: note.path,
      byteSize: note.markdown.length,
      mimeType: 'text/markdown',
    })),
    ...assets,
  ];
  const readOnly = plan?.role === 'viewer';
  const planStatus = plan?.status ?? 'draft';
  const open = (next: string) => {
    setPath(next);
  };

  const upload = async (file?: File) => {
    if (!file || uploading || readOnly) return;
    setUploading(true);
    setError('');
    try {
      const added = await uploadPlanningMedia(base + '/assets?' + new URLSearchParams({ filename: file.name }), file);
      await refresh();
      open(added.path);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('The file could not be uploaded.'));
    } finally {
      setUploading(false);
    }
  };

  const leavePlan = async () => {
    try {
      await apiRequest('/planning-shares?' + new URLSearchParams({ id: planId, action: 'leave' }), { method: 'POST' });
      await apiRequest(base + '/link', { method: 'DELETE' }).catch(() => undefined);
      onBack();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Could not leave this plan.'));
    }
  };

  const handoff = async () => {
    if (!chosenModel || handoffPending) return;
    setHandoffPending(true);
    setError('');
    try {
      const prefsStore = useOrchestratorPreferencesStore.getState();
      const preferences = prefsStore.projects[rawWorkspaceId] || prefsStore.defaults;
      const options =
        target === 'orchestrator'
          ? {
              teamTemplate: preferences.teamTemplate,
              trustMode: preferences.trustMode,
              agentProfileIds: preferences.agentProfileIds,
              automationSettings: preferences.automationSettings,
              routeScope: preferences.modelScope === 'all' ? 'mission' : 'role',
              ...(preferences.modelScope === 'all' ? {} : { routeRole: 'orchestrator' }),
              workMode: 'execute',
              teamLaunch: preferences.teamLaunch,
            }
          : {};
      const id = crypto.randomUUID();
      const result = await apiRequest<{
        source: PlanningSource;
        conversation?: ManualConversation;
        agent?: ManualAgent;
        missionId?: string;
        prompt: string;
      }>(base + '/handoff', {
        method: 'POST',
        timeoutMs: 0,
        body: JSON.stringify({
          id,
          target,
          catalogId: chosenModel.catalogId,
          ...(reasoning ? { reasoning } : {}),
          options,
        }),
      });
      if (target === 'manual' && result.conversation && result.agent) {
        store.rememberSource('manual', result.conversation.id, result.source);
        await useManualStore.getState().refresh(rawWorkspaceId);
        useManualStore.getState().setDraft(result.agent.id, result.prompt);
        useManualStore.getState().select(result.conversation);
        if (isTauriRuntime()) {
          try {
            const launch = await apiRequest(`/manual/agents/${result.agent.id}/launch`, { method: 'POST' });
            await invoke('manual_terminal_start', { request: launch });
            useManualStore.getState().setSurface(result.conversation.id, 'code');
          } catch (cause) {
            useManualStore.getState().setSurface(result.conversation.id, 'chat');
            console.warn('Plan agent is ready; native launch can be retried.', cause);
          }
        }
      } else if (result.missionId) {
        store.rememberSource('orchestrator', result.missionId, result.source);
        await useMissionStore.getState().fetchMissions(rawWorkspaceId);
        useManualStore.getState().setMode('orchestrator');
        useMissionStore.getState().setActiveMission(result.missionId);
      }
      await loadExecutions();
      useSettingsStore.getState().setActiveView('chat');
      setExecutionOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Could not launch work from this shared plan.'));
    } finally {
      setHandoffPending(false);
    }
  };

  const openRun = async (run: PlanExecutionRecord) => {
    if (!run.targetId) return;
    try {
      if (run.target === 'manual') {
        await useManualStore.getState().refresh(rawWorkspaceId);
        const conversation = (useManualStore.getState().conversations[rawWorkspaceId] || []).find(
          (item) => item.id === run.targetId,
        );
        if (!conversation) throw new Error(t('The linked Manual conversation is unavailable.'));
        useManualStore.getState().select(conversation);
      } else {
        await useMissionStore.getState().fetchMissions(rawWorkspaceId);
        useManualStore.getState().setMode('orchestrator');
        useMissionStore.getState().setActiveMission(run.targetId);
      }
      useSettingsStore.getState().setActiveView('chat');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Could not open linked run.'));
    }
  };

  const sendUpdate = async (latestRun: PlanExecutionRecord) => {
    if (latestRun.target === 'manual' && latestRun.targetId) {
      try {
        await useManualStore.getState().refresh(rawWorkspaceId);
        const conversation = (useManualStore.getState().conversations[rawWorkspaceId] || []).find(
          (item) => item.id === latestRun.targetId,
        );
        if (!conversation) throw new Error(t('The linked Manual conversation is unavailable.'));
        const agentId = conversation.agents?.[0]?.id;
        if (agentId) {
          useManualStore
            .getState()
            .setDraft(
              agentId,
              `The shared plan "${plan?.title || 'Plan'}" has been updated to revision ${plan?.revision ?? ''}. Please review the latest plan edits and continue.`,
            );
        }
        useManualStore.getState().select(conversation);
        useSettingsStore.getState().setActiveView('chat');
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : t('Could not open Manual conversation.'));
      }
    } else {
      setTarget('orchestrator');
      setExecutionOpen(true);
    }
  };

  const latestRun = executions[0] ?? null;
  const planUpdatedSinceLastRun = Boolean(
    latestRun &&
      plan &&
      latestRun.sharedRevision != null &&
      plan.revision !== latestRun.sharedRevision,
  );

  return (
    <section
      aria-label={t('Linked planning workspace')}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-2">
        <div className="flex min-w-[min(9rem,100%)] flex-1 items-center gap-2">
          <Tooltip delayDuration={300}>
            <TooltipTrigger asChild>
              <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" aria-label={t('All plans')} onClick={onBack}>
                <ArrowLeft className="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('All plans')}</TooltipContent>
          </Tooltip>
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold">{plan?.title ?? t('Shared plan')}</h1>
            {plan && (
              <span className="mt-0.5 flex items-center gap-1.5 text-[10px] text-muted-foreground">
                <span className={`h-1.5 w-1.5 rounded-full ${planSyncDotClass(syncState)}`} />
                {t(planSyncLabel(syncState))} · {readOnly ? t('Can view') : plan.role === 'owner' ? t('Owner') : t('Can edit')}
              </span>
            )}
          </div>
        </div>

        {plan && (
          <div className="flex shrink-0 items-center gap-1">
            <nav aria-label={t('Shared plan views')} className="mr-1 flex items-center gap-0.5 rounded-lg bg-muted/50 p-0.5">
              <Button
                size="sm"
                variant={path === 'board' ? 'secondary' : 'ghost'}
                className="h-7 px-2.5 text-xs"
                onClick={() => open('board')}
              >
                {t('Board')}
              </Button>
              <Button
                size="sm"
                variant={path === 'plan.md' ? 'secondary' : 'ghost'}
                className="h-7 px-2.5 text-xs"
                onClick={() => open('plan.md')}
              >
                {t('Document')}
              </Button>
              <Button
                size="sm"
                variant={showFiles ? 'secondary' : 'ghost'}
                aria-expanded={showFiles}
                className="h-7 px-2.5 text-xs"
                onClick={() => setShowFiles((value) => !value)}
              >
                {t('Files')}
              </Button>
            </nav>

            {/* Status pill (read-only for viewers) */}
            <span
              className={`inline-flex h-7 items-center rounded-full px-2.5 text-[11px] font-medium ${
                planStatus === 'ready' ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'
              }`}
            >
              {planStatus === 'ready' ? t('Ready') : t('Draft')}
            </span>

            {/* Share avatar stack / button */}
            <ShareTriggerButton
              workspaceId={rawWorkspaceId}
              source={
                localPlanId
                  ? { workspaceId: rawWorkspaceId, id: localPlanId, title: plan.title, status: planStatus }
                  : undefined
              }
              sharedPlanId={planId}
              role={plan.role}
              origin="shared"
              open={shareDialogOpen}
              onOpenChange={(nextOpen) => {
                setShareDialogOpen(nextOpen);
                if (!nextOpen) setShareConfirmStop(false);
              }}
              initialConfirmStop={shareConfirmStop}
              memberPreview={plan.memberPreview}
              memberCount={plan.memberCount}
              onStoppedSharing={onBack}
              onLeftPlan={onBack}
            />

            {/* More menu */}
            <DropdownMenu>
              <Tooltip delayDuration={300}>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button size="icon" variant="ghost" aria-label={t('Plan actions')} className="h-7 w-7">
                      <MoreHorizontal className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('More actions')}</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end">
                {plan.role === 'owner' ? (
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onSelect={() => {
                      setShareConfirmStop(true);
                      setShareDialogOpen(true);
                    }}
                  >
                    <Trash2 className="mr-2 h-3.5 w-3.5" />
                    {t('Stop sharing')}
                  </DropdownMenuItem>
                ) : (
                  <>
                    <DropdownMenuItem
                      onSelect={() => {
                        void apiRequest(base + '/link', { method: 'DELETE' })
                          .then(onBack)
                          .catch((cause) => setError(cause instanceof Error ? cause.message : t('Could not unlink this plan.')));
                      }}
                    >
                      <Link2Off className="mr-2 h-3.5 w-3.5" />
                      {t('Unlink from workspace')}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      className="text-destructive focus:text-destructive"
                      onSelect={() => void leavePlan()}
                    >
                      <LogOut className="mr-2 h-3.5 w-3.5" />
                      {t('Leave plan')}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>

            <span aria-hidden="true" className="mx-1 h-4 w-px bg-border/60" />

            {/* Primary CTA */}
            <Tooltip delayDuration={300}>
              <TooltipTrigger asChild>
                <Button
                  size="sm"
                  className="h-7 gap-1.5 rounded-md px-2.5 text-xs font-medium"
                  disabled={handoffPending}
                  onClick={() => setExecutionOpen(true)}
                >
                  <Workflow className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden sm:inline">{t('Put plan to work')}</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('Put plan to work')}</TooltipContent>
            </Tooltip>
          </div>
        )}
      </header>

      {/* Enriched Linked work bar */}
      {executions.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 bg-muted/20 px-4 py-1.5 text-[11px] text-muted-foreground">
          <Workflow className="h-3 w-3 shrink-0" />
          <span className="shrink-0 font-medium">{t('Linked work')}</span>
          {executions.slice(0, 5).map((run) => (
            <button
              key={run.executionId}
              onClick={() => void openRun(run)}
              className="shrink-0 rounded-md border border-border bg-background px-2 py-0.5 hover:text-primary"
            >
              {run.target === 'manual' ? t('Manual') : t('Orchestrator')}
              {run.createdAt ? ` · ${timeLabel(run.createdAt, locale)}` : ''} ↗
            </button>
          ))}
          {planUpdatedSinceLastRun && latestRun && (
            <div className="ml-auto flex items-center gap-1.5">
              <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                {t('Plan updated since last run')}
              </span>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 gap-1 px-2 text-[11px]"
                onClick={() => void sendUpdate(latestRun)}
              >
                <Send className="h-3 w-3" />
                {t('Send update')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                onClick={() => {
                  setTarget(latestRun.target);
                  setExecutionOpen(true);
                }}
              >
                {t('Run updated plan')}
              </Button>
            </div>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="border-b px-5 py-2 text-xs text-destructive">
          {error}
        </p>
      )}
      {!plan && !error && (
        <p role="status" className="flex items-center gap-2 p-5 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('Loading shared plan…')}
        </p>
      )}
      {plan && (
        <div className="flex min-h-0 flex-1">
          {showFiles && (
            <aside className="w-64 shrink-0 space-y-2 overflow-y-auto border-r p-3" aria-label={t('Shared files')}>
              {!readOnly && (
                <label className="relative flex cursor-pointer items-center gap-2 rounded-md border p-2 text-xs">
                  <FileUp className="size-4" />
                  {uploading ? t('Uploading…') : t('Upload attachment')}
                  <input
                    aria-label={t('Upload shared attachment')}
                    type="file"
                    disabled={uploading}
                    className="absolute inset-0 cursor-pointer opacity-0"
                    onChange={(event) => {
                      void upload(event.target.files?.[0]);
                      event.target.value = '';
                    }}
                  />
                </label>
              )}
              {files.map((file) => (
                <button
                  key={file.path}
                  className="block w-full break-all rounded p-2 text-left text-xs hover:bg-muted"
                  aria-pressed={path === file.path}
                  onClick={() => open(file.path)}
                >
                  {file.path}
                </button>
              ))}
            </aside>
          )}
          {path === 'board' ? (
            <PlanningBoardView
              key={plan.role}
              workspaceId={workspaceId}
              planId={planId}
              planTitle={plan.title}
              readOnly={readOnly}
              files={files}
              refreshKey={plan.revision}
              onOpenFiles={() => setShowFiles(true)}
              onOpenDocument={() => open('plan.md')}
              onStatus={setSyncState}
              onSaved={() => void handleCloudSaved('board')}
              onFilesChanged={refresh}
            />
          ) : path.startsWith('assets/') ? (
            <div className="min-w-0 flex-1 overflow-auto p-5">
              <PlanningMedia workspaceId={workspaceId} planId={planId} path={path} />
            </div>
          ) : (
            <PlanningDocumentEditor
              key={plan.role + ':' + path}
              workspaceId={workspaceId}
              planId={planId}
              path={path}
              readOnly={readOnly}
              refreshKey={plan.revision}
              onStatus={setSyncState}
              onOpen={open}
              onSaved={() => void handleCloudSaved('document', path)}
            />
          )}
        </div>
      )}

      {/* Put plan to work dialog */}
      <Dialog open={executionOpen} onOpenChange={(isOpen) => !handoffPending && setExecutionOpen(isOpen)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('Put your plan to work')}</DialogTitle>
            <DialogDescription>
              {t('Launch work from your current plan — you can keep editing and adding steps anytime.')}
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3">
            {(
              [
                {
                  id: 'manual',
                  label: t('Manual'),
                  icon: TerminalSquare,
                  detail: t('Open an independent agent with the plan ready to send.'),
                },
                {
                  id: 'orchestrator',
                  label: t('Orchestrator'),
                  icon: Workflow,
                  detail: t('Start coordinated implementation using your project defaults.'),
                },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={target === item.id}
                onClick={() => setTarget(item.id)}
                className={`rounded-xl border p-4 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                  target === item.id ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/40'
                }`}
              >
                <item.icon className="mb-3 h-5 w-5 text-primary" />
                <span className="block text-sm font-semibold">{item.label}</span>
                <span className="mt-2 block text-xs leading-5 text-muted-foreground">{item.detail}</span>
              </button>
            ))}
          </div>
          <label className="grid gap-2 text-xs font-medium">
            {target === 'manual' ? t('Agent model') : t('Coordinator model')}
            <select
              aria-label={t('Execution model')}
              className={selectClass}
              value={chosenModel?.catalogId || ''}
              onChange={(event) => {
                setModel(event.target.value);
                setReasoning('');
              }}
            >
              <option value="" disabled>
                {t('Select a connected model')}
              </option>
              {availableModels.map((item) => (
                <option key={item.catalogId} value={item.catalogId}>
                  {item.name} · {item.accountName}
                </option>
              ))}
            </select>
          </label>
          {chosenModel?.supportedReasoning.length ? (
            <label className="grid gap-2 text-xs font-medium">
              {t('Reasoning')}
              <select
                aria-label={t('Execution reasoning')}
                className={selectClass}
                value={reasoning}
                onChange={(event) => setReasoning(event.target.value)}
              >
                <option value="">{t('Provider default')}</option>
                {chosenModel.supportedReasoning.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {executions.length > 0 && (
            <p className="rounded-lg bg-muted/40 p-3 text-xs leading-5 text-muted-foreground">
              {executions.length === 1
                ? t('This plan has {count} linked run. Launching starts a new iteration from your latest edits.', { count: executions.length })
                : t('This plan has {count} linked runs. Launching starts a new iteration from your latest edits.', { count: executions.length })}
            </p>
          )}
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={handoffPending} onClick={() => setExecutionOpen(false)}>
              {t('Cancel')}
            </Button>
            <Button disabled={!chosenModel || handoffPending} onClick={() => void handoff()}>
              {handoffPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <ArrowRight className="mr-2 h-4 w-4" />
              )}
              {target === 'manual' ? t('Continue in Manual') : t('Start Orchestrator')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

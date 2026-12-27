import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowLeft,
  ArrowRight,
  Link2Off,
  Loader2,
  LogOut,
  MoreHorizontal,
  RefreshCw,
  Send,
  TerminalSquare,
  Trash2,
  Workflow,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ApiError, apiRequest } from '@/lib/api-client';
import { useAuthSession } from '@/lib/auth-session';
import { publishPlanningMedia, uploadPlanningMedia } from '@/lib/planning-share-media';
import { getAuthToken } from '@/lib/token-provider';
import { isTauriRuntime } from '@/lib/secure-storage';
import { useAccountStore } from '@/stores/account-store';
import { supportsChat, useManualStore, type ManualAgent, type ManualConversation } from '@/stores/manual-store';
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
import { collectPlanReferencedAssets, matchLocalAssets, selectAssetsWithinSharedQuota } from './planning-asset-refs';
import { PlanningDocumentEditor } from './planning-document';
import { PlanningFilesDialog } from './planning-files-dialog';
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
  const userId = useAuthSession().session.user?.id;
  const store = usePlanningStore();
  const [plan, setPlan] = useState<LinkedPlan | null>(null);
  const [path, setPath] = useState('board');
  const [showFiles, setShowFiles] = useState(false);
  const [syncState, setSyncState] = useState<PlanSyncState>('synced');
  const [syncingNow, setSyncingNow] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [noteDialogOpen, setNoteDialogOpen] = useState(false);
  const [noteTitle, setNoteTitle] = useState('');
  const [creatingNote, setCreatingNote] = useState(false);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const [shareConfirmStop, setShareConfirmStop] = useState(false);
  const lastRevisionRef = useRef<number | null>(null);
  const syncedMissingAssetsKeyRef = useRef('');
  const syncingMissingAssetsRef = useRef(false);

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

  const mirrorCloudToLocal = useCallback(
    async (data: LinkedPlan, kind: 'board' | 'document' | 'all', docPath?: string) => {
      if (!localPlanId || data.role === 'viewer') return;
      try {
        const localBase = planApi(rawWorkspaceId, localPlanId);
        if ((kind === 'board' || kind === 'all') && data.board) {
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
        }
        if (kind === 'document' || kind === 'all') {
          const targetPaths =
            kind === 'all'
              ? ['plan.md', ...(data.research ?? []).map((note) => note.path)]
              : [docPath || 'plan.md'];
          for (const targetPath of targetPaths) {
            const content =
              targetPath === 'plan.md'
                ? data.markdown
                : data.research.find((note) => note.path === targetPath)?.markdown;
            if (content === undefined) continue;
            const query = new URLSearchParams({ path: targetPath }).toString();
            const localDoc = await apiRequest<DocumentVersion>(`${localBase}/document?${query}`).catch(() => null);
            if (localDoc?.content === content) continue;
            await apiRequest(`${localBase}/document?${query}`, {
              method: 'PUT',
              body: JSON.stringify({ content, expectedRevision: localDoc?.revision ?? null }),
            });
          }
        }
      } catch {
        // Best-effort mirror to local plan so cloud saves never fail on local disk issues
      }
    },
    [localPlanId, rawWorkspaceId],
  );

  const refresh = useCallback(async (options?: { manual?: boolean; suppressNotice?: boolean }): Promise<LinkedPlan | null> => {
    const generation = ++request.current;
    if (options?.manual) setSyncingNow(true);
    try {
      const data = await apiRequest<LinkedPlan>(base);
      if (generation !== request.current) return null;
      const previousRev = lastRevisionRef.current;
      lastRevisionRef.current = data.revision;
      setPlan(data);
      setError('');
      if (previousRev !== null && data.revision !== previousRev) {
        void mirrorCloudToLocal(data, 'all');
        if (!options?.suppressNotice) {
          setNotice(t('Synced to latest revision (v{rev}).', { rev: data.revision }));
        }
      } else if (options?.manual) {
        setNotice(t('Already up to date (v{rev}).', { rev: data.revision }));
      }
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
    } finally {
      if (options?.manual) setSyncingNow(false);
    }
  }, [base, workspaceId, planId, mirrorCloudToLocal, t]);

  const handleCloudSaved = useCallback(
    async (kind: 'board' | 'document', docPath?: string) => {
      const data = await refresh({ suppressNotice: true });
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
  const missingReferencedAssets = useMemo(() => {
    if (!plan) return [];
    const existing = new Set((plan.assets ?? []).map((item) => item.path));
    return collectPlanReferencedAssets(plan.board, plan.markdown, plan.research ?? []).filter(
      (assetPath) => !existing.has(assetPath),
    );
  }, [plan]);

  const syncMissingLocalAssets = useCallback(
    async (targetPlan: LinkedPlan, missingPaths: string[], options?: { manual?: boolean }): Promise<number> => {
      if (!localPlanId || targetPlan.role !== 'owner' || !missingPaths.length || syncingMissingAssetsRef.current) {
        return 0;
      }
      const token = getAuthToken();
      if (!token) return 0;
      syncingMissingAssetsRef.current = true;
      try {
        const localEndpoint = planApi(rawWorkspaceId, localPlanId);
        const localFiles = await apiRequest<PlanningFile[]>(localEndpoint + '/files');
        const localAssets = localFiles.filter((file) => file.path.startsWith('assets/'));
        const matched = matchLocalAssets(missingPaths, localAssets);
        if (!matched.length) return 0;
        const { eligible } = selectAssetsWithinSharedQuota(matched, targetPlan.assets ?? []);
        if (!eligible.length) return 0;
        let uploaded = 0;
        for (const file of eligible) {
          try {
            await publishPlanningMedia(planId, file.path, localEndpoint, token);
            uploaded += 1;
          } catch {
            // Continue uploading remaining eligible images
          }
        }
        if (uploaded > 0) {
          usePlanningStore.getState().bumpSharedMediaVersion(planId);
          await refresh({ suppressNotice: true });
          setNotice(
            uploaded === 1
              ? t('{count} missing plan image synced to the shared plan.', { count: uploaded })
              : t('{count} missing plan images synced to the shared plan.', { count: uploaded }),
          );
        }
        return uploaded;
      } catch (cause) {
        if (options?.manual) {
          setError(cause instanceof Error ? cause.message : t('The file could not be uploaded.'));
        }
        return 0;
      } finally {
        syncingMissingAssetsRef.current = false;
      }
    },
    [localPlanId, rawWorkspaceId, planId, refresh, t],
  );

  // Auto-upload missing local images referenced in plan.md/board/research when the owner opens an already-shared plan
  useEffect(() => {
    if (!plan || plan.role !== 'owner' || !localPlanId || missingReferencedAssets.length === 0) return;
    const syncKey = `${planId}:${plan.revision}:${missingReferencedAssets.join('|')}`;
    if (syncedMissingAssetsKeyRef.current === syncKey) return;
    syncedMissingAssetsKeyRef.current = syncKey;
    void syncMissingLocalAssets(plan, missingReferencedAssets);
  }, [plan, localPlanId, planId, missingReferencedAssets, syncMissingLocalAssets]);

  const files: PlanningFile[] = plan
    ? [
        { path: 'plan.md', byteSize: plan.markdown.length, mimeType: 'text/markdown' },
        ...(plan.research ?? []).map((note) => ({
          path: note.path,
          byteSize: note.markdown.length,
          mimeType: 'text/markdown',
        })),
        ...assets,
      ]
    : [];
  const readOnly = plan?.role === 'viewer';
  const planStatus = plan?.status ?? 'draft';
  const open = (next: string) => {
    setPath(next);
  };

  const uploadMany = async (incoming: File[]) => {
    if (!incoming.length || uploading || readOnly) return;
    setUploading(true);
    setError('');
    try {
      for (const file of incoming) {
        await uploadPlanningMedia(base + '/assets?' + new URLSearchParams({ filename: file.name }), file);
      }
      usePlanningStore.getState().bumpSharedMediaVersion(planId);
      await refresh({ suppressNotice: true });
      setNotice(
        incoming.length === 1
          ? t('{count} file saved in this plan.', { count: incoming.length })
          : t('{count} files saved in this plan.', { count: incoming.length }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('The file could not be uploaded.'));
    } finally {
      setUploading(false);
    }
  };

  const createResearchNote = async () => {
    if (!noteTitle.trim() || creatingNote || readOnly || !plan) return;
    setCreatingNote(true);
    setError('');
    try {
      const slug =
        noteTitle
          .normalize('NFKD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 60) || 'note';
      const notePath = `research/${slug}-${crypto.randomUUID().slice(0, 8)}.md`;
      await apiRequest(`${base}/document?path=${encodeURIComponent(notePath)}`, {
        method: 'PUT',
        body: JSON.stringify({ content: `# ${noteTitle.trim()}\n\n`, expectedRevision: null }),
      });
      setNoteDialogOpen(false);
      setNoteTitle('');
      await handleCloudSaved('document', notePath);
      open(notePath);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Could not create research note.'));
    } finally {
      setCreatingNote(false);
    }
  };

  const leavePlan = async () => {
    try {
      await apiRequest('/planning-shares?' + new URLSearchParams({ id: planId, action: 'leave' }), { method: 'POST' });
      if (userId) {
        await usePlanningStore.getState().unlinkSharedPlan(userId, rawWorkspaceId, planId).catch(() => undefined);
      } else {
        await apiRequest(base + '/link', { method: 'DELETE' }).catch(() => undefined);
      }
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
        useManualStore.getState().select(result.conversation);
        if (isTauriRuntime()) {
          try {
            const launch = await apiRequest(`/manual/agents/${result.agent.id}/launch`, { method: 'POST' });
            await invoke('manual_terminal_start', { request: launch });
            useManualStore.getState().setSurface(result.conversation.id, supportsChat(result.agent.runtimeType) ? 'chat' : 'code');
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
              <span className="mt-0.5 flex items-center gap-1.5 text-[10px] tabular-nums text-muted-foreground">
                <span className={`h-1.5 w-1.5 rounded-full ${planSyncDotClass(syncState)}`} />
                {t(planSyncLabel(syncState))} · v{plan.revision} · {readOnly ? t('Can view') : plan.role === 'owner' ? t('Owner') : t('Can edit')}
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

            {/* Manual sync button */}
            <Tooltip delayDuration={300}>
              <TooltipTrigger asChild>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7"
                  disabled={syncingNow}
                  aria-label={t('Sync now')}
                  onClick={() => {
                    void (async () => {
                      const latest = await refresh({ manual: true });
                      if (latest && latest.role === 'owner' && localPlanId) {
                        const existing = new Set((latest.assets ?? []).map((item) => item.path));
                        const missing = collectPlanReferencedAssets(latest.board, latest.markdown, latest.research ?? []).filter(
                          (assetPath) => !existing.has(assetPath),
                        );
                        if (missing.length > 0) {
                          await syncMissingLocalAssets(latest, missing, { manual: true });
                        }
                      }
                    })();
                  }}
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncingNow ? 'animate-spin' : ''}`} />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('Sync now')}</TooltipContent>
            </Tooltip>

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
              onSynced={() => void refresh({ suppressNotice: true })}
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
                        const action = userId
                          ? usePlanningStore.getState().unlinkSharedPlan(userId, rawWorkspaceId, planId)
                          : apiRequest(base + '/link', { method: 'DELETE' });
                        void action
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

      {notice && !error && (
        <div role="status" className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-primary/5 px-5 py-1.5 text-xs text-foreground">
          <span className="truncate">{notice}</span>
          <button type="button" aria-label={t('Dismiss message')} className="rounded p-0.5 text-muted-foreground hover:text-foreground" onClick={() => setNotice('')}>
            <X className="h-3.5 w-3.5" />
          </button>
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

      {plan && (
        <PlanningFilesDialog
          open={showFiles}
          onOpenChange={setShowFiles}
          workspaceId={workspaceId}
          planId={planId}
          files={files}
          readOnly={readOnly}
          pending={uploading}
          sharedRevision={plan.revision}
          onUploadFiles={(incoming) => void uploadMany(incoming)}
          onNewResearchNote={
            !readOnly
              ? () => {
                  setNoteTitle('');
                  setNoteDialogOpen(true);
                }
              : undefined
          }
          onOpenDocument={(docPath) => open(docPath)}
          onFilesMutated={(info) => {
            if (info?.kind === 'rename' && path === info.oldPath && info.newPath) {
              setPath(info.newPath);
            } else if (info?.kind === 'delete' && path === info.oldPath) {
              setPath('plan.md');
            }
            void refresh({ suppressNotice: true });
          }}
          onNotice={setNotice}
        />
      )}

      <Dialog open={noteDialogOpen} onOpenChange={(next) => !creatingNote && setNoteDialogOpen(next)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('New research note')}</DialogTitle>
            <DialogDescription>
              {t('A Markdown document for sources, comparisons and discoveries.')}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void createResearchNote();
            }}
          >
            <label className="mb-2 block text-xs font-medium" htmlFor="shared-note-title">
              {t('Title')}
            </label>
            <Input
              id="shared-note-title"
              autoFocus
              value={noteTitle}
              maxLength={200}
              onChange={(event) => setNoteTitle(event.target.value)}
              placeholder={t('e.g. Authentication options')}
            />
            <DialogFooter className="mt-5">
              <Button type="button" variant="outline" disabled={creatingNote} onClick={() => setNoteDialogOpen(false)}>
                {t('Cancel')}
              </Button>
              <Button type="submit" disabled={!noteTitle.trim() || creatingNote}>
                {creatingNote && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {t('Create note')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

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

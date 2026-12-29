import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Clock,
  History,
  Link2Off,
  Loader2,
  LogOut,
  MoreHorizontal,
  PanelRightOpen,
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
import { ApiError, apiRequest, getApiBaseUrl, runtimeHeaders } from '@/lib/api-client';
import { useAuthSession } from '@/lib/auth-session';
import { publishPlanningMedia, uploadPlanningMedia } from '@/lib/planning-share-media';
import { getAuthToken } from '@/lib/token-provider';
import { isTauriRuntime } from '@/lib/secure-storage';
import { useAccountStore } from '@/stores/account-store';
import { supportsChat, useManualStore, type ManualAgent, type ManualConversation } from '@/stores/manual-store';
import { useMissionStore } from '@/stores/mission-store';
import { useOrchestratorPreferencesStore } from '@/stores/orchestrator-preferences-store';
import { planningChatKey, usePlanningChatStore } from '@/stores/planning-chat-store';
import { useRightDockStore } from '@/stores/right-dock-store';
import { useSettingsStore } from '@/stores/settings-store';
import {
  documentKey,
  planApi,
  planSyncDotClass,
  planSyncLabelWithQueue,
  sharedPlanningWorkspace,
  usePlanningStore,
  type PlanExecutionRecord,
  type PlanSyncState,
  type PlanningBoard,
  type PlanningCollaborator,
  type PlanningFile,
  type PlanningSource,
  type PlanningSyncMetadata,
} from '@/stores/planning-store';
import { PlanningBoardView } from './planning-board';
import { collectPlanReferencedAssets, matchLocalAssets, selectAssetsWithinSharedQuota } from './planning-asset-refs';
import { PlanningChat } from './planning-chat';
import { PlanningDocumentEditor } from './planning-document';
import { PlanningFilesDialog } from './planning-files-dialog';
import { PlanningHistoryPanel } from './planning-history-panel';
import { PlanningMedia } from './planning-media';
import { ShareTriggerButton } from './planning-sharing';
import { PlanningActivityTimeline } from './planning-timeline';
import { useI18n } from '@/stores/language-store';

type SyncConflictState = {
  message: string;
  conflicts?: Array<{ target: string; id?: string; title?: string; reason: string }>;
  serverRevision?: number;
  localRevision?: number;
};

type LinkedPlan = {
  title: string;
  status?: 'draft' | 'ready';
  role: 'owner' | 'editor' | 'viewer';
  revision: number;
  updatedAt?: string;
  localPlanId?: string | null;
  planFilePath?: string | null;
  assets?: PlanningFile[];
  research: Array<{ path: string; markdown: string }>;
  markdown: string;
  board?: Omit<PlanningBoard, 'planId' | 'updatedAt'> | null;
  memberCount?: number;
  memberPreview?: Array<{ email: string; name?: string | null; avatarUrl?: string | null }>;
  collaborators?: PlanningCollaborator[];
  sync?: PlanningSyncMetadata;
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

function formatRelativeTime(iso: string | null | undefined, t: (k: string, v?: Record<string, string | number>) => string): string {
  if (!iso) return t('just now');
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return t('just now');
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return t('just now');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t('{n}m ago', { n: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return t('{n}h ago', { n: diffHr });
  const diffDay = Math.floor(diffHr / 24);
  return t('{n}d ago', { n: diffDay });
}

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
  const [pendingOps, setPendingOps] = useState(0);
  const [syncConflict, setSyncConflict] = useState<SyncConflictState | null>(null);
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [noteDialogOpen, setNoteDialogOpen] = useState(false);
  const [noteTitle, setNoteTitle] = useState('');
  const [creatingNote, setCreatingNote] = useState(false);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const [shareConfirmStop, setShareConfirmStop] = useState(false);
  const [assistantUpdatedPath, setAssistantUpdatedPath] = useState<string | null>(null);
  const [chatExpanded, setChatExpanded] = useState(false);
  const [availableWidth, setAvailableWidth] = useState(1200);
  const host = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const lastRevisionRef = useRef<number | null>(null);
  const syncedMissingAssetsKeyRef = useRef('');
  const syncingMissingAssetsRef = useRef(false);
  const syncingPushRef = useRef(false);
  const pendingPushPathRef = useRef<string | null>(null);

  // Living plan executions & handoff
  const [executions, setExecutions] = useState<PlanExecutionRecord[]>([]);
  const [executionOpen, setExecutionOpen] = useState(false);
  const [target, setTarget] = useState<'manual' | 'orchestrator'>('manual');
  const [model, setModel] = useState('');
  const [reasoning, setReasoning] = useState('');
  const [handoffPending, setHandoffPending] = useState(false);

  const effectiveLocalPlanId = localPlanId || plan?.localPlanId || null;

  const dockOpen = useRightDockStore((state) => state.open);
  const width = store.widths[rawWorkspaceId] || 440;
  const narrow = availableWidth < (dockOpen ? 1240 : 1120);
  const showChat = Boolean(plan && effectiveLocalPlanId) && store.chatHidden[rawWorkspaceId] === false && !(dockOpen && narrow);
  const overlayChat = narrow || chatExpanded;
  const maximumChatWidth = Math.max(320, Math.min(640, Math.floor(availableWidth - 466)));
  const effectiveChatWidth = Math.min(width, maximumChatWidth);
  const resizeChat = (value: number) =>
    store.setWidth(rawWorkspaceId, Math.min(maximumChatWidth, Math.max(320, value)));

  useEffect(() => {
    if (!host.current) return;
    const observer = new ResizeObserver((entries) => setAvailableWidth(entries[0].contentRect.width));
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!showChat || !overlayChat) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() =>
      host.current?.querySelector<HTMLElement>('[data-planning-assistant-panel] button')?.focus(),
    );
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        (event.target as HTMLElement)?.closest?.('[role="dialog"], [role="menu"]')
      ) {
        return;
      }
      event.preventDefault();
      if (chatExpanded && !narrow) setChatExpanded(false);
      else {
        store.setChatHidden(rawWorkspaceId, true);
        setChatExpanded(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKeyDown);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [showChat, overlayChat, chatExpanded, narrow, rawWorkspaceId, store.setChatHidden]);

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

  const refresh = useCallback(async (options?: { manual?: boolean; suppressNotice?: boolean }): Promise<LinkedPlan | null> => {
    const generation = ++request.current;
    if (options?.manual) setSyncingNow(true);
    try {
      const data = await apiRequest<LinkedPlan>(base);
      if (generation !== request.current) return null;
      const previousRev = lastRevisionRef.current;
      lastRevisionRef.current = data.revision;
      setPlan(data);
      usePlanningStore.getState().markLinkedPlanViewed(planId, data.revision);
      setPendingOps(data.sync?.pendingOps ?? 0);
      setSyncState(data.sync?.pendingOps ? 'offline' : 'synced');
      setError('');
      if (previousRev !== null && data.revision !== previousRev) {
        usePlanningStore.getState().bumpSharedMediaVersion(planId);
        if (userId) void usePlanningStore.getState().refreshLinked(userId, rawWorkspaceId);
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
      } else if (cause instanceof ApiError && cause.status >= 500) {
        setSyncState('offline');
      }
      setError(cause instanceof Error ? cause.message : t('The shared plan is unavailable.'));
      return null;
    } finally {
      if (options?.manual) setSyncingNow(false);
    }
  }, [base, workspaceId, planId, userId, rawWorkspaceId, t]);

  const handleCloudSaved = useCallback(
    async (_kind: 'board' | 'document', _docPath?: string) => {
      const data = await refresh({ suppressNotice: true });
      if (data && userId) {
        void usePlanningStore.getState().refreshLinked(userId, rawWorkspaceId);
      }
    },
    [refresh, userId, rawWorkspaceId],
  );

  const pushLocalMirrorToCloud = useCallback(
    async (changedPath?: string, options?: { forceOverwrite?: boolean }) => {
      if (syncingPushRef.current) {
        pendingPushPathRef.current = changedPath || '__pending__';
        return;
      }
      syncingPushRef.current = true;
      setSyncState('syncing');
      try {
        const result = await apiRequest<{
          pushed: boolean;
          autoMerged?: boolean;
          revision: number;
          sync?: PlanningSyncMetadata;
          plan?: LinkedPlan;
        }>(`${base}/sync-local`, {
          method: 'POST',
          body: JSON.stringify({
            direction: 'push',
            ...(options?.forceOverwrite ? { forceOverwrite: true } : {}),
          }),
        });
        setSyncConflict(null);
        setPendingOps(result?.sync?.pendingOps ?? 0);
        if (result?.plan) {
          lastRevisionRef.current = result.plan.revision;
          setPlan(result.plan);
          usePlanningStore.getState().markLinkedPlanViewed(planId, result.plan.revision);
          setSyncState('synced');
          usePlanningStore.getState().bumpSharedMediaVersion(planId);
          if (userId) void usePlanningStore.getState().refreshLinked(userId, rawWorkspaceId);
          if (result.pushed) {
            setNotice(
              result.autoMerged
                ? t('Auto-merged and synced to v{rev}.', { rev: result.plan.revision })
                : t('Synced assistant edits to v{rev}.', { rev: result.plan.revision }),
            );
          }
        } else {
          await refresh({ suppressNotice: true });
          setSyncState('synced');
        }
        if (changedPath) {
          const alreadyViewing =
            (changedPath === 'board.json' && path === 'board') ||
            (changedPath !== 'board.json' && path === changedPath);
          if (!alreadyViewing) {
            setAssistantUpdatedPath(changedPath);
          }
        }
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 409) {
          const details = cause.details as {
            conflicts?: SyncConflictState['conflicts'];
            serverRevision?: number;
            localRevision?: number;
          } | undefined;
          setSyncState('error');
          setSyncConflict({
            message: cause.message || t('Shared plan changed remotely while syncing.'),
            conflicts: details?.conflicts,
            serverRevision: details?.serverRevision,
            localRevision: details?.localRevision,
          });
        } else if (cause instanceof ApiError && cause.status >= 500) {
          setPendingOps((prev) => Math.max(1, prev + 1));
          setSyncState('offline');
        } else {
          setSyncState('error');
          setError(cause instanceof Error ? cause.message : t('Could not sync local changes to the shared plan.'));
        }
      } finally {
        syncingPushRef.current = false;
        const queuedPath = pendingPushPathRef.current;
        if (queuedPath) {
          pendingPushPathRef.current = null;
          void pushLocalMirrorToCloud(queuedPath === '__pending__' ? undefined : queuedPath);
        }
      }
    },
    [base, path, planId, rawWorkspaceId, refresh, t, userId],
  );

  const resolveConflictPull = async () => {
    setResolvingConflict(true);
    setError('');
    try {
      const result = await apiRequest<{ revision: number; plan?: LinkedPlan; sync?: PlanningSyncMetadata }>(
        `${base}/sync-local`,
        { method: 'POST', body: JSON.stringify({ direction: 'pull' }) },
      );
      setSyncConflict(null);
      setPendingOps(result?.sync?.pendingOps ?? 0);
      if (result?.plan) {
        lastRevisionRef.current = result.plan.revision;
        setPlan(result.plan);
      } else {
        await refresh({ suppressNotice: true });
      }
      setSyncState('synced');
      setNotice(t('Synced to latest revision (v{rev}).', { rev: result?.revision ?? plan?.revision ?? '' }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('The shared plan is unavailable.'));
    } finally {
      setResolvingConflict(false);
    }
  };

  const resolveConflictForcePush = async () => {
    setResolvingConflict(true);
    setError('');
    try {
      await pushLocalMirrorToCloud(undefined, { forceOverwrite: true });
    } finally {
      setResolvingConflict(false);
    }
  };

  const handleAssistantDocumentChange = useCallback(
    (changedPath: string) => {
      if (plan?.role === 'viewer') return;
      void pushLocalMirrorToCloud(changedPath);
    },
    [plan?.role, pushLocalMirrorToCloud],
  );

  const askBoardAssistant = (instruction = 'Help me shape this plan into a simple, readable project page.\n\n') => {
    if (!effectiveLocalPlanId) return;
    const chatStore = usePlanningChatStore.getState();
    const key = planningChatKey(rawWorkspaceId, effectiveLocalPlanId);
    const conversationKey = planningChatKey(rawWorkspaceId, effectiveLocalPlanId, chatStore.activeByPlan[key]);
    chatStore.setEditContext(conversationKey, instruction);
    store.setChatHidden(rawWorkspaceId, false);
    if (dockOpen && narrow) useRightDockStore.getState().closeDock();
  };

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
        void loadExecutions();
      }
    };
    const handleOnline = () => {
      void refresh({ suppressNotice: true });
      if (pendingOps > 0 && plan?.role !== 'viewer') {
        void pushLocalMirrorToCloud();
      }
    };
    void refresh();
    void loadExecutions();
    const timer = setInterval(tick, 5_000);
    window.addEventListener('focus', tick);
    window.addEventListener('online', handleOnline);
    return () => {
      request.current++;
      clearInterval(timer);
      window.removeEventListener('focus', tick);
      window.removeEventListener('online', handleOnline);
    };
  }, [refresh, loadExecutions, pendingOps, plan?.role, pushLocalMirrorToCloud]);

  // Live SSE auto-pull stream for sub-3s collaborator updates
  useEffect(() => {
    let disposed = false;
    let controller: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      if (disposed) return;
      controller = new AbortController();
      try {
        const headers = runtimeHeaders({ Accept: 'text/event-stream' });
        const token = getAuthToken();
        if (token) headers.set('Authorization', `Bearer ${token}`);
        const response = await fetch(`${getApiBaseUrl()}${base}/events`, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`SSE HTTP ${response.status}`);
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done || disposed) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame
              .split('\n')
              .find((line) => line.startsWith('data:'));
            if (!dataLine) continue;
            try {
              const evt = JSON.parse(dataLine.slice(5).trim()) as {
                type: string;
                revision?: number;
                sync?: PlanningSyncMetadata;
                conflicts?: SyncConflictState['conflicts'];
              };
              if (evt.sync && typeof evt.sync.pendingOps === 'number') {
                setPendingOps(evt.sync.pendingOps);
              }
              if (evt.type === 'plan_updated') {
                if (evt.revision == null || evt.revision !== lastRevisionRef.current) {
                  void refresh({ suppressNotice: true });
                }
              } else if (evt.type === 'conflict') {
                setSyncState('error');
                setSyncConflict({
                  message: t('Shared plan changed remotely while syncing.'),
                  conflicts: evt.conflicts,
                });
              }
            } catch {
              // Ignore malformed SSE payload
            }
          }
        }
      } catch {
        // Reconnect after backoff when visible
      }
      if (!disposed) {
        reconnectTimer = setTimeout(() => void connect(), 3_000);
      }
    };

    void connect();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      controller?.abort();
    };
  }, [base, refresh, t]);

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
  const readOnly = !plan || plan.role === 'viewer';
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
        const synced = await apiRequest<{
          revision?: number;
          planFilePath?: string | null;
          plan?: LinkedPlan;
        }>(`${base}/sync-local`, {
          method: 'POST',
          body: JSON.stringify({ direction: 'pull' }),
        }).catch(() => null);
        const latestRev = synced?.revision ?? plan?.revision ?? '';
        const mirrorPath = synced?.planFilePath ?? plan?.planFilePath ?? null;
        if (synced?.plan) {
          lastRevisionRef.current = synced.plan.revision;
          setPlan(synced.plan);
        }
        await useManualStore.getState().refresh(rawWorkspaceId);
        const conversation = (useManualStore.getState().conversations[rawWorkspaceId] || []).find(
          (item) => item.id === latestRun.targetId,
        );
        if (!conversation) throw new Error(t('The linked Manual conversation is unavailable.'));
        const agentId = conversation.agents?.[0]?.id;
        if (agentId) {
          const fileHint = mirrorPath ? ` (or read the synced file at "${mirrorPath}")` : '';
          useManualStore
            .getState()
            .setDraft(
              agentId,
              `The shared plan "${plan?.title || 'Plan'}" has been updated to revision v${latestRev}. Use atris_workspace MCP (plan_read with planId "${planId}" and path "plan.md", or board_read with planId "${planId}")${fileHint} to review the latest v${latestRev} edits and continue.`,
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
      ref={host}
      aria-label={t('Linked planning workspace')}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-transparent"
    >
      <div className="relative flex min-h-0 min-w-0 flex-1 gap-2 p-2">
        <section
          aria-label={t('Plan document panel')}
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-sm"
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
            <div className="flex min-w-0 items-center gap-1.5">
              <h1 className="truncate text-sm font-semibold">{plan?.title ?? t('Shared plan')}</h1>
              {plan?.board?.versionLabel && (
                <span className="shrink-0 rounded-full border border-primary/25 bg-primary/10 px-1.5 py-px font-mono text-[10px] font-medium text-primary">
                  {plan.board.versionLabel}
                </span>
              )}
            </div>
            {plan && (() => {
              const lastSyncedIso = plan.sync?.lastSyncedAt || plan.updatedAt;
              const isBusy = syncState === 'syncing' || syncState === 'saving' || syncingNow;
              const statusText = isBusy
                ? t(planSyncLabelWithQueue(syncState, pendingOps), { count: pendingOps })
                : `${t(planSyncLabelWithQueue(syncState, pendingOps), { count: pendingOps })} · ${formatRelativeTime(lastSyncedIso, t)}`;
              const collabCount = plan.collaborators?.length ?? plan.memberCount ?? 0;
              return (
                <Tooltip delayDuration={300}>
                  <TooltipTrigger asChild>
                    <span className="mt-0.5 inline-flex cursor-default items-center gap-1.5 text-[10px] tabular-nums text-muted-foreground">
                      <span className={`h-1.5 w-1.5 rounded-full ${planSyncDotClass(syncState)}`} />
                      {statusText} · {readOnly ? t('Can view') : plan.role === 'owner' ? t('Owner') : t('Can edit')}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="text-[11px]">
                    <p className="font-mono">
                      {t('Sync #{rev}', { rev: plan.revision })}
                      {lastSyncedIso ? ` · ${t('Last synced {time}', { time: timeLabel(lastSyncedIso, locale) })}` : ''}
                    </p>
                    {collabCount > 0 && (
                      <p className="mt-0.5 text-muted-foreground">
                        {collabCount === 1
                          ? t('{count} collaborator', { count: collabCount })
                          : t('{count} collaborators', { count: collabCount })}
                      </p>
                    )}
                  </TooltipContent>
                </Tooltip>
              );
            })()}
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
                variant={path !== 'board' && path !== 'timeline' && path !== 'history' ? 'secondary' : 'ghost'}
                className="h-7 px-2.5 text-xs"
                onClick={() => open('plan.md')}
              >
                {t('Document')}
              </Button>
              <Button
                size="sm"
                variant={path === 'timeline' ? 'secondary' : 'ghost'}
                className="h-7 gap-1 px-2.5 text-xs"
                onClick={() => open('timeline')}
              >
                <Clock className="h-3 w-3" />
                <span className="hidden sm:inline">{t('Timeline')}</span>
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
              {effectiveLocalPlanId && (
                <Button
                  size="sm"
                  variant={path === 'history' ? 'secondary' : 'ghost'}
                  className="h-7 gap-1 px-2.5 text-xs"
                  onClick={() => open('history')}
                >
                  <History className="h-3 w-3" />
                  <span className="hidden sm:inline">{t('History')}</span>
                </Button>
              )}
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

            {/* Plan Assistant toggle */}
            {effectiveLocalPlanId && (
              <Tooltip delayDuration={300}>
                <TooltipTrigger asChild>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={showChat ? t('Hide plan assistant') : t('Show plan assistant')}
                    className={`h-7 w-7 ${showChat ? 'bg-accent/70 text-foreground' : ''}`}
                    onClick={() => {
                      if (!showChat && dockOpen && narrow) useRightDockStore.getState().closeDock();
                      store.setChatHidden(rawWorkspaceId, showChat);
                    }}
                  >
                    <PanelRightOpen className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {showChat ? t('Hide plan assistant') : t('Show plan assistant')}
                </TooltipContent>
              </Tooltip>
            )}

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

      {assistantUpdatedPath && (
        <div role="status" className="flex shrink-0 items-center justify-between gap-2 border-b border-primary/20 bg-primary/5 px-4 py-1.5 text-xs">
          <span className="min-w-0 truncate text-foreground">
            {t('Assistant updated')} <code className="font-mono text-[11px]">{assistantUpdatedPath}</code>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={() => {
                open(assistantUpdatedPath === 'board.json' ? 'board' : assistantUpdatedPath);
                setAssistantUpdatedPath(null);
              }}
            >
              {t('View')}
            </Button>
            <button
              type="button"
              aria-label={t('Dismiss update notice')}
              className="rounded p-0.5 text-muted-foreground hover:text-foreground"
              onClick={() => setAssistantUpdatedPath(null)}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {syncConflict && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div className="min-w-0 space-y-1">
              <p className="font-semibold text-foreground">{t('Sync conflict detected')}</p>
              <p className="text-muted-foreground">
                {syncConflict.message} {t('A local backup is kept in History.')}
              </p>
              {syncConflict.conflicts && syncConflict.conflicts.length > 0 && (
                <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
                  {syncConflict.conflicts.slice(0, 4).map((c, idx) => (
                    <li key={`${c.target}-${c.id ?? idx}`}>
                      <span className="font-medium text-foreground">{c.title || c.id || c.target}</span>: {c.reason}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-xs"
              disabled={resolvingConflict}
              onClick={() => void resolveConflictPull()}
            >
              {t('Use remote version')}
            </Button>
            {!readOnly && (
              <Button
                size="sm"
                variant="secondary"
                className="h-7 px-2.5 text-xs"
                disabled={resolvingConflict}
                onClick={() => void resolveConflictForcePush()}
              >
                {t('Keep my changes')}
              </Button>
            )}
            {effectiveLocalPlanId && (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                onClick={() => open('history')}
              >
                {t('History')}
              </Button>
            )}
            <button
              type="button"
              aria-label={t('Dismiss message')}
              className="rounded p-1 text-muted-foreground hover:text-foreground"
              onClick={() => setSyncConflict(null)}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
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
              collaborators={plan.collaborators}
              files={files}
              refreshKey={plan.revision}
              onAskAI={!readOnly && effectiveLocalPlanId ? askBoardAssistant : undefined}
              onOpenFiles={() => setShowFiles(true)}
              onOpenDocument={() => open('plan.md')}
              onOpenHistory={effectiveLocalPlanId ? () => open('history') : undefined}
              onStatus={setSyncState}
              onSaved={() => void handleCloudSaved('board')}
              onFilesChanged={refresh}
            />
          ) : path === 'timeline' ? (
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
              <PlanningActivityTimeline
                workspaceId={workspaceId}
                planId={planId}
                board={
                  plan.board
                    ? { ...plan.board, schemaVersion: plan.board.schemaVersion ?? 2, planId, updatedAt: plan.updatedAt || '' }
                    : { schemaVersion: 2, planId, updatedAt: plan.updatedAt || '', sections: [] }
                }
                collaborators={plan.collaborators}
                readOnly={readOnly}
                onOpenSectionItem={(sectionPath, itemId) => {
                  usePlanningStore.getState().setLocation(documentKey(workspaceId, planId, 'location'), {
                    path: sectionPath,
                    itemId,
                  });
                  open('board');
                }}
              />
            </div>
          ) : path === 'history' && effectiveLocalPlanId ? (
            <PlanningHistoryPanel
              workspaceId={rawWorkspaceId}
              planId={effectiveLocalPlanId}
              readOnly={readOnly}
              onRestored={(kind, restoredPath) => {
                if (!readOnly) {
                  void pushLocalMirrorToCloud(kind === 'board' ? 'board.json' : restoredPath);
                }
                if (kind === 'board') open('board');
                else open(restoredPath);
              }}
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
              onOpenHistory={effectiveLocalPlanId ? () => open('history') : undefined}
              onSaved={() => void handleCloudSaved('document', path)}
            />
          )}
        </div>
      )}
        </section>

        {showChat && effectiveLocalPlanId && (
          <>
            {overlayChat && (
              <button
                type="button"
                aria-label={t('Close assistant overlay')}
                className="absolute inset-0 z-30 rounded-2xl bg-background/60 backdrop-blur-[2px]"
                onClick={() => {
                  if (chatExpanded) setChatExpanded(false);
                  else store.setChatHidden(rawWorkspaceId, true);
                }}
              />
            )}
            <aside
              data-planning-assistant-panel
              aria-label={t('Planning assistant panel')}
              onKeyDown={(event) => {
                if (
                  event.key === 'Escape' &&
                  overlayChat &&
                  !event.defaultPrevented &&
                  !(event.target as HTMLElement).closest('[role="dialog"], [role="menu"], [data-radix-popper-content-wrapper]')
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (chatExpanded && !narrow) setChatExpanded(false);
                  else store.setChatHidden(rawWorkspaceId, true);
                }
              }}
              className={
                chatExpanded
                  ? 'absolute inset-0 z-40 flex min-h-0 w-full flex-col rounded-2xl border border-border bg-background shadow-2xl'
                  : overlayChat
                    ? 'absolute inset-y-0 right-0 z-40 flex min-h-0 w-full max-w-[600px] flex-col rounded-2xl border border-border bg-background shadow-2xl'
                    : 'relative flex min-h-0 shrink-0 flex-col rounded-2xl border border-border bg-background shadow-sm'
              }
              style={overlayChat ? undefined : { width: effectiveChatWidth }}
            >
              {!overlayChat && (
                <div
                  role="separator"
                  aria-label={t('Resize planning assistant')}
                  aria-orientation="vertical"
                  aria-valuemin={320}
                  aria-valuemax={maximumChatWidth}
                  aria-valuenow={effectiveChatWidth}
                  tabIndex={0}
                  className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize touch-none hover:bg-primary/20 focus-visible:bg-primary/25 focus-visible:outline-none"
                  onPointerDown={(event) => {
                    drag.current = { x: event.clientX, width: effectiveChatWidth };
                    event.currentTarget.setPointerCapture(event.pointerId);
                  }}
                  onPointerMove={(event) => {
                    if (drag.current) resizeChat(drag.current.width + drag.current.x - event.clientX);
                  }}
                  onPointerUp={() => {
                    drag.current = null;
                  }}
                  onPointerCancel={() => {
                    drag.current = null;
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                      event.preventDefault();
                      resizeChat(effectiveChatWidth + (event.key === 'ArrowLeft' ? 20 : -20));
                    }
                  }}
                />
              )}
              <PlanningChat
                key={`${rawWorkspaceId}:${effectiveLocalPlanId}`}
                workspaceId={rawWorkspaceId}
                planId={effectiveLocalPlanId}
                readOnly={readOnly}
                onDocumentChange={handleAssistantDocumentChange}
                onClose={() => {
                  store.setChatHidden(rawWorkspaceId, true);
                  setChatExpanded(false);
                }}
                onExpand={() => setChatExpanded((value) => !value)}
                expanded={chatExpanded}
              />
            </aside>
          </>
        )}
      </div>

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

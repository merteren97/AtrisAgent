import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  Clock,
  FileText,
  FolderPlus,
  History,
  LayoutGrid,
  Link2Off,
  List,
  Loader2,
  MoreHorizontal,
  PanelRightOpen,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  TerminalSquare,
  Trash2,
  Upload,
  Users,
  Workflow,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { apiRequest, getApiBaseUrl, runtimeHeaders } from '@/lib/api-client';
import { useAuthSession } from '@/lib/auth-session';
import { getAuthToken } from '@/lib/token-provider';
import { isTauriRuntime } from '@/lib/secure-storage';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { supportsChat, useManualStore, type ManualAgent, type ManualConversation } from '@/stores/manual-store';
import { useMissionStore } from '@/stores/mission-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useAccountStore } from '@/stores/account-store';
import { useRightDockStore } from '@/stores/right-dock-store';
import { useOrchestratorPreferencesStore } from '@/stores/orchestrator-preferences-store';
import { planningChatKey, usePlanningChatStore } from '@/stores/planning-chat-store';
import {
  boardApi,
  documentKey,
  planApi,
  planSyncDotClass,
  planSyncLabel,
  usePlanningStore,
  type DocumentVersion,
  type PlanExecutionRecord,
  type PlanSyncState,
  type PlanningBoard,
  type PlanningBoardVersion,
  type PlanningCoverFit,
  type PlanningDocument,
  type PlanningFile,
  type PlanningSource,
} from '@/stores/planning-store';
import { PlanningDocumentEditor } from './planning-document';
import { PlanningBoardView } from './planning-board';
import { PlanningChat } from './planning-chat';
import { PlanningFilesDialog } from './planning-files-dialog';
import { PlanningHistoryPanel } from './planning-history-panel';
import { PlanningActivityTimeline } from './planning-timeline';
import { ShareTriggerButton, UserAvatar, type SharedPlanSummary } from './planning-sharing';
import { LinkedPlanningEditor } from './linked-planning-editor';
import { useI18n } from '@/stores/language-store';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const dateLabel = (date: string, locale: string) => new Date(date).toLocaleDateString(locale, { month: 'short', day: 'numeric' });
const timeLabel = (iso: string, locale: string) => {
  try {
    return new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
};
const selectClass =
  'h-9 min-w-0 w-full rounded-lg border border-input bg-background px-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring';
const mimeFor = (file: File) =>
  ({
    md: 'text/markdown',
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    pdf: 'application/pdf',
  })[file.name.split('.').pop()?.toLowerCase() || ''] || file.type;

export function PlanningWorkspace() {
  const { t } = useI18n();
  const workspaceId = useWorkspaceStore((state) => state.activeWorkspaceId);
  const planId = usePlanningStore((state) => (workspaceId ? state.activeByWorkspace[workspaceId] : null));
  const linkedPlanId = usePlanningStore((state) => (workspaceId ? state.linkedPlanByWorkspace[workspaceId] : null));
  if (!workspaceId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        {t('Open a project to start planning.')}
      </div>
    );
  }
  return <PlanningWorkspaceContent key={`${workspaceId}:${planId || 'library'}:${linkedPlanId || ''}`} workspaceId={workspaceId} />;
}

function PlanningWorkspaceContent({ workspaceId }: { workspaceId: string }) {
  const { t, locale } = useI18n();
  const { session } = useAuthSession();
  const userId = session.user?.id;
  const store = usePlanningStore();
  const workspace = useWorkspaceStore((state) => state.workspaces.find((item) => item.id === workspaceId));
  const plans = store.plans[workspaceId] || [];
  const planId = store.activeByWorkspace[workspaceId] || null;
  const linkedPlanId = store.linkedPlanByWorkspace[workspaceId] || null;
  const plan = plans.find((item) => item.id === planId);

  const [query, setQuery] = useState('');
  const [libraryTab, setLibraryTab] = useState<'my' | 'shared' | 'archive'>('my');
  const [listView, setListView] = useState(false);

  // Shared plans state (workspace-linked plans live in usePlanningStore so Sidebar stays in sync)
  const linkedPlans = store.linkedPlans[workspaceId] || [];
  const [remoteShares, setRemoteShares] = useState<SharedPlanSummary[]>([]);
  const [loadingShares, setLoadingShares] = useState(false);
  const [shareActionBusy, setShareActionBusy] = useState<string | null>(null);

  const locationKey = documentKey(workspaceId, planId || '', 'location');
  const savedLocation = store.locations[locationKey];
  const [view, setView] = useState<'board' | 'document' | 'timeline' | 'history'>(savedLocation?.view || 'board');
  const [liveBoard, setLiveBoard] = useState<PlanningBoard | null>(null);
  const [assistantUpdatedPath, setAssistantUpdatedPath] = useState<string | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [documentPath, setDocumentPath] = useState(savedLocation?.documentPath || 'plan.md');
  const [files, setFiles] = useState<PlanningFile[]>([]);
  const [refreshKey, setRefreshKey] = useState(0);
  const [saveStatus, setSaveStatus] = useState<PlanSyncState>('saved');
  const [boardStatus, setBoardStatus] = useState<PlanSyncState>('saving');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [title, setTitle] = useState('');
  const [dialog, setDialog] = useState<'note' | 'rename' | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PlanningDocument | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const [deleting, setDeleting] = useState(false);

  // Living plan executions & handoff
  const [executions, setExecutions] = useState<PlanExecutionRecord[]>([]);
  const [livePlanRevision, setLivePlanRevision] = useState<string | null>(null);
  const [liveBoardRevision, setLiveBoardRevision] = useState<string | null>(null);
  const [execution, setExecution] = useState(false);
  const [target, setTarget] = useState<'manual' | 'orchestrator'>('manual');
  const [model, setModel] = useState('');
  const [reasoning, setReasoning] = useState('');

  const [chatExpanded, setChatExpanded] = useState(false);
  const [availableWidth, setAvailableWidth] = useState(1200);
  const host = useRef<HTMLDivElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const actionBusy = useRef(false);
  const selection = useRef(planId);
  selection.current = planId;

  const models = useAccountStore((state) => state.discoveredModels);
  const availableModels = models.filter(
    (item) => item.available && ['claude_code', 'codex', 'opencode', 'antigravity'].includes(item.runtimeType),
  );
  const chosenModel = availableModels.find((item) => item.catalogId === model) || availableModels[0];
  const dockOpen = useRightDockStore((state) => state.open);
  const width = store.widths[workspaceId] || 440;
  const narrow = availableWidth < (dockOpen ? 1240 : 1120);
  const showChat = store.chatHidden[workspaceId] === false && !(dockOpen && narrow);
  const overlayChat = narrow || chatExpanded;
  const maximumChatWidth = Math.max(320, Math.min(640, Math.floor(availableWidth - 466)));
  const effectiveChatWidth = Math.min(width, maximumChatWidth);
  const resizeChat = (value: number) => store.setWidth(workspaceId, Math.min(maximumChatWidth, Math.max(320, value)));

  const refreshShared = useCallback(async () => {
    if (!userId) {
      await usePlanningStore.getState().refreshLinked(undefined, workspaceId);
      setRemoteShares([]);
      return;
    }
    setLoadingShares(true);
    try {
      const [, remote] = await Promise.all([
        usePlanningStore.getState().refreshLinked(userId, workspaceId),
        apiRequest<{ plans: SharedPlanSummary[] }>('/planning-shares').catch(() => ({ plans: [] })),
      ]);
      setRemoteShares(Array.isArray(remote?.plans) ? remote.plans : []);
    } finally {
      setLoadingShares(false);
    }
  }, [userId, workspaceId]);

  useEffect(() => {
    void refreshShared();
  }, [refreshShared]);

  const manualIds = useManualStore(state => state.conversations[workspaceId]?.map(item => item.id).join(','));
  const executionRequest = useRef(0);
  const loadExecutionsAndRevisions = useCallback(async () => {
    const request = ++executionRequest.current;
    if (!planId) {
      setExecutions([]);
      setLivePlanRevision(null);
      setLiveBoardRevision(null);
      setLiveBoard(null);
      return;
    }
    const base = planApi(workspaceId, planId);
    const [execRes, docRes, boardRes] = await Promise.all([
      apiRequest<{ executions: PlanExecutionRecord[] }>(base + '/executions').catch(() => null),
      apiRequest<DocumentVersion>(base + '/document?path=plan.md').catch(() => null),
      apiRequest<PlanningBoardVersion | null>(boardApi(workspaceId, planId)).catch(() => null),
    ]);
    if (selection.current !== planId || request !== executionRequest.current) return;
    if (boardRes?.board) setLiveBoard(boardRes.board);
    if (execRes && Array.isArray(execRes.executions)) setExecutions(execRes.executions);
    if (docRes) setLivePlanRevision(docRes.revision);
    if (boardRes) setLiveBoardRevision(boardRes.revision);
  }, [workspaceId, planId]);

  useEffect(() => {
    void loadExecutionsAndRevisions();
  }, [loadExecutionsAndRevisions, refreshKey, manualIds]);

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
        store.setChatHidden(workspaceId, true);
        setChatExpanded(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKeyDown);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [showChat, overlayChat, chatExpanded, narrow, workspaceId, store.setChatHidden]);

  useEffect(() => {
    void usePlanningStore.getState().refresh(workspaceId);
  }, [workspaceId]);

  useEffect(() => {
    if (store.creating) setTitle('');
  }, [store.creating]);

  useEffect(() => {
    if (!host.current) return;
    const observer = new ResizeObserver((entries) => setAvailableWidth(entries[0].contentRect.width));
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (planId) store.setLocation(locationKey, { view, documentPath });
  }, [planId, locationKey, view, documentPath, store.setLocation]);

  useEffect(() => {
    if (view === 'board') setSaveStatus(boardStatus);
  }, [boardStatus, view]);

  const refreshFiles = useCallback(async () => {
    if (!planId) return;
    try {
      const next = await apiRequest<PlanningFile[]>(`${planApi(workspaceId, planId)}/files`);
      if (selection.current === planId) setFiles(next);
    } catch (cause) {
      if (selection.current === planId) setError(message(cause));
    }
  }, [workspaceId, planId]);

  useEffect(() => {
    setFiles([]);
    void refreshFiles();
    const tick = () => {
      if (document.visibilityState === 'visible') {
        void refreshFiles();
        void usePlanningStore.getState().refresh(workspaceId);
        void loadExecutionsAndRevisions();
      }
    };
    const timer = setInterval(tick, 10_000);
    window.addEventListener('focus', tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', tick);
    };
  }, [refreshFiles, workspaceId, loadExecutionsAndRevisions]);

  const action = async (work: () => Promise<void>) => {
    if (actionBusy.current) return;
    actionBusy.current = true;
    setPending(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(message(cause));
    } finally {
      actionBusy.current = false;
      setPending(false);
    }
  };

  const openDocument = useCallback(
    (path: string) => {
      if (path === 'board.json') {
        setView('board');
        void usePlanningStore.getState().refresh(workspaceId);
      } else {
        setDocumentPath(path);
        setView('document');
      }
      setAssistantUpdatedPath(null);
      setRefreshKey((value) => value + 1);
      void refreshFiles();
    },
    [refreshFiles, workspaceId],
  );

  const handleAssistantArtifactUpdate = useCallback(
    (path: string) => {
      setRefreshKey((value) => value + 1);
      void refreshFiles();
      void loadExecutionsAndRevisions();
      const alreadyViewing =
        (path === 'board.json' && view === 'board') ||
        (path !== 'board.json' && view === 'document' && documentPath === path);
      if (!alreadyViewing) {
        setAssistantUpdatedPath(path);
      }
    },
    [documentPath, loadExecutionsAndRevisions, refreshFiles, view],
  );

  const askBoardAssistant = (instruction = 'Help me shape this plan into a simple, readable project page.\n\n') => {
    if (!planId) return;
    const chatStore = usePlanningChatStore.getState();
    const key = planningChatKey(workspaceId, planId);
    const conversationKey = planningChatKey(workspaceId, planId, chatStore.activeByPlan[key]);
    chatStore.setEditContext(conversationKey, instruction);
    store.setChatHidden(workspaceId, false);
    if (dockOpen && narrow) useRightDockStore.getState().closeDock();
  };

  const openPlan = (id: string | null) => store.select(workspaceId, id);
  const openLinkedPlan = (sharedId: string | null) => store.selectLinkedPlan(workspaceId, sharedId);
  const create = () => {
    setTitle('');
    store.setCreating(true);
  };

  const openDeleteDialog = (targetPlan: PlanningDocument) => {
    setDeleteError('');
    setDeleteTarget(targetPlan);
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    const targetPlan = deleteTarget;
    setDeleting(true);
    setDeleteError('');
    try {
      await store.remove(workspaceId, targetPlan.id);
      usePlanningChatStore.setState((state) => {
        const keepKey = (key: string) => {
          try {
            const parsed = JSON.parse(key);
            if (Array.isArray(parsed) && parsed[0] === workspaceId && parsed[1] === targetPlan.id) return false;
          } catch {
            // ignore non-JSON keys
          }
          return true;
        };
        return {
          plans: Object.fromEntries(Object.entries(state.plans).filter(([key]) => keepKey(key))),
          activeByPlan: Object.fromEntries(Object.entries(state.activeByPlan).filter(([key]) => keepKey(key))),
          files: Object.fromEntries(Object.entries(state.files).filter(([key]) => keepKey(key))),
          staged: Object.fromEntries(Object.entries(state.staged).filter(([key]) => keepKey(key))),
        };
      });
      if (planId === targetPlan.id) {
        openPlan(null);
      }
      setDeleteTarget(null);
      setNotice(t('Plan and all its files were permanently deleted.'));
      void usePlanningStore.getState().refresh(workspaceId);
    } catch (cause) {
      setDeleteError(message(cause));
    } finally {
      setDeleting(false);
    }
  };

  const submitTitle = () =>
    void action(async () => {
      if (store.creating) await store.create(workspaceId, title.trim());
      else if (dialog === 'rename' && planId) {
        await store.update(workspaceId, planId, { title: title.trim() });
        setRefreshKey((value) => value + 1);
        setDialog(null);
      } else if (dialog === 'note' && planId) {
        const slug =
          title
            .normalize('NFKD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 60) || 'note';
        const path = `research/${slug}-${crypto.randomUUID().slice(0, 8)}.md`;
        await apiRequest(`${planApi(workspaceId, planId)}/document?path=${encodeURIComponent(path)}`, {
          method: 'PUT',
          body: JSON.stringify({ content: `# ${title.trim()}\n\n`, expectedRevision: null }),
        });
        setDialog(null);
        openDocument(path);
      }
    });

  const importPlan = (file?: File) =>
    file &&
    void action(async () => {
      if (file.size > 4 * 1024 * 1024) throw new Error(t('Markdown files must be 4 MB or smaller.'));
      await store.create(workspaceId, file.name.replace(/\.md$/i, '').replace(/[-_]/g, ' '), await file.text());
      setNotice(t('Markdown imported. Add any referenced media from the Files tab.'));
    });

  const importFiles = (incoming: File[]) =>
    planId &&
    void action(async () => {
      const uploadOne = async (file: File) => {
        if (file.size > 512 * 1024 * 1024) throw new Error(t('{name} exceeds 512 MB.', { name: file.name }));
        if (/\.md$/i.test(file.name)) {
          if (file.size > 4 * 1024 * 1024) throw new Error(t('Markdown files must be 4 MB or smaller.'));
          await apiRequest(`${planApi(workspaceId, planId)}/import`, {
            method: 'POST',
            body: JSON.stringify({ filename: file.name, content: await file.text() }),
          });
          return;
        }
        const headers = runtimeHeaders({ 'Content-Type': 'application/octet-stream' });
        const token = getAuthToken();
        if (token) headers.set('Authorization', `Bearer ${token}`);
        const response = await fetch(
          `${getApiBaseUrl()}${planApi(workspaceId, planId)}/assets?filename=${encodeURIComponent(file.name)}&mimeType=${encodeURIComponent(mimeFor(file))}`,
          { method: 'POST', headers, body: file },
        );
        if (!response.ok) {
          const result = await response.json().catch(() => ({}));
          throw new Error(result.error || t('Import failed ({status}).', { status: response.status }));
        }
      };
      const concurrency = Math.min(3, incoming.length);
      let cursor = 0;
      await Promise.all(Array.from({ length: concurrency }, async () => {
        while (cursor < incoming.length) {
          const next = incoming[cursor++];
          await uploadOne(next);
        }
      }));
      await refreshFiles();
      setFilesOpen(true);
      setNotice(
        incoming.length === 1
          ? t('{count} file saved in this plan.', { count: incoming.length })
          : t('{count} files saved in this plan.', { count: incoming.length }),
      );
    });

  const insertAsset = (file: PlanningFile) =>
    void action(async () => {
      if (!planId) return;
      const latest = await apiRequest<DocumentVersion>(`${planApi(workspaceId, planId)}/document?path=plan.md`);
      const key = documentKey(workspaceId, planId, 'plan.md');
      const draft = usePlanningStore.getState().drafts[key];
      const label = file.path.split('/').pop()!;
      const link = `${file.mimeType.startsWith('image/') ? '!' : ''}[${label}](${file.path.split('/').map(encodeURIComponent).join('/')})`;
      store.setDraft(key, {
        content: `${draft?.content ?? latest.content}\n\n${link}\n`,
        baseContent: draft?.baseContent ?? latest.content,
        baseRevision: draft?.baseRevision ?? latest.revision,
      });
      openDocument('plan.md');
    });

  const setBoardBranding = (assetPath: string, coverFit: PlanningCoverFit) =>
    void action(async () => {
      if (!planId) return;
      const latest = await apiRequest<PlanningBoardVersion | null>(boardApi(workspaceId, planId));
      const nextBoard = latest
        ? { ...latest.board, cover: assetPath, coverFit }
        : {
            schemaVersion: 1 as const,
            planId,
            updatedAt: new Date().toISOString(),
            title: plan?.title,
            cover: assetPath,
            coverFit,
            sections: [],
          };
      await apiRequest(boardApi(workspaceId, planId), {
        method: 'PUT',
        body: JSON.stringify({ board: nextBoard, expectedRevision: latest?.revision ?? null }),
      });
      setRefreshKey((value) => value + 1);
      setNotice(coverFit === 'logo' ? t('Updated plan logo.') : t('Updated plan cover.'));
    });

  const saveAll = async () => {
    if (!planId) return;
    const drafts = Object.entries(usePlanningStore.getState().drafts).filter(([key]) => {
      const ids = JSON.parse(key);
      return ids[0] === workspaceId && ids[1] === planId;
    });
    for (const [key, draft] of drafts) {
      const path = JSON.parse(key)[2];
      if (path === 'board.json') throw new Error(t('Save or resolve the preserved board draft before starting work.'));
      const endpoint = `${planApi(workspaceId, planId)}/document?path=${encodeURIComponent(path)}`;
      const disk = await apiRequest<DocumentVersion>(endpoint);
      if (disk.content !== draft.content) {
        await apiRequest(endpoint, {
          method: 'PUT',
          body: JSON.stringify({ content: draft.content, expectedRevision: draft.baseRevision }),
        });
      }
      store.clearDraft(key, draft.content);
    }
  };

  const canStartWork = boardStatus === 'saved' || boardStatus === 'no_board' || boardStatus === 'synced';

  const beginExecution = (preselectedTarget?: 'manual' | 'orchestrator') => {
    if (!canStartWork) {
      setError(t('Wait for the board to save or resolve its save error before starting work.'));
      return;
    }
    const selected = planId ? usePlanningChatStore.getState().plans[planningChatKey(workspaceId, planId)] : undefined;
    if (preselectedTarget) setTarget(preselectedTarget);
    setModel(selected?.catalogId || '');
    setReasoning(selected?.reasoning || '');
    setExecution(true);
  };

  const handoff = () =>
    void action(async () => {
      if (!planId || !chosenModel) return;
      if (!canStartWork) {
        throw new Error(t('Wait for the board to save or resolve its save error before starting work.'));
      }
      await saveAll();
      const prefsStore = useOrchestratorPreferencesStore.getState();
      const preferences = prefsStore.projects[workspaceId] || prefsStore.defaults;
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
      const latest = await apiRequest<DocumentVersion>(`${planApi(workspaceId, planId)}/document?path=plan.md`);
      const fingerprint = JSON.stringify([workspaceId, planId, latest.revision, target, chosenModel.catalogId, reasoning, options]);
      const id = store.prepareHandoff(fingerprint);
      const result = await apiRequest<{
        source: PlanningSource;
        conversation?: ManualConversation;
        agent?: ManualAgent;
        missionId?: string;
      }>(`${planApi(workspaceId, planId)}/handoff`, {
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
        await useManualStore.getState().refresh(workspaceId);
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
        await useMissionStore.getState().fetchMissions(workspaceId);
        useManualStore.getState().setMode('orchestrator');
        useMissionStore.getState().setActiveMission(result.missionId);
      }
      store.acknowledgeHandoff(fingerprint, id);
      await loadExecutionsAndRevisions();
      useSettingsStore.getState().setActiveView('chat');
      setExecution(false);
    });

  const openRun = (kind: 'manual' | 'orchestrator', id: string) =>
    void action(async () => {
      if (kind === 'manual') {
        await useManualStore.getState().refresh(workspaceId);
        const conversation = (useManualStore.getState().conversations[workspaceId] || []).find((item) => item.id === id);
        if (!conversation) throw new Error(t('The linked Manual conversation is unavailable.'));
        useManualStore.getState().select(conversation);
      } else {
        await useMissionStore.getState().fetchMissions(workspaceId);
        useManualStore.getState().setMode('orchestrator');
        useMissionStore.getState().setActiveMission(id);
      }
      useSettingsStore.getState().setActiveView('chat');
    });

  const sendUpdateToRun = (latestRun: PlanExecutionRecord) =>
    void action(async () => {
      if (latestRun.target === 'manual' && latestRun.targetId) {
        await useManualStore.getState().refresh(workspaceId);
        const conversation = (useManualStore.getState().conversations[workspaceId] || []).find(
          (item) => item.id === latestRun.targetId,
        );
        if (!conversation) throw new Error(t('The linked Manual conversation is unavailable.'));
        const agentId = conversation.agents?.[0]?.id;
        if (agentId) {
          useManualStore
            .getState()
            .setDraft(
              agentId,
              `The plan "${plan?.title || 'Plan'}" has been updated since the last run. Please review the latest edits in plan.md and the board, then continue.`,
            );
        }
        useManualStore.getState().select(conversation);
        useSettingsStore.getState().setActiveView('chat');
      } else {
        beginExecution('orchestrator');
      }
    });

  const acceptInvite = async (sharedId: string) => {
    if (!userId || shareActionBusy) return;
    setShareActionBusy(sharedId);
    setError('');
    try {
      await apiRequest('/planning-shares?' + new URLSearchParams({ id: sharedId, action: 'accept' }), { method: 'POST' });
      await usePlanningStore.getState().linkSharedPlan(userId, workspaceId, sharedId);
      await refreshShared();
      openLinkedPlan(sharedId);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setShareActionBusy(null);
    }
  };

  const declineInvite = async (sharedId: string) => {
    if (shareActionBusy) return;
    setShareActionBusy(sharedId);
    setError('');
    try {
      await apiRequest('/planning-shares?' + new URLSearchParams({ id: sharedId, action: 'decline' }), { method: 'POST' });
      await refreshShared();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setShareActionBusy(null);
    }
  };

  const addSharedToWorkspace = async (sharedId: string, openAfter = false) => {
    if (!userId || shareActionBusy) return;
    setShareActionBusy(sharedId);
    setError('');
    try {
      await usePlanningStore.getState().linkSharedPlan(userId, workspaceId, sharedId);
      await refreshShared();
      if (openAfter) {
        openLinkedPlan(sharedId);
      } else {
        setNotice(t('Added to {workspace}. Changes sync automatically between collaborators.', { workspace: workspace?.name || t('this workspace') }));
      }
    } catch (cause) {
      setError(message(cause));
    } finally {
      setShareActionBusy(null);
    }
  };

  const removeSharedFromWorkspace = async (sharedId: string) => {
    if (!userId || shareActionBusy) return;
    setShareActionBusy(sharedId);
    setError('');
    try {
      await usePlanningStore.getState().unlinkSharedPlan(userId, workspaceId, sharedId);
      await refreshShared();
      setNotice(t('Removed from {workspace}. You can still access it under Shared with me.', { workspace: workspace?.name || t('this workspace') }));
    } catch (cause) {
      setError(message(cause));
    } finally {
      setShareActionBusy(null);
    }
  };

  const openSharedFromLibrary = async (sharedId: string) => {
    if (!userId || shareActionBusy) return;
    if (linkedPlanIds.has(sharedId)) {
      openLinkedPlan(sharedId);
      return;
    }
    await addSharedToWorkspace(sharedId, true);
  };

  const linkedPlanIds = useMemo(() => new Set(linkedPlans.map((item) => item.id)), [linkedPlans]);

  const linkedByLocalId = useMemo(() => {
    const map = new Map<string, SharedPlanSummary>();
    for (const item of linkedPlans) {
      if (item.localPlanId) {
        map.set(item.localPlanId, {
          ...item,
          status: item.status ?? 'draft',
          revision: item.revision ?? 1,
          pending: Boolean(item.pending),
        });
      }
    }
    return map;
  }, [linkedPlans]);

  const standaloneLinkedPlans = useMemo(() => {
    const localIds = new Set(plans.map((p) => p.id));
    const lowerQuery = query.toLocaleLowerCase();
    return linkedPlans.filter(
      (item) =>
        (!item.localPlanId || !localIds.has(item.localPlanId)) &&
        item.title.toLocaleLowerCase().includes(lowerQuery),
    );
  }, [linkedPlans, plans, query]);

  const linkedForCurrentPlan = plan ? linkedByLocalId.get(plan.id) ?? null : null;

  const pendingInvites = useMemo(
    () =>
      remoteShares.filter(
        (item) => item.pending && item.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
      ),
    [remoteShares, query],
  );

  const acceptedSharedPlans = useMemo(() => {
    const seen = new Set<string>();
    const combined: SharedPlanSummary[] = [];
    for (const item of [...linkedPlans, ...remoteShares]) {
      if (item.pending || seen.has(item.id)) continue;
      seen.add(item.id);
      // Skip owner's plans that are already represented in My plans via localPlanId
      if (item.role === 'owner' && item.localPlanId && plans.some((p) => p.id === item.localPlanId)) continue;
      if (!item.title.toLocaleLowerCase().includes(query.toLocaleLowerCase())) continue;
      combined.push({
        ...item,
        status: item.status ?? 'draft',
        revision: item.revision ?? 1,
        pending: Boolean(item.pending),
      });
    }
    return combined;
  }, [linkedPlans, remoteShares, plans, query]);

  const totalPendingInvites = useMemo(() => remoteShares.filter((item) => item.pending).length, [remoteShares]);

  const visiblePlans = plans
    .filter(
      (item) =>
        Boolean(item.archivedAt) === (libraryTab === 'archive') &&
        item.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
    )
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));

  const latestRun = executions[0] ?? null;
  const planUpdatedSinceLastRun = Boolean(
    latestRun &&
      ((livePlanRevision && latestRun.planRevision && livePlanRevision !== latestRun.planRevision) ||
        (liveBoardRevision && latestRun.boardRevision && liveBoardRevision !== latestRun.boardRevision)),
  );

  if (linkedPlanId) {
    const activeLinked = linkedPlans.find((item) => item.id === linkedPlanId);
    return (
      <LinkedPlanningEditor
        workspaceId={workspaceId}
        planId={linkedPlanId}
        localPlanId={activeLinked?.localPlanId ?? null}
        onBack={() => {
          openLinkedPlan(null);
          void refreshShared();
        }}
      />
    );
  }

  return (
    <section
      ref={host}
      aria-label={t('Planning workspace')}
      className={`relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${plan ? 'bg-transparent' : 'bg-background'}`}
    >
      <input
        ref={importInput}
        type="file"
        accept=".md,text/markdown"
        className="hidden"
        aria-label={t('Import Markdown plan')}
        onChange={(event) => {
          importPlan(event.target.files?.[0]);
          event.target.value = '';
        }}
      />
      <input
        ref={uploadInput}
        type="file"
        multiple
        className="hidden"
        aria-label={t('Import plan files')}
        accept=".md,.png,.jpg,.jpeg,.webp,.gif,.mp4,.webm,.mov,.mp3,.wav,.ogg,.pdf,.txt,.csv,.json"
        onChange={(event) => {
          importFiles(Array.from(event.target.files || []));
          event.target.value = '';
        }}
      />

      {!plan ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="@container mx-auto max-w-6xl px-6 py-8 lg:px-10 lg:py-10">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <p className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                  <BookOpen className="h-4 w-4" />
                  {workspace?.name} / {t('Planning')}
                </p>
                <h1 className="mt-3 text-2xl font-semibold tracking-tight">{t('Make room for the next idea.')}</h1>
                <p className="mt-2 max-w-xl text-sm leading-6 text-muted-foreground">
                  {t('Think it through with AI. Keep the plan, research and references together, then put it to work.')}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="outline" disabled={pending} onClick={() => importInput.current?.click()}>
                  <Upload className="mr-2 h-3.5 w-3.5" />
                  {t('Import Markdown')}
                </Button>
                <Button size="sm" onClick={create}>
                  <Plus className="mr-2 h-4 w-4" />
                  {t('New plan')}
                </Button>
              </div>
            </div>

            {/* Library filter bar with segmented tabs */}
            <div className="mb-5 mt-8 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
              <div className="flex flex-wrap items-center gap-3">
                <div role="tablist" aria-label={t('Plan library')} className="inline-flex rounded-lg bg-muted/60 p-0.5">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={libraryTab === 'my'}
                    onClick={() => setLibraryTab('my')}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                      libraryTab === 'my'
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {t('My plans')}
                  </button>
                  {userId && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={libraryTab === 'shared'}
                      onClick={() => {
                        setLibraryTab('shared');
                        void refreshShared();
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                        libraryTab === 'shared'
                          ? 'bg-background text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {t('Shared with me')}
                      {totalPendingInvites > 0 && (
                        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground">
                          {totalPendingInvites}
                        </span>
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    role="tab"
                    aria-selected={libraryTab === 'archive'}
                    onClick={() => setLibraryTab('archive')}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                      libraryTab === 'archive'
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {t('Archive')}
                  </button>
                </div>

                <div className="relative w-full max-w-xs sm:w-56">
                  <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                  <Input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t('Find a plan…')}
                    aria-label={t('Find a plan')}
                    className="h-8 rounded-lg pl-8 text-xs"
                  />
                </div>
              </div>

              <div className="flex items-center gap-2">
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8"
                  aria-label={listView ? t('Use card view') : t('Use list view')}
                  onClick={() => setListView((value) => !value)}
                >
                  {listView ? <LayoutGrid className="h-4 w-4" /> : <List className="h-4 w-4" />}
                </Button>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t('{count} plans', {
                    count:
                      libraryTab === 'shared'
                        ? pendingInvites.length + acceptedSharedPlans.length
                        : libraryTab === 'my'
                          ? visiblePlans.length + standaloneLinkedPlans.length
                          : visiblePlans.length,
                  })}
                </span>
              </div>
            </div>

            {libraryTab === 'shared' ? (
              <div className="space-y-6">
                {loadingShares && !pendingInvites.length && !acceptedSharedPlans.length ? (
                  <p role="status" className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t('Loading shared plans…')}
                  </p>
                ) : (
                  <>
                    {pendingInvites.length > 0 && (
                      <section aria-label={t('Pending invitations')} className="space-y-2.5">
                        <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          {t('Pending invitations')}
                        </h2>
                        <div className="space-y-2">
                          {pendingInvites.map((invite) => (
                            <div
                              key={invite.id}
                              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3"
                            >
                              <div className="min-w-0">
                                <p className="truncate text-sm font-semibold">{invite.title}</p>
                                <p className="text-xs text-muted-foreground">
                                  {t('Invited')} · {invite.role === 'editor' ? t('Can edit') : t('Can view')}
                                </p>
                              </div>
                              <div className="flex items-center gap-2">
                                <Button
                                  size="sm"
                                  disabled={shareActionBusy === invite.id}
                                  onClick={() => void acceptInvite(invite.id)}
                                  className="h-8 text-xs"
                                >
                                  {shareActionBusy === invite.id && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                                  {t('Accept')}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={shareActionBusy === invite.id}
                                  onClick={() => void declineInvite(invite.id)}
                                  className="h-8 text-xs text-muted-foreground hover:text-destructive"
                                >
                                  {t('Decline')}
                                </Button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </section>
                    )}

                    {acceptedSharedPlans.length > 0 ? (
                      <div
                        className={
                          listView
                            ? 'space-y-2'
                            : 'grid gap-4 @min-[600px]:grid-cols-2 @min-[1000px]:grid-cols-3'
                        }
                      >
                        {acceptedSharedPlans.map((item) => {
                          const isLinkedHere = linkedPlanIds.has(item.id);
                          const isBusy = shareActionBusy === item.id;
                          return (
                            <div
                              key={item.id}
                              className={`group min-w-0 rounded-xl border bg-card transition-colors ${
                                isLinkedHere
                                  ? 'border-primary/35 bg-primary/[0.02] hover:border-primary/55'
                                  : 'border-border hover:border-primary/40 hover:bg-accent/15'
                              } ${listView ? 'flex flex-wrap items-center gap-4 p-4' : 'flex min-h-48 flex-col p-5'}`}
                            >
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void openSharedFromLibrary(item.id)}
                                className={`min-w-0 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                                  listView ? 'flex flex-1 items-center gap-3 rounded-lg' : 'flex flex-1 flex-col rounded-lg'
                                }`}
                              >
                                <span className={`flex items-center ${listView ? 'gap-3' : 'mb-5 w-full justify-between'}`}>
                                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40">
                                    <Users className="h-4 w-4 text-primary" />
                                  </span>
                                  <span className="flex flex-wrap items-center justify-end gap-1.5">
                                    {isLinkedHere && (
                                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                                        <Check className="h-2.5 w-2.5" />
                                        {t('In this workspace')}
                                      </span>
                                    )}
                                    <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                                      {item.role === 'owner' ? t('Owner') : item.role === 'editor' ? t('Can edit') : t('Can view')}
                                    </span>
                                  </span>
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate text-sm font-semibold text-foreground group-hover:text-primary">
                                    {item.title}
                                  </span>
                                  <span className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                    <RefreshCw className="h-3 w-3 shrink-0" />
                                    <span className="truncate">
                                      {isLinkedHere
                                        ? t('Synced · Rev {rev}', { rev: item.revision })
                                        : t('Shared plan · Rev {rev}', { rev: item.revision })}
                                    </span>
                                  </span>
                                </span>
                              </button>

                              <div
                                className={`flex flex-wrap items-center justify-between gap-2 text-[11px] ${
                                  listView ? 'shrink-0' : 'mt-5 w-full border-t border-border/60 pt-3'
                                }`}
                              >
                                {isLinkedHere ? (
                                  <>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      disabled={isBusy}
                                      className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                                      onClick={() => void removeSharedFromWorkspace(item.id)}
                                    >
                                      {isBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Link2Off className="h-3 w-3" />}
                                      {t('Remove')}
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="secondary"
                                      disabled={isBusy}
                                      className="h-7 gap-1 px-2.5 text-[11px]"
                                      onClick={() => openLinkedPlan(item.id)}
                                    >
                                      {t('Open')}
                                      <ArrowRight className="h-3 w-3" />
                                    </Button>
                                  </>
                                ) : (
                                  <>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      disabled={isBusy}
                                      className="h-7 gap-1.5 px-2.5 text-[11px]"
                                      onClick={() => void addSharedToWorkspace(item.id, false)}
                                    >
                                      {isBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <FolderPlus className="h-3 w-3 text-primary" />}
                                      {t('Add to workspace')}
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      disabled={isBusy}
                                      className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                                      onClick={() => void openSharedFromLibrary(item.id)}
                                    >
                                      {t('Open')}
                                      <ArrowRight className="h-3 w-3" />
                                    </Button>
                                  </>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      !pendingInvites.length && (
                        <div className="flex min-h-72 flex-col items-center justify-center rounded-xl border border-dashed border-border px-6 py-10 text-center">
                          <span className="mb-5 flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10 text-primary">
                            <Users className="h-6 w-6" />
                          </span>
                          <h2 className="text-base font-semibold">
                            {query ? t('No matching shared plans') : t('No plans shared with you yet')}
                          </h2>
                          <p className="mt-2 max-w-sm text-sm leading-6 text-muted-foreground">
                            {query
                              ? t('Try a different title or clear your search.')
                              : t('When someone invites you to a private plan by email, it will appear here.')}
                          </p>
                        </div>
                      )
                    )}
                  </>
                )}
              </div>
            ) : store.loading[workspaceId] && !plans.length && !standaloneLinkedPlans.length ? (
              <p role="status" className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t('Loading plans…')}
              </p>
            ) : visiblePlans.length || (libraryTab === 'my' && standaloneLinkedPlans.length) ? (
              <div
                className={
                  listView ? 'space-y-2' : 'grid gap-4 @min-[600px]:grid-cols-2 @min-[1000px]:grid-cols-3'
                }
              >
                {libraryTab === 'my' &&
                  standaloneLinkedPlans.map((shared) => (
                    <button
                      key={`linked:${shared.id}`}
                      type="button"
                      onClick={() => openLinkedPlan(shared.id)}
                      className={`group min-w-0 rounded-xl border border-primary/30 bg-card text-left transition-colors hover:border-primary/55 hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        listView ? 'flex items-center gap-4 p-4' : 'flex min-h-48 flex-col p-5'
                      }`}
                    >
                      <span className={`flex items-center ${listView ? 'gap-3' : 'mb-6 w-full justify-between'}`}>
                        <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-primary/25 bg-primary/10">
                          <Users className="h-4 w-4 text-primary" />
                        </span>
                        <span className="flex items-center gap-1.5">
                          <span
                            title={shared.revision != null ? t('Sync #{rev}', { rev: shared.revision }) : undefined}
                            className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary"
                          >
                            {shared.memberPreview && shared.memberPreview.length > 0 ? (
                              <span className="flex items-center -space-x-1">
                                {shared.memberPreview.slice(0, 2).map((p) => (
                                  <UserAvatar
                                    key={p.email}
                                    name={p.name}
                                    email={p.email}
                                    avatarUrl={p.avatarUrl}
                                    size="xs"
                                  />
                                ))}
                              </span>
                            ) : (
                              <RefreshCw className="h-2.5 w-2.5" />
                            )}
                            {t('Synced')}
                          </span>
                        </span>
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold">{shared.title}</span>
                      </span>
                      <span
                        className={`flex items-center justify-between gap-3 text-[11px] text-muted-foreground ${
                          listView ? '' : 'mt-6 w-full border-t border-border/60 pt-3'
                        }`}
                      >
                        <span className="tabular-nums">
                          {shared.updatedAt ? dateLabel(shared.updatedAt, locale) : t('Shared plan')}
                        </span>
                        <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                      </span>
                    </button>
                  ))}
                {visiblePlans.map((item) => {
                  const linked = linkedByLocalId.get(item.id);
                  if (libraryTab === 'archive') {
                    return (
                      <div
                        key={item.id}
                        className={`group min-w-0 rounded-xl border border-border bg-card transition-colors hover:border-primary/40 hover:bg-accent/20 ${
                          listView ? 'flex flex-wrap items-center gap-4 p-4' : 'flex min-h-48 flex-col p-5'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => (linked ? openLinkedPlan(linked.id) : openPlan(item.id))}
                          className={`min-w-0 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            listView ? 'flex flex-1 items-center gap-4 rounded-lg' : 'flex flex-1 flex-col rounded-lg'
                          }`}
                        >
                          <span className={`flex items-center ${listView ? 'gap-3' : 'mb-6 w-full justify-between'}`}>
                            <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-muted/40">
                              <FileText className="h-4 w-4 text-muted-foreground" />
                            </span>
                            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                              <Archive className="h-3 w-3" />
                              {t('Archived')}
                            </span>
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-semibold">{item.title}</span>
                          </span>
                        </button>
                        <div
                          className={`flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground ${
                            listView ? 'shrink-0' : 'mt-6 w-full border-t border-border/60 pt-3'
                          }`}
                        >
                          <span className="tabular-nums">{dateLabel(item.updatedAt, locale)}</span>
                          <div className="flex items-center gap-1">
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 gap-1 px-2 text-[11px]"
                              disabled={pending || deleting}
                              onClick={() => void action(() => store.update(workspaceId, item.id, { archivedAt: null }))}
                            >
                              <RotateCcw className="h-3 w-3" />
                              {t('Restore')}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                              disabled={pending || deleting}
                              onClick={() => openDeleteDialog(item)}
                            >
                              <Trash2 className="h-3 w-3" />
                              {t('Delete')}
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  }
                  return (
                    <button
                      key={item.id}
                      onClick={() => (linked ? openLinkedPlan(linked.id) : openPlan(item.id))}
                      className={`group min-w-0 rounded-xl border border-border bg-card text-left transition-colors hover:border-primary/40 hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        listView ? 'flex items-center gap-4 p-4' : 'flex min-h-48 flex-col p-5'
                      }`}
                    >
                      <span className={`flex items-center ${listView ? 'gap-3' : 'mb-6 w-full justify-between'}`}>
                        <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-muted/40">
                          <FileText className="h-4 w-4 text-primary" />
                        </span>
                        <span className="flex items-center gap-1.5">
                          {linked && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                              {linked.memberPreview && linked.memberPreview.length > 0 ? (
                                <span className="flex items-center -space-x-1">
                                  {linked.memberPreview.slice(0, 2).map((p) => (
                                    <UserAvatar
                                      key={p.email}
                                      name={p.name}
                                      email={p.email}
                                      avatarUrl={p.avatarUrl}
                                      size="xs"
                                    />
                                  ))}
                                </span>
                              ) : (
                                <Users className="h-3 w-3" />
                              )}
                              {t('Shared')}
                            </span>
                          )}
                          {item.pinned && <Pin className="h-3.5 w-3.5 text-muted-foreground" />}
                        </span>
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold">{item.title}</span>
                      </span>
                      <span
                        className={`flex items-center justify-between gap-3 text-[11px] text-muted-foreground ${
                          listView ? '' : 'mt-6 w-full border-t border-border/60 pt-3'
                        }`}
                      >
                        <span className="tabular-nums">{dateLabel(item.updatedAt, locale)}</span>
                        <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="flex min-h-72 flex-col items-center justify-center rounded-xl border border-dashed border-border px-6 py-10 text-center">
                <span className="mb-5 flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10 text-primary">
                  <BookOpen className="h-6 w-6" />
                </span>
                <h2 className="text-base font-semibold">
                  {query
                    ? t('No matching plans')
                    : libraryTab === 'archive'
                      ? t('No archived plans')
                      : t('Start with an idea, leave with a plan.')}
                </h2>
                <p className="mt-2 max-w-sm text-sm leading-6 text-muted-foreground">
                  {query
                    ? t('Try a different title or clear your search.')
                    : libraryTab === 'archive'
                      ? t('Archived plans stay available here.')
                      : t('A focused document, your own AI conversation, and all the context you need in one place.')}
                </p>
                {!query && libraryTab === 'my' && (
                  <Button className="mt-5" size="sm" onClick={create}>
                    <Plus className="mr-2 h-4 w-4" />
                    {t('Create your first plan')}
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="planning-workspace-layout relative flex min-h-0 min-w-0 flex-1 gap-3">
          <section
            aria-label={t('Plan document panel')}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-border bg-background [&>header>div:first-child]:min-w-[min(9rem,100%)]"
          >
            {/* Unified 48px Plan Header Bar */}
            <header className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-1.5">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <Tooltip delayDuration={300}>
                  <TooltipTrigger asChild>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7 shrink-0"
                      aria-label={t('All plans')}
                      onClick={() => openPlan(null)}
                    >
                      <ArrowLeft className="h-4 w-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{t('All plans')}</TooltipContent>
                </Tooltip>
                <div className="min-w-0">
                  <button
                    className="block max-w-full truncate text-left text-sm font-semibold hover:text-primary"
                    title={t('Rename plan')}
                    onClick={() => {
                      setTitle(plan.title);
                      setDialog('rename');
                    }}
                  >
                    {plan.title}
                  </button>
                  <span className="mt-0.5 flex items-center gap-1.5 text-[10px] tabular-nums text-muted-foreground">
                    <span className={`h-1.5 w-1.5 rounded-full ${planSyncDotClass(saveStatus)}`} />
                    {t(planSyncLabel(saveStatus))}
                  </span>
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1">
                <nav aria-label={t('Plan views')} className="mr-1 flex items-center gap-0.5 rounded-lg bg-muted/50 p-0.5">
                  <Button
                    size="sm"
                    variant={view === 'board' ? 'secondary' : 'ghost'}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => {
                      setView('board');
                      if (assistantUpdatedPath === 'board.json') setAssistantUpdatedPath(null);
                    }}
                  >
                    {t('Board')}
                  </Button>
                  <Button
                    size="sm"
                    variant={view === 'document' ? 'secondary' : 'ghost'}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => {
                      setView('document');
                      if (assistantUpdatedPath && assistantUpdatedPath !== 'board.json') setAssistantUpdatedPath(null);
                    }}
                  >
                    {t('Document')}
                  </Button>
                  <Button
                    size="sm"
                    variant={view === 'timeline' ? 'secondary' : 'ghost'}
                    className="h-7 gap-1 px-2.5 text-xs"
                    onClick={() => {
                      setView('timeline');
                      void loadExecutionsAndRevisions();
                    }}
                  >
                    <Clock className="h-3 w-3" />
                    <span className="hidden sm:inline">{t('Timeline')}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant={filesOpen ? 'secondary' : 'ghost'}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setFilesOpen(true)}
                  >
                    {t('Files')}
                  </Button>
                  <Button
                    size="sm"
                    variant={view === 'history' ? 'secondary' : 'ghost'}
                    className="h-7 gap-1 px-2.5 text-xs"
                    onClick={() => setView('history')}
                  >
                    <History className="h-3 w-3" />
                    <span className="hidden sm:inline">{t('History')}</span>
                  </Button>
                </nav>
                {/* Share icon / avatar stack */}
                <ShareTriggerButton
                  workspaceId={workspaceId}
                  source={{
                    workspaceId,
                    id: plan.id,
                    title: plan.title,
                    status: plan.status,
                    updatedAt: plan.updatedAt,
                  }}
                  sharedPlanId={linkedForCurrentPlan?.id ?? null}
                  origin="local"
                  memberPreview={linkedForCurrentPlan?.memberPreview}
                  memberCount={linkedForCurrentPlan?.memberCount}
                  onShared={() => {
                    void refreshShared();
                  }}
                  onSynced={() => {
                    void refreshShared();
                  }}
                  onClosedAfterShare={(sharedId) => {
                    void refreshShared();
                    openLinkedPlan(sharedId);
                  }}
                  onStoppedSharing={() => {
                    void refreshShared();
                  }}
                />

                {/* Plan Assistant toggle */}
                <Tooltip delayDuration={300}>
                  <TooltipTrigger asChild>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={showChat ? t('Hide plan assistant') : t('Show plan assistant')}
                      className={`h-7 w-7 ${showChat ? 'bg-accent/70 text-foreground' : ''}`}
                      onClick={() => store.setChatHidden(workspaceId, showChat)}
                    >
                      <PanelRightOpen className="h-3.5 w-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">
                    {showChat ? t('Hide plan assistant') : t('Show plan assistant')}
                  </TooltipContent>
                </Tooltip>

                {/* More actions */}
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
                    <DropdownMenuItem
                      onSelect={() => {
                        setTitle(plan.title);
                        setDialog('rename');
                      }}
                    >
                      {t('Rename plan')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => void action(() => store.update(workspaceId, plan.id, { pinned: !plan.pinned }))}
                    >
                      <Pin className="mr-2 h-3.5 w-3.5" />
                      {plan.pinned ? t('Unpin plan') : t('Pin plan')}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onSelect={() =>
                        void action(async () => {
                          await store.update(workspaceId, plan.id, {
                            archivedAt: plan.archivedAt ? null : new Date().toISOString(),
                          });
                          openPlan(null);
                        })
                      }
                    >
                      <Archive className="mr-2 h-3.5 w-3.5" />
                      {plan.archivedAt ? t('Restore plan') : t('Archive plan')}
                    </DropdownMenuItem>
                    {plan.archivedAt && (
                      <DropdownMenuItem
                        className="text-destructive focus:text-destructive"
                        onSelect={() => openDeleteDialog(plan)}
                      >
                        <Trash2 className="mr-2 h-3.5 w-3.5" />
                        {t('Delete permanently')}
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>

                <span aria-hidden="true" className="mx-1 h-4 w-px bg-border/60" />

                {/* Primary CTA: Put plan to work (no misleading ChevronDown) */}
                <Tooltip delayDuration={300}>
                  <TooltipTrigger asChild>
                    <Button
                      size="sm"
                      className="h-7 gap-1.5 rounded-md px-2.5 text-xs font-medium"
                      disabled={pending}
                      onClick={() => beginExecution()}
                    >
                      <Workflow className="h-3.5 w-3.5 shrink-0" />
                      <span className="hidden sm:inline">{t('Put plan to work')}</span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{t('Put plan to work')}</TooltipContent>
                </Tooltip>
              </div>
            </header>

            <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
              {assistantUpdatedPath && (
                <div role="status" className="flex shrink-0 items-center justify-between gap-2 border-b border-primary/20 bg-primary/5 px-4 py-1.5 text-xs">
                  <span className="min-w-0 truncate text-foreground">
                    {t('Assistant updated')} <code className="font-mono text-[11px]">{assistantUpdatedPath}</code>
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={() => openDocument(assistantUpdatedPath)}>
                      {t('View')}
                    </Button>
                    <button type="button" aria-label={t('Dismiss update notice')} className="rounded p-0.5 text-muted-foreground hover:text-foreground" onClick={() => setAssistantUpdatedPath(null)}>
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {/* Enriched Linked work bar */}
              {executions.length > 0 && (
                <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 bg-muted/20 px-4 py-1.5 text-[11px] text-muted-foreground">
                  <Workflow className="h-3 w-3 shrink-0" />
                  <span className="shrink-0 font-medium">{t('Linked work')}</span>
                  {executions.slice(0, 5).map((run) => (
                    <button
                      key={run.executionId}
                      disabled={!run.targetId}
                      onClick={() => run.targetId && openRun(run.target, run.targetId)}
                      className="shrink-0 rounded-md border border-border bg-background px-2 py-0.5 hover:text-primary disabled:opacity-60"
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
                        onClick={() => sendUpdateToRun(latestRun)}
                      >
                        <Send className="h-3 w-3" />
                        {t('Send update')}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => beginExecution(latestRun.target)}
                      >
                        {t('Run updated plan')}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              <div className={view === 'board' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
                <PlanningBoardView
                  key={`${plan.id}:board`}
                  workspaceId={workspaceId}
                  planId={plan.id}
                  workspacePath={workspace?.path}
                  planTitle={plan.title}
                  collaborators={plan.collaborators}
                  visible={view === 'board'}
                  files={files}
                  refreshKey={refreshKey}
                  onAskAI={askBoardAssistant}
                  onOpenDocument={() => {
                    setDocumentPath('plan.md');
                    setView('document');
                  }}
                  onOpenHistory={() => setView('history')}
                  onOpenFiles={() => setFilesOpen(true)}
                  onStatus={setBoardStatus}
                  onRenamePlan={async (nextTitle) => {
                    await store.update(workspaceId, plan.id, { title: nextTitle.trim() });
                    setRefreshKey((value) => value + 1);
                  }}
                  onBoardTitleSync={() => {
                    void usePlanningStore.getState().refresh(workspaceId);
                  }}
                  onFilesChanged={() => {
                    void refreshFiles();
                  }}
                  onSaved={() => {
                    void loadExecutionsAndRevisions();
                  }}
                />
              </div>
              {view === 'document' && (
                <PlanningDocumentEditor
                  key={`${plan.id}:${documentPath}`}
                  workspaceId={workspaceId}
                  planId={plan.id}
                  workspacePath={workspace?.path}
                  path={documentPath}
                  refreshKey={refreshKey}
                  onStatus={setSaveStatus}
                  onOpen={openDocument}
                  onOpenHistory={() => setView('history')}
                  onSaved={() => {
                    void loadExecutionsAndRevisions();
                  }}
                />
              )}
              {view === 'timeline' && (
                <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
                  <PlanningActivityTimeline
                    workspaceId={workspaceId}
                    planId={plan.id}
                    workspacePath={workspace?.path}
                    board={liveBoard}
                    collaborators={plan.collaborators}
                    onOpenSectionItem={(sectionPath, itemId) => {
                      store.setLocation(locationKey, { path: sectionPath, itemId });
                      setView('board');
                    }}
                  />
                </div>
              )}
              {view === 'history' && (
                <PlanningHistoryPanel
                  workspaceId={workspaceId}
                  planId={plan.id}
                  onRestored={(kind, restoredPath) => {
                    setRefreshKey((value) => value + 1);
                    void loadExecutionsAndRevisions();
                    if (kind === 'board') setView('board');
                    else openDocument(restoredPath);
                  }}
                />
              )}
            </div>
          </section>

          {showChat && (
            <>
              {overlayChat && (
                <button
                  type="button"
                  aria-label={t('Close assistant overlay')}
                  className="absolute inset-0 z-30 rounded-2xl bg-background/60 backdrop-blur-[2px]"
                  onClick={() => {
                    if (chatExpanded) setChatExpanded(false);
                    else store.setChatHidden(workspaceId, true);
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
                    else store.setChatHidden(workspaceId, true);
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
                  key={`${workspaceId}:${plan.id}`}
                  workspaceId={workspaceId}
                  planId={plan.id}
                  onDocumentChange={handleAssistantArtifactUpdate}
                  onClose={() => {
                    store.setChatHidden(workspaceId, true);
                    setChatExpanded(false);
                  }}
                  onExpand={() => setChatExpanded((value) => !value)}
                  expanded={chatExpanded}
                />
              </aside>
            </>
          )}
        </div>
      )}

      {plan && (
        <PlanningFilesDialog
          open={filesOpen}
          onOpenChange={setFilesOpen}
          workspaceId={workspaceId}
          planId={plan.id}
          files={files}
          pending={pending}
          onUploadFiles={(incoming) => importFiles(incoming)}
          onNewResearchNote={() => {
            setTitle('');
            setDialog('note');
          }}
          onOpenDocument={(docPath) => openDocument(docPath)}
          onInsertAsset={(file) => void insertAsset(file)}
          onSetBranding={(assetPath, fit) => setBoardBranding(assetPath, fit)}
          onFilesMutated={(info) => {
            if (info?.kind === 'rename' && documentPath === info.oldPath && info.newPath) {
              setDocumentPath(info.newPath);
            } else if (info?.kind === 'delete' && documentPath === info.oldPath) {
              setDocumentPath('plan.md');
            }
            setRefreshKey((value) => value + 1);
            void refreshFiles();
            void loadExecutionsAndRevisions();
          }}
          onNotice={setNotice}
        />
      )}

      {(error || store.errors[workspaceId] || notice) && (
        <div
          role={error || store.errors[workspaceId] ? 'alert' : 'status'}
          className={`flex shrink-0 items-start justify-between gap-3 border-t border-border px-5 py-3 text-xs ${
            error || store.errors[workspaceId] ? 'bg-destructive/5 text-destructive' : 'bg-muted/30 text-muted-foreground'
          }`}
        >
          <span>{error || store.errors[workspaceId] || notice}</span>
          <button
            aria-label={t('Dismiss message')}
            onClick={() => {
              setError('');
              setNotice('');
              if (store.errors[workspaceId]) void store.refresh(workspaceId);
            }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <Dialog
        open={store.creating || Boolean(dialog)}
        onOpenChange={(open) => {
          if (!open && !pending) {
            store.setCreating(false);
            setDialog(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {store.creating ? t('Start a new plan') : dialog === 'rename' ? t('Rename plan') : t('New research note')}
            </DialogTitle>
            <DialogDescription>
              {store.creating
                ? t('Give your idea a name. The plan, research and conversation will live in this workspace.')
                : dialog === 'rename'
                  ? t('The plan identity and linked work stay the same.')
                  : t('A Markdown document for sources, comparisons and discoveries.')}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              submitTitle();
            }}
          >
            <label className="mb-2 block text-xs font-medium" htmlFor="planning-title">
              {t('Title')}
            </label>
            <Input
              id="planning-title"
              autoFocus
              value={title}
              maxLength={200}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={dialog === 'note' ? t('e.g. Authentication options') : t('e.g. A better onboarding experience')}
            />
            <DialogFooter className="mt-6">
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => {
                  store.setCreating(false);
                  setDialog(null);
                }}
              >
                {t('Cancel')}
              </Button>
              <Button type="submit" disabled={!title.trim() || pending}>
                {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {dialog === 'rename' ? t('Save name') : store.creating ? t('Create plan') : t('Create note')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={execution}
        onOpenChange={(open) => {
          if (!pending) setExecution(open);
        }}
      >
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
            <Button variant="outline" disabled={pending} onClick={() => setExecution(false)}>
              {t('Cancel')}
            </Button>
            <Button disabled={!chosenModel || pending} onClick={handoff}>
              {pending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ArrowRight className="mr-2 h-4 w-4" />}
              {target === 'manual' ? t('Continue in Manual') : t('Start Orchestrator')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDeleteTarget(null);
            setDeleteError('');
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('Delete plan permanently?')}</DialogTitle>
            <DialogDescription>
              {t('Deleting this plan will permanently remove all of its files (documents, research notes, assets, and history) from disk. Are you sure? This action cannot be undone.')}
            </DialogDescription>
          </DialogHeader>
          {deleteTarget && (
            <div className="rounded-xl border border-border bg-muted/30 p-3.5 text-sm font-medium">
              <span className="block truncate">{deleteTarget.title}</span>
            </div>
          )}
          {deleteError && (
            <p role="alert" className="text-xs text-destructive">
              {deleteError}
            </p>
          )}
          <DialogFooter className="mt-2">
            <Button
              type="button"
              variant="outline"
              disabled={deleting}
              onClick={() => {
                setDeleteTarget(null);
                setDeleteError('');
              }}
            >
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleting}
              onClick={() => void confirmDelete()}
            >
              {deleting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Trash2 className="mr-2 h-4 w-4" />}
              {t('Delete permanently')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

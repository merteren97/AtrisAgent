import {
  Search,
  FolderGit2,
  Plus,
  ChevronRight,
  Loader2,
  Check,
  AlertCircle,
  Eye,
  Settings,
  User,
  Bot,
  PanelLeftClose,
  PanelLeftOpen,
  KeyRound,
  UsersRound,
  Activity,
  BarChart2,
  Brain,
  Hammer,
  Shield,
  Circle,
  Ban,
  SquarePen,
  LogOut,
  House,
  Laptop,
  Moon,
  Sun,
  TerminalSquare,
  Workflow,
  Plug,
  BookOpen,
  FileText,
  Globe,
  Pin,
  GripVertical,
} from 'lucide-react';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { NavigationRowActions } from './navigation-row-actions';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { createPortal } from 'react-dom';
import { ConversationDeleteDialog } from '../history/ConversationDeleteDialog';
import { orderWorkspaces, useWorkspaceStore } from '../../stores/workspace-store';
import { useMissionStore, type Mission } from '../../stores/mission-store';
import { useAgentStore, type AgentInstance } from '../../stores/agent-store';
import { useSettingsStore } from '../../stores/settings-store';
import { useRightDockStore } from '@/stores/right-dock-store';
import { useBrowserStore } from '@/stores/browser-store';
import { useActivityStore } from '@/stores/activity-store';
import { useManualStore } from '@/stores/manual-store';
import { NavigationDeleteDialog, type NavigationDeleteTarget } from './navigation-delete-dialog';
import { ConversationRenameDialog, type ConversationRenameTarget } from './conversation-rename-dialog';
import { ManualConversationRow } from '@/components/manual/manual-conversation-row';
import { useManualActivityMonitor, useManualActivity } from '@/components/manual/manual-activity';
import { usePlanningStore } from '@/stores/planning-store';
import { useAccountStore } from '../../stores/account-store';
import { CreateWorkspaceDialog } from '../workspace/create-workspace-dialog';
import { useTheme } from 'next-themes';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useAuthSession } from '@/lib/auth-session';
import { needsMissionAttention, missionStatusLabel } from '@/lib/mission-display';
import { COLOR_PALETTES, normalizeColorPalette } from '@/lib/theme-palettes';
import { useI18n, t as translateGlobal } from '@/stores/language-store';

interface SidebarItemProps {
  icon: ReactNode;
  label: string;
  badge?: ReactNode;
  railBadge?: ReactNode;
  isActive?: boolean;
  expanded?: boolean;
  controls?: string;
  onClick: () => void;
  collapsed: boolean;
}

function SidebarItem({ icon, label, badge, railBadge, isActive, expanded, controls, onClick, collapsed }: SidebarItemProps) {
  const content = (
    <button
      type="button"
      onClick={onClick}
      aria-label={collapsed ? label : undefined}
      aria-current={isActive ? 'page' : undefined}
      aria-expanded={expanded}
      aria-controls={controls}
      className={`group relative flex min-h-9 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-[13px] transition-colors ${isActive ? 'text-sidebar-foreground' : 'text-sidebar-muted hover:bg-sidebar-accent/60 hover:text-sidebar-foreground'} ${collapsed ? 'justify-center' : ''}`}
    >
      {icon}
      {!collapsed && <span>{label}</span>}
      {!collapsed && badge}
      {collapsed && railBadge}
    </button>
  );

  if (!collapsed) return content;
  return (
    <Tooltip delayDuration={0}>
      <TooltipTrigger asChild>{content}</TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

function missionStateIcon(mission: Mission) {
  if (mission.deletionState?.status === 'pending') return <Loader2 className="h-3 w-3 animate-spin text-amber-400" />;
  if (mission.deletionState?.status === 'retryable') return <AlertCircle className="h-3 w-3 text-destructive" />;
  if (['running', 'planning', 'applying', 'verifying', 'revising'].includes(mission.status)) {
    return <Loader2 className="h-3 w-3 animate-spin text-primary" />;
  }
  if (['waiting_for_approval', 'reviewing'].includes(mission.status)) return <Eye className="h-3 w-3 text-amber-400" />;
  if (mission.status === 'completed') return <Check className="h-3 w-3 text-emerald-400" />;
  if (mission.status === 'cancelled') return <Ban className="h-3 w-3 text-muted-foreground" />;
  if (['failed', 'blocked'].includes(mission.status)) return <AlertCircle className="h-3 w-3 text-destructive" />;
  return <Circle className="h-2.5 w-2.5 text-muted-foreground" />;
}

export function conversationDeleteActionLabel(mission: Pick<Mission, 'deletionState'>): string {
  if (mission.deletionState?.status === 'pending') return translateGlobal('Check deletion status…');
  if (mission.deletionState?.status === 'retryable') return translateGlobal('Retry conversation deletion…');
  return translateGlobal('Delete conversation…');
}

export function conversationDeleteStatusLabel(mission: Pick<Mission, 'deletionState'>): string | null {
  if (mission.deletionState?.status === 'pending') return translateGlobal('Deleting…');
  if (mission.deletionState?.status === 'retryable') return translateGlobal('Delete failed · retry');
  return null;
}

function agentRoleIcon(role: string) {
  const value = role.toLowerCase();
  if (value === 'orchestrator') return <Brain className="h-3 w-3 text-violet-400" />;
  if (value === 'builder') return <Hammer className="h-3 w-3 text-blue-400" />;
  if (value === 'reviewer') return <Eye className="h-3 w-3 text-amber-400" />;
  if (value === 'researcher') return <Search className="h-3 w-3 text-emerald-400" />;
  if (value === 'qa') return <Shield className="h-3 w-3 text-cyan-400" />;
  return <Bot className="h-3 w-3 text-muted-foreground" />;
}

function agentStatusDot(agent: AgentInstance, missionCancelled = false) {
  if (missionCancelled && !['completed', 'failed'].includes(agent.status)) {
    return <Ban className="h-2.5 w-2.5 text-muted-foreground/70" />;
  }
  if (agent.status === 'running') return <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />;
  if (agent.status === 'waiting') return <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />;
  if (agent.status === 'failed') return <span className="h-1.5 w-1.5 rounded-full bg-destructive" />;
  if (agent.status === 'completed') return <Check className="h-2.5 w-2.5 text-emerald-400" />;
  return <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/60" />;
}

function agentTitle(agent: AgentInstance): string {
  if (agent.displayName) return agent.displayName;
  if (agent.specialty) return agent.specialty;
  if (agent.role.toLowerCase() === 'qa') return translateGlobal('QA Agent');
  return `${agent.role.charAt(0).toUpperCase()}${agent.role.slice(1)}`;
}

function SidebarAgentTree({
  agent,
  allAgents,
  selectedAgentId,
  depth,
  missionCancelled,
  onSelect,
}: {
  agent: AgentInstance;
  allAgents: AgentInstance[];
  selectedAgentId: string | null;
  depth: number;
  missionCancelled: boolean;
  onSelect: (agent: AgentInstance) => void;
}) {
  const children = allAgents.filter((candidate) => candidate.parentAgentId === agent.id);
  return (
    <div>
      <button
        type="button"
        onClick={(event) => { event.stopPropagation(); onSelect(agent); }}
        className={`flex w-full items-center gap-1.5 rounded-md py-1 pr-1.5 text-[11px] transition-colors ${selectedAgentId === agent.id ? 'bg-primary/10 text-sidebar-foreground' : 'text-sidebar-muted hover:bg-sidebar-accent hover:text-sidebar-foreground'}`}
        style={{ paddingLeft: `${8 + depth * 13}px` }}
        title={`${agentTitle(agent)} · ${missionCancelled && !['completed', 'failed'].includes(agent.status) ? translateGlobal('cancelled') : translateGlobal(agent.status)}`}
      >
        <span className="flex h-4 w-4 shrink-0 items-center justify-center">{agentRoleIcon(agent.role)}</span>
        <span className="min-w-0 flex-1 truncate text-left">{agentTitle(agent)}</span>
        {agent.unreadMessages ? <span className="min-w-3.5 rounded-full bg-primary px-1 text-center text-[8px] font-semibold text-primary-foreground">{agent.unreadMessages}</span> : null}
        {agentStatusDot(agent, missionCancelled)}
      </button>
      {children.map((child) => (
        <SidebarAgentTree
          key={child.id}
          agent={child}
          allAgents={allAgents}
          selectedAgentId={selectedAgentId}
          depth={depth + 1}
          missionCancelled={missionCancelled}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

export function Sidebar() {
  const { t } = useI18n();
  const manualMode = useManualStore(state => state.mode);
  const manualConversations = useManualStore(state => state.conversations);
  const manualActiveByWorkspace = useManualStore(state => state.activeByWorkspace);
  const manualError = useManualStore(state => state.error);
  const manual = {
    mode: manualMode,
    conversations: manualConversations,
    activeByWorkspace: manualActiveByWorkspace,
    error: manualError,
    setMode: useManualStore.getState().setMode,
    setCreating: useManualStore.getState().setCreating,
    select: useManualStore.getState().select,
    refresh: useManualStore.getState().refresh,
  };
  const planning = usePlanningStore(useShallow((state) => ({
    groups: state.groups,
    plans: state.plans,
    linkedPlans: state.linkedPlans,
    activeByWorkspace: state.activeByWorkspace,
    linkedPlanByWorkspace: state.linkedPlanByWorkspace,
    lastViewedRevisions: state.lastViewedRevisions,
    errors: state.errors,
    toggleGroup: state.toggleGroup,
    select: state.select,
    selectLinkedPlan: state.selectLinkedPlan,
    setCreating: state.setCreating,
    refresh: state.refresh,
    refreshLinked: state.refreshLinked,
  })));
  const manualActivity = useManualActivity(state => state.agents);
  const { theme, resolvedTheme, setTheme } = useTheme();
  useManualActivityMonitor();
  const [isWorkspaceDialogOpen, setIsWorkspaceDialogOpen] = useState(false);
  const [navigationDelete, setNavigationDelete] = useState<NavigationDeleteTarget | null>(null);
  const [conversationRename, setConversationRename] = useState<ConversationRenameTarget | null>(null);
  const [pendingDeleteMission, setPendingDeleteMission] = useState<Mission | null>(null);
  const dockOpen = useRightDockStore((state) => state.open);
  const dockTab = useRightDockStore((state) => state.activeTab);
  const browserActive = useBrowserStore((state) => Boolean(state.url));
  const activityCounts = useActivityStore((state) => state.counts);
  const newChatWorkspaceIntent = useRef<string | null>(null);
  const workspaceListRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);
  const prevRectsRef = useRef<Map<string, number>>(new Map());
  const skipFlipIdRef = useRef<string | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const ghostPosRef = useRef({ x: 0, y: 0, tilt: 0 });
  const ghostLandingTimerRef = useRef<number | null>(null);
  const ghostLandingRafRef = useRef<number | null>(null);
  const recentlyDroppedTimerRef = useRef<number | null>(null);
  const dragSeqRef = useRef(0);
  const [draggingWorkspaceId, setDraggingWorkspaceId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; position: 'before' | 'after' } | null>(null);
  const [recentlyDroppedId, setRecentlyDroppedId] = useState<string | null>(null);
  const [dragGhost, setDragGhost] = useState<{
    dragSeq: number;
    workspaceId: string;
    name: string;
    isPinned: boolean;
    width: number;
    height: number;
  } | null>(null);
  const {
    workspaces,
    workspaceOrder,
    pinnedWorkspaceIds,
    activeWorkspaceId,
    setActiveWorkspace,
    togglePinWorkspace,
    moveWorkspace,
    stepWorkspace,
    rememberMission,
    loading: workspacesLoading,
    error: workspaceError,
    fetchWorkspaces,
  } = useWorkspaceStore(useShallow((state) => ({
    workspaces: state.workspaces,
    workspaceOrder: state.workspaceOrder,
    pinnedWorkspaceIds: state.pinnedWorkspaceIds,
    activeWorkspaceId: state.activeWorkspaceId,
    setActiveWorkspace: state.setActiveWorkspace,
    togglePinWorkspace: state.togglePinWorkspace,
    moveWorkspace: state.moveWorkspace,
    stepWorkspace: state.stepWorkspace,
    rememberMission: state.rememberMission,
    loading: state.loading,
    error: state.error,
    fetchWorkspaces: state.fetchWorkspaces,
  })));
  const { missions, activeMissionId, fetchMissions, setActiveMission, clearActiveMission, setComposerInput } = useMissionStore(useShallow((state) => ({
    missions: state.missions,
    activeMissionId: state.activeMissionId,
    fetchMissions: state.fetchMissions,
    setActiveMission: state.setActiveMission,
    clearActiveMission: state.clearActiveMission,
    setComposerInput: state.setComposerInput,
  })));
  const agents = useAgentStore((state) => state.agents);
  const selectedAgentId = useAgentStore((state) => state.selectedAgentId);
  const setSelectedAgent = useAgentStore((state) => state.setSelectedAgent);
  const serviceOnline = useAccountStore((state) => state.serviceOnline);
  const { session, logout, isLoggingOut } = useAuthSession();
  const {
    activeView,
    setActiveView,
    sidebarCollapsed,
    toggleSidebar,
    sidebarWidth,
    setSidebarWidth,
    colorPalette,
    setColorPalette,
    setCommandPaletteOpen,
    openInspector,
  } = useSettingsStore(useShallow((state) => ({
    activeView: state.activeView,
    setActiveView: state.setActiveView,
    sidebarCollapsed: state.sidebarCollapsed,
    toggleSidebar: state.toggleSidebar,
    sidebarWidth: state.sidebarWidth,
    setSidebarWidth: state.setSidebarWidth,
    colorPalette: state.colorPalette,
    setColorPalette: state.setColorPalette,
    setCommandPaletteOpen: state.setCommandPaletteOpen,
    openInspector: state.openInspector,
  })));

  useEffect(() => {
    if (sidebarCollapsed) return;
    const dismissOverlay = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !window.matchMedia('(max-width: 1180px)').matches) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return;
      if ((event.target as HTMLElement | null)?.closest('[aria-label="Planning assistant panel"]')) return;
      toggleSidebar();
      requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`button[aria-label="${t('Workspaces')}"]`)?.focus());
    };
    window.addEventListener('keydown', dismissOverlay);
    return () => window.removeEventListener('keydown', dismissOverlay);
  }, [sidebarCollapsed, toggleSidebar, t]);

  useEffect(() => {
    if (activeWorkspaceId) void useManualStore.getState().refresh(activeWorkspaceId);
    if (activeWorkspaceId) void usePlanningStore.getState().refresh(activeWorkspaceId);
    if (activeWorkspaceId) void usePlanningStore.getState().refreshLinked(session.user?.id, activeWorkspaceId);
  }, [activeWorkspaceId, session.user?.id]);

  useEffect(() => {
    if (!activeWorkspaceId) {
      clearActiveMission();
      return;
    }

    let cancelled = false;
    void (async () => {
      await fetchMissions(activeWorkspaceId);
      if (cancelled) return;

      if (newChatWorkspaceIntent.current === activeWorkspaceId) {
        newChatWorkspaceIntent.current = null;
        clearActiveMission();
        requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('textarea')?.focus());
        return;
      }

      const currentMissions = useMissionStore.getState().missions;
      const preferredMissionId = useWorkspaceStore.getState().lastMissionByWorkspace[activeWorkspaceId];
      if (preferredMissionId && currentMissions.some((mission) => mission.id === preferredMissionId && mission.workspaceId === activeWorkspaceId)) {
        setActiveMission(preferredMissionId, false);
        return;
      }
      const currentMissionId = useMissionStore.getState().activeMissionId;
      if (currentMissionId && currentMissions.some(mission => mission.id === currentMissionId && mission.workspaceId === activeWorkspaceId)) rememberMission(activeWorkspaceId, currentMissionId);
    })();
    return () => { cancelled = true; };
  }, [activeWorkspaceId, clearActiveMission, fetchMissions, rememberMission, setActiveMission]);

  useEffect(() => {
    if (activeWorkspaceId && activeMissionId && missions.some(mission => mission.id === activeMissionId && mission.workspaceId === activeWorkspaceId)) rememberMission(activeWorkspaceId, activeMissionId);
  }, [activeMissionId, activeWorkspaceId, missions, rememberMission]);

  const activeMissionAgents = useMemo(
    () => activeMissionId ? agents.filter((agent) => agent.missionId === activeMissionId) : [],
    [activeMissionId, agents],
  );
  const activeAgentIds = useMemo(() => new Set(activeMissionAgents.map((agent) => agent.id)), [activeMissionAgents]);
  const rootAgents = useMemo(
    () => activeMissionAgents.filter((agent) => !agent.parentAgentId || !activeAgentIds.has(agent.parentAgentId)),
    [activeAgentIds, activeMissionAgents],
  );
  const attentionCount = missions.filter((mission) => mission.workspaceId === activeWorkspaceId && needsMissionAttention(mission.status)).length;

  const orderedWorkspaces = useMemo(
    () => orderWorkspaces(workspaces, workspaceOrder, pinnedWorkspaceIds),
    [workspaces, workspaceOrder, pinnedWorkspaceIds],
  );
  const pinnedSet = useMemo(() => new Set(pinnedWorkspaceIds), [pinnedWorkspaceIds]);
  const pinnedWorkspaces = useMemo(
    () => orderedWorkspaces.filter((workspace) => pinnedSet.has(workspace.id)),
    [orderedWorkspaces, pinnedSet],
  );
  const unpinnedWorkspaces = useMemo(
    () => orderedWorkspaces.filter((workspace) => !pinnedSet.has(workspace.id)),
    [orderedWorkspaces, pinnedSet],
  );

  const prefersReducedMotion = () =>
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const captureWorkspaceRects = () => {
    const container = workspaceListRef.current;
    if (!container) return;
    const next = new Map<string, number>();
    for (const el of container.querySelectorAll<HTMLElement>('[data-workspace-wrapper]')) {
      const id = el.dataset.workspaceWrapper;
      if (id) next.set(id, el.getBoundingClientRect().top);
    }
    prevRectsRef.current = next;
  };

  useLayoutEffect(() => {
    const prevRects = prevRectsRef.current;
    if (prevRects.size === 0) return;
    prevRectsRef.current = new Map();
    const skipId = skipFlipIdRef.current;
    skipFlipIdRef.current = null;

    if (prefersReducedMotion()) {
      return;
    }

    const container = workspaceListRef.current;
    if (!container) return;

    const cleanups: Array<() => void> = [];
    for (const el of container.querySelectorAll<HTMLElement>('[data-workspace-wrapper]')) {
      const id = el.dataset.workspaceWrapper;
      if (!id || id === skipId) continue;
      const prevTop = prevRects.get(id);
      if (prevTop === undefined) continue;
      const nextTop = el.getBoundingClientRect().top;
      const deltaY = prevTop - nextTop;
      if (Math.abs(deltaY) <= 0.5) continue;

      el.style.transition = 'none';
      el.style.transform = `translateY(${deltaY}px)`;
      void el.offsetHeight;
      el.style.transition = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)';
      el.style.transform = '';

      let cleaned = false;
      const clearStyles = () => {
        if (cleaned) return;
        cleaned = true;
        el.style.transition = '';
        el.style.transform = '';
        el.removeEventListener('transitionend', onTransitionEnd);
        window.clearTimeout(fallbackTimer);
      };
      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target === el && event.propertyName === 'transform') {
          clearStyles();
        }
      };
      const fallbackTimer = window.setTimeout(clearStyles, 280);
      el.addEventListener('transitionend', onTransitionEnd);
      cleanups.push(clearStyles);
    }

    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [orderedWorkspaces]);

  useEffect(() => {
    if (sidebarCollapsed) {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      if (ghostLandingRafRef.current !== null) {
        cancelAnimationFrame(ghostLandingRafRef.current);
        ghostLandingRafRef.current = null;
      }
      if (ghostLandingTimerRef.current !== null) {
        window.clearTimeout(ghostLandingTimerRef.current);
        ghostLandingTimerRef.current = null;
      }
      setDraggingWorkspaceId(null);
      setDropTarget(null);
      setDragGhost(null);
    }
  }, [sidebarCollapsed]);

  useEffect(() => () => {
    dragCleanupRef.current?.();
    if (ghostLandingRafRef.current !== null) {
      cancelAnimationFrame(ghostLandingRafRef.current);
    }
    if (ghostLandingTimerRef.current !== null) {
      window.clearTimeout(ghostLandingTimerRef.current);
    }
    if (recentlyDroppedTimerRef.current !== null) {
      window.clearTimeout(recentlyDroppedTimerRef.current);
    }
  }, []);

  const handleWorkspacePointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    workspaceId: string,
    workspaceName: string,
    isPinned: boolean,
  ) => {
    if (sidebarCollapsed || event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest('[data-no-drag], [aria-haspopup]')) return;

    dragCleanupRef.current?.();
    if (ghostLandingRafRef.current !== null) {
      cancelAnimationFrame(ghostLandingRafRef.current);
      ghostLandingRafRef.current = null;
    }
    if (ghostLandingTimerRef.current !== null) {
      window.clearTimeout(ghostLandingTimerRef.current);
      ghostLandingTimerRef.current = null;
    }
    setDragGhost(null);

    const rowEl = event.currentTarget;
    const startX = event.clientX;
    const startY = event.clientY;
    let prevClientX = event.clientX;
    let offsetX = 0;
    let offsetY = 0;
    let originRect: DOMRect | null = null;
    let prevBodyCursor: string | null = null;
    let prevBodyUserSelect: string | null = null;
    let activated = false;
    let currentTarget: { id: string; position: 'before' | 'after' } | null = null;
    let autoScrollRaf: number | null = null;
    let lastClientY = event.clientY;

    const restoreBodyStyles = () => {
      if (prevBodyCursor !== null) {
        document.body.style.cursor = prevBodyCursor;
        prevBodyCursor = null;
      }
      if (prevBodyUserSelect !== null) {
        document.body.style.userSelect = prevBodyUserSelect;
        prevBodyUserSelect = null;
      }
    };

    const computeDropTarget = (clientY: number): { id: string; position: 'before' | 'after' } | null => {
      const container = workspaceListRef.current;
      if (!container) return null;
      const rows = Array.from(container.querySelectorAll<HTMLElement>('.navigation-row[data-workspace-id]'))
        .filter((el) => (
          el.dataset.workspacePinned === (isPinned ? 'true' : 'false')
          && el.dataset.workspaceId !== workspaceId
        ));
      if (rows.length === 0) return null;

      let bestRow: HTMLElement | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      let bestMid = 0;

      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        const distance = clientY >= rect.top && clientY <= rect.bottom ? 0 : Math.abs(clientY - mid);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestRow = row;
          bestMid = mid;
        }
      }

      if (!bestRow?.dataset.workspaceId) return null;
      return {
        id: bestRow.dataset.workspaceId,
        position: clientY < bestMid ? 'before' : 'after',
      };
    };

    const stopAutoScroll = () => {
      if (autoScrollRaf !== null) {
        cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = null;
      }
    };

    const stepAutoScroll = () => {
      autoScrollRaf = null;
      if (!activated) return;
      const viewport = workspaceListRef.current?.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]');
      if (!viewport) return;
      const rect = viewport.getBoundingClientRect();
      const edge = 36;
      let delta = 0;
      if (lastClientY < rect.top + edge) delta = -8;
      else if (lastClientY > rect.bottom - edge) delta = 8;

      if (delta !== 0) {
        const prevScrollTop = viewport.scrollTop;
        viewport.scrollTop += delta;
        if (viewport.scrollTop !== prevScrollTop) {
          const nextTarget = computeDropTarget(lastClientY);
          currentTarget = nextTarget;
          setDropTarget((prev) => (prev?.id === nextTarget?.id && prev?.position === nextTarget?.position ? prev : nextTarget));
          autoScrollRaf = requestAnimationFrame(stepAutoScroll);
        }
      }
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      lastClientY = moveEvent.clientY;
      if (!activated) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 4) return;
        activated = true;
        originRect = rowEl.getBoundingClientRect();
        offsetX = startX - originRect.left;
        offsetY = startY - originRect.top;
        prevBodyCursor = document.body.style.cursor;
        prevBodyUserSelect = document.body.style.userSelect;
        document.body.style.cursor = 'grabbing';
        document.body.style.userSelect = 'none';

        const x = moveEvent.clientX - offsetX;
        const y = moveEvent.clientY - offsetY;
        const dx = moveEvent.clientX - prevClientX;
        const tilt = Math.max(-2.5, Math.min(2.5, dx * 0.25));
        prevClientX = moveEvent.clientX;
        ghostPosRef.current = { x, y, tilt };

        setDraggingWorkspaceId(workspaceId);
        dragSeqRef.current += 1;
        setDragGhost({
          dragSeq: dragSeqRef.current,
          workspaceId,
          name: workspaceName,
          isPinned,
          width: originRect.width,
          height: originRect.height,
        });
      } else {
        const x = moveEvent.clientX - offsetX;
        const y = moveEvent.clientY - offsetY;
        const dx = moveEvent.clientX - prevClientX;
        const tilt = Math.max(-2.5, Math.min(2.5, dx * 0.25));
        prevClientX = moveEvent.clientX;
        ghostPosRef.current = { x, y, tilt };
        if (ghostRef.current) {
          ghostRef.current.style.transform = `translate3d(${x}px, ${y}px, 0) scale(1.03) rotate(${tilt}deg)`;
        }
      }

      const nextTarget = computeDropTarget(moveEvent.clientY);
      currentTarget = nextTarget;
      setDropTarget((prev) => (prev?.id === nextTarget?.id && prev?.position === nextTarget?.position ? prev : nextTarget));
      if (autoScrollRaf === null) {
        autoScrollRaf = requestAnimationFrame(stepAutoScroll);
      }
    };

    const finishDrag = (commit: boolean) => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      stopAutoScroll();
      restoreBodyStyles();
      dragCleanupRef.current = null;
      setDraggingWorkspaceId(null);
      setDropTarget(null);

      if (activated) {
        suppressClickRef.current = true;
        const onCaptureClick = (clickEvent: MouseEvent) => {
          if (suppressClickRef.current) {
            clickEvent.preventDefault();
            clickEvent.stopPropagation();
            suppressClickRef.current = false;
          }
        };
        window.addEventListener('click', onCaptureClick, { capture: true, once: true });
        window.setTimeout(() => {
          window.removeEventListener('click', onCaptureClick, { capture: true });
          suppressClickRef.current = false;
        }, 50);

        if (commit && currentTarget) {
          captureWorkspaceRects();
          skipFlipIdRef.current = workspaceId;
          moveWorkspace(workspaceId, currentTarget.id, currentTarget.position);
          setRecentlyDroppedId(workspaceId);
          if (recentlyDroppedTimerRef.current !== null) {
            window.clearTimeout(recentlyDroppedTimerRef.current);
          }
          recentlyDroppedTimerRef.current = window.setTimeout(() => {
            setRecentlyDroppedId(null);
            recentlyDroppedTimerRef.current = null;
          }, 450);
        }

        if (prefersReducedMotion()) {
          setDragGhost(null);
        } else {
          ghostLandingRafRef.current = requestAnimationFrame(() => {
            ghostLandingRafRef.current = null;
            const ghostEl = ghostRef.current;
            if (!ghostEl) return;
            const landedRow = Array.from(
              workspaceListRef.current?.querySelectorAll<HTMLElement>('.navigation-row[data-workspace-id]') ?? [],
            ).find((el) => el.dataset.workspaceId === workspaceId);
            const targetRect = landedRow?.getBoundingClientRect() ?? originRect;
            if (targetRect) {
              ghostEl.style.transition = 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease-out';
              ghostEl.style.transform = `translate3d(${targetRect.left}px, ${targetRect.top}px, 0) scale(1) rotate(0deg)`;
              ghostEl.style.opacity = '0';
            }
          });
          ghostLandingTimerRef.current = window.setTimeout(() => {
            ghostLandingTimerRef.current = null;
            setDragGhost(null);
          }, 210);
        }
      }
    };

    const onPointerUp = () => finishDrag(true);
    const onPointerCancel = () => finishDrag(false);
    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== 'Escape') return;
      if (activated) {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
      }
      finishDrag(false);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keydown', onKeyDown, true);

    dragCleanupRef.current = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      stopAutoScroll();
      restoreBodyStyles();
    };
  };

  const handleDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.pageX;
    const startWidth = sidebarWidth;
    const onMouseMove = (moveEvent: MouseEvent) => setSidebarWidth(Math.max(200, Math.min(340, startWidth + moveEvent.pageX - startX)));
    const onMouseUp = () => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    };
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  };

  const handleWorkspaceSelect = (workspaceId: string) => {
    useManualStore.getState().setCreating(false);
    if (workspaceId !== activeWorkspaceId) setActiveWorkspace(workspaceId);
    manual.setMode('choose');
    setActiveView('chat');
  };

  const handleNewChat = (workspaceId = activeWorkspaceId) => {
    if (!workspaceId) return;
    useManualStore.getState().setMode('choose');
    setComposerInput('');
    setActiveView('chat');

    if (workspaceId !== activeWorkspaceId) {
      newChatWorkspaceIntent.current = workspaceId;
      setActiveWorkspace(workspaceId);
      return;
    }

    clearActiveMission();
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('textarea')?.focus());
  };

  const handleMissionSelect = (missionId: string) => {
    useManualStore.getState().setMode('orchestrator');
    if (activeWorkspaceId) rememberMission(activeWorkspaceId, missionId);
    setActiveMission(missionId);
    setActiveView('chat');
  };

  const handleAgentSelect = (agent: AgentInstance) => {
    useManualStore.getState().setMode('orchestrator');
    setSelectedAgent(agent.id);
    setActiveView('chat');
    openInspector('agents');
  };

  const handleConversationDeleted = (mission: Mission) => {
    if (mission.id === activeMissionId) {
      setComposerInput('');
      setActiveView('chat');
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('textarea')?.focus());
    }
  };

  const dialogMission = pendingDeleteMission
    ? missions.find((mission) => mission.id === pendingDeleteMission.id) || pendingDeleteMission
    : null;

  return (
    <aside
      aria-label={t('Project navigation')}
      data-collapsed={sidebarCollapsed}
      className="workspace-sidebar relative z-40 flex shrink-0 select-none bg-sidebar"
      style={{ '--workspace-pane-width': `${sidebarWidth}px` } as CSSProperties}
    >
      <div className="workspace-rail flex w-[60px] shrink-0 flex-col items-center border-r border-sidebar-border/40 bg-sidebar-accent/15 px-2 pb-3 pt-2">
        <nav aria-label={t('Main navigation')} className="flex w-full flex-col gap-1">
          {sidebarCollapsed && <SidebarItem collapsed icon={<SquarePen className="h-4 w-4" />} label={t('New conversation')} onClick={() => activeWorkspaceId ? handleNewChat() : setIsWorkspaceDialogOpen(true)} />}
          <SidebarItem collapsed icon={<Search className="h-4 w-4" />} label={t('Search conversations')} onClick={() => setCommandPaletteOpen(true)} />
          <div className="my-1 border-t border-sidebar-border/70" />
          <SidebarItem collapsed icon={<House className="h-4 w-4" />} label={t('Home')} isActive={activeView === 'chat' && manual.mode === 'choose'} onClick={() => { manual.setMode('choose'); setActiveView('chat'); }} />
          <SidebarItem collapsed icon={<PanelLeftOpen className="h-4 w-4" />} label={t('Workspaces')} expanded={!sidebarCollapsed} controls="workspace-list-pane" onClick={toggleSidebar} />
          <SidebarItem
            collapsed
            icon={<Activity className="h-4 w-4" />}
            label={t('Activity')}
            isActive={dockOpen && dockTab === 'activity'}
            railBadge={
              activityCounts.attention > 0 ? (
                <span className="absolute right-1.5 top-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[9px] font-bold leading-none tabular-nums text-amber-950">
                  {activityCounts.attention > 9 ? '9+' : activityCounts.attention}
                </span>
              ) : activityCounts.running > 0 ? (
                <span className="absolute right-2 top-2 h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-sidebar" />
              ) : null
            }
            onClick={() => useRightDockStore.getState().toggleActivity()}
          />
          <SidebarItem
            collapsed
            icon={
              <span className="relative inline-flex items-center justify-center">
                <Globe className="h-4 w-4" />
                {browserActive && (
                  <span
                    className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-sidebar"
                    aria-label={t('Page active')}
                  />
                )}
              </span>
            }
            label={t('Browser')}
            isActive={dockOpen && dockTab === 'browser'}
            onClick={() => useRightDockStore.getState().toggleBrowser()}
          />
          <SidebarItem collapsed icon={<BarChart2 className="h-4 w-4" />} label={t('Insights')} isActive={activeView === 'dashboard'} onClick={() => setActiveView('dashboard')} />
          <SidebarItem collapsed icon={<UsersRound className="h-4 w-4" />} label={t('Teams & specialists')} isActive={activeView === 'agents'} onClick={() => setActiveView('agents')} />
          <SidebarItem collapsed icon={<Plug className="h-4 w-4" />} label={t('Integrations')} isActive={activeView === 'integrations'} onClick={() => setActiveView('integrations')} />
        </nav>
        <div className="mt-auto flex w-full flex-col gap-1 border-t border-sidebar-border/70 pt-2">
          <DropdownMenu>
            <Tooltip delayDuration={0}>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <button type="button" aria-label={t('Account menu')} className="relative mx-auto flex h-10 w-10 items-center justify-center rounded-lg text-sidebar-foreground hover:bg-sidebar-accent">
                    <span className="flex h-7 w-7 items-center justify-center overflow-hidden rounded-full border border-sidebar-border bg-sidebar-accent">
                      {session.user?.avatarUrl ? <img src={session.user.avatarUrl} alt="" className="h-full w-full object-cover" /> : <User className="h-4 w-4" />}
                    </span>
                    <span className={`absolute bottom-1 right-1 h-2 w-2 rounded-full border border-sidebar ${serviceOnline ? 'bg-emerald-500' : 'bg-destructive'}`} />
                  </button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent side="right">{t('Account and appearance')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent side="right" align="end" className="w-56">
              <DropdownMenuLabel className="min-w-0">
                <span className="block truncate">{session.user?.name || session.user?.username || t('AtrisHub account')}</span>
                <span className="block truncate text-xs font-normal text-muted-foreground">{session.user?.email || 'AtrisHub'}</span>
                <span className="mt-2 flex items-center gap-1.5 text-[11px] font-normal text-muted-foreground"><span className={`h-1.5 w-1.5 rounded-full ${serviceOnline ? 'bg-emerald-500' : 'bg-destructive'}`} />{serviceOnline ? t('Local service ready') : t('Local service offline')}</span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setActiveView('accounts')}><KeyRound />{t('Accounts & models')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setActiveView('settings')}><Settings />{t('Settings')}</DropdownMenuItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger><Sun />{t('Appearance')}</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-48">
                  <DropdownMenuRadioGroup value={theme || 'system'} onValueChange={setTheme}>
                    <DropdownMenuRadioItem value="system"><Laptop className="mr-2 h-4 w-4" />{t('System')}</DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="light"><Sun className="mr-2 h-4 w-4" />{t('Light')}</DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="dark"><Moon className="mr-2 h-4 w-4" />{t('Dark')}</DropdownMenuRadioItem>
                  </DropdownMenuRadioGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-xs text-muted-foreground">{t('Color palette')}</DropdownMenuLabel>
                  <DropdownMenuRadioGroup value={colorPalette} onValueChange={(value) => setColorPalette(normalizeColorPalette(value))}>
                    {COLOR_PALETTES.map((palette) => (
                      <DropdownMenuRadioItem key={palette.id} value={palette.id}>
                        <span className="mr-2 h-3.5 w-3.5 rounded-full border border-border/60" style={{ backgroundColor: palette[resolvedTheme === 'light' ? 'light' : 'dark'].accent }} />
                        {t(palette.label)}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => setActiveView('settings')}>{t('All appearance settings…')}</DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={isLoggingOut} onSelect={() => void logout()} className="text-destructive focus:text-destructive"><LogOut />{isLoggingOut ? t('Signing out…') : t('Sign out')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div id="workspace-list-pane" className="workspace-pane relative flex min-h-0 min-w-0 flex-1 flex-col bg-sidebar">
        <div className="absolute -right-[3px] bottom-0 top-0 z-20 w-[6px] cursor-col-resize bg-transparent hover:bg-primary/40" onMouseDown={handleDrag} />
        <div data-tauri-drag-region className="flex h-14 shrink-0 items-center justify-between border-b border-sidebar-border/40 px-4">
          <span data-tauri-drag-region className="text-sm font-semibold text-sidebar-foreground">{t('Workspaces')}</span>
          <Button size="icon" variant="ghost" className="h-8 w-8 text-sidebar-muted" aria-label={t('Hide workspaces')} onClick={toggleSidebar}><PanelLeftClose className="h-4 w-4" /></Button>
        </div>
      <div className="mb-1 mt-2 flex items-center justify-between px-3">
        <p className="flex items-center gap-2 px-1 text-[11px] font-semibold tracking-wide text-sidebar-muted">{t('Projects')} <span className="text-[10px] font-normal tabular-nums">{workspaces.length}</span>{attentionCount > 0 && <Badge variant="secondary" className="h-4 px-1 text-[9px]">{t('{count} need attention', { count: attentionCount })}</Badge>}</p>
        <Tooltip delayDuration={0}>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={t('Open project')} onClick={() => setIsWorkspaceDialogOpen(true)} className="h-6 w-6 text-sidebar-muted hover:text-sidebar-foreground">
              <Plus className="h-3.5 w-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">{t('Open project')}</TooltipContent>
        </Tooltip>
      </div>

      <ScrollArea ref={workspaceListRef} className="min-h-0 flex-1 px-2">
        {workspaceError && (
          <div role="alert" className="mt-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[10px] text-destructive">
            <p>{workspaceError}</p>
            <Button type="button" variant="outline" size="sm" className="mt-2 h-6 text-[10px]" onClick={() => void fetchWorkspaces()} disabled={workspacesLoading}>
              {t('Retry')}
            </Button>
          </div>
        )}
        {workspacesLoading && workspaces.length === 0 && !sidebarCollapsed && (
          <div role="status" className="mt-2 flex items-center gap-2 rounded-lg border border-sidebar-border px-3 py-3 text-[10px] text-sidebar-muted">
            <Loader2 className="h-3 w-3 animate-spin" /> {t('Loading projects…')}
          </div>
        )}
        {workspaces.length === 0 && !sidebarCollapsed && !workspacesLoading && !workspaceError && (
          <button type="button" onClick={() => setIsWorkspaceDialogOpen(true)} className="mt-2 w-full rounded-lg border border-dashed border-sidebar-border px-3 py-4 text-center text-[11px] text-sidebar-muted hover:border-primary/40 hover:text-sidebar-foreground">
            {t('Open your first project')}
          </button>
        )}

        {!sidebarCollapsed && pinnedWorkspaces.length > 0 && (
          <div className="mb-1 mt-1 px-2 text-[10px] font-semibold uppercase tracking-wider text-sidebar-muted/80">
            {t('Pinned')}
          </div>
        )}

        {orderedWorkspaces.map((workspace, index) => {
          const isActiveWorkspace = workspace.id === activeWorkspaceId;
          const isPinned = pinnedSet.has(workspace.id);
          const group = isPinned ? pinnedWorkspaces : unpinnedWorkspaces;
          const groupIndex = group.findIndex((item) => item.id === workspace.id);
          const isFirstUnpinnedAfterPinned = !isPinned && pinnedWorkspaces.length > 0 && index === pinnedWorkspaces.length;
          const isDragging = draggingWorkspaceId === workspace.id;
          const isDropBefore = dropTarget?.id === workspace.id && dropTarget.position === 'before';
          const isDropAfter = dropTarget?.id === workspace.id && dropTarget.position === 'after';
          const workspaceMissions = isActiveWorkspace ? missions.filter((mission) => mission.workspaceId === workspace.id) : [];
          return (
            <div key={workspace.id} data-workspace-wrapper={workspace.id} className="mb-2">
              {!sidebarCollapsed && isFirstUnpinnedAfterPinned && (
                <div className="my-2 border-t border-sidebar-border/60" />
              )}
              <div
                data-workspace-id={workspace.id}
                data-workspace-pinned={isPinned ? 'true' : 'false'}
                onPointerDown={(event) => handleWorkspacePointerDown(event, workspace.id, workspace.name, isPinned)}
                className={`navigation-row group/workspace flex w-full items-center rounded-lg border text-xs font-medium transition-[color,background-color,border-color,transform,opacity] duration-150 ease-out ${sidebarCollapsed ? 'justify-center' : 'cursor-grab active:cursor-grabbing'} ${isActiveWorkspace ? 'bg-primary/[0.06] text-sidebar-foreground' : 'text-sidebar-foreground/85 hover:bg-sidebar-accent'} ${isDragging ? 'opacity-35 scale-[0.985] border-dashed border-primary/45 bg-primary/[0.05]' : 'border-transparent'} ${isDropBefore ? 'translate-y-[2px]' : isDropAfter ? '-translate-y-[2px]' : ''} ${recentlyDroppedId === workspace.id ? 'atris-workspace-land' : ''}`}
                title={workspace.path}
              >
                {(isDropBefore || isDropAfter) && (
                  <div
                    aria-hidden="true"
                    className={`pointer-events-none absolute inset-x-1 z-10 flex items-center ${isDropBefore ? '-top-[2px]' : '-bottom-[2px]'}`}
                  >
                    <span className="-ml-1 h-2 w-2 shrink-0 rounded-full bg-primary ring-2 ring-sidebar" />
                    <span className="h-[2.5px] w-full rounded-full bg-primary shadow-[0_0_10px_hsl(var(--primary)/0.75)]" />
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => handleWorkspaceSelect(workspace.id)}
                  aria-label={sidebarCollapsed ? workspace.name : undefined}
                  aria-current={isActiveWorkspace ? 'true' : undefined}
                   className="flex min-w-0 flex-1 items-center gap-2 py-2.5 pl-1.5"
                >
                  {!sidebarCollapsed && <GripVertical className="h-3 w-3 shrink-0 text-sidebar-muted/60 opacity-0 transition-opacity group-hover/workspace:opacity-100" />}
                  {!sidebarCollapsed && <ChevronRight className={`h-3 w-3 shrink-0 text-sidebar-muted transition-transform ${isActiveWorkspace ? 'rotate-90' : ''}`} />}
                  <FolderGit2 className={`h-4 w-4 shrink-0 ${isActiveWorkspace ? 'text-primary' : 'text-sidebar-muted'}`} />
                  {!sidebarCollapsed && <span className="min-w-0 flex-1 truncate text-left">{workspace.name}</span>}
                </button>

                {!sidebarCollapsed && (
                  <NavigationRowActions
                    name={workspace.name}
                    deleteLabel={t('Remove workspace…')}
                    onDelete={() => setNavigationDelete({ kind: 'workspace', id: workspace.id, name: workspace.name })}
                    isPinned={isPinned}
                    onTogglePin={() => {
                      captureWorkspaceRects();
                      togglePinWorkspace(workspace.id);
                    }}
                    onMoveUp={() => {
                      captureWorkspaceRects();
                      stepWorkspace(workspace.id, -1);
                    }}
                    onMoveDown={() => {
                      captureWorkspaceRects();
                      stepWorkspace(workspace.id, 1);
                    }}
                    canMoveUp={groupIndex > 0}
                    canMoveDown={groupIndex < group.length - 1}
                  />
                )}

                {!sidebarCollapsed && isPinned && (
                  <button
                    type="button"
                    data-no-drag="true"
                    title={t('Unpin workspace')}
                    aria-label={t('Unpin {name}', { name: workspace.name })}
                    onClick={(event) => {
                      event.stopPropagation();
                      captureWorkspaceRects();
                      togglePinWorkspace(workspace.id);
                    }}
                    className="mr-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-primary/80 transition-colors hover:bg-sidebar-accent hover:text-primary"
                  >
                    <Pin className="h-3 w-3" />
                  </button>
                )}
                {!sidebarCollapsed && (
                  <Tooltip delayDuration={0}>
                    <TooltipTrigger asChild>
                      <button type="button" data-no-drag="true" onClick={(event) => { event.stopPropagation(); handleNewChat(workspace.id); }}
                        className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-sidebar-muted transition-colors hover:bg-sidebar-accent hover:text-primary"
                        aria-label={t('New chat in {name}', { name: workspace.name })}>
                        <SquarePen className="h-3.5 w-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="right">{t('New chat · Ctrl/Cmd+N')}</TooltipContent>
                  </Tooltip>
                )}
              </div>

              {!sidebarCollapsed && isActiveWorkspace && !isDragging && (
                <div className="ml-3 mb-3 pl-2">
                  <div className="mb-1 mt-2 flex h-7 items-center justify-between px-2">
                     <button type="button" aria-expanded={!planning.groups[`${workspace.id}:manual`]} aria-controls={`manual-group-${workspace.id}`} onClick={() => planning.toggleGroup(workspace.id, 'manual')} className="navigation-section-title rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><ChevronRight className={`h-3 w-3 transition-transform ${planning.groups[`${workspace.id}:manual`] ? '' : 'rotate-90'}`} /><TerminalSquare className="h-3.5 w-3.5 text-primary" />{t('Manual')} <span className="font-normal tabular-nums">{(manual.conversations[workspace.id] || []).length}</span>{(manual.conversations[workspace.id] || []).some(conversation => conversation.agents.some(agent => manualActivity[agent.id]?.state === 'attention')) && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-label={t('Agent needs attention')} />}</button>
                    <button type="button" aria-label={t('New manual conversation')} className="rounded p-1 hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring" onClick={() => { manual.setMode('manual'); manual.setCreating(true); setActiveView('chat'); }}><Plus className="h-3 w-3" /></button>
                  </div>
                  <div id={`manual-group-${workspace.id}`} hidden={Boolean(planning.groups[`${workspace.id}:manual`])}>
                  {(manual.conversations[workspace.id] || []).map(conversation => <ManualConversationRow key={conversation.id} conversation={conversation} onRename={() => setConversationRename({kind:'manual',conversation})} onDelete={() => setNavigationDelete({kind:'manual',conversation})} active={manual.mode === 'manual' && manual.activeByWorkspace[workspace.id] === conversation.id} onSelect={() => { manual.select(conversation); setActiveView('chat'); }} />)}
                  </div>
                  {manual.error && <button className="px-2 py-1 text-left text-xs text-destructive" onClick={() => void manual.refresh(workspace.id)}>{t('Manual history unavailable · Retry')}</button>}
                  <div className="mb-1 mt-3 flex h-7 items-center justify-between px-2">
                     <button type="button" aria-expanded={!planning.groups[`${workspace.id}:orchestrator`]} aria-controls={`orchestrator-group-${workspace.id}`} onClick={() => planning.toggleGroup(workspace.id, 'orchestrator')} className="navigation-section-title rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><ChevronRight className={`h-3 w-3 transition-transform ${planning.groups[`${workspace.id}:orchestrator`] ? '' : 'rotate-90'}`} /><Workflow className="h-3.5 w-3.5 text-primary" />{t('Orchestrator')} <span className="font-normal tabular-nums">{workspaceMissions.length}</span>{workspaceMissions.some(mission => needsMissionAttention(mission.status)) && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-label={t('Mission needs attention')} />}</button>
                    <button type="button" aria-label={t('New orchestrated conversation')} className="rounded p-1 text-sidebar-muted hover:bg-sidebar-accent hover:text-sidebar-foreground" onClick={() => { handleNewChat(workspace.id); manual.setMode('orchestrator'); }}><Plus className="h-3 w-3" /></button>
                  </div>

                  <div id={`orchestrator-group-${workspace.id}`} hidden={Boolean(planning.groups[`${workspace.id}:orchestrator`])}>
                  {workspaceMissions.length === 0 ? (
                    <button
                      type="button"
                      onClick={() => { handleNewChat(workspace.id); manual.setMode('orchestrator'); }}
                      className="w-full rounded-md border border-dashed border-sidebar-border/70 px-2 py-2 text-left text-[10px] leading-relaxed text-sidebar-muted transition-colors hover:border-primary/30 hover:text-sidebar-foreground"
                    >
                      {t('Start an orchestrated conversation')}
                    </button>
                  ) : workspaceMissions.map((mission) => {
                    const isActiveMission = manual.mode === 'orchestrator' && mission.id === activeMissionId;
                    const missionAgents = isActiveMission ? activeMissionAgents : [];
                    const missionCancelled = mission.status === 'cancelled';
                     const runningAgents = missionCancelled ? 0 : missionAgents.filter((agent) => agent.status === 'running').length;
                     const deletionStatusLabel = conversationDeleteStatusLabel(mission);
                     const deletionActionLabel = conversationDeleteActionLabel(mission);
                     const deletionPending = mission.deletionState?.status === 'pending';
                     return (
                       <div key={mission.id} className="group/conversation mb-0.5">
                            <div
                                data-active={isActiveMission}
                                className="navigation-row flex items-center rounded-lg text-sidebar-foreground transition-colors hover:bg-sidebar-accent"
                               aria-busy={deletionPending || undefined}
                             >
                          <button
                            type="button"
                            onClick={() => handleMissionSelect(mission.id)}
                             disabled={deletionPending}
                              aria-current={isActiveMission ? 'page' : undefined}
                              className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-2 text-xs disabled:cursor-wait disabled:opacity-80"
                             title={`${mission.title} · ${deletionStatusLabel || missionStatusLabel(mission.status)}`}
                          >
                            <span className="flex h-4 w-4 shrink-0 items-center justify-center">{missionStateIcon(mission)}</span>
                            <span className="min-w-0 flex-1 text-left">
                              <span className="block truncate">{mission.title}</span>
                              <span className={`mt-0.5 block truncate text-[11px] ${deletionStatusLabel ? 'text-destructive' : 'text-sidebar-muted'}`}>
                                {deletionStatusLabel || missionStatusLabel(mission.status)}
                                {!deletionStatusLabel && isActiveMission && missionAgents.length > 0 && ` · ${runningAgents > 0 ? t('{count} active', { count: runningAgents }) : t('{count} agents', { count: missionAgents.length })}`}
                              </span>
                            </span>
                          </button>

                           <NavigationRowActions name={mission.title} onRename={() => setConversationRename({kind:'orchestrator',mission})} renameDisabled={deletionPending} onDelete={() => setPendingDeleteMission(mission)} deleteLabel={deletionActionLabel} />
                            </div>

                        {isActiveMission && rootAgents.length > 0 && (
                          <details className="ml-3 mt-1 rounded-lg border border-sidebar-border/50 bg-sidebar-accent/20 px-2 py-1">
                            <summary className="cursor-pointer py-1 text-[11px] text-sidebar-muted hover:text-sidebar-foreground">{t('Team · {count} agents', { count: activeMissionAgents.length })}</summary>
                            {rootAgents.map((agent) => (
                              <SidebarAgentTree
                                key={agent.id}
                                agent={agent}
                                allAgents={activeMissionAgents}
                                selectedAgentId={selectedAgentId}
                                depth={0}
                                missionCancelled={missionCancelled}
                                onSelect={handleAgentSelect}
                              />
                            ))}
                          </details>
                        )}
                      </div>
                    );
                  })}
                  </div>
                  {(() => {
                    const localPlans = (planning.plans[workspace.id] || [])
                      .filter(plan => !plan.archivedAt)
                      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
                    const wsLinked = planning.linkedPlans[workspace.id] || [];
                    const linkedByLocal = new Map(
                      wsLinked.filter(item => item.localPlanId).map(item => [item.localPlanId!, item]),
                    );
                    const localIds = new Set(localPlans.map(plan => plan.id));
                    const standaloneLinked = wsLinked.filter(item => !item.localPlanId || !localIds.has(item.localPlanId));
                    const totalPlanCount = localPlans.length + standaloneLinked.length;
                    const activeLinkedId = planning.linkedPlanByWorkspace[workspace.id];
                    const activeLocalId = planning.activeByWorkspace[workspace.id];
                    return (
                      <>
                        <div className="mb-1 mt-3 flex h-7 items-center justify-between px-2">
                          <div className="flex min-w-0 items-center gap-1">
                            <button type="button" aria-label={t('Toggle planning group')} aria-expanded={!planning.groups[`${workspace.id}:planning`]} aria-controls={`planning-group-${workspace.id}`} className="rounded p-0.5 text-sidebar-muted focus-visible:ring-2 focus-visible:ring-ring" onClick={() => planning.toggleGroup(workspace.id, 'planning')}>
                              <ChevronRight className={`h-3 w-3 transition-transform ${planning.groups[`${workspace.id}:planning`] ? '' : 'rotate-90'}`} />
                            </button>
                            <button type="button" className="navigation-section-title rounded focus-visible:ring-2 focus-visible:ring-ring" onClick={() => { planning.select(workspace.id, null); manual.setMode('planning'); setActiveView('chat'); }}>
                              <BookOpen className="h-3.5 w-3.5 text-primary" />
                              {t('Planning')} <span className="font-normal tabular-nums">{totalPlanCount}</span>
                            </button>
                          </div>
                          <button type="button" aria-label={t('New plan')} className="rounded p-1 text-sidebar-muted hover:bg-sidebar-accent hover:text-sidebar-foreground" onClick={() => { manual.setMode('planning'); planning.setCreating(true); setActiveView('chat'); }}>
                            <Plus className="h-3 w-3" />
                          </button>
                        </div>
                        <div id={`planning-group-${workspace.id}`} hidden={Boolean(planning.groups[`${workspace.id}:planning`])}>
                          {standaloneLinked.slice(0, 6).map(shared => {
                            const isActive = manual.mode === 'planning' && activeLinkedId === shared.id;
                            const lastViewed = planning.lastViewedRevisions[shared.id];
                            const hasUpdates = shared.revision != null && lastViewed != null && shared.revision > lastViewed;
                            return (
                              <button
                                type="button"
                                key={`shared:${shared.id}`}
                                aria-current={isActive ? 'page' : undefined}
                                title={`${shared.title} · ${t('Shared plan')}${shared.revision ? ` (sync #${shared.revision})` : ''}${hasUpdates ? ` · ${t('New updates')}` : ''}`}
                                className={`mb-0.5 flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-xs transition-colors hover:bg-sidebar-accent ${isActive ? 'bg-primary/10 text-sidebar-foreground' : 'text-sidebar-muted'}`}
                                onClick={() => {
                                  planning.selectLinkedPlan(workspace.id, shared.id);
                                  manual.setMode('planning');
                                  setActiveView('chat');
                                }}
                              >
                                <UsersRound className="h-3.5 w-3.5 shrink-0 text-primary" />
                                <span className="min-w-0 flex-1 truncate text-left">{shared.title}</span>
                                <span
                                  aria-label={hasUpdates ? t('New updates') : t('Synced')}
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${hasUpdates ? 'bg-blue-500' : 'bg-emerald-500/70'}`}
                                />
                              </button>
                            );
                          })}
                          {localPlans.slice(0, Math.max(2, 8 - Math.min(standaloneLinked.length, 6))).map(plan => {
                            const linked = linkedByLocal.get(plan.id);
                            const isActive = manual.mode === 'planning' && (linked ? activeLinkedId === linked.id : (!activeLinkedId && activeLocalId === plan.id));
                            const linkedLastViewed = linked ? planning.lastViewedRevisions[linked.id] : undefined;
                            const linkedHasUpdates = Boolean(linked && linked.revision != null && linkedLastViewed != null && linked.revision > linkedLastViewed);
                            return (
                              <button
                                type="button"
                                key={plan.id}
                                aria-current={isActive ? 'page' : undefined}
                                title={linked ? `${plan.title} · ${t('Shared plan')}${linked.revision ? ` (sync #${linked.revision})` : ''}${linkedHasUpdates ? ` · ${t('New updates')}` : ''}` : plan.title}
                                className={`mb-0.5 flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-xs transition-colors hover:bg-sidebar-accent ${isActive ? 'bg-primary/10 text-sidebar-foreground' : 'text-sidebar-muted'}`}
                                onClick={() => {
                                  if (linked) planning.selectLinkedPlan(workspace.id, linked.id);
                                  else planning.select(workspace.id, plan.id);
                                  manual.setMode('planning');
                                  setActiveView('chat');
                                }}
                              >
                                {linked ? <UsersRound className="h-3.5 w-3.5 shrink-0 text-primary" /> : <FileText className="h-3.5 w-3.5 shrink-0" />}
                                <span className="min-w-0 flex-1 truncate text-left">{plan.title}</span>
                                {linked ? (
                                  <span
                                    aria-label={linkedHasUpdates ? t('New updates') : t('Synced')}
                                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${linkedHasUpdates ? 'bg-blue-500' : 'bg-emerald-500/70'}`}
                                  />
                                ) : plan.status === 'ready' ? (
                                  <Check className="h-3 w-3 shrink-0 text-primary" />
                                ) : null}
                              </button>
                            );
                          })}
                          <button type="button" className="w-full rounded-md px-3 py-2 text-left text-[11px] text-sidebar-muted hover:text-sidebar-foreground" onClick={() => { planning.select(workspace.id, null); manual.setMode('planning'); setActiveView('chat'); }}>{t('All plans…')}</button>
                          {planning.errors[workspace.id] && <button className="px-3 py-1 text-left text-[11px] text-destructive" onClick={() => void planning.refresh(workspace.id)}>{t('Plans unavailable · Retry')}</button>}
                        </div>
                      </>
                    );
                  })()}
                </div>
              )}
            </div>
          );
        })}
      </ScrollArea>

      </div>

      {navigationDelete && <NavigationDeleteDialog target={navigationDelete} onClose={() => setNavigationDelete(null)}/>}
      {conversationRename && <ConversationRenameDialog key={`${conversationRename.kind}-${conversationRename.kind === 'manual' ? conversationRename.conversation.id : conversationRename.mission.id}`} target={conversationRename} onClose={() => setConversationRename(null)} />}
      <CreateWorkspaceDialog open={isWorkspaceDialogOpen} onOpenChange={setIsWorkspaceDialogOpen} />
      <ConversationDeleteDialog mission={dialogMission} onOpenChange={(open) => !open && setPendingDeleteMission(null)} onDeleted={handleConversationDeleted} />
      {dragGhost && typeof document !== 'undefined' && createPortal(
        <div
          key={dragGhost.dragSeq}
          ref={ghostRef}
          aria-hidden="true"
          style={{
            width: dragGhost.width,
            height: dragGhost.height,
            transform: `translate3d(${ghostPosRef.current.x}px, ${ghostPosRef.current.y}px, 0) scale(1.03) rotate(${ghostPosRef.current.tilt}deg)`,
          }}
          className="pointer-events-none fixed left-0 top-0 z-[100] flex items-center gap-2 rounded-lg border border-primary/50 bg-sidebar/95 px-2.5 py-2 text-xs font-medium text-sidebar-foreground backdrop-blur-md shadow-[0_14px_34px_-6px_rgba(0,0,0,0.4),0_0_0_1px_hsl(var(--primary)/0.25)]"
        >
          <GripVertical className="h-3.5 w-3.5 shrink-0 text-primary" />
          <FolderGit2 className="h-4 w-4 shrink-0 text-primary" />
          <span className="min-w-0 flex-1 truncate">{dragGhost.name}</span>
          {dragGhost.isPinned && <Pin className="h-3 w-3 shrink-0 text-primary/80" />}
        </div>,
        document.body,
      )}
    </aside>
  );
}

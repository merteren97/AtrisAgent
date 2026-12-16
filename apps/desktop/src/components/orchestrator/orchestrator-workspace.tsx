import { lazy, Suspense, useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Columns2, Loader2 } from 'lucide-react';
import { trustProfileToUnifiedPermissionMode } from '@atris-agent-code/domain';
import { Button } from '@/components/ui/button';
import { UnifiedWorkspaceBar, formatCoordinatorSummary, requestExecutionHandoff } from '@/components/shared/UnifiedWorkspaceBar';
import { TierRoutingPopover } from './tier-routing-popover';
import { ScopedChatInspector, type ScopedInspectorSubTab } from './scoped-chat-inspector';
import { useOrchestrationGraphStore } from '@/stores/orchestration-graph-store';
import { useMissionStore } from '@/stores/mission-store';
import { useAgentStore } from '@/stores/agent-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useAccountStore } from '@/stores/account-store';
import { useOrchestratorPreferences } from '@/stores/orchestrator-preferences-store';
import { useManualStore } from '@/stores/manual-store';
import { cn } from '@/lib/utils';
import { useI18n } from '@/stores/language-store';

const LazySchematicCanvas = lazy(() =>
  import('./schematic-canvas').then((module) => ({ default: module.SchematicCanvas })),
);

const DEFAULT_SPLIT_RATIO = 46;
const MIN_SPLIT_RATIO = 28;
const MAX_SPLIT_RATIO = 72;

export function OrchestratorWorkspace() {
  const { t } = useI18n();
  const activeMissionId = useMissionStore((state) => state.activeMissionId);
  const missions = useMissionStore((state) => state.missions);
  const agents = useAgentStore((state) => state.agents);

  const layoutPreset = useOrchestrationGraphStore((state) => state.layoutPreset);
  const setLayoutPreset = useOrchestrationGraphStore((state) => state.setLayoutPreset);
  const syncAutoLayoutForMission = useOrchestrationGraphStore((state) => state.syncAutoLayoutForMission);
  const setCanvasMode = useOrchestrationGraphStore((state) => state.setCanvasMode);
  const selectNode = useOrchestrationGraphStore((state) => state.selectNode);
  const selectedNodeId = useOrchestrationGraphStore((state) => state.selectedNodeId);
  const selectedAgentId = useOrchestrationGraphStore((state) => state.selectedAgentId);
  const hydrateMissionGraph = useOrchestrationGraphStore((state) => state.hydrateMissionGraph);
  const snapshot = useOrchestrationGraphStore((state) => (activeMissionId ? state.snapshotsByMission[activeMissionId] : undefined));
  const inspectorCollapsed = useSettingsStore((state) => state.inspectorCollapsed);
  const inspectorTab = useSettingsStore((state) => state.inspectorTab);

  const [splitPercent, setSplitPercent] = useState(DEFAULT_SPLIT_RATIO);
  const [subTab, setSubTab] = useState<ScopedInspectorSubTab>('chat');
  const [handingOff, setHandingOff] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [handoffUncertain, setHandoffUncertain] = useState(false);
  const [scopedFullAccessByIdentity, setScopedFullAccessByIdentity] = useState<Record<string, boolean>>({});
  const handoffIdempotencyRef = useRef<{ sourceKey: string; key: string } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);

  const workspaceId = useWorkspaceStore((state) => state.activeWorkspaceId);
  const { preferences, updatePreferences } = useOrchestratorPreferences();
  const discoveredModels = useAccountStore((state) => state.discoveredModels);
  const selectedCoordinatorModel = discoveredModels.find((m) => m.catalogId === preferences.selectedModel);
  const coordinatorLabel = formatCoordinatorSummary({
    runtimeType: selectedCoordinatorModel?.runtimeType,
    model: selectedCoordinatorModel?.name,
    reasoning: preferences.reasoningLevel,
    t,
  });

  const mission = missions.find((m) => m.id === activeMissionId);
  const isV4Thread = Boolean(
    (mission as { engine?: string } | undefined)?.engine === 'v4_thread'
    || (snapshot?.mission as { engine?: string } | undefined)?.engine === 'v4_thread'
    || (snapshot as { engine?: string } | undefined)?.engine === 'v4_thread',
  );
  const isIsolated = Boolean(
    snapshot?.tasks.some((task) => Boolean(task.worktreeId))
    || snapshot?.agents.some((agent) => Boolean(agent.worktreeId) || agent.workspaceMode === 'worktree' || agent.workspaceMode === 'isolated'),
  );
  const isReadOnlyWorkMode = preferences.workMode === 'research' || preferences.workMode === 'plan';
  const runningWorkers = activeMissionId
    ? (snapshot?.agents.filter((a) => a.status === 'running').length
      ?? agents.filter((a) => a.missionId === activeMissionId && a.status === 'running').length)
    : 0;
  const pendingApprovals = snapshot?.approvals.filter((a) => a.status === 'pending') || [];

  useEffect(() => {
    setSubTab('chat');
    selectNode(null, null);
    if (activeMissionId) {
      syncAutoLayoutForMission(activeMissionId);
      void hydrateMissionGraph(activeMissionId);
    }
  }, [activeMissionId, hydrateMissionGraph, selectNode, syncAutoLayoutForMission]);

  useEffect(() => {
    if (inspectorCollapsed) return;
    if (inspectorTab === 'changes') {
      setSubTab('diff');
      if (layoutPreset === 'canvas') setLayoutPreset('split');
    } else if (inspectorTab === 'artifacts' || inspectorTab === 'checks') {
      setSubTab('artifacts');
      if (layoutPreset === 'canvas') setLayoutPreset('split');
    } else if (inspectorTab === 'board') {
      setLayoutPreset('split');
      setCanvasMode('pipeline');
    } else if (inspectorTab === 'activity') {
      setSubTab('console');
      setLayoutPreset('split');
      setCanvasMode('dag');
    } else {
      setLayoutPreset('split');
      setCanvasMode('dag');
    }
    useSettingsStore.setState({ inspectorCollapsed: true, inspectorExpanded: false });
  }, [inspectorCollapsed, inspectorTab, layoutPreset, setCanvasMode, setLayoutPreset]);

  const handleSelectScope = useCallback(
    (scope: { taskId: string | null; agentId: string | null }) => {
      selectNode(scope.taskId, scope.agentId);
      setSubTab('chat');
    },
    [selectNode],
  );

  const handleJumpToApproval = () => {
    const first = pendingApprovals[0];
    if (!first) return;
    const matchedAgent = first.taskId
      ? snapshot?.agents.find((a) => a.taskId === first.taskId)
      : undefined;
    selectNode(first.taskId, matchedAgent?.id ?? null);
    setSubTab('chat');
    if (layoutPreset === 'canvas') {
      setLayoutPreset('split');
    }
  };

  const updateSplitFromClientX = (clientX: number) => {
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) return;
    const raw = ((clientX - rect.left) / rect.width) * 100;
    setSplitPercent(Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, raw)));
  };

  const handleDividerPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    updateSplitFromClientX(event.clientX);
  };

  const handleDividerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setSplitPercent((prev) => Math.max(MIN_SPLIT_RATIO, prev - 4));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setSplitPercent((prev) => Math.min(MAX_SPLIT_RATIO, prev + 4));
    }
  };

  const handleSwitchToDirect = useCallback(() => {
    setHandoffError(null);
    setHandoffUncertain(false);
    // Switch mode without disposing any parked ManualTerminal xterm instances.
    useManualStore.getState().setMode('manual');
  }, []);

  const handleHandoffToDirect = useCallback(async () => {
    if (!activeMissionId || handingOff) return;
    const sourceKey = `${workspaceId || ''}:${activeMissionId}`;
    const idempotencyKey = handoffIdempotencyRef.current?.sourceKey === sourceKey
      ? handoffIdempotencyRef.current.key
      : crypto.randomUUID();
    handoffIdempotencyRef.current = { sourceKey, key: idempotencyKey };
    setHandingOff(true);
    setHandoffError(null);
    setHandoffUncertain(false);
    try {
      const result = await requestExecutionHandoff({
        fromMode: 'orchestrator',
        toMode: 'direct',
        workspaceId,
        missionId: activeMissionId,
        sourceId: activeMissionId,
        idempotencyKey,
        runtimeType: selectedCoordinatorModel?.runtimeType,
        catalogId: selectedCoordinatorModel?.catalogId,
      });
      if (!result.ok) {
        if (!result.uncertain) {
          handoffIdempotencyRef.current = null;
        }
        setHandoffUncertain(Boolean(result.uncertain));
        setHandoffError(result.error || t('Could not hand off to Direct mode.'));
        return;
      }
      handoffIdempotencyRef.current = null;
      const manualStore = useManualStore.getState();
      if (result.conversation) {
        manualStore.select(result.conversation);
        manualStore.setMode('manual');
        if (result.agentId) {
          manualStore.selectAgent(result.conversation.id, result.agentId);
        }
      } else if (result.conversationId && workspaceId) {
        await manualStore.refresh(workspaceId);
        const match = (useManualStore.getState().conversations[workspaceId] || []).find(
          (item) => item.id === result.conversationId,
        );
        if (match) {
          manualStore.select(match);
          manualStore.setMode('manual');
          if (result.agentId) {
            manualStore.selectAgent(match.id, result.agentId);
          }
        } else {
          useManualStore.setState((state) => ({
            mode: 'manual',
            activeByWorkspace: {
              ...state.activeByWorkspace,
              [workspaceId]: result.conversationId!,
            },
            ...(result.agentId
              ? {
                  agentByConversation: {
                    ...state.agentByConversation,
                    [result.conversationId!]: result.agentId,
                  },
                }
              : {}),
          }));
        }
      } else {
        manualStore.setMode('manual');
      }
    } finally {
      setHandingOff(false);
    }
  }, [activeMissionId, handingOff, selectedCoordinatorModel?.catalogId, selectedCoordinatorModel?.runtimeType, t, workspaceId]);

  const permissionScopeKey = activeMissionId
    ? `mission:${activeMissionId}`
    : `workspace:${workspaceId || 'default'}`;
  const hasScopedFullAccess = !isV4Thread && Boolean(scopedFullAccessByIdentity[permissionScopeKey]);

  const showCanvas = Boolean(activeMissionId && (layoutPreset === 'split' || layoutPreset === 'canvas'));
  const showChat = !activeMissionId || layoutPreset === 'split' || layoutPreset === 'chat';

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <UnifiedWorkspaceBar
        mode="orchestrator"
        onModeChange={(nextMode) => {
          if (nextMode === 'direct') handleSwitchToDirect();
        }}
        canHandoff={Boolean(activeMissionId)}
        handingOff={handingOff}
        onHandoff={() => void handleHandoffToDirect()}
        handoffError={handoffError}
        handoffUncertain={handoffUncertain}
        coordinatorLabel={coordinatorLabel}
        teamDefaultsSlot={<TierRoutingPopover />}
        isV4Thread={isV4Thread}
        layoutPreset={layoutPreset}
        onLayoutPresetChange={(preset) => setLayoutPreset(preset, { missionId: activeMissionId ?? undefined, manual: true })}
        layoutMissionActive={Boolean(activeMissionId)}
        isolated={isIsolated}
        activeWorkersCount={activeMissionId ? runningWorkers : undefined}
        missionStatus={activeMissionId ? mission?.status : undefined}
        pendingApprovalsCount={pendingApprovals.length}
        onJumpToApproval={handleJumpToApproval}
        permissionProps={{
          scopeKey: permissionScopeKey,
          scopeType: activeMissionId ? 'mission' : 'workspace',
          runtimeType: selectedCoordinatorModel?.runtimeType || 'codex',
          role: isV4Thread ? 'orchestrator' : (isReadOnlyWorkMode ? 'researcher' : 'builder'),
          scope: 'orchestrator',
          workspaceId,
          sessionId: activeMissionId ?? undefined,
          isolated: isIsolated,
          initialMode: isV4Thread
            ? 'read_only'
            : hasScopedFullAccess
              ? 'full_access'
              : isReadOnlyWorkMode
                ? 'read_only'
                : trustProfileToUnifiedPermissionMode(
                    preferences.trustMode === 'Autonomous' ? 'auto' : 'ask',
                  ),
          onApplyMode: (nextMode, context) => {
            if (nextMode === 'full_access') {
              // Keep full_access scoped strictly to this execution identity; never mutate global Autonomous.
              if (context.fullAccessConfirmed && !isV4Thread) {
                setScopedFullAccessByIdentity((prev) => ({
                  ...prev,
                  [permissionScopeKey]: true,
                }));
              }
              return;
            }
            setScopedFullAccessByIdentity((prev) => {
              if (!prev[permissionScopeKey]) return prev;
              const { [permissionScopeKey]: _removed, ...rest } = prev;
              return rest;
            });
            if (isV4Thread) {
              return;
            }
            if (nextMode === 'read_only') {
              updatePreferences({ workMode: 'plan' });
              return;
            }
            const nextTrustMode = nextMode === 'auto_safe'
              ? 'Autonomous'
              : preferences.trustMode === 'Autonomous'
                ? 'Balanced'
                : preferences.trustMode;
            updatePreferences({
              trustMode: nextTrustMode,
              ...(isReadOnlyWorkMode ? { workMode: 'auto' } : {}),
            });
          },
        }}
      />

      {/* 2-pane split / single-pane content */}
      <div ref={containerRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col gap-2 p-2 sm:p-2.5 lg:flex-row lg:gap-0">
        {showCanvas && activeMissionId && (
          <div
            style={layoutPreset === 'split' ? { flexBasis: `${splitPercent}%` } : undefined}
            className={cn(
              'relative flex min-h-[260px] min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card/50 shadow-sm lg:min-h-0',
              layoutPreset === 'canvas' ? 'flex-1' : 'lg:shrink-0 lg:grow-0',
            )}
          >
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground" role="status">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  {t('Loading orchestration schematic…')}
                </div>
              }
            >
              <LazySchematicCanvas missionId={activeMissionId} onSelectScope={handleSelectScope} />
            </Suspense>

            {layoutPreset === 'canvas' && (selectedNodeId || selectedAgentId) && (
              <div className="absolute right-3 top-3 z-20">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-8 gap-1.5 border border-border bg-card/95 shadow-md backdrop-blur-sm"
                  onClick={() => setLayoutPreset('split', { missionId: activeMissionId ?? undefined, manual: true })}
                >
                  <Columns2 className="h-3.5 w-3.5" />
                  {t('Open Split Inspector')}
                </Button>
              </div>
            )}
          </div>
        )}

        {showCanvas && showChat && (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t('Resize schematic and chat panes')}
            aria-valuenow={Math.round(splitPercent)}
            aria-valuemin={MIN_SPLIT_RATIO}
            aria-valuemax={MAX_SPLIT_RATIO}
            onPointerDown={handleDividerPointerDown}
            onPointerMove={(event) => {
              if (draggingRef.current) updateSplitFromClientX(event.clientX);
            }}
            onPointerUp={() => {
              draggingRef.current = false;
            }}
            onLostPointerCapture={() => {
              draggingRef.current = false;
            }}
            onKeyDown={handleDividerKeyDown}
            className="hidden w-2.5 shrink-0 cursor-col-resize items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:flex"
          >
            <span className="h-10 w-1 rounded-full bg-border transition-colors hover:bg-primary/60" />
          </div>
        )}

        {showChat && (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <ScopedChatInspector
              missionId={activeMissionId}
              activeSubTab={subTab}
              onSubTabChange={setSubTab}
            />
          </div>
        )}
      </div>
    </div>
  );
}

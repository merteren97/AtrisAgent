import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useShallow } from 'zustand/react/shallow';
import { Layers3, Square, RotateCcw, Minus, X, Maximize } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { useMissionStore } from '@/stores/mission-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useManualStore } from '@/stores/manual-store';
import { useI18n, t as translateGlobal } from '@/stores/language-store';
import { canRetryMission, isMissionCancellable, missionStatusLabel } from '@/lib/mission-display';

type WindowAction = 'move' | 'minimize' | 'maximize' | 'close';

const WINDOW_COMMANDS: Record<WindowAction, string> = {
  move: 'window_start_dragging',
  minimize: 'window_minimize',
  maximize: 'window_toggle_maximize',
  close: 'window_close',
};

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return translateGlobal('Unknown window error');
  }
}

export function Titlebar() {
  const { setActiveView, activeView, openInspector } = useSettingsStore(
    useShallow((s) => ({ setActiveView: s.setActiveView, activeView: s.activeView, openInspector: s.openInspector }))
  );
  const [feedback, setFeedback] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<'stop' | 'retry' | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const { t } = useI18n();

  const {
    missions,
    activeMissionId,
    activeTasks,
    hydratedMissionId,
    stopMission,
    retryMission,
    clearActiveMission,
    setComposerInput,
  } = useMissionStore(
    useShallow((s) => ({
      missions: s.missions,
      activeMissionId: s.activeMissionId,
      activeTasks: s.activeTasks,
      hydratedMissionId: s.hydratedMissionId,
      stopMission: s.stopMission,
      retryMission: s.retryMission,
      clearActiveMission: s.clearActiveMission,
      setComposerInput: s.setComposerInput,
    }))
  );
  const { workspaces, activeWorkspaceId } = useWorkspaceStore(
    useShallow((s) => ({ workspaces: s.workspaces, activeWorkspaceId: s.activeWorkspaceId }))
  );
  const manualMode = useManualStore((s) => s.mode);
  const activeMission = manualMode === 'orchestrator' ? missions.find((mission) => mission.id === activeMissionId) : undefined;
  const activeWorkspace = workspaces.find((workspace) => workspace.id === activeWorkspaceId);
  const showMissionControls = activeView === 'chat' && Boolean(activeMission);
  const canStop = Boolean(activeMission && isMissionCancellable(activeMission.status));
  const canCancelBeforeStart = Boolean(activeMission && ['draft', 'queued', 'starting'].includes(activeMission.status));
  const canRetry = Boolean(activeMission && hydratedMissionId === activeMission.id
    && canRetryMission(activeMission.status, activeTasks.map((task) => task.status), activeMission.recovery));
  const viewTitle = activeView === 'dashboard' ? t('Insights')
    : activeView === 'agents' ? t('Teams & specialists')
      : activeView === 'integrations' ? t('Integrations')
        : activeView === 'accounts' ? t('Accounts')
          : activeView === 'settings' ? t('Settings')
            : manualMode === 'choose' ? t('Workspace overview') : manualMode === 'manual' ? t('Manual workspace') : manualMode === 'planning' ? t('Planning workspace') : activeMission?.title || t('New orchestrated conversation');

  useEffect(() => () => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
  }, []);

  const reportWindowError = (action: WindowAction, error: unknown) => {
    const details = getErrorMessage(error);
    console.error(`[Titlebar] ${action} failed: ${details}`, error);
    setFeedback(`${action}: ${details}`);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = window.setTimeout(() => {
      feedbackTimerRef.current = null;
      setFeedback(null);
    }, 5_000);
  };

  const runWindowAction = async (action: WindowAction): Promise<void> => {
    await invoke(WINDOW_COMMANDS[action]);
  };

  const handleDragFallback = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest('button, input, select, textarea, a, [data-no-drag]')) return;

    // CSS app-region provides the native Windows drag behavior. The registered
    // Rust command is retained as a fallback for WebView2/runtime combinations
    // where the CSS region is not picked up immediately.
    if (event.detail === 2) {
      void runWindowAction('maximize').catch((error) => reportWindowError('maximize', error));
      return;
    }

    void runWindowAction('move').catch((error) => reportWindowError('move', error));
  };

  const runMissionAction = async (action: 'stop' | 'retry') => {
    if (!activeMission || pendingAction) return;
    setPendingAction(action);
    try {
      if (action === 'stop') await stopMission(activeMission.id);
      else await retryMission(activeMission.id);
    } catch (error) {
      setFeedback(getErrorMessage(error));
    } finally {
      setPendingAction(null);
    }
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'n') return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) return;
      if (!activeWorkspaceId) return;
      event.preventDefault();
      useManualStore.getState().setMode('choose');
      clearActiveMission();
      setComposerInput('');
      setActiveView('chat');
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('textarea')?.focus());
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeWorkspaceId, clearActiveMission, setActiveView, setComposerInput]);

  return (
    <header className="relative z-[60] flex h-12 shrink-0 items-center border-b border-border bg-background select-none">
      <div
        id="atris-titlebar-drag-region"
        data-tauri-drag-region
        className="atris-drag-region flex h-full min-w-0 flex-1 items-center gap-3 overflow-hidden px-4"
        onMouseDown={handleDragFallback}
      >
        <img data-tauri-drag-region src="/logo.svg" alt="AtrisAgent" draggable={false} className="pointer-events-none h-5 w-5 shrink-0 object-contain" />
        <div data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <h1 data-tauri-drag-region className="pointer-events-none min-w-0 truncate text-sm font-semibold">
            {viewTitle.length > 76 ? `${viewTitle.slice(0, 73).trim()}…` : viewTitle}
          </h1>
          {activeView === 'chat' && activeMission ? (
            <Badge data-tauri-drag-region variant={activeMission.status === 'running' ? 'success' : 'secondary'} className="pointer-events-none shrink-0 text-[10px] uppercase">
              {missionStatusLabel(activeMission.status)}
            </Badge>
          ) : activeWorkspace ? (
            <Badge data-tauri-drag-region variant="secondary" className="pointer-events-none shrink-0 border-primary/20 bg-primary/[0.06] text-[9px] uppercase tracking-wide text-primary">
              {activeWorkspace.name}
            </Badge>
          ) : null}
        </div>
        {feedback && <span data-tauri-drag-region className="pointer-events-none max-w-[260px] shrink truncate text-xs text-destructive">{feedback}</span>}
      </div>

      <div data-no-drag className="atris-no-drag relative z-10 flex h-full shrink-0 items-center gap-1 bg-background px-1">
        {showMissionControls && canStop && (
          <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" onClick={() => void runMissionAction('stop')} disabled={Boolean(pendingAction)} title={canCancelBeforeStart ? t('Cancel') : t('Stop')} aria-label={canCancelBeforeStart ? t('Cancel mission') : t('Stop mission')}>
            <Square className="h-3.5 w-3.5" />
          </Button>
        )}
        {showMissionControls && canRetry && (
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            onClick={() => void runMissionAction('retry')}
            disabled={Boolean(pendingAction)}
            title={activeMission?.recovery?.label || t('Retry')}
            aria-label={activeMission?.recovery?.description || t('Retry failed mission tasks')}
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </Button>
        )}
        {showMissionControls && (
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            onClick={() => openInspector()}
            title={t('Mission Workbench')}
            aria-label={t('Open Mission Workbench')}
          >
            <Layers3 className="h-3.5 w-3.5" />
          </Button>
        )}
        {showMissionControls && <div className="mx-1 h-5 w-px bg-border" />}
        <Button
          data-no-drag
          variant="ghost"
          size="icon"
          className="h-9 w-10 shrink-0 rounded-md"
          onClick={() => void runWindowAction('minimize').catch((error) => reportWindowError('minimize', error))}
          aria-label={t('Minimize window')}
          title={t('Minimize')}
        >
          <Minus className="h-4 w-4" />
        </Button>
        <Button
          data-no-drag
          variant="ghost"
          size="icon"
          className="h-9 w-10 shrink-0 rounded-md"
          onClick={() => void runWindowAction('maximize').catch((error) => reportWindowError('maximize', error))}
          aria-label={t('Maximize or restore window')}
          title={t('Maximize or restore')}
        >
          <Maximize className="h-3.5 w-3.5" />
        </Button>
        <Button
          data-no-drag
          variant="ghost"
          size="icon"
          className="h-9 w-10 shrink-0 rounded-md hover:bg-destructive hover:text-destructive-foreground"
          onClick={() => void runWindowAction('close').catch((error) => reportWindowError('close', error))}
          aria-label={t('Close window')}
          title={t('Close AtrisAgent')}
        >
          <X className="h-4 w-4" />
        </Button>
      </div>
    </header>
  );
}

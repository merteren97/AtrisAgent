import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronUp, ExternalLink, FileCode, FileDiff, Loader2, Power, ShieldAlert, Terminal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api-client';
import { useChatChangeSummary } from '@/components/chat/chat-change-summary';
import {
  hasTurnProcessContent,
  TurnProcessView,
  type TurnProcessStep,
} from '@/components/shared/TurnProcessView';
import { ManualSwarmPanel } from './manual-swarm-panel';
import { useBrowserStore } from '@/stores/browser-store';
import { useI18n } from '@/stores/language-store';
import { useRightDockStore } from '@/stores/right-dock-store';
import type { ManualBackgroundTask, ManualSwarmSummary, ManualToolArtifact } from '@/stores/manual-store';

function formatElapsed(startedAt: string | undefined, nowMs: number): string | undefined {
  if (!startedAt) return undefined;
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return undefined;
  const seconds = Math.max(0, Math.floor((nowMs - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
}

function formatShortUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.replace(/^https?:\/\//i, '');
  }
}

interface WorkerApprovalRecord {
  approvalId: string;
  workspaceId: string;
  parentAgentId: string;
  workerRunId: string;
  attemptId: string;
  providerSessionId: string;
  providerApprovalId: string;
  policyRevision: number;
  operationFingerprint: string;
  expiresAt: string;
  summary: string;
  approvalType?: string;
  toolName?: string;
  command?: string;
  path?: string;
  status: string;
  createdAt: string;
}

export interface ManualStatusDockProps {
  agentId: string;
  turnKey: string;
  hasMessages: boolean;
  steps?: Array<TurnProcessStep<ManualToolArtifact>>;
  settled: boolean;
  swarm?: ManualSwarmSummary;
  backgroundTasks?: ManualBackgroundTask[];
  onRefreshSnapshot?: () => void;
  changesEndpoint: string;
  contextControl?: ReactNode;
  onOpenSwarmOverview: () => void;
  onOpenSwarmBoard: () => void;
  onOpenSubagent: (conversationId: string, label?: string) => void;
}

export function ManualStatusDock({
  agentId,
  turnKey,
  hasMessages,
  steps,
  settled,
  swarm,
  backgroundTasks,
  onRefreshSnapshot,
  changesEndpoint,
  contextControl,
  onOpenSwarmOverview,
  onOpenSwarmBoard,
  onOpenSubagent,
}: ManualStatusDockProps) {
  const { t } = useI18n();
  const dockOpen = useRightDockStore((state) => state.open);
  const [openDrawer, setOpenDrawer] = useState<'activity' | 'swarm' | 'tasks' | null>(null);
  const [workerApprovals, setWorkerApprovals] = useState<WorkerApprovalRecord[]>([]);
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [stoppedTaskIds, setStoppedTaskIds] = useState<Set<string>>(() => new Set());
  const [stoppingTaskId, setStoppingTaskId] = useState<string | null>(null);
  const [stoppingAllTasks, setStoppingAllTasks] = useState(false);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [expandedLogTaskIds, setExpandedLogTaskIds] = useState<Set<string>>(() => new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const activityPanelId = useId();
  const swarmPanelId = useId();
  const tasksPanelId = useId();

  const changesSnapshot = useChatChangeSummary(dockOpen ? null : changesEndpoint);
  const changedFiles = changesSnapshot?.files ?? [];

  const visibleTasks = useMemo(
    () => (backgroundTasks ?? []).filter((task) => !stoppedTaskIds.has(task.id)),
    [backgroundTasks, stoppedTaskIds],
  );
  const hasTasks = visibleTasks.length > 0;

  const hasActivity = hasMessages && hasTurnProcessContent(steps);
  const hasSwarm = Boolean(swarm && (swarm.members.length > 0 || swarm.subagents.length > 0));
  const hasWorkingSwarm = Boolean(swarm?.members.some((m) => m.state === 'working'));
  const hasChanges = !dockOpen && changedFiles.length > 0;
  const hasAnySegment = hasActivity || hasTasks || hasSwarm || hasChanges;
  const hasPendingApprovals = workerApprovals.length > 0;
  const shouldPollApprovals = Boolean(agentId && (hasWorkingSwarm || !settled || hasPendingApprovals));

  useEffect(() => {
    setWorkerApprovals([]);
    setApprovalError(null);
    setApprovalBusyId(null);
    setStoppedTaskIds(new Set());
    setStoppingTaskId(null);
    setStoppingAllTasks(false);
    setTaskError(null);
    setExpandedLogTaskIds(new Set());
  }, [agentId]);

  useEffect(() => {
    if (!stoppedTaskIds.size) return;
    const currentIds = new Set((backgroundTasks ?? []).map((task) => task.id));
    setStoppedTaskIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (currentIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [backgroundTasks, stoppedTaskIds.size]);

  const hasTaskStartedAt = visibleTasks.some((task) => Boolean(task.startedAt));
  useEffect(() => {
    if (openDrawer !== 'tasks' || !hasTaskStartedAt) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [openDrawer, hasTaskStartedAt]);

  useEffect(() => {
    if (!agentId || (!hasSwarm && settled && !hasPendingApprovals)) {
      return;
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const res = await apiRequest<{ approvals?: WorkerApprovalRecord[] }>(
          `/manual/agents/${encodeURIComponent(agentId)}/subagents/approvals`,
          { signal: abort.signal, cache: 'no-store' },
        );
        if (!abort.signal.aborted) {
          setWorkerApprovals(Array.isArray(res?.approvals) ? res.approvals : []);
        }
      } catch {
        // Best-effort polling; transient offline errors are retried on the next tick.
      }
      if (!abort.signal.aborted && shouldPollApprovals) {
        timer = setTimeout(poll, hasWorkingSwarm || !settled ? 1500 : 5000);
      }
    };
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [agentId, hasSwarm, hasWorkingSwarm, settled, hasPendingApprovals, shouldPollApprovals]);

  const decideWorkerApproval = async (approval: WorkerApprovalRecord, decision: 'approved' | 'rejected') => {
    if (approvalBusyId) return;
    setApprovalBusyId(approval.approvalId);
    setApprovalError(null);
    try {
      await apiRequest(
        `/manual/agents/${encodeURIComponent(agentId)}/subagents/approvals/${encodeURIComponent(approval.approvalId)}/decide`,
        {
          method: 'POST',
          body: JSON.stringify({ decision, binding: approval }),
        },
      );
      setWorkerApprovals((prev) => prev.filter((item) => item.approvalId !== approval.approvalId));
    } catch (cause) {
      const status = (cause as { status?: number } | null)?.status;
      if (status === 404 || status === 409) {
        setWorkerApprovals((prev) => prev.filter((item) => item.approvalId !== approval.approvalId));
      } else {
        setApprovalError(cause instanceof Error ? cause.message : t('Could not submit worker approval decision.'));
      }
    } finally {
      setApprovalBusyId(null);
    }
  };

  const handleStopTask = async (task: ManualBackgroundTask) => {
    if (!agentId || stoppingTaskId || stoppingAllTasks) return;
    setStoppingTaskId(task.id);
    setTaskError(null);
    try {
      await apiRequest(
        `/manual/agents/${encodeURIComponent(agentId)}/background-tasks/stop`,
        { method: 'POST', body: JSON.stringify({ taskId: task.id }) },
      );
      setStoppedTaskIds((prev) => {
        const next = new Set(prev);
        next.add(task.id);
        return next;
      });
      onRefreshSnapshot?.();
    } catch (cause) {
      setTaskError(cause instanceof Error ? cause.message : t('Could not stop background terminal.'));
    } finally {
      setStoppingTaskId((current) => (current === task.id ? null : current));
    }
  };

  const handleStopAllTasks = async () => {
    if (!agentId || stoppingAllTasks || !visibleTasks.length) return;
    setStoppingAllTasks(true);
    setTaskError(null);
    const ids = visibleTasks.map((task) => task.id);
    try {
      await apiRequest(
        `/manual/agents/${encodeURIComponent(agentId)}/background-tasks/stop-all`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setStoppedTaskIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.add(id);
        return next;
      });
      onRefreshSnapshot?.();
    } catch (cause) {
      setTaskError(cause instanceof Error ? cause.message : t('Could not stop background terminal.'));
    } finally {
      setStoppingAllTasks(false);
    }
  };

  const toggleTaskLog = (taskId: string) => {
    setExpandedLogTaskIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  useEffect(() => {
    setOpenDrawer(null);
  }, [agentId]);

  useEffect(() => {
    if (openDrawer === 'activity' && !hasActivity) setOpenDrawer(null);
    if (openDrawer === 'tasks' && !hasTasks) setOpenDrawer(null);
    if (openDrawer === 'swarm' && !hasSwarm) setOpenDrawer(null);
  }, [openDrawer, hasActivity, hasTasks, hasSwarm]);

  useEffect(() => {
    if (!openDrawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][data-state="open"]')) return;
      event.stopPropagation();
      setOpenDrawer(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [openDrawer]);

  const activeApproval = workerApprovals[0];
  const approvalWorkerName = activeApproval
    ? swarm?.members.find((m) => m.conversationId === activeApproval.workerRunId)?.name || t('Subagent')
    : undefined;

  if (!hasAnySegment && !contextControl && !activeApproval) return null;

  if (!hasAnySegment && contextControl) {
    return (
      <div className="shrink-0 px-5 pt-1 sm:px-8">
        <div className="atris-chat-composer-column flex justify-end">
          {contextControl}
        </div>
      </div>
    );
  }

  const changedTitle = changedFiles.length
    ? [
        t('Review files'),
        ...changedFiles.slice(0, 5).map((file) => file.path),
        ...(changedFiles.length > 5 ? [`+${changedFiles.length - 5}`] : []),
      ].join('\n')
    : t('Review files');

  const toggleActivity = () => setOpenDrawer((current) => (current === 'activity' ? null : 'activity'));

  return (
    <div data-manual-status-dock className="shrink-0 px-5 pt-1 sm:px-8">
      <div className="atris-chat-composer-column">
        {activeApproval && (() => {
          const typeLabel =
            activeApproval.approvalType === 'command_execution'
              ? t('Command')
              : activeApproval.approvalType === 'file_change'
                ? t('File change')
                : activeApproval.approvalType === 'mcp_tool'
                  ? activeApproval.toolName || t('MCP tool')
                  : null;
          const summaryText = activeApproval.summary === 'Run shell command'
            ? t('Run shell command')
            : activeApproval.summary === 'Modify workspace file'
              ? t('Modify workspace file')
              : activeApproval.summary;
          return (
            <div
              role="region"
              aria-label={t('Subagent approval required')}
              data-worker-approval-card
              className="mb-2 rounded-xl border border-primary/30 bg-primary/5 px-3.5 py-2.5 text-xs"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <ShieldAlert aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="font-semibold text-foreground">
                        {t('{name} needs your approval', { name: approvalWorkerName || t('Subagent') })}
                      </p>
                      {typeLabel && (
                        <span className="rounded-md border border-border/70 bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {typeLabel}
                        </span>
                      )}
                    </div>
                    {summaryText && summaryText !== activeApproval.command && (
                      <p className="break-words text-muted-foreground">{summaryText}</p>
                    )}
                    {activeApproval.command && (
                      <div className="flex items-start gap-1.5 rounded-lg border border-border/70 bg-background/85 px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                        <Terminal aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <code className="max-h-24 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-all">
                          {activeApproval.command}
                        </code>
                      </div>
                    )}
                    {activeApproval.path && (
                      <div className="flex items-center gap-1.5 rounded-lg border border-border/70 bg-background/70 px-2.5 py-1 font-mono text-[11px] text-muted-foreground">
                        <FileCode aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                        <span className="min-w-0 truncate" title={activeApproval.path}>
                          {activeApproval.path}
                        </span>
                      </div>
                    )}
                    {approvalError && <p role="alert" className="text-[11px] text-destructive">{approvalError}</p>}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={approvalBusyId === activeApproval.approvalId}
                    onClick={() => void decideWorkerApproval(activeApproval, 'rejected')}
                    className="h-7 px-2.5 text-xs"
                  >
                    {t('Deny')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={approvalBusyId === activeApproval.approvalId}
                    onClick={() => void decideWorkerApproval(activeApproval, 'approved')}
                    className="h-7 px-2.5 text-xs"
                  >
                    {t('Approve')}
                  </Button>
                </div>
              </div>
            </div>
          );
        })()}
        {hasActivity && (
          <TurnProcessView
            key={`drawer:${turnKey}`}
            pinned="manual"
            steps={steps}
            swarm={swarm}
            settled={settled}
            onOpenSubagent={onOpenSubagent}
            dockControl={{
              part: 'drawer',
              open: openDrawer === 'activity',
              onToggle: toggleActivity,
              panelId: activityPanelId,
            }}
          />
        )}

        {hasTasks && openDrawer === 'tasks' && (
          <div
            id={tasksPanelId}
            role="region"
            aria-label={t('Background terminals')}
            className="mb-1.5 max-h-[min(18rem,40vh)] w-full overflow-y-auto overscroll-contain rounded-xl border border-border bg-card p-2.5 text-foreground shadow-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-xs">
                <Terminal aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                <span className="truncate font-medium text-foreground">{t('Background terminals')}</span>
                <span className="rounded-md bg-muted/80 px-1.5 py-px text-[11px] font-medium tabular-nums text-muted-foreground">
                  {visibleTasks.length}
                </span>
              </div>
              {visibleTasks.length > 1 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={stoppingAllTasks}
                  onClick={() => void handleStopAllTasks()}
                  className="h-6 gap-1.5 rounded-md border border-rose-500/20 bg-rose-500/[0.07] px-2 text-[11px] font-medium text-rose-600 transition-colors hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300"
                >
                  {stoppingAllTasks ? (
                    <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                  ) : (
                    <Power className="h-3 w-3" />
                  )}
                  {t('Stop all')}
                </Button>
              )}
            </div>

            {taskError && (
              <p role="alert" className="mt-1.5 truncate text-[11px] text-destructive">
                {taskError}
              </p>
            )}

            <div className="mt-2 space-y-1.5">
              {visibleTasks.map((task) => {
                const elapsed = formatElapsed(task.startedAt, nowMs);
                const stopping = stoppingTaskId === task.id || stoppingAllTasks;
                const logExpanded = expandedLogTaskIds.has(task.id);
                return (
                  <div
                    key={task.id}
                    className="rounded-lg border border-border/70 bg-muted/20 px-2.5 py-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 animate-pulse motion-reduce:animate-none"
                          />
                          <code
                            title={task.summary ? `${task.summary}\n${task.command}` : task.command}
                            className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground"
                          >
                            {task.command}
                          </code>
                          {task.isDaemon && (
                            <span className="shrink-0 rounded border border-border/70 bg-background/70 px-1 py-px text-[10px] font-medium text-muted-foreground">
                              {t('Daemon')}
                            </span>
                          )}
                          {elapsed && (
                            <span className="shrink-0 tabular-nums text-[10px] text-muted-foreground">
                              {elapsed}
                            </span>
                          )}
                        </div>
                        {(Boolean(task.urls?.length) || Boolean(task.logTail)) && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {task.urls?.map((url) => (
                              <button
                                key={url}
                                type="button"
                                onClick={() => useBrowserStore.getState().open(url)}
                                className="inline-flex h-5 max-w-full items-center gap-1 rounded-md border border-border/70 bg-background/80 px-1.5 text-[10px] font-medium text-foreground transition-colors hover:border-primary/40 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <span className="truncate">{formatShortUrl(url)}</span>
                                <ExternalLink aria-hidden="true" className="h-2.5 w-2.5 shrink-0 opacity-75" />
                              </button>
                            ))}
                            {task.logTail && (
                              <button
                                type="button"
                                aria-expanded={logExpanded}
                                onClick={() => toggleTaskLog(task.id)}
                                className="inline-flex h-5 items-center rounded-md border border-border/60 bg-background/50 px-1.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                {logExpanded ? t('Hide logs') : t('Logs')}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        disabled={stopping}
                        title={t('Stop')}
                        aria-label={`${t('Stop')} ${task.command}`}
                        onClick={() => void handleStopTask(task)}
                        className="h-6 w-6 shrink-0 rounded-md border border-rose-500/20 bg-rose-500/[0.07] text-rose-600 transition-colors hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300"
                      >
                        {stopping ? (
                          <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                        ) : (
                          <Power className="h-3 w-3" />
                        )}
                      </Button>
                    </div>
                    {logExpanded && task.logTail && (
                      <pre className="mt-2 max-h-24 overflow-y-auto overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border/60 bg-background/85 px-2 py-1.5 font-mono text-[10px] leading-relaxed text-muted-foreground">
                        {task.logTail}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {hasSwarm && swarm && (
          <ManualSwarmPanel
            key={`drawer:${agentId}`}
            triggerLabel="Swarm"
            dropdownPlacement="top"
            dockMode="drawer"
            open={openDrawer === 'swarm'}
            onOpenChange={(next) => setOpenDrawer(next ? 'swarm' : null)}
            panelId={swarmPanelId}
            agentId={agentId}
            swarm={swarm}
            onRefreshSnapshot={onRefreshSnapshot}
            onOpenOverview={onOpenSwarmOverview}
            onOpenBoard={onOpenSwarmBoard}
            onInspectWorker={onOpenSubagent}
          />
        )}

        <div
          role="toolbar"
          aria-label={t('Session status bar')}
          className="flex min-h-9 w-full flex-wrap items-center gap-1 rounded-xl border border-border/75 bg-card/65 px-1.5 py-1 text-xs sm:flex-nowrap"
        >
          {hasActivity && (
            <TurnProcessView
              key={`trigger:${turnKey}`}
              pinned="manual"
              steps={steps}
              swarm={swarm}
              settled={settled}
              onOpenSubagent={onOpenSubagent}
              dockControl={{
                part: 'trigger',
                open: openDrawer === 'activity',
                onToggle: toggleActivity,
                panelId: activityPanelId,
              }}
            />
          )}

          {hasTasks && (
            <>
              {hasActivity && <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border/60 sm:inline-block" />}
              <button
                type="button"
                data-tasks-trigger
                aria-expanded={openDrawer === 'tasks'}
                aria-controls={tasksPanelId}
                onClick={() => setOpenDrawer((current) => (current === 'tasks' ? null : 'tasks'))}
                className={`flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  openDrawer === 'tasks'
                    ? 'bg-accent/80 text-foreground'
                    : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                }`}
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 animate-pulse motion-reduce:animate-none"
                />
                <Terminal aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                <span className="shrink-0 font-medium text-foreground">{t('Terminal')}</span>
                <span className="tabular-nums text-muted-foreground">· {visibleTasks.length}</span>
                <ChevronUp
                  aria-hidden="true"
                  className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${
                    openDrawer === 'tasks' ? 'rotate-180' : ''
                  }`}
                />
              </button>
            </>
          )}

          {hasSwarm && swarm && (
            <>
              {(hasActivity || hasTasks) && <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border/60 sm:inline-block" />}
              <ManualSwarmPanel
                key={`trigger:${agentId}`}
                triggerLabel="Swarm"
                dropdownPlacement="top"
                dockMode="trigger"
                dockExpand={!hasActivity && !hasTasks}
                open={openDrawer === 'swarm'}
                onOpenChange={(next) => setOpenDrawer(next ? 'swarm' : null)}
                panelId={swarmPanelId}
                agentId={agentId}
                swarm={swarm}
                onRefreshSnapshot={onRefreshSnapshot}
                onOpenOverview={onOpenSwarmOverview}
                onOpenBoard={onOpenSwarmBoard}
                onInspectWorker={onOpenSubagent}
              />
            </>
          )}

          {hasChanges && (
            <>
              {(hasActivity || hasTasks || hasSwarm) && (
                <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border/60 sm:inline-block" />
              )}
              <button
                type="button"
                data-changed-files-dock-trigger
                title={changedTitle}
                aria-label={`${t('Changed files')} ${changedFiles.length} — ${t('Review files')}`}
                onClick={() => useRightDockStore.setState({ open: true, activeTab: 'changes' })}
                className="flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <FileDiff aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-primary" />
                <span className="font-medium text-foreground">{t('Changed files')}</span>
                <span className="rounded-md bg-muted/80 px-1.5 py-px text-[11px] font-medium tabular-nums text-foreground">
                  {changedFiles.length}
                </span>
                {changesSnapshot?.quality === 'failed' && (
                  <span className="hidden text-[11px] text-destructive md:inline">{t('Verification failed')}</span>
                )}
                <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 opacity-75" />
              </button>
              {!hasActivity && !hasTasks && !hasSwarm && <span aria-hidden="true" className="hidden flex-1 sm:block" />}
            </>
          )}

          {contextControl && (
            <>
              <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border/60 sm:inline-block" />
              <div className="ml-auto shrink-0 sm:ml-0">{contextControl}</div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

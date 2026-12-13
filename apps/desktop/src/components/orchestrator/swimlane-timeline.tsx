import { GitBranch } from 'lucide-react';
import { RuntimeBrandIcon } from '@/components/runtime/runtime-brand-icon';
import {
  formatDurationMs,
  resolveRuntimeType,
  resolveTaskVisualState,
  shortModelLabel,
  type NodeVisualStatus,
} from '@/components/orchestrator/schematic-nodes';
import {
  findAgentForTask,
  selectActivePlanTasks,
  useOrchestrationGraphStore,
  type GraphAttempt,
  type MissionGraphSnapshot,
} from '@/stores/orchestration-graph-store';
import { cn } from '@/lib/utils';
import { useI18n } from '@/stores/language-store';

interface SwimlaneTimelineProps {
  snapshot: MissionGraphSnapshot;
  selectedNodeId: string | null;
  onSelectScope: (scope: { taskId: string | null; agentId: string | null }) => void;
}

const BAR_COLORS: Record<NodeVisualStatus, string> = {
  idle: 'bg-muted-foreground/35 border-muted-foreground/40',
  running: 'bg-primary/80 border-primary animate-pulse',
  waiting_approval: 'bg-amber-500/80 border-amber-500',
  revising: 'bg-purple-500/80 border-purple-500',
  env_blocked: 'bg-orange-500/80 border-orange-500',
  completed: 'bg-emerald-500/75 border-emerald-500',
  failed: 'bg-destructive/80 border-destructive',
};

const DONE_TASK_STATUSES = new Set(['done', 'completed', 'verified', 'applied']);

function resolveAttemptSegmentStatus(
  attempt: GraphAttempt,
  isLatest: boolean,
  taskVisualStatus: NodeVisualStatus,
): NodeVisualStatus {
  if (isLatest) return taskVisualStatus;
  const status = (attempt.status || '').toLowerCase();
  if (status === 'running' || status === 'in_progress') return 'running';
  if (status === 'completed' || status === 'done') return 'completed';
  if (status === 'failed' || status === 'error' || status === 'cancelled') return 'failed';
  return 'idle';
}

export function SwimlaneTimeline({
  snapshot,
  selectedNodeId,
  onSelectScope,
}: SwimlaneTimelineProps) {
  const { t } = useI18n();
  const { agents, attempts, approvals, dependencies } = snapshot;
  const outcomeByTaskId = useOrchestrationGraphStore((s) => s.outcomeByTaskId);
  const tasks = selectActivePlanTasks(snapshot);

  if (tasks.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">
        {t('No delegated worker tracks yet.')}
      </div>
    );
  }

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const timestamps: number[] = [];
  for (const task of tasks) {
    const tCreated = Date.parse(task.createdAt);
    if (!Number.isNaN(tCreated)) timestamps.push(tCreated);
    if (task.completedAt) {
      const tEnd = Date.parse(task.completedAt);
      if (!Number.isNaN(tEnd)) timestamps.push(tEnd);
    }
  }
  for (const attempt of attempts) {
    const aStart = Date.parse(attempt.startedAt);
    if (!Number.isNaN(aStart)) timestamps.push(aStart);
    if (attempt.completedAt) {
      const aEnd = Date.parse(attempt.completedAt);
      if (!Number.isNaN(aEnd)) timestamps.push(aEnd);
    }
  }

  const minTime = timestamps.length > 0 ? Math.min(...timestamps) : Date.now() - 10_000;
  const maxTime = Math.max(
    minTime + 1_000,
    timestamps.length > 0 ? Math.max(...timestamps, Date.now()) : Date.now(),
  );
  const totalSpan = maxTime - minTime;

  return (
    <div className="h-full overflow-y-auto p-4 space-y-2">
      <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground pb-1 border-b border-border/60">
        <span>{t('Worker / Worktree Track')}</span>
        <span>{t('Wall-Clock Execution')}</span>
      </div>

      {tasks.map((task) => {
        const agent = findAgentForTask(agents, task.id, task.assignedAgentId);
        const taskAttempts = attempts
          .filter((a) => a.taskId === task.id)
          .sort((a, b) => a.attemptNumber - b.attemptNumber);
        const latestAttempt = taskAttempts[taskAttempts.length - 1];
        const pendingApproval = approvals.find(
          (ap) => ap.taskId === task.id && ap.status === 'pending',
        );
        const outcome = outcomeByTaskId[task.id] || snapshot.taskOutcomes?.[task.id];
        const visualStatus = resolveTaskVisualState(task, agent, pendingApproval, latestAttempt, outcome);

        const upstreamIds = new Set<string>([
          ...(Array.isArray(task.dependsOn) ? task.dependsOn : []),
          ...dependencies.filter((d) => d.taskId === task.id).map((d) => d.dependsOnTaskId),
        ]);
        const hasUnmetDependency = Array.from(upstreamIds).some((depId) => {
          const depTask = taskById.get(depId);
          return depTask && !DONE_TASK_STATUSES.has((depTask.status || '').toLowerCase());
        });

        const waitStateLabel =
          visualStatus === 'waiting_approval'
            ? t('Awaiting approval')
            : visualStatus === 'env_blocked'
              ? t('Env blocked')
              : visualStatus === 'revising'
                ? t('Revising')
                : visualStatus === 'idle' && hasUnmetDependency
                  ? t('Waiting for dependency')
                  : null;

        const modelName =
          (task.routePreference?.modelDisplayName as string | undefined) ||
          latestAttempt?.routeRuntimeModelId ||
          latestAttempt?.routeModelCatalogId ||
          agent?.modelProfileId ||
          'Auto';
        const runtimeType = resolveRuntimeType(
          latestAttempt?.routeAdapterId || agent?.runtimeAdapterId,
          modelName,
        );

        const isSelected = selectedNodeId === task.id;

        const fallbackStartMs = Date.parse(agent?.startedAt || task.createdAt);
        const fallbackEndMs = agent?.completedAt || task.completedAt
          ? Date.parse((agent?.completedAt || task.completedAt)!)
          : maxTime;
        const safeFallbackStart = Number.isNaN(fallbackStartMs) ? minTime : Math.max(minTime, fallbackStartMs);
        const safeFallbackEnd = Number.isNaN(fallbackEndMs) ? maxTime : Math.max(safeFallbackStart + 200, fallbackEndMs);
        const fallbackLeftPct = Math.min(92, Math.max(0, ((safeFallbackStart - minTime) / totalSpan) * 100));
        const fallbackWidthPct = Math.max(6, Math.min(100 - fallbackLeftPct, ((safeFallbackEnd - safeFallbackStart) / totalSpan) * 100));
        const fallbackDuration = formatDurationMs(
          agent?.startedAt || task.createdAt,
          agent?.completedAt || task.completedAt,
        );

        return (
          <button
            key={task.id}
            type="button"
            onClick={() => onSelectScope({ taskId: task.id, agentId: agent?.id || task.assignedAgentId })}
            className={cn(
              'flex w-full items-center gap-3 rounded-lg border bg-card px-3 py-2 text-left transition-colors hover:bg-accent/50',
              isSelected ? 'border-primary ring-1 ring-primary/40' : 'border-border/80',
            )}
          >
            <div className="w-48 shrink-0 min-w-0">
              <div className="flex items-center gap-1.5">
                <RuntimeBrandIcon runtimeId={runtimeType} className="h-3.5 w-3.5 shrink-0 text-primary" />
                <span className="truncate text-xs font-medium text-foreground">
                  {agent?.displayName || task.title}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                <span className="truncate">{shortModelLabel(modelName)}</span>
                {taskAttempts.length > 1 && (
                  <span className="rounded bg-muted px-1 text-[9px] font-medium">
                    {t('{count} attempts', { count: taskAttempts.length })}
                  </span>
                )}
                {(task.worktreeId || agent?.worktreeId) && (
                  <span className="inline-flex items-center gap-0.5 rounded bg-secondary px-1 py-0.2 text-[9px] text-secondary-foreground">
                    <GitBranch className="h-2.5 w-2.5" /> wt
                  </span>
                )}
              </div>
              {waitStateLabel && (
                <div
                  className={cn(
                    'mt-0.5 truncate text-[10px] font-medium',
                    visualStatus === 'waiting_approval'
                      ? 'text-amber-600 dark:text-amber-400'
                      : visualStatus === 'env_blocked'
                        ? 'text-orange-600 dark:text-orange-400'
                        : visualStatus === 'revising'
                          ? 'text-purple-600 dark:text-purple-400'
                          : 'text-muted-foreground',
                  )}
                >
                  {waitStateLabel}
                </div>
              )}
            </div>

            <div className="relative h-6 flex-1 rounded-md bg-muted/60 overflow-hidden border border-border/50">
              {taskAttempts.length === 0 ? (
                <div
                  style={{ left: `${fallbackLeftPct}%`, width: `${fallbackWidthPct}%` }}
                  className={cn(
                    'absolute top-1 bottom-1 rounded border transition-all flex items-center px-1.5 text-[10px] font-medium text-white',
                    BAR_COLORS[visualStatus],
                  )}
                >
                  <span className="truncate">
                    {waitStateLabel || fallbackDuration || t(visualStatus.replace(/_/g, ' '))}
                  </span>
                </div>
              ) : (
                taskAttempts.map((attempt, idx) => {
                  const isLatest = idx === taskAttempts.length - 1;
                  const segStatus = resolveAttemptSegmentStatus(attempt, isLatest, visualStatus);
                  const aStart = Date.parse(attempt.startedAt || task.createdAt);
                  const aEnd = attempt.completedAt
                    ? Date.parse(attempt.completedAt)
                    : isLatest && (agent?.completedAt || task.completedAt)
                      ? Date.parse((agent?.completedAt || task.completedAt)!)
                      : maxTime;
                  const safeStart = Number.isNaN(aStart) ? minTime : Math.max(minTime, aStart);
                  const safeEnd = Number.isNaN(aEnd) ? maxTime : Math.max(safeStart + 200, aEnd);
                  const leftPct = Math.min(95, Math.max(0, ((safeStart - minTime) / totalSpan) * 100));
                  const widthPct = Math.max(4, Math.min(100 - leftPct, ((safeEnd - safeStart) / totalSpan) * 100));
                  const attemptDuration = formatDurationMs(attempt.startedAt, attempt.completedAt);
                  const segLabel =
                    isLatest && waitStateLabel
                      ? `#${attempt.attemptNumber} · ${waitStateLabel}`
                      : attemptDuration
                        ? `#${attempt.attemptNumber} · ${attemptDuration}`
                        : `#${attempt.attemptNumber}`;
                  return (
                    <div
                      key={attempt.id}
                      style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                      title={[
                        t('Attempt #{number}', { number: attempt.attemptNumber }),
                        t(attempt.status),
                        attemptDuration,
                        attempt.error,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                      className={cn(
                        'absolute top-1 bottom-1 rounded border transition-all flex items-center px-1 text-[10px] font-medium text-white',
                        BAR_COLORS[segStatus],
                      )}
                    >
                      <span className="truncate">{segLabel}</span>
                    </div>
                  );
                })
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
}

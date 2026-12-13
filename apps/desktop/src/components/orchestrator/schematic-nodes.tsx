import { useState, type MouseEvent } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { formatRuntimeCliLabel, type RuntimeType } from '@atris-agent-code/domain';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Cpu,
  Unplug,
  GitBranch,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { RuntimeBrandIcon } from '@/components/runtime/runtime-brand-icon';
import { useAccountStore, type DiscoveredModel } from '@/stores/account-store';
import {
  useOrchestrationGraphStore,
  type GraphAgent,
  type GraphApproval,
  type GraphAttempt,
  type GraphSupervisorDecision,
  type GraphTaskNode,
  type GraphTaskOutcome,
} from '@/stores/orchestration-graph-store';
import { cn } from '@/lib/utils';
import { useI18n } from '@/stores/language-store';

export type NodeVisualStatus =
  | 'idle'
  | 'running'
  | 'waiting_approval'
  | 'revising'
  | 'env_blocked'
  | 'completed'
  | 'failed';

export function resolveTaskVisualState(
  task: GraphTaskNode,
  agent: GraphAgent | undefined,
  pendingApproval: GraphApproval | undefined,
  latestAttempt?: GraphAttempt,
  outcome?: GraphTaskOutcome,
): NodeVisualStatus {
  if (pendingApproval && pendingApproval.status === 'pending') return 'waiting_approval';
  const taskStatus = (task.status || '').toLowerCase();
  const attemptStatus = (latestAttempt?.status || '').toLowerCase();
  const agentStatus = (agent?.status || '').toLowerCase();

  if (taskStatus === 'done' || taskStatus === 'completed' || taskStatus === 'verified' || taskStatus === 'applied') {
    return 'completed';
  }
  if (taskStatus === 'running' || taskStatus === 'claimed' || taskStatus === 'in_progress') {
    return 'running';
  }
  if (taskStatus === 'revision_requested' || taskStatus === 'revising') {
    return 'revising';
  }
  if (attemptStatus === 'running' || attemptStatus === 'in_progress') {
    return 'running';
  }
  if (outcome?.verdict === 'blocked_by_env' || taskStatus === 'env_blocked') {
    return 'env_blocked';
  }
  if (taskStatus === 'failed' || taskStatus === 'rejected' || taskStatus === 'cancelled') {
    return 'failed';
  }
  if (attemptStatus === 'completed' || attemptStatus === 'done') {
    return 'completed';
  }

  const s = agentStatus || taskStatus;
  if (s === 'running' || s === 'claimed' || s === 'in_progress') return 'running';
  if (s === 'waiting' || s === 'waiting_for_approval') return 'waiting_approval';
  if (s === 'revision_requested' || s === 'revising') return 'revising';
  if (s === 'env_blocked') return 'env_blocked';
  if (s === 'done' || s === 'completed') return 'completed';
  if (s === 'failed' || s === 'rejected' || s === 'cancelled') return 'failed';
  return 'idle';
}

const KNOWN_ADAPTER_RUNTIMES = new Set<RuntimeType>([
  'codex',
  'claude_code',
  'antigravity',
  'opencode',
  'openai_compatible',
]);

export function resolveRuntimeType(
  runtimeAdapterId?: string | null,
  modelId?: string | null,
): RuntimeType {
  const adapter = (runtimeAdapterId || '').trim().toLowerCase();
  if (KNOWN_ADAPTER_RUNTIMES.has(adapter as RuntimeType)) {
    return adapter as RuntimeType;
  }
  const raw = `${adapter} ${modelId || ''}`.toLowerCase();
  if (raw.includes('claude')) return 'claude_code';
  if (raw.includes('antigravity') || raw.includes('agy') || raw.includes('gemini')) return 'antigravity';
  if (raw.includes('opencode')) return 'opencode';
  if (
    raw.includes('openai_compatible') ||
    raw.includes('ollama') ||
    raw.includes('lmstudio') ||
    raw.includes('local')
  ) {
    return 'openai_compatible';
  }
  return 'codex';
}

export function shortModelLabel(raw?: string | null): string {
  if (!raw) return 'Auto';
  const cleaned = raw.split('/').pop() || raw;
  return cleaned.length > 22 ? `${cleaned.slice(0, 20)}…` : cleaned;
}

export function formatDurationMs(startedAt?: string | null, completedAt?: string | null): string | null {
  if (!startedAt) return null;
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return null;
  const end = completedAt ? Date.parse(completedAt) : Date.now();
  const diffSec = Math.max(0, Math.round((end - start) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${mins}m ${secs}s`;
}

export function roleToTier(role?: string | null, sandboxTier?: string | null): 'inspect' | 'implement' | 'verify' {
  if (sandboxTier === 'inspect' || sandboxTier === 'implement' || sandboxTier === 'verify') {
    return sandboxTier;
  }
  if (role === 'builder') return 'implement';
  if (role === 'reviewer' || role === 'qa') return 'verify';
  return 'inspect';
}

const TIER_BADGE_CLASSES: Record<'inspect' | 'implement' | 'verify', string> = {
  inspect: 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/25',
  implement: 'bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-500/25',
  verify: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25',
};

const STATUS_RING_CLASSES: Record<NodeVisualStatus, string> = {
  idle: 'border-border hover:border-primary/40',
  running: 'border-primary/70 ring-2 ring-primary/25',
  waiting_approval: 'border-amber-500/80 ring-2 ring-amber-500/30',
  revising: 'border-purple-500/75 ring-1 ring-purple-500/30',
  env_blocked: 'border-orange-500/75 ring-1 ring-orange-500/30',
  completed: 'border-emerald-500/50',
  failed: 'border-destructive/70 ring-1 ring-destructive/30',
};

export interface OrchestratorRootNodeData extends Record<string, unknown> {
  missionId: string;
  title: string;
  status: string;
  taskCount: number;
  activeCount: number;
  selected: boolean;
  latestDecision?: GraphSupervisorDecision;
}

export type OrchestratorRootFlowNode = Node<OrchestratorRootNodeData, 'orchestratorRoot'>;

export function OrchestratorRootNode({ data }: NodeProps<OrchestratorRootFlowNode>) {
  const { t } = useI18n();
  const isActive = ['running', 'planning', 'starting', 'verifying', 'revising'].includes(data.status);
  const orchestratorThought = useOrchestrationGraphStore(
    (s) => s.orchestratorThoughtByMission[data.missionId],
  );
  const snapshotDecisions = useOrchestrationGraphStore(
    (s) => s.snapshotsByMission[data.missionId]?.decisions,
  );
  const latestDecision = data.latestDecision || snapshotDecisions?.[snapshotDecisions.length - 1];
  const rootSnippet = latestDecision?.summary || orchestratorThought;
  const rootSnippetTag = latestDecision?.summary
    ? latestDecision.kind.replace(/_/g, ' ')
    : orchestratorThought
      ? 'thinking'
      : null;

  return (
    <div
      className={cn(
        'w-[248px] rounded-xl border bg-card px-3.5 py-3 text-card-foreground shadow-sm transition-all',
        data.selected
          ? 'border-primary ring-2 ring-primary/30 shadow-md'
          : 'border-border hover:border-primary/50',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
            <Sparkles className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {t('Orchestrator')}
            </div>
            <div className="truncate text-xs font-semibold text-foreground">
              {data.title || t('Mission Lead')}
            </div>
          </div>
        </div>
        <span
          className={cn(
            'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium capitalize border',
            isActive
              ? 'border-primary/30 bg-primary/10 text-primary'
              : data.status === 'completed'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                : data.status === 'failed'
                  ? 'border-destructive/30 bg-destructive/10 text-destructive'
                  : 'border-border bg-muted text-muted-foreground',
          )}
        >
          {isActive && <span className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />}
          {t(data.status.replace(/_/g, ' '))}
        </span>
      </div>

      {rootSnippet && (
        <div
          className="mt-2 rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-[10px] leading-snug text-muted-foreground"
          title={rootSnippet}
        >
          {rootSnippetTag && (
            <span className="mr-1 font-semibold uppercase tracking-wide text-primary/90">
              [{t(rootSnippetTag)}]
            </span>
          )}
          <span className="line-clamp-2">{rootSnippet}</span>
        </div>
      )}

      <div className="mt-2.5 flex items-center justify-between text-[11px] text-muted-foreground border-t border-border/60 pt-2">
        <span>
          {data.taskCount === 1
            ? t('{count} delegated task', { count: data.taskCount })
            : t('{count} delegated tasks', { count: data.taskCount })}
        </span>
        {data.activeCount > 0 && (
          <span className="font-medium text-primary">{t('{count} active', { count: data.activeCount })}</span>
        )}
      </div>

      <Handle
        type="source"
        position={Position.Right}
        className="!h-2.5 !w-2.5 !border-2 !border-background !bg-primary"
      />
    </div>
  );
}

export interface AgentTaskNodeData extends Record<string, unknown> {
  missionId: string;
  task: GraphTaskNode;
  agent?: GraphAgent;
  latestAttempt?: GraphAttempt;
  pendingApproval?: GraphApproval;
  outcome?: GraphTaskOutcome;
  selected: boolean;
}

export type AgentTaskFlowNode = Node<AgentTaskNodeData, 'agentTask'>;

function StatusIndicator({ status }: { status: NodeVisualStatus }) {
  switch (status) {
    case 'running':
      return <Loader2 className="h-3.5 w-3.5 animate-spin text-primary shrink-0" />;
    case 'waiting_approval':
      return <AlertTriangle className="h-3.5 w-3.5 text-amber-500 animate-pulse shrink-0" />;
    case 'revising':
      return <RotateCcw className="h-3.5 w-3.5 text-purple-500 shrink-0" />;
    case 'env_blocked':
      return <AlertTriangle className="h-3.5 w-3.5 text-orange-500 shrink-0" />;
    case 'completed':
      return <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0" />;
    case 'failed':
      return <XCircle className="h-3.5 w-3.5 text-destructive shrink-0" />;
    default:
      return <Clock className="h-3.5 w-3.5 text-muted-foreground shrink-0" />;
  }
}

export function AgentTaskNode({ data }: NodeProps<AgentTaskFlowNode>) {
  const { t } = useI18n();
  const { missionId, task, agent, latestAttempt, pendingApproval, outcome: propOutcome, selected } = data;
  const [routeOpen, setRouteOpen] = useState(false);
  const [savingRoute, setSavingRoute] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [pendingCatalogId, setPendingCatalogId] = useState<string>('');
  const [pendingReasoning, setPendingReasoning] = useState<string | undefined>(undefined);

  const discoveredModels = useAccountStore((s) => s.discoveredModels);
  const updateTaskRoute = useOrchestrationGraphStore((s) => s.updateTaskRoute);
  const storeOutcome = useOrchestrationGraphStore((s) => s.outcomeByTaskId[task.id]);
  const outcome = propOutcome || storeOutcome;

  const visualStatus = resolveTaskVisualState(task, agent, pendingApproval, latestAttempt, outcome);
  const tier = roleToTier(agent?.role || task.assignedRole, agent?.sandboxTier);
  const displayName =
    agent?.displayName ||
    task.title ||
    (task.assignedRole ? t('{role} worker', { role: task.assignedRole }) : t('Worker Task'));

  const external = (latestAttempt?.routeAdapterId || agent?.runtimeAdapterId) === 'external_mcp';
  const hasPendingRouteSwap =
    task.routePreference?.selectionMode === 'fixed' &&
    Boolean(task.routePreference?.modelCatalogId) &&
    task.routePreference?.modelCatalogId !== latestAttempt?.routeModelCatalogId;
  const swappedAdapterHint = hasPendingRouteSwap
    ? String(task.routePreference?.modelCatalogId).split(':')[0]
    : undefined;

  const routeModelName = external
    ? 'External MCP'
    : (hasPendingRouteSwap ? (task.routePreference?.modelDisplayName as string | undefined) : undefined) ||
      latestAttempt?.routeRuntimeModelId ||
      (task.routePreference?.modelDisplayName as string | undefined) ||
      latestAttempt?.routeModelCatalogId ||
      (task.routePreference?.modelCatalogId as string | undefined) ||
      agent?.modelProfileId ||
      'Auto';

  const runtimeType = resolveRuntimeType(
    swappedAdapterHint || latestAttempt?.routeAdapterId || agent?.runtimeAdapterId,
    routeModelName,
  );
  const cliLabel = external ? 'MCP' : formatRuntimeCliLabel(runtimeType);
  const reasoningLevel =
    (hasPendingRouteSwap ? (task.routePreference?.reasoningLevel as string | undefined) : undefined) ||
    latestAttempt?.routeReasoningLevel ||
    (task.routePreference?.reasoningLevel as string | undefined) ||
    agent?.reasoningLevel ||
    undefined;

  const canSwapRoute = !external && ['planned', 'ready', 'failed'].includes(task.status);
  const roleKey = task.assignedRole?.trim().toLowerCase();
  const availableModels = discoveredModels.filter((m) => {
    if (!m.available) return false;
    const roles = (m as DiscoveredModel & { supportedRoles?: string[] }).supportedRoles || m.suitableRoles;
    if (!roleKey || !roles || roles.length === 0) return true;
    return roles.some((r) => r.toLowerCase() === roleKey);
  });

  const isIsolatedWorktree = Boolean(
    task.worktreeId ||
      agent?.worktreeId ||
      latestAttempt?.worktreePath ||
      agent?.workspaceMode === 'worktree',
  );
  const durationLabel = formatDurationMs(
    latestAttempt?.startedAt || agent?.startedAt,
    latestAttempt?.completedAt || agent?.completedAt,
  );
  const taskStatusLower = (task.status || '').toLowerCase();
  const attemptStatusLower = (latestAttempt?.status || '').toLowerCase();
  const isCompletedOrActive =
    taskStatusLower === 'completed' ||
    taskStatusLower === 'done' ||
    taskStatusLower === 'verified' ||
    taskStatusLower === 'applied' ||
    taskStatusLower === 'running' ||
    taskStatusLower === 'claimed' ||
    taskStatusLower === 'in_progress' ||
    attemptStatusLower === 'completed' ||
    attemptStatusLower === 'done' ||
    attemptStatusLower === 'running' ||
    attemptStatusLower === 'in_progress';
  const agentIsStaleFailure =
    isCompletedOrActive &&
    (agent?.status === 'failed' ||
      agent?.status === 'cancelled' ||
      Boolean(latestAttempt?.agentInstanceId && agent?.id && agent.id !== latestAttempt.agentInstanceId));
  const safeAgentMessage = agentIsStaleFailure ? undefined : agent?.statusMessage;
  const safeAttemptError = isCompletedOrActive ? undefined : latestAttempt?.error;

  const activityLine =
    safeAgentMessage ||
    (visualStatus === 'env_blocked' ? outcome?.summary : undefined) ||
    (isCompletedOrActive ? latestAttempt?.resultSummary : undefined) ||
    safeAttemptError ||
    task.description ||
    task.title;

  const currentModelCatalogId =
    (task.routePreference?.modelCatalogId as string | undefined) ||
    latestAttempt?.routeModelCatalogId ||
    agent?.modelCatalogId ||
    '';

  const selectedModel =
    availableModels.find((m) => m.catalogId === pendingCatalogId) ||
    availableModels.find((m) => m.catalogId === currentModelCatalogId) ||
    availableModels[0];

  const effectiveReasoning = selectedModel?.supportedReasoning?.length
    ? (pendingReasoning && selectedModel.supportedReasoning.includes(pendingReasoning as DiscoveredModel['supportedReasoning'][number])
        ? pendingReasoning
        : selectedModel.defaultReasoning || selectedModel.supportedReasoning[0])
    : undefined;

  const handleToggleRouteMenu = (event: MouseEvent) => {
    event.stopPropagation();
    if (!canSwapRoute) return;
    setRouteError(null);
    setRouteOpen((prev) => {
      const next = !prev;
      if (next) {
        const initialModel =
          availableModels.find((m) => m.catalogId === currentModelCatalogId) || availableModels[0];
        setPendingCatalogId(initialModel?.catalogId || '');
        const candidateReasoning = reasoningLevel || initialModel?.defaultReasoning;
        setPendingReasoning(
          initialModel?.supportedReasoning?.length
            ? (candidateReasoning && initialModel.supportedReasoning.includes(candidateReasoning as DiscoveredModel['supportedReasoning'][number])
                ? candidateReasoning
                : initialModel.defaultReasoning || initialModel.supportedReasoning[0])
            : undefined,
        );
      }
      return next;
    });
  };

  const handlePickModel = (event: MouseEvent, model: DiscoveredModel) => {
    event.stopPropagation();
    setPendingCatalogId(model.catalogId);
    setRouteError(null);
    if (model.supportedReasoning?.length) {
      const current = pendingReasoning || reasoningLevel;
      setPendingReasoning(
        current && model.supportedReasoning.includes(current as DiscoveredModel['supportedReasoning'][number])
          ? current
          : model.defaultReasoning || model.supportedReasoning[0],
      );
    } else {
      setPendingReasoning(undefined);
    }
  };

  const handleApplyRoute = async (event: MouseEvent) => {
    event.stopPropagation();
    if (!selectedModel || savingRoute) return;
    setSavingRoute(true);
    setRouteError(null);
    try {
      await updateTaskRoute(missionId, task.id, {
        modelCatalogId: selectedModel.catalogId,
        ...(effectiveReasoning ? { reasoningLevel: effectiveReasoning } : {}),
        accountProfileId: selectedModel.accountProfileId,
      });
      setRouteOpen(false);
    } catch (err) {
      setRouteError(err instanceof Error ? err.message : t('Route update failed'));
    } finally {
      setSavingRoute(false);
    }
  };

  return (
    <div
      className={cn(
        'relative w-[272px] rounded-xl border bg-card px-3 py-2.5 text-card-foreground shadow-sm transition-all',
        STATUS_RING_CLASSES[visualStatus],
        selected && 'ring-2 ring-primary border-primary shadow-md',
      )}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!h-2.5 !w-2.5 !border-2 !border-background !bg-muted-foreground/70"
      />

      {/* Top header: status + name + sandbox tier */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <StatusIndicator status={visualStatus} />
          <span className="truncate text-xs font-semibold text-foreground" title={displayName}>
            {displayName}
          </span>
        </div>
        <span
          className={cn(
            'shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide',
            TIER_BADGE_CLASSES[tier],
          )}
        >
          {tier}
        </span>
      </div>

      {/* 1-line live activity or objective snippet */}
      <p className="mt-1.5 truncate text-[11px] text-muted-foreground" title={activityLine}>
        {activityLine}
      </p>

      {/* Approval pulse banner if waiting approval */}
      {visualStatus === 'waiting_approval' && (
        <div className="mt-1.5 flex items-center gap-1.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10px] font-medium text-amber-600 dark:text-amber-400">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-ping" />
          <span className="truncate">
            {pendingApproval?.description || t('Waiting for approval')}
          </span>
        </div>
      )}

      {visualStatus === 'revising' && (
        <div className="mt-1.5 flex items-center gap-1.5 rounded-md border border-purple-500/35 bg-purple-500/10 px-2 py-1 text-[10px] font-medium text-purple-600 dark:text-purple-400">
          <RotateCcw className="h-3 w-3 shrink-0" />
          <span className="truncate">{t('Revision requested')}</span>
        </div>
      )}

      {visualStatus === 'env_blocked' && (
        <div
          className="mt-1.5 flex items-center gap-1.5 rounded-md border border-orange-500/35 bg-orange-500/10 px-2 py-1 text-[10px] font-medium text-orange-600 dark:text-orange-400"
          title={outcome?.summary || t('Blocked by environment')}
        >
          <AlertTriangle className="h-3 w-3 shrink-0" />
          <span className="truncate">
            {outcome?.summary || t('Env blocked')}
          </span>
        </div>
      )}

      {/* Footer: CLI + Model badge + reasoning effort pill (with 1-click route swap) + worktree + attempt/duration */}
      <div className="mt-2.5 flex items-center justify-between gap-1.5 border-t border-border/60 pt-2">
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={handleToggleRouteMenu}
            disabled={!canSwapRoute || savingRoute}
            title={
              canSwapRoute
                ? t('Click to swap task model route ({cli} · {model})', { cli: cliLabel, model: routeModelName })
                : `${cliLabel} · ${routeModelName}`
            }
            className={cn(
              'nodrag nopan inline-flex max-w-[152px] items-center gap-1 rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-foreground transition-colors',
              canSwapRoute
                ? 'cursor-pointer hover:border-primary/50 hover:bg-accent'
                : 'cursor-default opacity-85',
            )}
          >
            {external ? (
              <Unplug className="h-3 w-3 shrink-0 text-primary" />
            ) : (
              <RuntimeBrandIcon runtimeId={runtimeType} className="h-3 w-3 shrink-0 text-primary" />
            )}
            <span className="shrink-0 text-[9px] text-muted-foreground">{cliLabel}</span>
            <span className="text-muted-foreground/60">·</span>
            <span className="truncate">{shortModelLabel(routeModelName)}</span>
            {canSwapRoute && <ChevronDown className="h-2.5 w-2.5 shrink-0 text-muted-foreground" />}
          </button>
          {reasoningLevel && !external && (
            <span
              className="shrink-0 rounded border border-border/70 bg-muted/70 px-1 py-0.5 text-[9px] font-medium uppercase text-muted-foreground"
              title={t('Reasoning effort: {level}', { level: reasoningLevel })}
            >
              {reasoningLevel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {isIsolatedWorktree && (
            <span
              className="inline-flex items-center gap-0.5 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-secondary-foreground"
              title={task.worktreeId || latestAttempt?.worktreePath || t('Isolated worktree')}
            >
              <GitBranch className="h-2.5 w-2.5" />
              wt
            </span>
          )}
          {(latestAttempt || durationLabel) && (
            <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {latestAttempt ? `#${latestAttempt.attemptNumber}` : ''}
              {durationLabel ? (latestAttempt ? ` · ${durationLabel}` : durationLabel) : ''}
            </span>
          )}
        </div>
      </div>

      {/* 1-click route swap popover */}
      {routeOpen && (
        <div
          className="nodrag nopan absolute left-2 top-full z-50 mt-1.5 w-64 rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-lg"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between px-1 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            <span className="flex items-center gap-1">
              <Cpu className="h-3 w-3" /> {t('Swap Task Route')}
            </span>
            {task.assignedRole && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-[9px] capitalize">
                {task.assignedRole}
              </span>
            )}
          </div>
          {routeError && (
            <div className="mb-1.5 rounded bg-destructive/10 px-2 py-1 text-[10px] text-destructive">
              {routeError}
            </div>
          )}
          <div className="max-h-40 overflow-y-auto space-y-0.5">
            {availableModels.length === 0 ? (
              <div className="px-2 py-2 text-[11px] text-muted-foreground">
                {t('No compatible connected models available.')}
              </div>
            ) : (
              availableModels.map((model) => {
                const isPicked = selectedModel?.catalogId === model.catalogId;
                return (
                  <button
                    key={`${model.accountProfileId}:${model.catalogId}`}
                    type="button"
                    disabled={savingRoute}
                    onClick={(e) => handlePickModel(e, model)}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[11px] transition-colors disabled:opacity-50',
                      isPicked
                        ? 'bg-primary/15 text-foreground'
                        : 'hover:bg-accent hover:text-accent-foreground',
                    )}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <RuntimeBrandIcon runtimeId={model.runtimeType} className="h-3 w-3 shrink-0" />
                      <span className="truncate font-medium">{model.name}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
                      <span>{model.accountName}</span>
                      {isPicked && <Check className="h-3 w-3 text-primary" />}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          {selectedModel && (
            <div className="mt-2 border-t border-border/70 pt-2 space-y-2">
              {selectedModel.supportedReasoning?.length > 0 && (
                <div>
                  <div className="mb-1 text-[10px] font-medium text-muted-foreground">
                    {t('Reasoning level')}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {selectedModel.supportedReasoning.map((level) => (
                      <button
                        key={level}
                        type="button"
                        disabled={savingRoute}
                        onClick={(e) => {
                          e.stopPropagation();
                          setPendingReasoning(level);
                        }}
                        className={cn(
                          'rounded border px-1.5 py-0.5 text-[10px] capitalize transition-colors',
                          effectiveReasoning === level
                            ? 'border-primary bg-primary/15 font-medium text-primary'
                            : 'border-border bg-muted/40 text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {t(level)}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  disabled={savingRoute}
                  onClick={(e) => {
                    e.stopPropagation();
                    setRouteOpen(false);
                  }}
                  className="rounded px-2 py-1 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {t('Cancel')}
                </button>
                <button
                  type="button"
                  disabled={savingRoute}
                  onClick={(e) => void handleApplyRoute(e)}
                  className="inline-flex items-center gap-1 rounded bg-primary px-2.5 py-1 text-[10px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  {savingRoute && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                  {t('Apply')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <Handle
        type="source"
        position={Position.Right}
        className="!h-2.5 !w-2.5 !border-2 !border-background !bg-muted-foreground/70"
      />
    </div>
  );
}

export interface VerificationGateNodeData extends Record<string, unknown> {
  status: 'pending' | 'verifying' | 'passed' | 'failed';
  builderCount: number;
  selected: boolean;
}

export type VerificationGateFlowNode = Node<VerificationGateNodeData, 'verificationGate'>;

export function VerificationGateNode({ data }: NodeProps<VerificationGateFlowNode>) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        'w-[216px] rounded-xl border bg-card px-3.5 py-2.5 text-card-foreground shadow-sm transition-all',
        data.status === 'passed'
          ? 'border-emerald-500/60'
          : data.status === 'failed'
            ? 'border-destructive/60'
            : data.status === 'verifying'
              ? 'border-primary/70 ring-2 ring-primary/25'
              : 'border-border',
        data.selected && 'ring-2 ring-primary border-primary',
      )}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!h-2.5 !w-2.5 !border-2 !border-background !bg-emerald-500/80"
      />
      <div className="flex items-center gap-2">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
          <ShieldCheck className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            {t('Merge & Verify Gate')}
          </div>
          <div className="truncate text-xs font-semibold capitalize">
            {t(data.status)} · {data.builderCount === 1 ? t('{count} stream', { count: data.builderCount }) : t('{count} streams', { count: data.builderCount })}
          </div>
        </div>
      </div>
    </div>
  );
}

export const schematicNodeTypes = {
  orchestratorRoot: OrchestratorRootNode,
  agentTask: AgentTaskNode,
  verificationGate: VerificationGateNode,
};

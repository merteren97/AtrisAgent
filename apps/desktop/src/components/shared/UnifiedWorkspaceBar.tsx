import type { ReactNode } from 'react';
import {
  ArrowRightLeft,
  Bot,
  Columns2,
  GitBranch,
  LayoutGrid,
  Loader2,
  MessageSquare,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Users,
  Workflow,
} from 'lucide-react';
import { formatRuntimeCliLabel, type RuntimeType } from '@atris-agent-code/domain';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  PermissionModeSelector,
  type PermissionModeSelectorProps,
} from '@/components/shared/PermissionModeSelector';
import { ApiError, apiRequest } from '@/lib/api-client';
import { cn } from '@/lib/utils';
import { useI18n } from '@/stores/language-store';
import type { ManualConversation } from '@/stores/manual-store';
import type { OrchestratorLayoutPreset } from '@/stores/orchestration-graph-store';

export type ExecutionWorkspaceMode = 'direct' | 'orchestrator';

export interface ExecutionHandoffRequest {
  fromMode: ExecutionWorkspaceMode;
  toMode: ExecutionWorkspaceMode;
  workspaceId?: string | null;
  sourceId?: string | null;
  conversationId?: string | null;
  agentId?: string | null;
  missionId?: string | null;
  idempotencyKey?: string | null;
  summary?: string | null;
  runtimeType?: string | null;
  catalogId?: string | null;
}

export interface ExecutionHandoffResult {
  ok: boolean;
  fallback?: boolean;
  uncertain?: boolean;
  targetMode: ExecutionWorkspaceMode;
  threadId?: string;
  missionId?: string;
  conversationId?: string;
  agentId?: string;
  conversation?: ManualConversation;
  error?: string;
}

export type ExecutionHandoffPoster = (
  pathname: string,
  payload: Record<string, unknown>,
) => Promise<Record<string, unknown> | null | undefined>;

const UNSUPPORTED_HANDOFF_STATUS_CODES = new Set([404, 501]);

function pickNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

/**
 * Posts an explicit Direct <-> Orchestrator handoff request to `/api/execution/handoff`
 * using the gateway contract (`workspaceId`, `fromMode`, `toMode`, `sourceId`, `idempotencyKey`).
 * Falls back ONLY on explicit unsupported-endpoint statuses (404/501); network/5xx errors
 * surface as `{ ok: false, uncertain: true }` so the caller does not silently switch modes.
 */
export async function requestExecutionHandoff(
  request: ExecutionHandoffRequest,
  postHandoff: ExecutionHandoffPoster = (pathname, payload) =>
    apiRequest<Record<string, unknown>>(pathname, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
): Promise<ExecutionHandoffResult> {
  const workspaceId = pickNonEmptyString(request.workspaceId);
  if (!workspaceId) {
    return {
      ok: false,
      fallback: false,
      uncertain: false,
      targetMode: request.toMode,
      error: 'workspaceId is required for execution handoff.',
    };
  }

  const sourceId = pickNonEmptyString(
    request.sourceId,
    request.fromMode === 'direct' ? (request.agentId || request.conversationId) : request.missionId,
  );
  if (!sourceId) {
    return {
      ok: false,
      fallback: false,
      uncertain: false,
      targetMode: request.toMode,
      error: 'sourceId is required for execution handoff.',
    };
  }

  const idempotencyKey = pickNonEmptyString(request.idempotencyKey) ?? crypto.randomUUID();
  const payload: Record<string, unknown> = {
    workspaceId,
    fromMode: request.fromMode,
    toMode: request.toMode,
    sourceId,
    idempotencyKey,
  };
  const summary = pickNonEmptyString(request.summary);
  const runtimeType = pickNonEmptyString(request.runtimeType);
  const catalogId = pickNonEmptyString(request.catalogId);
  if (summary) payload.summary = summary;
  if (runtimeType) payload.runtimeType = runtimeType;
  if (catalogId) payload.catalogId = catalogId;

  try {
    const response = await postHandoff('/execution/handoff', payload);
    const record = response && typeof response === 'object' ? response : {};
    const handoff = record.handoff && typeof record.handoff === 'object'
      ? (record.handoff as Record<string, unknown>)
      : undefined;
    const thread = record.thread && typeof record.thread === 'object'
      ? (record.thread as Record<string, unknown>)
      : undefined;
    const conversation = record.conversation && typeof record.conversation === 'object'
      ? (record.conversation as ManualConversation)
      : undefined;

    const threadId = pickNonEmptyString(handoff?.threadId, handoff?.id, thread?.id, record.threadId);
    const missionId = pickNonEmptyString(handoff?.missionId, thread?.missionId, record.missionId);
    const conversationId = pickNonEmptyString(
      handoff?.manualConversationId,
      handoff?.conversationId,
      thread?.manualConversationId,
      record.manualConversationId,
      record.conversationId,
      conversation?.id,
    );
    const agentId = pickNonEmptyString(handoff?.agentId, record.agentId);

    return {
      ok: true,
      fallback: false,
      targetMode: request.toMode,
      ...(threadId ? { threadId } : {}),
      ...(missionId ? { missionId } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(conversation ? { conversation } : {}),
    };
  } catch (error) {
    const status =
      error instanceof ApiError
        ? error.status
        : typeof error === 'object' && error !== null && 'status' in error && typeof (error as { status?: unknown }).status === 'number'
          ? ((error as { status: number }).status)
          : undefined;
    const message = error instanceof Error ? error.message : String(error);
    if (status !== undefined && UNSUPPORTED_HANDOFF_STATUS_CODES.has(status)) {
      return {
        ok: true,
        fallback: true,
        uncertain: false,
        targetMode: request.toMode,
        error: message,
      };
    }
    const uncertain = status === undefined || status >= 500 || status === 408;
    return {
      ok: false,
      fallback: false,
      uncertain,
      targetMode: request.toMode,
      error: message,
    };
  }
}

export function formatCoordinatorSummary(params: {
  runtimeType?: RuntimeType | string | null;
  model?: string | null;
  reasoning?: string | null;
  fallbackLabel?: string;
  t?: (key: string) => string;
}): string {
  const tr = params.t ?? ((key: string) => key);
  const model = params.model?.trim();
  const cliLabel = params.runtimeType ? formatRuntimeCliLabel(params.runtimeType as RuntimeType) : '';
  const effort = params.reasoning && params.reasoning !== 'none'
    ? (params.reasoning === 'xhigh' ? tr('Extra high') : params.reasoning)
    : '';
  if (!model && !cliLabel) {
    return params.fallbackLabel ?? tr('Auto');
  }
  const base = cliLabel && model ? `${cliLabel} · ${model}` : model || cliLabel;
  return effort ? `${base} (${effort})` : base;
}

export interface ExecutionModeControlProps {
  mode: ExecutionWorkspaceMode;
  onModeChange: (mode: ExecutionWorkspaceMode) => void;
  canHandoff?: boolean;
  handingOff?: boolean;
  onHandoff?: () => void;
  compact?: boolean;
  disabled?: boolean;
}

export function ExecutionModeControl({
  mode,
  onModeChange,
  canHandoff = false,
  handingOff = false,
  onHandoff,
  compact = false,
  disabled = false,
}: ExecutionModeControlProps) {
  const { t } = useI18n();
  const handoffLabel = handingOff
    ? t('Handing off…')
    : mode === 'direct'
      ? t('Hand off to Orchestrator')
      : t('Open in Direct');

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <div
        role="tablist"
        aria-label={t('Workspace mode')}
        className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-muted/40 p-0.5"
      >
        {([
          { id: 'direct', label: 'Direct', icon: Bot },
          { id: 'orchestrator', label: 'Orchestrator', icon: Workflow },
        ] as const).map((item) => {
          const active = mode === item.id;
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              aria-pressed={active}
              disabled={disabled || handingOff}
              onClick={() => {
                if (!active) onModeChange(item.id);
              }}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                active
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span>{t(item.label)}</span>
            </button>
          );
        })}
      </div>

      {canHandoff && onHandoff && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || handingOff}
          onClick={onHandoff}
          title={handoffLabel}
          className={cn(
            'h-7 shrink-0 gap-1.5 border-border bg-card text-xs font-medium text-foreground hover:bg-muted/60',
            compact ? 'px-2' : 'px-2.5',
          )}
        >
          {handingOff ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
          ) : (
            <ArrowRightLeft className="h-3.5 w-3.5 shrink-0 text-primary" />
          )}
          <span className="truncate">{handoffLabel}</span>
        </Button>
      )}
    </div>
  );
}

export interface UnifiedWorkspaceBarProps {
  mode: ExecutionWorkspaceMode;
  onModeChange: (mode: ExecutionWorkspaceMode) => void;
  canHandoff?: boolean;
  handingOff?: boolean;
  onHandoff?: () => void;
  handoffError?: string | null;
  handoffUncertain?: boolean;
  coordinatorLabel: string;
  teamDefaultsSlot?: ReactNode;
  onOpenTeamDefaults?: () => void;
  isV4Thread?: boolean;
  layoutPreset?: OrchestratorLayoutPreset;
  onLayoutPresetChange?: (preset: OrchestratorLayoutPreset) => void;
  layoutMissionActive?: boolean;
  permissionProps?: PermissionModeSelectorProps;
  showPermissionSelector?: boolean;
  isolated?: boolean;
  activeWorkersCount?: number;
  missionStatus?: string | null;
  pendingApprovalsCount?: number;
  onJumpToApproval?: () => void;
  className?: string;
}

const DEFAULT_PERMISSION_PROPS: PermissionModeSelectorProps = {
  scopeKey: 'workspace:default',
  scopeType: 'workspace',
  runtimeType: 'codex',
  role: 'builder',
  scope: 'orchestrator',
  compactTrigger: true,
  side: 'bottom',
  align: 'end',
};

export function UnifiedWorkspaceBar({
  mode,
  onModeChange,
  canHandoff = false,
  handingOff = false,
  onHandoff,
  handoffError,
  handoffUncertain = false,
  coordinatorLabel,
  teamDefaultsSlot,
  onOpenTeamDefaults,
  isV4Thread = false,
  layoutPreset,
  onLayoutPresetChange,
  layoutMissionActive = false,
  permissionProps,
  showPermissionSelector = true,
  isolated = false,
  activeWorkersCount,
  missionStatus,
  pendingApprovalsCount = 0,
  onJumpToApproval,
  className,
}: UnifiedWorkspaceBarProps) {
  const { t } = useI18n();
  const basePermissionProps = permissionProps
    ? { side: 'bottom' as const, align: 'end' as const, compactTrigger: true, ...permissionProps }
    : DEFAULT_PERMISSION_PROPS;
  const resolvedPermissionProps: PermissionModeSelectorProps = isV4Thread
    ? {
        ...basePermissionProps,
        role: 'orchestrator',
        initialMode: 'read_only',
      }
    : basePermissionProps;
  const routeTooltip = mode === 'direct'
    ? t('Agent: {route}', { route: coordinatorLabel })
    : t('Coordinator: {route}', { route: coordinatorLabel });

  const isOrchestratorMode = mode === 'orchestrator';
  const showTeamRoutesGroup = !isOrchestratorMode || isV4Thread;
  const showPermissionsIsolationGroup = !isOrchestratorMode
    || pendingApprovalsCount > 0
    || typeof activeWorkersCount === 'number'
    || Boolean(missionStatus);

  return (
    <div
      role="region"
      aria-label={t('Workspace controls')}
      className={cn(
        'flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border bg-card/40 px-3 py-1.5 text-foreground',
        className,
      )}
    >
      {/* Control 1: Mode (Direct <-> Orchestrator) + Layout Presets */}
      <div data-control-group="mode" className="flex min-w-0 flex-wrap items-center gap-2">
        <ExecutionModeControl
          mode={mode}
          onModeChange={onModeChange}
          canHandoff={canHandoff}
          handingOff={handingOff}
          onHandoff={onHandoff}
        />

        {layoutPreset && onLayoutPresetChange && (
          <div
            className="flex shrink-0 items-center gap-0.5 rounded-lg border border-border/70 bg-muted/30 p-0.5"
            role="group"
            aria-label={t('Workspace layout')}
          >
            {([
              { id: 'chat', label: 'Chat', icon: MessageSquare },
              { id: 'split', label: 'Split', icon: Columns2 },
              { id: 'canvas', label: 'Canvas', icon: LayoutGrid },
            ] as Array<{ id: OrchestratorLayoutPreset; label: string; icon: typeof MessageSquare }>).map((preset) => (
              <button
                key={preset.id}
                type="button"
                aria-pressed={layoutPreset === preset.id}
                disabled={!layoutMissionActive && preset.id !== 'chat'}
                onClick={() => onLayoutPresetChange(preset.id)}
                className={cn(
                  'flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45',
                  layoutPreset === preset.id
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <preset.icon className="h-3.5 w-3.5 shrink-0" />
                <span>{t(preset.label)}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Control 2: Team Routes (Direct mode summary/defaults + Live v4 badges) */}
      {showTeamRoutesGroup && (
        <div
          data-control-group="team-routes"
          aria-label={t('Team routes')}
          className="flex min-w-0 flex-wrap items-center gap-1.5"
        >
          {!isOrchestratorMode && (
            <>
              <div
                title={routeTooltip}
                className="inline-flex h-7 max-w-[260px] min-w-0 items-center gap-1.5 rounded-md border border-border bg-muted/30 px-2 text-xs text-foreground"
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
                <span className="truncate font-medium">{coordinatorLabel}</span>
              </div>

              {teamDefaultsSlot ?? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onOpenTeamDefaults}
                  disabled={!onOpenTeamDefaults}
                  className="h-7 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
                  <span>{t('Team Defaults')}</span>
                </Button>
              )}
            </>
          )}

          {isV4Thread && (
            <>
              <Badge
                variant="outline"
                className="h-5 shrink-0 gap-1 border-primary/40 bg-primary/10 px-1.5 text-[10px] font-medium text-primary"
              >
                <Sparkles className="h-2.5 w-2.5 shrink-0" />
                <span>{t('Live v4')}</span>
              </Badge>
              <Badge
                variant="outline"
                className="h-5 shrink-0 border-border bg-muted/40 px-1.5 text-[10px] font-medium text-muted-foreground"
                title={t('Coordinator stays read-only; delegated workers follow team permissions.')}
              >
                <span>{t('Coordinator: Read-only')}</span>
              </Badge>
            </>
          )}
        </div>
      )}

      {/* Control 3: Pending Approvals, Active Status & (Direct-only) Permissions/Isolation */}
      {showPermissionsIsolationGroup && (
        <div
          data-control-group="permissions-isolation"
          aria-label={t('Permissions and isolation')}
          className="flex min-w-0 flex-wrap items-center gap-1.5"
        >
          {pendingApprovalsCount > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onJumpToApproval}
              className="h-7 shrink-0 gap-1.5 border-warning/40 bg-warning/10 px-2.5 text-xs font-medium text-warning hover:bg-warning/20 hover:text-warning"
            >
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
              <span className="tabular-nums">
                {pendingApprovalsCount === 1
                  ? t('{count} Pending Approval', { count: pendingApprovalsCount })
                  : t('{count} Pending Approvals', { count: pendingApprovalsCount })}
              </span>
            </Button>
          )}

          {!isOrchestratorMode && (
            <span className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-muted/40 px-2 text-[11px] font-medium text-muted-foreground">
              <GitBranch className="h-3 w-3 shrink-0" />
              <span>{isolated ? t('Isolated worktree') : t('Workspace')}</span>
            </span>
          )}

          {typeof activeWorkersCount === 'number' && (
            <span className="inline-flex h-7 shrink-0 items-center gap-1 px-1.5 text-xs tabular-nums text-muted-foreground">
              <Users className="h-3.5 w-3.5 shrink-0" />
              <span>{t('{count} active', { count: activeWorkersCount })}</span>
            </span>
          )}

          {missionStatus && (
            <Badge variant="outline" className="h-5 shrink-0 px-2 text-[10px] capitalize">
              {t(missionStatus.replace(/_/g, ' '))}
            </Badge>
          )}

          {!isOrchestratorMode && showPermissionSelector && (
            <PermissionModeSelector {...resolvedPermissionProps} />
          )}
        </div>
      )}

      {handoffError && (
        <p
          role="alert"
          data-handoff-uncertain={handoffUncertain ? 'true' : 'false'}
          className={cn(
            'w-full text-xs',
            handoffUncertain ? 'text-warning' : 'text-destructive',
          )}
        >
          {handoffUncertain
            ? t('Handoff status is uncertain — destination may already exist: {error}', { error: handoffError })
            : handoffError}
        </p>
      )}
    </div>
  );
}

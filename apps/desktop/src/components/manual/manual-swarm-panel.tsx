import { useEffect, useId, useRef, useState } from 'react';
import {
  formatCleanModelDisplayName,
  formatRuntimeCliLabel,
  type RuntimeType,
} from '@atris-agent-code/domain';
import { ChevronDown, ChevronUp, Loader2, MessageSquareText, Network, Square, Trash2, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { RuntimeBrandIcon } from '@/components/runtime/runtime-brand-icon';
import { apiRequest } from '@/lib/api-client';
import { useI18n } from '@/stores/language-store';
import type {
  ManualSwarmMember,
  ManualSwarmSubagent,
  ManualSwarmSummary,
} from '@/stores/manual-store';

const KNOWN_RUNTIMES = new Set<string>([
  'codex',
  'claude_code',
  'antigravity',
  'opencode',
  'openai_compatible',
]);

function asRuntimeType(value?: string): RuntimeType | null {
  return value && KNOWN_RUNTIMES.has(value) ? (value as RuntimeType) : null;
}

function isManagedWorker(member: ManualSwarmMember): boolean {
  if (member.role === 'coordinator' || member.authority === 'observed') return false;
  return Boolean(member.accessMode || member.origin === 'managed');
}

function isMemberDone(member: ManualSwarmMember): boolean {
  return !member.failed && member.outcome !== 'failed' && (member.outcome === 'completed' || Boolean(member.completedSignaled));
}

function memberDotClass(member: ManualSwarmMember): string {
  if (member.failed || member.outcome === 'failed') return 'bg-destructive';
  if (member.state === 'working' || member.outcome === 'running') return 'bg-primary animate-pulse motion-reduce:animate-none';
  if (isMemberDone(member)) return 'bg-success';
  if (member.outcome === 'ended' || member.state === 'killed' || member.state === 'stopped' || member.outcome === 'killed' || member.outcome === 'stopped') {
    return 'bg-muted-foreground/50';
  }
  return 'bg-warning';
}

function memberStatusLabel(member: ManualSwarmMember): string {
  if (member.failed || member.outcome === 'failed') return 'Failed';
  if (member.state === 'working' || member.outcome === 'running') return 'Working';
  if (isMemberDone(member)) return 'Done';
  if (member.outcome === 'ended') return 'Ended';
  if (member.state === 'killed' || member.outcome === 'killed') return 'Killed';
  if (member.state === 'stopped' || member.outcome === 'stopped') return 'Stopped';
  return 'Waiting';
}

function isMemberWorking(member: ManualSwarmMember): boolean {
  return !isMemberDone(member) && !member.failed && member.outcome !== 'failed' && (member.state === 'working' || member.outcome === 'running');
}

function isSubagentWorking(sub: ManualSwarmSubagent): boolean {
  return sub.outcome === 'running' || (!sub.outcome && sub.state === 'alive');
}

function memberChipSortRank(member: ManualSwarmMember): number {
  if (member.role === 'coordinator') return 0;
  if (isMemberWorking(member)) return 1;
  if (member.failed || member.outcome === 'failed') return 2;
  return 3;
}

function subagentChipSortRank(sub: ManualSwarmSubagent): number {
  if (isSubagentWorking(sub)) return 1;
  if (sub.outcome === 'failed') return 2;
  return 3;
}

function subagentDotClass(sub: ManualSwarmSubagent): string {
  if (sub.outcome === 'failed') return 'bg-destructive';
  if (sub.outcome === 'completed') return 'bg-success';
  if (sub.outcome === 'running' || (!sub.outcome && sub.state === 'alive')) return 'bg-primary animate-pulse motion-reduce:animate-none';
  return 'bg-muted-foreground/50';
}

function subagentStatusLabel(sub: ManualSwarmSubagent): string {
  if (sub.outcome === 'failed') return 'Failed';
  if (sub.outcome === 'completed') return 'Done';
  if (sub.outcome === 'running' || (!sub.outcome && sub.state === 'alive')) return 'Working';
  if (sub.outcome === 'ended') return 'Ended';
  if (sub.outcome === 'killed') return 'Killed';
  if (sub.outcome === 'stopped' || sub.state === 'stopped') return 'Stopped';
  return 'Unknown';
}

const MAX_VISIBLE_INACTIVE_CHIPS = 6;

export function ManualSwarmPanel({
  agentId,
  swarm,
  compact = false,
  triggerLabel,
  summaryText,
  dropdownPlacement,
  dockMode,
  dockExpand = false,
  open: controlledOpen,
  onOpenChange,
  panelId: explicitPanelId,
  onRefreshSnapshot,
  onOpenOverview,
  onOpenBoard,
  onInspectWorker,
}: {
  agentId?: string;
  swarm: ManualSwarmSummary;
  compact?: boolean;
  triggerLabel?: string;
  summaryText?: string;
  dropdownPlacement?: 'top' | 'bottom';
  dockMode?: 'trigger' | 'drawer';
  dockExpand?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  panelId?: string;
  onRefreshSnapshot?: () => void;
  onOpenOverview: () => void;
  onOpenBoard: () => void;
  onInspectWorker: (conversationId: string, label: string) => void;
}) {
  const { t, isTurkish } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [internalMenuOpen, setInternalMenuOpen] = useState(false);
  const menuOpen = controlledOpen ?? internalMenuOpen;
  const setMenuOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(menuOpen) : next;
    if (controlledOpen === undefined) setInternalMenuOpen(resolved);
    onOpenChange?.(resolved);
  };
  const triggerRef = useRef<HTMLButtonElement>(null);
  const generatedPanelId = useId();
  const panelId = explicitPanelId ?? generatedPanelId;
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const [cleaningUp, setCleaningUp] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [showAllInactive, setShowAllInactive] = useState(false);

  useEffect(() => {
    if (!menuOpen || dockMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][data-state="open"]')) return;
      event.stopPropagation();
      setMenuOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [menuOpen]);
  const workers = swarm.members.filter((m) => m.role !== 'coordinator');
  const nativeWorkers = workers.filter((m) => m.origin !== 'managed');
  const crossCliWorkers = workers.filter((m) => m.origin === 'managed');
  const coordinatorMembers = swarm.members.filter((m) => m.role === 'coordinator');
  const standaloneSubagents = swarm.subagents.filter(
    (s) => !swarm.members.some((m) => m.conversationId === s.conversationId),
  );
  const crossCliStandalone = standaloneSubagents.filter((s) => s.origin === 'managed');
  const totalWorkerCount = workers.length + standaloneSubagents.length;
  const totalCrossCliCount = crossCliWorkers.length + crossCliStandalone.length;
  const hasBothNativeAndCrossCli = nativeWorkers.length > 0 && crossCliWorkers.length > 0;
  const workingCount = workers.filter(isMemberWorking).length
    + standaloneSubagents.filter(isSubagentWorking).length;
  const inactiveCount = workers.filter((m) => !isMemberWorking(m)).length
    + standaloneSubagents.filter((s) => !isSubagentWorking(s)).length;
  const failedCount = workers.filter((m) => Boolean(m.failed) || m.outcome === 'failed').length;
  const doneCount = workers.filter((m) => isMemberDone(m)).length;
  const waitingCount = workers.filter(
    (m) => m.state === 'waiting' && !isMemberDone(m) && !m.failed && m.outcome !== 'failed' && m.outcome !== 'ended',
  ).length;
  const endedOrStoppedCount = workers.filter(
    (m) =>
      !m.failed &&
      m.outcome !== 'failed' &&
      !isMemberDone(m) &&
      (m.state === 'stopped' || m.state === 'killed' || m.outcome === 'ended' || m.outcome === 'stopped' || m.outcome === 'killed'),
  ).length;

  const counts = [
    totalCrossCliCount ? t('{count} Cross-CLI', { count: totalCrossCliCount }) : null,
    workingCount ? t('{count} working', { count: workingCount }) : null,
    waitingCount ? t('{count} waiting', { count: waitingCount }) : null,
    doneCount ? t('{count} done', { count: doneCount }) : null,
    failedCount ? t('{count} failed', { count: failedCount }) : null,
    endedOrStoppedCount ? t('{count} stopped', { count: endedOrStoppedCount }) : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const title = swarm.title || swarm.goal?.title || t('Active Swarm');

  const maxVisible = compact ? 2 : 3;
  const totalItems = swarm.members.length + standaloneSubagents.length;
  const visibleMembers = swarm.members.slice(0, maxVisible);
  const remainingSlots = Math.max(0, maxVisible - visibleMembers.length);
  const visibleSubagents = standaloneSubagents.slice(0, remainingSlots);
  const hiddenCount = Math.max(0, totalItems - (visibleMembers.length + visibleSubagents.length));

  const handleStopWorker = async (member: ManualSwarmMember) => {
    if (!agentId || stoppingId) return;
    setStoppingId(member.conversationId);
    setStopError(null);
    try {
      await apiRequest(
        `/manual/agents/${encodeURIComponent(agentId)}/subagents/${encodeURIComponent(member.conversationId)}/stop`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      onRefreshSnapshot?.();
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error));
    } finally {
      setStoppingId((current) => (current === member.conversationId ? null : current));
    }
  };

  const handleCleanupInactive = async () => {
    if (!agentId || cleaningUp || inactiveCount === 0) return;
    setCleaningUp(true);
    setCleanupError(null);
    try {
      await apiRequest(
        `/manual/agents/${encodeURIComponent(agentId)}/subagents/cleanup`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setShowAllInactive(false);
      onRefreshSnapshot?.();
    } catch (error) {
      setCleanupError(error instanceof Error ? error.message : t('Could not clean up inactive subagents.'));
    } finally {
      setCleaningUp(false);
    }
  };

  const renderMemberChip = (member: ManualSwarmMember, onAfterAction?: () => void) => {
    const isCoordinator = member.role === 'coordinator';
    const runtime = asRuntimeType(member.runtimeType);
    const cliLabel = runtime ? formatRuntimeCliLabel(runtime) : undefined;
    const modelBadge = formatCleanModelDisplayName(
      member.modelDisplayName || member.model,
      member.reasoningLevel,
    );
    const statusText = t(memberStatusLabel(member));
    const managedWorking = Boolean(agentId) && isManagedWorker(member) && member.state === 'working';
    const stopping = stoppingId === member.conversationId;
    const tooltip = [
      member.name,
      cliLabel,
      statusText,
      member.cleanedUp ? t('Completed & cleaned up') : undefined,
      modelBadge,
      member.statusMessage,
      member.error,
      member.task,
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <div
        key={member.conversationId || member.name}
        className={`inline-flex max-w-full min-w-0 items-center rounded-lg border text-[11px] transition-colors ${
          member.failed || member.outcome === 'failed'
            ? 'border-destructive/50 bg-destructive/10 text-foreground'
            : 'border-border/70 bg-muted/30 text-foreground hover:border-primary/40 hover:bg-muted/60'
        }`}
      >
        <button
          type="button"
          title={tooltip}
          onClick={() => {
            onAfterAction?.();
            if (isCoordinator) onOpenOverview();
            else onInspectWorker(member.conversationId, member.name);
          }}
          className="inline-flex min-w-0 items-center gap-1.5 px-2 py-1 text-left"
        >
          <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${memberDotClass(member)}`} />
          {runtime && (
            <RuntimeBrandIcon
              runtimeId={runtime}
              title={cliLabel}
              className="h-3 w-3 shrink-0 text-primary"
            />
          )}
          <span className="max-w-[120px] truncate font-medium">{member.name}</span>
          {isCoordinator && (
            <span className="shrink-0 rounded bg-primary/15 px-1 text-[9px] font-medium text-primary">
              {t('coord')}
            </span>
          )}
          {!isCoordinator && member.origin === 'managed' && (
            <span className="shrink-0 rounded border border-primary/25 bg-primary/10 px-1 text-[9px] font-medium text-primary">
              {t('Cross-CLI')}
            </span>
          )}
          {(member.failed || member.outcome === 'failed') && (
            <span
              title={member.error || t('Worker failed')}
              className="shrink-0 rounded bg-destructive/20 px-1 py-0.2 text-[9px] font-semibold text-destructive"
            >
              {t('Failed')}
            </span>
          )}
          {cliLabel && (
            <span className="hidden shrink-0 text-[10px] text-foreground/75 sm:inline">{cliLabel}</span>
          )}
          {modelBadge && (
            <span className="max-w-[140px] truncate text-[10px] text-muted-foreground">{modelBadge}</span>
          )}
          {member.statusMessage && (
            <span className="hidden max-w-[120px] truncate text-[10px] text-muted-foreground md:inline">
              · {member.statusMessage}
            </span>
          )}
        </button>
        {managedWorking && (
          <button
            type="button"
            disabled={stopping}
            title={t('Stop {name}', { name: member.name })}
            aria-label={t('Stop {name}', { name: member.name })}
            onClick={(event) => {
              event.stopPropagation();
              void handleStopWorker(member);
            }}
            className="mr-1 inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-[10px] font-medium text-destructive hover:bg-destructive/15 disabled:opacity-50"
          >
            {stopping ? (
              <Loader2 className="h-2.5 w-2.5 animate-spin motion-reduce:animate-none" />
            ) : (
              <Square className="h-2.5 w-2.5 fill-current" />
            )}
            <span>{t('Stop')}</span>
          </button>
        )}
      </div>
    );
  };

  const renderSubagentChip = (sub: ManualSwarmSubagent, onAfterAction?: () => void) => {
    const runtime = asRuntimeType(sub.runtimeType);
    const cliLabel = runtime ? formatRuntimeCliLabel(runtime) : undefined;
    const modelBadge = formatCleanModelDisplayName(
      sub.modelDisplayName || sub.model,
      sub.reasoningLevel,
    );
    const statusText = t(subagentStatusLabel(sub));
    const tooltip = [sub.role, cliLabel, statusText, modelBadge].filter(Boolean).join(' · ');

    return (
      <button
        key={sub.conversationId}
        type="button"
        title={tooltip}
        onClick={() => {
          onAfterAction?.();
          onInspectWorker(sub.conversationId, sub.role);
        }}
        className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-2 py-1 text-[11px] text-foreground transition-colors hover:border-primary/40 hover:bg-muted/60"
      >
        <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${subagentDotClass(sub)}`} />
        {runtime && (
          <RuntimeBrandIcon
            runtimeId={runtime}
            title={cliLabel}
            className="h-3 w-3 shrink-0 text-primary"
          />
        )}
        <span className="max-w-[120px] truncate font-medium">{sub.role}</span>
        {cliLabel && (
          <span className="hidden shrink-0 text-[10px] text-foreground/75 sm:inline">{cliLabel}</span>
        )}
        {modelBadge && (
          <span className="max-w-[140px] truncate text-[10px] text-muted-foreground">{modelBadge}</span>
        )}
      </button>
    );
  };

  if (dropdownPlacement || dockMode) {
    const effectiveLabel = triggerLabel ?? title;
    const effectiveSummary =
      summaryText ??
      (workers.length === 0 && standaloneSubagents.length > 0
        ? isTurkish
          ? `Arşiv · ${standaloneSubagents.length} çalışan`
          : `Archive · ${standaloneSubagents.length} workers`
        : totalCrossCliCount > 0 && nativeWorkers.length > 0
          ? isTurkish
            ? `${totalWorkerCount} çalışan · ${totalCrossCliCount} Çapraz CLI · ${workingCount} aktif`
            : `${totalWorkerCount} workers · ${totalCrossCliCount} Cross-CLI · ${workingCount} active`
          : isTurkish
            ? `${totalWorkerCount} çalışan · ${workingCount} aktif`
            : `${totalWorkerCount} workers · ${workingCount} active`);

    const closeMenu = () => setMenuOpen(false);

    if (dockMode === 'trigger') {
      return (
        <button
          ref={triggerRef}
          type="button"
          data-swarm-trigger
          aria-expanded={menuOpen}
          aria-controls={panelId}
          onClick={() => setMenuOpen((v) => !v)}
          className={`flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            dockExpand ? 'min-w-0 flex-1' : 'shrink-0'
          } ${
            menuOpen
              ? 'bg-accent/80 text-foreground'
              : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
          }`}
        >
          <Network className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="shrink-0 font-medium text-foreground">{effectiveLabel}</span>
          <span className={`hidden truncate tabular-nums text-muted-foreground sm:inline ${dockExpand ? 'min-w-0' : 'max-w-[180px]'}`}>
            {effectiveSummary}
          </span>
          <span className="tabular-nums text-muted-foreground sm:hidden">{totalWorkerCount}</span>
          {workingCount > 0 && (
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary animate-pulse motion-reduce:animate-none"
            />
          )}
          {failedCount > 0 && (
            <span className="shrink-0 tabular-nums text-destructive">
              {failedCount} {isTurkish ? 'hata' : 'failed'}
            </span>
          )}
          <ChevronUp
            aria-hidden="true"
            className={`${dockExpand ? 'ml-auto' : ''} h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${
              menuOpen ? 'rotate-180' : ''
            }`}
          />
        </button>
      );
    }

    const triggerButton = (
      <button
        ref={triggerRef}
        type="button"
        data-swarm-trigger
        aria-expanded={menuOpen}
        aria-controls={panelId}
        onClick={() => setMenuOpen((v) => !v)}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Network className="size-4 shrink-0 text-primary" aria-hidden="true" />
        <span className="shrink-0 font-medium text-foreground">{effectiveLabel}</span>
        <span className="min-w-0 truncate tabular-nums text-muted-foreground">{effectiveSummary}</span>
        {failedCount > 0 && (
          <span className="shrink-0 tabular-nums text-destructive">
            {failedCount} {isTurkish ? 'hata' : 'failed'}
          </span>
        )}
        <ChevronDown
          aria-hidden="true"
          className={`ml-auto size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${menuOpen ? 'rotate-180' : ''}`}
        />
      </button>
    );

    const panelContent = menuOpen ? (
      <div
        id={panelId}
        role="region"
        aria-label={t('{title} details', { title: effectiveLabel })}
        className={`max-h-[min(18rem,40vh)] w-full overflow-y-auto overscroll-contain rounded-xl border border-border bg-card p-2.5 text-foreground shadow-sm ${
          dropdownPlacement === 'top' ? 'mb-1.5' : 'mt-1.5'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 text-xs">
            <span className="truncate font-medium text-foreground">{title}</span>
            {counts && (
              <span className="hidden shrink-0 tabular-nums text-[11px] text-muted-foreground sm:inline">
                · {counts}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {agentId && inactiveCount > 0 && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                disabled={cleaningUp}
                title={t('Clear inactive')}
                aria-label={t('Clear inactive')}
                className="h-6 w-6 rounded-md border border-rose-500/20 bg-rose-500/[0.07] text-rose-600 transition-colors hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300"
                onClick={() => void handleCleanupInactive()}
              >
                {cleaningUp ? (
                  <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                ) : (
                  <Trash2 className="h-3 w-3" />
                )}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
              onClick={() => {
                closeMenu();
                onOpenOverview();
              }}
            >
              {t('Roster')}
            </Button>
            {(swarm.totalBoardCount > 0 || swarm.members.length > 0) && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 gap-1 px-2 text-[11px] tabular-nums"
                onClick={() => {
                  closeMenu();
                  onOpenBoard();
                }}
              >
                <MessageSquareText className="h-3 w-3 text-primary" />
                {t('Board ({count})', { count: swarm.totalBoardCount })}
              </Button>
            )}
          </div>
        </div>

        {(stopError || cleanupError) && (
          <p role="alert" className="mt-1.5 truncate text-[11px] text-destructive">
            {cleanupError || stopError}
          </p>
        )}

        {totalItems > 0 && (() => {
          let inactiveRemaining = showAllInactive ? Infinity : MAX_VISIBLE_INACTIVE_CHIPS;
          let hiddenInactiveCount = 0;

          const sliceMembers = (list: ManualSwarmMember[]) => {
            const sorted = [...list].sort((a, b) => memberChipSortRank(a) - memberChipSortRank(b));
            const out: ManualSwarmMember[] = [];
            for (const member of sorted) {
              const isInactive = memberChipSortRank(member) === 3;
              if (!isInactive || inactiveRemaining > 0) {
                if (isInactive && Number.isFinite(inactiveRemaining)) inactiveRemaining -= 1;
                out.push(member);
              } else {
                hiddenInactiveCount += 1;
              }
            }
            return out;
          };

          const sliceSubagents = (list: ManualSwarmSubagent[]) => {
            const sorted = [...list].sort((a, b) => subagentChipSortRank(a) - subagentChipSortRank(b));
            const out: ManualSwarmSubagent[] = [];
            for (const sub of sorted) {
              const isInactive = subagentChipSortRank(sub) === 3;
              if (!isInactive || inactiveRemaining > 0) {
                if (isInactive && Number.isFinite(inactiveRemaining)) inactiveRemaining -= 1;
                out.push(sub);
              } else {
                hiddenInactiveCount += 1;
              }
            }
            return out;
          };

          const renderTogglePill = () => (hiddenInactiveCount > 0 || (showAllInactive && inactiveCount > MAX_VISIBLE_INACTIVE_CHIPS)) ? (
            <button
              type="button"
              onClick={() => setShowAllInactive((v) => !v)}
              className="inline-flex shrink-0 items-center rounded-lg border border-border/70 bg-muted/20 px-2 py-1 text-[11px] font-medium tabular-nums text-muted-foreground transition-colors hover:border-primary/40 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {showAllInactive ? t('Show less') : t('+{count} inactive', { count: hiddenInactiveCount })}
            </button>
          ) : null;

          if (hasBothNativeAndCrossCli) {
            const shownCrossCli = sliceMembers(crossCliWorkers);
            const shownNative = sliceMembers(nativeWorkers);
            const shownStandalone = sliceSubagents(standaloneSubagents);
            const togglePill = renderTogglePill();
            return (
              <div className="mt-2 space-y-2.5">
                {shownCrossCli.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                      {t('Cross-CLI')} ({crossCliWorkers.length})
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {shownCrossCli.map((member) => renderMemberChip(member, closeMenu))}
                    </div>
                  </div>
                )}
                <div className="space-y-1">
                  <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                    {t('Native')} ({nativeWorkers.length})
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {coordinatorMembers.map((member) => renderMemberChip(member, closeMenu))}
                    {shownNative.map((member) => renderMemberChip(member, closeMenu))}
                    {shownStandalone.length === 0 && togglePill}
                  </div>
                </div>
                {shownStandalone.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {shownStandalone.map((sub) => renderSubagentChip(sub, closeMenu))}
                    {togglePill}
                  </div>
                )}
              </div>
            );
          }

          const shownMembers = sliceMembers(swarm.members);
          const shownStandalone = sliceSubagents(standaloneSubagents);
          const togglePill = renderTogglePill();
          return (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {shownMembers.map((member) => renderMemberChip(member, closeMenu))}
              {shownStandalone.map((sub) => renderSubagentChip(sub, closeMenu))}
              {togglePill}
            </div>
          );
        })()}
      </div>
    ) : null;

    if (dockMode === 'drawer') {
      return panelContent;
    }

    return (
      <div className="flex w-full min-w-0 flex-col">
        {dropdownPlacement === 'top' && panelContent}
        {triggerButton}
        {dropdownPlacement === 'bottom' && panelContent}
      </div>
    );
  }

  return (
    <div className={compact
      ? 'w-full shrink-0 border-b border-border/60 bg-card/40 px-4 py-1.5'
      : 'mx-auto w-full max-w-3xl shrink-0 border-b border-border/40 px-6 py-2'}>
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="flex min-w-0 items-center gap-2 text-left text-xs hover:text-foreground"
        >
          <Users className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium text-foreground">{title}</span>
          {counts && (
            <span className="hidden shrink-0 tabular-nums text-[11px] text-muted-foreground sm:inline">
              · {counts}
            </span>
          )}
          {collapsed ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronUp className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
            onClick={onOpenOverview}
          >
            {t('Roster')}
          </Button>
          {(swarm.totalBoardCount > 0 || swarm.members.length > 0) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 gap-1 px-2 text-[11px] tabular-nums"
              onClick={onOpenBoard}
            >
              <MessageSquareText className="h-3 w-3 text-primary" />
              {t('Board ({count})', { count: swarm.totalBoardCount })}
            </Button>
          )}
        </div>
      </div>

      {stopError && (
        <p role="alert" className="mt-1 truncate text-[11px] text-destructive">
          {stopError}
        </p>
      )}

      {!collapsed && totalItems > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 pb-0.5">
          {visibleMembers.map((member) => renderMemberChip(member))}
          {visibleSubagents.map((sub) => renderSubagentChip(sub))}

          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={onOpenOverview}
              className="inline-flex shrink-0 items-center rounded-lg border border-border/70 bg-muted/20 px-2 py-1 text-[11px] font-medium tabular-nums text-muted-foreground transition-colors hover:border-primary/40 hover:bg-muted/50 hover:text-foreground"
            >
              {t('+{count} more', { count: hiddenCount })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

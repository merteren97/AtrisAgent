import { useState } from 'react';
import { formatRuntimeCliLabel, type RuntimeType } from '@atris-agent-code/domain';
import { ChevronDown, ChevronUp, Loader2, MessageSquareText, Square, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { RuntimeBrandIcon } from '@/components/runtime/runtime-brand-icon';
import { apiRequest } from '@/lib/api-client';
import { useI18n } from '@/stores/language-store';
import type { ManualSwarmMember, ManualSwarmSummary } from '@/stores/manual-store';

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
  return member.role !== 'coordinator' && Boolean(member.accessMode || member.runtimeType);
}

function memberDotClass(member: ManualSwarmMember): string {
  if (member.failed) return 'bg-destructive';
  if (member.state === 'killed' || member.state === 'stopped') return 'bg-muted-foreground/50';
  if (member.state === 'working') return 'bg-primary animate-pulse';
  if (member.completedSignaled) return 'bg-emerald-400';
  return 'bg-amber-400';
}

function memberStatusLabel(member: ManualSwarmMember): string {
  if (member.failed) return 'Failed';
  if (member.state === 'killed') return 'Killed';
  if (member.state === 'stopped') return 'Stopped';
  if (member.state === 'working') return 'Working';
  if (member.completedSignaled) return 'Done';
  return 'Waiting';
}

function shortModel(model?: string): string | undefined {
  if (!model) return undefined;
  return model.replace(/^gemini-\d+-/i, '').replace(/-medium$/i, ' med').replace(/-high$/i, ' high');
}

export function ManualSwarmPanel({
  agentId,
  swarm,
  compact = false,
  onOpenOverview,
  onOpenBoard,
  onInspectWorker,
}: {
  agentId?: string;
  swarm: ManualSwarmSummary;
  compact?: boolean;
  onOpenOverview: () => void;
  onOpenBoard: () => void;
  onInspectWorker: (conversationId: string, label: string) => void;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);

  const workers = swarm.members.filter((m) => m.role !== 'coordinator');
  const workingCount = workers.filter((m) => m.state === 'working').length;
  const waitingCount = workers.filter((m) => m.state === 'waiting' && !m.completedSignaled && !m.failed).length;
  const doneCount = workers.filter((m) => m.state === 'waiting' && Boolean(m.completedSignaled) && !m.failed).length;
  const failedCount = workers.filter((m) => Boolean(m.failed)).length;
  const stoppedCount = workers.filter((m) => !m.failed && (m.state === 'stopped' || m.state === 'killed')).length;

  const counts = [
    workingCount ? t('{count} working', { count: workingCount }) : null,
    waitingCount ? t('{count} waiting', { count: waitingCount }) : null,
    doneCount ? t('{count} done', { count: doneCount }) : null,
    failedCount ? t('{count} failed', { count: failedCount }) : null,
    stoppedCount ? t('{count} stopped', { count: stoppedCount }) : null,
  ].filter(Boolean).join(' · ');

  const title = swarm.title || swarm.goal?.title || t('Active Swarm');

  const handleStopWorker = async (member: ManualSwarmMember) => {
    if (!agentId || stoppingId) return;
    setStoppingId(member.conversationId);
    setStopError(null);
    try {
      await apiRequest(
        `/manual/agents/${encodeURIComponent(agentId)}/subagents/${encodeURIComponent(member.conversationId)}/stop`,
        { method: 'POST', body: JSON.stringify({}) },
      );
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error));
    } finally {
      setStoppingId((current) => (current === member.conversationId ? null : current));
    }
  };

  return (
    <div
      className={
        compact
          ? 'w-full shrink-0 border-b border-border/60 bg-card/40 px-4 py-1.5'
          : 'mx-auto w-full max-w-3xl shrink-0 border-b border-border/40 px-6 py-2'
      }
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="flex min-w-0 items-center gap-2 text-left text-xs hover:text-foreground"
        >
          <Users className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium text-foreground">{title}</span>
          {counts && (
            <span className="hidden shrink-0 text-[11px] text-muted-foreground sm:inline">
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
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={onOpenBoard}
          >
            <MessageSquareText className="h-3 w-3 text-primary" />
            {t('Board ({count})', { count: swarm.totalBoardCount })}
          </Button>
        </div>
      </div>

      {stopError && (
        <p role="alert" className="mt-1 truncate text-[11px] text-destructive">
          {stopError}
        </p>
      )}

      {!collapsed && (swarm.members.length > 0 || swarm.subagents.length > 0) && (
        <div className="mt-2 flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {swarm.members.map((member) => {
            const isCoordinator = member.role === 'coordinator';
            const modelBadge = shortModel(member.model);
            const statusText = t(memberStatusLabel(member));
            const runtime = asRuntimeType(member.runtimeType);
            const managedWorking = Boolean(agentId) && isManagedWorker(member) && member.state === 'working';
            const stopping = stoppingId === member.conversationId;
            const tooltip = [
              member.name,
              runtime ? formatRuntimeCliLabel(runtime) : undefined,
              statusText,
              member.model,
              member.statusMessage,
              member.error,
              member.task,
            ]
              .filter(Boolean)
              .join(' · ');

            return (
              <div
                key={member.conversationId || member.name}
                className={`inline-flex shrink-0 items-center rounded-lg border text-[11px] transition-colors ${
                  member.failed
                    ? 'border-destructive/50 bg-destructive/10 text-foreground'
                    : 'border-border/70 bg-muted/30 text-foreground hover:border-primary/40 hover:bg-muted/60'
                }`}
              >
                <button
                  type="button"
                  title={tooltip}
                  onClick={() => {
                    if (isCoordinator) onOpenOverview();
                    else onInspectWorker(member.conversationId, member.name);
                  }}
                  className="inline-flex min-w-0 items-center gap-1.5 px-2 py-1 text-left"
                >
                  <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${memberDotClass(member)}`} />
                  {runtime && (
                    <RuntimeBrandIcon
                      runtimeId={runtime}
                      title={formatRuntimeCliLabel(runtime)}
                      className="h-3 w-3 shrink-0 text-primary"
                    />
                  )}
                  <span className="font-medium">{member.name}</span>
                  {isCoordinator && (
                    <span className="rounded bg-primary/15 px-1 text-[9px] font-medium text-primary">
                      {t('coord')}
                    </span>
                  )}
                  {member.failed && (
                    <span
                      title={member.error || t('Worker failed')}
                      className="rounded bg-destructive/20 px-1 py-0.2 text-[9px] font-semibold text-destructive"
                    >
                      {t('Failed')}
                    </span>
                  )}
                  {modelBadge && (
                    <span className="text-[10px] text-muted-foreground">{modelBadge}</span>
                  )}
                  {member.statusMessage && (
                    <span className="hidden max-w-[140px] truncate text-[10px] text-muted-foreground md:inline">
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
                    className="mr-1 inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10px] font-medium text-destructive hover:bg-destructive/15 disabled:opacity-50"
                  >
                    {stopping ? (
                      <Loader2 className="h-2.5 w-2.5 animate-spin" />
                    ) : (
                      <Square className="h-2.5 w-2.5 fill-current" />
                    )}
                    <span>{t('Stop')}</span>
                  </button>
                )}
              </div>
            );
          })}

          {swarm.subagents
            .filter((s) => !swarm.members.some((m) => m.conversationId === s.conversationId))
            .map((sub) => (
              <button
                key={sub.conversationId}
                type="button"
                title={`${sub.role}${sub.model ? ` · ${sub.model}` : ''}`}
                onClick={() => onInspectWorker(sub.conversationId, sub.role)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-2 py-1 text-[11px] text-foreground transition-colors hover:border-primary/40 hover:bg-muted/60"
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${
                    sub.state === 'alive' ? 'bg-primary animate-pulse' : 'bg-muted-foreground/50'
                  }`}
                />
                <span className="font-medium">{sub.role}</span>
                {sub.model && (
                  <span className="text-[10px] text-muted-foreground">{shortModel(sub.model)}</span>
                )}
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

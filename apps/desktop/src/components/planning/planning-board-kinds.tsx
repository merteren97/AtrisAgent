import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  GitFork,
  Minus,
  Scale,
  ShieldAlert,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
  XCircle,
  Zap,
} from 'lucide-react';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { useI18n } from '@/stores/language-store';
import type { PlanningBoardItem, PlanningBoardStatus } from '@/stores/planning-store';
import { BoardActions, BoardStatus, type CardActions } from './planning-board-content';
import { CorruptNodeNotice, PlanningCardErrorBoundary } from './planning-recovery-panel';

/**
 * Lightweight inline parser that renders `code` spans inside titles as clean monospace chips
 * without breaking wrapping or links.
 */
export function InlineCodeText({ text, className }: { text: string; className?: string }) {
  if (!text || !text.includes('`')) {
    return <span className={className}>{text}</span>;
  }
  const parts: Array<{ code: boolean; value: string }> = [];
  const regex = /`([^`\n]+)`/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) parts.push({ code: false, value: text.slice(last, match.index) });
    parts.push({ code: true, value: match[1] });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ code: false, value: text.slice(last) });
  return (
    <span className={className}>
      {parts.map((part, idx) =>
        part.code ? (
          <code
            key={idx}
            className="rounded-md border border-border/50 bg-muted/70 px-1.5 py-0.5 font-mono text-[0.84em] font-medium text-foreground/90 [overflow-wrap:anywhere]"
          >
            {part.value}
          </code>
        ) : (
          <span key={idx}>{part.value}</span>
        ),
      )}
    </span>
  );
}

interface KindSectionProps {
  items: PlanningBoardItem[];
  workspaceId: string;
  planId: string;
  workspacePath?: string;
  disabled: boolean;
  onOpen: (item: PlanningBoardItem) => void;
  actions: (item: PlanningBoardItem, index: number) => CardActions;
  onRepaired?: () => void;
  onOpenHistory?: () => void;
}

const SEVERITY_META = {
  must: {
    border: 'border-l-rose-500',
    badge: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
    label: 'Mandatory',
  },
  should: {
    border: 'border-l-amber-500',
    badge: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    label: 'Recommended',
  },
  info: {
    border: 'border-l-sky-500',
    badge: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
    label: 'Guideline',
  },
} as const;

export function RulesSectionView({
  items,
  workspaceId,
  planId,
  workspacePath,
  disabled,
  onOpen,
  actions,
  onRepaired,
  onOpenHistory,
}: KindSectionProps) {
  const { t } = useI18n();
  if (!items.length) return null;
  return (
    <div className="space-y-3">
      {items.map((item, index) => {
        const sev = item.meta?.severity;
        const style = sev ? SEVERITY_META[sev] : null;
        const borderClass = style ? style.border : 'border-l-primary/50';
        const indexLabel = String(index + 1).padStart(2, '0');
        return (
          <PlanningCardErrorBoundary key={item.id} title={item.title}>
            <article
              draggable={!disabled}
              onDragStart={event => {
                event.dataTransfer.setData('application/x-atris-item', item.id);
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={event => {
                if (!disabled && event.dataTransfer.types.includes('application/x-atris-item')) {
                  event.preventDefault();
                }
              }}
              onDrop={event => {
                const source = event.dataTransfer.getData('application/x-atris-item');
                if (source && !disabled) {
                  event.preventDefault();
                  actions(item, index).onReorder(source);
                }
              }}
              className={`group rounded-xl border border-l-[3px] bg-card/90 px-4 py-3.5 transition-colors ${borderClass} ${
                item.corrupt ? 'border-amber-500/40' : 'border-border/70 hover:border-border'
              }`}
            >
              <div className="min-w-0 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="rounded-md border border-border/50 bg-muted/40 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-muted-foreground/90"
                    >
                      {indexLabel}
                    </span>
                    {style && (
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${style.badge}`}
                      >
                        <ShieldCheck className="h-3 w-3 shrink-0" />
                        {t(style.label)}
                      </span>
                    )}
                    {item.status && <BoardStatus status={item.status} />}
                  </div>
                  <div className="ml-auto shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                    <BoardActions title={item.title} {...actions(item, index)} />
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onOpen(item)}
                  className="block w-full min-w-0 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <h3 className="text-[15px] font-semibold leading-snug tracking-[-0.01em] text-foreground [overflow-wrap:anywhere] group-hover:text-primary">
                    <InlineCodeText text={item.title} />
                  </h3>
                </button>

                {item.meta?.enforcement && (
                  <div className="flex items-start gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs leading-5 text-foreground/85">
                    <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 [overflow-wrap:anywhere]">{item.meta.enforcement}</span>
                  </div>
                )}

                {item.meta?.scope && item.meta.scope.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.meta.scope.map(chip => (
                      <span
                        key={chip}
                        className="rounded-md border border-border/60 bg-background/60 px-2 py-0.5 font-mono text-[10.5px] font-medium text-muted-foreground"
                      >
                        {chip}
                      </span>
                    ))}
                  </div>
                )}

                {item.body && (
                  <div className="min-w-0 overflow-x-auto pt-1">
                    <MarkdownContent
                      content={item.body}
                      workspaceId={workspaceId}
                      planId={planId}
                      cwd={workspacePath}
                      className="text-[13px] leading-6 text-muted-foreground"
                    />
                  </div>
                )}

                {item.corrupt && onRepaired && (
                  <CorruptNodeNotice
                    workspaceId={workspaceId}
                    planId={planId}
                    nodeId={item.id}
                    title={item.title}
                    error={item.bodyError}
                    onRepaired={onRepaired}
                    onOpenHistory={onOpenHistory}
                  />
                )}
              </div>
            </article>
          </PlanningCardErrorBoundary>
        );
      })}
    </div>
  );
}

const IMPACT_STYLES = {
  critical: 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300',
  high: 'border-orange-500/35 bg-orange-500/10 text-orange-700 dark:text-orange-300',
  medium: 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  low: 'border-border bg-muted/40 text-muted-foreground',
} as const;

const LIKELIHOOD_STYLES = {
  high: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
  medium: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  low: 'border-border bg-muted/40 text-muted-foreground',
} as const;

const LEVEL_LABELS: Record<'low' | 'medium' | 'high' | 'critical', string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  critical: 'Critical',
};

export function RisksSectionView({
  items,
  workspaceId,
  planId,
  workspacePath,
  disabled,
  onOpen,
  actions,
  onRepaired,
  onOpenHistory,
}: KindSectionProps) {
  const { t } = useI18n();
  if (!items.length) return null;
  return (
    <div className="space-y-3">
      {items.map((item, index) => {
        const impact = item.meta?.impact;
        const likelihood = item.meta?.likelihood;
        const hasMitigation = Boolean(item.meta?.mitigation);
        const hasKillSwitch = Boolean(item.meta?.killSwitch);
        const hasCallout = hasMitigation || hasKillSwitch;
        return (
          <PlanningCardErrorBoundary key={item.id} title={item.title}>
            <article
              draggable={!disabled}
              onDragStart={event => {
                event.dataTransfer.setData('application/x-atris-item', item.id);
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={event => {
                if (!disabled && event.dataTransfer.types.includes('application/x-atris-item')) {
                  event.preventDefault();
                }
              }}
              onDrop={event => {
                const source = event.dataTransfer.getData('application/x-atris-item');
                if (source && !disabled) {
                  event.preventDefault();
                  actions(item, index).onReorder(source);
                }
              }}
              className={`group rounded-xl border bg-card/90 px-4 py-3.5 transition-colors ${
                item.corrupt
                  ? 'border-amber-500/40'
                  : impact === 'critical'
                    ? 'border-rose-500/35 hover:border-rose-500/55'
                    : 'border-border/70 hover:border-border'
              }`}
            >
              <div className="min-w-0 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <AlertTriangle
                      className={`h-3.5 w-3.5 shrink-0 ${
                        impact === 'critical'
                          ? 'text-rose-500'
                          : impact === 'high'
                            ? 'text-orange-500'
                            : 'text-amber-500'
                      }`}
                    />
                    {impact && (
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${IMPACT_STYLES[impact]}`}
                      >
                        {t('Impact')}: {t(LEVEL_LABELS[impact])}
                      </span>
                    )}
                    {likelihood && (
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${LIKELIHOOD_STYLES[likelihood]}`}
                      >
                        {t('Likelihood')}: {t(LEVEL_LABELS[likelihood])}
                      </span>
                    )}
                    {item.status && <BoardStatus status={item.status} />}
                  </div>
                  <div className="ml-auto shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                    <BoardActions title={item.title} {...actions(item, index)} />
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onOpen(item)}
                  className="block w-full min-w-0 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <h3 className="text-[15px] font-semibold leading-snug tracking-[-0.01em] text-foreground [overflow-wrap:anywhere] group-hover:text-primary">
                    <InlineCodeText text={item.title} />
                  </h3>
                </button>

                {item.body && (
                  <div className="min-w-0 overflow-x-auto pt-0.5">
                    <MarkdownContent
                      content={item.body}
                      workspaceId={workspaceId}
                      planId={planId}
                      cwd={workspacePath}
                      className="text-[13px] leading-6 text-muted-foreground"
                    />
                  </div>
                )}

                {hasCallout && (
                  <div
                    className={`grid gap-2.5 ${
                      hasMitigation && hasKillSwitch ? '@min-[560px]/board:grid-cols-2' : ''
                    }`}
                  >
                    {item.meta?.mitigation && (
                      <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-xs leading-5">
                        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                        <div className="min-w-0 [overflow-wrap:anywhere]">
                          <span className="font-semibold text-foreground">{t('Mitigation')}: </span>
                          <span className="text-foreground/85">{item.meta.mitigation}</span>
                        </div>
                      </div>
                    )}
                    {item.meta?.killSwitch && (
                      <div className="flex items-start gap-2 rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2 text-xs leading-5">
                        <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
                        <div className="min-w-0 [overflow-wrap:anywhere]">
                          <span className="font-semibold text-foreground">{t('Kill-switch')}: </span>
                          <span className="text-foreground/85">{item.meta.killSwitch}</span>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {item.corrupt && onRepaired && (
                  <CorruptNodeNotice
                    workspaceId={workspaceId}
                    planId={planId}
                    nodeId={item.id}
                    title={item.title}
                    error={item.bodyError}
                    onRepaired={onRepaired}
                    onOpenHistory={onOpenHistory}
                  />
                )}
              </div>
            </article>
          </PlanningCardErrorBoundary>
        );
      })}
    </div>
  );
}

const DECISION_STYLES = {
  accepted: {
    className: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    icon: CheckCircle2,
    label: 'Accepted',
  },
  proposed: {
    className: 'border-blue-500/35 bg-blue-500/10 text-blue-700 dark:text-blue-300',
    icon: Scale,
    label: 'Proposed',
  },
  superseded: {
    className: 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    icon: GitFork,
    label: 'Superseded',
  },
  rejected: {
    className: 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300',
    icon: XCircle,
    label: 'Rejected',
  },
} as const;

export function DecisionsSectionView({
  items,
  workspaceId,
  planId,
  workspacePath,
  disabled,
  onOpen,
  actions,
  onRepaired,
  onOpenHistory,
}: KindSectionProps) {
  const { t } = useI18n();
  if (!items.length) return null;
  return (
    <div className="space-y-3">
      {items.map((item, index) => {
        const state = item.meta?.decisionState || 'proposed';
        const style = DECISION_STYLES[state];
        const StateIcon = style.icon;
        return (
          <PlanningCardErrorBoundary key={item.id} title={item.title}>
            <article
              draggable={!disabled}
              onDragStart={event => {
                event.dataTransfer.setData('application/x-atris-item', item.id);
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={event => {
                if (!disabled && event.dataTransfer.types.includes('application/x-atris-item')) {
                  event.preventDefault();
                }
              }}
              onDrop={event => {
                const source = event.dataTransfer.getData('application/x-atris-item');
                if (source && !disabled) {
                  event.preventDefault();
                  actions(item, index).onReorder(source);
                }
              }}
              className={`group rounded-xl border bg-card/90 px-4 py-3.5 transition-colors ${
                item.corrupt ? 'border-amber-500/40' : 'border-border/70 hover:border-border'
              }`}
            >
              <div className="min-w-0 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span
                      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${style.className}`}
                    >
                      <StateIcon className="h-3 w-3 shrink-0" />
                      {t(style.label)}
                    </span>
                    {item.status && <BoardStatus status={item.status} />}
                  </div>
                  <div className="ml-auto shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                    <BoardActions title={item.title} {...actions(item, index)} />
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onOpen(item)}
                  className="block w-full min-w-0 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <h3 className="text-[15px] font-semibold leading-snug tracking-[-0.01em] text-foreground [overflow-wrap:anywhere] group-hover:text-primary">
                    <InlineCodeText text={item.title} />
                  </h3>
                </button>

                {item.meta?.rationale && (
                  <div className="rounded-r-lg border-l-2 border-primary/40 bg-muted/25 px-3.5 py-2.5 text-xs leading-5">
                    <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      {t('Rationale')}
                    </p>
                    <p className="text-foreground/90 [overflow-wrap:anywhere]">{item.meta.rationale}</p>
                  </div>
                )}

                {item.meta?.alternatives && item.meta.alternatives.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="font-medium text-muted-foreground">{t('Alternatives considered')}:</span>
                    {item.meta.alternatives.map(alt => (
                      <span
                        key={alt}
                        className="rounded-full border border-border/70 bg-background/60 px-2.5 py-0.5 text-muted-foreground [overflow-wrap:anywhere]"
                      >
                        {alt}
                      </span>
                    ))}
                  </div>
                )}

                {item.body && (
                  <div className="min-w-0 overflow-x-auto pt-0.5">
                    <MarkdownContent
                      content={item.body}
                      workspaceId={workspaceId}
                      planId={planId}
                      cwd={workspacePath}
                      className="text-[13px] leading-6 text-muted-foreground"
                    />
                  </div>
                )}

                {item.corrupt && onRepaired && (
                  <CorruptNodeNotice
                    workspaceId={workspaceId}
                    planId={planId}
                    nodeId={item.id}
                    title={item.title}
                    error={item.bodyError}
                    onRepaired={onRepaired}
                    onOpenHistory={onOpenHistory}
                  />
                )}
              </div>
            </article>
          </PlanningCardErrorBoundary>
        );
      })}
    </div>
  );
}

const VERDICT_ACCENT = {
  pass: 'bg-emerald-500',
  warn: 'bg-amber-500',
  fail: 'bg-rose-500',
  info: 'bg-primary',
} as const;

export function MetricsSectionView({
  items,
  workspaceId,
  planId,
  disabled,
  onOpen,
  actions,
  onRepaired,
  onOpenHistory,
}: KindSectionProps) {
  const { t } = useI18n();
  if (!items.length) return null;
  return (
    <div className="grid gap-3.5 @min-[480px]/board:grid-cols-2 @min-[920px]/board:grid-cols-3">
      {items.map((item, index) => {
        const metric = item.meta?.metric;
        const verdict = item.meta?.verdict;
        const accentBar = verdict ? VERDICT_ACCENT[verdict] : item.status === 'done' ? 'bg-emerald-500' : item.status === 'blocked' ? 'bg-rose-500' : 'bg-primary';
        const progress = typeof metric?.progress === 'number'
          ? Math.max(0, Math.min(100, metric.progress))
          : null;
        const TrendIcon =
          metric?.trend === 'up'
            ? TrendingUp
            : metric?.trend === 'down'
              ? TrendingDown
              : Minus;
        const trendColor =
          metric?.trend === 'up'
            ? 'text-emerald-600 dark:text-emerald-400'
            : metric?.trend === 'down'
              ? 'text-rose-600 dark:text-rose-400'
              : 'text-muted-foreground';
        return (
          <PlanningCardErrorBoundary key={item.id} title={item.title}>
            <article
              draggable={!disabled}
              onDragStart={event => {
                event.dataTransfer.setData('application/x-atris-item', item.id);
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={event => {
                if (!disabled && event.dataTransfer.types.includes('application/x-atris-item')) {
                  event.preventDefault();
                }
              }}
              onDrop={event => {
                const source = event.dataTransfer.getData('application/x-atris-item');
                if (source && !disabled) {
                  event.preventDefault();
                  actions(item, index).onReorder(source);
                }
              }}
              className={`group flex flex-col overflow-hidden rounded-xl border bg-card transition-colors ${
                item.corrupt ? 'border-amber-500/40' : 'border-border/70 hover:border-primary/40'
              }`}
            >
              <div className={`h-1 w-full ${accentBar}`} aria-hidden="true" />
              <div className="flex flex-1 flex-col p-4">
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onOpen(item)}
                    className="min-w-0 flex-1 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <h3 className="break-words text-xs font-medium text-muted-foreground group-hover:text-foreground">
                      <InlineCodeText text={item.title} />
                    </h3>
                  </button>
                  <div className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                    <BoardActions title={item.title} {...actions(item, index)} />
                  </div>
                </div>

                {metric ? (
                  <div className="mt-2.5 flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                    <span className="text-2xl font-bold tracking-tight tabular-nums text-foreground [overflow-wrap:anywhere]">
                      {metric.value}
                    </span>
                    {metric.unit && (
                      <span className="text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]">{metric.unit}</span>
                    )}
                    {metric.trend && (
                      <TrendIcon className={`ml-auto h-4 w-4 shrink-0 ${trendColor}`} aria-label={t('Trend')} />
                    )}
                  </div>
                ) : (
                  <p className="mt-2.5 text-sm font-medium text-muted-foreground">—</p>
                )}

                {metric?.target && (
                  <p className="mt-1 text-[11px] text-muted-foreground tabular-nums">
                    {t('Target')}: <span className="font-medium text-foreground/85">{metric.target}</span>
                  </p>
                )}

                {progress !== null && (
                  <div className="mt-3 space-y-1">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={`h-full rounded-full transition-all ${accentBar}`}
                        style={{ width: `${progress}%` }}
                      />
                    </div>
                    <p className="text-right text-[10px] font-medium tabular-nums text-muted-foreground">
                      {progress}%
                    </p>
                  </div>
                )}

                {item.body && (
                  <p className="mt-2 line-clamp-2 text-xs leading-5 text-muted-foreground">
                    {item.body.replace(/^#{1,6}\s+/gm, '').trim()}
                  </p>
                )}

                {item.corrupt && onRepaired && (
                  <div className="mt-2">
                    <CorruptNodeNotice
                      workspaceId={workspaceId}
                      planId={planId}
                      nodeId={item.id}
                      title={item.title}
                      error={item.bodyError}
                      onRepaired={onRepaired}
                      onOpenHistory={onOpenHistory}
                    />
                  </div>
                )}

                {item.status && (
                  <div className="mt-auto pt-3">
                    <BoardStatus status={item.status} />
                  </div>
                )}
              </div>
            </article>
          </PlanningCardErrorBoundary>
        );
      })}
    </div>
  );
}

function statusDerivedProgress(status?: PlanningBoardStatus): number {
  switch (status) {
    case 'done':
      return 100;
    case 'review':
      return 80;
    case 'in-progress':
      return 45;
    case 'blocked':
      return 20;
    default:
      return 0;
  }
}

export function RoadmapSectionView({
  items,
  workspaceId,
  planId,
  workspacePath,
  disabled,
  onOpen,
  actions,
  onRepaired,
  onOpenHistory,
}: KindSectionProps) {
  const { t } = useI18n();
  if (!items.length) return null;
  return (
    <div className="space-y-3">
      {items.map((item, index) => {
        const progress =
          typeof item.meta?.progress === 'number'
            ? Math.max(0, Math.min(100, item.meta.progress))
            : statusDerivedProgress(item.status);
        const barColor =
          item.status === 'done'
            ? 'bg-emerald-500'
            : item.status === 'blocked'
              ? 'bg-rose-500'
              : item.status === 'review'
                ? 'bg-amber-500'
                : 'bg-primary';
        return (
          <PlanningCardErrorBoundary key={item.id} title={item.title}>
            <article
              draggable={!disabled}
              onDragStart={event => {
                event.dataTransfer.setData('application/x-atris-item', item.id);
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={event => {
                if (!disabled && event.dataTransfer.types.includes('application/x-atris-item')) {
                  event.preventDefault();
                }
              }}
              onDrop={event => {
                const source = event.dataTransfer.getData('application/x-atris-item');
                if (source && !disabled) {
                  event.preventDefault();
                  actions(item, index).onReorder(source);
                }
              }}
              className={`group rounded-xl border bg-card/90 px-4 py-3.5 transition-colors ${
                item.corrupt ? 'border-amber-500/40' : 'border-border/70 hover:border-primary/40'
              }`}
            >
              <div className="min-w-0 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {item.meta?.phase && (
                      <span className="inline-flex shrink-0 items-center rounded-md border border-primary/25 bg-primary/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-primary">
                        {item.meta.phase}
                      </span>
                    )}
                    {item.meta?.targetDate && (
                      <span
                        title={t('Target date')}
                        className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/35 px-2 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground"
                      >
                        <Calendar className="h-3 w-3 shrink-0" />
                        {item.meta.targetDate}
                      </span>
                    )}
                    {item.status && <BoardStatus status={item.status} />}
                  </div>
                  <div className="ml-auto shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                    <BoardActions title={item.title} {...actions(item, index)} />
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onOpen(item)}
                  className="block w-full min-w-0 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <h3 className="text-[15px] font-semibold leading-snug tracking-[-0.01em] text-foreground [overflow-wrap:anywhere] group-hover:text-primary">
                    <InlineCodeText text={item.title} />
                  </h3>
                </button>

                {(typeof item.meta?.progress === 'number' || item.status) && (
                  <div className="flex items-center gap-3">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                      <div
                        className={`h-full rounded-full transition-all ${barColor}`}
                        style={{ width: `${progress}%` }}
                      />
                    </div>
                    <span className="w-9 shrink-0 text-right text-[11px] font-medium tabular-nums text-muted-foreground">
                      {progress}%
                    </span>
                  </div>
                )}

                {item.body && (
                  <div className="min-w-0 overflow-x-auto pt-0.5">
                    <MarkdownContent
                      content={item.body}
                      workspaceId={workspaceId}
                      planId={planId}
                      cwd={workspacePath}
                      className="text-[13px] leading-6 text-muted-foreground"
                    />
                  </div>
                )}

                {item.corrupt && onRepaired && (
                  <CorruptNodeNotice
                    workspaceId={workspaceId}
                    planId={planId}
                    nodeId={item.id}
                    title={item.title}
                    error={item.bodyError}
                    onRepaired={onRepaired}
                    onOpenHistory={onOpenHistory}
                  />
                )}
              </div>
            </article>
          </PlanningCardErrorBoundary>
        );
      })}
    </div>
  );
}

/**
 * Renders structured metadata cards/chips for specialized board item kinds
 * (`rules`, `risks`, `decisions`, `metrics`, `roadmap`) inside ItemReading.
 */
export function ItemKindMetaSummary({ meta }: { meta?: PlanningBoardItem['meta'] }) {
  const { t } = useI18n();
  if (!meta) return null;

  const hasRules = Boolean(meta.severity || meta.enforcement || (meta.scope && meta.scope.length > 0));
  const hasRisks = Boolean(meta.impact || meta.likelihood || meta.mitigation || meta.killSwitch);
  const hasDecisions = Boolean(meta.decisionState || meta.rationale || (meta.alternatives && meta.alternatives.length > 0));
  const hasMetric = Boolean(meta.metric?.value);
  const hasRoadmap = Boolean(meta.phase || meta.targetDate || typeof meta.progress === 'number');

  if (!hasRules && !hasRisks && !hasDecisions && !hasMetric && !hasRoadmap) return null;

  const sevStyle = meta.severity ? SEVERITY_META[meta.severity] : null;
  const decisionStyle = meta.decisionState ? DECISION_STYLES[meta.decisionState] : null;
  const DecisionIcon = decisionStyle?.icon;
  const metric = meta.metric;
  const metricProgress =
    typeof metric?.progress === 'number' && Number.isFinite(metric.progress)
      ? Math.max(0, Math.min(100, metric.progress))
      : null;
  const TrendIcon =
    metric?.trend === 'up'
      ? TrendingUp
      : metric?.trend === 'down'
        ? TrendingDown
        : Minus;
  const trendColor =
    metric?.trend === 'up'
      ? 'text-emerald-600 dark:text-emerald-400'
      : metric?.trend === 'down'
        ? 'text-rose-600 dark:text-rose-400'
        : 'text-muted-foreground';
  const roadmapProgress =
    typeof meta.progress === 'number' && Number.isFinite(meta.progress)
      ? Math.max(0, Math.min(100, meta.progress))
      : null;
  const accentBar = meta.verdict ? VERDICT_ACCENT[meta.verdict] : 'bg-primary';

  return (
    <div className="space-y-3">
      {hasRules && (
        <div className="space-y-2.5 rounded-xl border border-border/70 bg-muted/15 p-3.5 text-xs">
          {sevStyle && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${sevStyle.badge}`}
              >
                <ShieldCheck className="h-3 w-3 shrink-0" />
                {t(sevStyle.label)}
              </span>
            </div>
          )}
          {meta.enforcement && (
            <div className="flex items-start gap-2 rounded-lg border border-border/60 bg-background/70 px-3 py-2 text-[12px] leading-5 text-foreground/85">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <span className="mr-1 font-medium text-muted-foreground">{t('Enforcement')}:</span>
                {meta.enforcement}
              </div>
            </div>
          )}
          {meta.scope && meta.scope.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-muted-foreground">{t('Scope')}:</span>
              {meta.scope.map(chip => (
                <span
                  key={chip}
                  className="rounded-md border border-border/60 bg-background/70 px-2 py-0.5 font-mono text-[10.5px] font-medium text-muted-foreground"
                >
                  {chip}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {hasRisks && (
        <div className="space-y-2.5 rounded-xl border border-amber-500/25 bg-amber-500/[0.06] p-3.5 text-xs">
          {(meta.impact || meta.likelihood) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {meta.impact && (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${IMPACT_STYLES[meta.impact]}`}
                >
                  {t('Impact')}: {t(LEVEL_LABELS[meta.impact])}
                </span>
              )}
              {meta.likelihood && (
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${LIKELIHOOD_STYLES[meta.likelihood]}`}
                >
                  {t('Likelihood')}: {t(LEVEL_LABELS[meta.likelihood])}
                </span>
              )}
            </div>
          )}
          {meta.mitigation && (
            <div className="flex items-start gap-2 leading-5">
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-semibold text-foreground">{t('Mitigation')}: </span>
                <span className="text-foreground/85">{meta.mitigation}</span>
              </div>
            </div>
          )}
          {meta.killSwitch && (
            <div className="flex items-start gap-2 leading-5">
              <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-semibold text-foreground">{t('Kill-switch')}: </span>
                <span className="text-foreground/85">{meta.killSwitch}</span>
              </div>
            </div>
          )}
        </div>
      )}

      {hasDecisions && (
        <div className="space-y-2.5 rounded-xl border border-border/70 bg-muted/15 p-3.5 text-xs">
          {decisionStyle && DecisionIcon && (
            <div>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${decisionStyle.className}`}
              >
                <DecisionIcon className="h-3 w-3 shrink-0" />
                {t(decisionStyle.label)}
              </span>
            </div>
          )}
          {meta.rationale && (
            <div className="rounded-r-lg border-l-2 border-primary/40 bg-background/60 px-3.5 py-2.5 leading-5">
              <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t('Rationale')}
              </p>
              <p className="text-foreground/90 [overflow-wrap:anywhere]">{meta.rationale}</p>
            </div>
          )}
          {meta.alternatives && meta.alternatives.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="font-medium text-muted-foreground">{t('Alternatives considered')}:</span>
              {meta.alternatives.map(alt => (
                <span
                  key={alt}
                  className="rounded-full border border-border/70 bg-background px-2.5 py-0.5 text-muted-foreground"
                >
                  {alt}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {hasMetric && metric && (
        <div className="overflow-hidden rounded-xl border border-border/70 bg-card">
          <div className={`h-1 w-full ${accentBar}`} aria-hidden="true" />
          <div className="space-y-2 p-4">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
              <span className="text-2xl font-bold tracking-tight tabular-nums text-foreground [overflow-wrap:anywhere]">
                {metric.value}
              </span>
              {metric.unit && (
                <span className="text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]">{metric.unit}</span>
              )}
              {metric.trend && (
                <TrendIcon className={`ml-auto h-4 w-4 shrink-0 ${trendColor}`} aria-label={t('Trend')} />
              )}
            </div>
            {metric.target && (
              <p className="text-xs text-muted-foreground tabular-nums">
                {t('Target')}: <span className="font-medium text-foreground/85">{metric.target}</span>
              </p>
            )}
            {metricProgress !== null && (
              <div className="space-y-1 pt-1">
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full rounded-full transition-all ${accentBar}`}
                    style={{ width: `${metricProgress}%` }}
                  />
                </div>
                <p className="text-right text-[10px] font-medium tabular-nums text-muted-foreground">
                  {metricProgress}%
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {hasRoadmap && (
        <div className="space-y-2.5 rounded-xl border border-border/70 bg-muted/15 p-3.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            {meta.phase && (
              <span className="inline-flex shrink-0 items-center rounded-md border border-primary/25 bg-primary/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-primary">
                {meta.phase}
              </span>
            )}
            {meta.targetDate && (
              <span
                title={t('Target date')}
                className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background px-2 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground"
              >
                <Calendar className="h-3 w-3 shrink-0" />
                {meta.targetDate}
              </span>
            )}
          </div>
          {roadmapProgress !== null && (
            <div className="flex items-center gap-3">
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-all"
                  style={{ width: `${roadmapProgress}%` }}
                />
              </div>
              <span className="w-9 shrink-0 text-right text-[11px] font-medium tabular-nums text-muted-foreground">
                {roadmapProgress}%
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CalendarRange,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleAlert,
  Clock,
  FlaskConical,
  GanttChartSquare,
  GitBranch,
  GitCommitHorizontal,
  ImageIcon,
  Info,
  LayoutList,
  ListFilter,
  Loader2,
  Maximize2,
  MoreHorizontal,
  Pencil,
  Plus,
  Rows3,
  Search,
  Sparkles,
  Tag,
  Trash2,
  Users,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { useI18n } from '@/stores/language-store';
import {
  usePlanningStore,
  type PlanningBoard,
  type PlanningBoardAttachment,
  type PlanningBoardAuthor,
  type PlanningBoardItem,
  type PlanningBoardItemUsage,
  type PlanningBoardMedia,
  type PlanningBoardStatus,
  type PlanningBoardVerdict,
  type PlanningCollaborator,
} from '@/stores/planning-store';
import { InlineCodeText } from './planning-board-kinds';
import { boardStatuses, flattenBoard } from './planning-board-model';
import { usePlanningMediaUrl } from './planning-media';
import { CorruptNodeNotice, PlanningCardErrorBoundary } from './planning-recovery-panel';
import { UserAvatar } from './planning-sharing';
import {
  formatCostUsd,
  formatDurationMs,
  formatTokenCount,
  PlanningTimelineSchedule,
  resolveScheduleDuration,
  usageTotalTokens,
} from './planning-timeline-schedule';

export { formatCostUsd, formatDurationMs, formatTokenCount, usageTotalTokens };

export interface UnifiedTimelineAttachment {
  id: string;
  path: string;
  caption?: string;
  width?: number;
  height?: number;
  alt?: string;
}

export function mergeItemAttachments(
  attachments?: PlanningBoardAttachment[],
  media?: PlanningBoardMedia[],
): UnifiedTimelineAttachment[] {
  const seen = new Set<string>();
  const result: UnifiedTimelineAttachment[] = [];
  for (const att of attachments || []) {
    if (!att.path || seen.has(att.path)) continue;
    seen.add(att.path);
    result.push({
      id: att.id || att.path,
      path: att.path,
      caption: att.caption,
      width: att.width,
      height: att.height,
      alt: att.caption,
    });
  }
  for (const m of media || []) {
    if (!m.path || seen.has(m.path)) continue;
    seen.add(m.path);
    result.push({
      id: m.path,
      path: m.path,
      caption: m.label || m.alt,
      alt: m.alt || m.label,
    });
  }
  return result;
}

function formatRelativeTimelineTime(
  iso: string | undefined,
  t: (k: string, v?: Record<string, string | number>) => string,
): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return t('just now');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t('{n}m ago', { n: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return t('{n}h ago', { n: diffHr });
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return t('{n}d ago', { n: diffDay });
  return new Date(ts).toLocaleDateString();
}

export function TokenUsagePill({ usage }: { usage?: PlanningBoardItemUsage }) {
  const { t } = useI18n();
  const total = usageTotalTokens(usage);
  const hasCost = typeof usage?.costUsd === 'number' && usage.costUsd > 0;
  if (!usage || (total <= 0 && !hasCost)) return null;

  const parts: string[] = [];
  if (total > 0) parts.push(`${formatTokenCount(total)} tok`);
  if (hasCost) parts.push(formatCostUsd(usage.costUsd!));

  return (
    <Tooltip delayDuration={250}>
      <TooltipTrigger asChild>
        <span className="inline-flex shrink-0 cursor-default items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/[0.07] px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-amber-700 dark:text-amber-300">
          <Zap className="h-2.5 w-2.5 shrink-0" />
          {parts.join(' · ')}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-xs space-y-1 text-[11px]">
        <p className="font-semibold text-foreground">{t('Token & cost breakdown')}</p>
        <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 font-mono tabular-nums text-muted-foreground">
          {typeof usage.inputTokens === 'number' && (
            <>
              <span>{t('Input')}:</span>
              <span className="text-right text-foreground">{usage.inputTokens.toLocaleString()}</span>
            </>
          )}
          {typeof usage.outputTokens === 'number' && (
            <>
              <span>{t('Output')}:</span>
              <span className="text-right text-foreground">{usage.outputTokens.toLocaleString()}</span>
            </>
          )}
          {typeof usage.cachedTokens === 'number' && usage.cachedTokens > 0 && (
            <>
              <span>{t('Cached')}:</span>
              <span className="text-right text-foreground">{usage.cachedTokens.toLocaleString()}</span>
            </>
          )}
          {typeof usage.reasoningTokens === 'number' && usage.reasoningTokens > 0 && (
            <>
              <span>{t('Reasoning')}:</span>
              <span className="text-right text-foreground">{usage.reasoningTokens.toLocaleString()}</span>
            </>
          )}
          {total > 0 && (
            <>
              <span className="font-semibold">{t('Total')}:</span>
              <span className="text-right font-semibold text-foreground">{total.toLocaleString()}</span>
            </>
          )}
          {hasCost && (
            <>
              <span className="font-semibold">{t('Cost')}:</span>
              <span className="text-right font-semibold text-foreground">{formatCostUsd(usage.costUsd!)}</span>
            </>
          )}
        </div>
        {(usage.model || usage.provider) && (
          <p className="border-t border-border/60 pt-1 font-mono text-[10px] text-muted-foreground">
            {[usage.provider, usage.model].filter(Boolean).join(' · ')}
          </p>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

function formatTimelineDate(iso: string | undefined, language: 'en' | 'tr'): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(language === 'tr' ? 'tr-TR' : 'en-US', {
      day: 'numeric',
      month: 'short',
      year: date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

function itemTimestamp(item: PlanningBoardItem): number {
  const raw = item.createdAt || item.updatedAt;
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function isImagePath(path: string): boolean {
  return /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(path);
}

function StatusPill({ status }: { status?: PlanningBoardStatus }) {
  const { t } = useI18n();
  const entry = boardStatuses.find(value => value.id === status);
  if (!entry) return null;
  return (
    <Badge variant={entry.variant} className="gap-1 whitespace-nowrap text-[10px] font-medium">
      {status === 'done' ? (
        <Check className="h-2.5 w-2.5" />
      ) : status === 'blocked' ? (
        <CircleAlert className="h-2.5 w-2.5" />
      ) : (
        <Circle className="h-2 w-2 fill-current" />
      )}
      {t(entry.label)}
    </Badge>
  );
}

const VERDICT_STYLES: Record<PlanningBoardVerdict, { className: string; icon: typeof CheckCircle2; label: string }> = {
  pass: {
    className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    icon: CheckCircle2,
    label: 'Pass',
  },
  warn: {
    className: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    icon: AlertTriangle,
    label: 'Warn',
  },
  fail: {
    className: 'border-destructive/30 bg-destructive/10 text-destructive',
    icon: XCircle,
    label: 'Fail',
  },
  info: {
    className: 'border-primary/30 bg-primary/10 text-primary',
    icon: Info,
    label: 'Info',
  },
};

export function PlanningItemAttribution({
  author,
  updatedBy,
  createdAt,
  updatedAt,
  collaborators,
  compact = false,
}: {
  author?: PlanningBoardAuthor;
  updatedBy?: PlanningBoardAuthor;
  createdAt?: string;
  updatedAt?: string;
  collaborators?: PlanningCollaborator[];
  compact?: boolean;
}) {
  const { t, language } = useI18n();
  const displayAuthor = author || updatedBy;
  const collaborator = displayAuthor
    ? collaborators?.find(c => c.userId === displayAuthor.userId)
    : undefined;
  const displayName = displayAuthor?.displayName || collaborator?.displayName;
  const avatarUrl = displayAuthor?.avatarUrl ?? collaborator?.avatarUrl;
  const email = collaborator?.email;
  const formattedCreated = formatTimelineDate(createdAt || updatedAt, language);
  const showUpdated = Boolean(
    updatedAt && createdAt && updatedAt !== createdAt && Math.abs(Date.parse(updatedAt) - Date.parse(createdAt)) > 60_000,
  );

  if (!displayName && !formattedCreated && !displayAuthor?.agentModel) return null;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      {displayName && (
        <UserAvatar
          name={displayName}
          email={email}
          avatarUrl={avatarUrl}
          size={compact ? 'xs' : 'sm'}
          className="shrink-0"
        />
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted-foreground">
        {displayName && formattedCreated ? (
          <span className="truncate">
            {t('Added by {name} · {date}', { name: displayName, date: formattedCreated })}
          </span>
        ) : displayName ? (
          <span className="font-semibold text-foreground">{displayName}</span>
        ) : (
          formattedCreated && <span className="tabular-nums">{formattedCreated}</span>
        )}
        {displayAuthor?.agentModel && (
          <span className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground/80">
            <Sparkles className="h-2.5 w-2.5 text-primary" />
            {displayAuthor.agentModel}
          </span>
        )}
        {showUpdated && !compact && (
          <span className="text-[11px] text-muted-foreground/80 tabular-nums">
            ({t('Updated {date}', { date: formatTimelineDate(updatedAt, language) })})
          </span>
        )}
      </div>
    </div>
  );
}

export function PlanningItemMetaBadges({
  meta,
  activeTag,
  onTagClick,
}: {
  meta?: PlanningBoardItem['meta'];
  activeTag?: string;
  onTagClick?: (tag: string) => void;
}) {
  const { t } = useI18n();
  if (!meta) return null;
  const durationMs = typeof meta.durationMs === 'number' && meta.durationMs > 0 ? meta.durationMs : 0;
  const hasAny = Boolean(
    meta.verdict ||
      meta.commitRef ||
      meta.branch ||
      meta.testSummary ||
      meta.usage ||
      durationMs > 0 ||
      (meta.tags && meta.tags.length > 0),
  );
  if (!hasAny) return null;

  const verdictStyle = meta.verdict ? VERDICT_STYLES[meta.verdict] : null;
  const VerdictIcon = verdictStyle?.icon;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {verdictStyle && VerdictIcon && (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${verdictStyle.className}`}
        >
          <VerdictIcon className="h-3 w-3 shrink-0" />
          {t(verdictStyle.label)}
        </span>
      )}
      {durationMs > 0 && (
        <span
          className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-foreground/90"
          title={t('Duration')}
        >
          <Clock className="h-3 w-3 shrink-0 text-muted-foreground" />
          {formatDurationMs(durationMs, t)}
        </span>
      )}
      {meta.commitRef && (
        <span
          className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground/90"
          title={t('Commit')}
        >
          <GitCommitHorizontal className="h-3 w-3 shrink-0 text-muted-foreground" />
          <span className="max-w-36 truncate">{meta.commitRef}</span>
        </span>
      )}
      {meta.branch && (
        <span
          className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground/90"
          title={t('Branch')}
        >
          <GitBranch className="h-3 w-3 shrink-0 text-muted-foreground" />
          <span className="max-w-44 truncate">{meta.branch}</span>
        </span>
      )}
      {meta.testSummary && (
        <span
          className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/30 px-2 py-0.5 text-[11px] text-muted-foreground"
          title={t('Test summary')}
        >
          <FlaskConical className="h-3 w-3 shrink-0" />
          <span className="max-w-56 truncate">{meta.testSummary}</span>
        </span>
      )}
      <TokenUsagePill usage={meta.usage} />
      {meta.tags?.map(tag => {
        const selected = activeTag === tag;
        if (onTagClick) {
          return (
            <button
              key={tag}
              type="button"
              onClick={() => onTagClick(tag)}
              aria-pressed={selected}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                selected
                  ? 'border-primary bg-primary/15 text-primary'
                  : 'border-border/60 bg-background text-muted-foreground hover:border-primary/40 hover:text-foreground'
              }`}
            >
              <Tag className="h-2.5 w-2.5 shrink-0" />
              {tag}
            </button>
          );
        }
        return (
          <span
            key={tag}
            className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-background px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
          >
            <Tag className="h-2.5 w-2.5 shrink-0" />
            {tag}
          </span>
        );
      })}
    </div>
  );
}

function AttachmentThumb({
  workspaceId,
  planId,
  attachment,
  onClick,
}: {
  workspaceId: string;
  planId: string;
  attachment: UnifiedTimelineAttachment;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const isImg = isImagePath(attachment.path);
  const { url, error } = usePlanningMediaUrl(workspaceId, planId, attachment.path);
  const label = attachment.caption || attachment.path.split('/').pop() || attachment.path;
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex min-w-0 flex-col overflow-hidden rounded-lg border border-border/70 bg-muted/20 text-left transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="relative aspect-[16/10] w-full overflow-hidden bg-muted/40">
        {!isImg ? (
          <div className="flex h-full items-center justify-center text-muted-foreground">
            <ImageIcon className="h-5 w-5" />
          </div>
        ) : url && !error ? (
          <img
            src={url}
            alt={attachment.alt || label}
            loading="lazy"
            decoding="async"
            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
          />
        ) : error ? (
          <div className="flex h-full items-center justify-center gap-1.5 px-2 text-[10px] text-muted-foreground">
            <ImageIcon className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{t('Preview unavailable')}</span>
          </div>
        ) : (
          <div className="flex h-full items-center justify-center">
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          </div>
        )}
      </div>
      {attachment.caption && (
        <span className="truncate px-2 py-1.5 text-[11px] text-muted-foreground" title={attachment.caption}>
          {attachment.caption}
        </span>
      )}
    </button>
  );
}

function LightboxImage({
  workspaceId,
  planId,
  attachment,
}: {
  workspaceId: string;
  planId: string;
  attachment: UnifiedTimelineAttachment;
}) {
  const { t } = useI18n();
  const { url, error } = usePlanningMediaUrl(workspaceId, planId, attachment.path);
  const label = attachment.caption || attachment.path.split('/').pop() || attachment.path;
  if (error) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
        <ImageIcon className="h-5 w-5" />
        <span>{error}</span>
      </div>
    );
  }
  if (!url) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin" />
        <span>{t('Loading preview…')}</span>
      </div>
    );
  }
  return (
    <img
      src={url}
      alt={attachment.alt || label}
      decoding="async"
      className="mx-auto max-h-[calc(100vh-14rem)] max-w-full rounded-lg object-contain"
    />
  );
}

export function PlanningAttachmentGallery({
  workspaceId,
  planId,
  attachments,
  media,
}: {
  workspaceId: string;
  planId: string;
  attachments?: PlanningBoardAttachment[];
  media?: PlanningBoardMedia[];
}) {
  const { t } = useI18n();
  const items = useMemo(() => mergeItemAttachments(attachments, media), [attachments, media]);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  useEffect(() => {
    if (activeIndex === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setActiveIndex(prev => (prev === null ? null : (prev - 1 + items.length) % items.length));
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        setActiveIndex(prev => (prev === null ? null : (prev + 1) % items.length));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeIndex, items.length]);

  if (!items.length) return null;
  const active = activeIndex !== null ? items[activeIndex] : null;
  const gridCols =
    items.length === 1
      ? 'grid-cols-1 max-w-md'
      : items.length === 2
        ? 'grid-cols-2'
        : 'grid-cols-2 @min-[680px]/board:grid-cols-3 @min-[960px]/board:grid-cols-4';

  return (
    <>
      <div className={`grid gap-2.5 ${gridCols}`}>
        {items.map((att, index) => (
          <AttachmentThumb
            key={att.id}
            workspaceId={workspaceId}
            planId={planId}
            attachment={att}
            onClick={() => setActiveIndex(index)}
          />
        ))}
      </div>

      <Dialog open={active !== null} onOpenChange={open => { if (!open) setActiveIndex(null); }}>
        <DialogContent className="w-[calc(100vw-2rem)] max-w-5xl sm:max-w-5xl">
          <DialogTitle className="truncate pr-8 text-sm">
            {active?.caption || active?.path.split('/').pop() || t('Attachment preview')}
          </DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="truncate font-mono">{active?.path}</span>
            {active?.width && active?.height && (
              <span className="tabular-nums">· {active.width} × {active.height}</span>
            )}
            {items.length > 1 && activeIndex !== null && (
              <span className="ml-auto tabular-nums">{activeIndex + 1} / {items.length}</span>
            )}
          </DialogDescription>
          <div className="relative flex min-h-48 items-center justify-center rounded-lg bg-muted/20 p-2">
            {active && <LightboxImage workspaceId={workspaceId} planId={planId} attachment={active} />}
            {items.length > 1 && (
              <>
                <Button
                  type="button"
                  size="icon"
                  variant="secondary"
                  aria-label={t('Previous image')}
                  onClick={() => setActiveIndex(prev => (prev === null ? null : (prev - 1 + items.length) % items.length))}
                  className="absolute left-3 top-1/2 h-9 w-9 -translate-y-1/2 rounded-full bg-background/85 shadow-sm backdrop-blur-sm"
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="secondary"
                  aria-label={t('Next image')}
                  onClick={() => setActiveIndex(prev => (prev === null ? null : (prev + 1) % items.length))}
                  className="absolute right-3 top-1/2 h-9 w-9 -translate-y-1/2 rounded-full bg-background/85 shadow-sm backdrop-blur-sm"
                >
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </>
            )}
          </div>
          {active?.caption && (
            <p className="text-xs leading-5 text-muted-foreground">{active.caption}</p>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

interface TimelineEntry {
  item: PlanningBoardItem;
  sectionPath?: string[];
  sectionTrail?: string[];
}

export interface PlanningTimelineViewProps {
  workspaceId: string;
  planId: string;
  workspacePath?: string;
  items: PlanningBoardItem[];
  collaborators?: PlanningCollaborator[];
  readOnly?: boolean;
  sectionTitle?: string;
  onAddItem?: () => void;
  onOpenItem?: (item: PlanningBoardItem) => void;
  onEditItem?: (item: PlanningBoardItem) => void;
  onDeleteItem?: (item: PlanningBoardItem) => void;
  onRepaired?: () => void;
  onOpenHistory?: () => void;
}

function TimelineFeed({
  workspaceId,
  planId,
  workspacePath,
  entries,
  collaborators,
  readOnly = false,
  showOrigin = false,
  onAddItem,
  onOpenEntry,
  onEditItem,
  onDeleteItem,
  onRepaired,
  onOpenHistory,
}: {
  workspaceId: string;
  planId: string;
  workspacePath?: string;
  entries: TimelineEntry[];
  collaborators?: PlanningCollaborator[];
  readOnly?: boolean;
  showOrigin?: boolean;
  onAddItem?: () => void;
  onOpenEntry?: (entry: TimelineEntry) => void;
  onEditItem?: (item: PlanningBoardItem) => void;
  onDeleteItem?: (item: PlanningBoardItem) => void;
  onRepaired?: () => void;
  onOpenHistory?: () => void;
}) {
  const { t, language } = useI18n();
  const timelineViewMode = usePlanningStore(state => state.timelineViewMode);
  const setTimelineViewMode = usePlanningStore(state => state.setTimelineViewMode);
  const timelineScheduleVariant = usePlanningStore(state => state.timelineScheduleVariant);
  const setTimelineScheduleVariant = usePlanningStore(state => state.setTimelineScheduleVariant);
  const [authorFilter, setAuthorFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<PlanningBoardStatus | ''>('');
  const [tagFilter, setTagFilter] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [modalItemId, setModalItemId] = useState<string | null>(null);
  const modalEntry = useMemo(
    () => (modalItemId ? entries.find(entry => entry.item.id === modalItemId) ?? null : null),
    [entries, modalItemId],
  );

  const toggleExpanded = (key: string) => {
    setExpandedIds(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const authorStats = useMemo(() => {
    const map = new Map<
      string,
      {
        userId: string;
        displayName: string;
        avatarUrl?: string | null;
        color?: string;
        email?: string;
        count: number;
        totalDurationMs: number;
        totalTokens: number;
        inputTokens: number;
        outputTokens: number;
        costUsd: number;
        models: Set<string>;
      }
    >();
    for (const c of collaborators || []) {
      map.set(c.userId, {
        userId: c.userId,
        displayName: c.displayName,
        avatarUrl: c.avatarUrl,
        color: c.color,
        email: c.email,
        count: 0,
        totalDurationMs: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        models: new Set(),
      });
    }
    for (const entry of entries) {
      const a = entry.item.createdBy || entry.item.updatedBy;
      if (!a) continue;
      let stat = map.get(a.userId);
      if (!stat) {
        stat = {
          userId: a.userId,
          displayName: a.displayName,
          avatarUrl: a.avatarUrl,
          count: 0,
          totalDurationMs: 0,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          models: new Set(),
        };
        map.set(a.userId, stat);
      }
      stat.count += 1;
      const { durationMs } = resolveScheduleDuration(entry.item);
      if (durationMs > 0) stat.totalDurationMs += durationMs;
      const usage = entry.item.meta?.usage;
      if (usage) {
        stat.totalTokens += usageTotalTokens(usage);
        stat.inputTokens += usage.inputTokens ?? 0;
        stat.outputTokens += usage.outputTokens ?? 0;
        stat.costUsd += usage.costUsd ?? 0;
        if (usage.model) stat.models.add(usage.model);
      }
      if (a.agentModel) stat.models.add(a.agentModel);
    }
    return Array.from(map.values()).filter(s => s.count > 0 || (collaborators?.some(c => c.userId === s.userId) ?? false));
  }, [collaborators, entries]);

  const totalStats = useMemo(() => {
    let count = 0;
    let totalDurationMs = 0;
    let totalTokens = 0;
    let costUsd = 0;
    for (const entry of entries) {
      count += 1;
      const { durationMs } = resolveScheduleDuration(entry.item);
      if (durationMs > 0) totalDurationMs += durationMs;
      const usage = entry.item.meta?.usage;
      if (usage) {
        totalTokens += usageTotalTokens(usage);
        costUsd += usage.costUsd ?? 0;
      }
    }
    return { count, totalDurationMs, totalTokens, costUsd };
  }, [entries]);

  const availableAuthors = authorStats;

  const availableTags = useMemo(() => {
    const set = new Set<string>();
    for (const entry of entries) {
      for (const tag of entry.item.meta?.tags || []) {
        if (tag.trim()) set.add(tag.trim());
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [entries]);

  const sortedEntries = useMemo(() => {
    return entries
      .map((entry, idx) => ({ entry, idx, ts: itemTimestamp(entry.item) }))
      .sort((a, b) => {
        if (b.ts !== a.ts) return b.ts - a.ts;
        return a.idx - b.idx;
      })
      .map(w => w.entry);
  }, [entries]);

  const filtered = useMemo(() => {
    const terms = searchQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return sortedEntries.filter(entry => {
      const item = entry.item;
      if (authorFilter) {
        const authorId = item.createdBy?.userId || item.updatedBy?.userId;
        if (authorId !== authorFilter) return false;
      }
      if (statusFilter && item.status !== statusFilter) return false;
      if (tagFilter && !(item.meta?.tags || []).includes(tagFilter)) return false;
      if (terms.length > 0) {
        const haystack = [
          item.title,
          item.body,
          item.createdBy?.displayName,
          item.updatedBy?.displayName,
          item.meta?.commitRef,
          item.meta?.branch,
          item.meta?.testSummary,
          item.meta?.tags?.join(' '),
          entry.sectionTrail?.join(' '),
        ]
          .filter(Boolean)
          .join(' ')
          .toLocaleLowerCase();
        if (!terms.every(term => haystack.includes(term))) return false;
      }
      return true;
    });
  }, [sortedEntries, authorFilter, statusFilter, tagFilter, searchQuery]);

  const hasActiveFilters = Boolean(authorFilter || statusFilter || tagFilter || searchQuery.trim());
  const clearFilters = () => {
    setAuthorFilter('');
    setStatusFilter('');
    setTagFilter('');
    setSearchQuery('');
  };

  if (!entries.length) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border/70 px-6 py-12 text-center">
        <Clock className="h-6 w-6 text-muted-foreground/70" />
        <div className="space-y-1">
          <p className="text-sm font-medium">{t('No timeline updates yet')}</p>
          <p className="max-w-sm text-xs leading-5 text-muted-foreground">
            {t('Post progress notes, commits, test results, and screenshots to build a chronological record of this plan.')}
          </p>
        </div>
        {!readOnly && onAddItem && (
          <Button size="sm" variant="outline" className="mt-1 gap-1.5" onClick={onAddItem}>
            <Plus className="h-3.5 w-3.5" />
            {t('Add update')}
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3.5">
      {/* Slim icon-first toolbar */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="relative min-w-36 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              aria-label={t('Filter timeline updates')}
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder={t('Filter by title, author, commit, tag…')}
              className="h-8 border-border/60 bg-muted/20 pl-8 text-xs shadow-none focus-visible:bg-background"
            />
          </div>

          {/* Icon-only Status filter dropdown */}
          <DropdownMenu>
            <Tooltip delayDuration={300}>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    size="icon"
                    variant={statusFilter ? 'secondary' : 'ghost'}
                    aria-label={t('Filter by status')}
                    className={`relative h-8 w-8 shrink-0 ${statusFilter ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    <ListFilter className="h-3.5 w-3.5" />
                    {statusFilter && <span aria-hidden="true" className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-primary" />}
                  </Button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {statusFilter
                  ? `${t('Status')}: ${t(boardStatuses.find(s => s.id === statusFilter)?.label || statusFilter)}`
                  : t('Filter by status')}
              </TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" className="min-w-36">
              <DropdownMenuItem onSelect={() => setStatusFilter('')}>
                <Check className={`mr-2 h-3.5 w-3.5 ${!statusFilter ? 'opacity-100 text-primary' : 'opacity-0'}`} />
                {t('All statuses')}
              </DropdownMenuItem>
              {boardStatuses.map(s => (
                <DropdownMenuItem key={s.id} onSelect={() => setStatusFilter(s.id)}>
                  <Check className={`mr-2 h-3.5 w-3.5 ${statusFilter === s.id ? 'opacity-100 text-primary' : 'opacity-0'}`} />
                  {t(s.label)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Icon-only Tag filter dropdown */}
          {availableTags.length > 0 && (
            <DropdownMenu>
              <Tooltip delayDuration={300}>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      size="icon"
                      variant={tagFilter ? 'secondary' : 'ghost'}
                      aria-label={t('Filter by tag')}
                      className={`relative h-8 w-8 shrink-0 ${tagFilter ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
                    >
                      <Tag className="h-3.5 w-3.5" />
                      {tagFilter && <span aria-hidden="true" className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-primary" />}
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {tagFilter ? `#${tagFilter}` : t('Filter by tag')}
                </TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" className="max-h-60 min-w-36 overflow-y-auto">
                <DropdownMenuItem onSelect={() => setTagFilter('')}>
                  <Check className={`mr-2 h-3.5 w-3.5 ${!tagFilter ? 'opacity-100 text-primary' : 'opacity-0'}`} />
                  {t('All tags')}
                </DropdownMenuItem>
                {availableTags.map(tag => (
                  <DropdownMenuItem key={tag} onSelect={() => setTagFilter(tagFilter === tag ? '' : tag)}>
                    <Check className={`mr-2 h-3.5 w-3.5 ${tagFilter === tag ? 'opacity-100 text-primary' : 'opacity-0'}`} />
                    <span className="truncate">{tag}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border/60" />

          {/* Icon-only View Mode Switcher (Detailed / Minimal / Schedule) */}
          <div
            role="group"
            aria-label={t('Timeline view mode')}
            className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-lg border border-border/70 bg-muted/25 p-0.5"
          >
            {([
              { id: 'detailed' as const, label: t('Detailed'), icon: LayoutList },
              { id: 'compact' as const, label: t('Minimal'), icon: Rows3 },
              { id: 'schedule' as const, label: t('Schedule'), icon: CalendarRange },
            ]).map(mode => {
              const Icon = mode.icon;
              const active = timelineViewMode === mode.id;
              return (
                <Tooltip key={mode.id} delayDuration={250}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={mode.label}
                      aria-pressed={active}
                      onClick={() => setTimelineViewMode(mode.id)}
                      className={`inline-flex h-6.5 w-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        active
                          ? 'bg-background text-primary shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{mode.label}</TooltipContent>
                </Tooltip>
              );
            })}
          </div>

          {/* Inline icon-only Schedule Sub-Variant Switcher when Schedule mode is active */}
          {timelineViewMode === 'schedule' && (
            <div
              role="group"
              aria-label={t('Schedule view variant')}
              className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-lg border border-border/70 bg-muted/25 p-0.5"
            >
              {([
                { id: 'gantt' as const, label: t('Time bars'), icon: GanttChartSquare },
                { id: 'swimlane' as const, label: t('Swimlane'), icon: Users },
                { id: 'calendar' as const, label: t('Calendar'), icon: Calendar },
              ]).map(v => {
                const Icon = v.icon;
                const active = timelineScheduleVariant === v.id;
                return (
                  <Tooltip key={v.id} delayDuration={250}>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label={v.label}
                        aria-pressed={active}
                        onClick={() => setTimelineScheduleVariant(v.id)}
                        className={`inline-flex h-6.5 w-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                          active
                            ? 'bg-background text-primary shadow-xs'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">{v.label}</TooltipContent>
                  </Tooltip>
                );
              })}
            </div>
          )}

          {hasActiveFilters && (
            <Tooltip delayDuration={250}>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={t('Clear filters')}
                  className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
                  onClick={clearFilters}
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('Clear filters')}</TooltipContent>
            </Tooltip>
          )}

          {!readOnly && onAddItem && (
            <Tooltip delayDuration={250}>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="icon"
                  variant="default"
                  aria-label={t('Add update')}
                  className="h-8 w-8 shrink-0"
                  onClick={onAddItem}
                >
                  <Plus className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('Add update')}</TooltipContent>
            </Tooltip>
          )}
        </div>

        {/* Clean borderless contributor stats & active filter chips strip */}
        {(availableAuthors.length > 0 || statusFilter || tagFilter) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {availableAuthors.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => setAuthorFilter('')}
                  aria-pressed={!authorFilter}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    !authorFilter
                      ? 'border-primary/60 bg-primary/10 text-primary'
                      : 'border-border/60 bg-transparent text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {t('All')}
                </button>
                {availableAuthors.map(author => {
                  const selected = authorFilter === author.userId;
                  const metaParts: string[] = [];
                  if (author.count > 0) metaParts.push(String(author.count));
                  if (author.totalDurationMs > 0) metaParts.push(formatDurationMs(author.totalDurationMs, t));
                  if (author.totalTokens > 0) metaParts.push(`${formatTokenCount(author.totalTokens)}`);
                  if (author.costUsd > 0) metaParts.push(formatCostUsd(author.costUsd));
                  const modelsList = Array.from(author.models);
                  return (
                    <Tooltip key={author.userId} delayDuration={300}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() => setAuthorFilter(selected ? '' : author.userId)}
                          aria-pressed={selected}
                          className={`inline-flex items-center gap-1.5 rounded-full border py-0.5 pl-0.5 pr-2.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            selected
                              ? 'border-primary/60 bg-primary/10 text-primary'
                              : 'border-border/60 bg-muted/15 text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          <UserAvatar name={author.displayName} email={author.email} avatarUrl={author.avatarUrl} size="xs" />
                          <span className="max-w-28 truncate text-foreground/90">{author.displayName}</span>
                          {metaParts.length > 0 && (
                            <span className="font-mono text-[10px] tabular-nums opacity-75">
                              · {metaParts.join(' · ')}
                            </span>
                          )}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom" className="max-w-xs space-y-1 text-[11px]">
                        <p className="font-semibold text-foreground">{author.displayName}</p>
                        <p className="text-muted-foreground tabular-nums">
                          {t('{count} updates', { count: author.count })}
                          {author.totalDurationMs > 0 ? ` · ${formatDurationMs(author.totalDurationMs, t)}` : ''}
                        </p>
                        {(author.totalTokens > 0 || author.costUsd > 0) && (
                          <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 font-mono tabular-nums text-muted-foreground">
                            {author.inputTokens > 0 && (
                              <>
                                <span>{t('Input')}:</span>
                                <span className="text-right text-foreground">{author.inputTokens.toLocaleString()}</span>
                              </>
                            )}
                            {author.outputTokens > 0 && (
                              <>
                                <span>{t('Output')}:</span>
                                <span className="text-right text-foreground">{author.outputTokens.toLocaleString()}</span>
                              </>
                            )}
                            {author.totalTokens > 0 && (
                              <>
                                <span>{t('Total')}:</span>
                                <span className="text-right text-foreground">{author.totalTokens.toLocaleString()}</span>
                              </>
                            )}
                            {author.costUsd > 0 && (
                              <>
                                <span>{t('Cost')}:</span>
                                <span className="text-right text-foreground">{formatCostUsd(author.costUsd)}</span>
                              </>
                            )}
                          </div>
                        )}
                        {modelsList.length > 0 && (
                          <p className="border-t border-border/60 pt-1 font-mono text-[10px] text-muted-foreground">
                            {modelsList.join(', ')}
                          </p>
                        )}
                      </TooltipContent>
                    </Tooltip>
                  );
                })}
              </>
            )}

            {/* Removable active status / tag filter chips */}
            {statusFilter && (
              <button
                type="button"
                onClick={() => setStatusFilter('')}
                className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-[10.5px] font-medium text-primary hover:bg-primary/15"
              >
                {t(boardStatuses.find(s => s.id === statusFilter)?.label || statusFilter)}
                <X className="h-2.5 w-2.5" />
              </button>
            )}
            {tagFilter && (
              <button
                type="button"
                onClick={() => setTagFilter('')}
                className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-[10.5px] font-medium text-primary hover:bg-primary/15"
              >
                <Tag className="h-2.5 w-2.5" />
                {tagFilter}
                <X className="h-2.5 w-2.5" />
              </button>
            )}

            {(availableAuthors.length >= 2 || totalStats.totalDurationMs > 0 || totalStats.totalTokens > 0 || totalStats.costUsd > 0) && (
              <span className="ml-auto inline-flex items-center gap-1 font-mono text-[10.5px] tabular-nums text-muted-foreground">
                {totalStats.count}
                {totalStats.totalDurationMs > 0 ? ` · ${formatDurationMs(totalStats.totalDurationMs, t)}` : ''}
                {totalStats.totalTokens > 0 ? ` · ${formatTokenCount(totalStats.totalTokens)} tok` : ''}
                {totalStats.costUsd > 0 ? ` · ${formatCostUsd(totalStats.costUsd)}` : ''}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Feed */}
      {!filtered.length ? (
        <div className="rounded-xl border border-dashed border-border/70 px-6 py-10 text-center">
          <p className="text-sm text-muted-foreground">{t('No timeline updates match your current filters.')}</p>
          <Button size="sm" variant="link" className="mt-1 text-xs" onClick={clearFilters}>
            {t('Clear filters')}
          </Button>
        </div>
      ) : timelineViewMode === 'schedule' ? (
        <PlanningTimelineSchedule
          entries={filtered}
          collaborators={collaborators}
          variant={timelineScheduleVariant}
          onVariantChange={setTimelineScheduleVariant}
          onOpenModal={id => setModalItemId(id)}
        />
      ) : timelineViewMode === 'compact' ? (
        <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-card">
          {filtered.map(entry => {
            const { item } = entry;
            const rowKey = `${entry.sectionPath?.join('/') || 'sec'}:${item.id}`;
            const expanded = Boolean(expandedIds[rowKey]);
            const author = item.createdBy || item.updatedBy;
            const collaborator = author ? collaborators?.find(c => c.userId === author.userId) : undefined;
            const attachments = mergeItemAttachments(item.attachments, item.media);
            const verdictStyle = item.meta?.verdict ? VERDICT_STYLES[item.meta.verdict] : null;
            const statusDotClass =
              item.status === 'done'
                ? 'bg-emerald-500'
                : item.status === 'blocked'
                  ? 'bg-destructive'
                  : item.status === 'review'
                    ? 'bg-amber-500'
                    : item.status === 'in-progress'
                      ? 'bg-primary'
                      : 'bg-muted-foreground/40';
            const relTime = formatRelativeTimelineTime(item.createdAt || item.updatedAt, t);
            return (
              <div key={rowKey} className="min-w-0">
                <div
                  className={`flex items-center gap-1 pr-2 text-xs transition-colors hover:bg-muted/35 ${
                    expanded ? 'bg-muted/25' : ''
                  }`}
                >
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => toggleExpanded(rowKey)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <span
                      aria-hidden="true"
                      className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass}`}
                      title={item.status || ''}
                    />
                    {author?.displayName && (
                      <UserAvatar
                        name={author.displayName}
                        email={collaborator?.email}
                        avatarUrl={author.avatarUrl ?? collaborator?.avatarUrl}
                        size="xs"
                        className="shrink-0"
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                      <InlineCodeText text={item.title} />
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {item.meta?.commitRef && (
                        <span className="hidden items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85 sm:inline-flex">
                          <GitCommitHorizontal className="h-2.5 w-2.5 text-muted-foreground" />
                          <span className="max-w-20 truncate">{item.meta.commitRef}</span>
                        </span>
                      )}
                      {verdictStyle && (
                        <span
                          className={`hidden items-center rounded-full border px-1.5 py-0.5 text-[9px] font-semibold uppercase sm:inline-flex ${verdictStyle.className}`}
                        >
                          {t(verdictStyle.label)}
                        </span>
                      )}
                      {typeof item.meta?.durationMs === 'number' && item.meta.durationMs > 0 && (
                        <span className="hidden items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-foreground/85 sm:inline-flex">
                          <Clock className="h-2.5 w-2.5 text-muted-foreground" />
                          {formatDurationMs(item.meta.durationMs, t)}
                        </span>
                      )}
                      <TokenUsagePill usage={item.meta?.usage} />
                      {attachments.length > 0 && (
                        <span className="inline-flex items-center gap-0.5 text-[10px] tabular-nums text-muted-foreground">
                          <ImageIcon className="h-3 w-3" />
                          {attachments.length}
                        </span>
                      )}
                      {relTime && (
                        <span className="hidden w-14 text-right text-[10px] tabular-nums text-muted-foreground md:inline">
                          {relTime}
                        </span>
                      )}
                      <ChevronDown
                        className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${expanded ? 'rotate-180' : ''}`}
                      />
                    </div>
                  </button>
                  <button
                    type="button"
                    aria-label={t('Open detail view')}
                    onClick={() => setModalItemId(item.id)}
                    className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Maximize2 className="h-3.5 w-3.5" />
                  </button>
                </div>
                {expanded && (
                  <div className="space-y-3 border-t border-border/50 bg-muted/10 px-4 py-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <PlanningItemAttribution
                        author={item.createdBy}
                        updatedBy={item.updatedBy}
                        createdAt={item.createdAt}
                        updatedAt={item.updatedAt}
                        collaborators={collaborators}
                        compact
                      />
                      <div className="flex items-center gap-1.5">
                        <StatusPill status={item.status} />
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-6 gap-1 px-2 text-[11px]"
                          onClick={() => setModalItemId(item.id)}
                        >
                          <Maximize2 className="h-3 w-3" />
                          {t('Full view')}
                        </Button>
                        {!readOnly && onEditItem && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-6 px-2 text-[11px]"
                            onClick={() => onEditItem(item)}
                          >
                            <Pencil className="mr-1 h-3 w-3" />
                            {t('Edit')}
                          </Button>
                        )}
                        {!readOnly && onDeleteItem && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-6 px-2 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                            onClick={() => onDeleteItem(item)}
                          >
                            <Trash2 className="mr-1 h-3 w-3" />
                            {t('Delete')}
                          </Button>
                        )}
                      </div>
                    </div>
                    {item.body && (
                      <MarkdownContent
                        content={item.body}
                        workspaceId={workspaceId}
                        planId={planId}
                        cwd={workspacePath}
                        className="text-[12.5px] leading-5 text-foreground/90"
                      />
                    )}
                    {item.meta && (
                      <PlanningItemMetaBadges
                        meta={item.meta}
                        activeTag={tagFilter}
                        onTagClick={tag => setTagFilter(prev => (prev === tag ? '' : tag))}
                      />
                    )}
                    {attachments.length > 0 && (
                      <PlanningAttachmentGallery
                        workspaceId={workspaceId}
                        planId={planId}
                        attachments={item.attachments}
                        media={item.media}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <ol className="relative space-y-5 border-l border-border/70 pl-6">
          {filtered.map(entry => {
            const { item } = entry;
            const authorId = item.createdBy?.userId || item.updatedBy?.userId;
            const collaborator = authorId ? collaborators?.find(c => c.userId === authorId) : undefined;
            const dotColor = collaborator?.color;
            return (
              <li key={`${entry.sectionPath?.join('/') || 'sec'}:${item.id}`} className="relative min-w-0">
                <span
                  aria-hidden="true"
                  className={`absolute -left-[29px] top-4 h-2.5 w-2.5 rounded-full ring-4 ring-background ${dotColor ? '' : 'bg-primary'}`}
                  style={dotColor ? { backgroundColor: dotColor } : undefined}
                />
                <PlanningCardErrorBoundary title={item.title}>
                  <article className={`min-w-0 rounded-xl border bg-card p-4 transition-colors ${item.corrupt ? 'border-amber-500/40' : 'border-border/70 hover:border-border'}`}>
                    {/* Author + Timestamp + Status + Actions */}
                    <div className="mb-3 flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                        <PlanningItemAttribution
                          author={item.createdBy}
                          updatedBy={item.updatedBy}
                          createdAt={item.createdAt}
                          updatedAt={item.updatedAt}
                          collaborators={collaborators}
                          compact
                        />
                        {showOrigin && entry.sectionTrail && entry.sectionTrail.length > 0 && (
                          <button
                            type="button"
                            onClick={() => onOpenEntry?.(entry)}
                            className="inline-flex max-w-48 items-center truncate rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {entry.sectionTrail.join(' / ')}
                          </button>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <StatusPill status={item.status} />
                        {!readOnly && (onEditItem || onDeleteItem) && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7 text-muted-foreground"
                                aria-label={t('Actions for {title}', { title: item.title })}
                              >
                                <MoreHorizontal className="h-4 w-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              {onEditItem && (
                                <DropdownMenuItem onSelect={() => onEditItem(item)}>
                                  <Pencil className="h-3.5 w-3.5" />
                                  {t('Edit')}
                                </DropdownMenuItem>
                              )}
                              {onDeleteItem && (
                                <DropdownMenuItem
                                  onSelect={() => onDeleteItem(item)}
                                  className="text-destructive focus:text-destructive"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                  {t('Delete')}
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </div>
                    </div>

                    {/* Title */}
                    <button
                      type="button"
                      onClick={() => onOpenEntry?.(entry)}
                      className="mb-2 block max-w-full rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <h3 className="break-words text-sm font-semibold leading-5 text-foreground hover:text-primary">
                        <InlineCodeText text={item.title} />
                      </h3>
                    </button>

                    {/* Body */}
                    {item.body && (
                      <MarkdownContent
                        content={item.body}
                        workspaceId={workspaceId}
                        planId={planId}
                        cwd={workspacePath}
                        className="mb-3 text-[13px] leading-6 text-foreground/90"
                      />
                    )}

                    {/* Corrupt notice */}
                    {item.corrupt && onRepaired && (
                      <div className="mb-3">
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

                    {/* Metadata badges */}
                    {item.meta && (
                      <div className="mb-3">
                        <PlanningItemMetaBadges
                          meta={item.meta}
                          activeTag={tagFilter}
                          onTagClick={tag => setTagFilter(prev => (prev === tag ? '' : tag))}
                        />
                      </div>
                    )}

                    {/* Attachments + Media gallery */}
                    {(item.attachments?.length || item.media?.length) ? (
                      <PlanningAttachmentGallery
                        workspaceId={workspaceId}
                        planId={planId}
                        attachments={item.attachments}
                        media={item.media}
                      />
                    ) : null}
                  </article>
                </PlanningCardErrorBoundary>
              </li>
            );
          })}
        </ol>
      )}

      {/* Detail Modal */}
      <Dialog open={modalEntry !== null} onOpenChange={open => { if (!open) setModalItemId(null); }}>
        <DialogContent className="flex max-h-[88vh] w-[calc(100vw-2rem)] max-w-3xl flex-col gap-0 p-0 sm:max-w-3xl">
          {modalEntry && (() => {
            const { item } = modalEntry;
            const usage = item.meta?.usage;
            const totalTok = usageTotalTokens(usage);
            const hasUsage = Boolean(usage && (totalTok > 0 || (usage.costUsd ?? 0) > 0));
            const resolvedDuration = resolveScheduleDuration(item);
            const modalDurationLabel = resolvedDuration.durationMs > 0 ? formatDurationMs(resolvedDuration.durationMs, t) : '';
            return (
              <>
                <div className="shrink-0 space-y-2 border-b border-border/70 px-6 py-4 pr-12">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusPill status={item.status} />
                    {modalDurationLabel && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums text-foreground/90">
                        <Clock className="h-3 w-3 text-muted-foreground" />
                        {modalDurationLabel}
                      </span>
                    )}
                    {modalEntry.sectionTrail && modalEntry.sectionTrail.length > 0 && (
                      <span className="rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {modalEntry.sectionTrail.join(' / ')}
                      </span>
                    )}
                  </div>
                  <DialogTitle className="break-words text-lg font-semibold leading-snug">
                    <InlineCodeText text={item.title} />
                  </DialogTitle>
                  <DialogDescription className="sr-only">
                    {formatTimelineDate(item.createdAt || item.updatedAt, language)}
                  </DialogDescription>
                  <PlanningItemAttribution
                    author={item.createdBy}
                    updatedBy={item.updatedBy}
                    createdAt={item.createdAt}
                    updatedAt={item.updatedAt}
                    collaborators={collaborators}
                  />
                </div>
                <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
                  {hasUsage && usage && (
                    <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.05] p-3.5">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-300">
                          <Zap className="h-3.5 w-3.5" />
                          {t('Token & cost breakdown')}
                        </span>
                        {(usage.provider || usage.model) && (
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {[usage.provider, usage.model].filter(Boolean).join(' · ')}
                          </span>
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                        {typeof usage.inputTokens === 'number' && (
                          <div>
                            <p className="text-[10px] text-muted-foreground">{t('Input')}</p>
                            <p className="font-mono text-sm font-semibold tabular-nums">{usage.inputTokens.toLocaleString()}</p>
                          </div>
                        )}
                        {typeof usage.outputTokens === 'number' && (
                          <div>
                            <p className="text-[10px] text-muted-foreground">{t('Output')}</p>
                            <p className="font-mono text-sm font-semibold tabular-nums">{usage.outputTokens.toLocaleString()}</p>
                          </div>
                        )}
                        {typeof usage.cachedTokens === 'number' && (
                          <div>
                            <p className="text-[10px] text-muted-foreground">{t('Cached')}</p>
                            <p className="font-mono text-sm font-semibold tabular-nums">{usage.cachedTokens.toLocaleString()}</p>
                          </div>
                        )}
                        {typeof usage.reasoningTokens === 'number' && (
                          <div>
                            <p className="text-[10px] text-muted-foreground">{t('Reasoning')}</p>
                            <p className="font-mono text-sm font-semibold tabular-nums">{usage.reasoningTokens.toLocaleString()}</p>
                          </div>
                        )}
                        {totalTok > 0 && (
                          <div>
                            <p className="text-[10px] text-muted-foreground">{t('Total')}</p>
                            <p className="font-mono text-sm font-semibold tabular-nums">{totalTok.toLocaleString()}</p>
                          </div>
                        )}
                        {typeof usage.costUsd === 'number' && usage.costUsd > 0 && (
                          <div>
                            <p className="text-[10px] text-muted-foreground">{t('Cost')}</p>
                            <p className="font-mono text-sm font-semibold tabular-nums">{formatCostUsd(usage.costUsd)}</p>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {item.meta && (
                    <PlanningItemMetaBadges
                      meta={item.meta}
                      activeTag={tagFilter}
                      onTagClick={tag => {
                        setTagFilter(prev => (prev === tag ? '' : tag));
                        setModalItemId(null);
                      }}
                    />
                  )}

                  {item.body && (
                    <MarkdownContent
                      content={item.body}
                      workspaceId={workspaceId}
                      planId={planId}
                      cwd={workspacePath}
                      className="text-[13px] leading-6 text-foreground/90"
                    />
                  )}

                  {(item.attachments?.length || item.media?.length) ? (
                    <PlanningAttachmentGallery
                      workspaceId={workspaceId}
                      planId={planId}
                      attachments={item.attachments}
                      media={item.media}
                    />
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border/70 px-6 py-3">
                  {!readOnly && onDeleteItem && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="mr-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
                      onClick={() => {
                        const target = modalEntry.item;
                        setModalItemId(null);
                        onDeleteItem(target);
                      }}
                    >
                      <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                      {t('Delete')}
                    </Button>
                  )}
                  {onOpenEntry && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        const target = modalEntry;
                        setModalItemId(null);
                        onOpenEntry(target);
                      }}
                    >
                      {t('Open item page')}
                    </Button>
                  )}
                  {!readOnly && onEditItem && (
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        const target = modalEntry.item;
                        setModalItemId(null);
                        onEditItem(target);
                      }}
                    >
                      <Pencil className="mr-1.5 h-3.5 w-3.5" />
                      {t('Edit')}
                    </Button>
                  )}
                </div>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function PlanningTimelineView({
  workspaceId,
  planId,
  workspacePath,
  items,
  collaborators,
  readOnly = false,
  onAddItem,
  onOpenItem,
  onEditItem,
  onDeleteItem,
  onRepaired,
  onOpenHistory,
}: PlanningTimelineViewProps) {
  const entries = useMemo<TimelineEntry[]>(() => items.map(item => ({ item })), [items]);
  return (
    <TimelineFeed
      workspaceId={workspaceId}
      planId={planId}
      workspacePath={workspacePath}
      entries={entries}
      collaborators={collaborators}
      readOnly={readOnly}
      onAddItem={onAddItem}
      onOpenEntry={entry => onOpenItem?.(entry.item)}
      onEditItem={onEditItem}
      onDeleteItem={onDeleteItem}
      onRepaired={onRepaired}
      onOpenHistory={onOpenHistory}
    />
  );
}

export interface PlanningActivityTimelineProps {
  workspaceId: string;
  planId: string;
  workspacePath?: string;
  board: PlanningBoard | null;
  collaborators?: PlanningCollaborator[];
  readOnly?: boolean;
  onOpenSectionItem?: (path: string[], itemId: string) => void;
}

export function PlanningActivityTimeline({
  workspaceId,
  planId,
  workspacePath,
  board,
  collaborators,
  readOnly = false,
  onOpenSectionItem,
}: PlanningActivityTimelineProps) {
  const entries = useMemo<TimelineEntry[]>(() => {
    if (!board?.sections?.length) return [];
    const flat = flattenBoard(board.sections);
    const result: TimelineEntry[] = [];
    for (const entry of flat) {
      if (!entry.item) continue;
      const isTimelineSection = entry.section.kind === 'timeline';
      const hasActivityMeta = Boolean(
        entry.item.createdAt || entry.item.updatedAt || entry.item.meta || entry.item.createdBy,
      );
      if (isTimelineSection || hasActivityMeta) {
        result.push({
          item: entry.item,
          sectionPath: entry.path,
          sectionTrail: entry.trail,
        });
      }
    }
    return result;
  }, [board]);

  return (
    <TimelineFeed
      workspaceId={workspaceId}
      planId={planId}
      workspacePath={workspacePath}
      entries={entries}
      collaborators={collaborators}
      readOnly={readOnly}
      showOrigin
      onOpenEntry={entry => {
        if (entry.sectionPath && onOpenSectionItem) {
          onOpenSectionItem(entry.sectionPath, entry.item.id);
        }
      }}
    />
  );
}

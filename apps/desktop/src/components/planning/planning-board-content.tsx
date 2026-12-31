import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { AlertTriangle, ArrowDown, ArrowRight, ArrowUp, BookOpen, Check, CheckCheck, Circle, CircleAlert, Clock, FileText, Gauge, GripVertical, ImageIcon, Layers, LayoutGrid, ListChecks, Milestone, MoreHorizontal, Pencil, Scale, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import { useI18n } from '@/stores/language-store';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MarkdownContent } from '@/components/chat/markdown-content';
import type { PlanningAppearance, PlanningBoardItem, PlanningBoardSection, PlanningBoardStatus, PlanningCollaborator, PlanningCoverFit, PlanningNavFont, PlanningNavSize, PlanningNavWeight } from '@/stores/planning-store';
import { boardProgress, boardStatuses, flattenBoard, type BoardEntry } from './planning-board-model';
import { PlanningMedia, usePlanningMediaUrl } from './planning-media';
import { PlanningCompare } from './planning-compare';
import { CorruptNodeNotice, PlanningCardErrorBoundary } from './planning-recovery-panel';
import { PlanningAttachmentGallery, PlanningItemAttribution, PlanningItemMetaBadges, PlanningTimelineView } from './planning-timeline';
import { DecisionsSectionView, InlineCodeText, ItemKindMetaSummary, MetricsSectionView, RisksSectionView, RoadmapSectionView, RulesSectionView } from './planning-board-kinds';

export const NAV_FONT_STACKS: Record<PlanningNavFont, string | undefined> = {
  inherit: undefined,
  sans: "'Inter', 'Segoe UI', ui-sans-serif, system-ui, sans-serif",
  editorial: "Georgia, Cambria, 'Times New Roman', serif",
  mono: "'Cascadia Code', 'JetBrains Mono', ui-monospace, Consolas, monospace",
  display: "'Segoe UI Variable Display', 'Bahnschrift', 'Inter', ui-sans-serif, sans-serif",
  rounded: "'Segoe UI Variable Text', 'Trebuchet MS', ui-rounded, 'Inter', sans-serif",
};

export const NAV_SIZE_CLASSES: Record<PlanningNavSize, string> = {
  xs: 'text-[12px]',
  sm: 'text-[13px]',
  md: 'text-[14px]',
  lg: 'text-[15px]',
};

export const NAV_WEIGHT_CLASSES: Record<PlanningNavWeight, string> = {
  normal: 'font-normal',
  medium: 'font-medium',
  semibold: 'font-semibold',
  bold: 'font-bold',
};

export const kindIcons = { section: Layers, timeline: Clock, gallery: ImageIcon, comparison: LayoutGrid, checklist: ListChecks, research: BookOpen, note: FileText, rules: ShieldCheck, risks: AlertTriangle, decisions: Scale, metrics: Gauge, roadmap: Milestone };
export function BoardStatus({ status }: { status?: PlanningBoardStatus }) {
  const { t } = useI18n();
  const entry = boardStatuses.find(value => value.id === status);
  return entry ? <Badge variant={entry.variant} className="gap-1.5 whitespace-nowrap text-[10px] font-medium">{status === 'done' ? <Check className="h-3 w-3" /> : status === 'blocked' ? <CircleAlert className="h-3 w-3" /> : <Circle className="h-2 w-2 fill-current" />}{t(entry.label)}</Badge> : null;
}

function ThumbnailImage({ workspaceId, planId, path, fit = 'cover' }: { workspaceId: string; planId: string; path: string; fit?: 'cover' | 'contain' }) {
  const { t } = useI18n();
  const { url, error, setError, retry } = usePlanningMediaUrl(workspaceId, planId, path);
  const retried = useRef(false);
  useEffect(() => { retried.current = false; }, [workspaceId, planId, path]);
  return url && !error ? <img src={url} alt="" loading="lazy" decoding="async" className={`h-full w-full transition-transform duration-200 ${fit === 'contain' ? 'object-contain' : 'object-cover group-hover:scale-[1.02]'}`} onError={() => { if (!retried.current) { retried.current = true; retry(); return; } setError(t('Preview unavailable')); }} />
    : <span className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground"><ImageIcon className="h-5 w-5" />{error ? t('Preview unavailable') : t('Loading preview…')}</span>;
}
export function BoardThumbnail({ className = 'aspect-[16/9]', eager = false, ...props }: { workspaceId: string; planId: string; path: string; className?: string; fit?: 'cover' | 'contain'; eager?: boolean }) {
  const host = useRef<HTMLDivElement>(null); const [visible, setVisible] = useState(eager);
  useEffect(() => {
    if (eager || !host.current) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); } }, { rootMargin: '200px' });
    observer.observe(host.current); return () => observer.disconnect();
  }, [eager]);
  return <div ref={host} aria-hidden="true" className={`${/\bw-/.test(className) ? '' : 'w-full '}overflow-hidden bg-muted/40 ${className}`}>{visible && <ThumbnailImage {...props} />}</div>;
}

function InlineEditable({ value, placeholder, ariaLabel, editLabel, disabled, allowEmpty = false, maxLength = 200, inputClassName, onSave, children }: {
  value: string; placeholder?: string; ariaLabel: string; editLabel: string; disabled?: boolean; allowEmpty?: boolean; maxLength?: number;
  inputClassName: string; onSave: (next: string) => void | Promise<void>; children: React.ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const cancelled = useRef(false);
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);
  const start = () => { if (disabled) return; cancelled.current = false; setDraft(value); setEditing(true); };
  const commit = () => {
    if (cancelled.current) { cancelled.current = false; setEditing(false); return; }
    const trimmed = draft.trim();
    setEditing(false);
    if ((allowEmpty || trimmed) && trimmed !== value.trim()) void onSave(trimmed);
  };
  if (editing) {
    return <input autoFocus aria-label={ariaLabel} value={draft} placeholder={placeholder} maxLength={maxLength} onChange={event => setDraft(event.target.value)}
      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commit(); } else if (event.key === 'Escape') { event.preventDefault(); cancelled.current = true; setEditing(false); } }}
      onBlur={commit} className={`w-full rounded-md border border-primary/50 bg-background px-2 py-0.5 text-foreground outline-none ring-2 ring-ring/40 ${inputClassName}`} />;
  }
  return <div className="group/inline flex min-w-0 items-center gap-1.5" onDoubleClick={start}>
    <div className="min-w-0 flex-1">{children}</div>
    {!disabled && <button type="button" aria-label={editLabel} onClick={event => { event.stopPropagation(); start(); }} className="shrink-0 rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/inline:opacity-100 [@media(hover:none)]:opacity-100"><Pencil className="h-3 w-3" /></button>}
  </div>;
}

export function BoardNavigation({ sections, path, onSelect, onDocument, onFiles, workspaceId, planId, title, cover, coverFit = 'cover', navLabel, appearance, disabled, onRenamePlan, onRenameNavLabel, onOpenCoverSettings }: {
  sections: PlanningBoardSection[]; path: string[]; onSelect: (path: string[]) => void; onDocument: () => void; onFiles: () => void;
  workspaceId: string; planId: string; title: string; cover?: string; coverFit?: PlanningCoverFit; navLabel?: string;
  appearance?: PlanningAppearance; disabled?: boolean;
  onRenamePlan?: (title: string) => Promise<void>; onRenameNavLabel?: (label: string) => void; onOpenCoverSettings?: () => void;
}) {
  const { t } = useI18n();
  const navFontFamily = NAV_FONT_STACKS[appearance?.navFont || 'inherit'];
  const navSizeClass = NAV_SIZE_CLASSES[appearance?.navSize || 'sm'];
  const navWeightClass = NAV_WEIGHT_CLASSES[appearance?.navWeight || 'normal'];
  const navItemStyle: CSSProperties | undefined = navFontFamily ? { fontFamily: navFontFamily } : undefined;
  const headingText = navLabel?.trim() || t('Project');
  return <nav aria-label={t('Plan sections')} className="flex h-full min-h-0 flex-col px-3 py-5">
    <div className="group/brand relative mb-6 px-2">
      {cover ? <div className={`relative mb-3 overflow-hidden ${coverFit === 'logo' ? 'flex h-20 items-center justify-center rounded-lg border border-border/50 bg-muted/25 p-2.5' : coverFit === 'contain' ? 'rounded-lg border border-border/50 bg-muted/20 p-1.5' : 'rounded-md'}`}>
        <BoardThumbnail workspaceId={workspaceId} planId={planId} path={cover} fit={coverFit === 'cover' ? 'cover' : 'contain'} className={coverFit === 'logo' ? 'h-full w-full bg-transparent' : coverFit === 'contain' ? 'aspect-[16/9] bg-transparent' : 'aspect-[16/9]'} />
        {onOpenCoverSettings && !disabled && <button type="button" aria-label={t('Change cover or logo')} onClick={onOpenCoverSettings} className="absolute right-1.5 top-1.5 rounded-md bg-background/85 p-1.5 text-muted-foreground opacity-0 shadow-sm backdrop-blur-sm transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/brand:opacity-100 [@media(hover:none)]:opacity-100"><ImageIcon className="h-3.5 w-3.5" /></button>}
      </div> : onOpenCoverSettings && !disabled ? <button type="button" onClick={onOpenCoverSettings} className="mb-2 flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground opacity-0 transition-opacity hover:bg-muted/60 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/brand:opacity-100 [@media(hover:none)]:opacity-100"><ImageIcon className="h-3 w-3" />{t('Add cover / logo')}</button> : null}
      {onRenamePlan ? <InlineEditable value={title} ariaLabel={t('Rename plan')} editLabel={t('Rename plan')} disabled={disabled} inputClassName="text-sm font-semibold" onSave={onRenamePlan}><p className="break-words text-sm font-semibold leading-5">{title}</p></InlineEditable> : <p className="break-words text-sm font-semibold leading-5">{title}</p>}
    </div>
    <button onClick={() => onSelect([])} aria-current={!path.length ? 'page' : undefined} style={navItemStyle} className={`relative rounded-md px-2 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring ${navSizeClass} ${!path.length ? 'bg-primary/10 font-semibold text-primary' : `${navWeightClass} text-muted-foreground hover:bg-muted/50 hover:text-foreground`}`}>{t('Overview')}</button>
    <div className="mb-2 mt-6 px-2">
      {onRenameNavLabel ? <InlineEditable value={navLabel || ''} placeholder={t('Project')} allowEmpty maxLength={40} ariaLabel={t('Sidebar section heading')} editLabel={t('Edit sidebar heading')} disabled={disabled} inputClassName="text-[11px] font-medium" onSave={onRenameNavLabel}><p className="truncate text-[10px] font-medium uppercase tracking-[.16em] text-muted-foreground">{headingText}</p></InlineEditable> : <p className="truncate text-[10px] font-medium uppercase tracking-[.16em] text-muted-foreground">{headingText}</p>}
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto">
      {!sections.length && <p className="px-3 py-2 text-xs leading-5 text-muted-foreground">{t("Your plan's sections will appear here.")}</p>}
      {flattenBoard(sections).filter(entry => !entry.item).map(entry => {
        const selected = entry.path.join('/') === path.join('/');
        return <button key={entry.section.id} onClick={() => onSelect(entry.path)} aria-current={selected ? 'page' : undefined} title={entry.trail.join(' / ')} style={{ ...navItemStyle, paddingLeft: 10 + (entry.path.length - 1) * 12 }} className={`relative mb-0.5 flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pr-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring ${navSizeClass} ${selected ? 'bg-primary/10 font-semibold text-primary' : `${navWeightClass} text-muted-foreground hover:bg-muted/50 hover:text-foreground`}`}>
          {entry.path.length > 1 && <span aria-hidden="true" style={{ left: 10 + (entry.path.length - 2) * 12 }} className="absolute bottom-1 top-1 w-px bg-border/60" />}
          {selected && <span aria-hidden="true" className="absolute bottom-1 left-0 top-1 w-0.5 rounded-full bg-primary" />}
          <span className="truncate"><InlineCodeText text={entry.section.title} /></span>
          {entry.section.status === 'blocked' && <span aria-label={t('Blocked')} className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />}
        </button>;
      })}
    </div>
    <div className="mt-4 space-y-1 border-t border-border/60 pt-3">
      <button onClick={onDocument} className="w-full rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">{t('Plan document')}</button>
      <button onClick={onFiles} className="w-full rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">{t('Files & research')}</button>
    </div>
  </nav>;
}

export interface CardActions { onAsk?: () => void; onEdit: () => void; onDelete: () => void; onMove: (direction: -1 | 1) => void; onReorder: (source: string) => void; first: boolean; last: boolean; disabled?: boolean }
export function BoardActions({ title, onEdit, onDelete, onMove, first, last, disabled }: CardActions & { title: string }) {
  const { t } = useI18n();
  return <DropdownMenu><DropdownMenuTrigger asChild><Button size="icon" variant="ghost" className="h-7 w-7 shrink-0 text-muted-foreground" aria-label={t('Actions for {title}', { title })}><MoreHorizontal className="h-4 w-4" /></Button></DropdownMenuTrigger><DropdownMenuContent align="end">
    <DropdownMenuItem disabled={disabled} onSelect={onEdit}><Pencil className="h-3.5 w-3.5" />{t('Edit')}</DropdownMenuItem>
    <DropdownMenuItem disabled={disabled || first} onSelect={() => onMove(-1)}><ArrowUp className="h-3.5 w-3.5" />{t('Move up')}</DropdownMenuItem>
    <DropdownMenuItem disabled={disabled || last} onSelect={() => onMove(1)}><ArrowDown className="h-3.5 w-3.5" />{t('Move down')}</DropdownMenuItem>
    <DropdownMenuItem disabled={disabled} onSelect={onDelete} className="text-destructive focus:text-destructive"><Trash2 className="h-3.5 w-3.5" />{t('Delete')}</DropdownMenuItem>
  </DropdownMenuContent></DropdownMenu>;
}

/** Lightweight inline markdown renderer for card snippets (inline code, bold, italic, links). */
function InlineSnippet({ text, className }: { text: string; className?: string }) {
  const cleaned = text.replace(/^#{1,6}\s+/gm, '').replace(/\s+/g, ' ').trim();
  const tokens: Array<{ kind: 'text' | 'code' | 'bold'; value: string }> = [];
  const regex = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(cleaned)) !== null) {
    if (match.index > last) tokens.push({ kind: 'text', value: cleaned.slice(last, match.index) });
    if (match[1] !== undefined) tokens.push({ kind: 'code', value: match[1] });
    else if (match[2] !== undefined) tokens.push({ kind: 'bold', value: match[2] });
    last = match.index + match[0].length;
  }
  if (last < cleaned.length) tokens.push({ kind: 'text', value: cleaned.slice(last) });
  return <p className={className}>{tokens.map((token, idx) => token.kind === 'code'
    ? <code key={idx} className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground/90">{token.value}</code>
    : token.kind === 'bold'
      ? <strong key={idx} className="font-semibold text-foreground/90">{token.value}</strong>
      : <span key={idx}>{token.value}</span>)}</p>;
}

export function SectionCard({ section, workspaceId, planId, onOpen, actions, onRepaired, onOpenHistory }: {
  section: PlanningBoardSection; workspaceId: string; planId: string; onOpen: () => void; actions: CardActions;
  onRepaired?: () => void; onOpenHistory?: () => void;
}) {
  const { t } = useI18n();
  const preview = section.cover || section.items?.flatMap(item => item.media || []).find(media => /\.(png|jpe?g|webp|gif)$/i.test(media.path))?.path;
  const progress = boardProgress(flattenBoard([section]));
  return (
    <PlanningCardErrorBoundary title={section.title}>
      <article
        draggable={!actions.disabled}
        onDragStart={event => { event.dataTransfer.setData('application/x-atris-section', section.id); event.dataTransfer.effectAllowed = 'move'; }}
        onDragOver={event => { if (!actions.disabled && event.dataTransfer.types.includes('application/x-atris-section')) event.preventDefault(); }}
        onDrop={event => { const source = event.dataTransfer.getData('application/x-atris-section'); if (source && !actions.disabled) { event.preventDefault(); actions.onReorder(source); } }}
        className={`group flex min-w-0 flex-col overflow-hidden rounded-xl border bg-card transition-colors ${section.corrupt ? 'border-amber-500/40' : 'border-border/70 hover:border-primary/40'}`}
      >
        {preview && <button onClick={onOpen} aria-label={t('Open {title}', { title: section.title })} className="block border-b border-border/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"><BoardThumbnail workspaceId={workspaceId} planId={planId} path={preview} /></button>}
        <div className="flex flex-1 flex-col gap-2.5 p-4">
          <div className="flex items-start gap-2">
            {!actions.disabled && <span aria-hidden="true" className="mt-1 shrink-0 cursor-grab text-muted-foreground/40 opacity-0 transition-opacity group-hover:opacity-100"><GripVertical className="h-3.5 w-3.5" /></span>}
            <button onClick={onOpen} className="min-w-0 flex-1 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <h3 className="[overflow-wrap:anywhere] text-[15px] font-semibold leading-6 hover:underline underline-offset-4"><InlineCodeText text={section.title} /></h3>
              {(section.summary || section.body) && <InlineSnippet text={section.summary || section.body || ''} className="mt-1 line-clamp-3 text-[13px] leading-6 text-muted-foreground" />}
            </button>
            <div className="shrink-0"><BoardActions title={section.title} {...actions} /></div>
          </div>
          {section.corrupt && onRepaired && (
            <CorruptNodeNotice workspaceId={workspaceId} planId={planId} nodeId={section.id} title={section.title} error={section.bodyError} onRepaired={onRepaired} onOpenHistory={onOpenHistory} />
          )}
          {(section.status || progress.total > 0 || !actions.disabled) && (
            <div className="mt-auto flex flex-wrap items-center gap-1 border-t border-border/60 pt-2 font-sans">
              {!actions.disabled && <>
                <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={actions.onEdit} aria-label={t('Edit') + ' ' + section.title}><Pencil className="size-3.5" />{t('Edit')}</Button>
                {actions.onAsk && !section.corrupt && <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs text-foreground" onClick={actions.onAsk} aria-label={t('Edit with AI') + ' ' + section.title}><Sparkles className="size-3.5" />{t('Edit with AI')}</Button>}
              </>}
              <BoardStatus status={section.status} />
              {progress.total > 0 && (
                <span className="ml-auto inline-flex items-center gap-1.5 px-1 text-xs font-medium tabular-nums text-muted-foreground" aria-label={t('{done} of {total} done', { done: progress.done, total: progress.total })}>
                  <span aria-hidden="true" className="h-1.5 w-10 overflow-hidden rounded-full bg-muted"><span className="block h-full bg-primary" style={{ width: (100 * progress.done / progress.total) + '%' }} /></span>
                  {progress.done}/{progress.total}
                </span>
              )}
            </div>
          )}
        </div>
      </article>
    </PlanningCardErrorBoundary>
  );
}

export function BoardOverview({ title, entries, workspaceId, planId, workspacePath, summary, versionLabel, cover: projectCover, coverFit = 'cover', disabled, onRenamePlan }: {
  title: string; entries: BoardEntry[]; workspaceId: string; planId: string; workspacePath?: string; summary?: string; versionLabel?: string;
  cover?: string; coverFit?: PlanningCoverFit; disabled?: boolean; onRenamePlan?: (title: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const cover = projectCover || entries.find(entry => !entry.item && entry.section.cover)?.section.cover;
  const trimmedVersion = versionLabel?.trim();
  const versionBadge = trimmedVersion ? (
    <span className="inline-flex shrink-0 items-center rounded-md border border-primary/25 bg-primary/10 px-2 py-0.5 font-mono text-[11px] font-semibold tracking-tight text-primary">
      {trimmedVersion}
    </span>
  ) : null;
  const titleNode = onRenamePlan ? <InlineEditable value={title} ariaLabel={t('Rename plan')} editLabel={t('Rename plan')} disabled={disabled} inputClassName="text-[26px] font-semibold tracking-tight" onSave={onRenamePlan}><h1 className="text-[28px] font-semibold leading-tight tracking-tight">{title}</h1></InlineEditable> : <h1 className="text-[28px] font-semibold leading-tight tracking-tight">{title}</h1>;
  const headingNode = versionBadge ? <div className="flex flex-wrap items-center gap-2.5"><div className="min-w-0 flex-1">{titleNode}</div>{versionBadge}</div> : titleNode;
  return <header className="mb-8">
    {cover && coverFit === 'logo' ? (
      <div className="mb-4 flex flex-col items-start gap-3 @min-[540px]/board:flex-row @min-[540px]/board:items-center @min-[540px]/board:gap-4">
        <div className="inline-flex h-16 max-w-48 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/40 bg-muted/20 p-2">
          <BoardThumbnail workspaceId={workspaceId} planId={planId} path={cover} fit="contain" className="h-full w-auto min-w-12 bg-transparent" />
        </div>
        <div className="min-w-0 flex-1">{headingNode}</div>
      </div>
    ) : (
      <>
        {cover && <div className={`mb-6 overflow-hidden rounded-xl border border-border/40 ${coverFit === 'contain' ? 'bg-muted/20 p-2' : ''}`}><BoardThumbnail workspaceId={workspaceId} planId={planId} path={cover} fit={coverFit === 'cover' ? 'cover' : 'contain'} className={`aspect-[21/8] min-h-32 max-h-72 ${coverFit === 'contain' ? 'bg-transparent' : ''}`} /></div>}
        {headingNode}
      </>
    )}
    {summary && <MarkdownContent content={summary} workspaceId={workspaceId} planId={planId} cwd={workspacePath} className="mt-3 text-[14px] leading-7 text-muted-foreground" />}
  </header>;
}

export function ItemReading({ item, workspaceId, planId, workspacePath, collaborators, onCompareMode }: { item: PlanningBoardItem; workspaceId: string; planId: string; workspacePath?: string; collaborators?: PlanningCollaborator[]; onCompareMode: (mode: 'slider' | 'side-by-side') => void }) {
  const { t } = useI18n();
  const hasAttachments = Boolean(item.attachments?.length);
  return <div className="space-y-5">
    <PlanningItemAttribution author={item.createdBy} updatedBy={item.updatedBy} createdAt={item.createdAt} updatedAt={item.updatedAt} collaborators={collaborators} />
    <PlanningItemMetaBadges meta={item.meta} />
    <ItemKindMetaSummary meta={item.meta} />
    {item.compare && <PlanningCompare workspaceId={workspaceId} planId={planId} compare={item.compare} onModeChange={onCompareMode} />}
    {hasAttachments ? (
      <PlanningAttachmentGallery workspaceId={workspaceId} planId={planId} attachments={item.attachments} media={item.media} />
    ) : Boolean(item.media?.length) && (
      <div className="grid gap-4 @min-[700px]/board:grid-cols-2">{item.media!.map(media => <PlanningMedia key={media.path} workspaceId={workspaceId} planId={planId} path={media.path} label={media.label} alt={media.alt} />)}</div>
    )}
    {item.body ? <div className="min-w-0 overflow-x-auto"><MarkdownContent content={item.body} workspaceId={workspaceId} planId={planId} cwd={workspacePath} className="text-[13px] leading-7" /></div> : <p className="text-sm text-muted-foreground">{t('No description yet. Edit this item to add context.')}</p>}
    {item.source && <a href={item.source} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-2 break-all text-xs text-primary underline-offset-4 hover:underline"><BookOpen className="h-3.5 w-3.5 shrink-0" />{item.source}</a>}
    {item.prompt && <details className="rounded-lg border border-border/70 px-4 py-3"><summary className="cursor-pointer text-xs font-medium">{t('Prompt / next iteration')}</summary><p className="mt-3 whitespace-pre-wrap text-xs leading-6 text-muted-foreground">{item.prompt}</p></details>}
    {item.status === 'done' && <p className="flex items-center gap-2 border-t border-border/60 pt-4 text-[11px] text-muted-foreground"><CheckCheck className="h-3.5 w-3.5" />{t('Marked done in this plan. Execution verification is tracked separately.')}</p>}
  </div>;
}

export function SectionItems({ section, workspaceId, planId, workspacePath, collaborators, onOpen, onToggle, onAddItem, onEditItem, onDeleteItem, actions, disabled, onRepaired, onOpenHistory }: {
  section: PlanningBoardSection; workspaceId: string; planId: string; workspacePath?: string; collaborators?: PlanningCollaborator[];
  onOpen: (item: PlanningBoardItem) => void;
  onToggle: (item: PlanningBoardItem, done: boolean) => void;
  onAddItem?: () => void;
  onEditItem?: (item: PlanningBoardItem) => void;
  onDeleteItem?: (item: PlanningBoardItem) => void;
  actions: (item: PlanningBoardItem, index: number) => CardActions; disabled: boolean;
  onRepaired?: () => void; onOpenHistory?: () => void;
}) {
  const { t } = useI18n();
  const items = section.items || [];
  if (section.kind === 'timeline') {
    return (
      <PlanningTimelineView
        workspaceId={workspaceId}
        planId={planId}
        workspacePath={workspacePath}
        items={items}
        collaborators={collaborators}
        readOnly={disabled}
        sectionTitle={section.title}
        onAddItem={onAddItem}
        onOpenItem={onOpen}
        onEditItem={onEditItem}
        onDeleteItem={onDeleteItem}
        onRepaired={onRepaired}
        onOpenHistory={onOpenHistory}
      />
    );
  }
  if (section.kind === 'rules') {
    return <RulesSectionView items={items} workspaceId={workspaceId} planId={planId} workspacePath={workspacePath} disabled={disabled} onOpen={onOpen} actions={actions} onRepaired={onRepaired} onOpenHistory={onOpenHistory} />;
  }
  if (section.kind === 'risks') {
    return <RisksSectionView items={items} workspaceId={workspaceId} planId={planId} workspacePath={workspacePath} disabled={disabled} onOpen={onOpen} actions={actions} onRepaired={onRepaired} onOpenHistory={onOpenHistory} />;
  }
  if (section.kind === 'decisions') {
    return <DecisionsSectionView items={items} workspaceId={workspaceId} planId={planId} workspacePath={workspacePath} disabled={disabled} onOpen={onOpen} actions={actions} onRepaired={onRepaired} onOpenHistory={onOpenHistory} />;
  }
  if (section.kind === 'metrics') {
    return <MetricsSectionView items={items} workspaceId={workspaceId} planId={planId} workspacePath={workspacePath} disabled={disabled} onOpen={onOpen} actions={actions} onRepaired={onRepaired} onOpenHistory={onOpenHistory} />;
  }
  if (section.kind === 'roadmap') {
    return <RoadmapSectionView items={items} workspaceId={workspaceId} planId={planId} workspacePath={workspacePath} disabled={disabled} onOpen={onOpen} actions={actions} onRepaired={onRepaired} onOpenHistory={onOpenHistory} />;
  }
  const checklist = section.kind === 'checklist', prose = !['gallery', 'comparison'].includes(section.kind);
  if (!items.length) return null;
  return <div className={prose ? 'divide-y divide-border/40' : 'grid gap-5 @min-[600px]/board:grid-cols-2 @min-[1150px]/board:grid-cols-3'}>{items.map((item, index) => {
    const preview = item.media?.find(media => /\.(png|jpe?g|webp|gif)$/i.test(media.path))?.path || item.compare?.after;
    return (
      <PlanningCardErrorBoundary key={item.id} title={item.title}>
        <article draggable={!disabled} onDragStart={event => { event.dataTransfer.setData('application/x-atris-item', item.id); event.dataTransfer.effectAllowed = 'move'; }} onDragOver={event => { if (!disabled && event.dataTransfer.types.includes('application/x-atris-item')) event.preventDefault(); }} onDrop={event => { const source = event.dataTransfer.getData('application/x-atris-item'); if (source && !disabled) { event.preventDefault(); actions(item, index).onReorder(source); } }} className={prose ? 'group flex min-w-0 items-start gap-2.5 py-4' : 'group min-w-0 overflow-hidden rounded-xl border border-border/70 bg-card'}>
          {!disabled && prose && <span aria-hidden="true" className="mt-1.5 shrink-0 cursor-grab text-muted-foreground/40 opacity-0 transition-opacity group-hover:opacity-100"><GripVertical className="h-3.5 w-3.5" /></span>}
          {checklist && <input type="checkbox" aria-label={t('Mark {title} done', { title: item.title })} checked={item.status === 'done'} disabled={disabled} onChange={event => onToggle(item, event.target.checked)} className="mt-1 h-4 w-4 shrink-0 accent-primary" />}
          {!checklist && !prose && preview && <button onClick={() => onOpen(item)} aria-label={t('Open {title}', { title: item.title })} className="block w-full border-b border-border/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"><BoardThumbnail workspaceId={workspaceId} planId={planId} path={preview} /></button>}
          <div className={`min-w-0 flex-1 ${prose ? '' : 'p-4'}`}>
            <div className="flex min-w-0 items-start justify-between gap-2">
              <button onClick={() => onOpen(item)} className="min-w-0 flex-1 rounded text-left focus-visible:ring-2 focus-visible:ring-ring">
                <h3 className={`text-sm font-medium leading-6 [overflow-wrap:anywhere] ${item.status === 'done' && checklist ? 'text-muted-foreground line-through' : 'group-hover:text-primary'}`}><InlineCodeText text={item.title} /></h3>
                {item.body && <div className="min-w-0 overflow-x-auto"><InlineSnippet text={item.body} className={`mt-1 text-[13px] leading-6 text-muted-foreground [overflow-wrap:anywhere] ${prose ? 'line-clamp-4' : 'line-clamp-2'}`} /></div>}
              </button>
              <div className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"><BoardActions title={item.title} {...actions(item, index)} /></div>
            </div>
            {item.corrupt && onRepaired && (
              <div className="mt-2">
                <CorruptNodeNotice workspaceId={workspaceId} planId={planId} nodeId={item.id} title={item.title} error={item.bodyError} onRepaired={onRepaired} onOpenHistory={onOpenHistory} />
              </div>
            )}
            {item.status && !(checklist && item.status === 'done') && <div className="mt-2 flex flex-wrap items-center gap-1.5"><BoardStatus status={item.status} /></div>}
          </div>
        </article>
      </PlanningCardErrorBoundary>
    );
  })}</div>;
}

export function BoardSearchResults({ entries, onOpen }: { entries: BoardEntry[]; onOpen: (entry: BoardEntry) => void }) {
  const { t } = useI18n();
  return <section aria-label={t('Search results')}><h2 className="mb-4 text-lg font-semibold">{t('Search results')} <span className="text-sm font-normal text-muted-foreground">{entries.length}</span></h2>{!entries.length ? <p role="status" className="py-8 text-sm text-muted-foreground">{t('No matching content. Try a different phrase or status.')}</p> : <div className="divide-y divide-border/50">{entries.map(entry => <button key={entry.item?.id || entry.section.id} onClick={() => onOpen(entry)} className="flex w-full items-center gap-4 rounded px-2 py-3 text-left hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"><span className="min-w-0 flex-1"><span className="block text-sm font-medium"><InlineCodeText text={(entry.item || entry.section).title} /></span><span className="mt-1 block truncate text-[11px] text-muted-foreground">{entry.trail.join(' / ')}</span></span><ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /></button>)}</div>}</section>;
}

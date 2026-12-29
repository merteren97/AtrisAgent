import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { AlertTriangle, ArrowLeft, Check, ChevronDown, ChevronRight, ListTree, Loader2, MoreHorizontal, Plus, Search, Sparkles, Trash2, Upload, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { ApiError, apiRequest, getApiBaseUrl, runtimeHeaders } from '@/lib/api-client';
import { getAuthToken } from '@/lib/token-provider';
import { useI18n } from '@/stores/language-store';
import { boardApi, isSharedPlanningWorkspace, documentKey, emptyPlanningLocation, planApi, usePlanningStore, type PlanSyncState, type PlanningBoard, type PlanningBoardItem, type PlanningBoardSection, type PlanningBoardStatus, type PlanningBoardVersion, type PlanningCollaborator, type PlanningCoverFit, type PlanningFile, type PlanningLocation, type PlanningNavFont, type PlanningNavSize, type PlanningNavWeight } from '@/stores/planning-store';
import { boardChanges, boardKinds, boardStatuses, flattenBoard, searchBoard, sectionAt, validBoardPath, type BoardEntry } from './planning-board-model';
import { BoardActions, BoardNavigation, BoardOverview, BoardSearchResults, BoardStatus, BoardThumbnail, ItemReading, kindIcons, NAV_FONT_STACKS, NAV_SIZE_CLASSES, NAV_WEIGHT_CLASSES, SectionCard, SectionItems } from './planning-board-content';
import { InlineCodeText } from './planning-board-kinds';
import { ItemEditor, SectionEditor } from './planning-board-editor';
import { PlanningDiffView } from './planning-diff-view';
import { PlanningRecoveryPanel } from './planning-recovery-panel';

function uniqueId(sections: PlanningBoardSection[], base: string): string {
  const used = new Set(flattenBoard(sections).map(entry => entry.item?.id || entry.section.id));
  let id = base, suffix = 2; while (used.has(id)) id = `${base}-${suffix++}`; return id;
}
function reorder<T>(entries: T[], from: number, to: number) {
  if (from === to || from < 0 || to < 0 || from >= entries.length || to >= entries.length) return;
  const [entry] = entries.splice(from, 1); entries.splice(to, 0, entry);
}

export function PlanningBoardView({ workspaceId, planId, workspacePath, planTitle, visible = true, readOnly = false, files, collaborators, refreshKey, onOpenFiles, onOpenDocument = () => {}, onOpenHistory, onStatus, onAskAI, onRenamePlan, onBoardTitleSync, onFilesChanged, onSaved }: {
  workspaceId: string; planId: string; workspacePath?: string; planTitle?: string; files: PlanningFile[]; collaborators?: PlanningCollaborator[]; refreshKey: number; onOpenFiles: () => void; onOpenDocument?: () => void; onOpenHistory?: () => void;
  onStatus: (status: PlanSyncState) => void; onAskAI?: (instruction?: string) => void; visible?: boolean; readOnly?: boolean;
  onRenamePlan?: (title: string) => Promise<void>; onBoardTitleSync?: () => void; onFilesChanged?: () => void; onSaved?: () => void;
}) {
  const { t } = useI18n();
  const resolvedPlanTitle = planTitle ?? t('Your plan');
  const shared = isSharedPlanningWorkspace(workspaceId);
  const savedState: PlanSyncState = shared ? 'synced' : 'saved';
  const locationKey = documentKey(workspaceId, planId, 'location');
  const initial = useRef(usePlanningStore.getState().locations[locationKey] || emptyPlanningLocation()).current;
  const [version, setVersion] = useState<PlanningBoardVersion | null>(null), [loading, setLoading] = useState(true);
  const [error, setError] = useState(''), [conflict, setConflict] = useState(false), [corruptDraft, setCorruptDraft] = useState(false);
  const [review, setReview] = useState<{ latest: PlanningBoardVersion | null; draft: PlanningBoard } | null>(null), [reviewBusy, setReviewBusy] = useState(false);
  const [path, setPath] = useState(initial.path), [activeItem, setActiveItem] = useState<string | null>(initial.itemId);
  const [query, setQuery] = useState(initial.query), [filter, setFilter] = useState<PlanningBoardStatus | ''>(initial.status);
  const [searchOpen, setSearchOpen] = useState(Boolean(initial.query || initial.status));
  const [editing, setEditing] = useState(false), [navigationOpen, setNavigationOpen] = useState(false), [appearanceOpen, setAppearanceOpen] = useState(false);
  const [uploadingCover, setUploadingCover] = useState(false), [coverUploadError, setCoverUploadError] = useState('');
  const [boardWidth, setBoardWidth] = useState(0);
  const storedNavWidth = usePlanningStore(state => state.navWidths[locationKey] ?? 228);
  const [localAppearance] = useState<NonNullable<PlanningLocation['appearance']>>(initial.appearance || { font: 'sans', accent: 'default', density: 'comfortable' });
  const appearance = version?.board.appearance || localAppearance;
  const [deleting, setDeleting] = useState<{ kind: 'section' | 'item'; path: string[]; itemId?: string; title: string } | null>(null);
  const revision = useRef<string | null>(null), pending = useRef<PlanningBoard | null>(null), saving = useRef(false), blocked = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null), generation = useRef(0);
  const mounted = useRef(true);
  const boardContainer = useRef<HTMLDivElement>(null), navDrag = useRef<{ x: number; width: number } | null>(null), coverUploadInput = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null), heading = useRef<HTMLHeadingElement>(null), restoreFocus = useRef(false);
  const planTitleRef = useRef(resolvedPlanTitle); planTitleRef.current = resolvedPlanTitle;
  const onBoardTitleSyncRef = useRef(onBoardTitleSync); onBoardTitleSyncRef.current = onBoardTitleSync;
  const scroll = useRef(initial.scroll), scrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const locationId = JSON.stringify([path, activeItem, Boolean(query.trim() || filter)]);
  const draftKey = documentKey(workspaceId, planId, 'board.json');
  const entries = useMemo(() => flattenBoard(version?.board.sections || []), [version?.board.sections]);
  const section = version ? sectionAt(version.board.sections, path) : undefined;
  const item = section?.items?.find(entry => entry.id === activeItem);
  const searching = Boolean(query.trim() || filter), results = useMemo(() => searchBoard(entries, query, filter), [entries, query, filter]);

  useEffect(() => { usePlanningStore.getState().setLocation(locationKey, { path, itemId: activeItem, query, status: filter, appearance }); }, [locationKey, path, activeItem, query, filter, appearance]);
  useLayoutEffect(() => {
    const el = boardContainer.current;
    if (!el) return;
    const measure = () => setBoardWidth(el.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === 'number') setBoardWidth(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible, Boolean(version)]);
  useLayoutEffect(() => {
    if (!visible || !version || !content.current) return;
    content.current.scrollTop = scroll.current[locationId] || 0;
    if (restoreFocus.current) { heading.current?.focus({ preventScroll: true }); restoreFocus.current = false; }
  }, [locationId, Boolean(version), visible]);
  useEffect(() => () => { if (scrollTimer.current) clearTimeout(scrollTimer.current); usePlanningStore.getState().setLocation(locationKey, { scroll: scroll.current }); }, [locationKey]);
  useEffect(() => {
    if (!version) return;
    const valid = validBoardPath(version.board.sections, path);
    if (valid.length !== path.length) { setPath(valid); setActiveItem(null); setEditing(false); }
    else if (activeItem && !section?.items?.some(entry => entry.id === activeItem)) { setActiveItem(null); setEditing(false); }
  }, [version, path, activeItem, section]);

  const load = useCallback(async () => {
    if (saving.current || pending.current) return;
    const request = ++generation.current; setLoading(true);
    try {
      const result = await apiRequest<PlanningBoardVersion | null>(boardApi(workspaceId, planId));
      if (request !== generation.current || pending.current || saving.current) return;
      const draft = readOnly ? undefined : usePlanningStore.getState().drafts[draftKey];
      revision.current = result?.revision ?? null;
      const canResume = shared && draft && draft.baseRevision === revision.current;
      blocked.current = Boolean(draft && !canResume);
      setCorruptDraft(false);
      if (draft) {
        try {
          const board = JSON.parse(draft.content) as PlanningBoard;
          if (!board || !Array.isArray(board.sections)) throw new Error(t('Invalid draft board structure.'));
          if (canResume) pending.current = board;
          setVersion({ board, revision: draft.baseRevision });
          setError(canResume ? '' : t('Your local draft is preserved. Compare it with the saved plan to continue.'));
        } catch (parseCause) {
          blocked.current = true;
          setCorruptDraft(true);
          setVersion(null);
          setError(parseCause instanceof Error ? t('Local draft JSON is corrupted: {message}', { message: parseCause.message }) : t('Local draft JSON is corrupted.'));
          onStatus('error');
          return;
        }
      }
      else {
        setVersion(current => current?.revision === result?.revision ? current : result); setError('');
        if (result?.board.title?.trim() && result.board.title !== planTitleRef.current) onBoardTitleSyncRef.current?.();
      }
      setConflict(blocked.current); onStatus(draft ? (shared ? 'syncing' : 'saving') : result ? savedState : 'no_board');
    } catch (cause) { if (request === generation.current) { setError(cause instanceof Error ? cause.message : t('Could not load the board.')); onStatus('error'); } }
    finally { if (request === generation.current) setLoading(false); }
  }, [workspaceId, planId, onStatus, draftKey, readOnly, savedState, shared, t]);
  useEffect(() => { void load(); }, [load, refreshKey]);
  useEffect(() => { const id = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 8_000); return () => { clearInterval(id); generation.current++; }; }, [load]);
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visible]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; if (timer.current) clearTimeout(timer.current); };
  }, []);

  const flush = useCallback(async () => {
    timer.current = null;
    if (!mounted.current || readOnly || saving.current || !pending.current || blocked.current) return;
    const board = pending.current; pending.current = null; saving.current = true; onStatus(shared ? 'syncing' : 'saving');
    let nextDelay = 300;
    try {
      const saved = await apiRequest<PlanningBoardVersion>(boardApi(workspaceId, planId), { method: 'PUT', body: JSON.stringify({ board, expectedRevision: revision.current }) });
      revision.current = saved.revision; setConflict(false); setError('');
      usePlanningStore.getState().clearDraft(draftKey, JSON.stringify(board));
      if (!pending.current) setVersion(saved); else setVersion(current => current ? { ...current, revision: saved.revision } : current);
      if (saved.board.title?.trim() && saved.board.title !== planTitleRef.current) onBoardTitleSyncRef.current?.();
      onStatus(pending.current ? (shared ? 'syncing' : 'saving') : savedState);
      onSaved?.();
    } catch (cause) {
      if (shared && (!(cause instanceof ApiError) || cause.status >= 500 || [408, 429].includes(cause.status))) {
        pending.current ??= board;
        nextDelay = 3_000;
        onStatus('offline');
      } else {
        blocked.current = true; setConflict(true);
        setError(cause instanceof ApiError && cause.status === 409 ? t('The saved Board changed. Your local draft is preserved.') : cause instanceof Error ? cause.message : t('Could not save the board.'));
        onStatus('error');
      }
    } finally {
      saving.current = false;
      if (mounted.current && pending.current && !blocked.current) timer.current = setTimeout(() => void flush(), nextDelay);
    }
  }, [workspaceId, planId, onStatus, draftKey, readOnly, savedState, shared, onSaved, t]);
  useEffect(() => {
    if (shared && version && pending.current && !timer.current && !saving.current && !blocked.current && !readOnly) {
      timer.current = setTimeout(() => void flush(), 700);
    }
  }, [shared, version, readOnly, flush]);
  const mutate = useCallback((change: (board: PlanningBoard) => void) => {
    if (readOnly || !version || blocked.current) return;
    const next = structuredClone(version.board); change(next); generation.current++;
    const previous = usePlanningStore.getState().drafts[draftKey];
    usePlanningStore.getState().setDraft(draftKey, { content: JSON.stringify(next), baseContent: previous?.baseContent ?? JSON.stringify(version.board), baseRevision: previous?.baseRevision ?? version.revision });
    setVersion(current => current ? { ...current, board: next } : current); pending.current = next; onStatus(shared ? 'syncing' : 'saving');
    if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(() => void flush(), 700);
  }, [version, onStatus, flush, draftKey, readOnly]);
  const select = (next: string[], itemId: string | null = null, edit = false) => {
    setPath(next); setActiveItem(itemId); setEditing(edit); setQuery(''); setFilter(''); setSearchOpen(false); setNavigationOpen(false); restoreFocus.current = true;
  };
  const setAppearance = (next: NonNullable<PlanningLocation['appearance']>) => mutate(board => { board.appearance = next; });
  const askSection = (target: PlanningBoardSection, ids: string[], selected?: { title: string; id: string }) => {
    const focus = selected ? 'item ' + JSON.stringify(selected.id) : 'section ' + JSON.stringify(target.id);
    onAskAI?.(`Edit ${focus} (${JSON.stringify(selected?.title || target.title)}, section path: ${ids.join(' / ')}). Preserve unrelated content.\n\n`);
  };
  const askAI = () => {
    if (section) askSection(section, path, item ?? undefined);
    else onAskAI?.('Help me shape this plan into a simple, readable project page.\n\n');
  };
  const openEntry = (entry: BoardEntry) => select(entry.path, entry.item?.id || null);
  const updateSection = (patch: Partial<PlanningBoardSection>) => mutate(board => { const target = sectionAt(board.sections, path); if (target) Object.assign(target, patch); });
  const updateItem = (id: string, patch: Partial<PlanningBoardItem>) => mutate(board => { const target = sectionAt(board.sections, path)?.items?.find(entry => entry.id === id); if (target) Object.assign(target, patch); });
  const addSection = (parent: string[]) => mutate(board => {
    const id = uniqueId(board.sections, 'new-category'), next: PlanningBoardSection = { id, title: t('New category'), kind: 'section', body: '', children: [], items: [] };
    if (!parent.length) board.sections.push(next); else { const target = sectionAt(board.sections, parent); if (target) (target.children ??= []).push(next); }
    select([...parent, id], null, true);
  });
  const addItem = () => mutate(board => { const target = sectionAt(board.sections, path); if (!target) return; const id = uniqueId(board.sections, 'new-item'); (target.items ??= []).push({ id, title: t('New item'), body: '' }); select(path, id, true); });
  const move = (parent: string[], id: string, direction: -1 | 1, isItem = false) => mutate(board => {
    const target = sectionAt(board.sections, parent); const siblings = isItem ? target?.items || [] : parent.length ? target?.children || [] : board.sections;
    const index = siblings.findIndex(entry => entry.id === id); reorder<PlanningBoardItem | PlanningBoardSection>(siblings, index, index + direction);
  });
  const reorderTo = (parent: string[], source: string, target: string, isItem = false) => mutate(board => {
    const section = sectionAt(board.sections, parent), siblings = isItem ? section?.items || [] : parent.length ? section?.children || [] : board.sections;
    reorder<PlanningBoardItem | PlanningBoardSection>(siblings, siblings.findIndex(entry => entry.id === source), siblings.findIndex(entry => entry.id === target));
  });
  const confirmDelete = () => {
    if (!deleting) return;
    mutate(board => {
      if (deleting.kind === 'item') { const target = sectionAt(board.sections, deleting.path); if (target) target.items = target.items?.filter(entry => entry.id !== deleting.itemId); }
      else { const parent = deleting.path.slice(0, -1), siblings = parent.length ? sectionAt(board.sections, parent)?.children : board.sections; const index = siblings?.findIndex(entry => entry.id === deleting.path[deleting.path.length - 1]) ?? -1; if (siblings && index >= 0) siblings.splice(index, 1); }
    });
    setDeleting(null);
  };
  const convert = async () => {
    try { const result = await apiRequest<PlanningBoardVersion>(`${boardApi(workspaceId, planId)}/convert`, { method: 'POST', body: '{}' }); revision.current = result.revision; setVersion(result); setConflict(false); onStatus(savedState); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('Could not build the board.')); }
  };
  const reviewDraft = async () => {
    try {
      const latest = await apiRequest<PlanningBoardVersion | null>(boardApi(workspaceId, planId));
      const draft = readOnly ? undefined : usePlanningStore.getState().drafts[draftKey];
      if (draft) setReview({ latest, draft: JSON.parse(draft.content) as PlanningBoard });
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('Could not compare the board.')); }
  };
  const resolveDraft = async (apply: boolean) => {
    if (!review || reviewBusy) return; setReviewBusy(true);
    try {
      const result = apply ? await apiRequest<PlanningBoardVersion>(boardApi(workspaceId, planId), { method: 'PUT', body: JSON.stringify({ board: review.draft, expectedRevision: review.latest?.revision ?? null }) }) : review.latest;
      usePlanningStore.getState().clearDraft(draftKey, JSON.stringify(review.draft)); pending.current = null; blocked.current = false; revision.current = result?.revision ?? null;
      setVersion(result); setConflict(false); setError(''); setReview(null); onStatus(result ? savedState : 'no_board');
    } catch (cause) { setReview(null); setError(cause instanceof Error ? cause.message : t('Could not save. Compare again before retrying.')); }
    finally { setReviewBusy(false); }
  };

  if (loading && !version) return <div role="status" className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t('Loading plan…')}</div>;
  if (error && !version) {
    return (
      <PlanningRecoveryPanel
        workspaceId={workspaceId}
        planId={planId}
        error={error}
        targetPath="board.json"
        hasCorruptDraft={corruptDraft}
        onRetry={() => { setError(''); void load(); }}
        onOpenHistory={onOpenHistory}
        onRecovered={() => { setError(''); void load(); }}
        onDiscardDraft={() => {
          usePlanningStore.getState().clearDraft(draftKey);
          blocked.current = false;
          setCorruptDraft(false);
          setError('');
          void load();
        }}
        onRebuildFromPlan={convert}
      />
    );
  }
  if (!version) return <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center"><h2 className="text-lg font-semibold">{t('Start with an idea.')}</h2><p className="max-w-sm text-sm leading-6 text-muted-foreground">{t('Tell the assistant what you want to build. Your plan takes shape here.')}</p>{onAskAI && <Button onClick={askAI}><Sparkles className="mr-2 h-4 w-4" />{t('Create with AI')}</Button>}<Button variant="ghost" size="sm" onClick={() => void convert()}>{t('Use existing document')}</Button></div>;
  const sectionActions = (entry: PlanningBoardSection, index: number, siblings: PlanningBoardSection[], parent: string[]) => ({
    onAsk: onAskAI && !readOnly ? () => askSection(entry, [...parent, entry.id]) : undefined,
    onEdit: () => select([...parent, entry.id], null, true), onDelete: () => setDeleting({ kind: 'section', path: [...parent, entry.id], title: entry.title }),
    onMove: (direction: -1 | 1) => move(parent, entry.id, direction), onReorder: (source: string) => reorderTo(parent, source, entry.id), first: index === 0, last: index === siblings.length - 1, disabled: conflict || readOnly,
  });
  const itemActions = (entry: PlanningBoardItem, index: number) => ({
    onEdit: () => select(path, entry.id, true), onDelete: () => setDeleting({ kind: 'item', path, itemId: entry.id, title: entry.title }),
    onMove: (direction: -1 | 1) => move(path, entry.id, direction, true), onReorder: (source: string) => reorderTo(path, source, entry.id, true), first: index === 0, last: index === (section?.items?.length || 0) - 1, disabled: conflict || readOnly,
  });
  const cover = version.board.cover || entries.find(entry => !entry.item && entry.section.cover)?.section.cover;
  const coverFit: PlanningCoverFit = version.board.coverFit || 'cover';
  const imageAssets = files.filter(file => file.path.startsWith('assets/') && /\.(png|jpe?g|webp|gif)$/i.test(file.path));
  const uploadCoverAsset = async (file?: File) => {
    if (!file || uploadingCover || conflict) return;
    setUploadingCover(true); setCoverUploadError('');
    try {
      const headers = runtimeHeaders({ 'Content-Type': 'application/octet-stream' });
      const token = getAuthToken();
      if (token) headers.set('Authorization', `Bearer ${token}`);
      const response = await fetch(`${getApiBaseUrl()}${planApi(workspaceId, planId)}/assets?filename=${encodeURIComponent(file.name)}&mimeType=${encodeURIComponent(file.type || 'image/png')}`, { method: 'POST', headers, body: file });
      if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.error || t('Upload failed ({status}).', { status: response.status })); }
      const uploaded = await response.json() as PlanningFile;
      mutate(board => { board.cover = uploaded.path; if (!board.coverFit) board.coverFit = 'cover'; });
      onFilesChanged?.();
    } catch (cause) {
      setCoverUploadError(cause instanceof Error ? cause.message : t('Could not upload image.'));
    } finally {
      setUploadingCover(false);
    }
  };
  const isCompactSidebar = boardWidth > 0 && boardWidth < 760;
  const maxNavWidth = Math.min(380, Math.max(176, Math.floor((boardWidth || 1000) * 0.4)));
  const effectiveNavWidth = Math.max(176, Math.min(maxNavWidth, storedNavWidth));
  const resizeNav = (nextWidth: number) => usePlanningStore.getState().setNavWidth(locationKey, Math.max(176, Math.min(maxNavWidth, nextWidth)));
  const navigation = <BoardNavigation sections={version.board.sections} path={path} title={resolvedPlanTitle} cover={cover} coverFit={coverFit} navLabel={version.board.navLabel} appearance={appearance} disabled={conflict || readOnly} onRenamePlan={onRenamePlan} onRenameNavLabel={label => mutate(board => { if (label.trim()) board.navLabel = label.trim(); else delete board.navLabel; })} onOpenCoverSettings={() => setAppearanceOpen(true)} onSelect={next => select(next)} onDocument={() => { setNavigationOpen(false); onOpenDocument(); }} onFiles={() => { setNavigationOpen(false); onOpenFiles(); }} workspaceId={workspaceId} planId={planId} />;
  const readingStyle: CSSProperties = { fontFamily: appearance.font === 'editorial' ? NAV_FONT_STACKS.editorial : appearance.font === 'mono' ? NAV_FONT_STACKS.mono : undefined };
  return <div ref={boardContainer} className="@container/board flex min-h-0 flex-1 flex-col" data-plan-accent={appearance.accent}>
    <div className="flex min-h-0 flex-1">
      {!isCompactSidebar && <>
        <aside className="flex min-h-0 shrink-0 flex-col border-r border-border/50 bg-muted/10" style={{ width: effectiveNavWidth }}>{navigation}</aside>
        <div role="separator" aria-orientation="vertical" aria-label={t('Resize plan sidebar')} aria-valuemin={176} aria-valuemax={maxNavWidth} aria-valuenow={effectiveNavWidth} tabIndex={0}
          onPointerDown={event => { navDrag.current = { x: event.clientX, width: effectiveNavWidth }; event.currentTarget.setPointerCapture(event.pointerId); }}
          onPointerMove={event => { if (navDrag.current) resizeNav(navDrag.current.width + (event.clientX - navDrag.current.x)); }}
          onPointerUp={() => { navDrag.current = null; }}
          onPointerCancel={() => { navDrag.current = null; }}
          onDoubleClick={() => usePlanningStore.getState().setNavWidth(locationKey, 228)}
          onKeyDown={event => {
            if (event.key === 'ArrowLeft') { event.preventDefault(); resizeNav(effectiveNavWidth - 12); }
            else if (event.key === 'ArrowRight') { event.preventDefault(); resizeNav(effectiveNavWidth + 12); }
          }}
          className="w-1 shrink-0 cursor-col-resize touch-none select-none transition-colors hover:bg-primary/60 focus-visible:bg-primary/60 focus-visible:outline-none" />
      </>}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5">
          <nav aria-label={t('Board breadcrumb')} className="flex min-w-0 items-center gap-1 text-xs">{isCompactSidebar && <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={t('Browse plan sections')} onClick={() => setNavigationOpen(true)}><ListTree className="h-4 w-4" /></Button>}<button className="rounded px-1 py-1 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={() => select([])}>{t('Overview')}</button>{path.map((id, index) => <span key={id} className="flex min-w-0 items-center gap-1"><ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" /><button className="max-w-32 truncate rounded px-1 py-1 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => select(path.slice(0, index + 1))}>{sectionAt(version.board.sections, path.slice(0, index + 1))?.title || id}</button></span>)}</nav>
          <div className="flex items-center gap-1">
            <Button size="icon" variant="ghost" className="h-8 w-8 text-muted-foreground hover:text-foreground" onClick={() => setSearchOpen(v => !v)} title={t('Find in plan (Ctrl+K)')} aria-label={t('Find in plan')}><Search className="h-3.5 w-3.5" /></Button>
            {!conflict && !readOnly && section?.kind !== 'timeline' && <Button size="sm" variant="outline" className="h-8 gap-1 px-2.5 text-xs" onClick={() => section ? addItem() : addSection([])}><Plus className="h-3.5 w-3.5" />{section ? t('Add item') : t('Add section')}</Button>}
            {onAskAI && <Button size="icon" variant="ghost" className="h-8 w-8 text-primary" onClick={askAI} title={t('Edit with AI')} aria-label={t('Edit with AI')}><Sparkles className="h-3.5 w-3.5" /></Button>}
            <DropdownMenu><DropdownMenuTrigger asChild><Button size="icon" variant="ghost" className="h-8 w-8 text-muted-foreground" aria-label={t('Page options')}><MoreHorizontal className="h-4 w-4" /></Button></DropdownMenuTrigger><DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setSearchOpen(true)}>{t('Find in plan')}</DropdownMenuItem>
              <DropdownMenuItem disabled={conflict || readOnly} onSelect={() => setAppearanceOpen(true)}>{t('Appearance')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={onOpenDocument}>{t('Plan document')}</DropdownMenuItem><DropdownMenuItem onSelect={onOpenFiles}>{t('Files & research')}</DropdownMenuItem>
              <DropdownMenuItem disabled={conflict || readOnly} onSelect={() => addSection([])}>{t('New section')}</DropdownMenuItem>
              {section && <><DropdownMenuItem disabled={conflict || readOnly} onSelect={() => addSection(path)}>{t('New subsection')}</DropdownMenuItem><DropdownMenuItem disabled={conflict || readOnly} onSelect={addItem}>{t('New item')}</DropdownMenuItem></>}
            </DropdownMenuContent></DropdownMenu>
          </div>
        </header>
        {searchOpen && <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 px-4 py-2"><div className="relative min-w-40 flex-1"><Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" /><Input autoFocus aria-label={t('Search plan content')} value={query} onChange={event => { setQuery(event.target.value); setEditing(false); }} placeholder={t('Search this plan…')} className="h-8 border-transparent bg-muted/30 pl-8 text-xs shadow-none" /></div><select aria-label={t('Filter by status')} value={filter} onChange={event => { setFilter(event.target.value as PlanningBoardStatus | ''); setEditing(false); }} className="h-8 max-w-40 rounded-md border border-border bg-background px-2 text-[11px]"><option value="">{t('All statuses')}</option>{boardStatuses.map(status => <option key={status.id} value={status.id}>{t(status.label)}</option>)}</select><Button variant="ghost" size="icon" className="h-8 w-8" aria-label={t('Close search')} onClick={() => { setQuery(''); setFilter(''); setSearchOpen(false); }}><X className="h-3.5 w-3.5" /></Button></div>}
        {error && <div role="alert" className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-3 text-xs ${conflict ? 'border-amber-500/20 bg-amber-500/10 text-amber-800 dark:text-amber-200' : 'border-destructive/20 bg-destructive/5 text-destructive'}`}><span className="flex items-center gap-2"><AlertTriangle className="h-4 w-4 shrink-0" />{error}</span><Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => conflict ? void reviewDraft() : void load()}>{conflict ? t('Compare saved plan') : t('Retry')}</Button></div>}
        {Boolean(version.board.boardHealth?.corruptCount) && (
          <div role="alert" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/20 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-900 dark:text-amber-200">
            <span className="flex items-center gap-2"><AlertTriangle className="h-4 w-4 shrink-0" />{t('{count} section(s) or item(s) had corrupt content and were isolated so the rest of your plan remains editable.', { count: version.board.boardHealth!.corruptCount })}</span>
            {onOpenHistory && <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onOpenHistory}>{t('Restore from history')}</Button>}
          </div>
        )}
        <div ref={content} onScroll={event => { if (!visible || !event.currentTarget.clientHeight) return; scroll.current = { ...scroll.current, [locationId]: event.currentTarget.scrollTop }; if (scrollTimer.current) clearTimeout(scrollTimer.current); scrollTimer.current = setTimeout(() => usePlanningStore.getState().setLocation(locationKey, { scroll: scroll.current }), 250); }} className={`min-h-0 flex-1 overflow-y-auto ${appearance.density === 'compact' ? 'p-4' : 'px-5 py-6 @min-[700px]/board:px-8'}`}>
          <div className="mx-auto max-w-5xl" style={readingStyle}>
            {searching ? <BoardSearchResults entries={results} onOpen={openEntry} /> : item && section ? <section aria-label={t('Item detail')}>
              <button className="mb-5 flex items-center gap-1.5 rounded text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={() => select(path)}><ArrowLeft className="h-3.5 w-3.5" />{t('Back to {title}', { title: section.title })}</button>
              <div className="mb-6 flex items-start justify-between gap-3"><div className="min-w-0"><h1 ref={heading} tabIndex={-1} className="break-words text-[28px] font-semibold tracking-tight outline-none"><InlineCodeText text={item.title} /></h1>{['review', 'blocked'].includes(item.status || '') && <div className="mt-3"><BoardStatus status={item.status} /></div>}</div>
                {editing && !readOnly ? <Button size="sm" variant="ghost" onClick={() => setEditing(false)} className="shrink-0 text-xs"><Check className="mr-1 h-3.5 w-3.5" />{t('Reading view')}</Button> : <BoardActions title={item.title} {...itemActions(item, section.items!.findIndex(entry => entry.id === item.id))} />}
              </div>
              {editing && !readOnly ? <fieldset disabled={conflict || readOnly}><ItemEditor key={item.id} item={item} sectionKind={section.kind} workspaceId={workspaceId} planId={planId} files={files} onChange={patch => updateItem(item.id, patch)} onFiles={onOpenFiles} /></fieldset> : <ItemReading item={item} workspaceId={workspaceId} planId={planId} workspacePath={workspacePath} collaborators={collaborators} onCompareMode={mode => { if (item.compare) updateItem(item.id, { compare: { ...item.compare, mode } }); }} />}
            </section>
            : section ? <section aria-label={t('Section content')}><header className="mb-6">
              <div className="flex items-start justify-between gap-3"><h1 ref={heading} tabIndex={-1} className="break-words text-[28px] font-semibold tracking-tight outline-none"><InlineCodeText text={section.title} /></h1>
                <div className="flex shrink-0 items-center gap-1.5">
                  {!readOnly && !conflict && (() => {
                    const ActiveIcon = kindIcons[section.kind] || kindIcons.section;
                    const activeLabel = boardKinds.find(k => k.id === section.kind)?.label || 'Section';
                    return (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button type="button" size="sm" variant="ghost" className="h-7 gap-1.5 rounded-md border border-transparent px-2 text-[11px] font-medium text-muted-foreground hover:border-border/70 hover:bg-muted/40 hover:text-foreground" aria-label={t('Change section view type')}>
                            <ActiveIcon className="h-3.5 w-3.5" />
                            <span className="hidden sm:inline">{t(activeLabel)}</span>
                            <ChevronDown className="h-3 w-3 opacity-60" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="min-w-40">
                          {boardKinds.map(kind => {
                            const KindIcon = kindIcons[kind.id] || kindIcons.section;
                            const isSelected = section.kind === kind.id;
                            return (
                              <DropdownMenuItem key={kind.id} onSelect={() => updateSection({ kind: kind.id })}>
                                <KindIcon className="mr-2 h-3.5 w-3.5 opacity-80" />
                                <span className="flex-1">{t(kind.label)}</span>
                                {isSelected && <Check className="ml-2 h-3.5 w-3.5 text-primary" />}
                              </DropdownMenuItem>
                            );
                          })}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    );
                  })()}
                  {editing && !readOnly ? <Button size="sm" variant="ghost" className="shrink-0 text-xs" onClick={() => setEditing(false)}><Check className="mr-1 h-3.5 w-3.5" />{t('Reading view')}</Button> : <BoardActions title={section.title} {...sectionActions(section, (path.length === 1 ? version.board.sections : sectionAt(version.board.sections, path.slice(0, -1))?.children || []).findIndex(entry => entry.id === section.id), path.length === 1 ? version.board.sections : sectionAt(version.board.sections, path.slice(0, -1))?.children || [], path.slice(0, -1))} />}
                </div>
              </div>
              {section.summary && <p className="mt-3 max-w-2xl text-[14px] leading-7 text-muted-foreground">{section.summary}</p>}{section.status === 'blocked' && <div className="mt-3"><BoardStatus status={section.status} /></div>}
              </header>
              {editing && !readOnly ? <fieldset disabled={conflict || readOnly} className="mb-8"><SectionEditor section={section} files={files} onChange={updateSection} /></fieldset> : <>{section.cover && <div className="mb-6 overflow-hidden rounded-xl"><BoardThumbnail workspaceId={workspaceId} planId={planId} path={section.cover} /></div>}{section.body && <MarkdownContent content={section.body} workspaceId={workspaceId} planId={planId} cwd={workspacePath} className="mb-8 text-[13px] leading-7" />}</>}
              {Boolean(section.children?.length) && <section className="mb-7"><div className="grid gap-4 @min-[650px]/board:grid-cols-2">{section.children!.map((child, index) => <SectionCard key={child.id} section={child} workspaceId={workspaceId} planId={planId} onOpen={() => select([...path, child.id])} actions={sectionActions(child, index, section.children!, path)} onRepaired={() => void load()} onOpenHistory={onOpenHistory} />)}</div></section>}
              <SectionItems
                section={section}
                workspaceId={workspaceId}
                planId={planId}
                workspacePath={workspacePath}
                collaborators={collaborators}
                onOpen={entry => select(path, entry.id)}
                onToggle={(entry, done) => updateItem(entry.id, { status: done ? 'done' : 'idea' })}
                onAddItem={addItem}
                onEditItem={entry => select(path, entry.id, true)}
                onDeleteItem={entry => setDeleting({ kind: 'item', path, itemId: entry.id, title: entry.title })}
                actions={itemActions}
                disabled={conflict || readOnly}
                onRepaired={() => void load()}
                onOpenHistory={onOpenHistory}
              />
              {onAskAI && !section.body && !section.items?.length && !section.children?.length && !editing && <p className="py-4 text-sm leading-7 text-muted-foreground">{t('Use Edit with AI to shape this section, add references or explore the next step.')}</p>}
            </section> : <>
              <h1 ref={heading} tabIndex={-1} className="sr-only outline-none">{t('Plan overview')}</h1>
              <BoardOverview title={resolvedPlanTitle} entries={entries} workspaceId={workspaceId} planId={planId} workspacePath={workspacePath} summary={version.board.summary} versionLabel={version.board.versionLabel} cover={version.board.cover} coverFit={coverFit} disabled={conflict || readOnly} onRenamePlan={onRenamePlan} />
              {!version.board.sections.length && !readOnly ? <div className="py-6"><p className="mb-5 max-w-md text-sm leading-7 text-muted-foreground">{t('Tell the assistant what you have in mind. It will organize your ideas, references and next steps into a project page.')}</p><div className="flex flex-wrap gap-2">{onAskAI && <Button size="sm" variant="outline" onClick={askAI}><Sparkles className="mr-2 h-3.5 w-3.5" />{t('Create with AI')}</Button>}<Button size="sm" variant="ghost" onClick={() => addSection([])}><Plus className="mr-1.5 h-3.5 w-3.5" />{t('Add section')}</Button></div></div>
                : <div className="grid gap-4 @min-[600px]/board:grid-cols-2 @min-[1150px]/board:grid-cols-3">{version.board.sections.map((entry, index) => <SectionCard key={entry.id} section={entry} workspaceId={workspaceId} planId={planId} onOpen={() => select([entry.id])} actions={sectionActions(entry, index, version.board.sections, [])} onRepaired={() => void load()} onOpenHistory={onOpenHistory} />)}</div>}
            </>}
          </div>
        </div>
      </div>
    </div>
    <Dialog open={navigationOpen} onOpenChange={setNavigationOpen}><DialogContent className="flex h-[min(80vh,640px)] max-w-sm flex-col gap-0 p-0"><DialogHeader className="px-5 pt-5"><DialogTitle>{t('Explore plan')}</DialogTitle><DialogDescription>{t('Sections, documents and references.')}</DialogDescription></DialogHeader><div className="min-h-0 flex-1">{navigation}</div></DialogContent></Dialog>
    <Dialog open={appearanceOpen} onOpenChange={setAppearanceOpen}><DialogContent className="flex max-h-[85vh] max-w-lg flex-col">
      <DialogHeader><DialogTitle>{t('Plan appearance')}</DialogTitle><DialogDescription>{t('Customize branding, sidebar navigation and reading typography.')}</DialogDescription></DialogHeader>
      <input ref={coverUploadInput} type="file" accept=".png,.jpg,.jpeg,.webp,.gif" className="hidden" aria-label={t('Upload cover or logo image')} onChange={event => { void uploadCoverAsset(event.target.files?.[0]); event.target.value = ''; }} />
      <fieldset disabled={conflict || readOnly} className="min-h-0 flex-1 space-y-6 overflow-y-auto py-2 pr-1">
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t('Branding & Cover / Logo')}</h3>
            <div className="flex items-center gap-1.5">
              <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={uploadingCover} onClick={() => coverUploadInput.current?.click()}>{uploadingCover ? <Loader2 className="mr-1.5 h-3 w-3 animate-spin" /> : <Upload className="mr-1.5 h-3 w-3" />}{t('Upload image / logo')}</Button>
              {version.board.cover && <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive" onClick={() => mutate(board => { delete board.cover; })}>{t('Remove')}</Button>}
            </div>
          </div>
          {coverUploadError && <p role="alert" className="text-xs text-destructive">{coverUploadError}</p>}
          {imageAssets.length > 0 ? (
            <div className="grid grid-cols-4 gap-2">
              {imageAssets.map(file => {
                const selected = version.board.cover === file.path;
                return <button key={file.path} type="button" onClick={() => mutate(board => { board.cover = file.path; })} title={file.path} className={`group relative overflow-hidden rounded-lg border transition-all focus-visible:ring-2 focus-visible:ring-ring ${selected ? 'border-primary ring-2 ring-primary/40' : 'border-border/70 hover:border-primary/50'}`}>
                  <BoardThumbnail workspaceId={workspaceId} planId={planId} path={file.path} className="aspect-[16/10]" />
                </button>;
              })}
            </div>
          ) : (
            <p className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">{t('No images in assets/ yet. Upload an image or logo above.')}</p>
          )}
          <div>
            <p className="mb-1.5 text-xs font-medium">{t('Display mode')}</p>
            <div className="grid grid-cols-3 gap-2">
              {([{ id: 'cover', label: t('Cover') }, { id: 'logo', label: t('Logo') }, { id: 'contain', label: t('Fit') }] as const).map(mode => (
                <button key={mode.id} type="button" aria-pressed={coverFit === mode.id} onClick={() => mutate(board => { board.coverFit = mode.id; })} className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring ${coverFit === mode.id ? 'border-primary bg-primary/10 text-primary' : 'border-border hover:bg-muted/40'}`}>{mode.label}</button>
              ))}
            </div>
          </div>
        </section>

        <section className="space-y-3 border-t border-border/60 pt-4">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t('Sidebar Navigation')}</h3>
          <label className="grid gap-1.5 text-xs font-medium">{t('Sidebar heading')}<Input value={version.board.navLabel ?? ''} maxLength={40} placeholder={t('Project')} onChange={event => mutate(board => { if (event.target.value) board.navLabel = event.target.value; else delete board.navLabel; })} className="h-9 text-xs" /></label>
          <label className="grid gap-1.5 text-xs font-medium">{t('Milestone version label')}<Input value={version.board.versionLabel ?? ''} maxLength={64} placeholder="e.g. v1.0" onChange={event => mutate(board => { if (event.target.value) board.versionLabel = event.target.value; else delete board.versionLabel; })} onBlur={event => { const trimmed = event.target.value.trim(); if (trimmed !== (version.board.versionLabel ?? '')) { mutate(board => { if (trimmed) board.versionLabel = trimmed; else delete board.versionLabel; }); } }} className="h-9 font-mono text-xs" /></label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1.5 text-xs font-medium">{t('Category font')}<select aria-label={t('Category font')} className="h-9 rounded-lg border border-input bg-background px-3 text-xs" value={appearance.navFont || 'inherit'} onChange={event => setAppearance({ ...appearance, navFont: event.target.value as PlanningNavFont })}>
              <option value="inherit">{t('Inherit')}</option><option value="sans">{t('Sans')}</option><option value="editorial">{t('Editorial')}</option><option value="mono">{t('Mono')}</option><option value="display">{t('Display')}</option><option value="rounded">{t('Rounded')}</option>
            </select></label>
            <div>
              <p className="mb-1.5 text-xs font-medium">{t('Category size')}</p>
              <div className="grid grid-cols-4 gap-1.5">{(['xs', 'sm', 'md', 'lg'] as const).map(sz => <button key={sz} type="button" aria-pressed={(appearance.navSize || 'sm') === sz} onClick={() => setAppearance({ ...appearance, navSize: sz as PlanningNavSize })} className={`h-9 rounded-lg border text-xs uppercase focus-visible:ring-2 focus-visible:ring-ring ${(appearance.navSize || 'sm') === sz ? 'border-primary bg-primary/10 font-medium text-primary' : 'border-border hover:bg-muted/40'}`}>{sz}</button>)}</div>
            </div>
          </div>
          <div>
            <p className="mb-1.5 text-xs font-medium">{t('Category weight')}</p>
            <div className="grid grid-cols-4 gap-1.5">{([{ id: 'normal', label: t('Normal') }, { id: 'medium', label: t('Medium') }, { id: 'semibold', label: t('Semibold') }, { id: 'bold', label: t('Bold') }] as const).map(w => <button key={w.id} type="button" aria-pressed={(appearance.navWeight || 'normal') === w.id} onClick={() => setAppearance({ ...appearance, navWeight: w.id as PlanningNavWeight })} className={`rounded-lg border px-2 py-1.5 text-xs focus-visible:ring-2 focus-visible:ring-ring ${(appearance.navWeight || 'normal') === w.id ? 'border-primary bg-primary/10 font-medium text-primary' : 'border-border hover:bg-muted/40'}`}>{w.label}</button>)}</div>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/15 p-3">
            <p className="mb-1.5 text-[10px] font-medium uppercase tracking-[.16em] text-muted-foreground">{version.board.navLabel?.trim() || t('Project')}</p>
            <div style={{ fontFamily: NAV_FONT_STACKS[appearance.navFont || 'inherit'] }} className={`space-y-1 ${NAV_SIZE_CLASSES[appearance.navSize || 'sm']}`}>
              <div className="rounded bg-primary/10 px-2 py-1 font-semibold text-primary">{t('Architecture')}</div>
              <div className={`px-2 py-1 text-muted-foreground ${NAV_WEIGHT_CLASSES[appearance.navWeight || 'normal']}`}>{t('Milestones')}</div>
            </div>
          </div>
        </section>

        <section className="space-y-4 border-t border-border/60 pt-4">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t('Reading & Theme')}</h3>
          <label className="grid gap-2 text-xs font-medium">{t('Typography')}<select aria-label={t('Plan font')} className="h-9 rounded-lg border border-input bg-background px-3" value={appearance.font} onChange={event => setAppearance({ ...appearance, font: event.target.value as typeof appearance.font })}><option value="sans">{t('Modern · Sans serif')}</option><option value="editorial">{t('Editorial · Serif')}</option><option value="mono">{t('Technical · Monospace')}</option></select></label>
          <div><p className="mb-2 text-xs font-medium">{t('Accent color')}</p><div className="flex flex-wrap gap-2">{([{ id: 'default', label: t('App theme'), aria: t('default accent') }, { id: 'blue', label: t('Blue'), aria: t('blue accent') }, { id: 'sage', label: t('Sage'), aria: t('sage accent') }, { id: 'amber', label: t('Amber'), aria: t('amber accent') }, { id: 'rose', label: t('Rose'), aria: t('rose accent') }] as const).map(accent => <button key={accent.id} type="button" aria-label={accent.aria} aria-pressed={appearance.accent === accent.id} onClick={() => setAppearance({ ...appearance, accent: accent.id })} className={`flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs focus-visible:ring-2 focus-visible:ring-ring ${appearance.accent === accent.id ? 'border-primary bg-primary/10 text-primary' : 'border-border'}`}><span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: `hsl(${{ default: 250, blue: 212, sage: 154, amber: 35, rose: 345 }[accent.id]} 60% 55%)` }} />{accent.label}</button>)}</div></div>
          <label className="grid gap-2 text-xs font-medium">{t('Content spacing')}<select aria-label={t('Plan density')} className="h-9 rounded-lg border border-input bg-background px-3" value={appearance.density} onChange={event => setAppearance({ ...appearance, density: event.target.value as typeof appearance.density })}><option value="comfortable">{t('Comfortable')}</option><option value="compact">{t('Compact')}</option></select></label>
          <p className="text-xs leading-5 text-muted-foreground">{t('Saved with the plan, alongside its content and images.')}</p>
        </section>
      </fieldset>
    </DialogContent></Dialog>
    <Dialog open={Boolean(deleting)} onOpenChange={open => { if (!open) setDeleting(null); }}><DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>{deleting?.kind === 'item' ? t('Delete item?') : t('Delete section?')}</DialogTitle><DialogDescription>{t('“{title}” will be removed from this plan. Media files remain in the plan folder.', { title: deleting?.title ?? '' })}</DialogDescription></DialogHeader><DialogFooter><Button variant="outline" onClick={() => setDeleting(null)}>{t('Cancel')}</Button><Button variant="destructive" disabled={conflict || readOnly} onClick={confirmDelete}><Trash2 className="mr-2 h-4 w-4" />{t('Delete')}</Button></DialogFooter></DialogContent></Dialog>
    <Dialog open={Boolean(review)} onOpenChange={open => { if (!open && !reviewBusy) setReview(null); }}><DialogContent className="sm:max-w-3xl"><DialogHeader><DialogTitle>{t('Review your local draft')}</DialogTitle><DialogDescription>{t('Changes below compare the latest saved plan with your preserved draft. Applying replaces only the saved revision shown here.')}</DialogDescription></DialogHeader>{review && <div className="max-h-[55vh] overflow-y-auto"><PlanningDiffView before={JSON.stringify(review.latest?.board || null, null, 2)} after={JSON.stringify(review.draft, null, 2)} beforeLabel={t('Latest saved plan')} afterLabel={t('Local draft')} summaryItems={boardChanges(review.latest?.board || null, review.draft)} maxHeightClass="max-h-64" /></div>}<DialogFooter><Button variant="ghost" disabled={reviewBusy} onClick={() => setReview(null)}>{t('Cancel')}</Button><Button variant="outline" disabled={reviewBusy} onClick={() => void resolveDraft(false)}>{t('Use saved plan')}</Button><Button disabled={reviewBusy} onClick={() => void resolveDraft(true)}>{t('Apply my draft')}</Button></DialogFooter></DialogContent></Dialog>
  </div>;
}

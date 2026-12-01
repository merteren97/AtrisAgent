import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckSquare,
  ChevronRight,
  Columns2,
  FileText,
  FolderTree,
  GitCompare,
  Image as ImageIcon,
  Layers,
  ListChecks,
  MessageSquare,
  RefreshCw,
  Search,
  Sparkles,
  StickyNote,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { MarkdownView } from './MarkdownView';
import { Sheet } from './Sheet';

export type BoardStatus = 'idea' | 'in-progress' | 'review' | 'done' | 'blocked';
export type BoardSectionKind =
  | 'section'
  | 'gallery'
  | 'comparison'
  | 'checklist'
  | 'research'
  | 'note'
  | string;

export interface BoardMediaRef {
  path: string;
  alt?: string;
  label?: string;
}

export interface BoardCompare {
  mode: 'slider' | 'side-by-side';
  before: string;
  after: string;
}

export interface BoardItem {
  id: string;
  title: string;
  status?: BoardStatus;
  body?: string;
  summary?: string;
  media?: BoardMediaRef[];
  compare?: BoardCompare;
  prompt?: string;
  source?: string;
  tags?: string[];
  linkedFiles?: string[];
}

export interface BoardSection {
  id: string;
  title: string;
  kind: BoardSectionKind;
  status?: BoardStatus;
  summary?: string;
  cover?: string;
  body?: string;
  children?: BoardSection[];
  items?: BoardItem[];
}

export interface PlanningBoardViewProps {
  workspaceId: string;
  planId: string;
  board: any;
  revision: string;
  outline?: any;
  onBoardUpdated: (nextBoard: any, nextRevision: string) => void;
  onAskPlanChat: (promptText: string) => void;
  onRefresh: () => void;
}

interface MediaState {
  loading: boolean;
  dataUrl?: string;
  tooLarge?: boolean;
  byteSize?: number;
  mimeType?: string;
  error?: string;
}

interface ItemLocation {
  section: BoardSection;
  item: BoardItem;
}

const ALL_STATUSES: BoardStatus[] = ['idea', 'in-progress', 'review', 'done', 'blocked'];

function normalizeStatus(raw: unknown): BoardStatus {
  if (
    raw === 'idea' ||
    raw === 'in-progress' ||
    raw === 'review' ||
    raw === 'done' ||
    raw === 'blocked'
  ) {
    return raw;
  }
  return 'idea';
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isConflictError(error: unknown): boolean {
  if (!error) return false;
  const msg = error instanceof Error ? error.message : String(error);
  return /409|revision_conflict|changed on desktop|refresh to load/i.test(msg);
}

function getKindIcon(kind: BoardSectionKind, size = 15) {
  switch (kind) {
    case 'checklist':
      return <ListChecks size={size} />;
    case 'gallery':
      return <ImageIcon size={size} />;
    case 'comparison':
      return <GitCompare size={size} />;
    case 'research':
      return <Sparkles size={size} />;
    case 'note':
    case 'notes':
      return <StickyNote size={size} />;
    default:
      return <Layers size={size} />;
  }
}

function countAllItems(sections: BoardSection[]): Record<BoardStatus | 'total', number> {
  const counts: Record<BoardStatus | 'total', number> = {
    total: 0,
    idea: 0,
    'in-progress': 0,
    review: 0,
    done: 0,
    blocked: 0,
  };
  const visit = (list: BoardSection[]) => {
    for (const sec of list) {
      for (const item of sec.items ?? []) {
        const s = normalizeStatus(item.status);
        counts.total += 1;
        counts[s] += 1;
      }
      if (sec.children?.length) visit(sec.children);
    }
  };
  visit(sections);
  return counts;
}

function countSectionItems(section: BoardSection): { total: number; done: number } {
  let total = 0;
  let done = 0;
  const visit = (sec: BoardSection) => {
    for (const item of sec.items ?? []) {
      total += 1;
      if (normalizeStatus(item.status) === 'done') done += 1;
    }
    for (const child of sec.children ?? []) {
      visit(child);
    }
  };
  visit(section);
  return { total, done };
}

function findSectionPath(sections: BoardSection[], targetId: string): BoardSection[] {
  for (const sec of sections) {
    if (sec.id === targetId) return [sec];
    if (sec.children?.length) {
      const sub = findSectionPath(sec.children, targetId);
      if (sub.length > 0) return [sec, ...sub];
    }
  }
  return [];
}

function flattenSectionsForDisplay(sections: BoardSection[]): BoardSection[] {
  const result: BoardSection[] = [];
  const visit = (list: BoardSection[]) => {
    for (const sec of list) {
      result.push(sec);
      if (sec.children?.length) visit(sec.children);
    }
  };
  visit(sections);
  return result;
}

function matchesItemFilter(
  item: BoardItem,
  statusFilter: BoardStatus | 'all',
  query: string,
  effectiveStatus?: BoardStatus,
): boolean {
  const status = effectiveStatus ?? normalizeStatus(item.status);
  if (statusFilter !== 'all' && status !== statusFilter) return false;
  if (!query) return true;
  const q = query.toLowerCase();
  const hay = [
    item.title,
    item.summary,
    item.body,
    item.source,
    item.prompt,
    ...(item.tags ?? []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

function stripMarkdownPreview(text: string | undefined): string {
  if (!text) return '';
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~[\]()]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function PlanningBoardView({
  workspaceId,
  planId,
  board,
  revision,
  outline,
  onBoardUpdated,
  onAskPlanChat,
  onRefresh,
}: PlanningBoardViewProps) {
  const { t, locale } = useI18n();
  const [statusFilter, setStatusFilter] = useState<BoardStatus | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(null);
  const [treeSheetOpen, setTreeSheetOpen] = useState(false);
  const [detailTarget, setDetailTarget] = useState<ItemLocation | null>(null);
  const [fetchedSections, setFetchedSections] = useState<Record<string, BoardSection>>({});
  const [loadingSectionId, setLoadingSectionId] = useState<string | null>(null);
  const [mediaCache, setMediaCache] = useState<Record<string, MediaState>>({});
  const [compareMode, setCompareMode] = useState<'before' | 'after' | 'side-by-side'>('side-by-side');
  const [optimisticStatuses, setOptimisticStatuses] = useState<Record<string, BoardStatus>>({});
  const [previousStatuses, setPreviousStatuses] = useState<Record<string, BoardStatus>>({});
  const [converting, setConverting] = useState(false);
  const [updatingKey, setUpdatingKey] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const sections: BoardSection[] = useMemo(
    () => (Array.isArray(board?.sections) ? (board.sections as BoardSection[]) : []),
    [board],
  );

  // Clear optimistic overrides when board revision advances
  useEffect(() => {
    setOptimisticStatuses({});
  }, [revision, board]);

  const statusLabel = useCallback(
    (status: BoardStatus): string => {
      switch (status) {
        case 'idea':
          return t('plan.idea');
        case 'in-progress':
          return t('plan.inProgress');
        case 'review':
          return t('plan.review');
        case 'done':
          return t('plan.done');
        case 'blocked':
          return t('plan.blocked');
      }
    },
    [t],
  );

  const getEffectiveStatus = useCallback(
    (sectionId: string, item: BoardItem): BoardStatus => {
      return optimisticStatuses[`${sectionId}:${item.id}`] ?? normalizeStatus(item.status);
    },
    [optimisticStatuses],
  );

  const progressCounts = useMemo(() => {
    const counts: Record<BoardStatus | 'total', number> = {
      total: 0,
      idea: 0,
      'in-progress': 0,
      review: 0,
      done: 0,
      blocked: 0,
    };
    const visit = (list: BoardSection[]) => {
      for (const sec of list) {
        for (const item of sec.items ?? []) {
          const s = getEffectiveStatus(sec.id, item);
          counts.total += 1;
          counts[s] += 1;
        }
        if (sec.children?.length) visit(sec.children);
      }
    };
    visit(sections);
    return counts;
  }, [sections, getEffectiveStatus]);

  const progressPct =
    progressCounts.total > 0 ? Math.round((progressCounts.done / progressCounts.total) * 100) : 0;

  const sectionPath = useMemo(
    () => (selectedSectionId ? findSectionPath(sections, selectedSectionId) : []),
    [sections, selectedSectionId],
  );

  const activeSection = sectionPath.length > 0 ? sectionPath[sectionPath.length - 1] : null;

  const visibleSections = useMemo(() => {
    const q = searchQuery.trim();
    if (q || statusFilter !== 'all') {
      const baseList = activeSection ? [activeSection, ...(activeSection.children ?? [])] : flattenSectionsForDisplay(sections);
      return baseList.filter((sec) => {
        const items = sec.items ?? [];
        const hasMatchingItem = items.some((item) =>
          matchesItemFilter(item, statusFilter, q, getEffectiveStatus(sec.id, item)),
        );
        const sectionMatchesQuery = q
          ? [sec.title, sec.summary, sec.body].filter(Boolean).join(' ').toLowerCase().includes(q.toLowerCase())
          : false;
        return hasMatchingItem || (statusFilter === 'all' && sectionMatchesQuery);
      });
    }
    if (activeSection) {
      return [activeSection, ...(activeSection.children ?? [])];
    }
    return flattenSectionsForDisplay(sections);
  }, [sections, activeSection, searchQuery, statusFilter, getEffectiveStatus]);

  const handleConvertBoard = async () => {
    setConverting(true);
    setActionError(null);
    setConflictError(null);
    try {
      const res = (await api.planBoardUpdate(workspaceId, planId, revision || '0', {
        type: 'convertBoard',
      })) as unknown as { board?: unknown; revision?: string };
      if (res?.board) {
        onBoardUpdated(res.board, res.revision ?? revision);
      } else {
        onRefresh();
      }
    } catch (err) {
      if (isConflictError(err)) {
        setConflictError(
          locale === 'tr'
            ? 'Pano masaüstünde değişti. En son sürümü yüklemek için yenileyin.'
            : 'Board changed on desktop. Refresh to load the latest revision.',
        );
      } else {
        setActionError(err instanceof Error ? err.message : 'Failed to convert plan to board.');
      }
    } finally {
      setConverting(false);
    }
  };

  const handleUpdateItemStatus = async (sectionId: string, item: BoardItem, nextStatus: BoardStatus) => {
    const key = `${sectionId}:${item.id}`;
    const prev = getEffectiveStatus(sectionId, item);
    if (prev === nextStatus) return;

    setConflictError(null);
    setActionError(null);
    setOptimisticStatuses((m) => ({ ...m, [key]: nextStatus }));
    setUpdatingKey(key);

    try {
      const res = (await api.planBoardUpdate(workspaceId, planId, revision || '0', {
        type: 'setItemStatus',
        sectionId,
        itemId: item.id,
        status: nextStatus,
      })) as unknown as { board?: unknown; revision?: string };

      if (res?.board) {
        onBoardUpdated(res.board, res.revision ?? revision);
      } else {
        onRefresh();
      }
      if (detailTarget && detailTarget.item.id === item.id && detailTarget.section.id === sectionId) {
        setDetailTarget({
          ...detailTarget,
          item: { ...detailTarget.item, status: nextStatus },
        });
      }
    } catch (err) {
      // Revert optimistic update
      setOptimisticStatuses((m) => {
        const next = { ...m };
        delete next[key];
        return next;
      });
      if (isConflictError(err)) {
        setConflictError(
          locale === 'tr'
            ? 'Pano masaüstünde değişti. Yenilemek için dokunun.'
            : 'Board changed on desktop. Tap Refresh to sync.',
        );
      } else {
        setActionError(err instanceof Error ? err.message : 'Failed to update status.');
      }
    } finally {
      setUpdatingKey(null);
    }
  };

  const handleToggleChecklist = (sectionId: string, item: BoardItem) => {
    const key = `${sectionId}:${item.id}`;
    const current = getEffectiveStatus(sectionId, item);
    if (current === 'done') {
      const fallback = previousStatuses[key] && previousStatuses[key] !== 'done' ? previousStatuses[key] : 'idea';
      void handleUpdateItemStatus(sectionId, item, fallback);
    } else {
      setPreviousStatuses((m) => ({ ...m, [key]: current }));
      void handleUpdateItemStatus(sectionId, item, 'done');
    }
  };

  const openDetailSheet = async (section: BoardSection, item: BoardItem) => {
    setDetailTarget({ section, item });
    setCompareMode(item.compare?.mode === 'side-by-side' ? 'side-by-side' : 'after');

    const bodyText = item.body ?? item.summary ?? '';
    const looksTruncated = bodyText.endsWith('…') || (!item.body && Boolean(board));
    if (looksTruncated && !fetchedSections[section.id]) {
      setLoadingSectionId(section.id);
      try {
        const res = (await api.planBoardSection(workspaceId, planId, section.id)) as unknown as
          | { section?: BoardSection }
          | BoardSection;
        const fullSection = 'section' in res && res.section ? res.section : (res as BoardSection);
        if (fullSection && fullSection.id) {
          setFetchedSections((prev) => ({ ...prev, [section.id]: fullSection }));
          const fullItem = fullSection.items?.find((i) => i.id === item.id);
          if (fullItem) {
            setDetailTarget({ section: fullSection, item: fullItem });
          }
        }
      } catch {
        /* keep existing truncated preview */
      } finally {
        setLoadingSectionId(null);
      }
    }
  };

  // Lazy-load media thumbnails when detail sheet is open
  useEffect(() => {
    const mediaList = detailTarget?.item.media ?? [];
    if (mediaList.length === 0) return;

    for (const ref of mediaList) {
      if (!ref.path || mediaCache[ref.path]) continue;
      setMediaCache((prev) => ({ ...prev, [ref.path]: { loading: true } }));

      api
        .planMedia(workspaceId, planId, ref.path)
        .then((res) => {
          const mediaRes = res as unknown as Record<string, unknown>;
          if (mediaRes?.tooLarge) {
            setMediaCache((prev) => ({
              ...prev,
              [ref.path]: {
                loading: false,
                tooLarge: true,
                byteSize: typeof mediaRes.byteSize === 'number' ? mediaRes.byteSize : undefined,
                mimeType: typeof mediaRes.mimeType === 'string' ? mediaRes.mimeType : undefined,
              },
            }));
            return;
          }
          const dataUrl =
            typeof mediaRes?.dataUrl === 'string'
              ? mediaRes.dataUrl
              : typeof mediaRes?.dataBase64 === 'string'
                ? `data:${typeof mediaRes.mimeType === 'string' ? mediaRes.mimeType : 'image/png'};base64,${mediaRes.dataBase64}`
                : undefined;
          setMediaCache((prev) => ({
            ...prev,
            [ref.path]: {
              loading: false,
              dataUrl,
              byteSize: typeof mediaRes?.byteSize === 'number' ? mediaRes.byteSize : undefined,
              mimeType: typeof mediaRes?.mimeType === 'string' ? mediaRes.mimeType : undefined,
            },
          }));
        })
        .catch((err) => {
          setMediaCache((prev) => ({
            ...prev,
            [ref.path]: {
              loading: false,
              error: err instanceof Error ? err.message : 'Failed to load image.',
            },
          }));
        });
    }
  }, [detailTarget, mediaCache, workspaceId, planId]);

  const renderSectionTreeNodes = (nodes: BoardSection[], depth = 0) => {
    if (depth > 4) return null;
    return nodes.map((sec) => {
      const { total, done } = countSectionItems(sec);
      const isSelected = selectedSectionId === sec.id;
      return (
        <div key={sec.id}>
          <button
            type="button"
            className="plan-toc-item"
            style={{
              width: '100%',
              paddingLeft: `${10 + depth * 16}px`,
              justifyContent: 'space-between',
              gap: '8px',
              background: isSelected
                ? 'color-mix(in srgb, hsl(var(--primary)) 14%, transparent)'
                : undefined,
              fontWeight: isSelected ? 700 : 500,
            }}
            onClick={() => {
              setSelectedSectionId(sec.id);
              setTreeSheetOpen(false);
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
              <span style={{ color: 'var(--muted-fg)', flexShrink: 0 }}>{getKindIcon(sec.kind, 15)}</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {sec.title}
              </span>
            </span>
            <span className="plan-count-badge">
              {done}/{total}
            </span>
          </button>
          {sec.children && sec.children.length > 0 && renderSectionTreeNodes(sec.children, depth + 1)}
        </div>
      );
    });
  };

  // Empty board state
  if (!board || sections.length === 0) {
    const outlineSections: Array<{ id: string; title: string; level?: number; body?: string }> =
      Array.isArray(outline?.sections) ? outline.sections : [];
    return (
      <div className="plan-shell">
        {conflictError && (
          <div className="plan-run-bar" role="alert">
            <span style={{ fontSize: '12px', color: 'hsl(var(--destructive))' }}>{conflictError}</span>
            <button type="button" className="filter-chip" onClick={onRefresh}>
              <RefreshCw size={14} />
              <span>{locale === 'tr' ? 'Yenile' : 'Refresh'}</span>
            </button>
          </div>
        )}
        {actionError && (
          <div className="plan-run-bar" role="alert">
            <span style={{ fontSize: '12px', color: 'hsl(var(--destructive))' }}>{actionError}</span>
          </div>
        )}

        <div className="empty-state" style={{ display: 'grid', gap: '12px', justifyItems: 'center' }}>
          <Layers size={28} style={{ color: 'var(--muted-fg)' }} />
          <div>
            <strong style={{ display: 'block', fontSize: '15px', color: 'var(--fg)', marginBottom: '4px' }}>
              {locale === 'tr' ? 'Henüz Planlama Panosu yok' : 'No Planning Board yet'}
            </strong>
            <span>
              {locale === 'tr'
                ? 'Planınızı etkileşimli görev kartlarına ve kontrol listelerine dönüştürün.'
                : 'Convert this plan into interactive sections, checklists, and status cards.'}
            </span>
          </div>
          <button
            type="button"
            className="primary-button"
            style={{ maxWidth: '280px', minHeight: '46px' }}
            disabled={converting}
            onClick={handleConvertBoard}
          >
            <Sparkles size={16} />
            <span>
              {converting
                ? locale === 'tr'
                  ? 'Dönüştürülüyor...'
                  : 'Converting...'
                : locale === 'tr'
                  ? 'Planı Panoya Dönüştür'
                  : 'Convert plan to Board'}
            </span>
          </button>
        </div>

        {outlineSections.length > 0 && (
          <div className="plan-section">
            <div className="plan-section-header">
              <h3>{locale === 'tr' ? 'Plan Taslağı' : 'Plan Outline'}</h3>
              <span className="plan-count-badge">{outlineSections.length}</span>
            </div>
            {outlineSections.map((sec) => (
              <div key={sec.id} className="board-card">
                <div className="board-card-top">
                  <span className="board-card-title">{sec.title}</span>
                </div>
                {sec.body && (
                  <p className="board-card-summary">
                    {stripMarkdownPreview(sec.body).slice(0, 180)}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="plan-shell">
      {/* Conflict / Action Error Banner */}
      {conflictError && (
        <div
          className="plan-run-bar"
          role="alert"
          style={{
            borderColor: 'hsl(var(--warning))',
            background: 'color-mix(in srgb, hsl(var(--warning)) 12%, hsl(var(--card)))',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            <AlertCircle size={16} style={{ color: 'hsl(var(--warning))', flexShrink: 0 }} />
            <span style={{ fontSize: '12px', fontWeight: 600 }}>{conflictError}</span>
          </div>
          <button type="button" className="filter-chip" onClick={onRefresh}>
            <RefreshCw size={14} />
            <span>{locale === 'tr' ? 'Yenile' : 'Refresh'}</span>
          </button>
        </div>
      )}

      {actionError && (
        <div
          className="plan-run-bar"
          role="alert"
          style={{
            borderColor: 'hsl(var(--destructive))',
            background: 'color-mix(in srgb, hsl(var(--destructive)) 10%, hsl(var(--card)))',
          }}
        >
          <span style={{ fontSize: '12px', color: 'hsl(var(--destructive))' }}>{actionError}</span>
          <button
            type="button"
            className="icon-button"
            aria-label={t('settings.closePanel')}
            onClick={() => setActionError(null)}
          >
            <X size={16} />
          </button>
        </div>
      )}

      {/* Overall Progress Header */}
      <div className="board-card" style={{ gap: '10px' }}>
        <div className="board-card-top" style={{ alignItems: 'center' }}>
          <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--fg)' }}>
            {locale === 'tr' ? 'İlerleme' : 'Progress'}
          </span>
          <span
            style={{
              fontSize: '13px',
              fontWeight: 800,
              fontVariantNumeric: 'tabular-nums',
              color: 'hsl(var(--primary))',
            }}
          >
            {progressCounts.done}/{progressCounts.total} ({progressPct}%)
          </span>
        </div>
        <div
          style={{
            height: '8px',
            borderRadius: '999px',
            background: 'var(--muted-bg)',
            overflow: 'hidden',
          }}
          role="progressbar"
          aria-valuenow={progressPct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            style={{
              height: '100%',
              width: `${progressPct}%`,
              borderRadius: '999px',
              background: 'hsl(var(--success))',
              transition: 'width 200ms ease',
            }}
          />
        </div>
        <div
          className="board-card-meta"
          style={{ fontVariantNumeric: 'tabular-nums', gap: '8px' }}
        >
          <span className="status-badge status-badge--done">
            {t('plan.done')}: {progressCounts.done}
          </span>
          <span className="status-badge status-badge--in-progress">
            {t('plan.inProgress')}: {progressCounts['in-progress']}
          </span>
          <span className="status-badge status-badge--review">
            {t('plan.review')}: {progressCounts.review}
          </span>
          <span className="status-badge status-badge--blocked">
            {t('plan.blocked')}: {progressCounts.blocked}
          </span>
          <span className="status-badge status-badge--idea">
            {t('plan.idea')}: {progressCounts.idea}
          </span>
        </div>
      </div>

      {/* Search + Sections Tree Button */}
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
        <div className="search" style={{ flex: 1, minWidth: 0, margin: 0 }}>
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={locale === 'tr' ? 'Bölüm veya öğe ara...' : 'Search sections & items...'}
            style={{ fontSize: '16px' }}
          />
          {searchQuery && (
            <button
              type="button"
              className="icon-button"
              style={{ width: '36px', height: '36px', minWidth: '36px', minHeight: '36px' }}
              aria-label={locale === 'tr' ? 'Aramayı temizle' : 'Clear search'}
              onClick={() => setSearchQuery('')}
            >
              <X size={15} />
            </button>
          )}
        </div>
        <button
          type="button"
          className="filter-chip"
          style={{ minHeight: '44px', flexShrink: 0 }}
          onClick={() => setTreeSheetOpen(true)}
        >
          <FolderTree size={16} />
          <span>{t('plan.sections')}</span>
        </button>
      </div>

      {/* Status Filter Strip */}
      <div className="chip-strip" role="tablist" aria-label="Status filter">
        <button
          type="button"
          role="tab"
          aria-selected={statusFilter === 'all'}
          className={`filter-chip ${statusFilter === 'all' ? 'is-active' : ''}`}
          onClick={() => setStatusFilter('all')}
        >
          {locale === 'tr' ? 'Tümü' : 'All'} ({progressCounts.total})
        </button>
        {ALL_STATUSES.map((st) => (
          <button
            key={st}
            type="button"
            role="tab"
            aria-selected={statusFilter === st}
            className={`filter-chip ${statusFilter === st ? 'is-active' : ''}`}
            onClick={() => setStatusFilter(st)}
          >
            {statusLabel(st)} ({progressCounts[st]})
          </button>
        ))}
      </div>

      {/* Hierarchical Breadcrumb */}
      {sectionPath.length > 0 && (
        <nav
          className="breadcrumb"
          aria-label="Section breadcrumb"
          style={{ overflowX: 'auto', whiteSpace: 'nowrap', padding: '2px 0' }}
        >
          <button
            type="button"
            style={{
              background: 'transparent',
              border: 0,
              color: 'hsl(var(--primary))',
              fontSize: '12px',
              fontWeight: 600,
              minHeight: '36px',
              padding: '0 4px',
            }}
            onClick={() => setSelectedSectionId(null)}
          >
            {locale === 'tr' ? 'Tüm Bölümler' : 'All Sections'}
          </button>
          {sectionPath.map((sec, idx) => {
            const isLast = idx === sectionPath.length - 1;
            return (
              <span key={sec.id} style={{ display: 'inline-flex', alignItems: 'center' }}>
                <ChevronRight size={14} className="breadcrumb-sep" />
                {isLast ? (
                  <strong>{sec.title}</strong>
                ) : (
                  <button
                    type="button"
                    style={{
                      background: 'transparent',
                      border: 0,
                      color: 'hsl(var(--primary))',
                      fontSize: '12px',
                      fontWeight: 600,
                      minHeight: '36px',
                      padding: '0 4px',
                    }}
                    onClick={() => setSelectedSectionId(sec.id)}
                  >
                    {sec.title}
                  </button>
                )}
              </span>
            );
          })}
        </nav>
      )}

      {/* Sections & Cards */}
      {visibleSections.length === 0 ? (
        <div className="empty-state">
          {locale === 'tr'
            ? 'Filtreyle eşleşen bölüm veya öğe bulunamadı.'
            : 'No sections or items match your filter.'}
        </div>
      ) : (
        visibleSections.map((sec) => {
          const items = (sec.items ?? []).filter((item) =>
            matchesItemFilter(item, statusFilter, searchQuery.trim(), getEffectiveStatus(sec.id, item)),
          );
          const secCounts = countSectionItems(sec);

          return (
            <section key={sec.id} className="plan-section">
              <div className="plan-section-header">
                <button
                  type="button"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '7px',
                    background: 'transparent',
                    border: 0,
                    padding: 0,
                    color: 'var(--fg)',
                    textAlign: 'left',
                    minHeight: '36px',
                  }}
                  onClick={() => setSelectedSectionId(sec.id)}
                >
                  <span style={{ color: 'var(--muted-fg)' }}>{getKindIcon(sec.kind, 15)}</span>
                  <h3>{sec.title}</h3>
                </button>
                <span className="plan-count-badge">
                  {secCounts.done}/{secCounts.total}
                </span>
              </div>

              {sec.summary && (
                <p className="board-card-summary" style={{ padding: '0 2px' }}>
                  {sec.summary}
                </p>
              )}

              {items.map((item) => {
                const effStatus = getEffectiveStatus(sec.id, item);
                const isDone = effStatus === 'done';
                const isChecklist = sec.kind === 'checklist';
                const previewText = stripMarkdownPreview(item.summary || item.body);
                const mediaCount = (item.media?.length ?? 0) + (item.linkedFiles?.length ?? 0);
                const isUpdating = updatingKey === `${sec.id}:${item.id}`;

                if (isChecklist) {
                  return (
                    <div
                      key={item.id}
                      className="board-card"
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: '10px',
                        padding: '10px 12px',
                        opacity: isUpdating ? 0.75 : 1,
                      }}
                    >
                      <button
                        type="button"
                        aria-label={isDone ? 'Mark incomplete' : 'Mark done'}
                        aria-pressed={isDone}
                        onClick={() => handleToggleChecklist(sec.id, item)}
                        style={{
                          minWidth: '44px',
                          minHeight: '44px',
                          borderRadius: '10px',
                          border: isDone
                            ? '1px solid hsl(var(--success))'
                            : '1px solid var(--border-hairline)',
                          background: isDone
                            ? 'color-mix(in srgb, hsl(var(--success)) 18%, transparent)'
                            : 'var(--secondary-bg)',
                          color: isDone ? 'hsl(var(--success))' : 'var(--muted-fg)',
                          display: 'grid',
                          placeItems: 'center',
                          flexShrink: 0,
                        }}
                      >
                        {isDone ? <Check size={18} /> : <CheckSquare size={17} />}
                      </button>

                      <button
                        type="button"
                        onClick={() => void openDetailSheet(sec, item)}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          background: 'transparent',
                          border: 0,
                          padding: '4px 0',
                          textAlign: 'left',
                          display: 'grid',
                          gap: '6px',
                          color: 'inherit',
                        }}
                      >
                        <div className="board-card-top">
                          <span
                            className="board-card-title"
                            style={{
                              textDecoration: isDone ? 'line-through' : 'none',
                              opacity: isDone ? 0.7 : 1,
                            }}
                          >
                            {item.title}
                          </span>
                          <span className={`status-badge status-badge--${effStatus}`}>
                            {statusLabel(effStatus)}
                          </span>
                        </div>
                        {previewText && (
                          <p
                            className="board-card-summary"
                            style={{
                              display: '-webkit-box',
                              WebkitLineClamp: 2,
                              WebkitBoxOrient: 'vertical',
                              overflow: 'hidden',
                            }}
                          >
                            {previewText}
                          </p>
                        )}
                      </button>
                    </div>
                  );
                }

                return (
                  <button
                    key={item.id}
                    type="button"
                    className="board-card"
                    onClick={() => void openDetailSheet(sec, item)}
                  >
                    <div className="board-card-top">
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '7px',
                          minWidth: 0,
                        }}
                      >
                        <span style={{ color: 'var(--muted-fg)', flexShrink: 0 }}>
                          {getKindIcon(sec.kind, 15)}
                        </span>
                        <span className="board-card-title">{item.title}</span>
                      </span>
                      <span className={`status-badge status-badge--${effStatus}`}>
                        {statusLabel(effStatus)}
                      </span>
                    </div>

                    {previewText && (
                      <p
                        className="board-card-summary"
                        style={{
                          display: '-webkit-box',
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical',
                          overflow: 'hidden',
                        }}
                      >
                        {previewText}
                      </p>
                    )}

                    {(mediaCount > 0 || item.compare || item.source) && (
                      <div className="board-card-meta">
                        {mediaCount > 0 && (
                          <span className="mission-dep-pill">
                            <ImageIcon size={11} style={{ marginRight: '4px', verticalAlign: '-1px' }} />
                            {mediaCount}
                          </span>
                        )}
                        {item.compare && (
                          <span className="mission-dep-pill">
                            <GitCompare size={11} style={{ marginRight: '4px', verticalAlign: '-1px' }} />
                            {locale === 'tr' ? 'Karşılaştırma' : 'Compare'}
                          </span>
                        )}
                        {item.source && (
                          <span className="mission-dep-pill">
                            <FileText size={11} style={{ marginRight: '4px', verticalAlign: '-1px' }} />
                            {item.source}
                          </span>
                        )}
                      </div>
                    )}
                  </button>
                );
              })}
            </section>
          );
        })
      )}

      {/* Section Tree Sheet */}
      {treeSheetOpen && (
        <Sheet
          title={t('plan.sections')}
          subtitle={
            locale === 'tr'
              ? 'Atlamak için bir bölüme dokunun'
              : 'Tap any section to jump directly'
          }
          size="tall"
          onClose={() => setTreeSheetOpen(false)}
        >
          <div className="plan-toc">
            <button
              type="button"
              className="plan-toc-item"
              style={{
                width: '100%',
                justifyContent: 'space-between',
                fontWeight: selectedSectionId === null ? 700 : 500,
              }}
              onClick={() => {
                setSelectedSectionId(null);
                setTreeSheetOpen(false);
              }}
            >
              <span>{locale === 'tr' ? 'Tüm Bölümler' : 'All Sections'}</span>
              <span className="plan-count-badge">
                {progressCounts.done}/{progressCounts.total}
              </span>
            </button>
            {renderSectionTreeNodes(sections, 0)}
          </div>
        </Sheet>
      )}

      {/* Card Detail Sheet */}
      {detailTarget && (
        <Sheet
          title={detailTarget.item.title}
          subtitle={detailTarget.section.title}
          size="tall"
          onClose={() => setDetailTarget(null)}
          footer={
            <button
              type="button"
              className="primary-button"
              onClick={() => {
                const item = detailTarget.item;
                const prompt =
                  item.prompt ||
                  `Let's discuss "${item.title}" from section "${detailTarget.section.title}"${item.source ? ` (source: ${item.source})` : ''}.`;
                setDetailTarget(null);
                onAskPlanChat(prompt);
              }}
            >
              <MessageSquare size={16} />
              <span>{locale === 'tr' ? 'Plan Sohbetinde Tartış' : 'Discuss in Plan Chat'}</span>
            </button>
          }
        >
          <div style={{ display: 'grid', gap: '16px' }}>
            {/* Quick Status Picker */}
            <div style={{ display: 'grid', gap: '6px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: 'var(--muted-fg)', textTransform: 'uppercase' }}>
                {locale === 'tr' ? 'Durum' : 'Status'}
              </span>
              <div className="chip-strip">
                {ALL_STATUSES.map((st) => {
                  const active = getEffectiveStatus(detailTarget.section.id, detailTarget.item) === st;
                  return (
                    <button
                      key={st}
                      type="button"
                      className={`filter-chip ${active ? 'is-active' : ''}`}
                      onClick={() =>
                        void handleUpdateItemStatus(detailTarget.section.id, detailTarget.item, st)
                      }
                    >
                      {statusLabel(st)}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Body Markdown */}
            {loadingSectionId === detailTarget.section.id ? (
              <p style={{ fontSize: '13px', color: 'var(--muted-fg)' }}>
                {locale === 'tr' ? 'Tam içerik yükleniyor...' : 'Loading full section...'}
              </p>
            ) : (detailTarget.item.body || detailTarget.item.summary) ? (
              <MarkdownView content={detailTarget.item.body || detailTarget.item.summary || ''} />
            ) : null}

            {/* Before / After Comparison */}
            {detailTarget.item.compare && (
              <div style={{ display: 'grid', gap: '10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700 }}>
                    {locale === 'tr' ? 'Önce / Sonra' : 'Before / After'}
                  </span>
                  <div className="seg-tabs" style={{ padding: '2px' }}>
                    {(['before', 'after', 'side-by-side'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        className={`seg-tab ${compareMode === mode ? 'is-active' : ''}`}
                        style={{ minHeight: '44px', padding: '0 10px', fontSize: '11px' }}
                        onClick={() => setCompareMode(mode)}
                      >
                        {mode === 'before'
                          ? locale === 'tr'
                            ? 'Önce'
                            : 'Before'
                          : mode === 'after'
                            ? locale === 'tr'
                              ? 'Sonra'
                              : 'After'
                            : locale === 'tr'
                              ? 'Yan yana'
                              : 'Side-by-side'}
                      </button>
                    ))}
                  </div>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: compareMode === 'side-by-side' ? '1fr 1fr' : '1fr',
                    gap: '10px',
                  }}
                >
                  {(compareMode === 'before' || compareMode === 'side-by-side') && (
                    <div className="board-card" style={{ padding: '10px' }}>
                      <span className="eyebrow" style={{ fontSize: '10px' }}>
                        <Columns2 size={12} style={{ marginRight: '4px', verticalAlign: '-2px' }} />
                        {locale === 'tr' ? 'Önce' : 'Before'}
                      </span>
                      <MarkdownView content={detailTarget.item.compare.before} />
                    </div>
                  )}
                  {(compareMode === 'after' || compareMode === 'side-by-side') && (
                    <div className="board-card" style={{ padding: '10px' }}>
                      <span className="eyebrow" style={{ fontSize: '10px' }}>
                        <Columns2 size={12} style={{ marginRight: '4px', verticalAlign: '-2px' }} />
                        {locale === 'tr' ? 'Sonra' : 'After'}
                      </span>
                      <MarkdownView content={detailTarget.item.compare.after} />
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Media Previews */}
            {detailTarget.item.media && detailTarget.item.media.length > 0 && (
              <div style={{ display: 'grid', gap: '10px' }}>
                <span style={{ fontSize: '12px', fontWeight: 700 }}>
                  {locale === 'tr' ? 'Medya' : 'Media'}
                </span>
                {detailTarget.item.media.map((m) => {
                  const state = mediaCache[m.path];
                  return (
                    <div key={m.path} className="board-card" style={{ padding: '10px' }}>
                      {m.label && (
                        <strong style={{ fontSize: '12px' }}>{m.label}</strong>
                      )}
                      {!state || state.loading ? (
                        <span style={{ fontSize: '12px', color: 'var(--muted-fg)' }}>
                          {locale === 'tr' ? 'Görsel yükleniyor...' : 'Loading preview...'}
                        </span>
                      ) : state.tooLarge ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: 'var(--muted-fg)' }}>
                          <ImageIcon size={16} />
                          <span>
                            {m.path} ({formatBytes(state.byteSize)}) —{' '}
                            {locale === 'tr' ? 'Mobil önizleme için çok büyük' : 'Too large for mobile preview'}
                          </span>
                        </div>
                      ) : state.error ? (
                        <span style={{ fontSize: '12px', color: 'hsl(var(--destructive))' }}>
                          {state.error}
                        </span>
                      ) : state.dataUrl ? (
                        <img
                          src={state.dataUrl}
                          alt={m.alt || m.label || m.path}
                          style={{
                            width: '100%',
                            height: 'auto',
                            borderRadius: '10px',
                            objectFit: 'contain',
                            maxHeight: '320px',
                          }}
                        />
                      ) : (
                        <span style={{ fontSize: '12px', color: 'var(--muted-fg)' }}>{m.path}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Source & Prompt */}
            {(detailTarget.item.source || detailTarget.item.prompt) && (
              <div className="board-card" style={{ padding: '10px', gap: '6px' }}>
                {detailTarget.item.source && (
                  <div style={{ fontSize: '12px', color: 'var(--muted-fg)' }}>
                    <strong>{t('manual.source')}:</strong> {detailTarget.item.source}
                  </div>
                )}
                {detailTarget.item.prompt && (
                  <div style={{ fontSize: '12px', color: 'var(--muted-fg)' }}>
                    <strong>{locale === 'tr' ? 'İstem:' : 'Prompt:'}</strong> {detailTarget.item.prompt}
                  </div>
                )}
              </div>
            )}
          </div>
        </Sheet>
      )}
    </div>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { History, Loader2, RefreshCw, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { useI18n } from '@/stores/language-store';
import {
  listPlanHistory,
  planApi,
  readPlanHistoryEntry,
  restorePlanHistoryEntry,
  type DocumentVersion,
  type PlanningBoardVersion,
  type PlanningHistoryDetail,
  type PlanningHistoryEntry,
} from '@/stores/planning-store';
import { apiRequest } from '@/lib/api-client';
import { PlanningDiffView } from './planning-diff-view';

function formatTimestamp(iso: string, locale: string): string {
  try {
    return new Date(iso).toLocaleString(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function PlanningHistoryPanel({
  workspaceId,
  planId,
  filterPath,
  readOnly = false,
  onRestored,
}: {
  workspaceId: string;
  planId: string;
  filterPath?: string;
  readOnly?: boolean;
  onRestored?: (kind: 'board' | 'document', path: string) => void;
}) {
  const { t, locale } = useI18n();
  const [entries, setEntries] = useState<PlanningHistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<PlanningHistoryDetail | null>(null);
  const [currentText, setCurrentText] = useState('');
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const loadList = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const list = await listPlanHistory(workspaceId, planId, filterPath);
      setEntries(list);
      if (list.length && (!selectedId || !list.some((item) => item.id === selectedId))) {
        setSelectedId(list[0].id);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Could not load .history/ snapshots.'));
    } finally {
      setLoading(false);
    }
  }, [workspaceId, planId, filterPath, selectedId, t]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    void (async () => {
      try {
        const snapshot = await readPlanHistoryEntry(workspaceId, planId, selectedId);
        let live = '';
        if (snapshot.kind === 'board') {
          const boardRes = await apiRequest<PlanningBoardVersion | null>(
            `${planApi(workspaceId, planId)}/board`,
          ).catch(() => null);
          live = boardRes ? JSON.stringify(boardRes.board, null, 2) : '';
        } else {
          const docRes = await apiRequest<DocumentVersion>(
            `${planApi(workspaceId, planId)}/document?path=${encodeURIComponent(snapshot.targetPath)}`,
          ).catch(() => null);
          live = docRes?.content || '';
        }
        if (!cancelled) {
          setDetail(snapshot);
          setCurrentText(live);
        }
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : t('Could not read snapshot.'));
        }
      } finally {
        if (!cancelled) setLoadingDetail(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId, planId, selectedId, t]);

  const handleRestore = async () => {
    if (!detail || restoring) return;
    setRestoring(true);
    setError('');
    try {
      await restorePlanHistoryEntry(workspaceId, planId, detail.id);
      onRestored?.(detail.kind, detail.targetPath);
      await loadList();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Could not restore snapshot.'));
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-5 py-2.5">
        <div className="flex items-center gap-2 text-xs font-medium">
          <History className="h-3.5 w-3.5 text-primary" />
          <span>{t('.history/ snapshots')}</span>
          <span className="tabular-nums text-muted-foreground">({entries.length})</span>
        </div>
        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={loading} onClick={() => void loadList()}>
          <RefreshCw className={`mr-1.5 h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          {t('Refresh')}
        </Button>
      </div>

      {error && (
        <div role="alert" className="shrink-0 border-b border-destructive/20 bg-destructive/5 px-5 py-2.5 text-xs text-destructive">
          {error}
        </div>
      )}

      {loading && !entries.length ? (
        <div role="status" className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('Loading history…')}
        </div>
      ) : !entries.length ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <History className="h-6 w-6 text-muted-foreground" />
          <p className="text-sm font-medium">{t('No history snapshots yet')}</p>
          <p className="max-w-sm text-xs text-muted-foreground">
            {t('Snapshots are created automatically whenever the board or documents are saved.')}
          </p>
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 md:grid-cols-[260px_minmax(0,1fr)]">
          <aside className="min-h-0 overflow-y-auto border-b border-border/60 md:border-b-0 md:border-r">
            <div className="divide-y divide-border/50">
              {entries.map((entry) => {
                const selected = entry.id === selectedId;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => setSelectedId(entry.id)}
                    className={`flex w-full min-w-0 flex-col gap-1 px-4 py-3 text-left transition-colors ${
                      selected ? 'bg-primary/10' : 'hover:bg-muted/40'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <Badge variant="outline" className="text-[10px] capitalize">
                        {entry.kind === 'board' ? t('Board') : t('Document')}
                      </Badge>
                      <span className="truncate font-mono text-[10px] tabular-nums text-muted-foreground">
                        {formatTimestamp(entry.createdAt, locale)}
                      </span>
                    </div>
                    <span className="truncate text-xs font-medium text-foreground" title={entry.targetPath}>
                      {entry.targetPath}
                    </span>
                    {(entry.summary || entry.source) && (
                      <span className="truncate text-[11px] text-muted-foreground">
                        {entry.summary || entry.source}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </aside>

          <div className="flex min-h-0 min-w-0 flex-col p-5">
            {loadingDetail ? (
              <div role="status" className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t('Loading snapshot…')}
              </div>
            ) : detail ? (
              <>
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="truncate text-sm font-semibold">{detail.targetPath}</h3>
                    <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
                      {t('Snapshot from {timestamp}', { timestamp: formatTimestamp(detail.createdAt, locale) })}
                      {detail.source ? ` · ${detail.source}` : ''}
                    </p>
                  </div>
                  {!readOnly && (
                    <Button size="sm" disabled={restoring} onClick={() => void handleRestore()}>
                      {restoring ? (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                      )}
                      {t('Restore version')}
                    </Button>
                  )}
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <PlanningDiffView
                    before={currentText}
                    after={detail.content || (detail.board ? JSON.stringify(detail.board, null, 2) : '')}
                    beforeLabel={t('Current saved')}
                    afterLabel={t('Snapshot')}
                    maxHeightClass="max-h-[58vh]"
                  />
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Code2, Columns2, Eye, FileWarning, History, Loader2, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { ApiError, apiRequest } from '@/lib/api-client';
import { useI18n } from '@/stores/language-store';
import { documentKey, isSharedPlanningWorkspace, planApi, usePlanningStore, type DocumentVersion, type PlanSyncState } from '@/stores/planning-store';
import { PlanningMedia } from './planning-media';
import { PlanningDiffView } from './planning-diff-view';
import { PlanningRecoveryPanel } from './planning-recovery-panel';

function normalizeAssetsPath(raw: string): string | null {
  const parts: string[] = [];
  for (const part of raw.replace(/\\/g, '/').split('/')) {
    if (part === '..') { if (!parts.length) return null; parts.pop(); }
    else if (part && part !== '.') parts.push(part);
  }
  const path = parts.join('/');
  return /^assets\//i.test(path) ? `assets/${path.slice(7)}` : null;
}

export function resolvePlanningLink(documentPath: string, link: string): string | null {
  let decoded: string;
  try { decoded = decodeURIComponent(link); } catch { return null; }
  if (/[\x00-\x1f]/.test(decoded)) return null;
  const atrisPlansMatch = /(?:^|[/\\])\.atris-plans[/\\][^/\\]+[/\\](assets[/\\][^?#]+)$/i.exec(decoded);
  if (atrisPlansMatch && !/^https?:/i.test(decoded)) {
    return normalizeAssetsPath(atrisPlansMatch[1]);
  }
  const stripped = decoded.replace(/^(?:\.[/\\])+/, '');
  if (/^assets[/\\]/i.test(stripped)) {
    return normalizeAssetsPath(stripped);
  }
  if (/^[a-z][\w+.-]*:|^[\\/]|\\/i.test(stripped)) return null;
  const parts = documentPath.split('/').slice(0, -1);
  for (const part of stripped.split('/')) { if (part === '..') { if (!parts.length) return null; parts.pop(); } else if (part && part !== '.') parts.push(part); }
  const path = parts.join('/');
  return path === 'plan.md' || /^(research|assets)\//.test(path) ? path : null;
}

export function PlanningMarkdown({ content, workspaceId, planId, path, cwd, onTask }: { content: string; workspaceId: string; planId: string; path: string; cwd?: string; onTask?: (line: number, checked: boolean) => void }) {
  const nodes: ReactNode[] = []; let buffer: string[] = []; let fenced = false;
  const flush = () => { if (buffer.length) { nodes.push(<MarkdownContent key={`text-${nodes.length}`} content={buffer.join('\n')} workspaceId={workspaceId} planId={planId} cwd={cwd} className="text-sm leading-7 [&_p]:leading-7 [&>div.font-semibold]:mt-6 [&>div.font-semibold]:text-lg" />); buffer = []; } };
  content.split('\n').forEach((line, index) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (!fenced) {
      const task = /^\s*[-*+] \[([ xX])\]\s+(.*)$/.exec(line);
      if (task) { flush(); nodes.push(<label key={`task-${index}`} className="my-2 flex items-start gap-3 text-sm leading-6"><input type="checkbox" className="mt-1.5 h-3.5 w-3.5 accent-primary" checked={task[1].toLowerCase() === 'x'} disabled={!onTask} onChange={event => onTask?.(index, event.target.checked)} /><MarkdownContent content={task[2]} workspaceId={workspaceId} planId={planId} cwd={cwd} /></label>); return; }
      const match = /^\s*!?\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(line);
      const local = match ? resolvePlanningLink(path, match[2]) : null;
      if (match && local && /\.(png|jpe?g|gif|webp|mp4|webm|mov|mp3|wav|ogg)$/i.test(local)) { flush(); nodes.push(<PlanningMedia key={`media-${index}-${local}`} workspaceId={workspaceId} planId={planId} path={local} label={match[1]} />); return; }
    }
    buffer.push(line);
  });
  flush();
  return <div className="min-w-0 space-y-3">{nodes}</div>;
}

export function PlanningDocumentEditor({ workspaceId, workspacePath, planId, path, refreshKey, onStatus, onOpen, onOpenHistory, readOnly = false, onSaved }: {
  workspaceId: string; workspacePath?: string; planId: string; path: string; refreshKey: number;
  onStatus: (status: PlanSyncState) => void; onOpen: (path: string) => void; onOpenHistory?: () => void; readOnly?: boolean; onSaved?: () => void;
}) {
  const { t } = useI18n();
  const key = documentKey(workspaceId, planId, path);
  const draft = usePlanningStore(state => readOnly ? undefined : state.drafts[key]);
  const [version, setVersion] = useState<DocumentVersion | null>(null);
  const [mode, setMode] = useState<'preview' | 'split' | 'edit'>(draft ? 'edit' : 'preview');
  const [error, setError] = useState(''); const [conflict, setConflict] = useState(false); const [review, setReview] = useState(false); const [saving, setSaving] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const alive = useRef(true); const busy = useRef(false);
  const requestGeneration = useRef(0);
  const endpoint = `${planApi(workspaceId, planId)}/document?path=${encodeURIComponent(path)}`;
  const load = useCallback(async () => {
    const generation = ++requestGeneration.current;
    try {
      const latest = await apiRequest<DocumentVersion>(endpoint);
      if (!alive.current || generation !== requestGeneration.current) return;
      const currentDraft = readOnly ? undefined : usePlanningStore.getState().drafts[key];
      setVersion(current => current?.revision === latest.revision && current.content === latest.content ? current : latest);
      if (currentDraft?.content === latest.content) { usePlanningStore.getState().clearDraft(key, currentDraft.content); setConflict(false); }
      else setConflict(Boolean(currentDraft && currentDraft.baseRevision !== latest.revision));
    } catch (cause) {
      if (!alive.current || generation !== requestGeneration.current) return;
      if (isSharedPlanningWorkspace(workspaceId) && (!(cause instanceof ApiError) || cause.status >= 500 || [408, 429].includes(cause.status))) setWaiting(true);
      else setError(cause instanceof Error ? cause.message : t('Could not load document.'));
    }
  }, [endpoint, key, readOnly, workspaceId, t]);
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; requestGeneration.current++; }; }, [load]);
  useEffect(() => { void load(); }, [refreshKey, load]);
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible' && !busy.current) void load(); };
    const timer = setInterval(refresh, 5_000); window.addEventListener('focus', refresh);
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [load]);
  const edit = (content: string) => {
    const current = usePlanningStore.getState().drafts[key];
    if (readOnly || !version) return;
    setError('');
    usePlanningStore.getState().setDraft(key, { content, baseContent: current?.baseContent ?? version.content, baseRevision: current?.baseRevision ?? version.revision });
  };
  const save = useCallback(async (revision?: string) => {
    const current = usePlanningStore.getState().drafts[key];
    if (readOnly || !current || busy.current) return;
    busy.current = true; setSaving(true); setWaiting(false); setError(''); requestGeneration.current++;
    try {
      const saved = await apiRequest<DocumentVersion>(endpoint, { method: 'PUT', body: JSON.stringify({ content: current.content, expectedRevision: revision || current.baseRevision }) });
      if (!alive.current) return;
      const newer = usePlanningStore.getState().drafts[key];
      if (newer && newer.content !== current.content) usePlanningStore.getState().setDraft(key, { ...newer, baseContent: saved.content, baseRevision: saved.revision });
      else usePlanningStore.getState().clearDraft(key, current.content);
      setVersion(saved); setConflict(false); setReview(false);
      onSaved?.();
    } catch (cause) {
      if (!alive.current) return;
      if (isSharedPlanningWorkspace(workspaceId) && (!(cause instanceof ApiError) || cause.status >= 500 || [408, 429].includes(cause.status))) {
        setWaiting(true);
        return;
      }
      setError(cause instanceof Error ? cause.message : t('Could not save document. Your draft is kept.'));
      if (cause instanceof ApiError && cause.status === 409) { setConflict(true); void load(); }
    } finally { busy.current = false; if (alive.current) setSaving(false); }
  }, [endpoint, key, load, readOnly, workspaceId, onSaved, t]);
  useEffect(() => {
    if (!draft || conflict || error || saving || !version) return;
    const timer = setTimeout(() => void save(), waiting ? 3_000 : 1_100); return () => clearTimeout(timer);
  }, [draft, conflict, error, saving, version, save, waiting]);
  useEffect(() => {
    const shared = isSharedPlanningWorkspace(workspaceId);
    onStatus(
      saving ? (shared ? 'syncing' : 'saving')
        : conflict || error ? 'error'
          : waiting ? 'offline'
            : draft ? (shared ? 'syncing' : 'saving')
              : version ? (shared ? 'synced' : 'saved')
                : (shared ? 'syncing' : 'saving')
    );
  }, [saving, conflict, error, waiting, draft, version, onStatus, workspaceId]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => { if (!readOnly && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); if (conflict) setReview(true); else void save(); } };
    window.addEventListener('keydown', shortcut); return () => window.removeEventListener('keydown', shortcut);
  }, [save, conflict, readOnly]);
  const recover = async () => {
    if (!draft) return;
    const nextPath = `research/recovered-${Date.now()}.md`;
    try { await apiRequest(`${planApi(workspaceId, planId)}/document?path=${encodeURIComponent(nextPath)}`, { method: 'PUT', body: JSON.stringify({ content: draft.content, expectedRevision: null }) }); usePlanningStore.getState().clearDraft(key, draft.content); setReview(false); onOpen(nextPath); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('Could not save recovery copy.')); }
  };
  const content = draft?.content ?? version?.content ?? '';
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col">
    <div className="flex h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 px-5">
      <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground" title={path}>{path}</span>
      {!readOnly && <div className="flex items-center gap-1.5"><div className="flex rounded-lg bg-muted/50 p-0.5">{(['preview', 'split', 'edit'] as const).map(view => <Button key={view} size="sm" variant={mode === view ? 'secondary' : 'ghost'} className="h-7 px-2.5 text-xs" aria-pressed={mode === view} onClick={() => setMode(view)}>{view === 'preview' ? <Eye className="mr-1.5 h-3 w-3" /> : view === 'split' ? <Columns2 className="mr-1.5 h-3 w-3" /> : <Code2 className="mr-1.5 h-3 w-3" />}{view === 'preview' ? t('Preview') : view === 'split' ? t('Split') : t('Markdown')}</Button>)}</div>{onOpenHistory && <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onOpenHistory}><History className="mr-1.5 h-3 w-3" />{t('History')}</Button>}<Button size="sm" variant="ghost" className="h-7 text-xs" disabled={!draft || saving} onClick={() => conflict ? setReview(true) : void save()}>{saving ? <Loader2 className="mr-1.5 h-3 w-3 animate-spin" /> : <Save className="mr-1.5 h-3 w-3" />}{t('Save')}</Button></div>}
    </div>
    {(conflict || (error && version)) && <div role="alert" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/50 px-5 py-3 text-xs"><span className="flex items-start gap-2"><FileWarning className="h-4 w-4 shrink-0 text-amber-500" />{conflict ? t('This file changed on disk. Your draft is preserved.') : error}</span>{conflict ? <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setReview(true)}>{t('Compare changes')}</Button> : <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => void save()}>{t('Retry')}</Button>}</div>}
    {!version && error ? (
      <PlanningRecoveryPanel
        workspaceId={workspaceId}
        planId={planId}
        error={error}
        targetPath={path}
        onRetry={() => { setError(''); void load(); }}
        onOpenHistory={onOpenHistory}
        onRecovered={() => { setError(''); void load(); }}
      />
    ) : !version ? <div role="status" className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t('Loading document…')}</div>
      : mode === 'split' && !readOnly ? (
        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border/60 lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          <textarea aria-label={t('Edit {path}', { path })} spellCheck={false} value={content} onChange={event => edit(event.target.value)} className="min-h-0 w-full flex-1 resize-none bg-transparent px-6 py-6 font-mono text-[13px] leading-7 text-foreground outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring" />
          <div className="min-h-0 flex-1 overflow-y-auto select-text px-6 py-6">
            <PlanningMarkdown content={content} workspaceId={workspaceId} planId={planId} path={path} cwd={workspacePath} onTask={(index, checked) => { const lines = content.split('\n'); lines[index] = lines[index].replace(/\[([ xX])\]/, checked ? '[x]' : '[ ]'); edit(lines.join('\n')); }} />
          </div>
        </div>
      ) : mode === 'edit' && !readOnly ? <textarea aria-label={t('Edit {path}', { path })} spellCheck={false} value={content} onChange={event => edit(event.target.value)} className="min-h-0 w-full flex-1 resize-none bg-transparent px-6 py-6 font-mono text-[13px] leading-7 text-foreground outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring" />
        : <div className="min-h-0 flex-1 overflow-y-auto select-text"><article className="mx-auto w-full max-w-[780px] px-7 py-8 sm:px-10"><PlanningMarkdown content={content} workspaceId={workspaceId} planId={planId} path={path} cwd={workspacePath} onTask={readOnly ? undefined : (index, checked) => { const lines = content.split('\n'); lines[index] = lines[index].replace(/\[([ xX])\]/, checked ? '[x]' : '[ ]'); edit(lines.join('\n')); }} /><div className="mt-10 flex items-center gap-2 border-t border-border/60 pt-4 text-[11px] text-muted-foreground"><Check className="h-3 w-3" />{isSharedPlanningWorkspace(workspaceId) ? t('Markdown file · Shared through AtrisHub') : t('Markdown file · Stored in this workspace')}</div></article></div>}
    <Dialog open={review} onOpenChange={setReview}><DialogContent className="flex max-h-[85vh] w-[calc(100vw-3rem)] max-w-5xl flex-col sm:max-w-5xl"><DialogTitle>{t('Review external changes')}</DialogTitle><DialogDescription>{t('Compare the latest saved file with your draft before replacing anything.')}</DialogDescription><div className="min-h-0 flex-1 overflow-auto"><PlanningDiffView before={version?.content || ''} after={draft?.content || ''} beforeLabel={t('Latest on disk')} afterLabel={t('Your draft')} maxHeightClass="max-h-[50vh]" /></div><div className="flex flex-wrap justify-end gap-2"><Button size="sm" variant="ghost" onClick={() => { usePlanningStore.getState().clearDraft(key); setConflict(false); setError(''); setReview(false); }}>{t('Use disk version')}</Button><Button size="sm" variant="outline" onClick={() => void recover()}>{t('Save draft as a new note')}</Button><Button size="sm" disabled={saving || !version} onClick={() => void save(version!.revision)}>{t('Replace with my draft')}</Button></div></DialogContent></Dialog>
  </div>;
}

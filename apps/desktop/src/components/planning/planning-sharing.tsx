import { useCallback, useEffect, useRef, useState } from 'react';
import { Share2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ApiError, apiRequest } from '@/lib/api-client';
import { useAuthSession } from '@/lib/auth-session';
import { getAuthToken } from '@/lib/token-provider';
import { boardApi, planApi, sharedPlanningWorkspace, type DocumentVersion, type PlanningBoard, type PlanningBoardVersion, type PlanningFile } from '@/stores/planning-store';
import { publishPlanningMedia } from '@/lib/planning-share-media';
import { flattenBoard } from './planning-board-model';

type Access = 'viewer' | 'editor';
type Role = Access | 'owner';
type Status = 'draft' | 'ready';
type ResearchNote = { path: string; markdown: string };
type Doc = { title: string; status: Status; markdown: string; research: ResearchNote[] };
type Summary = Pick<Doc, 'title' | 'status'> & { id: string; role: Role; revision: number; pending: boolean };
type SharedDoc = Doc & Omit<Summary, 'pending'> & {
  board?: Omit<PlanningBoard, 'planId' | 'updatedAt'> | null; assets?: PlanningFile[]; publicationPending?: boolean;
};
type Draft = Doc & { baseRevision: number; operationId: string; queued: boolean; base?: Doc; conflict?: boolean; lastError?: string };
type Member = { email: string; role: Access; acceptedAt: string | null };
type Source = { workspaceId: string; id: string; title: string; status: Status };

const accessLabel: Record<Role, string> = { owner: 'Owner', viewer: 'Can view', editor: 'Can edit' };
const message = (error: unknown) => error instanceof Error ? error.message : 'Shared planning is unavailable.';
const field = 'w-full rounded-md border border-input bg-background p-2 text-sm';
const draftPrefix = 'atris-shared-plan-draft:';
const attempts = new Map<string, Promise<void>>();
const maxTextBytes = 1024 * 1024;

function boardAttachments(board: PlanningBoard | null) {
  if (!board) return [];
  const refs = new Set<string>();
  if (board.cover) refs.add(board.cover);
  for (const { section, item } of flattenBoard(board.sections)) {
    if (section.cover) refs.add(section.cover);
    for (const media of item?.media ?? []) refs.add(media.path);
    if (item?.compare) { refs.add(item.compare.before); refs.add(item.compare.after); }
  }
  return [...refs];
}

function portableBoard(board: PlanningBoard) {
  const { schemaVersion, title, summary, cover, coverFit, navLabel, appearance } = board;
  const sections = (entries: PlanningBoard['sections']): PlanningBoard['sections'] => entries.map(section => ({
    id: section.id, kind: section.kind, title: section.title, status: section.status, summary: section.summary, cover: section.cover, body: section.body,
    children: section.children && sections(section.children),
    items: section.items?.map(({ id, title, status, body, media, compare, prompt, source }) => ({ id, title, status, body, media, compare, prompt, source })),
  }));
  return { schemaVersion, title, summary, cover, coverFit, navLabel, appearance, sections: sections(board.sections) };
}

function textBytes(markdown: string, research: ResearchNote[]) {
  const encoder = new TextEncoder();
  return research.reduce((size, note) => size + encoder.encode(note.markdown).length, encoder.encode(markdown).length);
}

function copyContent({ title, status, markdown, research }: Doc): Doc {
  return { title, status, markdown, research };
}

function request<T>(query: Record<string, string> = {}, method = 'GET', body?: unknown) {
  return apiRequest<T>('/planning-shares?' + new URLSearchParams(query), {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function draftKey(userId: string, planId: string) {
  return draftPrefix + JSON.stringify([userId, planId]);
}

function readDraft(key: string): Draft | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null');
    if (value && typeof value.markdown === 'string' && typeof value.title === 'string' &&
        (value.status === 'draft' || value.status === 'ready') && typeof value.operationId === 'string' &&
        Number.isSafeInteger(value.baseRevision) && value.baseRevision > 0) {
      return { ...value, research: Array.isArray(value.research) ? value.research : [] };
    }
  } catch {
    // An unreadable draft must not be submitted.
  }
  return null;
}

function sendDraft(userId: string, id: string, queued: Draft, token: string | null) {
  if (!token || getAuthToken() !== token) return Promise.reject(new Error('The AtrisHub session changed.'));
  const key = draftKey(userId, id);
  const currentAttempt = attempts.get(key);
  if (currentAttempt) return currentAttempt;
  const operation = { ...copyContent(queued), baseRevision: queued.baseRevision, operationId: queued.operationId };
  const attempt = request<{ revision: number }>({ id }, 'PUT', operation)
    .then(result => {
      if (!Number.isSafeInteger(result?.revision)) throw new Error('AtrisHub did not confirm the saved revision.');
      if (readDraft(key)?.operationId === queued.operationId) localStorage.removeItem(key);
    })
    .catch(async cause => {
      if (cause instanceof ApiError && cause.status === 409 && (cause.details as { code?: string } | null)?.code === 'PLAN_WRITE_PENDING') {
        if (getAuthToken() !== token) throw cause;
        await request({ id, action: 'pending' }, 'POST');
        throw new Error('An earlier edit was synced. Your current draft will retry.');
      }
      if (!(cause instanceof ApiError) || ![400, 403, 404, 412, 413].includes(cause.status)) throw cause;
      if (readDraft(key)?.operationId !== queued.operationId) return;
      const conflict = cause.status === 412;
      localStorage.setItem(key, JSON.stringify({ ...queued, queued: false, conflict,
        lastError: conflict ? 'Another edit was saved first. Your draft is preserved.' : message(cause) }));
    })
    .finally(() => attempts.delete(key));
  attempts.set(key, attempt);
  return attempt;
}

export function usePendingPlanningSync(userId: string | undefined, token: string | null) {
  useEffect(() => {
    if (!userId || !token) return;
    let stopped = false;
    let running = false;
    const resume = async () => {
      if (running || stopped || getAuthToken() !== token || document.visibilityState !== 'visible') return;
      running = true;
      try {
        const ownPrefix = draftPrefix + JSON.stringify([userId]).slice(0, -1) + ',';
        const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) || '');
        for (const key of keys.filter(value => value.startsWith(ownPrefix))) {
          if (stopped || getAuthToken() !== token) break;
          const draft = readDraft(key);
          if (!draft?.queued) continue;
          const [, id] = JSON.parse(key.slice(draftPrefix.length)) as [string, string];
          await sendDraft(userId, id, draft, token).catch(() => undefined);
        }
      } catch {
        // The next attempt uses the same operation ID after a connection failure.
      } finally {
        running = false;
      }
    };
    void resume();
    const timer = setInterval(() => void resume(), 10_000);
    window.addEventListener('online', resume);
    window.addEventListener('focus', resume);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener('online', resume);
      window.removeEventListener('focus', resume);
    };
  }, [token, userId]);
}

export function PlanningSharingButton({ source, workspaceId, onOpenLinked }: {
  source?: Source; workspaceId?: string; onOpenLinked?: (id: string) => void;
}) {
  const { session } = useAuthSession();
  const [open, setOpen] = useState(false);
  const userId = session.user?.id;
  if (!userId) return null;
  return <>
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
      <Share2 className="mr-1.5 h-3.5 w-3.5" />{source ? 'Share plan' : 'Shared plans'}
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{source ? 'Share a plan' : 'Shared plans'}</DialogTitle>
          <DialogDescription>{source
            ? 'Choose the Board, research and attachments to publish with plan.md.'
            : 'Open a plan, accept a pending invitation, or manage access to a plan you own.'}</DialogDescription>
        </DialogHeader>
        {open && <SharingPanel key={userId} userId={userId} source={source} workspaceId={workspaceId}
          onOpenLinked={onOpenLinked ? id => { setOpen(false); onOpenLinked(id); } : undefined} />}
      </DialogContent>
    </Dialog>
  </>;
}

function SharingPanel({ userId, source, workspaceId, onOpenLinked }: { userId: string; source?: Source; workspaceId?: string; onOpenLinked?: (id: string) => void }) {
  const token = useAuthSession().session.token;
  const [list, setList] = useState<Summary[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [research, setResearch] = useState<PlanningFile[]>([]);
  const [board, setBoard] = useState<PlanningBoard | null>(null);
  const [assets, setAssets] = useState<PlanningFile[]>([]);
  const [includeBoard, setIncludeBoard] = useState(false);
  const [selectedAssets, setSelectedAssets] = useState<string[]>([]);
  const [selectedNotes, setSelectedNotes] = useState<ResearchNote[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = useRef(false);

  const load = useCallback(async (after?: string) => {
    const page = await request<{ plans: Summary[]; next: string | null }>(after ? { after } : {});
    if (!Array.isArray(page?.plans)) throw new Error('Shared Planning is not available on this AtrisHub server.');
    setList(current => after ? [...(current || []), ...page.plans] : page.plans);
    setCursor(page.next);
  }, []);

  const sourceWorkspace = source?.workspaceId;
  const sourceId = source?.id;
  useEffect(() => { if (!sourceId) void load().catch(cause => setError(message(cause))); }, [load, sourceId]);
  useEffect(() => {
    if (!sourceWorkspace || !sourceId) return;
    let cancelled = false;
    const endpoint = planApi(sourceWorkspace, sourceId);
    void Promise.all([
      apiRequest<DocumentVersion>(endpoint + '/document?path=plan.md'),
      apiRequest<PlanningFile[]>(endpoint + '/files'),
      apiRequest<PlanningBoardVersion | null>(boardApi(sourceWorkspace, sourceId)),
    ]).then(([doc, files, version]) => {
      if (!cancelled) {
        setPreview(doc.content);
        setResearch(files.filter(file => file.path.startsWith('research/') && /\.md$/i.test(file.path)));
        setBoard(version?.board ?? null);
        setIncludeBoard(Boolean(version));
        setAssets(files.filter(file => file.path.startsWith('assets/')));
        setSelectedAssets(boardAttachments(version?.board ?? null));
      }
    })
      .catch(cause => { if (!cancelled) setError(message(cause)); });
    return () => { cancelled = true; };
  }, [sourceWorkspace, sourceId]);

  const run = async (task: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try { await task(); }
    catch (cause) { setError(message(cause)); }
    finally { locked.current = false; setBusy(false); }
  };

  const publicationKey = source ? 'atris-plan-publication:' + JSON.stringify([userId, source.workspaceId, source.id]) : null;
  const publish = () => void run(async () => {
    if (!source || preview === null || !publicationKey) return;
    if (textBytes(preview, selectedNotes) > maxTextBytes) throw new Error('Shared Markdown is limited to 1 MiB per plan.');
    if (includeBoard && boardAttachments(board).some(path => !selectedAssets.includes(path) || !assets.some(file => file.path === path))) {
      throw new Error('Select all files referenced by the Board before publishing.');
    }
    if (assets.some(file => selectedAssets.includes(file.path) && file.byteSize > 8 * 1024 * 1024)) {
      throw new Error('Each shared attachment can be up to 8 MiB.');
    }
    if (selectedAssets.length > 64 || assets.filter(file => selectedAssets.includes(file.path)).reduce((total, file) => total + file.byteSize, 0) > 32 * 1024 * 1024) {
      throw new Error('A shared plan can have up to 64 attachments and 32 MiB of files.');
    }
    const operationId = localStorage.getItem(publicationKey) || crypto.randomUUID();
    localStorage.setItem(publicationKey, operationId);
    try {
      let plan = await request<SharedDoc>({}, 'POST', {
        operationId, title: source.title, status: source.status, markdown: preview, research: selectedNotes,
        prepare: includeBoard || selectedAssets.length > 0,
      });
      if (!plan?.id) throw new Error('AtrisHub did not return a shared plan.');
      for (const path of selectedAssets.filter(path => assets.some(file => file.path === path))) {
        if (!plan.assets?.some(asset => asset.path === path)) await publishPlanningMedia(plan.id, path, planApi(source.workspaceId, source.id), token);
      }
      if (plan.publicationPending || (includeBoard && board && !plan.board)) {
        if (getAuthToken() !== token) throw new Error('Your AtrisHub session changed.');
        const pending = await request<{ operationId: string } | null>({ id: plan.id, action: 'pending' });
        if (pending) {
          await request({ id: plan.id, action: 'pending' }, 'POST');
          plan = await request<SharedDoc>({ id: plan.id });
        }
        if (plan.publicationPending || (includeBoard && board && !plan.board)) {
          await request({ id: plan.id }, 'PUT', {
            ...copyContent(plan), ...(includeBoard && !plan.board && board ? { board: portableBoard(board) } : {}),
            finalize: true, baseRevision: plan.revision, operationId: crypto.randomUUID(),
          });
        }
      }
      setSelected(plan.id);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404 && (cause.details as { code?: string } | null)?.code === 'PLAN_UNAVAILABLE') {
        localStorage.removeItem(publicationKey);
      }
      throw cause;
    }
  });

  const toggleNote = (path: string, checked: boolean) => void run(async () => {
    if (!sourceWorkspace || !sourceId) return;
    if (!checked) {
      setSelectedNotes(current => current.filter(note => note.path !== path));
      return;
    }
    if (selectedNotes.length >= 32) throw new Error('Select up to 32 research notes.');
    const note = await apiRequest<DocumentVersion>(planApi(sourceWorkspace, sourceId) + '/document?' + new URLSearchParams({ path }));
    setSelectedNotes(current => [...current, { path, markdown: note.content }]);
  });

  if (selected) return <SharedPlan key={selected} id={selected} userId={userId} workspaceId={workspaceId} onOpenLinked={onOpenLinked} onBack={() => {
    setSelected(null);
    if (!source) void run(() => load());
  }} onEnded={() => {
    if (publicationKey) localStorage.removeItem(publicationKey);
    setSelected(null);
    if (!source) void run(() => load());
  }} />;

  return <div className="space-y-3">
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {source ? <>
      <p className="font-medium">{source.title}</p>
      {preview === null ? !error && <p role="status" className="text-sm text-muted-foreground">Loading plan.md…</p> :
        <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border p-3 text-sm">{preview || 'Empty document'}</pre>}
      {board && <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={includeBoard} disabled={busy} onChange={event => {
          setIncludeBoard(event.target.checked);
          if (event.target.checked) setSelectedAssets(current => [...new Set([...current, ...boardAttachments(board)])]);
        }} />Include Board
      </label>}
      {assets.length > 0 && <fieldset className="max-h-40 space-y-2 overflow-y-auto rounded-md border p-3 text-sm">
        <legend className="px-1 font-medium">Attachments</legend>
        {assets.map(file => <label key={file.path} className="flex gap-2 break-all">
          <input type="checkbox" checked={selectedAssets.includes(file.path)} disabled={busy}
            onChange={event => setSelectedAssets(current => event.target.checked ? [...current, file.path] : current.filter(path => path !== file.path))} />
          {file.path}
        </label>)}
      </fieldset>}
      {research.length > 0 && <fieldset className="max-h-48 space-y-2 overflow-y-auto rounded-md border p-3 text-sm">
        <legend className="px-1 font-medium">Research notes</legend>
        {research.map(file => {
          const note = selectedNotes.find(item => item.path === file.path);
          return <div key={file.path}>
            <label className="flex items-start gap-2 break-all">
              <input type="checkbox" disabled={busy} checked={Boolean(note)} onChange={event => toggleNote(file.path, event.target.checked)} />
              {file.path}
            </label>
            {note && <details className="ml-5 text-xs">
              <summary>Preview</summary>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words">{note.markdown}</pre>
            </details>}
          </div>;
        })}
      </fieldset>}
      <Button disabled={preview === null || busy} onClick={publish}>{busy ? 'Publishing…' : 'Publish plan'}</Button>
    </> : <>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => load())}>Refresh</Button>
      {list === null && !error && <p role="status" className="text-sm text-muted-foreground">Loading shared plans…</p>}
      {list?.length === 0 && <p className="text-sm text-muted-foreground">You have no plans or invitations in AtrisHub.</p>}
      <ul className="divide-y rounded-md border">
        {list?.map(plan => <li key={plan.id} className="flex items-center justify-between gap-3 p-3">
          <span className="min-w-0"><span className="block truncate text-sm font-medium">{plan.title}</span>
            <span className="text-xs text-muted-foreground">{plan.pending ? 'Invitation · ' : ''}{accessLabel[plan.role]}</span></span>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => {
            if (!plan.pending) setSelected(plan.id);
            else void run(async () => { await request({ id: plan.id, action: 'accept' }, 'POST'); setSelected(plan.id); });
          }}>{plan.pending ? 'Accept' : 'Open'}</Button>
        </li>)}
      </ul>
      {cursor && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => load(cursor))}>Load more</Button>}
    </>}
  </div>;
}

function SharedPlan({ id, userId, workspaceId, onOpenLinked, onBack, onEnded }: {
  id: string; userId: string; workspaceId?: string; onOpenLinked?: (id: string) => void; onBack: () => void; onEnded: () => void;
}) {
  const token = useAuthSession().session.token;
  const key = draftKey(userId, id);
  const [remote, setRemote] = useState<SharedDoc | null>(null);
  const [draft, setDraft] = useState(() => readDraft(key));
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [checking, setChecking] = useState(true);
  const [sending, setSending] = useState(false);
  const [path, setPath] = useState('plan.md');
  const active = useRef(false);
  const recovered = useRef(false);
  const draftRef = useRef(draft);

  const persist = useCallback((next: Draft | null) => {
    if (next) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
    draftRef.current = next;
    setDraft(next);
  }, [key]);

  const synchronize = useCallback(async () => {
    if (active.current || !token || getAuthToken() !== token) return;
    active.current = true;
    try {
      draftRef.current = readDraft(key);
      setDraft(draftRef.current);
      if (!recovered.current && !draftRef.current) {
        const pending = await request<Omit<Draft, 'queued'> | null>({ id, action: 'pending' });
        if (pending && !draftRef.current) persist({ ...pending, research: pending.research ?? [], queued: true });
      }
      recovered.current = true;
      const queued = draftRef.current;
      if (queued?.queued) {
        setSending(true);
        await sendDraft(userId, id, queued, token);
        draftRef.current = readDraft(key);
        setDraft(draftRef.current);
        setNotice(draftRef.current?.lastError || 'Synced with AtrisHub.');
      }
      if (getAuthToken() !== token) return;
      const latest = await request<SharedDoc>({ id });
      if (latest?.id !== id || typeof latest.markdown !== 'string') throw new Error('Shared plan is temporarily unavailable.');
      setRemote({ ...latest, research: Array.isArray(latest.research) ? latest.research : [] });
      setError('');
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) setRemote(null);
      setError(message(cause));
    } finally {
      active.current = false;
      setChecking(false);
      setSending(false);
    }
  }, [id, key, persist, token, userId]);

  useEffect(() => {
    void synchronize();
    const tick = () => { if (document.visibilityState === 'visible') void synchronize(); };
    const timer = setInterval(tick, 10_000);
    window.addEventListener('focus', tick);
    window.addEventListener('online', tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', tick);
      window.removeEventListener('online', tick);
    };
  }, [synchronize]);

  const editable = remote !== null && remote.role !== 'viewer';
  const changedRemotely = Boolean(draft && remote && (draft.conflict || draft.baseRevision !== remote.revision));
  const working = draft || remote;
  const shown = editable ? working : remote;
  const activeNote = shown?.research.find(note => note.path === path);
  const markdown = activeNote?.markdown ?? shown?.markdown ?? '';

  const edit = (patch: Partial<Doc>) => {
    if (!editable || !working || draft?.queued) return;
    try {
      persist({ ...copyContent(working), base: draft ? draft.base : copyContent(remote),
        baseRevision: draft?.baseRevision ?? remote.revision, operationId: crypto.randomUUID(), queued: false,
        conflict: draft?.conflict, ...patch });
      setNotice('Draft saved on this device.');
    } catch (cause) { setError(message(cause)); }
  };

  const save = () => {
    if (!draft || draft.queued || !editable) return;
    try {
      if (textBytes(draft.markdown, draft.research) > maxTextBytes) throw new Error('Shared Markdown is limited to 1 MiB per plan.');
      persist({ ...draft, base: copyContent(remote), baseRevision: remote.revision, operationId: crypto.randomUUID(),
        queued: true, conflict: false, lastError: undefined });
      setNotice('Waiting to sync with AtrisHub.');
      void synchronize();
    } catch (cause) { setError(message(cause)); }
  };

  return <div className="space-y-4">
    <div className="flex items-center justify-between gap-3">
      <Button size="sm" variant="outline" onClick={onBack}>Back</Button>
      {remote && workspaceId && onOpenLinked && <Button size="sm" onClick={() => {
        void apiRequest(planApi(sharedPlanningWorkspace(userId, workspaceId), id) + '/link',
          { method: 'POST' }).then(() => onOpenLinked(id)).catch(cause => setError(message(cause)));
      }}>Open in workspace</Button>}
      {remote && <span className="text-xs text-muted-foreground">{accessLabel[remote.role]} · Revision {remote.revision}</span>}
    </div>
    {checking && <p role="status" className="text-sm text-muted-foreground">Opening shared plan…</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {(draft?.lastError || notice) && <p role="status" className="text-sm text-muted-foreground">{draft?.lastError || notice}</p>}
    {shown && shown.research.length > 0 && <select className={field} aria-label="Shared document" value={activeNote?.path || 'plan.md'}
      onChange={event => setPath(event.target.value)}>
      <option value="plan.md">plan.md</option>
      {shown.research.map(note => <option key={note.path} value={note.path}>{note.path}</option>)}
    </select>}
    {editable && working ? <div className="space-y-2">
      <Input aria-label="Plan title" maxLength={200} value={working.title} disabled={draft?.queued} onChange={event => edit({ title: event.target.value })} />
      <select aria-label="Plan status" className={field} value={working.status} disabled={draft?.queued}
        onChange={event => edit({ status: event.target.value as Status })}><option value="draft">Draft</option><option value="ready">Ready</option></select>
      <textarea aria-label={activeNote?.path || 'Plan Markdown'} className={field + ' min-h-48 font-mono'} value={markdown} readOnly={draft?.queued}
        onChange={event => {
          const text = event.target.value;
          edit(activeNote ? { research: working.research.map(note => note.path === activeNote.path ? { ...note, markdown: text } : note) } : { markdown: text });
        }} />
      {changedRemotely && <details className="rounded-md border p-2 text-sm" open>
        <summary>Current AtrisHub version · {remote.title}</summary>
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">
          {activeNote ? remote.research.find(note => note.path === activeNote.path)?.markdown ?? 'This note is absent in the current revision.' : remote.markdown}
        </pre>
      </details>}
      {changedRemotely && draft?.base && <details className="rounded-md border p-2 text-sm">
        <summary>Last common version · Revision {draft.baseRevision}</summary>
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">
          {activeNote ? draft.base.research.find(note => note.path === activeNote.path)?.markdown ?? 'This note was absent in the common revision.' : draft.base.markdown}
        </pre>
      </details>}
    </div> : remote && <article>
      <h3 className="mb-2 font-medium">{remote.title}</h3>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border p-3 text-sm">{markdown}</pre>
    </article>}
    {!editable && draft && <details className="rounded-md border p-2 text-sm" open>
      <summary>Your local draft · {draft.title}</summary>
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{draft.markdown}</pre>
      {draft.research.map(note => <div key={note.path} className="mt-2 border-t pt-2">
        <p className="font-medium">{note.path}</p>
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{note.markdown}</pre>
      </div>)}
    </details>}
    {draft && <div className="flex flex-wrap gap-2">
      {draft.queued ? <Button size="sm" disabled={sending} onClick={() => void synchronize()}>{sending ? 'Syncing…' : 'Retry sync'}</Button> :
        editable && <Button size="sm" disabled={!draft.title.trim()} onClick={save}>
          {changedRemotely ? 'Apply my draft to revision ' + remote.revision : 'Save shared changes'}
        </Button>}
      <Button size="sm" variant="outline" disabled={draft.queued} onClick={() => {
        try { persist(null); setNotice('Local draft discarded.'); } catch (cause) { setError(message(cause)); }
      }}>Discard local draft</Button>
    </div>}
    {remote?.role === 'owner' && <ShareAccess id={id} onEnded={onEnded} />}
  </div>;
}

function ShareAccess({ id, onEnded }: { id: string; onEnded: () => void }) {
  const [members, setMembers] = useState<Member[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Access>('viewer');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmEnd, setConfirmEnd] = useState(false);
  const load = useCallback(() => request<Member[]>({ id, action: 'members' }).then(setMembers), [id]);
  useEffect(() => { void load().catch(cause => setError(message(cause))); }, [load]);

  const change = async (method: 'PUT' | 'DELETE', address: string, role?: Access) => {
    setBusy(true);
    setError('');
    try { await request({ id, action: 'members' }, method, { email: address, role }); await load(); setEmail(''); }
    catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  };

  return <section aria-label="Plan access" className="space-y-3 border-t pt-3">
    <h3 className="text-sm font-semibold">Plan access</h3>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <form className="flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); void change('PUT', email, role); }}>
      <Input className="min-w-48 flex-1" type="email" aria-label="AtrisHub email" placeholder="AtrisHub email" value={email} required maxLength={254}
        onChange={event => setEmail(event.target.value)} />
      <select className="rounded-md border bg-background px-2 text-sm" aria-label="Invitation permission" value={role}
        onChange={event => setRole(event.target.value as Access)}><option value="viewer">Can view</option><option value="editor">Can edit</option></select>
      <Button size="sm" type="submit" disabled={busy}>Invite</Button>
    </form>
    {members.map(member => <div key={member.email} className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span className="break-all">{member.email}{!member.acceptedAt && <span className="ml-2 text-xs text-muted-foreground">Pending</span>}</span>
      <div className="flex gap-2">
        <select className="rounded-md border bg-background px-2 text-sm" aria-label={'Permission for ' + member.email} value={member.role}
          disabled={busy} onChange={event => void change('PUT', member.email, event.target.value as Access)}>
          <option value="viewer">Can view</option><option value="editor">Can edit</option>
        </select>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void change('DELETE', member.email)}>Remove</Button>
      </div>
    </div>)}
    {confirmEnd ? <div className="flex flex-wrap gap-2">
      <span className="w-full text-sm">End sharing and remove this plan from AtrisHub?</span>
      <Button size="sm" variant="destructive" disabled={busy} onClick={() => {
        setBusy(true);
        setError('');
        void request({ id }, 'DELETE').then(onEnded).catch(cause => setError(message(cause))).finally(() => setBusy(false));
      }}>End sharing</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirmEnd(false)}>Cancel</Button>
    </div> : <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirmEnd(true)}>End sharing</Button>}
  </section>;
}

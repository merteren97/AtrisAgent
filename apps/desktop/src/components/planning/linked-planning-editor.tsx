import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Cloud, FileUp, Link2Off } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ApiError, apiRequest } from '@/lib/api-client';
import { useAuthSession } from '@/lib/auth-session';
import { uploadPlanningMedia } from '@/lib/planning-share-media';
import { planApi, sharedPlanningWorkspace, type PlanningFile } from '@/stores/planning-store';
import { PlanningBoardView } from './planning-board';
import { PlanningDocumentEditor } from './planning-document';
import { PlanningMedia } from './planning-media';

type LinkedPlan = { title: string; role: 'owner' | 'editor' | 'viewer'; revision: number; assets?: PlanningFile[];
  research: Array<{ path: string; markdown: string }>; markdown: string };

export function LinkedPlanningLibrary({ workspaceId, onOpen }: { workspaceId: string; onOpen: (id: string) => void }) {
  const userId = useAuthSession().session.user?.id;
  const [plans, setPlans] = useState<Array<Pick<LinkedPlan, 'title' | 'role'> & { id: string }>>([]);
  const endpoint = userId ? planApi(sharedPlanningWorkspace(userId, workspaceId)) : null;
  useEffect(() => {
    setPlans([]);
    if (!endpoint) return;
    const controller = new AbortController();
    void apiRequest<typeof plans>(endpoint, { signal: controller.signal }).then(setPlans).catch(() => undefined);
    return () => controller.abort();
  }, [endpoint]);
  if (!plans.length) return null;
  return <section aria-label="Plans linked to this workspace" className="mx-auto w-full max-w-6xl px-6 pt-4 lg:px-10">
    <h2 className="mb-2 text-sm font-semibold">Linked plans</h2>
    <div className="flex flex-wrap gap-2">
      {plans.map(plan => <Button key={plan.id} size="sm" variant="outline" onClick={() => onOpen(plan.id)}>
        <Cloud className="mr-1.5 size-3.5" />{plan.title}
        <span className="ml-1 text-xs text-muted-foreground">{plan.role === 'owner' ? 'Owner' : plan.role === 'viewer' ? 'Can view' : 'Can edit'}</span>
      </Button>)}
    </div>
  </section>;
}

export function LinkedPlanningEditor({ workspaceId, planId, onBack }: { workspaceId: string; planId: string; onBack: () => void }) {
  const userId = useAuthSession().session.user?.id;
  if (!userId) return null;
  const scope = sharedPlanningWorkspace(userId, workspaceId);
  return <Editor key={scope + ':' + planId} workspaceId={scope} planId={planId} onBack={onBack} />;
}

function Editor({ workspaceId, planId, onBack }: { workspaceId: string; planId: string; onBack: () => void }) {
  const [plan, setPlan] = useState<LinkedPlan | null>(null);
  const [path, setPath] = useState('board');
  const [showFiles, setShowFiles] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const request = useRef(0);
  const base = planApi(workspaceId, planId);
  const refresh = useCallback(async () => {
    const generation = ++request.current;
    try {
      const data = await apiRequest<LinkedPlan>(base);
      if (generation !== request.current) return;
      setPlan(data);
      setError('');
    } catch (cause) {
      if (generation !== request.current) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) setPlan(null);
      setError(cause instanceof Error ? cause.message : 'The shared plan is unavailable.');
    }
  }, [base]);
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') void refresh(); };
    void refresh();
    const timer = setInterval(tick, 5_000);
    window.addEventListener('focus', tick);
    window.addEventListener('online', tick);
    return () => { request.current++; clearInterval(timer); window.removeEventListener('focus', tick); window.removeEventListener('online', tick); };
  }, [refresh]);

  const assets = plan?.assets ?? [];
  const files: PlanningFile[] = [...(plan?.research ?? []).map(note => ({ path: note.path, byteSize: note.markdown.length, mimeType: 'text/markdown' })), ...assets];
  const readOnly = plan?.role === 'viewer';
  const open = (next: string) => { setPath(next); setStatus(''); };
  const upload = async (file?: File) => {
    if (!file || uploading || readOnly) return;
    setUploading(true);
    setError('');
    try {
      const added = await uploadPlanningMedia(base + '/assets?' + new URLSearchParams({ filename: file.name }), file);
      await refresh();
      open(added.path);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The file could not be uploaded.'); }
    finally { setUploading(false); }
  };
  return <section aria-label="Linked planning workspace" className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b p-4">
      <div className="flex min-w-0 items-center gap-3">
        <Button size="icon" variant="ghost" aria-label="Back to local plans" onClick={onBack}><ArrowLeft className="size-4" /></Button>
        <div className="min-w-0">
          <h1 className="truncate text-base font-semibold">{plan?.title ?? 'Shared plan'}</h1>
          {plan && <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Cloud className="size-3" />AtrisHub · {readOnly ? 'Can view' : plan.role === 'owner' ? 'Owner' : 'Can edit'} · Revision {plan.revision}{status && !readOnly ? ' · ' + status : ''}
          </span>}
        </div>
      </div>
      {plan && <nav aria-label="Shared plan views" className="flex flex-wrap items-center gap-1">
        <Button size="sm" variant={path === 'board' ? 'secondary' : 'ghost'} onClick={() => open('board')}>Board</Button>
        <Button size="sm" variant={path === 'plan.md' ? 'secondary' : 'ghost'} onClick={() => open('plan.md')}>Plan document</Button>
        <Button size="sm" variant={showFiles ? 'secondary' : 'ghost'} aria-expanded={showFiles} onClick={() => setShowFiles(value => !value)}>Files & research</Button>
        <Button size="icon" variant="ghost" aria-label="Unlink from this workspace" onClick={() => {
          void apiRequest(base + '/link', { method: 'DELETE' }).then(onBack)
            .catch(cause => setError(cause instanceof Error ? cause.message : 'Could not unlink this plan.'));
        }}><Link2Off className="size-4" /></Button>
      </nav>}
    </header>
    {error && <p role="alert" className="border-b px-5 py-2 text-sm text-destructive">{error}</p>}
    {!plan && !error && <p role="status" className="p-5 text-sm text-muted-foreground">Loading shared plan…</p>}
    {plan && <div className="flex min-h-0 flex-1">
      {showFiles && <aside className="w-64 shrink-0 space-y-2 overflow-y-auto border-r p-3" aria-label="Shared files">
        {!readOnly && <label className="relative flex cursor-pointer items-center gap-2 rounded-md border p-2 text-sm">
          <FileUp className="size-4" />{uploading ? 'Uploading…' : 'Upload attachment'}
          <input aria-label="Upload shared attachment" type="file" disabled={uploading} className="absolute inset-0 cursor-pointer opacity-0"
            onChange={event => { void upload(event.target.files?.[0]); event.target.value = ''; }} />
        </label>}
        {files.map(file => <button key={file.path} className="block w-full break-all rounded p-2 text-left text-xs hover:bg-muted"
          aria-pressed={path === file.path} onClick={() => open(file.path)}>{file.path}</button>)}
      </aside>}
      {path === 'board' ? <PlanningBoardView key={plan.role} workspaceId={workspaceId} planId={planId} planTitle={plan.title}
        readOnly={readOnly} files={files} refreshKey={plan.revision} onOpenFiles={() => setShowFiles(true)} onOpenDocument={() => open('plan.md')}
        onStatus={setStatus} onSaved={refresh} onFilesChanged={refresh} />
        : path.startsWith('assets/') ? <div className="min-w-0 flex-1 overflow-auto p-5"><PlanningMedia workspaceId={workspaceId} planId={planId} path={path} /></div>
          : <PlanningDocumentEditor key={plan.role + ':' + path} workspaceId={workspaceId} planId={planId} path={path}
            readOnly={readOnly} refreshKey={plan.revision} onStatus={setStatus} onOpen={open} onSaved={refresh} />}
    </div>}
  </section>;
}

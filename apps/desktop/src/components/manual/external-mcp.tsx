import { groupActivity, McpActivity, McpReview, type McpJob } from './mcp-activity';
import { Fragment, useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, Copy, Globe2, Laptop, Loader2, PlugZap, RefreshCw, ShieldCheck, Square, Unplug } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api-client';

type Mode = 'local' | 'remote';
interface Snapshot {
  kind?:string; rootId?:string;
  assignment?:{assignmentId:string;role:string;title:string;prompt:string;queued:number};
  status: string; access: string; url?: string; error?: string; bearer?: string; changed?: boolean;
  client?: string; connected: boolean; lastSeen?: number;
  pending?: { id: string; code: string; client: string };
  messages: { seq: number; author: string; body: string; sent: number; delivered: number }[];
  jobs: McpJob[];
  readSession?: boolean;
  readContext?: string;
}

const accessLabels: Record<string,string> = {
  read: 'Read only',
  edit: 'Read and edit files and plans',
  build: 'Edit and run project scripts',
  delegate: 'Edit, run scripts and start missions',
};
export function ConnectionChoice({ mode, change, access, setAccess, kind='manual', reuse=false, numbered=false }: { kind?:string;reuse?:boolean;numbered?:boolean;mode: Mode; change: (mode: Mode) => void; access:string; setAccess:(value:string)=>void }) {
  const choices = kind==='planning' ? {read:'Read this plan',edit:'Read and edit this plan'} :
    kind==='worker' ? {read:'Read assigned files',edit:'Edit assigned files',build:'Edit and run project scripts'} : accessLabels;
  return <fieldset className="min-w-0 rounded-2xl border border-border bg-card p-4">
    {!reuse && <>
    <h2 className="text-sm font-medium">{numbered?'2. Choose a connection':'Choose a connection'}</h2>
    <div className="mt-4 grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr))]">
      {(['local','remote'] as const).map(value => {
        const Icon = value === 'local' ? Laptop : Globe2;
        return <label key={value} className={`flex cursor-pointer items-start gap-3 rounded-xl border p-4 focus-within:ring-2 focus-within:ring-ring ${value === mode ? 'border-primary bg-primary/5' : 'border-border hover:border-primary/50'}`}>
          <Icon className="size-5 shrink-0 text-primary" />
          <span className="min-w-0 flex-1 text-sm font-medium">{value === 'local' ? 'This computer' : 'Quick Tunnel'}
            <span className="mt-1 block text-xs font-normal leading-5 text-muted-foreground">{value === 'local' ? 'Connect a local MCP client with a private token.' : 'Connect a web agent via a temporary Cloudflare address.'}</span>
          </span>
          <input type="radio" name="connection" aria-label={value === 'local' ? 'Local MCP' : 'Quick Tunnel'} checked={mode === value} onChange={() => change(value)} className="size-4 accent-primary" />
        </label>;
      })}
    </div>
    {mode === 'remote' && <p className="mt-3 text-xs leading-5 text-muted-foreground"><strong>Experimental.</strong> First use may download cloudflared. If the address changes, reconnect your agent. Requires OAuth and JSON responses without SSE.</p>}
    </>}
    <label className="mt-4 flex flex-wrap items-center gap-3 text-sm font-medium">{kind==='planning'?'Plan access':'Workspace access'}
      <select value={access} onChange={e=>setAccess(e.target.value)} className="min-w-0 max-w-full flex-1 rounded-lg border border-border bg-background px-3 py-2 text-xs focus-visible:ring-2 focus-visible:ring-ring">
        {Object.entries(choices).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select>
    </label>
    <p className="mt-4 flex gap-2 text-xs leading-5 text-muted-foreground"><ShieldCheck className="size-4 shrink-0 text-primary" />{kind==='worker'?'The client receives assigned tasks. Non-builders can only read files. ':kind==='planning'?'Access is limited to this plan. ':''}Review actions individually or allow reads for the session. Approved data goes to the connected client.</p>
  </fieldset>;
}

function request(id: string, body?: Record<string, unknown>) {
  return apiRequest<Snapshot>('/manual/conversations/' + encodeURIComponent(id) + '/mcp',
    body ? { method: 'POST', body: JSON.stringify(body) } : {});
}
export const startMcp = (id: string) => request(id, { action: 'start' });

export function ExternalMcpChat({ id, mode, title, compact=false, externalDraft, onDraftAccepted, onCompleted }: {
  compact?:boolean;externalDraft?:string;onDraftAccepted?:()=>void;onCompleted?:(name:string,path?:string)=>void;
  id: string; mode: Mode; title: string }) {
  const [data, setData] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState('');
  const [copied, setCopied] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const revision = useRef(0);
  const draftId = useRef(crypto.randomUUID());
  const accepted=useRef<string|undefined>(undefined);
  const completed=useRef<Set<string>>(new Set());
  useEffect(()=>{
    if(!externalDraft) {accepted.current=undefined;return;}
    if(externalDraft===accepted.current) return;
    accepted.current=externalDraft;
    setDraft(previous=>previous ? previous+'\n'+externalDraft : externalDraft);
    draftId.current=crypto.randomUUID();
    onDraftAccepted?.();
  },[externalDraft,onDraftAccepted]);
  useEffect(()=>{
    for(const job of data?.jobs??[]) {
      if(job.state==='completed'&&!completed.current.has(job.id)) {
        completed.current.add(job.id);
        onCompleted?.(job.name,job.path);
      }
    }
  },[data,onCompleted]);
  const end = useRef<HTMLDivElement>(null);
  const last = data?.messages[data.messages.length-1]?.seq;
  useEffect(() => { if(last) end.current?.scrollIntoView({block:'nearest'}); }, [last]);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const before = revision.current;
      try {
        const next = await request(id);
        if (active && before === revision.current) { setData(next); setPollError(''); }
      } catch (err) {
        if (active) setPollError(String(err));
      } finally {
        if (active) timer = setTimeout(read, document.hidden ? 10000 : 3000);
      }
    }
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [id]);
  async function act(action: string, args: Record<string, unknown> = {}) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await request(id, { action, ...args });
      revision.current++;
      setData(result);
      setPollError('');
      setConfirm(false);
      if (action === 'allowReads' || action === 'stop') setExpanded(false);
      if (action === 'send') { setDraft(''); draftId.current = crypto.randomUUID(); }
    } catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  }
  async function copy(label: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(''), 1700);
    } catch { setError('Clipboard unavailable. Check clipboard permissions.'); }
  }
  const remote = mode === 'remote';
  const connected = data?.connected && data.status === 'ready';
  const linked=!!data?.rootId && data.rootId!==id;
  const stopped = data?.status === 'stopped';
  const waiting = data?.status === 'starting' || data?.status === 'reconnecting';
  const status = pollError ? 'Offline' : connected ? 'Authorized' : data?.status === 'ready' ? 'Awaiting client' : data?.status ?? 'Loading';
  useEffect(() => { setCopied(''); setConfirm(false); }, [data?.url]);
  const pair = data?.pending;
  const pending = data?.jobs.filter(job => job.state === 'pending') ?? [];
  const groups = groupActivity(data?.jobs ?? [], data?.messages[0]?.seq);
  const activity = (seq: number | null) => <McpActivity jobs={groups.get(seq)} busy={busy} cancel={id=>void act('cancel',{id})} />;
  const scope = data?.kind === 'planning' ? 'this plan' : data?.kind === 'worker' ? 'the current assignment' : 'this workspace, including files, plans and mission status';
  const sessionNotice = data?.readSession || (data?.kind === 'worker' && !data.assignment) ? undefined :
    'Allow the connected client to read ' + scope + ' without asking again. Changes still need approval. Access ends on stop or re-pairing.';
  const allowReads = connected && !pollError && !pair && data?.readContext
    ? (ids:string[], session:boolean)=>void act('allowReads',{ids,session,context:data.readContext})
    : undefined;
  const disconnect = linked && !stopped ? <Button size="sm" variant="outline" disabled={busy} onClick={()=>void act('detach')}>Detach</Button> : data && (stopped ?
    <Button size="sm" disabled={busy} onClick={()=>void act('start')}><PlugZap className="size-4" />Start</Button> :
    <Button size="sm" variant="outline" disabled={busy} onClick={()=>void act('stop')}><Square className="size-3" />Stop</Button>);
  return <section aria-label="External MCP chat" className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
    <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
      <Unplug className="size-4 shrink-0 text-primary" />
      <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h1>
      <span role="status" className="flex items-center gap-2 text-xs capitalize">
        {waiting ? <Loader2 className="size-3 animate-spin motion-reduce:animate-none" /> : <span className={`size-2 rounded-full ${connected ? 'bg-emerald-500' : stopped ? 'bg-muted-foreground' : 'bg-amber-500'}`} />}{status}
      </span>
      {data?.readSession && <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={()=>void act('revokeReads')}><ShieldCheck />Revoke reads</Button>}
      {connected && <>
        <Button type="button" size="sm" variant="ghost" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{expanded?'Hide':'Details'}</Button>
        {disconnect}
      </>}
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className={'mx-auto flex w-full max-w-3xl flex-col '+(compact?'gap-3 p-3':'gap-4 p-5')}>
        {(!connected || expanded) && <div className={'rounded-2xl border border-border bg-card p-3 '+(connected?'sticky top-0 z-10 max-h-56 overflow-y-auto':'')}>
          <div className="flex flex-wrap items-center gap-3">
            {remote ? <Globe2 className="size-5 text-primary" /> : <Laptop className="size-5 text-primary" />}
            <div className="min-w-0 flex-1"><h2 className="truncate text-sm font-semibold">{remote ? 'Quick Tunnel' : 'Local MCP'}</h2>
              <p className="mt-1 break-words text-xs text-muted-foreground">{connected ? data?.client || 'Authorized client' : remote ? 'Cloudflare · Experimental' : 'This computer only'}{data?.access && ' \u00b7 ' + accessLabels[data.access]}</p>
            </div>
            {!connected && disconnect}
          </div>
          {allowReads && sessionNotice && !pending.some(job=>job.readEligible) && <div className="mt-3 space-y-2 border-t border-border pt-3 text-xs">
            <p className="leading-5 text-muted-foreground">{sessionNotice}</p>
            <Button size="sm" variant="outline" disabled={busy} onClick={()=>allowReads([],true)}>Allow reads for session</Button>
          </div>}
          {remote && !stopped && <details className="mt-3 text-xs leading-5">
            <summary className="cursor-pointer font-medium">Gemini permissions</summary>
            <p className="mt-1 text-muted-foreground">In Gemini, open Customize → Connectors → AtrisAgent → App actions. For trusted read actions, select <strong>Always allow</strong> where available. Gemini still asks before writes. These settings are separate from AtrisAgent approvals.</p>
          </details>}
          {linked && (!connected || expanded) && <p className="mt-2 break-words text-xs leading-5 text-muted-foreground">Shared connection. Ask the agent to use session_list and session_call for this session. Detach to revoke access to this chat only.</p>}
          {waiting && <p className="mt-4 text-xs text-muted-foreground">{data?.status === 'starting' ? 'Preparing your connection…' : 'Trying to restore the same address…'}</p>}
          {data?.error && <p role="alert" className="mt-3 break-words text-sm text-destructive">{data.error}</p>}
          {data && !stopped && (!connected || expanded) && <>
            {data.changed && !connected && data.url && <p className="mt-3 text-sm">Reconnect the client with the new address. Your chat is preserved.</p>}
            {data.url && data.status === 'ready' && <>
              <p className="mb-2 mt-5 text-xs font-medium">MCP server URL</p>
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-background p-2">
                <code className="min-w-0 flex-1 break-all px-1 text-xs">{data.url}</code>
                <Button size="sm" disabled={busy} onClick={() => void copy('URL', data.url!)}>{copied==='URL'?<Check className="size-4" />:<Copy className="size-4" />}{copied==='URL'?'Copied':'Copy URL'}</Button>
              </div>
              <p className="mt-3 text-xs leading-5 text-muted-foreground">{remote ? 'Add this server in your web agent’s MCP settings. Compare the pairing code here before allowing access.' : 'Choose Streamable HTTP in your MCP client. Set the bearer token separately and keep it private.'}</p>
            </>}
            <div className="mt-3 flex flex-wrap gap-2">
              {data.bearer && <Button variant="outline" size="sm" onClick={() => void copy('token', data.bearer!)}>{copied==='token'?'Copied':'Copy token'}</Button>}
              {!waiting && !linked && <Button variant="ghost" size="sm" disabled={busy} onClick={() => confirm ? void act('regenerate') : setConfirm(true)}><RefreshCw className="size-3.5" />{confirm ? 'Disconnect & replace' : 'Regenerate URL'}</Button>}
              {confirm && <Button variant="ghost" size="sm" onClick={() => setConfirm(false)}>Cancel</Button>}
            </div>
          </>}
        </div>}
        {data?.assignment && <div className="space-y-2 rounded-xl border border-border bg-card p-3 text-sm">
          <h2 className="font-semibold"><span className="capitalize">{data.assignment.role}</span> · Waiting for agent</h2>
          <p className="break-words">{data.assignment.title}</p>
          <p className="text-xs text-muted-foreground">The client checks for this task with worker_next and responds with worker_complete.{data.assignment.queued>0 && ' In queue: '+data.assignment.queued}</p>
          <Button size="sm" variant="outline" disabled={busy} onClick={()=>void act('cancelWorker',{id:data.assignment?.assignmentId})}>Cancel task</Button>
        </div>}
        {activity(null)}
        {data && !data.messages.length && !data.jobs.length && <div className="py-6 text-center text-sm text-muted-foreground"><PlugZap className="mx-auto mb-3 size-6" />Messages are saved here until the agent checks this chat.</div>}
        {data?.messages.map(m=><Fragment key={m.seq}><article className={`max-w-[90%] rounded-2xl px-4 py-3 text-sm ${m.author==='user'?'self-end bg-primary/10':'self-start bg-muted'}`}>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{m.body}</p>
          <footer className="mt-1 text-xs text-muted-foreground">{m.author==='user' ? m.delivered?'Fetched by agent':'Waiting for agent' : 'External agent'} · {new Date(m.sent).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</footer>
        </article>{activity(m.seq)}</Fragment>)}
        <div ref={end} />
      </div>
    </div>
    {(pair || pending.length > 0) && <div className="mx-auto max-h-[45%] w-full max-w-3xl overflow-y-auto px-3 py-1">
      {pair ? <div className="rounded-xl border border-primary/40 bg-primary/5 p-4 text-sm">
        <strong className="break-all">Verify {pair.client}</strong>
        <p>Only allow access if the code matches your browser.</p>
        <code className="mt-2 block text-lg tracking-widest">{pair.code}</code>
        <div className="mt-3 flex gap-2">
          <Button size="sm" disabled={busy} onClick={()=>void act('pair',{id:pair.id,allow:true})}>Allow once</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={()=>void act('pair',{id:pair.id,allow:false})}>Deny</Button>
        </div>
      </div> : <McpReview key={pending[pending.length-1]?.id} pending={pending} busy={busy} allowReads={allowReads} sessionNotice={sessionNotice} decide={(id,allow)=>void act('decide',{id,allow})} />}
    </div>}
    <div className={'mx-auto w-full max-w-3xl '+(compact?'p-3 pt-1':'p-5 pt-2')}>
      {(error || pollError) && <p role="alert" className="mb-2 break-words text-sm text-destructive">{error || pollError}</p>}
      <form className="flex items-end gap-3 rounded-2xl border border-border bg-card p-3 focus-within:border-primary" onSubmit={e=>{e.preventDefault(); if(draft.trim()) void act('send',{id:draftId.current,text:draft});}}>
        <textarea aria-label="Message external agent" placeholder="Leave a message for the agent…" rows={compact?1:2} maxLength={12000} value={draft} disabled={busy} onChange={e=>{setDraft(e.target.value);draftId.current=crypto.randomUUID();}} onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();e.currentTarget.form?.requestSubmit();}}} className="min-w-0 flex-1 resize-none bg-transparent p-1 text-sm outline-none" />
        <Button aria-label="Send message" size="icon" disabled={busy||!draft.trim()}><ArrowUp className="size-4" /></Button>
      </form>
    </div>
  </section>;
}

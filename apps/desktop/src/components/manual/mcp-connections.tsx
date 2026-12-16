import { useEffect, useState, useSyncExternalStore } from 'react';
import { ChevronLeft, Globe2, Laptop, Loader2, Plus, Unplug } from 'lucide-react';
import { apiRequest } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useManualStore } from '@/stores/manual-store';
import { useI18n } from '@/stores/language-store';
import { ConnectionChoice, ExternalMcpChat } from './external-mcp';

export interface McpLink {
  temporary?:boolean;
  webProvider?:'gemini';
  pairingKey?:string;
  id:string; workspaceId:string; rootId:string; title:string; mode:'local'|'remote';
  kind:'manual'|'planning'|'orchestrator'|'worker'; planId?:string; client?:string;
  connected:boolean; status:string; assigned?:boolean; pending?:boolean; lastSeen?:number;
}
type Kind=McpLink['kind'];
const labels={manual:'Manual chat',planning:'Planning',orchestrator:'Orchestrator',worker:'Team worker'};
const empty:McpLink[]=[];
const records=new Map<string,McpLink[]>();
const listeners=new Map<string,Set<()=>void>>();
const fetching=new Set<string>();
function publish(workspaceId:string,links:McpLink[]) {
  if(JSON.stringify(records.get(workspaceId))===JSON.stringify(links)) return;
  records.set(workspaceId,links);
  listeners.get(workspaceId)?.forEach(fn=>fn());
}
async function load(workspaceId:string) {
  if(fetching.has(workspaceId)) return;
  fetching.add(workspaceId);
  const previous=records.get(workspaceId);
  try {
    const result=await apiRequest<McpLink[]>('/mcp/connections?workspaceId='+encodeURIComponent(workspaceId));
    if(records.get(workspaceId)===previous && Array.isArray(result)) publish(workspaceId,result);
  } catch {
    if(previous && records.get(workspaceId)===previous) publish(workspaceId,previous.map(x=>({...x,status:'offline',connected:false})));
  } finally {fetching.delete(workspaceId);}
}
const subscriptions=new Map<string,(fn:()=>void)=>()=>void>();
function subscribe(id:string) {
  if(!subscriptions.has(id)) subscriptions.set(id,fn=>{
    if(!id) return ()=>{};
    const set=listeners.get(id)??new Set<()=>void>();
    listeners.set(id,set);
    set.add(fn);
    if(set.size===1) void load(id);
    return ()=>{set.delete(fn);if(!set.size) listeners.delete(id);};
  });
  return subscriptions.get(id)!;
}
export function useMcpLinks(workspaceId?:string) {
  const id=workspaceId||'';
  useEffect(()=>{
    if(!id) return;
    const timer=setInterval(()=>{if(!document.hidden) void load(id);},5000);
    return ()=>clearInterval(timer);
  },[id]);
  const snapshot=()=>records.get(id)??empty;
  return useSyncExternalStore(subscribe(id),snapshot,snapshot);
}

export async function createLink(body:{workspaceId:string;kind:Kind;title:string;mode:McpLink['mode'];access:string;rootId?:string;planId?:string;temporary?:boolean;initialMessage?:string;webProvider?:'gemini';pairingKey?:string}) {
  const link=await apiRequest<McpLink>('/mcp/connections',{method:'POST',body:JSON.stringify(body)});
  publish(body.workspaceId,[link,...(records.get(body.workspaceId)??[]).filter(x=>x.id!==link.id)]);
  if(body.kind==='manual') await useManualStore.getState().refresh(body.workspaceId);
  return link;
}
export function ExistingConnection({links,rootId,select}:{links:McpLink[];rootId:string;select:(id:string)=>void}) {
  const { t } = useI18n();
  const roots=links.filter(l=>!l.temporary && l.rootId===l.id && l.status!=='offline');
  if(!roots.length) return null;
  return <label className="grid min-w-0 gap-2 text-xs font-medium">{t('Connection')}
    <select value={rootId} onChange={e=>select(e.target.value)} className="w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-ring">
      <option value="">{t('New connection')}</option>
      {roots.map(l=><option key={l.id} value={l.id}>{l.title} · {l.client && l.client!==l.title ? l.client : t(labels[l.kind])} · {l.connected?t('Connected'):t(l.status)}</option>)}
    </select>
    {rootId && <span className="font-normal leading-5 text-muted-foreground">{t('The same client can access this new session. Its history and access settings stay separate.')}</span>}
  </label>;
}
interface SetupProps {
  workspaceId:string; kind:Kind; planId?:string; onCreated:(link:McpLink)=>void; onCancel:()=>void;
}
export function McpSetup({workspaceId,kind,planId,onCreated,onCancel}:SetupProps) {
  const { t } = useI18n();
  const links=useMcpLinks(workspaceId);
  const [rootId,setRoot]=useState('');
  const [mode,setMode]=useState<McpLink['mode']>('local');
  const [temporary,setTemporary]=useState(false);
  const [title,setTitle]=useState('');
  const [access,setAccess]=useState(kind==='orchestrator'?'delegate':'read');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const root=links.find(l=>l.id===rootId);
  async function create() {
    if(busy) return;
    setBusy(true);setError('');
    try {
      const link=await createLink({workspaceId,kind,planId,temporary:!rootId && mode==='remote' && temporary,title:title.trim()||`${t(labels[kind])} MCP`,access,rootId:rootId||undefined,mode:root?.mode??mode});
      onCreated(link);
    } catch(e) {setError(String(e));} finally {setBusy(false);}
  }
  return <div className="min-w-0 space-y-4">
    <label className="grid gap-2 text-xs font-medium">{t('Session name')}
      <input value={title} onChange={e=>setTitle(e.target.value)} maxLength={80} placeholder={`${t(labels[kind])} MCP`} className="min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-ring" />
    </label>
    <ExistingConnection links={links} rootId={rootId} select={setRoot}/>
    <ConnectionChoice kind={kind} reuse={!!rootId} mode={mode} change={setMode} access={access} setAccess={setAccess}/>
    {!rootId && mode==='remote' && <label className="flex items-center gap-2 text-xs">
      <input type="checkbox" checked={temporary} onChange={e=>setTemporary(e.target.checked)} />
      {kind==='worker' ? t('Temporary worker · Closes after the assignment or 30 minutes of inactivity.') : t('Temporary tunnel · Closes after 30 minutes of inactivity. Local chat history is kept.')}
    </label>}
    {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>{t('Cancel')}</Button>
      <Button type="button" disabled={busy||!workspaceId||!!rootId&&!root} onClick={()=>void create()}>{busy && <Loader2 className="size-4 animate-spin"/>}{root?t('Use connection'):t('Create & connect')}</Button>
    </div>
  </div>;
}

export function McpConnections() {
  const { t } = useI18n();
  const workspaceId=useWorkspaceStore(s=>s.activeWorkspaceId);
  const links=useMcpLinks(workspaceId??undefined);
  const [view,setView]=useState('');
  const selected=links.find(l=>l.id===view);
  useEffect(()=>setView(''),[workspaceId]);
  return <section className="mt-6" aria-label={t('External MCP agents')}>
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <div><h2 className="text-sm font-semibold">{t('External MCP agents')}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{workspaceId?t('Manage connections and linked sessions for this workspace.'):t('Open a workspace to manage connections.')}</p>
      </div>
      {view?<Button size="sm" variant="ghost" onClick={()=>setView('')}><ChevronLeft className="size-4"/>{t('All connections')}</Button>:
        <Button size="sm" variant="outline" disabled={!workspaceId} onClick={()=>setView('new')}><Plus className="size-4"/>{t('New connection')}</Button>}
    </div>
    {workspaceId && view==='new'?<div className="rounded-xl border border-border p-4">
      <McpSetup kind="manual" workspaceId={workspaceId} onCreated={l=>setView(l.id)} onCancel={()=>setView('')}/>
    </div>:selected?<div className="flex h-[min(65vh,640px)] min-h-80 overflow-hidden rounded-xl border border-border">
      <ExternalMcpChat key={selected.id} compact id={selected.id} mode={selected.mode} title={selected.title}/>
    </div>:<div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
      {!links.length && <p className="flex items-center gap-2 p-4 text-xs text-muted-foreground"><Unplug className="size-4"/>{t('No external sessions in this workspace.')}</p>}
      {links.filter(l=>l.id===l.rootId).map(root=>{
        const group=[root,...links.filter(l=>l.rootId===root.id&&l.id!==root.id)];
        return <div key={root.id}>{group.map((l,i)=>{
          const Icon=i?Unplug:l.mode==='remote'?Globe2:Laptop;
          return <button type="button" key={l.id} onClick={()=>setView(l.id)} className={`flex w-full items-center gap-3 px-4 text-left hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${i?'py-2 pl-10':'py-3'}`}>
            <Icon className="size-4 shrink-0 text-primary"/>
            <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{l.title}</span>
              <span className="block truncate text-xs text-muted-foreground">{t(labels[l.kind])} · {i?t('Linked session'):l.mode==='remote'?t('Quick Tunnel'):t('Local MCP')}{l.client?' · '+l.client:''}</span></span>
            <span className="flex items-center gap-2 text-xs capitalize"><span className={`size-2 rounded-full ${l.pending?'bg-amber-500':l.connected?'bg-emerald-500':'bg-muted-foreground'}`}/>{l.pending?t('Review'):l.assigned?t('Task waiting'):l.connected?t('Connected'):t(l.status)}</span>
          </button>;
        })}</div>;
      })}
    </div>}
  </section>;
}

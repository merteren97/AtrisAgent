import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Network } from 'lucide-react';
import { apiRequest } from '@/lib/api-client';
import { useI18n } from '@/stores/language-store';
import type { ManualSwarmSummary, ManualChatSnapshot, ManualToolItem } from '@/stores/manual-store';
import { ManualSwarmInspector, type SwarmInspectorTab, type SwarmInspectorTarget } from '../manual/manual-swarm-inspector';
import { ManualSwarmPanel } from '../manual/manual-swarm-panel';
import { WorkerQuestions, type WorkerQuestion } from '../manual/worker-questions';

type Approval = {approvalId:string;summary:string;workerRunId:string};
type Snapshot = { approvals?:Approval[]; swarm: ManualSwarmSummary | null; questions: WorkerQuestion[] };

export function PlanningSwarm({base,running,external=false,tools,target}:{base:string;running:boolean;external?:boolean;tools?:ManualToolItem[];target?:SwarmInspectorTarget}) {
  const { isTurkish: tr } = useI18n();
  const [snapshot,setSnapshot] = useState<Snapshot>();
  const [open,setOpen] = useState(false);
  const [tab,setTab] = useState<SwarmInspectorTab>('overview');
  const [stack,setStack] = useState<SwarmInspectorTarget[]>([]);
  const [offline,setOffline] = useState(false);
  useEffect(()=>{
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      let delay = 5000;
      try {
        const data = await apiRequest<Snapshot>(base+'/swarm',{signal:abort.signal,cache:'no-store'});
        if (abort.signal.aborted) return;
        setSnapshot(data);
        setOffline(false);
        if (open || running || data.swarm?.members.some(m=>m.state==='working')) delay=1500;
      } catch { if (!abort.signal.aborted) setOffline(true); }
      if (!abort.signal.aborted) timer=setTimeout(poll,delay);
    }
    void poll();
    return ()=>{abort.abort();clearTimeout(timer);};
  },[base,running,open]);
  useEffect(()=>{
    if(!target) return;
    setStack([target]);
    setTab('transcript');
    setOpen(true);
  },[target]);
  // A provider tool receipt is evidence of a call, not a live managed session.
  const {swarm,observed}=useMemo(()=>{
    const managed=snapshot?.swarm;
    const entries=new Map<string,ManualChatSnapshot>();
    const members=[...(managed?.members ?? [])];
    for(const tool of tools ?? []){
      const ref=tool.subagent;
      const id=ref?.conversationId;
      if(!id || !ref || managed?.members.some(m=>m.conversationId===id)) continue;
      let entry=entries.get(id);
      if(!entry){
        members.push({
          conversationId: id,
          name: ref.role || ref.typeName || tool.summary,
          role: 'worker',
          origin: ref.origin || 'native',
          authority: 'observed',
          runtimeType: ref.runtimeType,
          model: ref.model,
          modelDisplayName: ref.modelDisplayName,
          reasoningLevel: (ref as { reasoningLevel?: string }).reasoningLevel,
          task: tool.detail,
          state: running && tool.status === 'running' ? 'working' : 'stopped',
          statusMessage: tr ? 'Sağlayıcının kaydettiği etkinlik' : 'Recorded provider activity',
        });
        entry={revision:tool.id,hasOlder:false,truncated:true,bound:false,recentTools:[],messages:[]};
        entries.set(id,entry);
      }
      entry.messages.push({id:tool.id,role:'assistant',text:[tool.summary,tool.output || tool.detail].filter(Boolean).join('\\n\\n')});
    }
    return {swarm:{...managed,members,subagents:managed?.subagents??[],latestBoardSeq:managed?.latestBoardSeq??0,totalBoardCount:managed?.totalBoardCount??0},observed:entries};
  },[tools,snapshot?.swarm,running,tr]);
  const workers=swarm?.members.filter(m=>m.role==='worker') ?? [];
  if (!workers.length && !swarm.subagents.length) return null;
  const active=workers.filter(m=>m.state==='working').length;
  const failed=workers.filter(m=>m.failed).length;
  const approval=snapshot?.approvals?.[0];
  const summary=!workers.length ? (tr?'Arşiv':'Archive') : offline ? (tr?'Bağlantı kesildi':'Disconnected') :
    tr ? workers.length+' çalışan · '+active+' aktif' : workers.length+' workers · '+active+' active';
  return <>
    {approval && <WorkerDecision key={approval.approvalId} approval={approval} disabled={offline}
      name={workers.find(m=>m.conversationId===approval.workerRunId)?.name || 'Worker'}
      decide={async decision=>{
        await apiRequest(base+'/subagents/approvals/'+encodeURIComponent(approval.approvalId)+'/decide',{
          method:'POST',body:JSON.stringify({decision,binding:approval}),
        });
        setSnapshot(prev=>prev && {...prev,approvals:prev.approvals?.filter(a=>a.approvalId!==approval.approvalId)});
      }}/>}
    {!external && <WorkerQuestions items={snapshot?.questions || []} disabled={offline} answer={async(id,answers)=>{
      await apiRequest(base+'/subagents/questions/'+encodeURIComponent(id),{method:'POST',body:JSON.stringify({answers})});
      setSnapshot(prev=>prev && {...prev,questions:prev.questions.filter(q=>q.questionId!==id)});
    }}/>}
    {external ? (
      <button type="button" aria-haspopup="dialog" className="mx-2 flex w-[calc(100%-1rem)] min-w-0 shrink-0 items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        onClick={()=>{setTab('overview');setStack([]);setOpen(true);}}>
        <Network className="size-4 shrink-0 text-primary"/>
        <span className="font-medium">Swarm</span>
        <span className="truncate text-muted-foreground">{summary}</span>
        {failed>0 && <span className="text-destructive">{failed} {tr?'hata':'failed'}</span>}
        <ChevronRight className="ml-auto size-4 shrink-0"/>
      </button>
    ) : (
      <div className="w-full min-w-0 shrink-0">
        <ManualSwarmPanel
          swarm={swarm}
          triggerLabel="Swarm"
          summaryText={offline ? (tr ? 'Bağlantı kesildi' : 'Disconnected') : undefined}
          dropdownPlacement="top"
          onOpenOverview={() => {
            setTab('overview');
            setStack([]);
            setOpen(true);
          }}
          onOpenBoard={() => {
            setTab('board');
            setStack([]);
            setOpen(true);
          }}
          onInspectWorker={(conversationId, label) => {
            setStack([{ conversationId, label }]);
            setTab('transcript');
            setOpen(true);
          }}
        />
      </div>
    )}
    <ManualSwarmInspector observed={observed} agentId={base} apiBase={base} cwd="" swarm={swarm} open={open} onOpenChange={setOpen}
      tab={tab} onTabChange={setTab} transcriptStack={stack}
      onSelectTranscript={target=>{setStack([target]);setTab('transcript');}}
      onPushTranscript={target=>{setStack(prev=>[...prev,target]);setTab('transcript');}}
      onPopTranscript={()=>{if(stack.length<=1)setTab('overview');setStack(prev=>prev.slice(0,-1));}}
      onJumpTranscriptStack={index=>setStack(prev=>prev.slice(0,index+1))}/>
  </>;
}

function WorkerDecision({approval,name,disabled,decide}:{
  approval:Approval;name:string;disabled:boolean;decide:(decision:'approved'|'rejected')=>Promise<void>;
}){
  const {t,isTurkish:tr}=useI18n();
  const [busy,setBusy]=useState(false);
  const [failed,setFailed]=useState(false);
  const handle=async(decision:'approved'|'rejected')=>{
    setBusy(true);
    try { await decide(decision); }
    catch { setFailed(true); }
    finally { setBusy(false); }
  };
  return <fieldset disabled={disabled || busy} className="mx-2 mb-2 min-w-0 rounded-lg border border-border bg-card p-3 text-xs">
    <legend className="max-w-full truncate font-medium">{name} · {tr?'İşlem izni':'Action approval'}</legend>
    <p className="max-h-20 overflow-auto [overflow-wrap:anywhere]">{approval.summary}</p>
    {failed && <p role="alert">{tr?'İzin uygulanamadı.':'Could not apply the decision.'}</p>}
    <div className="mt-2 flex gap-2">
      <button type="button" className="rounded-md border px-3 py-2" onClick={()=>void handle('rejected')}>{t('Deny')}</button>
      <button type="button" className="rounded-md bg-primary px-3 py-2 text-primary-foreground" onClick={()=>void handle('approved')}>{t('Allow once')}</button>
    </div>
  </fieldset>;
}

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api-client';
import { useI18n } from '@/stores/language-store';

export interface WorkerQuestion {
  questionId:string;
  agentName:string;
  questions:{ question:string; options:{label:string;description:string}[]; multiple?:boolean; custom?:boolean }[];
}

export function WorkerQuestions({items,answer,disabled=false}:{
  items:WorkerQuestion[];
  answer:(id:string,answers:string[][]|null)=>Promise<void>;
  disabled?:boolean;
}) {
  const first=items[0];
  if(!first) return null;
  return <QuestionForm key={first.questionId} item={first} count={items.length} answer={answer} disabled={disabled}/>;
}

function QuestionForm({item,count,answer,disabled}:{
  item:WorkerQuestion;count:number;disabled:boolean;
  answer:(id:string,answers:string[][]|null)=>Promise<void>;
}) {
  const {isTurkish:tr}=useI18n();
  const [selection,setSelection]=useState<string[][]>(()=>item.questions.map(()=>[]));
  const [custom,setCustom]=useState<string[]>(()=>item.questions.map(()=>''));
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState(false);
  const values=selection.map((row,i)=>custom[i].trim()?[custom[i].trim()]:row);
  async function submit(data:string[][]|null) {
    if(busy || disabled) return;
    setBusy(true);
    setError(false);
    try { await answer(item.questionId,data); }
    catch { setError(true); }
    finally { setBusy(false); }
  }
  return <section className="mx-3 my-2 max-h-64 min-w-0 shrink-0 overflow-y-auto rounded-lg border border-border bg-card p-3 text-xs text-foreground">
    <p className="mb-2 truncate font-semibold" role="status">{item.agentName} · {tr?'Yanıt bekliyor':'Waiting for an answer'} ({count})</p>
    {item.questions.map((q,i)=><fieldset key={i} disabled={busy||disabled} className="mb-2 min-w-0 space-y-1">
      <legend className="break-words font-medium">{q.question}</legend>
      {q.options.map((o,k)=><label key={k} className="flex items-start gap-2 py-1">
        <input type={q.multiple?'checkbox':'radio'} name={item.questionId+'-'+i} checked={selection[i].includes(o.label)}
          onChange={ev=>{
            const row=q.multiple?(ev.target.checked?[...selection[i],o.label]:selection[i].filter(x=>x!==o.label)):[o.label];
            setSelection(prev=>prev.map((v,n)=>i===n?row:v));
            setCustom(prev=>prev.map((v,n)=>i===n?'':v));
          }}/>
        <span className="min-w-0 break-words">{o.label}{o.description&&<span className="block text-muted-foreground">{o.description}</span>}</span>
      </label>)}
      {q.custom!==false&&<textarea aria-label={q.question} rows={2} maxLength={4000}
        placeholder={tr?'Yanıtınızı yazın':'Type your answer'}
        className="w-full rounded-md border border-input bg-background p-2 text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        value={custom[i]} onChange={ev=>{
          const next=ev.target.value;
          setCustom(prev=>prev.map((v,n)=>i===n?next:v));
          setSelection(prev=>prev.map((v,n)=>i===n?[]:v));
        }}/>}
    </fieldset>)}
    {error&&<p role="alert">{tr?'Yanıt iletilemedi. Tekrar deneyin.':'Could not deliver the answer. Try again.'}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" disabled={disabled||busy||values.some(row=>!row.length)} onClick={()=>void submit(values)}>{tr?'Yanıtla':'Reply'}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={disabled||busy} onClick={()=>void submit(null)}>{tr?'Soruyu reddet':'Decline question'}</Button>
    </div>
  </section>;
}

export function ManualWorkerQuestions({agentId}:{agentId:string}) {
  const base='/manual/agents/'+encodeURIComponent(agentId)+'/subagents/questions';
  const [items,setItems]=useState<WorkerQuestion[]>([]);
  useEffect(()=>{
    let disposed=false;
    let timer:ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response=await apiRequest<{questions:WorkerQuestion[]}>(base);
        if(!disposed && Array.isArray(response.questions)) setItems(response.questions);
      } catch { /* Retry transient gateway disconnects. */ }
      if(!disposed) timer=setTimeout(refresh,2500);
    }
    void refresh();
    return ()=>{ disposed=true; clearTimeout(timer); };
  },[base]);
  return <WorkerQuestions items={items} answer={async(id,answers)=>{
    await apiRequest(base+'/'+encodeURIComponent(id),{method:'POST',body:JSON.stringify({answers})});
    setItems(old=>old.filter(item=>item.questionId!==id));
  }}/>;
}

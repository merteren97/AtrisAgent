import { Check, ChevronRight, CircleAlert, Loader2, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';

export interface McpJob {
  id: string;
  name: string;
  state: string;
  args?: string;
  path?: string;
  result?: string;
  readEligible?: boolean;
  afterSeq?: number | null;
}

const labels: Record<string,string> = {
  workspace_list_files: 'Directory listing', workspace_tree: 'Directory tree',
  workspace_read_file: 'File read', workspace_read_files: 'Multi-file read',
  workspace_search: 'Search', workspace_run_command: 'Run project command',
  workspace_write_file: 'Write file', workspace_apply_patch: 'Apply patch',
  workspace_git_diff: 'View changes', plan_list: 'Plan list', plan_read: 'Read plan',
  board_read: 'Read board', plan_history_list: 'Plan history', mission_status: 'Mission status',
};
const label = (job:McpJob) => labels[job.name] ?? job.name.replace(/_/g,' ');

export function groupActivity(jobs:McpJob[], firstSeq?:number) {
  const groups = new Map<number | null, McpJob[]>();
  for (const job of jobs) {
    if (job.state === 'pending') continue;
    // Older snapshots lack message anchors. Keep those before the first message.
    const key = firstSeq != null && job.afterSeq != null && job.afterSeq >= firstSeq ? job.afterSeq : null;
    const group = groups.get(key) ?? [];
    group.push(job);
    groups.set(key, group);
  }
  return groups;
}

export function McpActivity({jobs,cancel,busy}: {jobs?:McpJob[]; cancel:(id:string)=>void; busy:boolean}) {
  if (!jobs?.length) return null;
  const counts = new Map<string,number>();
  const issues = jobs.filter(job=>job.state!=='completed' && job.state!=='running');
  const failures = issues.filter(job=>job.state==='failed').length;
  const running = jobs.filter(job=>job.state==='running');
  for(const job of jobs) counts.set(label(job),(counts.get(label(job))??0)+1);
  const description = Array.from(counts,([name,count])=>count>1 ? name+' ×'+count : name).join(' · ');
  return <div className="min-w-0 text-xs text-muted-foreground">
    {running.map(job=><div key={job.id} className="flex flex-wrap items-center gap-2 py-1 text-foreground">
      <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
      <span role="status" className="min-w-0 flex-1 truncate">{label(job)} · Running</span>
      {job.name==='workspace_run_command' && <Button size="sm" variant="outline" disabled={busy} onClick={()=>cancel(job.id)}>Cancel command</Button>}
    </div>)}
    <details data-mcp-activity className="group">
      <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-md px-1 tabular-nums hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring">
        <ChevronRight className="size-3.5 shrink-0 group-open:rotate-90" />
        {issues.length ? <CircleAlert className="size-3.5 shrink-0 text-destructive" /> : !running.length && <Check className="size-3.5 shrink-0" />}
        {jobs.length===1 && issues.length ? <span className="truncate text-foreground">{jobs[0].name} · {jobs[0].state}</span> : <>
          <span className="shrink-0 font-medium text-foreground">{jobs.length} {jobs.length===1?'action':'actions'}</span>
          <span className="truncate" title={description}>{description}</span>
          {!!issues.length && <span className="ml-auto shrink-0 text-destructive">{failures ? failures+' failed' : issues.length+' incomplete'}</span>}
        </>}
      </summary>
      <div className="ml-2 max-h-64 overflow-y-auto border-l border-border pl-3">
        {jobs.map(job=><details key={job.id} className="py-1.5">
          <summary className="cursor-pointer [overflow-wrap:anywhere]">{label(job)} {job.path && <code className="text-foreground">{job.path}</code>} · {job.state}</summary>
          <pre className="mt-1 whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 text-foreground [overflow-wrap:anywhere]">{job.result || job.name}</pre>
        </details>)}
      </div>
    </details>
  </div>;
}

function target(job:McpJob) {
  const args = JSON.parse(job.args || '{}');
  if(job.name==='workspace_run_command') return args.command;
  if(!job.readEligible) return JSON.stringify(args,null,2);
  return Object.entries(args).map(([key,value])=>{
    const text = Array.isArray(value)?value.join('\n'):String(value);
    return key==='path'||key==='paths'?text:key+' = '+text;
  }).join('\n');
}

export function McpReview({pending,busy,decide,allowReads,sessionNotice}: {
  pending:McpJob[];
  busy:boolean;
  decide:(id:string,allow:boolean)=>void;
  allowReads?:(ids:string[],session:boolean)=>void;
  sessionNotice?:string;
}) {
  const current=pending[pending.length-1];
  const reads=current.readEligible ? pending.filter(job=>job.readEligible).reverse() : [];
  const ids=reads.map(job=>job.id);
  const warning=['mission_start','planning_handoff'].includes(current.name)
    ? 'The default team will run this mission under your workspace policy. Stopping this connection will not stop the mission.'
    : current.name==='workspace_run_command' ? 'Project scripts run as your local user. The output is shared with the client.'
    : 'Results are shared with the connected client.';
  return <div className="space-y-2 rounded-xl border border-primary/35 bg-card p-3 text-xs">
    <h2 className="flex items-center gap-2 font-semibold"><ShieldCheck className="size-4 text-primary" />Review request · {pending.length} pending</h2>
    <ol className="max-h-32 divide-y divide-border overflow-auto rounded-lg bg-background px-3">
      {(reads.length ? reads : [current]).map(job=><li key={job.id} className="flex flex-wrap items-baseline gap-x-3 py-1.5">
        <strong className="font-medium">{label(job)}</strong>
        <pre className="min-w-0 flex-1 basis-48 whitespace-pre-wrap [overflow-wrap:anywhere]">{target(job)}</pre>
      </li>)}
    </ol>
    <p className="leading-4 text-muted-foreground">{reads.length && allowReads && sessionNotice || warning}</p>
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={busy} onClick={()=>decide(current.id,false)}>{reads.length>1?'Deny first':'Deny'}</Button>
      <Button size="sm" variant={reads.length>1?'outline':'default'} disabled={busy} onClick={()=>decide(current.id,true)}>{reads.length>1?'Allow first':'Allow once'}</Button>
      {allowReads && reads.length>1 && <Button size="sm" disabled={busy} onClick={()=>allowReads(ids,false)}>Allow {ids.length} reads</Button>}
      {allowReads && !!reads.length && sessionNotice && <Button size="sm" variant="outline" disabled={busy} onClick={()=>allowReads(ids,true)}>Allow reads for session</Button>}
    </div>
  </div>;
}

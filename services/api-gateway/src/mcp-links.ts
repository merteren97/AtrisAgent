import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { redactSensitiveValue } from '@atris-agent-code/event-bus';
import { isGitMutating } from './external-mcp-actions';

type Role = 'builder' | 'reviewer' | 'researcher' | 'qa';
export type Access = 'read' | 'edit' | 'build' | 'delegate';
export interface Link {
  id:string; workspaceId:string; rootId:string; title:string; mode:'local'|'remote';
  kind:'manual'|'planning'|'orchestrator'|'worker'; access:Access; planId?:string; cwd:string;
}
type Work = {
  linkId:string; workspaceId:string; agentInstanceId?:string; missionId:string; taskId:string; role:string;
  title:string; prompt:string; cwd:string; signal:AbortSignal;
};
const workers = new Set<Role>(['builder','researcher','reviewer','qa']);
const select = `SELECT c.id,c.title,c.workspace_id workspaceId,w.path cwd,m.access,m.mode,
  coalesce(s.root,c.id) rootId,coalesce(s.kind,'manual') kind,s.plan_id planId
  FROM manual_mcp m JOIN manual_conversations c ON c.id=m.conversation_id
  JOIN workspaces w ON w.id=c.workspace_id LEFT JOIN external_scopes s ON s.chat=c.id`;

export function linkAllows(link:Link, tool:string, args?:Record<string,unknown>) {
  if (tool.startsWith('agent_')) return link.kind==='worker'
    ? ['agent_ask','agent_clarify','agent_request_input','agent_report_blocker','agent_wait_answer' ].includes(tool)
    : link.access==='delegate';
  if (tool.startsWith('chat_') || tool.startsWith('task_')) return true;
  if (tool.startsWith('asset_') || tool==='plan_validate') {
    return link.kind==='planning' && !!link.planId && (tool!=='asset_import' || link.access!=='read');
  }
  if (link.kind==='planning') {
    const planTool=['plan_list','plan_read','plan_patch','board_read','board_edit','plan_history_list','plan_repair','plan_attach_asset','plan_timeline_list'].includes(tool);
    const expanded=link.access==='build' || link.access==='delegate';
    if (!planTool && !(expanded && (tool.startsWith('workspace_') || ['mission_start','mission_status','planning_handoff','plan_list','plan_create'].includes(tool)))) return false;
  }
  if (link.kind==='worker' && !tool.startsWith('workspace_')) return tool==='worker_next'||tool==='worker_complete';
  if (tool==='mission_start' || tool==='planning_handoff') return link.access==='delegate';
  if (tool==='workspace_run_command') return link.access==='build' || link.access==='delegate';
  if (tool==='workspace_git' && args!==undefined && isGitMutating(args)) return link.access!=='read';
  if (['workspace_write_file','workspace_apply_patch','plan_patch','plan_create','board_edit','plan_repair','plan_attach_asset'].includes(tool)) return link.access!=='read';
  return true;
}

export function connectionRegistry(db:Database.Database, fenced:(id:string)=>boolean) {
  const lookup=db.prepare(select+' WHERE c.id=?');
  const list=db.prepare(select+' WHERE c.workspace_id=? ORDER BY c.created_at DESC');
  function get(id:string) {
    const link=lookup.get(id) as Link|undefined;
    if(!link || fenced(link.workspaceId)) throw Error('Connection unavailable.');
    return link;
  }
  function links(workspaceId:string) {
    if(!workspaceId || fenced(workspaceId)) return [];
    return list.all(workspaceId) as Link[];
  }
  const create:(body:Record<string,unknown>)=>Link=db.transaction((body:Record<string,unknown>)=>{
    const {mode,access,kind,workspaceId,planId,rootId}=body;
    if(typeof workspaceId!=='string'||fenced(workspaceId)||!db.prepare('SELECT 1 FROM workspaces WHERE id=?').get(workspaceId))
      throw Error('Workspace unavailable.');
    if(!['worker','planning','orchestrator','manual'].some(k=>k===kind)
      || !['read','edit','build','delegate'].some(a=>a===access)
      || (mode!=='remote' && mode!=='local')) throw Error('Invalid connection settings.');
    if(kind==='planning' && (typeof planId!=='string' || !planId)) throw Error('Choose a plan and plan access.');
    if(kind==='worker' && access==='delegate') throw Error('Workers cannot delegate missions.');
    if(rootId!==undefined) {
      if(typeof rootId!=='string') throw Error('Invalid connection.');
      const root=get(rootId);
      if(root.id!==root.rootId || root.workspaceId!==workspaceId || root.mode!==mode) throw Error('Choose a connection from this workspace.');
    }
    const id=randomUUID();
    const title=typeof body.title==='string' && body.title.trim()?body.title.trim().slice(0,80):'External MCP';
    db.prepare('INSERT INTO manual_conversations(id,workspace_id,title,created_at) VALUES(?,?,?,?)').run(id,workspaceId,title,new Date().toISOString());
    db.prepare('INSERT INTO manual_mcp(conversation_id,mode,access) VALUES(?,?,?)').run(id,mode,access);
    db.prepare('INSERT INTO external_scopes(chat,root,kind,plan_id) VALUES(?,?,?,?)').run(id,rootId??null,kind,kind==='planning'?planId:null);
    return get(id);
  });
  function validateRoles(workspaceId:string,raw:unknown) {
    if(raw===undefined) return undefined;
    if(!raw || typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length>64) throw Error('Invalid external worker assignments.');
    const result:Record<string,string>={};
    for(const [key,id] of Object.entries(raw)) {
      if((!workers.has(key as Role)&&!/^profile:[a-zA-Z0-9_.:-]{1,128}$/.test(key)) || typeof id!=='string') throw Error('Invalid external worker assignment.');
      const worker=get(id);
      if(worker.kind!=='worker'||worker.workspaceId!==workspaceId) throw Error('Choose an MCP worker in this workspace.');
      result[key]=id;
    }
    return result;
  }
  return {get,links,create,validateRoles};
}

// Each assignment has a fresh identifier. Delayed tool calls cannot run against a later task's cwd.
export function workerQueue(get:(id:string)=>Link, expired:(id:string,assignment:string)=>void) {
  type Entry={assignment:string; work:Work; finish:(answer?:string)=>void};
  const queues=new Map<string,Entry[]>();
  const current=(id:string)=>queues.get(id)?.[0];
  function dispatch(work:Work) {
    const link=get(work.linkId);
    if(link.kind!=='worker'||link.workspaceId!==work.workspaceId||!workers.has(work.role as Role)) throw Error('External worker scope mismatch.');
    work.signal.throwIfAborted();
    return new Promise<string>((resolve,reject)=>{
      const queue=queues.get(link.id)??[];
      const cancel=()=>entry.finish();
      const timer=setTimeout(cancel,30*60_000);
      timer.unref();
      const entry:Entry={work,assignment:randomUUID(),finish(answer){
        const pos=queue.indexOf(entry);
        if(pos<0) return;
        clearTimeout(timer);
        work.signal.removeEventListener('abort',cancel);
        queue.splice(pos,1);
        if(!queue.length) queues.delete(link.id);
        expired(link.id,entry.assignment);
        if(answer!==undefined) resolve(answer);
        else reject(Error('External assignment cancelled or expired.'));
      }};
      queue.push(entry);
      queues.set(link.id,queue);
      work.signal.addEventListener('abort',cancel,{once:true});
    });
  }
  function info(id:string) {
    const entry=current(id);
    if(!entry) return undefined;
    const {role,taskId,title,prompt,missionId}=entry.work;
    return {assignmentId:entry.assignment,agentInstanceId:entry.work.agentInstanceId,role,taskId,missionId,title:String(redactSensitiveValue(title)),
      prompt:String(redactSensitiveValue(prompt)).slice(0,64000),queued:(queues.get(id)?.length??1)-1};
  }
  function scope(link:Link,assignment:unknown,name:string,args?:Record<string,unknown>) {
    const entry=current(link.id);
    if(!entry || !assignment || entry.assignment!==assignment) throw Error('Fetch the current assignment first.');
    if(entry.work.role!=='builder' && (['workspace_write_file','workspace_apply_patch','workspace_run_command'].includes(name) || (name==='workspace_git' && isGitMutating(args))))
      throw Error('Read-only specialist.');
    return entry.work.cwd;
  }
  function end(id:string,assignment:unknown,answer?:string) {
    const entry=current(id);
    if(!entry || entry.assignment!==assignment) throw Error('Assignment expired.');
    entry.finish(answer);
  }
  function abort(id:string) { for(const entry of [...(queues.get(id)??[])]) entry.finish(); }
  return {dispatch,info,scope,end,abort,ids:()=>queues.keys()};
}

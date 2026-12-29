import { WorkerExchange, workerCommunicationTools } from './worker-exchange';
import { agentTools, McpTeams } from './mcp-agent-tools';
import type { ManualSubagentManager } from './manual-subagents';
import { discover, discoveryNames } from './mcp-discovery';
import { assetTools, createAssetRunner } from './mcp-assets';
import { connectionRegistry, linkAllows, workerQueue, type Link } from './mcp-links';
import type { Application } from 'express';
import { installWorkerTeamRoutes } from './worker-team-routes';
import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { redactSensitiveString, redactSensitiveValue } from '@atris-agent-code/event-bus';
import type { PlanningStore } from './planning-store';
import type { SharedPlanSyncService } from './shared-plan-sync';
import { PLANNING_MCP_TOOLS, executePlanningMcpTool } from './planning-mcp-tools';
import { stableEndpoint } from './stable-mcp';
import { openExternalMcp, type GrantStore } from './external-mcp-transport';
import { QuickTunnel, type TunnelState } from './quick-tunnel';
import { actionTools, executeAction, validateAction, isGitMutating } from './external-mcp-actions';

type Args = Record<string, unknown>;
type TunnelHandle = { start(): void; stop(): void };
type Dependencies = {
  missionQuestions?: WorkerExchange;
  manager?: ()=>ManualSubagentManager|undefined;
  store: PlanningStore;
  sharedPlanSync?: SharedPlanSyncService;
  fenced(id:string): boolean;
  handoff(workspaceId:string,planId:string,id:string):Promise<unknown>;
  startOrchestrator(input:{workspaceId:string;request:string;options:Args;idempotencyKey:string}):Promise<{missionId:string}>;
  idleTimeoutMs?: number;
  workerGraceMs?: number;
  cleanupIntervalMs?: number;
  now?: () => number;
  createTunnel?: (origin:string, onState:(state:TunnelState)=>void) => TunnelHandle;
};
type Job = { id:string; name:string; args:string; state:string; result:string|null };
type Live = {
  allGrants: Map<string,{context:string; queue:Set<string>; editsOnly:boolean}>;
  readGrants: Map<string,string>;
  transport?: Awaited<ReturnType<typeof openExternalMcp>>;
  tunnel?: TunnelHandle;
  status:string; url?:string; error?:string; changed?:boolean;
  lastActivityAt:number;
};
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_WORKER_GRACE_MS = 5_000;
const DEFAULT_CLEANUP_INTERVAL_MS = 1_000;
const MAX_CONCURRENT_WORKSPACE_READS = 2;
const LARGE_READ_THRESHOLD_BYTES = 4096;
const MAX_READ_FINGERPRINTS_PER_CHAT = 64;
const WORKSPACE_READ_TOOLS = new Set([
  'workspace_read_range','workspace_file_info','workspace_list_files','workspace_search',
  'workspace_read_file','workspace_read_files','workspace_tree','workspace_git_diff','asset_read',
]);
function isWorkspaceRead(name:string, args:Args): boolean {
  return WORKSPACE_READ_TOOLS.has(name) || (name==='workspace_git' && !isGitMutating(args));
}
function canonicalizeValue(value:unknown): unknown {
  if(Array.isArray(value)) return value.map(canonicalizeValue);
  if(value && typeof value==='object') {
    return Object.fromEntries(
      Object.entries(value as Record<string,unknown>)
        .sort(([a],[b])=>a.localeCompare(b))
        .map(([k,v])=>[k,canonicalizeValue(v)]),
    );
  }
  return value;
}
function readRequestKey(name:string, args:Args): string {
  return createHash('sha256').update(JSON.stringify([name,canonicalizeValue(args)])).digest('hex');
}
function duplicateReadHint(name:string, repeatCount:number, bytes:number): string {
  const base=`Repeated identical read #${repeatCount} of this ${name} result (${bytes} bytes unchanged).`;
  switch(name) {
    case 'workspace_read_file':
      return `${base} Reuse prior context, or use workspace_read_range / workspace_file_info for targeted checks.`;
    case 'workspace_read_files':
      return `${base} Reuse prior context or request only changed paths.`;
    case 'workspace_read_range':
      return `${base} Reuse prior context or adjust startLine/endLine.`;
    case 'workspace_tree':
    case 'workspace_list_files':
      return `${base} Reuse prior listing or narrow the path/depth.`;
    case 'workspace_search':
      return `${base} Reuse prior matches or refine the query/path.`;
    default:
      return `${base} Reuse prior context instead of re-reading unchanged data.`;
  }
}
function attachReadHint(value:unknown, hint:string): unknown {
  if(value && typeof value==='object' && !Array.isArray(value)) {
    return {...(value as Record<string,unknown>), _hint: hint};
  }
  return value;
}
const POLLING_TOOLS = new Set(['task_status', 'task_list', 'chat_history', 'worker_next', 'session_list', 'session_tools']);
const str = {type:'string',minLength:1,maxLength:12000};
const tool = (name:string, description:string, properties:Args={}, required=Object.keys(properties)) =>
  ({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}});
const requests = [
  ...actionTools, ...PLANNING_MCP_TOOLS.filter((item) => item.name !== 'plan_list'), ...assetTools, ...agentTools,
  tool('plan_list','List plans in the connected workspace'),
  tool('plan_create','Create a planning document',{title:str,content:str}),
  tool('planning_handoff','Snapshot a plan and start an orchestrator mission with the default team',{planId:str}),
  tool('mission_start','Delegate a request to the local orchestrator using the default team',{request:str}),
  tool('mission_status','Check a mission in the connected workspace',{missionId:str}),
];
// New tools require individual review unless explicitly classified here.
const readable = new Set([
  'workspace_read_range','workspace_file_info','workspace_list_files','workspace_search','workspace_read_file','workspace_read_files','workspace_tree',
  'agent_status','agent_result','agent_list','agent_questions','agent_list_models',
  'asset_list','plan_validate','plan_list','plan_read','board_read','plan_history_list','plan_timeline_list','mission_status',
]);
const edits = new Set(['workspace_write_file','workspace_apply_patch','plan_create','plan_patch','board_edit','plan_attach_asset','asset_import']);
const tools = [
  tool('chat_history','Read shared messages in order. Pass the last seq as after. Check during work for new instructions.',{after:{type:'integer',minimum:0}},[]),
  tool('chat_send','Send progress updates, tool summaries, and your final answer back to the user in the AtrisAgent chat window. Always call chat_send to report results after completing requested work. Reuse operationId on retries.',{text:str,operationId:str}),
  tool('task_status','Check a previously requested operation for approval, completion and results.',{operationId:str}),
  tool('task_list','Resume after reconnection. List recent operations and states.'),
  ...requests.map(({name,description,inputSchema:s}) => ({
    name,description:description+(readable.has(name)?' May require desktop approval.':' Requires desktop or session approval.')+
      ' Supply a unique operationId, reuse on retry and poll task_status only if pending or running.',
    ...(readable.has(name) ? {annotations:{readOnlyHint:true,openWorldHint:false}} : {}),
    inputSchema:{...s, properties:{...s.properties,operationId:{type:'string',maxLength:100}},required:[...('required' in s ? s.required || [] : []),'operationId']},
  })),
];
const sharedTools = [
  tool('tools_search','Find allowed tools by keyword. Omit query for a concise catalog. Use tools_describe then session_call.',{sessionId:str,query:{type:'string',maxLength:128}},['sessionId']),
  tool('tools_describe','Get the input schema of one allowed tool before session_call.',{sessionId:str,name:str}),
  tool('session_list','List sessions attached to this connection. Check for unread messages and assignments before each turn.'),
  tool('session_tools','Discover tools enabled for an attached session.',{sessionId:str}),
  tool('session_call','Call a tool on an attached session using its sessionId. Never mix conversations.',{sessionId:str,name:str,arguments:{type:'object'}}),
];
const workerQuestions = workerCommunicationTools.filter(t=>['agent_ask','agent_clarify','agent_request_input','agent_report_blocker','agent_wait_answer' ].includes(t.name));
const workerTools = [
  ...workerQuestions.map(t=>({...t,inputSchema:{...t.inputSchema,properties:{...t.inputSchema.properties,assignmentId:str},required:[...t.inputSchema.required,'assignmentId']}})),
  tool('worker_next','Get current role, instructions and assignmentId. Use this ID for workspace operations and your final answer.'),
  tool('worker_complete','Return the final answer for the active assignment. Follow the requested format.',{assignmentId:str,answer:{...str,maxLength:64000}}),
];
function available(link:Link) {
  const allowed=tools.filter(t=>linkAllows(link,t.name) && !(link.kind==='worker' && t.name.startsWith('agent_')));
  if(link.kind!=='worker') return allowed;
  return [...workerTools,...allowed.map(t=>!t.name.startsWith('workspace_') ? t : {...t,inputSchema:{...t.inputSchema,
    properties:{...t.inputSchema.properties,assignmentId:str},required:[...t.inputSchema.required,'assignmentId']}})];
}

function requireText(value:unknown,limit=12000) {
  if(typeof value!=='string'||!value.trim()||value.length>limit) throw Error('Invalid or missing text.');
  return value;
}
function safe(value:unknown) {
  return typeof value==='string' ? String(redactSensitiveValue(value)).slice(0,192000) : JSON.stringify(redactSensitiveValue(value)) ?? '';
}

export function installExternalMcp(app:Application, db:Database.Database, deps:Dependencies) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_stable_grants (
      chat TEXT PRIMARY KEY REFERENCES manual_mcp(conversation_id) ON DELETE CASCADE,
      origin TEXT NOT NULL, saved TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS external_gemini_roots (
      chat TEXT PRIMARY KEY REFERENCES manual_mcp(conversation_id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS external_temporary_roots (
      chat TEXT PRIMARY KEY REFERENCES manual_mcp(conversation_id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS external_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL REFERENCES manual_mcp(conversation_id) ON DELETE CASCADE,
      author TEXT NOT NULL, body TEXT NOT NULL, sent INTEGER NOT NULL, delivered INTEGER NOT NULL, operation TEXT NOT NULL,
      UNIQUE(chat,author,operation));
    CREATE TABLE IF NOT EXISTS external_jobs (
      chat TEXT NOT NULL REFERENCES manual_mcp(conversation_id) ON DELETE CASCADE,
      id TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL, result TEXT,
      PRIMARY KEY(chat,id));
    CREATE TABLE IF NOT EXISTS external_activity (
      chat TEXT NOT NULL, id TEXT NOT NULL, after_seq INTEGER, context TEXT,
      PRIMARY KEY(chat,id), FOREIGN KEY(chat,id) REFERENCES external_jobs(chat,id) ON DELETE CASCADE);
    UPDATE external_jobs SET state='interrupted', result='Check workspace before trying again.' WHERE state='running';
  `);
  const runAsset=createAssetRunner(deps.store);
  const live = new Map<string,Live>();
  const running = new Map<string,AbortController>();
  // Keep the lifetime policy when a stopped chat is reopened after a desktop restart.
  const geminiRoots = new Set(db.prepare('SELECT chat FROM external_gemini_roots').pluck().all() as string[]);
  // A client title is not an identity. Pin attachments to the exact desktop-approved OAuth grant.
  function geminiPairing(rootId: string) {
    const state = live.get(rootId);
    if (!geminiRoots.has(rootId) || state?.status !== 'ready') return;
    const grant = state.transport?.authorizationId();
    if (!grant || state.transport?.snapshot().pending) return;
    return createHash('sha256').update(rootId).update('\0').update(grant).digest('hex');
  }
  const temporaryRoots = new Set(db.prepare('SELECT chat FROM external_temporary_roots').pluck().all() as string[]);
  const graceTimers = new Map<string,NodeJS.Timeout>();
  const idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const workerGraceMs = deps.workerGraceMs ?? DEFAULT_WORKER_GRACE_MS;
  const cleanupIntervalMs = deps.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
  const now = deps.now ?? (() => Date.now());
  const createTunnel = deps.createTunnel ?? ((origin:string, onState:(state:TunnelState)=>void) => new QuickTunnel(origin, onState));
  const teams=new McpTeams(deps.manager??(()=>undefined));
  const registry=connectionRegistry(db,deps.fenced);
  const session=registry.get;
  function touch(rootId:string) {
    const state = live.get(rootId);
    if (state) state.lastActivityAt = now();
  }
  function clearGrace(rootId:string) {
    const timer = graceTimers.get(rootId);
    if (timer) {
      clearTimeout(timer);
      graceTimers.delete(rootId);
    }
  }
  function hasPendingWork(rootId:string) {
    if (reads.has(rootId) || running.has(rootId) || assignments.info(rootId)) return true;
    return !!db.prepare("SELECT 1 FROM external_jobs WHERE chat=? AND state IN ('pending','running') LIMIT 1").get(rootId);
  }
  function scheduleGraceStop(rootId:string) {
    clearGrace(rootId);
    const timer = setTimeout(() => {
      graceTimers.delete(rootId);
      if (temporaryRoots.has(rootId) && live.has(rootId) && !hasPendingWork(rootId)) {
        stop(rootId);
      }
    }, workerGraceMs);
    timer.unref();
    graceTimers.set(rootId, timer);
  }
  const missionQuestions=deps.missionQuestions??new WorkerExchange();
  const channels=new Map<string,string>();
  function closeChannel(assignment:string) {
    const token=channels.get(assignment);
    if(token) missionQuestions.close(token);
    channels.delete(assignment);
  }
  const assignments=workerQueue(session,(chat,assignment)=>{
    closeChannel(assignment);
    if(!db.open) return;
    abortReads(chat);
    running.get(chat)?.abort();
    db.prepare("UPDATE external_jobs SET state='cancelled' WHERE chat=? AND state='pending' AND json_extract(args,'$.assignmentId')=?").run(chat,assignment);
  });
  function readContext(link:Link) {
    const state=live.get(link.rootId);
    const auth=state?.transport?.authorizationId();
    const assignment=assignments.info(link.id)?.assignmentId;
    if(!auth || state?.status!=='ready' || (link.kind==='worker' && !assignment)) return undefined;
    return createHash('sha256').update(JSON.stringify([auth,link.rootId,link.id,link.workspaceId,
      link.cwd,link.access,link.kind,link.planId,assignment])).digest('hex');
  }
  function shared(chat:string,name:string,input:Args) {
    const root=session(chat);
    if(root.id!==root.rootId) throw Error('Connection replaced.');
    if(name==='session_list') return registry.links(root.workspaceId).filter(link=>link.rootId===chat).map(link=>({
      sessionId:link.id,title:link.title,kind:link.kind,access:link.access,planId:link.planId,
      unread:!!db.prepare('SELECT 1 FROM external_messages WHERE chat=? AND delivered=0 LIMIT 1').get(link.id),
      assigned:!!assignments.info(link.id),
    }));
    if(name==='session_call'||name==='session_tools'||name==='tools_search'||name==='tools_describe') {
      const link=session(requireText(input.sessionId,100));
      if(link.rootId!==chat||root.workspaceId!==link.workspaceId) throw Error('Session not attached.');
      if(name==='tools_search'||name==='tools_describe') return discover(available(link),input,name==='tools_describe');
      if(name==='session_tools') return available(link);
      const target=requireText(input.name,100);
      if(!available(link).some(t=>t.name===target)||!input.arguments||Array.isArray(input.arguments)||typeof input.arguments!=='object') throw Error('Tool unavailable.');
      return call(link.id,target,input.arguments as Args);
    }
    return call(chat,name,input);
  }
  function forget(chat:string) {
    db.prepare('DELETE FROM external_stable_grants WHERE chat=?').run(chat);
  }
  function stop(chat:string) {
    clearGrace(chat);
    teams.closeRoot(chat);
    const current = live.get(chat);
    for(const target of reads.keys()) {
      try { if(session(target).rootId===chat) { abortReads(target); clearReadState(target); } }
      catch { abortReads(target); clearReadState(target); }
    }
    clearReadState(chat);
    for(const target of current?.allGrants.keys()??[]) revoke(target,current);
    live.delete(chat);
    current?.transport?.close();
    current?.tunnel?.stop();
  }
  const job = (chat:string,id:string) => db.prepare('SELECT id,name,args,state,result FROM external_jobs WHERE chat=? AND id=?').get(chat,id) as Job|undefined;
  function message(chat:string,author:string,body:unknown,operation:unknown) {
    const key = requireText(operation,100);
    const value = redactSensitiveString(requireText(body));
    db.prepare('INSERT OR IGNORE INTO external_messages(chat,author,body,sent,delivered,operation) VALUES(?,?,?,?,?,?)')
      .run(chat,author,value,Date.now(),Number(author!=='user'),key);
    const row = db.prepare('SELECT seq,body FROM external_messages WHERE chat=? AND author=? AND operation=?').get(chat,author,key) as {seq:number;body:string};
    if(row.body!==value) throw Error('Message ID already used.');
    return {seq:row.seq};
  }
  function call(chat:string,name:string,input:Args) {
    const link=session(chat);
    if(!linkAllows(link,name,input)) throw Error('Tool outside the session permissions.');
    if(!POLLING_TOOLS.has(name)) touch(link.rootId);
    const {operationId,...args}=input;
    if(link.kind==='worker') {
      if(workerQuestions.some(t=>t.name===name)) {
        const work=assignments.info(chat);
        if(!work || args.assignmentId!==work.assignmentId) throw Error('Assignment expired.');
        let token=channels.get(work.assignmentId);
        if(!token) {
          token=missionQuestions.open(work.missionId,work.agentInstanceId??chat,link.title,()=>touch(link.rootId),work.taskId);
          channels.set(work.assignmentId,token);
        }
        return missionQuestions.call(token,name,args);
      }
      if(name==='worker_next') return assignments.info(chat)??{state:'waiting'};
      if(name==='worker_complete') {
        if(reads.has(chat)||running.has(chat)||db.prepare("SELECT 1 FROM external_jobs WHERE chat=? AND state='pending'").get(chat)) throw Error('Resolve pending operations first.');
        assignments.end(chat,args.assignmentId,requireText(args.answer,64000));
        if(temporaryRoots.has(link.rootId) && !assignments.info(chat)) scheduleGraceStop(link.rootId);
        return {state:'submitted'};
      }
    }
    if(link.kind==='planning' && (PLANNING_MCP_TOOLS.some(t=>t.name===name) || name==='planning_handoff' || assetTools.some(t=>t.name===name))) {
      if(args.planId!==undefined && args.planId!==link.planId) throw Error('Wrong plan.');
      if(assetTools.some(t=>t.name===name)) delete args.planId;
      else args.planId=link.planId;
    }
    if(name==='chat_send') return message(chat,'agent',args.text,operationId);
    if(name==='chat_history') {
      const after=Number(args.after??0);
      if(!Number.isSafeInteger(after)||after<0) throw Error('Invalid cursor.');
      const rows=db.prepare('SELECT seq,author,body,sent FROM external_messages WHERE chat=? AND seq>? ORDER BY seq LIMIT 20').all(chat,after) as {seq:number}[];
      if(rows.length) db.prepare('UPDATE external_messages SET delivered=1 WHERE chat=? AND seq>? AND seq<=?').run(chat,after,rows.at(-1)!.seq);
      return rows;
    }
    if(name==='task_list') return db.prepare('SELECT id operationId,name,state FROM external_jobs WHERE chat=? ORDER BY rowid DESC LIMIT 50').all(chat);
    const id=requireText(operationId,100);
    if(!/^[\w.-]+$/.test(id)) throw Error('Use an alphanumeric operationId.');
    const previous=job(chat,id);
    const encoded=JSON.stringify(args);
    if(previous) {
      if(name!=='task_status' && (previous.name!==name || previous.args!==encoded)) throw Error('Operation ID conflict.');
      return {operationId:id,state:previous.state,result:previous.result};
    }
    if(!requests.some(t=>t.name===name)) throw Error('Unknown operation.');
    if(actionTools.some(t=>t.name===name)) {
      if(link.kind==='worker') {
        const {assignmentId,...params}=args;
        validateAction(assignments.scope(link,assignmentId,name,params),name,params);
      } else validateAction(link.cwd,name,args);
    }
    if(encoded.length>100000) throw Error('Request too large.');
    if(db.prepare("SELECT 1 FROM external_jobs WHERE chat=? AND state IN ('pending','running') LIMIT 1 OFFSET 9").get(chat))
      throw Error('Operation queue full.');
    const context=readContext(link);
    db.transaction(()=>{
      db.prepare("INSERT INTO external_jobs VALUES(?,?,?,?,'pending',NULL)").run(chat,id,name,encoded);
      db.prepare('INSERT INTO external_activity VALUES(?,?,(SELECT max(seq) FROM external_messages WHERE chat=?),?)')
        .run(chat,id,chat,context??null);
    })();
    const grant=live.get(link.rootId)?.allGrants.get(chat);
    if(context && grant?.context===context && (!grant.editsOnly || readable.has(name) || edits.has(name))) {
      grant.queue.add(id);
      drain(chat);
      return {operationId:id,state:job(chat,id)!.state};
    }
    if(!grant && context && readable.has(name) && live.get(link.rootId)?.readGrants.get(chat)===context && !running.has(chat)) {
      return runRead(chat,job(chat,id)!,context);
    }
    return {operationId:id,state:'pending'};
  }
  async function start(chat:string,regenerate:boolean,recover=false) {
    const root=session(chat);
    const {mode}=root;
    const current=live.get(chat);
    if(current && !regenerate && !(recover && current.status==='error')) return;
    stop(chat);
    if (regenerate) forget(chat);
    const state:Live={allGrants:new Map(),readGrants:new Map(),status:'starting',changed:regenerate,lastActivityAt:now()};
    live.set(chat,state);
    try {
      const endpoint=mode==='remote' && !temporaryRoots.has(chat) ? stableEndpoint(chat) : undefined;
      const grants:GrantStore={
        load() {
          const saved=db.prepare('SELECT saved FROM external_stable_grants WHERE chat=? AND origin=?')
            .pluck().get(chat,endpoint!.origin);
          return typeof saved==='string' ? JSON.parse(saved) : undefined;
        },
        save(value) {
          if(live.get(chat)!==state) throw Error('Session closed.');
          db.prepare('INSERT OR REPLACE INTO external_stable_grants(chat,origin,saved) VALUES (?,?,?)')
            .run(chat,endpoint!.origin,JSON.stringify(value));
        },
      };
      const transport=await openExternalMcp({stable:endpoint ? {...endpoint,grants} : undefined,remote:mode==='remote',advertise:mode==='remote' ? name=>discoveryNames.has(name) : undefined,tools:()=>[...sharedTools,...available(root)],call:async(name,args)=>{
        if(live.get(chat)!==state) throw Error('Session closed.');
        return shared(chat,name,args);
      }});
      if(live.get(chat)!==state) return transport.close();
      state.transport=transport;
      if(mode==='local') {
        state.url=transport.origin;
        state.status='ready';
      } else if(endpoint) {
        transport.setPublicOrigin(endpoint.origin);
        state.url=endpoint.origin;
        state.status='ready';
      } else {
        state.tunnel=createTunnel(transport.origin,update=>{
          if(live.get(chat)!==state) return;
          state.status=update.status;
          state.error=update.error;
          if(!update.url && state.url && (update.status==='error' || update.status==='reconnecting')) {
            transport.setPublicOrigin('');
            state.changed=true;
            state.url=undefined;
          }
          if(update.url && update.status==='ready' && state.url!==update.url) {
            if(state.url) state.changed=true;
            transport.setPublicOrigin(update.url);
            state.url=update.url;
          }
        });
        state.tunnel.start();
      }
    } catch(e) {
      state.status='error';
      state.error=safe(String(e));
      state.transport?.close();
      state.tunnel?.stop();
    }
  }
  async function execute(chat:string, item:Job, signal:AbortSignal) {
    const link=session(chat);
    const args=JSON.parse(item.args);
    if(!linkAllows(link,item.name,args)) throw Error('Tool outside the session permissions.');
    if(item.name.startsWith('agent_')) {
      const context=readContext(link);
      if(!context || !db.prepare('SELECT 1 FROM external_activity WHERE chat=? AND id=? AND context=?').get(chat,item.id,context))
        throw Error('Worker authorization expired.');
      return teams.run(link,context,item.name,args,signal);
    }
    if(link.kind==='worker') {
      const {assignmentId,...params}=args;
      return executeAction(assignments.scope(link,assignmentId,item.name,params),item.name,params,signal);
    }
    return executeWorkspace(link,item,args,signal);
  }

  async function executeWorkspace(link:Link,item:Job,args:Args,signal:AbortSignal) {
    const {cwd,workspaceId,id:chat}=link;
    if(assetTools.some(t=>t.name===item.name)) return runAsset(link,item.name,args,signal);
    switch(item.name) {
      case 'planning_handoff': return deps.handoff(workspaceId,requireText(args.planId,100),randomUUID());
      case 'mission_start': {
        const result=await deps.startOrchestrator({workspaceId,request:requireText(args.request),options:{},idempotencyKey:'external-'+chat+'-'+item.id});
        return {missionId:result.missionId};
      }
      case 'mission_status': {
        const id=requireText(args.missionId,100);
        const mission=db.prepare('SELECT id,status,updated_at FROM missions WHERE workspace_id=? AND id=?').get(workspaceId,id);
        if(!mission) throw Error('Mission unavailable.');
        return {mission,
          tasks:db.prepare('SELECT id,title,status,assigned_role FROM tasks WHERE mission_id=? LIMIT 100').all(id),
          agents:db.prepare('SELECT id,role,status,progress FROM agent_instances WHERE mission_id=? LIMIT 50').all(id)};
      }
      case 'plan_list': return deps.sharedPlanSync
        ? deps.sharedPlanSync.listWorkspacePlans(workspaceId, {
            restrictedPlanId: link.kind === 'planning' ? link.planId : undefined,
          })
        : deps.store.list(workspaceId).map(({id,title})=>({id,title}));
      case 'plan_create': {
        const {id,title}=deps.store.create(workspaceId,{id:randomUUID(),title:requireText(args.title),content:requireText(args.content)});
        return {id,title};
      }
      default:
        if(PLANNING_MCP_TOOLS.some(t=>t.name===item.name)) return executePlanningMcpTool({
          store:deps.store,workspaceId,role:'builder',tool:item.name,args,planId:link.planId,allowWorkspacePlanSwitch:link.kind!=='planning',sharedPlanSync:deps.sharedPlanSync,
        });
        return executeAction(cwd,item.name,args,signal);
    }
  }
  type ReadSlotWaiter = { signal:AbortSignal; resolve:()=>void; reject:(error:unknown)=>void; onAbort:()=>void };
  type ReadLimiterState = { active:number; queue:ReadSlotWaiter[] };
  type ReadFingerprint = { contentHash:string; count:number; bytes:number };
  type ReadHistoryEntry = { context?:string; entries:Map<string,ReadFingerprint> };
  const readLimiters=new Map<string,ReadLimiterState>();
  const readHistory=new Map<string,ReadHistoryEntry>();
  function clearReadState(chat:string) {
    readHistory.delete(chat);
  }
  async function acquireReadSlot(chat:string, signal:AbortSignal): Promise<()=>void> {
    signal.throwIfAborted();
    let state=readLimiters.get(chat);
    if(!state) {
      state={active:0, queue:[]};
      readLimiters.set(chat,state);
    }
    if(state.active<MAX_CONCURRENT_WORKSPACE_READS) {
      state.active++;
    } else {
      await new Promise<void>((resolve,reject)=>{
        const waiter:ReadSlotWaiter={
          signal, resolve, reject,
          onAbort:()=>{
            const idx=state!.queue.indexOf(waiter);
            if(idx>=0) state!.queue.splice(idx,1);
            if(!state!.active && !state!.queue.length) readLimiters.delete(chat);
            reject(signal.reason ?? new Error('Read cancelled.'));
          },
        };
        signal.addEventListener('abort',waiter.onAbort,{once:true});
        state!.queue.push(waiter);
      });
    }
    let released=false;
    return ()=>{
      if(released) return;
      released=true;
      const current=readLimiters.get(chat);
      if(!current) return;
      current.active=Math.max(0,current.active-1);
      while(current.active<MAX_CONCURRENT_WORKSPACE_READS && current.queue.length) {
        const next=current.queue.shift()!;
        next.signal.removeEventListener('abort',next.onAbort);
        if(next.signal.aborted) {
          next.reject(next.signal.reason ?? new Error('Read cancelled.'));
          continue;
        }
        current.active++;
        next.resolve();
      }
      if(!current.active && !current.queue.length) readLimiters.delete(chat);
    };
  }
  function noteReadResult(chat:string, context:string|undefined, name:string, args:Args, serialized:string): string|undefined {
    const bytes=Buffer.byteLength(serialized,'utf8');
    const contentHash=createHash('sha256').update(serialized).digest('hex');
    const key=readRequestKey(name,args);
    let bucket=readHistory.get(chat);
    if(!bucket || bucket.context!==context) {
      bucket={context, entries:new Map()};
      // Planning agent IDs can change each turn. Bound idle histories even without a detach event.
      if (readHistory.size >= 256) {
        const oldest = readHistory.keys().next().value;
        if (oldest !== undefined) readHistory.delete(oldest);
      }
      readHistory.set(chat,bucket);
    }
    const previous=bucket.entries.get(key);
    bucket.entries.delete(key);
    const sameContent=previous?.contentHash===contentHash;
    const count=sameContent ? previous.count+1 : 1;
    bucket.entries.set(key,{contentHash,count,bytes});
    while(bucket.entries.size>MAX_READ_FINGERPRINTS_PER_CHAT) {
      const oldest=bucket.entries.keys().next().value;
      if(oldest===undefined) break;
      bucket.entries.delete(oldest);
    }
    if(count>=2 && bytes>=LARGE_READ_THRESHOLD_BYTES) {
      return duplicateReadHint(name,count,bytes);
    }
    return undefined;
  }
  const reads=new Map<string,Set<AbortController>>();
  function abortReads(chat:string) {
    for(const controller of reads.get(chat)??[]) controller.abort();
  }
  async function runRead(chat:string,item:Job,context:string) {
    const active=reads.get(chat)??new Set<AbortController>();
    const controller=new AbortController();
    db.prepare("UPDATE external_jobs SET state='running' WHERE chat=? AND id=?").run(chat,item.id);
    active.add(controller);
    reads.set(chat,active);
    const parsedArgs=JSON.parse(item.args) as Args;
    const workspaceRead=isWorkspaceRead(item.name,parsedArgs);
    let releaseSlot:(()=>void)|undefined;
    let state='completed', result:string;
    try {
      if(context!==readContext(session(chat))) throw Error('Read authorization expired.');
      if(workspaceRead) releaseSlot=await acquireReadSlot(chat,controller.signal);
      if(controller.signal.aborted || context!==readContext(session(chat))) throw Error('Read authorization expired.');
      const rawValue=await execute(chat,item,controller.signal);
      if(controller.signal.aborted || context!==readContext(session(chat))) throw Error('Read authorization expired.');
      const rawSerialized=safe(rawValue);
      const hint=workspaceRead ? noteReadResult(chat,context,item.name,parsedArgs,rawSerialized) : undefined;
      result=hint ? safe(attachReadHint(rawValue,hint)) : rawSerialized;
    } catch(error) {
      state=controller.signal.aborted?'cancelled':'failed';
      result=safe(String(error));
    } finally {
      releaseSlot?.();
      active.delete(controller);
      if(!active.size) { reads.delete(chat); queueMicrotask(()=>drain(chat)); }
      try { touch(session(chat).rootId); } catch {}
    }
    if(db.open) db.prepare('UPDATE external_jobs SET state=?,result=? WHERE chat=? AND id=?').run(state,result,chat,item.id);
    return {operationId:item.id,state,result};
  }
  function revoke(chat:string,state:Live|undefined) {
    if(state?.allGrants.delete(chat)) running.get(chat)?.abort();
    state?.readGrants.delete(chat);
    clearReadState(chat);
    abortReads(chat);
  }

  function allowAll(chat:string,body:Args) {
    const link=session(chat);
    const state=live.get(link.rootId);
    const context=readContext(link);
    if(!context || body.context!==context || !state?.transport?.snapshot().connected ||
        link.access==='read' || running.has(chat) || reads.has(chat))
      throw Error('Connection changed or busy. Refresh and retry.');
    const ids=body.ids;
    const editsOnly=body.action==='allowEdits';
    if(!Array.isArray(ids) || ids.length>10 || new Set(ids).size!==ids.length)
      throw Error('Invalid operation selection.');
    const queue=new Set<string>();
    // Only approve the exact displayed requests, in their original submission order.
    const pending=db.prepare(`SELECT j.id FROM external_jobs j JOIN external_activity a USING(chat,id)
      WHERE j.chat=? AND j.state='pending' AND a.context=? ORDER BY j.rowid`).pluck().all(chat,context) as string[];
    for(const id of pending) {
      if(!ids.includes(id)) continue;
      const item=job(chat,id)!;
      if(!linkAllows(link,item.name,JSON.parse(item.args))) throw Error('Operation outside session scope.');
      queue.add(id);
    }
    if(queue.size!==ids.length) throw Error('Request changed. Refresh and retry.');
    if(editsOnly) {
      for(const id of queue) {
        const {name}=job(chat,id)!;
        if(!readable.has(name) && !edits.has(name)) queue.delete(id);
      }
    }
    state.allGrants.set(chat,{context,queue,editsOnly});
    state.readGrants.set(chat,context);
    drain(chat);
  }

  function drain(chat:string) {
    if(!db.open || running.has(chat) || reads.has(chat)) return;
    let link:Link;
    try { link=session(chat); } catch { return; }
    const state=live.get(link.rootId);
    const grant=state?.allGrants.get(chat);
    if(!grant) return;
    if(grant.context!==readContext(link) || !state?.transport?.snapshot().connected) {
      revoke(chat,state);
      return;
    }
    for(const id of grant.queue) {
      grant.queue.delete(id);
      const item=job(chat,id);
      if(item?.state!=='pending') continue;
      if(!db.prepare('SELECT 1 FROM external_activity WHERE chat=? AND id=? AND context=?').get(chat,id,grant.context)) continue;
      decide(chat,id,true);
      break;
    }
  }

  function allowReads(chat:string,body:Args) {
    const link=session(chat);
    const state=live.get(link.rootId);
    const context=readContext(link);
    const {ids}=body;
    if(!context || body.context!==context || !state?.transport?.snapshot().connected || running.has(chat))
      throw Error('Connection changed or busy. Refresh and retry.');
    if(!Array.isArray(ids) || ids.length>10 || new Set(ids).size!==ids.length ||
      typeof body.session!=='boolean' || (!ids.length && !body.session)) throw Error('Invalid read selection.');
    // Validate the entire displayed selection before granting anything.
    const selected=ids.map(id=>{
      const item=job(chat,requireText(id,100));
      if(item?.state!=='pending' || !readable.has(item.name) || !linkAllows(link,item.name) ||
        !db.prepare('SELECT 1 FROM external_activity WHERE chat=? AND id=? AND context=?').get(chat,id,context))
        throw Error('Read request changed. Refresh and retry.');
      return item;
    });
    if(body.session) {
      state.allGrants.delete(chat);
      state.readGrants.set(chat,context);
    }
    return Promise.all(selected.map(item=>runRead(chat,item,context)));
  }
  function decide(chat:string,id:string,allow:boolean) {
    const item=job(chat,id);
    if(item?.state!=='pending') throw Error('Request no longer pending.');
    if(allow && (running.has(chat)||reads.has(chat))) throw Error('Wait for the current operation to finish.');
    db.prepare('UPDATE external_jobs SET state=? WHERE chat=? AND id=?').run(allow?'running':'denied',chat,id);
    if(!allow) return;
    const controller=new AbortController();
    running.set(chat,controller);
    const finish=(state:string,result:unknown)=>{
      if(!db.open) return;
      db.prepare("UPDATE external_jobs SET state=?,result=? WHERE chat=? AND id=? AND state='running'")
        .run(state,safe(result),chat,id);
    };
    void execute(chat,item,controller.signal)
      .then(value=>finish('completed',value),error=>finish(controller.signal.aborted?'cancelled':'failed',String(error)))
      .finally(()=>{
        running.delete(chat);
        drain(chat);
        try { touch(session(chat).rootId); } catch {}
      });
  }
  function missionQuestionsFor(chat:string) {
    const token=channels.get(assignments.info(chat)?.assignmentId??'');
    return token ? missionQuestions.pendingFor(token).filter(q=>q.kind==='user') : [];
  }
  function snapshot(chat:string) {
    const link=session(chat);
    const state=live.get(link.rootId);
    const context=readContext(link);
    return {
      managedTeam:teams.hasTeam(chat,context),
      workerQuestions:link.kind==='worker'
        ? missionQuestionsFor(chat) : teams.pending(chat,context),
      readContext:context,
      allSession:!!context && state?.allGrants.get(chat)?.context===context && !state.allGrants.get(chat)?.editsOnly,
      editSession:!!context && state?.allGrants.get(chat)?.context===context && !!state.allGrants.get(chat)?.editsOnly,
      readSession:!!context && state?.readGrants.get(chat)===context,
      workspaceId:link.workspaceId,planId:link.planId,
      kind:link.kind,rootId:link.rootId,webProvider:geminiRoots.has(link.rootId)?'gemini':undefined,temporary:temporaryRoots.has(link.rootId),assignment:assignments.info(chat),
      access:session(chat).access, status:state?.status??'stopped', error:state?.error, changed:state?.changed,
      stable:link.rootId===process.env.ATRIS_MCP_ROOT && link.mode==='remote' && !temporaryRoots.has(link.rootId),
      url:state?.url ? state.url+'/mcp':undefined, ...state?.transport?.snapshot(),
      messages:db.prepare('SELECT * FROM (SELECT seq,author,body,sent,delivered FROM external_messages WHERE chat=? ORDER BY seq DESC LIMIT 100) ORDER BY seq').all(chat),
      jobs:db.prepare(`SELECT j.id,name,state,json_extract(args,'$.path') path,a.after_seq afterSeq,
        args,substr(result,1,4000) result,
        a.context=? AS currentContext FROM external_jobs j LEFT JOIN external_activity a USING(chat,id)
        WHERE j.chat=? ORDER BY state='pending' DESC,state='running' DESC,j.rowid DESC LIMIT 30`)
        .all(context??null,chat).map(row=>{
          const {currentContext,args,...item}=row as Job & {currentContext:number};
          const safeArgs=item.name==='asset_import' ? safe({...JSON.parse(args),data:'[binary]'}) : args?safe(args):args;
          return {...item,currentContext:!!currentContext,args:item.state==='pending'?safeArgs:safeArgs?.slice(0,1200),readEligible:!!currentContext && readable.has(item.name)};
        }),
    };
  }
  function summary(link:Link) {
    const state=live.get(link.rootId);
    const auth=state?.transport?.snapshot();
    const {cwd,...safeLink}=link;
    return {...safeLink,stable:link.rootId===process.env.ATRIS_MCP_ROOT && link.mode==='remote' && !temporaryRoots.has(link.rootId),webProvider:geminiRoots.has(link.rootId)?'gemini':undefined,
      pairingKey:link.rootId===link.id ? geminiPairing(link.rootId) : undefined,temporary:temporaryRoots.has(link.rootId),client:auth?.client,lastSeen:auth?.lastSeen,status:state?.status??'stopped',
      connected:state?.status==='ready' && !!auth?.connected,assigned:!!assignments.info(link.id),
      pending:!!auth?.pending||!!db.prepare("SELECT 1 FROM external_jobs WHERE chat=? AND state='pending'").get(link.id)};
  }
  app.get('/api/mcp/connections',(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    const links=registry.links(String(req.query.workspaceId||''));
    // Restore only after the authenticated desktop opens this workspace.
    const root=links.find(l=>l.id===process.env.ATRIS_MCP_ROOT && l.id===l.rootId && l.mode==='remote');
    if(root && !live.has(root.id) && !temporaryRoots.has(root.id) &&
        db.prepare('SELECT 1 FROM external_stable_grants WHERE chat=? AND origin=?').get(root.id,process.env.ATRIS_MCP_ORIGIN??'')) {
      void start(root.id,false).catch(()=>{});
    }
    res.json(links.map(summary));
  });
  app.post('/api/mcp/connections',async(req,res)=>{
    try {
      const body=req.body;
      if(!body || typeof body!=='object' || Array.isArray(body)) throw Error('Invalid request.');
      const temporary=body.temporary;
      const gemini = body.webProvider === 'gemini';
      if (body.webProvider !== undefined && !gemini) throw Error('Invalid web provider.');
      if(temporary!==undefined && typeof temporary!=='boolean') throw Error('Invalid temporary flag.');
      if(temporary===true) {
        if(body.rootId!==undefined) throw Error('Temporary connections must be dedicated roots.');
        if(body.mode!=='remote') throw Error('Temporary connections must be remote.');
      }
      if (gemini && (temporary || body.mode !== 'remote')) throw Error('Gemini requires a regular remote connection.');
      if (body.rootId !== undefined && (gemini || (typeof body.rootId === 'string' && geminiRoots.has(body.rootId)))) {
        if (typeof body.rootId !== 'string' || typeof body.pairingKey !== 'string' || !body.pairingKey ||
            geminiPairing(body.rootId) !== body.pairingKey) {
          return void res.status(409).json({error:'Gemini pairing changed. Select the connection again.'});
        }
      }
      if(typeof body.rootId==='string' && temporaryRoots.has(body.rootId)) {
        throw Error('Cannot attach to a temporary connection.');
      }
      if(body.kind==='planning') deps.store.get(requireText(body.workspaceId),requireText(body.planId));
      const link=db.transaction(() => {
        const created=registry.create(body);
        if (body.initialMessage !== undefined) {
          if (created.kind !== 'manual' && created.kind !== 'orchestrator' && created.kind !== 'planning') throw Error('Chat session required.');
          message(created.id, 'user', body.initialMessage, 'initial-' + created.id);
        }
        if (gemini && !body.rootId) db.prepare('INSERT INTO external_gemini_roots(chat) VALUES (?)').run(created.id);
        if(temporary===true) db.prepare('INSERT INTO external_temporary_roots(chat) VALUES (?)').run(created.rootId);
        return created;
      })();
      if (gemini && !body.rootId) geminiRoots.add(link.id);
      if(temporary===true) temporaryRoots.add(link.rootId);
      await start(link.rootId,false);
      res.status(201).json(summary(link));
    } catch { res.status(400).json({error:'Check the workspace, plan and selected connection.'}); }
  });
  // This management surface is mounted behind the normal desktop auth/entitlement gates.
  const path='/api/manual/conversations/:id/mcp';
  app.route(path).get(handle).post(handle);
  installWorkerTeamRoutes(app,path,req=>{
    const link=session(String(req.params.id));
    if(link.kind==='worker'||link.access!=='delegate') throw Error('Delegation unavailable.');
    return teams.desktopTeam(link.id,readContext(link));
  });
  async function handle(req:import('express').Request,res:import('express').Response) {
    res.setHeader('Cache-Control','no-store');
    try {
      const chat=String(req.params.id);
      const {rootId}=session(chat);
      if(req.method==='POST') {
        const {action,id,allow,text}=req.body;
        switch(action) {
          case 'start': case 'regenerate': await start(rootId,action==='regenerate',true); break;
          case 'stop': stop(rootId); forget(rootId); break;
          case 'allowEdits': case 'allowAll': touch(rootId); allowAll(chat,req.body); break;
          case 'allowReads': touch(rootId); await allowReads(chat,req.body); break;
          case 'revokeReads':
            revoke(chat,live.get(rootId));
            break;
          case 'answerWorker':
            touch(rootId);
            if(session(chat).kind==='worker') {
              const work=assignments.info(chat);
              if(!work || !missionQuestionsFor(chat).some(q=>q.questionId===id)) throw Error('Question expired.');
              await missionQuestions.answer(work.missionId,requireText(id),req.body.answers,true);
            } else await teams.answer(chat,readContext(session(chat)),requireText(id),req.body.answers);
            break;
          case 'detach':
            if(chat===rootId) throw Error('This is the main connection.');
            revoke(chat,live.get(rootId));
            teams.close(chat);
            db.prepare('UPDATE external_scopes SET root=NULL WHERE chat=?').run(chat);
            break;
          case 'cancelWorker': touch(rootId); assignments.end(chat,id); break;
          case 'pair':
            touch(rootId);
            if(!live.get(rootId)?.transport?.decide(requireText(id),allow===true)) throw Error('Connection request expired.');
            break;
          case 'send': touch(rootId); message(chat,'user',text,id); break;
          case 'decide': touch(rootId); decide(chat,requireText(id),allow===true); break;
          case 'cancel':
            touch(rootId);
            if(job(chat,requireText(id))?.state!=='running') throw Error('Task no longer running.');
            running.get(chat)?.abort();
            break;
          default: throw Error('Unknown request.');
        }
      }
      res.json(snapshot(chat));
    } catch(e) { res.status(400).json({error:safe(e instanceof Error?e.message:e)}); }
  }
  const cleanup=setInterval(()=>{
    teams.check(chat=>readContext(session(chat)));
    for(const chat of new Set([...live.keys(),...running.keys(),...assignments.ids()])) {
      try { session(chat); }
      catch { stop(chat); running.get(chat)?.abort(); assignments.abort(chat); temporaryRoots.delete(chat); geminiRoots.delete(chat); }
    }
    for(const state of live.values()) {
      if(!state.transport?.snapshot().connected) {
        for(const chat of state.allGrants.keys()) revoke(chat,state);
      }
    }
    const cutoff = now() - idleTimeoutMs;
    for(const [rootId, state] of [...live.entries()]) {
      if(temporaryRoots.has(rootId) && state.lastActivityAt <= cutoff && !hasPendingWork(rootId)) {
        stop(rootId);
      }
    }
  },cleanupIntervalMs);
  cleanup.unref();
  return {
    planningOperations: {
      tools: requests.filter(tool => !tool.name.startsWith('agent_')),
      async execute(scope: {agentId:string; workspaceId:string; cwd:string; planId:string; readOnly:boolean;
        autoEdit:boolean; signal:AbortSignal; approve:(tool:string,args:Args)=>Promise<void>}, name:string, args:Args) {
        if (!this.tools.some(tool=>tool.name===name)) throw Error('Unknown planning operation.');
        if (args.workspaceId !== undefined || args.cwd !== undefined || (args.planId !== undefined && args.planId !== scope.planId))
          throw Error('Tool outside the current planning context.');
        const link:Link={id:scope.agentId,rootId:scope.agentId,title:'Planning',kind:'planning',mode:'local',
          access:'delegate',workspaceId:scope.workspaceId,planId:scope.planId,cwd:scope.cwd};
        if (name==='planning_handoff') args={planId:scope.planId};
        const read=readable.has(name) || name==='asset_read' || name==='workspace_git_diff' ||
          (name==='workspace_git' && !isGitMutating(args));
        if (scope.readOnly && !read) throw Error('Read-only planning turn.');
        if (actionTools.some(t=>t.name===name)) validateAction(link.cwd,name,args);
        scope.signal.throwIfAborted();
        if (!read && !(scope.autoEdit && edits.has(name))) await scope.approve(name,args);
        scope.signal.throwIfAborted();
        const workspaceRead=isWorkspaceRead(name,args);
        let releaseSlot:(()=>void)|undefined;
        try {
          if(workspaceRead) releaseSlot=await acquireReadSlot(scope.agentId,scope.signal);
          scope.signal.throwIfAborted();
          const rawValue=await executeWorkspace(link,{id:randomUUID(),name,args:'',state:'running',result:null},args,scope.signal);
          scope.signal.throwIfAborted();
          if(workspaceRead) {
            const hint=noteReadResult(scope.agentId,scope.planId,name,args,safe(rawValue));
            if(hint) return attachReadHint(rawValue,hint);
          }
          return rawValue;
        } finally {
          releaseSlot?.();
        }
      },
    },
    dispatch(work:Parameters<typeof assignments.dispatch>[0]) {
      const link=session(work.linkId);
      if(temporaryRoots.has(link.rootId)) {
        clearGrace(link.rootId);
        touch(link.rootId);
      }
      return assignments.dispatch(work);
    },
    validateRoles:registry.validateRoles,
    disconnectAll(){
      db.prepare('DELETE FROM external_stable_grants').run();
      for(const chat of live.keys()) stop(chat);
      for(const chat of assignments.ids()) assignments.abort(chat);
    }, close(){
    for(const timer of graceTimers.values()) clearTimeout(timer);
    graceTimers.clear();
    for(const chat of assignments.ids()) assignments.abort(chat);
    clearInterval(cleanup);
    for(const chat of live.keys()) stop(chat);
    for(const controller of running.values()) controller.abort();
    readHistory.clear();
  }};
}

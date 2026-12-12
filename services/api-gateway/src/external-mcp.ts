import { connectionRegistry, linkAllows, workerQueue, type Link } from './mcp-links';
import type { Application } from 'express';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { redactSensitiveString, redactSensitiveValue } from '@atris-agent-code/event-bus';
import type { PlanningStore } from './planning-store';
import { PLANNING_MCP_TOOLS, executePlanningMcpTool } from './planning-mcp-tools';
import { openExternalMcp } from './external-mcp-transport';
import { QuickTunnel } from './quick-tunnel';
import { actionTools, executeAction, validateAction } from './external-mcp-actions';

type Args = Record<string, unknown>;
type Dependencies = {
  store: PlanningStore;
  fenced(id:string): boolean;
  handoff(workspaceId:string,planId:string,id:string):Promise<unknown>;
  startOrchestrator(input:{workspaceId:string;request:string;options:Args;idempotencyKey:string}):Promise<{missionId:string}>;
};
type Job = { id:string; name:string; args:string; state:string; result:string|null };
type Live = {
  transport?: Awaited<ReturnType<typeof openExternalMcp>>;
  tunnel?: QuickTunnel;
  status:string; url?:string; error?:string; changed?:boolean;
};
const str = {type:'string',minLength:1,maxLength:12000};
const tool = (name:string, description:string, properties:Args={}, required=Object.keys(properties)) =>
  ({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}});
const requests = [
  ...actionTools, ...PLANNING_MCP_TOOLS,
  tool('plan_list','List plans in the connected workspace'),
  tool('plan_create','Create a planning document',{title:str,content:str}),
  tool('planning_handoff','Snapshot a plan and start an orchestrator mission with the default team',{planId:str}),
  tool('mission_start','Delegate a request to the local orchestrator using the default team',{request:str}),
  tool('mission_status','Check a mission in the connected workspace',{missionId:str}),
];
const tools = [
  tool('chat_history','Read shared messages in order. Pass the last seq as after. Check during work for new instructions.',{after:{type:'integer',minimum:0}},[]),
  tool('chat_send','Post progress or an answer to the shared conversation. Reuse operationId on retries.',{text:str,operationId:str}),
  tool('task_status','Check a previously requested operation for approval, completion and results.',{operationId:str}),
  tool('task_list','Resume after reconnection. List recent operations and states.'),
  ...requests.map(({name,description,inputSchema:s}) => ({
    name,description:description+' Requires desktop approval. Supply a unique operationId, reuse on retry and poll task_status.',
    inputSchema:{...s, properties:{...s.properties,operationId:{type:'string',maxLength:100}},required:[...('required' in s ? s.required || [] : []),'operationId']},
  })),
];
const sharedTools = [
  tool('session_list','List sessions attached to this connection. Check for unread messages and assignments before each turn.'),
  tool('session_tools','Discover tools enabled for an attached session.',{sessionId:str}),
  tool('session_call','Call a tool on an attached session using its sessionId. Never mix conversations.',{sessionId:str,name:str,arguments:{type:'object'}}),
];
const workerTools = [
  tool('worker_next','Get current role, instructions and assignmentId. Use this ID for workspace operations and your final answer.'),
  tool('worker_complete','Return the final answer for the active assignment. Follow the requested format.',{assignmentId:str,answer:{...str,maxLength:64000}}),
];
function available(link:Link) {
  const allowed=tools.filter(t=>linkAllows(link,t.name));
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
    CREATE TABLE IF NOT EXISTS external_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL REFERENCES manual_mcp(conversation_id) ON DELETE CASCADE,
      author TEXT NOT NULL, body TEXT NOT NULL, sent INTEGER NOT NULL, delivered INTEGER NOT NULL, operation TEXT NOT NULL,
      UNIQUE(chat,author,operation));
    CREATE TABLE IF NOT EXISTS external_jobs (
      chat TEXT NOT NULL REFERENCES manual_mcp(conversation_id) ON DELETE CASCADE,
      id TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL, result TEXT,
      PRIMARY KEY(chat,id));
    UPDATE external_jobs SET state='interrupted', result='Check workspace before trying again.' WHERE state='running';
  `);
  const live = new Map<string,Live>();
  const running = new Map<string,AbortController>();
  const registry=connectionRegistry(db,deps.fenced);
  const session=registry.get;
  const assignments=workerQueue(session,(chat,assignment)=>{
    if(!db.open) return;
    running.get(chat)?.abort();
    db.prepare("UPDATE external_jobs SET state='cancelled' WHERE chat=? AND state='pending' AND json_extract(args,'$.assignmentId')=?").run(chat,assignment);
  });
  function shared(chat:string,name:string,input:Args) {
    const root=session(chat);
    if(root.id!==root.rootId) throw Error('Connection replaced.');
    if(name==='session_list') return registry.links(root.workspaceId).filter(link=>link.rootId===chat).map(link=>({
      sessionId:link.id,title:link.title,kind:link.kind,access:link.access,planId:link.planId,
      unread:!!db.prepare('SELECT 1 FROM external_messages WHERE chat=? AND delivered=0 LIMIT 1').get(link.id),
      assigned:!!assignments.info(link.id),
    }));
    if(name==='session_call'||name==='session_tools') {
      const link=session(requireText(input.sessionId,100));
      if(link.rootId!==chat||root.workspaceId!==link.workspaceId) throw Error('Session not attached.');
      if(name==='session_tools') return available(link);
      const target=requireText(input.name,100);
      if(!available(link).some(t=>t.name===target)||!input.arguments||Array.isArray(input.arguments)||typeof input.arguments!=='object') throw Error('Tool unavailable.');
      return call(link.id,target,input.arguments as Args);
    }
    return call(chat,name,input);
  }
  function stop(chat:string) {
    const current = live.get(chat);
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
    if(!linkAllows(link,name)) throw Error('Tool outside the session permissions.');
    const {operationId,...args}=input;
    if(link.kind==='worker') {
      if(name==='worker_next') return assignments.info(chat)??{state:'waiting'};
      if(name==='worker_complete') {
        if(running.has(chat)||db.prepare("SELECT 1 FROM external_jobs WHERE chat=? AND state='pending'").get(chat)) throw Error('Resolve pending operations first.');
        assignments.end(chat,args.assignmentId,requireText(args.answer,64000));
        return {state:'submitted'};
      }
    }
    if(link.kind==='planning' && PLANNING_MCP_TOOLS.some(t=>t.name===name)) {
      if(args.planId!==undefined && args.planId!==link.planId) throw Error('Wrong plan.');
      args.planId=link.planId;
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
        validateAction(assignments.scope(link,assignmentId,name),name,params);
      } else validateAction(link.cwd,name,args);
    }
    if(encoded.length>100000) throw Error('Request too large.');
    if(db.prepare("SELECT 1 FROM external_jobs WHERE chat=? AND state='pending' LIMIT 1 OFFSET 9").get(chat)) throw Error('Approval queue full.');
    db.prepare("INSERT INTO external_jobs VALUES(?,?,?,?,'pending',NULL)").run(chat,id,name,encoded);
    return {operationId:id,state:'pending'};
  }
  async function start(chat:string,regenerate:boolean) {
    const root=session(chat);
    const {mode}=root;
    if(live.has(chat)&&!regenerate) return;
    stop(chat);
    const state:Live={status:'starting',changed:regenerate};
    live.set(chat,state);
    try {
      const transport=await openExternalMcp({remote:mode==='remote',tools:()=>[...sharedTools,...available(root)],call:async(name,args)=>{
        if(live.get(chat)!==state) throw Error('Session closed.');
        return shared(chat,name,args);
      }});
      if(live.get(chat)!==state) return transport.close();
      state.transport=transport;
      if(mode==='local') {
        state.url=transport.origin;
        state.status='ready';
      } else {
        state.tunnel=new QuickTunnel(transport.origin,update=>{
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
    const {cwd,workspaceId}=link;
    if(!linkAllows(link,item.name)) throw Error('Tool outside the session permissions.');
    const args=JSON.parse(item.args);
    if(link.kind==='worker') {
      const {assignmentId,...params}=args;
      return executeAction(assignments.scope(link,assignmentId,item.name),item.name,params,signal);
    }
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
      case 'plan_list': return deps.store.list(workspaceId).map(({id,title})=>({id,title}));
      case 'plan_create': {
        const {id,title}=deps.store.create(workspaceId,{id:randomUUID(),title:requireText(args.title),content:requireText(args.content)});
        return {id,title};
      }
      default:
        if(PLANNING_MCP_TOOLS.some(t=>t.name===item.name)) return executePlanningMcpTool({
          store:deps.store,workspaceId,role:'builder',tool:item.name,args,planId:link.planId,allowWorkspacePlanSwitch:link.kind!=='planning',
        });
        return executeAction(cwd,item.name,args,signal);
    }
  }
  function decide(chat:string,id:string,allow:boolean) {
    const item=job(chat,id);
    if(item?.state!=='pending') throw Error('Request no longer pending.');
    if(allow && running.has(chat)) throw Error('Wait for the current operation to finish.');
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
      .finally(()=>running.delete(chat));
  }
  function snapshot(chat:string) {
    const link=session(chat);
    const state=live.get(link.rootId);
    return {
      kind:link.kind,rootId:link.rootId,assignment:assignments.info(chat),
      access:session(chat).access, status:state?.status??'stopped', error:state?.error, changed:state?.changed,
      url:state?.url ? state.url+'/mcp':undefined, ...state?.transport?.snapshot(),
      messages:db.prepare('SELECT * FROM (SELECT seq,author,body,sent,delivered FROM external_messages WHERE chat=? ORDER BY seq DESC LIMIT 100) ORDER BY seq').all(chat),
      jobs:db.prepare("SELECT id,name,state,json_extract(args,'$.path') path,CASE WHEN state='pending' THEN args END args,substr(result,1,600) result FROM external_jobs WHERE chat=? ORDER BY state='pending' DESC, state='running' DESC, rowid DESC LIMIT 30").all(chat),
    };
  }
  function summary(link:Link) {
    const state=live.get(link.rootId);
    const auth=state?.transport?.snapshot();
    const {cwd,...safeLink}=link;
    return {...safeLink,client:auth?.client,lastSeen:auth?.lastSeen,status:state?.status??'stopped',
      connected:state?.status==='ready' && !!auth?.connected,assigned:!!assignments.info(link.id),
      pending:!!auth?.pending||!!db.prepare("SELECT 1 FROM external_jobs WHERE chat=? AND state='pending'").get(link.id)};
  }
  app.get('/api/mcp/connections',(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.json(registry.links(String(req.query.workspaceId||'')).map(summary));
  });
  app.post('/api/mcp/connections',async(req,res)=>{
    try {
      const body=req.body;
      if(body.kind==='planning') deps.store.get(requireText(body.workspaceId),requireText(body.planId));
      const link=registry.create(body);
      await start(link.rootId,false);
      res.status(201).json(summary(link));
    } catch { res.status(400).json({error:'Check the workspace, plan and selected connection.'}); }
  });
  // This management surface is mounted behind the normal desktop auth/entitlement gates.
  const path='/api/manual/conversations/:id/mcp';
  app.route(path).get(handle).post(handle);
  async function handle(req:import('express').Request,res:import('express').Response) {
    res.setHeader('Cache-Control','no-store');
    try {
      const chat=String(req.params.id);
      const {rootId}=session(chat);
      if(req.method==='POST') {
        const {action,id,allow,text}=req.body;
        switch(action) {
          case 'start': case 'regenerate': await start(rootId,action==='regenerate'); break;
          case 'stop': stop(rootId); break;
          case 'detach':
            if(chat===rootId) throw Error('This is the main connection.');
            db.prepare('UPDATE external_scopes SET root=NULL WHERE chat=?').run(chat);
            break;
          case 'cancelWorker': assignments.end(chat,id); break;
          case 'pair':
            if(!live.get(rootId)?.transport?.decide(requireText(id),allow===true)) throw Error('Connection request expired.');
            break;
          case 'send': message(chat,'user',text,id); break;
          case 'decide': decide(chat,requireText(id),allow===true); break;
          case 'cancel':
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
    for(const chat of new Set([...live.keys(),...running.keys(),...assignments.ids()])) {
      try { session(chat); }
      catch { stop(chat); running.get(chat)?.abort(); assignments.abort(chat); }
    }
  },1000);
  cleanup.unref();
  return {dispatch:assignments.dispatch,validateRoles:registry.validateRoles,
    disconnectAll(){
      for(const chat of live.keys()) stop(chat);
      for(const chat of assignments.ids()) assignments.abort(chat);
    }, close(){
    for(const chat of assignments.ids()) assignments.abort(chat);
    clearInterval(cleanup);
    for(const chat of live.keys()) stop(chat);
    for(const controller of running.values()) controller.abort();
  }};
}

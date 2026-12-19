import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkerExchange } from './worker-exchange';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { installManualConversations } from './manual-conversations';
import { installExternalMcp } from './external-mcp';
import { PlanningStore } from './planning-store';

test('manual MCP: approval, exactly-once retries, scoped mission, rotation, durable inbox and deletion',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'atris-mcp-'));
  const db=new Database(':memory:');
  db.exec('CREATE TABLE workspaces(id TEXT PRIMARY KEY, path TEXT NOT NULL)');
  db.prepare('INSERT INTO workspaces VALUES(?,?)').run('project',dir);
  const app=express();
  app.use(express.json());
  const manual=installManualConversations(app,db,{} as never,dir);
  let launched=0;
  const missionQuestions=new WorkerExchange();
  const external=installExternalMcp(app,db,{missionQuestions,
    store:new PlanningStore(()=>({id:'project',path:dir})),fenced:()=>false,
    async handoff(workspaceId,planId) {assert.equal(workspaceId,'project');return {planId,missionId:'handoff'};},
    async startOrchestrator(input) {assert.equal(input.workspaceId,'project'); launched++;return {missionId:'mission'};}
  });
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>{external.close();server.close();db.close();rmSync(dir,{recursive:true,force:true});});
  await once(server,'listening');
  const addr=server.address();
  assert(addr && typeof addr==='object');
  const base='http://127.0.0.1:'+addr.port+'/api/manual/conversations';
  const id=randomUUID();
  const ops=external.planningOperations;
  const approvals:string[]=[];
  const turn={agentId:'planning-test',workspaceId:'project',planId:'p',cwd:dir,autoEdit:false,readOnly:true,
    signal:new AbortController().signal,approve:async(name:string)=>{approvals.push(name);}};
  for (const name of ['workspace_write_file','workspace_run_command','asset_import','plan_patch','planning_handoff','mission_start']) {
    assert(ops.tools.some(tool=>tool.name===name));
    await assert.rejects(ops.execute(turn,name,{}),/Read-only/);
  }
  await assert.rejects(ops.execute(turn,'plan_read',{planId:'other'}),/outside/);
  const write={path:'sample.txt',content:'hello',expectedHash:'new'};
  await ops.execute({...turn,readOnly:false},'workspace_write_file',write);
  assert.match(JSON.stringify(await ops.execute(turn,'workspace_read_file',{path:'sample.txt'})),/hello/);
  await ops.execute({...turn,readOnly:false,autoEdit:true},'workspace_write_file',{...write,path:'auto.txt'});
  assert.deepEqual(approvals,['workspace_write_file']);
  const send=async(body:unknown,url=base+'/'+id+'/mcp')=>{
    const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const result=await res.json();
    assert(res.ok,JSON.stringify(result.error));
    return result;
  };
  await send({id,workspaceId:'project',mcpMode:'local',mcpAccess:'delegate',title:'MCP'},base);
  assert.equal(manual.list('project')[0].mcpMode,'local');
  const {url,bearer}=await send({action:'start'});
  const client=new Client({name:'test',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(url),{requestInit:{headers:{authorization:'Bearer '+bearer}}}));
  t.after(()=>client.close());
  const call=async(name:string,args:Record<string,unknown>)=>{
    const response=await client.callTool({name,arguments:args});
    assert(!response.isError,name);
    return JSON.parse((response.content as {text:string}[])[0].text);
  };
  assert((await client.listTools()).tools.some(tool=>tool.name==='plan_patch'));
  await send({action:'send',id:'message',text:'Please update.'});
  assert.equal((await call('chat_history',{}))[0].body,'Please update.');
  await call('chat_send',{operationId:'reply',text:'Ready'});
  const args={operationId:'edit',path:'file.txt',expectedHash:'new',content:'hello'};
  assert.equal((await call('workspace_write_file',args)).state,'pending');
  assert(!existsSync(join(dir,'file.txt')));
  await send({action:'decide',id:'edit',allow:true});
  // The approval endpoint acknowledges a queued operation before the write completes.
  for (let attempt=0; attempt<100 && (await call('task_status',{operationId:'edit'})).state==='running'; attempt++) await delay(20);
  assert.equal(readFileSync(join(dir,'file.txt'),'utf8'),'hello');
  assert.equal((await call('workspace_write_file',args)).state,'completed');
  assert((await client.callTool({name:'workspace_write_file',arguments:{...args,content:'changed'}})).isError);
  await call('plan_create',{operationId:'createplan',title:'Acceptance',content:'# Test'});
  await send({action:'decide',id:'createplan',allow:true});
  const plan=await call('task_status',{operationId:'createplan'});
  assert.equal(plan.state,'completed',plan.result);
  const {id:planId}=JSON.parse(plan.result);
  await call('plan_read',{operationId:'readplan',planId,path:'plan.md'});
  await send({action:'decide',id:'readplan',allow:true});
  const document=await call('task_status',{operationId:'readplan'});
  assert.equal(document.state,'completed',document.result);
  assert.match(document.result,/# Test/);
  const tools=(await client.listTools()).tools;
  assert.equal(tools.find(t=>t.name==='workspace_read_file')?.annotations?.readOnlyHint,true);
  assert(!tools.find(t=>t.name==='session_call')?.annotations?.readOnlyHint);
  assert(!tools.find(t=>t.name==='workspace_git')?.annotations?.readOnlyHint);
  assert.match(tools.find(t=>t.name==='chat_send')?.description ?? '', /AtrisAgent chat/i);
  const read=(operationId:string)=>call('workspace_read_file',{operationId,path:'file.txt'});
  assert.equal((await read('r1')).state,'pending');
  assert.equal((await read('r2')).state,'pending');
  const context=(await send({action:'revokeReads'})).readContext;
  assert(context);
  const batch={action:'allowReads',ids:['r1','r2'],context,session:false};
  await assert.rejects(send({...batch,context:'stale'}));
  await assert.rejects(send({...batch,ids:['r1','missing']}));
  assert.equal((await read('r1')).state,'pending');
  const approved=await send(batch);
  assert.equal(approved.readSession,false);
  assert.equal(approved.jobs.find((j: {id:string})=>j.id==='r1').afterSeq,2);
  assert.match(approved.jobs.find((j: {id:string})=>j.id==='r1').args ?? '', /file\.txt/);
  assert.equal((await read('r1')).state,'completed');
  assert.equal((await read('r2')).state,'completed');
  assert.equal((await read('r3')).state,'pending');
  const granted=await send({...batch,ids:['r3'],session:true});
  assert.equal(granted.readSession,true);
  assert.equal(JSON.parse((await read('r4')).result).content,'hello');
  const [tree,files]=await Promise.all([
    call('workspace_tree',{operationId:'tree',path:'.',depth:2}),
    call('workspace_read_files',{operationId:'files',paths:['file.txt']}),
  ]);
  assert.equal(tree.state,'completed');
  assert.equal(JSON.parse(files.result).files[0].content,'hello');
  assert.equal((await call('workspace_write_file',{...args,operationId:'newedit',path:'other.txt'})).state,'pending');
  await send({action:'decide',id:'newedit',allow:false});
  await send({action:'revokeReads'});
  assert.equal((await read('r5')).state,'pending');
  await send({...batch,ids:[],session:true});
  assert.equal((await read('r5')).state,'pending');
  await send({action:'decide',id:'r5',allow:false});
  await call('mission_start',{operationId:'plan',request:'Run tests'});
  await assert.rejects(send({...batch,ids:['plan']}));
  assert.equal(launched,0);
  await send({action:'decide',id:'plan',allow:true});
  assert.equal(launched,1);
  await call('planning_handoff',{operationId:'delegate',planId:'selected'});
  await send({action:'decide',id:'delegate',allow:true});
  assert.equal((await call('task_status',{operationId:'delegate'})).state,'completed');
  const endpoint=new URL('/api/mcp/connections',base).href;
  const link={rootId:id,workspaceId:'project',mode:'local',access:'edit',kind:'planning',planId};
  const planning=await send(link,endpoint);
  const worker=await send({...link,kind:'worker',planId:undefined},endpoint);
  const control=await send({...link,kind:'orchestrator',access:'delegate',planId:undefined},endpoint);
  const list=await call('session_list',{});
  assert.equal(list.length,4);
  assert.equal(manual.list('project').length,1);
  assert(!JSON.stringify(list).includes(bearer));
  const scoped=(sessionId:string,name:string,args:Record<string,unknown>={})=>call('session_call',{sessionId,name,arguments:args});
  const denied=async(sessionId:string,name:string,params:Record<string,unknown>)=>
    assert((await client.callTool({name:'session_call',arguments:{sessionId,name,arguments:params}})).isError);
  assert.equal((await call('tools_describe',{sessionId:control.id,name:'agent_spawn'})).name,'agent_spawn');
  assert.deepEqual(await call('tools_search',{sessionId:planning.id,query:'agent_spawn'}),[]);
  const planCatalog=await call('tools_search',{sessionId:planning.id,query:'asset'});
  assert(planCatalog.some((entry:{name:string})=>entry.name==='asset_import'));
  assert.deepEqual(await call('tools_search',{sessionId:planning.id,query:'workspace_run_command'}),[]);
  assert((await client.callTool({name:'tools_describe',arguments:{sessionId:planning.id,name:'workspace_run_command'}})).isError);
  assert((await client.callTool({name:'tools_search',arguments:{sessionId:randomUUID()}})).isError);
  const expanded=await send({...link,access:'build'},endpoint);
  assert.equal((await call('tools_describe',{sessionId:expanded.id,name:'workspace_run_command'})).name,'workspace_run_command');
  await denied(expanded.id,'plan_read',{operationId:'wrong',planId:'other',path:'plan.md'});
  await denied(expanded.id,'mission_start',{operationId:'launch',request:'run'});
  manual.remove(expanded.id);
  const grantAll={action:'allowAll',context,ids:['auto1']};
  await call('workspace_write_file',{...args,operationId:'auto1',path:'auto1.txt'});
  await assert.rejects(send({...grantAll,context:'stale'}));
  await assert.rejects(send({...grantAll,ids:['auto1','unknown']}));
  assert(!existsSync(join(dir,'auto1.txt')));
  assert.equal((await send(grantAll)).allSession,true);
  await call('workspace_write_file',{...args,operationId:'auto2',path:'auto2.txt'});
  for(let i=0;i<100 && (await call('task_status',{operationId:'auto2'})).state!=='completed';i++) await delay(20);
  assert.equal(readFileSync(join(dir,'auto1.txt'),'utf8'),'hello');
  assert.equal(readFileSync(join(dir,'auto2.txt'),'utf8'),'hello');
  assert.equal((await scoped(planning.id,'plan_validate',{operationId:'validate'})).state,'pending');
  await send({action:'decide',id:'validate',allow:true},base+'/'+planning.id+'/mcp');
  for(let i=0;i<100 && (await scoped(planning.id,'task_status',{operationId:'validate'})).state==='running';i++) await delay(10);
  const validation=await scoped(planning.id,'task_status',{operationId:'validate'});
  assert.equal(validation.state,'completed',validation.result);
  assert.equal(JSON.parse(validation.result).planId,planId);
  await denied(planning.id,'asset_list',{operationId:'foreign',planId:'other'});
  const planUrl=base+'/'+planning.id+'/mcp';
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const planJob=async(name:string,params:Record<string,unknown>)=>{
    const operationId=randomUUID();
    await scoped(planning.id,name,{operationId,...params});
    await send({action:'decide',id:operationId,allow:true},planUrl);
    for(let i=0;i<100;i++) {
      const result=await scoped(planning.id,'task_status',{operationId});
      if(result.state==='running') { await delay(10); continue; }
      assert.equal(result.state,'completed',result.result);
      return JSON.parse(result.result);
    }
    throw Error('Plan job timed out');
  };
  const imported=await planJob('asset_import',{filename:'ship.png',mimeType:'image/png',data:png});
  assert.equal(imported.file.path,'assets/ship.png');
  assert.equal((await planJob('asset_read',{path:imported.file.path})).data,png);
  assert.equal((await send({action:'revokeReads'})).allSession,false);
  assert.equal((await call('workspace_write_file',{...args,operationId:'after',path:'after.txt'})).state,'pending');
  await send({action:'decide',id:'after',allow:false});
  const limitedGrant=await send({action:'allowEdits',ids:[],context});
  assert.equal(limitedGrant.editSession,true);
  assert.equal(limitedGrant.allSession,false);
  const queued=await call('workspace_write_file',{...args,operationId:'limitedEdit',path:'limited.txt'});
  assert.notEqual(queued.state,'pending');
  assert.equal((await call('mission_start',{operationId:'stillAsk',request:'Run tests'})).state,'pending');
  await send({action:'decide',id:'stillAsk',allow:false});
  for(let i=0;i<100 && (await call('task_status',{operationId:'limitedEdit'})).state==='running';i++) await delay(10);
  assert.equal(readFileSync(join(dir,'limited.txt'),'utf8'),'hello');
  await send({action:'revokeReads'});
  await denied(planning.id,'workspace_read_file',{operationId:'no',path:'file.txt'});
  await denied(planning.id,'plan_read',{operationId:'no',planId:'other',path:'plan.md'});
  assert.equal((await scoped(planning.id,'plan_read',{operationId:'doc',path:'plan.md'})).state,'pending');
  await send({action:'decide',id:'doc',allow:true},base+'/'+planning.id+'/mcp');
  assert.match((await scoped(planning.id,'task_status',{operationId:'doc'})).result,/# Test/);
  await scoped(control.id,'chat_send',{operationId:'reply',text:'Separate chat'});
  assert.equal((await scoped(control.id,'chat_history'))[0].body,'Separate chat');
  assert.equal((await call('chat_history',{})).length,2);
  assert.throws(()=>external.validateRoles('project',{builder:planning.id}));
  assert.throws(()=>external.validateRoles('other',{builder:worker.id}));
  assert.deepEqual(external.validateRoles('project',{reviewer:worker.id}),{reviewer:worker.id});
  const signal=new AbortController();
  const work={linkId:worker.id,workspaceId:'project',missionId:'mission',taskId:'task',role:'reviewer',title:'Review',prompt:'Inspect file',cwd:dir,signal:signal.signal};
  const first=external.dispatch(work);
  const second=external.dispatch({...work,role:'builder',taskId:'next'});
  const current=await scoped(worker.id,'worker_next');
  assert.equal(current.queued,1);
  const webQ=await scoped(worker.id,'agent_ask',{assignmentId:current.assignmentId,question:'Review target?'});
  await denied(worker.id,'agent_spawn',{instruction:'should not work'});
  await denied(worker.id,'agent_ask',{assignmentId:'expired',question:'test'});
  assert.equal(missionQuestions.questions('mission')[0].questionId,webQ.questionId);
  await missionQuestions.answer('mission',webQ.questionId,[['frontend']]);
  const webReply=await scoped(worker.id,'agent_wait_answer',{questionId:webQ.questionId,assignmentId:current.assignmentId});
  assert.deepEqual(webReply.answers,[['frontend']]);
  await denied(worker.id,'workspace_write_file',{...args,path:'new.txt',assignmentId:current.assignmentId});
  await denied(worker.id,'workspace_git',{operationId:'wgitm',subcommand:'commit',args:['-m','no'],assignmentId:current.assignmentId});
  assert.equal((await scoped(worker.id,'workspace_git',{operationId:'wgitr',subcommand:'status',assignmentId:current.assignmentId})).state,'pending');
  await send({action:'decide',id:'wgitr',allow:false},base+'/'+worker.id+'/mcp');
  const workerEndpoint=base+'/'+worker.id+'/mcp';
  const workerContext=(await send({action:'revokeReads'},workerEndpoint)).readContext;
  assert(workerContext);
  await send({...batch,context:workerContext,session:true,ids:[]},workerEndpoint);
  assert.equal((await scoped(worker.id,'workspace_read_file',{assignmentId:current.assignmentId,operationId:'first',path:'file.txt'})).state,'completed');
  await scoped(worker.id,'worker_complete',{assignmentId:current.assignmentId,answer:'Reviewed'});
  assert.equal(await first,'Reviewed');
  await denied(worker.id,'worker_complete',{assignmentId:current.assignmentId,answer:'Wrong task'});
  const next=await scoped(worker.id,'worker_next');
  assert.equal((await scoped(worker.id,'workspace_read_file',{assignmentId:next.assignmentId,operationId:'second',path:'file.txt'})).state,'pending');
  await send({action:'decide',id:'second',allow:false},workerEndpoint);
  await scoped(worker.id,'workspace_write_file',{...args,path:'new.txt',assignmentId:next.assignmentId});
  assert(!existsSync(join(dir,'new.txt')));
  await send({action:'decide',id:'edit',allow:true},base+'/'+worker.id+'/mcp');
  assert.equal(readFileSync(join(dir,'new.txt'),'utf8'),'hello');
  signal.abort();
  await assert.rejects(second);
  await send({action:'detach'},base+'/'+planning.id+'/mcp');
  await denied(planning.id,'chat_history',{});
  for(const child of [planning,worker,control]) manual.remove(child.id);
  const rotated=await send({action:'regenerate'});
  assert.notEqual(rotated.bearer,bearer);
  assert.equal(rotated.readSession,false);
  assert.notEqual(rotated.readContext,context);
  assert.equal(rotated.messages.length,2);
  assert.equal(rotated.messages[0].delivered,1);
  assert.equal((await fetch(rotated.url,{headers:{authorization:'Bearer '+bearer}})).status,401);
  await send({action:'stop'});
  assert.equal((await send({action:'start'})).messages.length,2);
  const readId=randomUUID();
  await send({id:readId,workspaceId:'project',mcpMode:'local',title:'Read only'},base);
  const reader=await send({action:'start'},base+'/'+readId+'/mcp');
  const limited=new Client({name:'reader',version:'1'});
  await limited.connect(new StreamableHTTPClientTransport(new URL(reader.url),{requestInit:{headers:{authorization:'Bearer '+reader.bearer}}}));
  const names=(await limited.listTools()).tools.map(tool=>tool.name);
  assert(names.includes('workspace_read_file'));
  assert(names.includes('workspace_git'));
  assert(!names.some(n=>['mission_start','workspace_write_file','workspace_run_command','plan_patch'].includes(n)));
  assert((await limited.callTool({name:'workspace_write_file',arguments:args})).isError);
  assert((await limited.callTool({name:'workspace_git',arguments:{operationId:'rgitm',subcommand:'commit',args:['-m','no']}})).isError);
  assert((await limited.callTool({name:'workspace_git',arguments:{operationId:'rgitb',subcommand:'branch',args:['new-branch']}})).isError);
  const readGit = await limited.callTool({name:'workspace_git',arguments:{operationId:'rgitr',subcommand:'status'}});
  assert(!readGit.isError);
  assert.equal(JSON.parse((readGit.content as {text:string}[])[0].text).state,'pending');
  await limited.close();
  external.disconnectAll();
  await assert.rejects(fetch(reader.url));
  manual.remove(readId);
  manual.remove(id);
  assert.equal(db.prepare('SELECT * FROM external_jobs').get(),undefined);
});

test('temporary remote MCP roots: validation, idle timeout, polling, pending work, worker grace, and history preservation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'atris-mcp-temp-'));
  const db = new Database(':memory:');
  db.exec('CREATE TABLE workspaces(id TEXT PRIMARY KEY, path TEXT NOT NULL)');
  db.prepare('INSERT INTO workspaces VALUES(?,?)').run('project', dir);
  const app = express();
  app.use(express.json());
  installManualConversations(app, db, {} as never, dir);

  let clock = 1_000_000;
  let tunnelSeq = 0;
  const tunnels: Array<{
    origin: string;
    host: string;
    started: number;
    stopped: number;
    publish: (status?: 'ready' | 'error') => void;
  }> = [];

  const external = installExternalMcp(app, db, {
    store: new PlanningStore(() => ({ id: 'project', path: dir })),
    fenced: () => false,
    async handoff() { return {}; },
    async startOrchestrator() { return { missionId: 'm' }; },
    idleTimeoutMs: 100,
    workerGraceMs: 60,
    cleanupIntervalMs: 15,
    now: () => clock,
    createTunnel(origin, onState) {
      const idx = ++tunnelSeq;
      const host = `temp-${idx}.trycloudflare.com`;
      const entry = {
        origin,
        host,
        started: 0,
        stopped: 0,
        publish(status: 'ready' | 'error' = 'ready') {
          onState(status === 'ready' ? { status: 'ready', url: `https://${host}` } : { status: 'error', error: 'down' });
        },
      };
      tunnels.push(entry);
      return {
        start() {
          entry.started++;
          onState({ status: 'starting' });
          entry.publish('ready');
        },
        stop() {
          entry.stopped++;
        },
      };
    },
  });

  const server = app.listen(0, '127.0.0.1');
  t.after(() => { external.close(); server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const rootUrl = `http://127.0.0.1:${addr.port}`;
  const connectionsUrl = `${rootUrl}/api/mcp/connections`;

  const postJson = async (url: string, body: unknown) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const getJson = async (url: string) => {
    const res = await fetch(url);
    return { status: res.status, json: await res.json() as any };
  };

  // Validation: temporary:true only allowed for dedicated remote roots.
  assert.equal((await postJson(connectionsUrl, { workspaceId: 'project', mode: 'local', access: 'edit', kind: 'worker', temporary: true })).status, 400);
  assert.equal((await postJson(connectionsUrl, { workspaceId: 'project', mode: 'remote', access: 'edit', kind: 'worker', temporary: 'yes' })).status, 400);

  // Create persistent remote root and temporary remote root.
  const persistentRes = await postJson(connectionsUrl, { workspaceId: 'project', mode: 'remote', access: 'edit', kind: 'manual', title: 'Persistent' });
  assert.equal(persistentRes.status, 201);
  assert.equal(persistentRes.json.temporary, false);

  assert.equal((await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', access: 'edit', kind: 'worker', rootId: persistentRes.json.id, temporary: true,
  })).status, 400);

  const unpairedRes = await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', access: 'edit', kind: 'manual', title: 'Unpaired Temp', temporary: true, initialMessage: 'Review my draft',
  });
  assert.equal(unpairedRes.status, 201);
  assert.equal(unpairedRes.json.temporary, true);
  const unpairedId = unpairedRes.json.id as string;
  const initial = (await getJson(`${rootUrl}/api/manual/conversations/${unpairedId}/mcp`)).json.messages;
  assert.equal(initial.length, 1);
  assert.equal(initial[0].body, 'Review my draft');
  assert.equal(initial[0].delivered, 0);
  const unpairedTunnel = tunnels[1];
  assert.equal(unpairedTunnel.started, 1);

  // No shared attachment to temporary roots.
  assert.equal((await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', access: 'edit', kind: 'worker', rootId: unpairedId,
  })).status, 400);

  // Expose temporary boolean in links and status.
  const listed = await getJson(`${connectionsUrl}?workspaceId=project`);
  assert.equal(listed.json.find((l: any) => l.id === unpairedId)?.temporary, true);
  assert.equal(listed.json.find((l: any) => l.id === persistentRes.json.id)?.temporary, false);
  assert.equal((await getJson(`${rootUrl}/api/manual/conversations/${unpairedId}/mcp`)).json.temporary, true);
  assert.equal((await getJson(`${rootUrl}/api/manual/conversations/${persistentRes.json.id}/mcp`)).json.temporary, false);

  // Polling status/links does not extend idle timeout; unpaired temporary root closes after idle timeout.
  clock += 60;
  await getJson(`${connectionsUrl}?workspaceId=project`);
  await getJson(`${rootUrl}/api/manual/conversations/${unpairedId}/mcp`);
  await delay(40);
  assert.equal(unpairedTunnel.stopped, 0);

  clock += 50; // total 110ms >= 100ms idleTimeoutMs
  await delay(40);
  assert.equal(unpairedTunnel.stopped, 1);
  const afterIdle = await getJson(`${rootUrl}/api/manual/conversations/${unpairedId}/mcp`);
  assert.equal(afterIdle.json.status, 'stopped');
  assert.equal(afterIdle.json.temporary, true);
  // Persistent root remains untouched.
  assert.equal(tunnels[0].stopped, 0);
  assert.equal((await getJson(`${rootUrl}/api/manual/conversations/${persistentRes.json.id}/mcp`)).json.status, 'ready');

  // Helper to pair an OAuth client against a fake-tunnel remote origin.
  const pairClient = async (convId: string, tunnel: typeof tunnels[number]) => {
    const http = (path: string, body?: string, headers: Record<string, string> = {}) => new Promise<{
      status?: number; text: string; cookie?: string; location?: string;
    }>((resolve, reject) => {
      const req = request(tunnel.origin + path, {
        method: body ? 'POST' : 'GET',
        headers: { host: tunnel.host, 'x-forwarded-proto': 'https', 'content-type': 'application/x-www-form-urlencoded', ...headers },
      }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({
          status: res.statusCode,
          text,
          location: res.headers.location,
          cookie: res.headers['set-cookie']?.[0]?.split(';')[0],
        }));
      });
      req.on('error', reject);
      req.end(body);
    });
    const base = `https://${tunnel.host}`;
    const redirectUri = 'https://agent.example/callback';
    const reg = await http('/register', JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }), { 'content-type': 'application/json' });
    assert.equal(reg.status, 201, reg.text);
    const { client_id } = JSON.parse(reg.text);
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({
      response_type: 'code', client_id, redirect_uri: redirectUri, state: 'ok',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256', resource: `${base}/mcp`,
    });
    const auth = await http(`/authorize?${params}`);
    assert.equal(auth.status, 303, auth.text);
    const snap = await getJson(`${rootUrl}/api/manual/conversations/${convId}/mcp`);
    assert(snap.json.pending?.id);
    const pairRes = await postJson(`${rootUrl}/api/manual/conversations/${convId}/mcp`, { action: 'pair', id: snap.json.pending.id, allow: true });
    assert.equal(pairRes.status, 200);
    const redirect = new URL((await http('/pair', undefined, { cookie: auth.cookie! })).location!);
    const issued = await http('/token', new URLSearchParams({
      grant_type: 'authorization_code', client_id, redirect_uri: redirectUri,
      code_verifier: verifier, code: redirect.searchParams.get('code')!,
    }).toString());
    assert.equal(issued.status, 200, issued.text);
    const { access_token } = JSON.parse(issued.text);
    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await http('/mcp', JSON.stringify({
        jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args },
      }), {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${access_token}`,
      });
      return { status: res.status, body: res.text ? JSON.parse(res.text) : undefined };
    };
    async function listedTools() {
      const response=await http('/mcp',JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/list',params:{}}),{
        'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+access_token,
      });
      return JSON.parse(response.text).result.tools.map((tool:{name:string})=>tool.name) as string[];
    }
    return { callTool, access_token, listedTools };
  };

  // Paired temporary worker: pending jobs/assignments skip idle timeout, polling tools do not extend, worker_complete closes after grace & preserves history.
  const workerRes = await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', access: 'edit', kind: 'worker', title: 'Temp Worker', temporary: true,
  });
  assert.equal(workerRes.status, 201);
  const workerId = workerRes.json.id as string;
  const workerTunnel = tunnels[2];
  const client = await pairClient(workerId, workerTunnel);

  // Send a message to verify history is preserved after auto-close.
  await postJson(`${rootUrl}/api/manual/conversations/${workerId}/mcp`, { action: 'send', id: 'm1', text: 'Keep history' });

  // Dispatch assignment: idle timeout must skip while assignment is active, even if clock advances.
  const ac = new AbortController();
  const workPromise = external.dispatch({
    linkId: workerId, workspaceId: 'project', missionId: 'm1', taskId: 't1',
    role: 'builder', title: 'Build', prompt: 'Do work', cwd: dir, signal: ac.signal,
  });
  const nextRes = await client.callTool('worker_next');
  const assignment = JSON.parse(nextRes.body.result.content[0].text);
  assert(assignment.assignmentId);

  clock += 200;
  await client.callTool('task_list');
  await client.callTool('chat_history', {});
  await client.callTool('worker_next');
  await delay(40);
  assert.equal(workerTunnel.stopped, 0);

  // Complete assignment -> closes after workerGraceMs (60ms), revokes grants, preserves history.
  const completeRes = await client.callTool('worker_complete', { assignmentId: assignment.assignmentId, answer: 'Done' });
  assert.equal(JSON.parse(completeRes.body.result.content[0].text).state, 'submitted');
  assert.equal(await workPromise, 'Done');
  assert.equal(workerTunnel.stopped, 0);

  await delay(90);
  assert.equal(workerTunnel.stopped, 1);
  const workerAfter = await getJson(`${rootUrl}/api/manual/conversations/${workerId}/mcp`);
  assert.equal(workerAfter.json.status, 'stopped');
  assert.equal(workerAfter.json.temporary, true);
  assert.equal(workerAfter.json.messages.length, 1);
  assert.equal(workerAfter.json.messages[0].body, 'Keep history');
  await assert.rejects(client.callTool('worker_next'));

  // Pending job skips idle timeout; once denied, idle timeout closes it.
  const jobTempRes = await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', access: 'edit', kind: 'manual', title: 'Pending Job Temp', temporary: true,
  });
  assert.equal(jobTempRes.status, 201);
  const jobTempId = jobTempRes.json.id as string;
  const jobTunnel = tunnels[3];
  const jobClient = await pairClient(jobTempId, jobTunnel);
  const writeCall = await jobClient.callTool('workspace_write_file', {
    operationId: 'op1', path: 'temp.txt', expectedHash: 'new', content: 'hi',
  });
  assert.equal(JSON.parse(writeCall.body.result.content[0].text).state, 'pending');

  clock += 200;
  await delay(40);
  assert.equal(jobTunnel.stopped, 0);

  // Deny pending job (touches activity), then advance past idleTimeoutMs -> closes.
  await postJson(`${rootUrl}/api/manual/conversations/${jobTempId}/mcp`, { action: 'decide', id: 'op1', allow: false });
  clock += 150;
  await delay(40);
  assert.equal(jobTunnel.stopped, 1);
  const jobAfter = await getJson(`${rootUrl}/api/manual/conversations/${jobTempId}/mcp`);
  assert.equal(jobAfter.json.status, 'stopped');
  assert.equal(jobAfter.json.jobs.length, 1);
  assert.equal(jobAfter.json.jobs[0].state, 'denied');

  const gemini = {workspaceId:'project',mode:'remote',webProvider:'gemini',kind:'manual',access:'read'};
  assert.equal((await postJson(connectionsUrl,{...gemini,temporary:true})).status,400);
  const fresh = await postJson(connectionsUrl,gemini);
  assert.equal(fresh.status,201);
  assert.equal(fresh.json.temporary,false);
  assert.equal(fresh.json.webProvider,'gemini');
  const rootId = fresh.json.id;
  const attach = {...gemini,rootId,kind:'orchestrator',access:'delegate'};
  assert.equal((await postJson(connectionsUrl,attach)).status,409);
  const tunnel = tunnels[tunnels.length-1];
  const geminiClient = await pairClient(rootId,tunnel);
  await geminiClient.callTool('session_list');
  const paired = (await getJson(connectionsUrl+'?workspaceId=project')).json.find((item: {id:string})=>item.id===rootId);
  assert.ok(paired.pairingKey);
  const result = await postJson(connectionsUrl,{...attach,pairingKey:paired.pairingKey});
  assert.equal(result.status,201);
  assert.equal(result.json.rootId,rootId);
  assert.equal(result.json.kind,'orchestrator');
  assert.equal((await postJson(connectionsUrl,{...attach,kind:'worker',access:'read',pairingKey:paired.pairingKey})).status,201);
  await pairClient(rootId,tunnel);
  assert.equal((await postJson(connectionsUrl,{...attach,pairingKey:paired.pairingKey})).status,409);
});

test('Gemini planning, generic attachment pairing guard, errored root recovery, and duplicate start prevention', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'atris-mcp-gemini-'));
  const db = new Database(':memory:');
  db.exec('CREATE TABLE workspaces(id TEXT PRIMARY KEY, path TEXT NOT NULL)');
  db.prepare('INSERT INTO workspaces VALUES(?,?)').run('project', dir);
  const app = express();
  app.use(express.json());
  installManualConversations(app, db, {} as never, dir);

  const store = new PlanningStore(() => ({ id: 'project', path: dir }));
  const { id: planId } = store.create('project', { id: 'plan-1', title: 'Gemini Plan', content: '# Gemini Plan' });

  let tunnelSeq = 0;
  const tunnels: Array<{
    origin: string;
    host: string;
    started: number;
    stopped: number;
    publish: (status?: 'ready' | 'error') => void;
  }> = [];

  const external = installExternalMcp(app, db, {
    store,
    fenced: () => false,
    async handoff() { return {}; },
    async startOrchestrator() { return { missionId: 'm' }; },
    createTunnel(origin, onState) {
      const idx = ++tunnelSeq;
      const host = `gem-${idx}.trycloudflare.com`;
      const entry = {
        origin,
        host,
        started: 0,
        stopped: 0,
        publish(status: 'ready' | 'error' = 'ready') {
          onState(status === 'ready' ? { status: 'ready', url: `https://${host}` } : { status: 'error', error: 'tunnel down' });
        },
      };
      tunnels.push(entry);
      return {
        start() {
          entry.started++;
          onState({ status: 'starting' });
          entry.publish('ready');
        },
        stop() {
          entry.stopped++;
        },
      };
    },
  });

  const server = app.listen(0, '127.0.0.1');
  t.after(() => { external.close(); server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const rootUrl = `http://127.0.0.1:${addr.port}`;
  const connectionsUrl = `${rootUrl}/api/mcp/connections`;

  const postJson = async (url: string, body: unknown) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const getJson = async (url: string) => {
    const res = await fetch(url);
    return { status: res.status, json: await res.json() as any };
  };

  const pairClient = async (convId: string, tunnel: typeof tunnels[number]) => {
    const http = (path: string, body?: string, headers: Record<string, string> = {}) => new Promise<{
      status?: number; text: string; cookie?: string; location?: string;
    }>((resolve, reject) => {
      const req = request(tunnel.origin + path, {
        method: body ? 'POST' : 'GET',
        headers: { host: tunnel.host, 'x-forwarded-proto': 'https', 'content-type': 'application/x-www-form-urlencoded', ...headers },
      }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({
          status: res.statusCode,
          text,
          location: res.headers.location,
          cookie: res.headers['set-cookie']?.[0]?.split(';')[0],
        }));
      });
      req.on('error', reject);
      req.end(body);
    });
    const base = `https://${tunnel.host}`;
    const redirectUri = 'https://agent.example/callback';
    const reg = await http('/register', JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }), { 'content-type': 'application/json' });
    assert.equal(reg.status, 201, reg.text);
    const { client_id } = JSON.parse(reg.text);
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({
      response_type: 'code', client_id, redirect_uri: redirectUri, state: 'ok',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256', resource: `${base}/mcp`,
    });
    const auth = await http(`/authorize?${params}`);
    assert.equal(auth.status, 303, auth.text);
    const snap = await getJson(`${rootUrl}/api/manual/conversations/${convId}/mcp`);
    assert(snap.json.pending?.id);
    const pairRes = await postJson(`${rootUrl}/api/manual/conversations/${convId}/mcp`, { action: 'pair', id: snap.json.pending.id, allow: true });
    assert.equal(pairRes.status, 200);
    const redirect = new URL((await http('/pair', undefined, { cookie: auth.cookie! })).location!);
    const issued = await http('/token', new URLSearchParams({
      grant_type: 'authorization_code', client_id, redirect_uri: redirectUri,
      code_verifier: verifier, code: redirect.searchParams.get('code')!,
    }).toString());
    assert.equal(issued.status, 200, issued.text);
    const { access_token } = JSON.parse(issued.text);
    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await http('/mcp', JSON.stringify({
        jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args },
      }), {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${access_token}`,
      });
      return { status: res.status, body: res.text ? JSON.parse(res.text) : undefined };
    };
    async function listedTools() {
      const response=await http('/mcp',JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/list',params:{}}),{
        'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+access_token,
      });
      return JSON.parse(response.text).result.tools.map((tool:{name:string})=>tool.name) as string[];
    }
    return { callTool, access_token, listedTools };
  };

  // 1. Reject unknown plans and invalid access levels.
  assert.equal((await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', webProvider: 'gemini', kind: 'planning', access: 'read', planId: 'missing-plan',
  })).status, 400);
  assert.equal((await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', webProvider: 'gemini', kind: 'planning', access: 'invalid', planId,
  })).status, 400);

  const gemPlanRoot = await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', webProvider: 'gemini', kind: 'planning', access: 'read', planId,
    initialMessage: 'Inspect this plan',
  });
  assert.equal(gemPlanRoot.status, 201);
  assert.equal(gemPlanRoot.json.webProvider, 'gemini');
  assert.equal(gemPlanRoot.json.kind, 'planning');
  assert.equal(gemPlanRoot.json.planId, planId);
  const planRootId = gemPlanRoot.json.id as string;
  const planSnap = await getJson(`${rootUrl}/api/manual/conversations/${planRootId}/mcp`);
  assert.equal(planSnap.json.messages.length, 1);
  assert.equal(planSnap.json.messages[0].body, 'Inspect this plan');

  // Verify scope isolation and approval flow on Gemini planning root.
  const planTunnel = tunnels[0];
  const planClient = await pairClient(planRootId, planTunnel);
  const advertised=await planClient.listedTools();
  assert(advertised.includes('tools_search') && advertised.includes('tools_describe') && advertised.includes('session_call'));
  assert(!advertised.includes('plan_read'));
  const dynamic=await planClient.callTool('tools_search',{sessionId:planRootId,query:'asset'});
  const found=JSON.parse(dynamic.body.result.content[0].text).map((tool:{name:string})=>tool.name);
  assert(found.includes('asset_read') && !found.includes('asset_import'));
  const wrongPlan = await planClient.callTool('plan_read', { operationId: 'wp1', planId: 'other-plan', path: 'plan.md' });
  assert.equal(wrongPlan.body.result?.isError, true);
  const outsideScope = await planClient.callTool('workspace_read_file', { operationId: 'ws1', path: 'file.txt' });
  assert.equal(outsideScope.body.result?.isError, true);
  const readPlan = await planClient.callTool('plan_read', { operationId: 'rp1', planId, path: 'plan.md' });
  assert.equal(JSON.parse(readPlan.body.result.content[0].text).state, 'pending');
  await postJson(`${rootUrl}/api/manual/conversations/${planRootId}/mcp`, { action: 'decide', id: 'rp1', allow: true });
  const readResult = await planClient.callTool('task_status', { operationId: 'rp1' });
  assert.match(JSON.parse(readResult.body.result.content[0].text).result, /# Gemini Plan/);

  // 2. Generic attachment flow to a Gemini root must still enforce pairingKey (409 on missing or stale).
  const gemRootRes = await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', webProvider: 'gemini', kind: 'manual', access: 'read',
  });
  assert.equal(gemRootRes.status, 201);
  const gemRootId = gemRootRes.json.id as string;
  const gemTunnel = tunnels[1];

  // Before pairing: generic attach without webProvider or pairingKey -> 409.
  assert.equal((await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', kind: 'orchestrator', access: 'delegate', rootId: gemRootId,
  })).status, 409);

  // Pair the Gemini root, then verify stale pairingKey is rejected and valid pairingKey succeeds via generic flow.
  await pairClient(gemRootId, gemTunnel);
  const gemListed = (await getJson(`${connectionsUrl}?workspaceId=project`)).json.find((item: { id: string }) => item.id === gemRootId);
  assert.ok(gemListed?.pairingKey);

  assert.equal((await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', kind: 'orchestrator', access: 'delegate', rootId: gemRootId, pairingKey: 'stale-key',
  })).status, 409);

  const genericOrch = await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', kind: 'orchestrator', access: 'delegate', rootId: gemRootId, pairingKey: gemListed.pairingKey,
  });
  assert.equal(genericOrch.status, 201);
  assert.equal(genericOrch.json.rootId, gemRootId);

  // Generic planning attachment with edit access and initialMessage.
  const genericPlan = await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', kind: 'planning', access: 'edit', planId,
    rootId: gemRootId, pairingKey: gemListed.pairingKey, initialMessage: 'Update plan',
  });
  assert.equal(genericPlan.status, 201);
  assert.equal(genericPlan.json.kind, 'planning');
  assert.equal(genericPlan.json.planId, planId);
  const genericPlanSnap = await getJson(`${rootUrl}/api/manual/conversations/${genericPlan.json.id}/mcp`);
  assert.equal(genericPlanSnap.json.messages[0].body, 'Update plan');

  // Re-pair invalidates old pairingKey on generic flow too.
  await pairClient(gemRootId, gemTunnel);
  assert.equal((await postJson(connectionsUrl, {
    workspaceId: 'project', mode: 'remote', kind: 'worker', access: 'read', rootId: gemRootId, pairingKey: gemListed.pairingKey,
  })).status, 409);

  // 3. Duplicate start prevention on ready root & explicit start recovery on errored root.
  const readyBefore = { started: gemTunnel.started, stopped: gemTunnel.stopped };
  const dupStart = await postJson(`${rootUrl}/api/manual/conversations/${gemRootId}/mcp`, { action: 'start' });
  assert.equal(dupStart.status, 200);
  assert.equal(dupStart.json.status, 'ready');
  assert.equal(gemTunnel.started, readyBefore.started);
  assert.equal(gemTunnel.stopped, readyBefore.stopped);

  // Simulate tunnel error, then recover via explicit action: 'start' (and concurrent duplicate start does not double-start).
  gemTunnel.publish('error');
  const erroredSnap = await getJson(`${rootUrl}/api/manual/conversations/${gemRootId}/mcp`);
  assert.equal(erroredSnap.json.status, 'error');
  assert.equal(erroredSnap.json.error, 'tunnel down');

  const [recoverA, recoverB] = await Promise.all([
    postJson(`${rootUrl}/api/manual/conversations/${gemRootId}/mcp`, { action: 'start' }),
    postJson(`${rootUrl}/api/manual/conversations/${gemRootId}/mcp`, { action: 'start' }),
  ]);
  assert.equal(recoverA.status, 200);
  assert.equal(recoverB.status, 200);
  assert.equal(recoverA.json.status, 'ready');
  assert.equal(recoverA.json.error, undefined);
  assert.equal(gemTunnel.stopped, readyBefore.stopped + 1);
  assert.equal(tunnels.length, 3);
  assert.equal(tunnels[2].started, 1);
});

test('bounded workspace reads: duplicate hints, freshness, session isolation, concurrency cap, and safe cancellation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'atris-mcp-budget-'));
  const db = new Database(':memory:');
  db.exec('CREATE TABLE workspaces(id TEXT PRIMARY KEY, path TEXT NOT NULL)');
  db.prepare('INSERT INTO workspaces VALUES(?,?)').run('project', dir);
  const app = express();
  app.use(express.json());
  installManualConversations(app, db, {} as never, dir);

  const largeContent = 'A'.repeat(5000);
  const updatedContent = 'B'.repeat(5000);
  writeFileSync(join(dir, 'large.txt'), largeContent, 'utf8');
  writeFileSync(join(dir, 'small.txt'), 'tiny', 'utf8');
  mkdirSync(join(dir, 'tree'));
  for (let i = 0; i < 40; i++) writeFileSync(join(dir, 'tree', `f${i}.txt`), `item-${i}`, 'utf8');

  const external = installExternalMcp(app, db, {
    store: new PlanningStore(() => ({ id: 'project', path: dir })),
    fenced: () => false,
    async handoff() { return {}; },
    async startOrchestrator() { return { missionId: 'm' }; },
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { external.close(); server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}/api/manual/conversations`;

  // 1. Planning path: duplicate hints for repeated large identical reads, preserving content & freshness.
  const ops = external.planningOperations;
  const approvals: string[] = [];
  const makeScope = (agentId: string, signal = new AbortController().signal, readOnly = true) => ({
    agentId, workspaceId: 'project', planId: 'plan-budget', cwd: dir,
    autoEdit: false, readOnly, signal,
    approve: async (tool: string) => { approvals.push(tool); },
  });

  const p1 = await ops.execute(makeScope('plan-a'), 'workspace_read_file', { path: 'large.txt' }) as Record<string, unknown>;
  assert.equal(p1.content, largeContent);
  assert.equal(p1._hint, undefined);

  const p2 = await ops.execute(makeScope('plan-a'), 'workspace_read_file', { path: 'large.txt' }) as Record<string, unknown>;
  assert.equal(p2.content, largeContent);
  assert.equal(p2.hash, p1.hash);
  assert.match(String(p2._hint ?? ''), /Repeated identical read #2/);

  const p3 = await ops.execute(makeScope('plan-a'), 'workspace_read_file', { path: 'large.txt' }) as Record<string, unknown>;
  assert.equal(p3.content, largeContent);
  assert.match(String(p3._hint ?? ''), /Repeated identical read #3/);

  // Small reads never emit duplicate hints.
  const s1 = await ops.execute(makeScope('plan-a'), 'workspace_read_file', { path: 'small.txt' }) as Record<string, unknown>;
  const s2 = await ops.execute(makeScope('plan-a'), 'workspace_read_file', { path: 'small.txt' }) as Record<string, unknown>;
  assert.equal(s1.content, 'tiny');
  assert.equal(s2._hint, undefined);

  // Separate session/agentId does not inherit duplicate hint state.
  const other = await ops.execute(makeScope('plan-b'), 'workspace_read_file', { path: 'large.txt' }) as Record<string, unknown>;
  assert.equal(other.content, largeContent);
  assert.equal(other._hint, undefined);

  // Mutating write updates content, is approved once, and next read returns fresh content without stale hint.
  await ops.execute(makeScope('plan-a', undefined, false), 'workspace_write_file', {
    path: 'large.txt', expectedHash: p1.hash, content: updatedContent,
  });
  assert.deepEqual(approvals, ['workspace_write_file']);
  const afterEdit = await ops.execute(makeScope('plan-a'), 'workspace_read_file', { path: 'large.txt' }) as Record<string, unknown>;
  assert.equal(afterEdit.content, updatedContent);
  assert.notEqual(afterEdit.hash, p1.hash);
  assert.equal(afterEdit._hint, undefined);

  const afterEditRepeat = await ops.execute(makeScope('plan-a'), 'workspace_read_file', { path: 'large.txt' }) as Record<string, unknown>;
  assert.equal(afterEditRepeat.content, updatedContent);
  assert.match(String(afterEditRepeat._hint ?? ''), /Repeated identical read #2/);

  // Restore original content for MCP Web checks.
  writeFileSync(join(dir, 'large.txt'), largeContent, 'utf8');

  // Planning path: concurrent workspace reads capped at 2 with safe cancellation for queued waiters.
  const ac3 = new AbortController();
  const treeCalls = [
    ops.execute(makeScope('plan-conc'), 'workspace_tree', { path: 'tree', depth: 1 }),
    ops.execute(makeScope('plan-conc'), 'workspace_tree', { path: 'tree', depth: 1 }),
    ops.execute(makeScope('plan-conc', ac3.signal), 'workspace_tree', { path: 'tree', depth: 1 }),
    ops.execute(makeScope('plan-conc'), 'workspace_tree', { path: 'tree', depth: 1 }),
  ];
  ac3.abort(new Error('cancelled-queued'));
  const settled = await Promise.allSettled(treeCalls);
  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[1].status, 'fulfilled');
  assert.equal(settled[2].status, 'rejected');
  assert.equal(settled[3].status, 'fulfilled');

  // 2. MCP Web path: duplicate hints, idempotency, freshness, revoke reset, and bounded batch allowReads.
  const send = async (body: unknown, url: string) => {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await res.json();
    assert(res.ok, JSON.stringify(json));
    return json;
  };
  const chatId = randomUUID();
  await send({ id: chatId, workspaceId: 'project', mcpMode: 'local', mcpAccess: 'edit', title: 'Budget Web' }, base);
  const { url, bearer } = await send({ action: 'start' }, `${base}/${chatId}/mcp`);
  const client = new Client({ name: 'budget-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    assert(!response.isError, `${name}: ${JSON.stringify(response.content)}`);
    return JSON.parse((response.content as { text: string }[])[0].text);
  };

  // Seed read grant.
  assert.equal((await call('workspace_read_file', { operationId: 'seed', path: 'small.txt' })).state, 'pending');
  const ctx = (await send({ action: 'revokeReads' }, `${base}/${chatId}/mcp`)).readContext;
  await send({ action: 'allowReads', ids: ['seed'], context: ctx, session: true }, `${base}/${chatId}/mcp`);

  const w1 = await call('workspace_read_file', { operationId: 'wl1', path: 'large.txt' });
  assert.equal(w1.state, 'completed');
  const w1Data = JSON.parse(w1.result);
  assert.equal(w1Data.content, largeContent);
  assert.equal(w1Data._hint, undefined);

  const w2 = await call('workspace_read_file', { operationId: 'wl2', path: 'large.txt' });
  assert.equal(w2.state, 'completed');
  const w2Data = JSON.parse(w2.result);
  assert.equal(w2Data.content, largeContent);
  assert.equal(w2Data.hash, w1Data.hash);
  assert.match(String(w2Data._hint ?? ''), /Repeated identical read #2/);

  // Idempotent retry on same operationId returns stored result identically.
  const w2Retry = await call('workspace_read_file', { operationId: 'wl2', path: 'large.txt' });
  assert.equal(w2Retry.state, 'completed');
  assert.equal(w2Retry.result, w2.result);

  // Content change clears duplicate hint and delivers fresh content.
  writeFileSync(join(dir, 'large.txt'), updatedContent, 'utf8');
  const wFresh = await call('workspace_read_file', { operationId: 'wl3', path: 'large.txt' });
  const wFreshData = JSON.parse(wFresh.result);
  assert.equal(wFreshData.content, updatedContent);
  assert.equal(wFreshData._hint, undefined);

  // revokeReads clears duplicate history; next read after re-grant has no hint.
  await send({ action: 'revokeReads' }, `${base}/${chatId}/mcp`);
  for (const opId of ['b1', 'b2', 'b3', 'b4']) {
    assert.equal((await call('workspace_tree', { operationId: opId, path: 'tree', depth: 1 })).state, 'pending');
  }
  const batchCtx = (await send({ action: 'revokeReads' }, `${base}/${chatId}/mcp`)).readContext;
  await send({ action: 'allowReads', ids: ['b1', 'b2', 'b3', 'b4'], context: batchCtx, session: true }, `${base}/${chatId}/mcp`);
  for (const opId of ['b1', 'b2', 'b3', 'b4']) {
    const status = await call('task_status', { operationId: opId });
    assert.equal(status.state, 'completed', status.result);
  }
  const wAfterRevoke = await call('workspace_read_file', { operationId: 'wl4', path: 'large.txt' });
  assert.equal(JSON.parse(wAfterRevoke.result).content, updatedContent);
  assert.equal(JSON.parse(wAfterRevoke.result)._hint, undefined);

  // Cancellation via revokeReads safely settles in-flight/queued workspace reads.
  const raceReads = Promise.all([
    call('workspace_tree', { operationId: 'x1', path: 'tree', depth: 1 }),
    call('workspace_tree', { operationId: 'x2', path: 'tree', depth: 1 }),
    call('workspace_tree', { operationId: 'x3', path: 'tree', depth: 1 }),
    call('workspace_tree', { operationId: 'x4', path: 'tree', depth: 1 }),
  ]);
  await send({ action: 'revokeReads' }, `${base}/${chatId}/mcp`);
  const raceResults = await raceReads;
  for (const res of raceResults) {
    assert(['completed', 'cancelled', 'pending'].includes(res.state), `unexpected state: ${res.state}`);
  }
});

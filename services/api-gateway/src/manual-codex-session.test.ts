import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {ManualCodexSessions, effectiveCodexMode, codexChildEnvironment, isCodexHelperThread} from './manual-codex-session';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-live-policy-'));
const isolatedEnv = codexChildEnvironment({ATRIS_RUNTIME_TOKEN:'private-sentinel',ATRIS_PARENT_PID:'123',ATRIS_CODEX_REMOTE_TOKEN:'private-control',PORT:'0',CODEX_HOME:'selected-home',OPENAI_API_KEY:'provider-sentinel'});
assert.equal(isolatedEnv.ATRIS_RUNTIME_TOKEN,undefined); assert.equal(isolatedEnv.ATRIS_PARENT_PID,undefined);assert.equal(isolatedEnv.ATRIS_CODEX_REMOTE_TOKEN,undefined);assert.equal(isolatedEnv.PORT,undefined);
assert.equal(isolatedEnv.CODEX_HOME,'selected-home');assert.equal(isolatedEnv.OPENAI_API_KEY,'provider-sentinel');
// A real stdio child exercises framing, identity correlation, WS authentication,
// notification/ack order and process ownership. It is not a real Codex acceptance.
fs.writeFileSync(path.join(root, 'app-server'), `
const readline=require('node:readline');let fault,thread='root',mode=':workspace';const receivedResponses=[];const steeredTexts=[];const startedTexts=[];
const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
const settings=()=>({cwd:process.cwd(),approvalPolicy:mode===':danger-full-access'?'never':'on-request',approvalsReviewer:mode==='auto'?'auto_review':'user',sandboxPolicy:{type:mode===':danger-full-access'?'dangerFullAccess':mode===':read-only'?'readOnly':'workspaceWrite'}});
readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);const p=m.params||{};
if(!m.method && m.id!==undefined){receivedResponses.push(m);return;}
if(m.method==='initialize')return send({id:m.id,result:{}});
if(m.method==='fixture/startup')return send({id:m.id,result:{args:process.argv.slice(2),url:process.env.ATRIS_CONTROL_PLANE_URL,token:process.env.ATRIS_CONTROL_PLANE_TOKEN,manual:process.env.ATRIS_MANUAL_COORDINATION,runtimeToken:process.env.ATRIS_RUNTIME_TOKEN}});
if(m.method==='fixture/recorded')return send({id:m.id,result:{receivedResponses,steeredTexts,startedTexts}});
if(m.method==='thread/start'||m.method==='thread/resume') {
  if(p.threadId==='sub-1'||p.threadId==='sub-old')return send({id:m.id,result:{thread:{id:p.threadId,source:{subAgent:{thread_spawn:{parent_thread_id:thread,depth:1,agent_nickname:'scout',agent_role:'explorer'}}},agentNickname:'scout',agentRole:'explorer',path:'/tmp/subagent.jsonl',status:{type:'idle'}},cwd:process.cwd(),approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:{type:'workspaceWrite'}}});
  if(p.threadId==='sub-error')return send({id:m.id,error:{message:'no rollout found',code:-32000}});
  if(!p.ephemeral)thread=p.threadId||'root';
  return send({id:m.id,result:{thread:{id:p.ephemeral?'title':thread,source:'cli',status:{type:'idle'}},cwd:process.cwd(),approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:{type:'workspaceWrite'}}});
}
if(m.method==='thread/read')return send({id:m.id,result:{thread:{id:p.threadId||'root',source:p.threadId==='sub-read'?{subAgent:'review'}:'cli',status:{type:'idle'}}}});
if(m.method==='thread/items/list'||m.method==='thread/turns/list'||m.method==='thread/unsubscribe')return send({id:m.id,result:{data:[]}});
if(m.method==='turn/steer'){const t=p.input?.[0]?.text;if(t)steeredTexts.push(t);return send({id:m.id,result:{turnId:p.threadId==='root'&&(t==='follow up'||String(t).includes('1.'))?p.expectedTurnId:null}});}
if(m.method==='turn/start'){const t=p.input?.[0]?.text;if(t)startedTexts.push(t);return send({id:m.id,result:{turn:{id:'turn-followup'}}});}
if(m.method==='fixture/event'){send(p.event);return send({id:m.id,result:{}});}
if(m.method==='fixture/raw'){process.stdout.write(p.raw);return send({id:m.id,result:{}});}
if(m.method==='fixture/fault'){fault=p.value;return send({id:m.id,result:{}});}
if(m.method==='fixture/large')return send({id:m.id,result:{payload:'ğ'.repeat(9*1024*1024)}});
if(m.method==='thread/settings/update') {if(fault==='timeout')return; if(fault==='error'){fault=null;return send({id:m.id,error:{message:'policy rejected',code:-32600}});}mode=p.approvalsReviewer==='auto_review'?'auto':p.permissions;
 const s=settings();if(fault==='mismatch')s.approvalsReviewer='user';send({method:'thread/settings/updated',params:{threadId:p.threadId,threadSettings:s}});fault=null;return send({id:m.id,result:{}});}
if(m.id!==undefined&&m.method)send({id:m.id,result:{}});
});
`);
const sessions = new ManualCodexSessions();
const sockets: WebSocket[] = [];
let next = 0;
async function open(
  id: string,
  coordination?: {endpoint:string;script:string;token:string},
  playwright?: {command:string;args:string[]},
  chromeDevTools?: {command:string;args:string[]},
) {
  const endpoint = await sessions.create(id, {executable:process.execPath, cwd:root, env:{}, mode:'ask-for-approval', onThread:() => {}, coordination, playwright, chromeDevTools});
  const socket = new WebSocket(endpoint.url, {headers:{Authorization:`Bearer ${endpoint.token}`}}); sockets.push(socket);
  await once(socket, 'open');
  const pending = new Map<number, (message: any) => void>();
  socket.on('message', bytes => {const message=JSON.parse(bytes.toString());pending.get(message.id)?.(message);});
  const rpc = (method: string, params: any = {}) => new Promise<any>((resolve, reject) => {
    const id=++next; pending.set(id, message=>{pending.delete(id);message.error?reject(new Error(message.error.message)):resolve(message.result);});
    socket.send(JSON.stringify({method,id,params}));
  });
  await rpc('initialize', {clientInfo:{name:'test',version:'1'}});
  await rpc('thread/start', {threadSource:'user'});
  return {socket, rpc, endpoint, session:sessions.get(id)!};
}
try {
  const a=await open('a'), b=await open('b');
  const coordinated = await open('coordinated',{endpoint:'http://127.0.0.1:3456',script:'bridge.mjs',token:'scoped-token'});
  const startup = await coordinated.rpc('fixture/startup');
  assert.equal(startup.token,'scoped-token'); assert.equal(startup.manual,'1'); assert.equal(startup.runtimeToken,undefined);
  assert(startup.args.some((arg:string) => arg.includes('mcp_servers.atris_workspace.command')));
  assert(!startup.args.some((arg:string) => arg.includes('scoped-token')),'Grant must not be placed in argv');
  const browser = await open(
    'browser',
    undefined,
    {command:process.execPath,args:['C:\\test path\\cli.js','--isolated']},
    {command:process.execPath,args:['C:\\test path\\chrome-devtools-mcp.js','--autoConnect']},
  );
  const browserStartup = await browser.rpc('fixture/startup');
  assert(browserStartup.args.includes(`mcp_servers.atris_playwright.command=${JSON.stringify(process.execPath)}`));
  assert(browserStartup.args.includes(`mcp_servers.atris_playwright.args=${JSON.stringify(['C:\\test path\\cli.js','--isolated'])}`));
  assert(browserStartup.args.includes(`mcp_servers.atris_chrome_devtools.command=${JSON.stringify(process.execPath)}`));
  assert(browserStartup.args.includes(`mcp_servers.atris_chrome_devtools.args=${JSON.stringify(['C:\\test path\\chrome-devtools-mcp.js','--autoConnect'])}`));
  assert(browserStartup.args.includes('mcp_servers.atris_chrome_devtools.startup_timeout_sec=30'));
  assert(!startup.args.some((arg:string) => arg.includes('mcp_servers.atris_playwright')), 'Other sessions retain independent MCP configuration');
  assert(!startup.args.some((arg:string) => arg.includes('mcp_servers.atris_chrome_devtools')), 'Other sessions retain independent Chrome DevTools MCP configuration');
  const unauthorized = new WebSocket(a.endpoint.url); let rejected=false;
  unauthorized.on('error', () => {rejected=true;}); await new Promise(resolve => unauthorized.once('close',resolve)); assert.equal(rejected,true);
  const initial=a.session.status();
  assert.equal(a.session.activity().state,'ready','Startup is not a completed task notification');
  const large=await a.rpc('fixture/large');assert.equal(large.payload.length,9*1024*1024,'A fragmented UTF-8 response larger than 16 MiB retains its full frame');
  await assert.rejects(a.session.apply({...initial,mode:'full-access'}), /Scoped full_access confirmation/);
  await assert.rejects(a.session.apply({...initial,mode:'full-access',fullAccessConfirmed:true}), /Scoped full_access confirmation/);
  for (const mode of ['full-access','read-only','approve-for-me','ask-for-approval'] as const) {
    const before=a.session.status();
    const fullAccessArgs = mode === 'full-access'
      ? {
          userId: 'user-a',
          workspaceId: 'ws-a',
          sessionId: 'sess-a',
          policyRevision: 1,
          scope: 'manual' as const,
          fullAccessConfirmation: {
            confirmed: true as const,
            userId: 'user-a',
            workspaceId: 'ws-a',
            sessionId: 'sess-a',
            runtimeType: 'codex' as const,
            policyRevision: 1,
            scope: 'manual' as const,
            confirmedAt: new Date().toISOString(),
          },
        }
      : {};
    const result=await a.session.apply({...before,mode,...fullAccessArgs});
    assert.equal(result.mode,mode); assert.equal(result.applying,false); assert.equal(result.threadId,initial.threadId);
    assert.equal(b.session.status().mode,'ask-for-approval','Other agents retain their own policies');
    await assert.rejects(a.session.apply({...before,mode,...fullAccessArgs}), /changed/);
  }
  await assert.rejects(a.session.apply({...a.session.status(),runtimeId:b.endpoint.runtimeId,mode:'read-only'}), /changed/);
  await a.rpc('fixture/event',{event:{method:'turn/started',params:{threadId:'root',turn:{id:'turn'}}}});
  assert.equal(a.session.activity().steerTurnId, 'turn');
  await a.session.steer('follow up', 'turn');
  await assert.rejects(a.session.steer('follow up', 'other'), /no longer/);
  await assert.rejects(a.session.steer('unexpected', 'turn'), /confirm delivery/);
  await assert.rejects(a.session.apply({...a.session.status(),mode:'read-only'}), /active turn/);
  await a.rpc('fixture/event',{event:{method:'turn/completed',params:{threadId:'root',turn:{id:'turn'}}}});
  assert.equal(a.session.activity().state,'completed');
  await a.rpc('fixture/event',{event:{id:'approval',method:'item/commandExecution/requestApproval',params:{threadId:'root'}}});
  await assert.rejects(a.session.apply({...a.session.status(),mode:'read-only'}), /pending approval/);
  a.socket.send(JSON.stringify({id:'approval',result:{decision:'decline'}}));
  await a.rpc('fixture/event',{event:{method:'serverRequest/resolved',params:{threadId:'root',requestId:'approval'}}});
  assert.equal(a.session.status().available,true);
  // Multiple approvals stay in attention until all are answered; answering in Code clears attention and updates timestamp.
  await a.rpc('fixture/event',{event:{method:'turn/started',params:{threadId:'root',turn:{id:'turn-2'}}}});
  await a.rpc('fixture/event',{event:{id:'app-1',method:'item/commandExecution/requestApproval',params:{threadId:'root'}}});
  assert.equal(a.session.activity().steerTurnId, undefined);
  await assert.rejects(a.session.steer('follow up', 'turn-2'), /no longer/);
  await a.rpc('fixture/event',{event:{id:'app-2',method:'item/fileChange/requestApproval',params:{threadId:'root'}}});
  assert.equal(a.session.activity().state,'attention');
  a.socket.send(JSON.stringify({id:'app-1',result:{decision:'accept'}}));
  await a.rpc('fixture/ping');
  assert.equal(a.session.activity().state,'attention','Remaining approval keeps attention');
  a.socket.send(JSON.stringify({id:'app-2',result:{decision:'accept'}}));
  await a.rpc('fixture/ping');
  assert.equal(a.session.activity().state,'working','Answering final approval in Code returns to working');
  // serverRequest/resolved without threadId still clears matching approval; another threadId does not.
  await a.rpc('fixture/event',{event:{id:'app-3',method:'item/commandExecution/requestApproval',params:{threadId:'root'}}});
  assert.equal(a.session.activity().state,'attention');
  await a.rpc('fixture/event',{event:{method:'serverRequest/resolved',params:{threadId:'other',requestId:'app-3'}}});
  assert.equal(a.session.activity().state,'attention');
  await a.rpc('fixture/event',{event:{method:'serverRequest/resolved',params:{requestId:'app-3'}}});
  assert.equal(a.session.activity().state,'working');
  // thread/status/changed clears stale approval when waitingOnApproval is cleared or thread becomes idle.
  await a.rpc('fixture/event',{event:{id:'app-4',method:'item/commandExecution/requestApproval',params:{threadId:'root'}}});
  await a.rpc('fixture/event',{event:{method:'thread/status/changed',params:{threadId:'root',status:{type:'active',activeFlags:['waitingOnApproval']}}}});
  assert.equal(a.session.activity().state,'attention');
  await a.rpc('fixture/event',{event:{method:'thread/status/changed',params:{threadId:'root',status:{type:'active',activeFlags:[]}}}});
  assert.equal(a.session.activity().state,'working');
  // turn/completed clears any unacknowledged approval so attention never outlives the turn.
  await a.rpc('fixture/event',{event:{id:'app-5',method:'item/commandExecution/requestApproval',params:{threadId:'root'}}});
  assert.equal(a.session.activity().state,'attention');
  await a.rpc('fixture/event',{event:{method:'turn/completed',params:{threadId:'root',turn:{id:'turn-2'}}}});
  assert.equal(a.session.activity().state,'completed');
  assert.equal(a.session.status().available,true);
  await a.rpc('thread/start',{ephemeral:true,threadSource:'thread_title'});
  assert.equal(a.session.status().threadId,'root','Title helper cannot replace the user thread');
  await a.rpc('thread/resume',{threadId:'foreign'});
  assert.equal(a.session.status().available,false);
  await assert.rejects(a.session.apply({...a.session.status(),mode:'read-only'}), /Multiple conversations/);
  await b.rpc('fixture/fault',{value:'mismatch'});
  await assert.rejects(b.session.apply({...b.session.status(),mode:'approve-for-me'}), /different effective/);
  assert.equal(b.session.status().mode,'ask-for-approval','A mismatched result shows the actual reported policy, not the requested one');
  const c=await open('c');
  await c.rpc('fixture/fault',{value:'timeout'});
  const updating=c.session.apply({...c.session.status(),mode:'read-only'});
  await assert.rejects(c.session.apply({
    ...c.session.status(),
    mode: 'full-access',
    userId: 'user-c',
    workspaceId: 'ws-c',
    sessionId: 'sess-c',
    policyRevision: 1,
    scope: 'manual',
    fullAccessConfirmation: {
      confirmed: true,
      userId: 'user-c',
      workspaceId: 'ws-c',
      sessionId: 'sess-c',
      runtimeType: 'codex',
      policyRevision: 1,
      scope: 'manual',
      confirmedAt: new Date().toISOString(),
    },
  }), /already in progress/);
  await assert.rejects(c.rpc('thread/settings/update',{threadId:'root',permissions:':danger-full-access'}),/being updated/);
  await assert.rejects(c.rpc('turn/start',{threadId:'root',input:[]}),/being updated/);
  await assert.rejects(updating,/confirm/);
  assert.equal(c.session.status().mode,undefined,'Timeout invalidates the effective policy claim');
  const d=await open('d');
  await d.rpc('fixture/fault',{value:'error'});
  await assert.rejects(d.session.apply({...d.session.status(),mode:'read-only'}), /policy rejected/);
  const e=await open('e');
  await e.rpc('fixture/fault',{value:'timeout'});
  const disconnected=e.session.apply({...e.session.status(),mode:'read-only'});
  e.socket.terminate(); await assert.rejects(disconnected,/disconnect/);
  assert.equal(effectiveCodexMode({approvalPolicy:'never',approvalsReviewer:'auto_review',sandboxPolicy:{type:'dangerFullAccess'}}),undefined);
  // Sandbox policy casing normalization.
  assert.equal(effectiveCodexMode({approvalPolicy:'never',approvalsReviewer:'user',sandboxPolicy:{type:'danger-full-access'}}),'full-access');
  assert.equal(effectiveCodexMode({approvalPolicy:'never',approvalsReviewer:'user',sandboxPolicy:{type:'danger_full_access'}}),'full-access');
  assert.equal(effectiveCodexMode({approvalPolicy:'on-request',approvalsReviewer:'user',sandboxPolicy:{type:'workspace-write'}}),'ask-for-approval');
  assert.equal(effectiveCodexMode({approvalPolicy:'on-request',approvalsReviewer:'auto_review',sandboxPolicy:{type:'workspace_write'}}),'approve-for-me');
  assert.equal(effectiveCodexMode({approvalPolicy:'on-request',approvalsReviewer:'guardian_subagent',sandboxPolicy:{type:'workspaceWrite'}}),'approve-for-me');
  assert.equal(effectiveCodexMode({approvalPolicy:'on-request',approvalsReviewer:'user',sandboxPolicy:{type:'read-only'}}),'read-only');
  assert.equal(effectiveCodexMode({approvalPolicy:'on-request',approvalsReviewer:'user',sandboxPolicy:{type:'read_only'}}),'read-only');

  // Helper / subagent thread classification covers native multi-agent & Guardian subagents.
  assert.equal(isCodexHelperThread({ id: 'u1', source: 'cli', ephemeral: false }), false);
  assert.equal(isCodexHelperThread({ id: 'u2', source: 'vscode' }), false);
  assert.equal(isCodexHelperThread({ id: 'u3', source: { subAgent: null } }), false);
  assert.equal(isCodexHelperThread({ id: 'u4', source: { custom: 'my_custom_client' } }), false);
  assert.equal(isCodexHelperThread({ id: 'h1', ephemeral: true }), true);
  assert.equal(isCodexHelperThread({ id: 'h2', agentNickname: 'scout' }), true);
  assert.equal(isCodexHelperThread({ id: 'h3', agentRole: 'explorer' }), true);
  assert.equal(isCodexHelperThread({ id: 'h4', source: { subAgent: { thread_spawn: { parent_thread_id: 'root', depth: 1 } } } }), true);
  assert.equal(isCodexHelperThread({ id: 'h5', source: { subAgent: 'review' } }), true);
  assert.equal(isCodexHelperThread({ id: 'h6', source: { custom: 'thread_title' } }), true);
  assert.equal(isCodexHelperThread({ id: 'h7', source: 'compact' }), true);

  // Regression: Codex native subagents (`<- for agents`) and read-only thread inspection
  // must NEVER mark the main session ambiguous, overwrite threadId, drop turn/completed,
  // or fall back to activity state 'unknown'.
  const boundThreads: string[] = [];
  const subEndpoint = await sessions.create('subagent-safe', {
    executable: process.execPath,
    cwd: root,
    env: {},
    mode: 'ask-for-approval',
    onThread: (tid) => { boundThreads.push(tid); },
  });
  const subSocket = new WebSocket(subEndpoint.url, { headers: { Authorization: `Bearer ${subEndpoint.token}` } });
  sockets.push(subSocket);
  await once(subSocket, 'open');
  const subPending = new Map<number, (m: any) => void>();
  subSocket.on('message', bytes => { const m = JSON.parse(bytes.toString()); subPending.get(m.id)?.(m); });
  const subRpc = (method: string, params: any = {}) => new Promise<any>((resolve, reject) => {
    const id = ++next; subPending.set(id, m => { subPending.delete(id); m.error ? reject(new Error(m.error.message)) : resolve(m.result); });
    subSocket.send(JSON.stringify({ method, id, params }));
  });
  const subSession = sessions.get('subagent-safe')!;
  await subRpc('initialize', { clientInfo: { name: 'test', version: '1' } });
  const beforeBindMs = Date.now() - 5;
  await subRpc('thread/start', { threadSource: 'user' });
  assert.equal(subSession.status().available, true);
  assert.equal(subSession.status().threadId, 'root');
  assert.equal(subSession.activity().state, 'ready');
  assert.ok(Date.parse(subSession.activity().at) >= beforeBindMs, 'activityAt refreshes when user thread binds');

  // Main turn starts and server spawns a subagent (`thread/started`)
  await subRpc('fixture/event', { event: { method: 'turn/started', params: { threadId: 'root', turn: { id: 'turn-main' } } } });
  await subRpc('fixture/event', {
    event: {
      method: 'thread/started',
      params: {
        thread: {
          id: 'sub-1',
          source: { subAgent: { thread_spawn: { parent_thread_id: 'root', depth: 1, agent_nickname: 'scout', agent_role: 'explorer' } } },
          agentNickname: 'scout',
          agentRole: 'explorer',
        },
      },
    },
  });
  // TUI reads, lists items, unsubscribes, and even resumes subagent threads (`<- for agents`)
  await subRpc('thread/read', { threadId: 'sub-1' });
  await subRpc('thread/items/list', { threadId: 'sub-1' });
  await subRpc('thread/turns/list', { threadId: 'sub-1' });
  await subRpc('thread/resume', { threadId: 'sub-1' });
  await subRpc('thread/unsubscribe', { threadId: 'sub-1' });
  // Pre-existing subagent resumed before any `thread/started` notification was seen
  await subRpc('thread/resume', { threadId: 'sub-old' });
  // Read-only inspection of another thread must not poison ambiguity
  await subRpc('thread/read', { threadId: 'sub-read' });
  // Error resuming a secondary/missing thread must not poison startupFailure
  await assert.rejects(subRpc('thread/resume', { threadId: 'sub-error' }), /no rollout found/);

  assert.equal(subSession.status().threadId, 'root', 'subagent inspection/resume must never overwrite main threadId');
  assert.equal(subSession.status().mode, 'ask-for-approval', 'subagents must never clear verified permission mode');
  assert.equal(subSession.activity().state, 'working', 'main turn stays working');
  assert.equal(boundThreads.includes('sub-1'), false, 'subagent rollout must not bind as main thread');
  assert.equal(boundThreads.includes('sub-old'), false, 'resumed subagent rollout must not bind as main thread');

  // Main turn completes -> must transition cleanly to completed & available (never stuck in unknown!)
  await subRpc('fixture/event', { event: { method: 'turn/completed', params: { threadId: 'root', turn: { id: 'turn-main' } } } });
  assert.equal(subSession.activity().state, 'completed');
  assert.equal(subSession.status().available, true);
  assert.equal(subSession.status().mode, 'ask-for-approval');

  // Resilient stdout JSONL reader: non-JSON banners, blank lines, BOM/CRLF, arrays/primitives do not kill session.
  const f = await open('resilient');
  await f.rpc('fixture/raw', {raw: '\r\nWARNING: banner line token=super-secret-value\n\uFEFF[1,2,3]\n"str"\n   \n'});
  assert.equal(f.session.isClosed(), false, 'Non-JSON stdout lines must not kill the session');
  assert.equal(f.session.status().available, true);
  await f.rpc('fixture/raw', {raw: '\uFEFF' + JSON.stringify({method:'turn/started',params:{thread_id:'root',turn_id:'snake-turn'}}) + '\r\n'});
  assert.equal(f.session.activity().state, 'working');
  assert.equal(f.session.activity().steerTurnId, 'snake-turn');
  // Non-retriable error clears active/turn state and approvals.
  await f.rpc('fixture/event', {event:{id:'u-input-1',method:'item/requestUserInput',params:{threadId:'root'}}});
  assert.equal(f.session.activity().state, 'attention');
  assert.equal(f.session.activity().steerTurnId, undefined, 'Interactive user-input modal suppresses steerTurnId');
  await f.rpc('fixture/event', {event:{method:'thread/status/changed',params:{threadId:'root',status:{type:'active',activeFlags:['waitingOnUserInput']}}}});
  assert.equal(f.session.activity().state, 'attention', 'waitingOnUserInput activeFlag must keep pending requestUserInput in attention');
  await f.rpc('fixture/event', {event:{method:'error',params:{threadId:'root',willRetry:false}}});
  assert.equal(f.session.activity().state, 'ready');
  assert.equal(f.session.activity().steerTurnId, undefined);
  // Elicitation modal enters attention and resolves cleanly.
  await f.rpc('fixture/event', {event:{method:'turn/started',params:{threadId:'root',turn:{id:'turn-elicit'}}}});
  await f.rpc('fixture/event', {event:{id:'elicit-1',method:'mcp/elicitation',params:{threadId:'root'}}});
  assert.equal(f.session.activity().state, 'attention');
  assert.equal(f.session.activity().steerTurnId, undefined);
  await f.rpc('fixture/event', {event:{method:'serverRequest/resolved',params:{threadId:'root',requestId:'elicit-1'}}});
  assert.equal(f.session.activity().state, 'working');
  assert.equal(f.session.activity().steerTurnId, 'turn-elicit');

  // Single-thread thread/closed followed by fresh explicit user thread/resume does not trigger ambiguity.
  await f.rpc('fixture/event', {event:{method:'thread/closed',params:{threadId:'root'}}});
  await f.rpc('thread/resume', {threadId:'fresh-thread'});
  assert.equal(f.session.status().threadId, 'fresh-thread');
  assert.equal(f.session.status().available, true, 'Fresh user thread after single-thread thread/closed stays unambiguous');
  // Concurrent second thread sets ambiguity, and subsequent thread/closed must NOT clear it.
  await f.rpc('thread/resume', {threadId:'other-thread'});
  assert.equal(f.session.status().available, false);
  await f.rpc('fixture/event', {event:{method:'thread/closed',params:{threadId:'other-thread'}}});
  await f.rpc('thread/resume', {threadId:'post-ambiguous-thread'});
  assert.equal(f.session.status().available, false, 'Sticky ambiguity must not be cleared after concurrent threads');

  // Missing params on initialize and thread/start must not throw TypeError or kill session,
  // and activity() must stay unknown after initialize until thread/start verifies thread + settings.
  const gEndpoint = await sessions.create('no-params', {executable:process.execPath, cwd:root, env:{}, mode:'ask-for-approval', onThread:() => {}});
  const gSocket = new WebSocket(gEndpoint.url, {headers:{Authorization:`Bearer ${gEndpoint.token}`}});
  sockets.push(gSocket);
  await once(gSocket, 'open');
  const gPending = new Map<number, (m: any) => void>();
  gSocket.on('message', bytes => { const m = JSON.parse(bytes.toString()); gPending.get(m.id)?.(m); });
  const gRpc = (method: string) => new Promise<any>((resolve, reject) => {
    const id = ++next; gPending.set(id, m => { gPending.delete(id); m.error ? reject(new Error(m.error.message)) : resolve(m.result); });
    gSocket.send(JSON.stringify({method, id}));
  });
  await gRpc('initialize');
  assert.equal(sessions.get('no-params')?.activity().state, 'unknown', 'initialize alone must not report ready before thread/start');
  await gRpc('thread/start');
  assert.equal(sessions.get('no-params')?.status().available, true, 'Missing params on initialize/thread/start succeeds safely');
  assert.equal(sessions.get('no-params')?.activity().state, 'ready', 'Verified thread/start reports ready');

  // Mid-flow non-blocking & blocking Codex questions (`item/tool/requestUserInput` & `agentMessage.questions`).
  const qClient = await open('midflow-questions');
  await qClient.rpc('fixture/event', { event: { method: 'turn/started', params: { threadId: 'root', turn: { id: 'turn-live' } } } });
  // 1) Non-blocking `item/tool/requestUserInput` (`isBlocking: false`) must NOT stop/block the turn!
  await qClient.rpc('fixture/event', {
    event: {
      id: 42,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'root',
        turnId: 'turn-live',
        itemId: 'item-rui-1',
        isBlocking: false,
        autoResolutionMs: null,
        questions: [
          {
            id: 'q-release',
            header: 'Release',
            question: 'Publish GitHub release automatically?',
            isOther: true,
            isSecret: false,
            options: [
              { label: 'Yes, publish now', description: 'Tag and upload artifacts' },
              { label: 'Keep local only', description: 'Skip remote push' },
            ],
          },
          {
            id: 'q-token',
            header: 'Signing',
            question: 'Optional release passphrase',
            isOther: true,
            isSecret: true,
            options: null,
          },
        ],
      },
    },
  });
  assert.equal(qClient.session.activity().state, 'working', 'Non-blocking requestUserInput keeps turn working');
  assert.equal(qClient.session.activity().steerTurnId, 'turn-live', 'Non-blocking requestUserInput preserves steerTurnId');
  // thread/status/changed with activeFlags: [] must NOT clear non-blocking questions.
  await qClient.rpc('fixture/event', {
    event: { method: 'thread/status/changed', params: { threadId: 'root', status: { type: 'active', activeFlags: [] } } },
  });
  const pendingNonBlocking = qClient.session.pendingQuestions();
  assert.equal(pendingNonBlocking.length, 1);
  assert.equal(pendingNonBlocking[0].id, 'codex-input:number:42');
  assert.equal(pendingNonBlocking[0].nonBlocking, true);
  assert.equal(pendingNonBlocking[0].source, 'rpc');
  assert.equal(pendingNonBlocking[0].questions[1].secret, true);
  assert.equal(pendingNonBlocking[0].questions[1].custom, true);
  assert.deepEqual(pendingNonBlocking[0].questions[1].options, []);
  // Answering from Chat UI sends JSON-RPC response directly to app-server without stopping the turn.
  await qClient.session.replyQuestion('codex-input:number:42', [['Yes, publish now'], ['my-pass']]);
  assert.equal(qClient.session.pendingQuestions().length, 0);
  // Late duplicate response from TUI for rpcId 42 must be dropped cleanly.
  qClient.socket.send(JSON.stringify({ id: 42, result: { answers: { 'q-release': { answers: ['Keep local only'] } } } }));
  const recAfterRpc = await qClient.rpc('fixture/recorded');
  assert.equal(recAfterRpc.receivedResponses.length, 1, 'Duplicate TUI response must be dropped after Chat reply');
  assert.deepEqual(recAfterRpc.receivedResponses[0], {
    id: 42,
    result: {
      answers: {
        'q-release': { answers: ['Yes, publish now'] },
        'q-token': { answers: ['my-pass'] },
      },
    },
  });

  // Reused numeric rpcId 42 on a subsequent approval must NOT be dropped by stale locallyResolvedRpcKeys!
  await qClient.rpc('fixture/event', { event: { id: 42, method: 'item/commandExecution/requestApproval', params: { threadId: 'root' } } });
  assert.equal(qClient.session.activity().state, 'attention');
  qClient.socket.send(JSON.stringify({ id: 42, result: { decision: 'accept' } }));
  const recAfterReusedApproval = await qClient.rpc('fixture/recorded');
  assert.equal(recAfterReusedApproval.receivedResponses.length, 2, 'Reused approval rpcId must forward TUI response');
  assert.equal(qClient.session.activity().state, 'working');

  // Numeric id 7 and string id "7" must never collide in pendingUserInputs.
  await qClient.rpc('fixture/event', {
    event: { id: 7, method: 'item/tool/requestUserInput', params: { threadId: 'root', turnId: 'turn-live', itemId: 'i-num', isBlocking: false, questions: [{ id: 'a', header: 'Num', question: 'Numeric ID?', isOther: true, isSecret: false, options: null }] } },
  });
  await qClient.rpc('fixture/event', {
    event: { id: '7', method: 'item/tool/requestUserInput', params: { threadId: 'root', turnId: 'turn-live', itemId: 'i-str', isBlocking: false, questions: [{ id: 'b', header: 'Str', question: 'String ID?', isOther: true, isSecret: false, options: null }] } },
  });
  assert.equal(qClient.session.pendingQuestions().length, 2, 'Numeric 7 and string "7" coexist without colliding');
  await qClient.session.replyQuestion('codex-input:number:7', [['num-ok']]);
  await qClient.session.replyQuestion('codex-input:string:7', [['str-ok']]);
  assert.equal(qClient.session.pendingQuestions().length, 0);

  // 2) Blocking `item/tool/requestUserInput` (`isBlocking: true`) enters attention and restores working on Chat reply.
  await qClient.rpc('fixture/event', {
    event: {
      id: 'rpc-block-1',
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'root',
        turnId: 'turn-live',
        itemId: 'item-rui-2',
        isBlocking: true,
        autoResolutionMs: null,
        questions: [
          {
            id: 'q-mode',
            header: 'Mode',
            question: 'Choose target mode',
            isOther: false,
            isSecret: false,
            options: [{ label: 'Safe', description: 'Recommended' }, { label: 'Fast', description: 'Skip extra check' }],
          },
        ],
      },
    },
  });
  assert.equal(qClient.session.activity().state, 'attention');
  assert.equal(qClient.session.activity().steerTurnId, undefined);
  await assert.rejects(qClient.session.replyQuestion('codex-input:string:rpc-block-1', [['Invalid']]), /listed options/);
  assert.throws(() => qClient.session.dismissQuestion('codex-input:string:rpc-block-1'), /cannot be dismissed/);
  await qClient.session.replyQuestion('codex-input:string:rpc-block-1', [['Safe']]);
  assert.equal(qClient.session.activity().state, 'working');
  assert.equal(qClient.session.activity().steerTurnId, 'turn-live');

  // 3) Async follow-up questions attached to `item/completed` `agentMessage.questions` steer mid-turn without interrupting.
  await qClient.rpc('fixture/event', {
    event: {
      method: 'item/completed',
      params: {
        threadId: 'root',
        turnId: 'turn-live',
        item: {
          type: 'agentMessage',
          id: 'msg-async-1',
          text: 'Senden beklediğim iki onay var.',
          delivery: 'async',
          questions: [
            { title: 'Push main branch?', options: ['Yes', 'No'] },
            { title: 'Create GitHub release?', options: ['Yes', 'Wait'] },
          ],
        },
      },
    },
  });
  assert.equal(qClient.session.activity().state, 'working');
  const pendingAsync = qClient.session.pendingQuestions();
  assert.equal(pendingAsync.length, 1);
  assert.equal(pendingAsync[0].id, 'codex-async:msg-async-1');
  assert.equal(pendingAsync[0].nonBlocking, true);
  assert.equal(pendingAsync[0].source, 'async_followup');
  await qClient.session.replyQuestion('codex-async:msg-async-1', [['Yes'], ['Wait']]);
  assert.equal(qClient.session.pendingQuestions().length, 0);
  const recAfterSteer = await qClient.rpc('fixture/recorded');
  assert.equal(recAfterSteer.steeredTexts.length, 1, 'Active-turn async follow-up delivers via turn/steer without stopping');
  assert.match(recAfterSteer.steeredTexts[0], /Push main branch\?/);
  assert.match(recAfterSteer.steeredTexts[0], /Wait/);

  // 4) Async follow-up questions emitted right before turn/completed survive turn end and start a follow-up turn on reply.
  await qClient.rpc('fixture/event', {
    event: {
      method: 'item/completed',
      params: {
        threadId: 'root',
        turnId: 'turn-live',
        item: {
          type: 'agentMessage',
          id: 'msg-async-2',
          text: 'Final summary with follow-up',
          questions: [{ title: 'Deploy to staging?', options: ['Deploy', 'Skip'] }],
        },
      },
    },
  });
  await qClient.rpc('fixture/event', { event: { method: 'turn/completed', params: { threadId: 'root', turn: { id: 'turn-live' } } } });
  assert.equal(qClient.session.pendingQuestions().length, 1, 'Async follow-up questions survive turn/completed');
  await qClient.session.replyQuestion('codex-async:msg-async-2', [['Deploy']]);
  const recAfterStart = await qClient.rpc('fixture/recorded');
  assert.equal(recAfterStart.startedTexts.length, 1, 'Post-turn async follow-up delivers via turn/start');
  assert.match(recAfterStart.startedTexts[0], /Deploy to staging\?/);

  // 5) Dismissing an async follow-up clears it cleanly.
  await qClient.rpc('fixture/event', {
    event: {
      method: 'item/completed',
      params: {
        threadId: 'root',
        turnId: 'turn-live',
        item: { type: 'agentMessage', id: 'msg-async-3', text: 'Optional', questions: [{ title: 'Skip me?', options: null }] },
      },
    },
  });
  assert.equal(qClient.session.pendingQuestions().length, 1);
  qClient.session.dismissQuestion('codex-async:msg-async-3');
  assert.equal(qClient.session.pendingQuestions().length, 0);

  console.log('Live permission protocol + Codex mid-flow questions tests passed.');
} finally {for(const socket of sockets)socket.terminate();await sessions.closeAll();fs.rmSync(root,{recursive:true,force:true});}

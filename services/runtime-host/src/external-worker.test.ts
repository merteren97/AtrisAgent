import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import type { TaskCreated } from '@atris-agent-code/event-schema';
import { RuntimeHost } from './runtime-host';
import { RuntimeHostV2 } from './runtime-host-v2';
import { RuntimeHostV3 } from './runtime-host-v3';
import { externalWorkerLink } from './external-worker';

function setup(t: TestContext, role = 'reviewer', Host: typeof RuntimeHost = RuntimeHost, profileId?:string) {
  const cwd = mkdtempSync(join(tmpdir(), 'atris-worker-'));
  const bus = new LocalEventBus();
  const finished: string[] = [];
  const results: unknown[] = [];
  const leases: string[] = [];
  const manager = {
    async getTask() {return {missionId:'m',assignedRole:role,agentProfileId:profileId,title:'Check task',description:'Check the login flow.',assignedAgentId:'agent'};},
    async getMission() {return {workspaceId:'workspace',automationPolicy:{profile:'ask'}};},
    async getWorkspace() {return {path:process.cwd()};},
    async createWorktreeForTask() {return cwd;},
    async resolveRoleExecutionPolicy() {return undefined;},
    async listTasks() {return [];},
    async claimTaskAttempt() {return {id:'attempt',attemptNumber:1};},
    async markTaskAttemptRunning() {return true;},
    async finishTaskAttempt(_id:string,status:string) {finished.push(status);return true;},
    async heartbeatTaskAttempt(id:string) {leases.push(id);return true;},
    async expireStaleTaskAttempts() {return [];},
  };
  const host = new Host(bus,{workspaceManager:manager as never,watchdogInterval:0});
  t.after(async()=>{await host.stopAll();rmSync(cwd,{force:true,recursive:true});});
  bus.on('task_completed',e=>{results.push(e);});
  bus.on('task_failed',e=>{results.push(e);});
  const event:TaskCreated = {id:'event',missionId:'m',runId:'run',taskId:'task',type:'task_created',
    assignedRole:role,title:'Check task',agentInstanceId:'agent',timestamp:new Date().toISOString()};
  return {host,finished,results,event,leases,cwd};
}

test('explicit roles fail closed on empty, restricted, or unavailable bindings', async t=>{
  assert.equal(externalWorkerLink({'profile:one':'specific',builder:'team'},'builder','one'),'specific');
  assert.equal(externalWorkerLink({builder:'team'},'researcher','two'),undefined);
  assert.throws(()=>externalWorkerLink({builder:'team'},'builder','one',{allowedRuntimeTypes:['codex']}),/restricts/);
  assert.throws(()=>externalWorkerLink({builder:''},'builder','one'),/Invalid/);
  const {host,event} = setup(t);
  host.setMissionRoutingPreference('m',{externalMcpRoles:{reviewer:'link'}});
  await assert.rejects(host.handleTaskCreated(event),/external MCP worker is unavailable/);
});

test('persisted reviewer binding uses the normal task lifecycle and quality instructions', async t=>{
  const {host,event,results,finished}=setup(t);
  const report=JSON.stringify({type:'quality_result',version:1,role:'reviewer',verdict:'fail',summary:'Broken login',evidence:[],findings:['Failure']});
  host.setExternalWorker(async input=>{
    assert.equal(input.linkId,'link');
    assert.equal(input.role,'reviewer');
    assert.equal(input.workspaceId,'workspace');
    assert.equal(input.cwd,process.cwd());
    assert.match(input.prompt,/quality_result/);
    return report;
  }, missionId=>missionId==='m'?{reviewer:'link'}:undefined);
  await host.handleTaskCreated({...event,assignedRole:'builder'});
  await setImmediate();
  assert.equal(host.getLastDispatchTrace('m','task')?.route.adapterId,'external_mcp');
  assert.deepEqual(finished,['completed']);
  assert.equal(results.length,1);
  assert.equal((results[0] as any).attemptId,'attempt');
  assert.equal((results[0] as any).result,report);
});

test('builder receives only an isolated cwd, stays leased, and cannot complete after cancellation',async t=>{
  const {host,event,results,finished,cwd,leases}=setup(t,'builder');
  let release!: (text:string)=>void;
  let signal: AbortSignal|undefined;
  host.setMissionRoutingPreference('m',{externalMcpRoles:{builder:'worker'}});
  host.setExternalWorker(async input=>{
    assert.equal(input.cwd,cwd);
    signal=input.signal;
    return new Promise(resolve=>{release=resolve;});
  });
  await host.handleTaskCreated(event);
  await host.runSessionWatchdog();
  assert.deepEqual(leases,['attempt']);
  await host.stopMission('m','run');
  assert(signal?.aborted);
  release('late');
  await setImmediate();
  assert.deepEqual(finished,['cancelled']);
  assert.equal(results.length,0);
});

test('worker failures do not reroute to CLI or resubmit an external operation',async t=>{
  const {host,event,results,finished}=setup(t);
  let calls=0;
  host.setMissionRoutingPreference('m',{externalMcpRoles:{reviewer:'link'}});
  host.setExternalWorker(async()=>{calls++;throw Error('HTTP 429 rate limit');});
  await host.handleTaskCreated(event);
  await setImmediate();
  assert.equal(calls,1);
  assert.deepEqual(finished,['failed']);
  assert.equal((results[0] as any).type,'task_failed');
});

for (const Host of [RuntimeHostV2, RuntimeHostV3]) {
  test(Host.name + ' binds the persisted specialist before the team role', async t=>{
    const {host,event,finished}=setup(t,'researcher',Host,'research-specialist');
    host.setAgentProfiles([{id:'research-specialist',role:'researcher',name:'Research Specialist',
      instructions:'List sources and open questions.',capabilities:[]}]);
    host.setMissionRoutingPreference('m',{scopeRole:'subagents',externalMcpRoles:{
      researcher:'team-route', 'profile:research-specialist':'specialist-route',
    }});
    host.setExternalWorker(async input=>{
      assert.equal(input.linkId,'specialist-route');
      assert.equal(input.profileId,'research-specialist');
      assert.match(input.prompt,/List sources and open questions/);
      return 'Research complete';
    });
    await host.handleTaskCreated(event);
    await setImmediate();
    assert.deepEqual(finished,['completed']);
    const trace=host.getLastDispatchTrace('m','task');
    assert.equal(trace?.agentProfileId,'research-specialist');
    assert.equal(trace?.route.runtimeModelId,'specialist-route');
    assert.equal(trace?.route.adapterId,'external_mcp');
  });
}

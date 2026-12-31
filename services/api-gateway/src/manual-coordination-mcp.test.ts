import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WorkerExchange } from './worker-exchange';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { installManualCoordinationCallRoute, manualCoordination } from './manual-coordination';
import { ManualIntegrationGateway } from './manual-integration-gateway';
import { PlanningStore } from './planning-store';

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'atris-mcp-integration-'));
  const app = express();
  installManualCoordinationCallRoute(app,express.json({limit:'32kb'}));
  let server!: ReturnType<typeof app.listen>;
  await new Promise<void>((resolve,reject) => { server = app.listen(0,'127.0.0.1',error => error ? reject(error) : resolve()); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server address');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../coordination-mcp/src/control-plane-bridge.mjs');
  const scopes = new Map<string,any>();
  const integration = new ManualIntegrationGateway({
    openGithub: async scope => { const key = `fixture-${scope.agentId}`; scopes.set(key,scope); return key; },
    listTools: (key, scope) => { assert.deepEqual(scope,scopes.get(key)); return [{name:'github__list_issues',inputSchema:{type:'object'}}] as any; },
    callTool: async (key, scope, name) => { assert.deepEqual(scope,scopes.get(key)); return {content:[{type:'text',text:`${name}:${scope.agentId}`}]}; },
    close: async key => { scopes.delete(key); }, closeAll: async () => { scopes.clear(); },
  }, async () => 'fixture');
  manualCoordination.setIntegrationGateway(integration);
  const planningStore = new PlanningStore((id) => (id === 'ws-manual' ? { id: 'ws-manual', path: root } : undefined));
  const manualPlan = planningStore.create('ws-manual', { id: 'manual-plan', title: 'Manual Plan', content: '# Manual Plan\n\nStart.\n' });
  manualCoordination.setPlanningStore(planningStore, (cwd) => (path.resolve(cwd) === path.resolve(root) ? 'ws-manual' : undefined));
  manualCoordination.configure({endpoint,script});
  const a = manualCoordination.issue({id:'a',cwd:root,name:'A',runtimeType:'codex'});
  const b = manualCoordination.issue({id:'b',cwd:root,name:'B',runtimeType:'claude'});
  const clients: Client[] = [];
  try {
    const connect = async (token:string) => {
      const client = new Client({name:'test',version:'1.0'});
      const transport = new StdioClientTransport({command:process.execPath,args:[script],env:{...process.env as Record<string,string>,ATRIS_CONTROL_PLANE_URL:endpoint,ATRIS_CONTROL_PLANE_TOKEN:token,ATRIS_MANUAL_COORDINATION:'1',ATRIS_RUNTIME_TOKEN:''}});
      await client.connect(transport); clients.push(client); return client;
    };
    const first = await connect(a.token), second = await connect(b.token);
    const exchange=new WorkerExchange();
    manualCoordination.setSubagentManager({exchange} as any);
    const token=exchange.open('a','worker','Builder',()=>{});
    const worker=await connect(token);
    const workerTools=(await worker.listTools()).tools.map(t=>t.name);
    assert(workerTools.includes('agent_ask')&&!workerTools.includes('agent_spawn')&&!workerTools.includes('workspace_claim_paths'));
    assert((await worker.callTool({name:'agent_spawn',arguments:{}})).isError);
    const ask=await worker.callTool({name:'agent_ask',arguments:{question:'Which branch?'}});
    assert(!ask.isError);
    const [question]=exchange.questions('a');
    const reply={name:'agent_answer',arguments:{questionId:question.questionId,answers:[['main']]}};
    assert((await second.callTool(reply)).isError);
    assert(!(await first.callTool(reply)).isError);
    const received=await worker.callTool({name:'agent_wait_answer',arguments:{questionId:question.questionId}});
    assert.match(JSON.stringify(received.content),/main/);
    assert(!workerTools.includes('agent_escalate'));
    await worker.callTool({name:'agent_request_input',arguments:{question:'Which platform?'}});
    const [incoming]=exchange.questions('a');
    assert.deepEqual(exchange.questions('a',true),[]);
    const forward={name:'agent_escalate',arguments:{questionId:incoming.questionId}};
    assert((await worker.callTool(forward)).isError);
    assert((await second.callTool(forward)).isError);
    assert(!(await first.callTool(forward)).isError);
    await exchange.answer('a',incoming.questionId,[['desktop']],true);
    assert.match(JSON.stringify((await worker.callTool({...forward,name:'agent_wait_answer'})).content),/desktop/);
    exchange.close(token);
    assert((await worker.callTool({name:'agent_list',arguments:{}})).isError);
    manualCoordination.setSubagentManager(undefined);
    const scope=manualCoordination.issue({id:'planning-test',cwd:root,name:'Plan',runtimeType:'codex',workspaceId:'ws-manual',planId:manualPlan.id});
    const coordinator=await connect(scope.token);
    const available=(await coordinator.listTools()).tools.map(t=>t.name);
    for (const name of ['agent_spawn','agent_status','agent_result','agent_questions','agent_escalate','workspace_get_rules','plan_read','board_edit','github__list_issues']) assert(available.includes(name),name);
    assert(!(await coordinator.callTool({name:'plan_read',arguments:{path:'plan.md'}})).isError);
    assert((await coordinator.callTool({name:'plan_read',arguments:{path:'plan.md',planId:'another'}})).isError);
    manualCoordination.revokeToken(scope.token);
    assert((await coordinator.callTool({name:'plan_read',arguments:{path:'plan.md'}})).isError);
    const tools = await first.listTools();
    assert(tools.tools.some(tool => tool.name === 'workspace_claim_paths'));
    assert(tools.tools.some(tool => tool.name === 'github__list_issues'));
    assert(tools.tools.some(tool => tool.name === 'plan_patch') && tools.tools.some(tool => tool.name === 'board_edit'));
    const planReadRes = await first.callTool({
      name: 'plan_read',
      arguments: { planId: manualPlan.id, path: 'plan.md' },
    });
    assert.equal(planReadRes.isError, undefined);
    const planReadText = (planReadRes.content as any)[0].text as string;
    // Test 1: Compact JSON output (no pretty-print indentation)
    assert.equal(planReadText.includes('\n  "'), false);
    const planReadJson = JSON.parse(planReadText);
    const planPatchRes = await first.callTool({
      name: 'plan_patch',
      arguments: { planId: manualPlan.id, path: 'plan.md', expectedRevision: planReadJson.revision, mode: 'append', content: 'Appended via manual atris_workspace.' },
    });
    assert.equal(planPatchRes.isError, undefined);
    assert.match(planningStore.readDocument('ws-manual', manualPlan.id, 'plan.md').content, /Appended via manual atris_workspace\./);
    const crossWsRes = await first.callTool({
      name: 'plan_read',
      arguments: { workspaceId: 'other-ws', planId: manualPlan.id, path: 'plan.md' },
    });
    assert.equal(crossWsRes.isError, true);
    const github = await first.callTool({name:'github__list_issues',arguments:{}});
    assert.match(JSON.stringify(github.content),/github__list_issues:a/);
    const secondGithub = await second.callTool({name:'github__list_issues',arguments:{}});
    assert.match(JSON.stringify(secondGithub.content),/github__list_issues:b/);
    const unknown = await fetch(`${endpoint}/api/internal/manual-coordination/call`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${a.token}`},body:JSON.stringify({tool:'integration_call',arguments:{name:'github__delete_repository',arguments:{}}})});
    assert.equal(unknown.status,400);
    assert(tools.tools.some(tool => tool.name === 'agent_spawn'));
    assert(tools.tools.some(tool => tool.name === 'agent_list_models'));
    assert(tools.tools.some(tool => tool.name === 'agent_send_message'));
    assert(tools.tools.some(tool => tool.name === 'agent_await'));
    assert.equal((await first.callTool({name:'workspace_claim_paths',arguments:{paths:['x.ts'],intent:'edit'}})).isError,undefined);
    assert.equal((await second.callTool({name:'workspace_claim_paths',arguments:{paths:['x.ts'],intent:'edit'}})).isError,true);
    await first.callTool({name:'workspace_send_message',arguments:{toAgentId:'b',body:'hello'}});
    const result = await second.callTool({name:'workspace_read_messages'});
    assert.match(JSON.stringify(result.content),/hello/);
    const forbidden = await fetch(`${endpoint}/api/internal/manual-coordination/call`,{method:'POST',headers:{Origin:'https://example.com','Content-Type':'application/json',Authorization:`Bearer ${a.token}`},body:'{"tool":"heartbeat"}'});
    assert.equal(forbidden.status,403);

    // Verify access control propagation on coordination grants -> subagentParent()
    const roGrant = manualCoordination.issue({ id: 'ro-agent', cwd: root, name: 'ReadOnly', runtimeType: 'codex', mcpAccess: 'read' });
    const roParent = manualCoordination.subagentParent(`Bearer ${roGrant.token}`);
    assert.equal(roParent.maxAccessMode, 'read-only');
    assert.equal(roParent.allowDelegation, true);
    const rwParent = manualCoordination.subagentParent(`Bearer ${a.token}`);
    assert.equal(rwParent.maxAccessMode, 'workspace-write');

    // Test 2: atris_tools_find (search + describe:true)
    const findRes = await first.callTool({ name: 'atris_tools_find', arguments: { query: 'board' } });
    assert.equal(findRes.isError, undefined);
    const findText = (findRes.content as any)[0].text as string;
    assert.match(findText, /board_read/);
    assert.match(findText, /board_edit/);
    const describeRes = await first.callTool({ name: 'atris_tools_find', arguments: { name: 'board_edit', describe: true } });
    assert.equal(describeRes.isError, undefined);
    const describeText = (describeRes.content as any)[0].text as string;
    assert.match(describeText, /durationMs|killSwitch|commitRef/);

    // Test 3: atris_tool_call (plan_list & github__list_issues)
    const callPlanList = await first.callTool({ name: 'atris_tool_call', arguments: { name: 'plan_list', arguments: {} } });
    assert.equal(callPlanList.isError, undefined);
    assert.match((callPlanList.content as any)[0].text, new RegExp(manualPlan.id));
    const callGh = await first.callTool({ name: 'atris_tool_call', arguments: { name: 'github__list_issues', arguments: {} } });
    assert.equal(callGh.isError, undefined);
    assert.match(JSON.stringify(callGh.content), /github__list_issues:a/);

    // Test 4: atris_batch sequential pipeline with $steps piping + omitResult + select
    const batchSeq = await first.callTool({
      name: 'atris_batch',
      arguments: {
        steps: [
          {
            id: 's1',
            tool: 'board_read',
            arguments: { planId: manualPlan.id, compact: true },
            omitResult: true,
          },
          {
            id: 's2',
            tool: 'board_edit',
            arguments: {
              planId: manualPlan.id,
              expectedRevision: '$steps.s1.revision',
              edits: [{ op: 'add_section', section: { id: 'batch-sec', title: 'Batch Timeline', kind: 'timeline' } }],
            },
            select: ['revision'],
          },
          {
            id: 's3',
            tool: 'board_edit',
            arguments: {
              planId: manualPlan.id,
              expectedRevision: '$steps.s2.revision',
              edits: [{ op: 'add_item', sectionId: 'batch-sec', item: { id: 'batch-item-1', title: 'Created in 1 turn' } }],
            },
            select: ['revision'],
          },
        ],
      },
    });
    assert.equal(batchSeq.isError, undefined, JSON.stringify(batchSeq.content));
    const batchSeqJson = JSON.parse((batchSeq.content as any)[0].text);
    const seqResults = batchSeqJson.steps ?? batchSeqJson.results ?? [];
    assert.equal(seqResults.length, 3);
    assert.equal(seqResults[0].result, undefined);
    assert.deepEqual(Object.keys(seqResults[1].result ?? {}), ['revision']);
    assert.deepEqual(Object.keys(seqResults[2].result ?? {}), ['revision']);
    const savedBoard = planningStore.readBoard('ws-manual', manualPlan.id)!;
    const batchSection = savedBoard.board.sections.find((s) => s.id === 'batch-sec');
    assert.ok(batchSection, 'Expected batch-sec to exist on board');
    assert.ok(batchSection.items?.some((i) => i.id === 'batch-item-1'), 'Expected batch-item-1 to exist in batch-sec');

    // Test 5: atris_batch parallel mode
    const batchPar = await first.callTool({
      name: 'atris_batch',
      arguments: {
        parallel: true,
        steps: [
          { id: 'p1', tool: 'plan_list', arguments: {} },
          { id: 'p2', tool: 'workspace_get_state', arguments: {} },
          { id: 'p3', tool: 'github__list_issues', arguments: {} },
        ],
      },
    });
    assert.equal(batchPar.isError, undefined, JSON.stringify(batchPar.content));
    const batchParJson = JSON.parse((batchPar.content as any)[0].text);
    const parResults = batchParJson.steps ?? batchParJson.results ?? [];
    assert.equal(parResults.length, 3);
    assert.ok(parResults.every((r: any) => r.ok !== false && !r.isError));

    // Test 6: atris_batch security (read-only grant rejected on mutating board_edit, nested atris_batch rejected)
    const roClient = await connect(roGrant.token);
    const roBatchRes = await roClient.callTool({
      name: 'atris_batch',
      arguments: {
        steps: [
          {
            id: 'mut',
            tool: 'board_edit',
            arguments: {
              planId: manualPlan.id,
              expectedRevision: savedBoard.revision,
              edits: [{ op: 'add_section', section: { id: 'ro-sec', title: 'Forbidden', kind: 'note' } }],
            },
          },
        ],
      },
    });
    const roBatchText = (roBatchRes.content as any)[0].text as string;
    const roBatchJson = JSON.parse(roBatchText);
    assert.ok(roBatchRes.isError || roBatchJson.ok === false || roBatchJson.steps?.[0]?.ok === false || roBatchJson.results?.[0]?.ok === false, 'Expected read-only grant to fail mutating board_edit inside atris_batch');
    assert.equal(planningStore.readBoard('ws-manual', manualPlan.id)?.board.sections.some((s) => s.id === 'ro-sec'), false);

    const nestedBatchRes = await first.callTool({
      name: 'atris_batch',
      arguments: {
        steps: [{ id: 'n1', tool: 'atris_batch', arguments: { steps: [{ tool: 'plan_list', arguments: {} }] } }],
      },
    });
    const nestedBatchJson = JSON.parse((nestedBatchRes.content as any)[0].text);
    assert.ok(nestedBatchRes.isError || nestedBatchJson.ok === false || nestedBatchJson.steps?.[0]?.ok === false || nestedBatchJson.results?.[0]?.ok === false, 'Expected nested atris_batch to be rejected');

    manualCoordination.revokeToken(roGrant.token);

    console.log('Manual coordination MCP transport passed');
  } finally {
    await Promise.all(clients.map(client => client.close()));
    manualCoordination.configure(undefined);
    manualCoordination.setIntegrationGateway(undefined);
    manualCoordination.setPlanningStore(undefined);
    await integration.closeAll();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(root,{recursive:true,force:true});
  }
}
void run();

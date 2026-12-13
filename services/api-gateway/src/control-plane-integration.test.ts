import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ControlPlaneGrantRegistry } from './control-plane-grants';
import { installControlPlaneRoutes } from './control-plane-router';
import { PlanningStore } from './planning-store';

const grants = new ControlPlaneGrantRegistry();
const grant = grants.issue({agentInstanceId:'worker',missionId:'mission',taskId:'task',role:'builder'});
let identity:any;
const integrations = {
  list: async (value:any) => { identity = value; return [{name:'github__list_issues',description:'List issues',inputSchema:{type:'object',properties:{}}}]; },
  call: async (value:any,name:string) => { assert.equal(value.agentId,'worker'); assert.equal(name,'github__list_issues'); return {content:[{type:'text',text:'fixture issues'}]}; },
};
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-cp-planning-'));
const planningStore = new PlanningStore((id) => (id === 'ws-cp' ? { id: 'ws-cp', path: tempRoot } : undefined));
const createdPlan = planningStore.create('ws-cp', { id: 'cp-plan', title: 'CP Plan', content: '# CP Plan\n\nInitial.\n' });
const app = express(); app.use(express.json());
installControlPlaneRoutes(app,{grants,integrations,planningStore,coordination:{getWorkspaceRules:async()=>({ok:true})} as any,eventBus:{} as any,workspaceManager:{} as any} as any);
const server = app.listen(0,'127.0.0.1');
const client = new Client({name:'test',version:'1'});
const planningClient = new Client({name:'planning-test',version:'1'});
try {
  await new Promise<void>(resolve => server.once('listening',resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const script = path.resolve(currentDir, '../../coordination-mcp/src/control-plane-bridge.mjs');
  const transport = new StdioClientTransport({command:process.execPath,args:[script],env:{...process.env as Record<string,string>,ATRIS_CONTROL_PLANE_URL:origin,ATRIS_CONTROL_PLANE_TOKEN:grant.token,ATRIS_MANUAL_COORDINATION:'0',ATRIS_RUNTIME_TOKEN:''}});
  await client.connect(transport);
  const listedTools = (await client.listTools()).tools;
  assert(listedTools.some(tool => tool.name === 'github__list_issues'));
  for (const readOnlyName of ['agent_get_context', 'agent_list', 'agent_read_messages', 'agent_await', 'workspace_get_rules', 'agent_list_models', 'artifact_list', 'artifact_read', 'task_get_changed_files', 'task_get_diff']) {
    const toolDef = listedTools.find(tool => tool.name === readOnlyName);
    assert(toolDef, `Expected bridge tool ${readOnlyName} to be listed`);
    assert.equal(toolDef.annotations?.readOnlyHint, true, `Expected ${readOnlyName} to expose readOnlyHint annotation`);
  }
  for (const writeName of ['agent_steer', 'agent_stop', 'task_revise', 'plan_mutate']) {
    assert(listedTools.some(tool => tool.name === writeName), `Expected bridge tool ${writeName} to be listed`);
  }
  assert.equal(identity.agentId,'worker'); assert.equal(identity.cwd,'mission'); assert(!identity.sessionKey.includes(grant.token));
  const response = await client.callTool({name:'github__list_issues',arguments:{}});
  assert.match(JSON.stringify(response.content),/fixture issues/);
  grants.revokeAgent('worker');
  const revoked = await client.callTool({name:'github__list_issues',arguments:{}});
  assert.equal(revoked.isError,true);

  // planning_only grant: exposes ONLY planning tools + workspace_get_rules, blocks agent_spawn & planId override
  const planningGrant = grants.issue({
    agentInstanceId: 'planner-1',
    missionId: 'planning-only-1',
    taskId: 'planning-turn-1',
    role: 'researcher',
    planningScope: { workspaceId: 'ws-cp', planId: createdPlan.id, mode: 'planning_only' },
  });
  const planningTransport = new StdioClientTransport({
    command: process.execPath,
    args: [script],
    env: { ...process.env as Record<string, string>, ATRIS_CONTROL_PLANE_URL: origin, ATRIS_CONTROL_PLANE_TOKEN: planningGrant.token, ATRIS_MANUAL_COORDINATION: '0', ATRIS_RUNTIME_TOKEN: '' },
  });
  await planningClient.connect(planningTransport);
  const planningTools = (await planningClient.listTools()).tools.map((t) => t.name);
  assert(planningTools.includes('plan_read') && planningTools.includes('plan_patch') && planningTools.includes('board_edit'));
  assert(!planningTools.includes('agent_spawn') && !planningTools.includes('github__list_issues'));

  const readRes = await planningClient.callTool({ name: 'plan_read', arguments: { path: 'plan.md' } });
  const readJson = JSON.parse((readRes.content as any)[0].text);
  assert.match(readJson.content, /Initial\./);

  const patchRes = await planningClient.callTool({
    name: 'plan_patch',
    arguments: { path: 'plan.md', expectedRevision: readJson.revision, mode: 'patch', patches: [{ find: 'Initial.', replace: 'Updated via MCP.' }] },
  });
  assert.equal(patchRes.isError, undefined);
  assert.match(planningStore.readDocument('ws-cp', createdPlan.id, 'plan.md').content, /Updated via MCP\./);

  const overrideRes = await planningClient.callTool({ name: 'plan_read', arguments: { path: 'plan.md', planId: 'other-plan' } });
  assert.equal(overrideRes.isError, true);

  const spawnBlocked = await fetch(`${origin}/api/internal/control-plane/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${planningGrant.token}` },
    body: JSON.stringify({ tool: 'agent_spawn', arguments: { role: 'builder', instruction: 'nope' } }),
  });
  assert.equal(spawnBlocked.status, 403);
  console.log('Orchestrator integration MCP transport passed');
} finally {
  await client.close();
  await planningClient.close().catch(() => undefined);
  await new Promise<void>(resolve => server.close(() => resolve()));
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

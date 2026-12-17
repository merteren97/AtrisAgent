import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { createToolInstaller, installRuntimeSetupRoutes } from './runtime-installer';

test('installed tools are left alone, concurrent requests share a single install and discovery', async () => {
  const calls:string[]=[];
  const available=new Set<string>(['codex']);
  const ensure=createToolInstaller(async key=>available.has(key)?key:undefined, async id=>{
    calls.push(id);
    available.add('node');
  });
  assert.equal(await ensure('codex'),'codex');
  assert.deepEqual(await Promise.all([ensure('node'),ensure('node')]),['node','node']);
  assert.deepEqual(calls,['OpenJS.NodeJS.LTS']);
  assert.equal(await ensure('node'),'node');
  assert.equal(calls.length,1);
});

test('an installer exit alone is insufficient and a failed attempt can be retried', async () => {
  let attempts=0;
  const ensure=createToolInstaller(async ()=>attempts===2?'uvx':undefined,async id=>{
    assert.equal(id,'astral-sh.uv');
    attempts++;
  });
  await assert.rejects(ensure('uv'),/uvx unavailable/);
  assert.equal(await ensure('uv'),'uvx');
});

test('missing WinGet provides actionable guidance and does not report success',async()=>{
  const ensure=createToolInstaller(async()=>undefined,async()=>{throw Error('WinGet missing');});
  await assert.rejects(ensure('node'),/Node.js and npm unavailable.*WinGet missing/);
});

test('only known CLI routes can initiate installs and the request cannot supply a package or switches',async t=>{
  const calls:string[]=[];
  const app=express();
  app.use(express.json());
  const installed=new Set<string>();
  installRuntimeSetupRoutes(app,createToolInstaller(async id=>installed.has(id)?id:undefined,async name=>{
    const keys=['codex','claude_code','antigravity','opencode'];
    installed.add(keys[calls.length]);
    calls.push(name);
  }));
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>{server.close();});
  await once(server,'listening');
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  const base='http://127.0.0.1:'+address.port+'/api/runtimes/';
  const post=(id:string)=>fetch(base+id+'/install',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({package:'other',args:['--force']})});
  for(const name of ['node','unknown','openai_compatible','constructor','__proto__']) assert.equal((await post(name)).status,404);
  assert.deepEqual(calls,[]);
  for(const name of ['codex','claude_code','antigravity','opencode']) assert.equal((await post(name)).status,200);
  assert.deepEqual(calls,['OpenAI.Codex','Anthropic.ClaudeCode','Google.AntigravityCLI','SST.opencode']);
});

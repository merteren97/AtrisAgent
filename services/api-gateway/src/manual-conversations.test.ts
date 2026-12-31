import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { migrateDatabase } from '@atris-agent-code/database';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { RuntimeHost, runCommand } from '@atris-agent-code/runtime-host';
import { attachManagedWorkers, type ManualMessage, ManualConversationStore, installManualConversations, parseManualTranscript, partitionManualTurnSpans, sendPaginatedChatSnapshot } from './manual-conversations';
import { LiveProjectChanges } from './live-project-changes';
import { isLocalDataRequest } from './local-data-access';
import { manualContentTitle } from './manual-titles';
import { verifyManualCodexCompatibility } from './manual-codex-compatibility';
import { manualCoordination } from './manual-coordination';
import { parseAntigravityModelsOutput, resolveAntigravityCliRoute } from '../../runtime-host/src/antigravity-model-catalog';

{
  const transcript: ManualMessage[] = [
    {id:'first',role:'user',text:'Review'},
    {id:'answer',role:'assistant',text:'Done'},
    {id:'next',role:'user',text:'Follow up'},
    {id:'later',role:'assistant',text:'Ready'},
  ];
  const worker = {id:'spawn', name:'agent_spawn', summary:'Review', status:'completed' as const,
    parentPromptId:'first', subagent:{conversationId:'worker-a',role:'review'}};
  const result = attachManagedWorkers(transcript, [worker, {...worker, parentPromptId:undefined}]);
  assert.equal(result[1].tools?.length,1);
  assert.equal(result[3].tools,undefined);
  assert.equal(transcript[1].tools,undefined);
  assert.deepEqual(attachManagedWorkers(result,[worker]),result);
  assert.deepEqual(attachManagedWorkers(transcript.slice(2),[worker]),transcript.slice(2));
}

// Keep compatibility coverage in the existing manual route test entry point.
{
  const help = '--profile <NAME> Layer <name>.config.toml\n--remote <ADDR>\n--remote-auth-token-env <ENV>\n--cd <DIR>';
  const outputs = {'--help':help, 'app-server --help':'--stdio Use stdio transport'};
  const calls: string[] = [];
  let failure: string | undefined;
  let exitCode = 0;
  const command: typeof runCommand = async (executable, args, options) => {
    assert.equal(executable, 'codex.exe');
    assert.equal(options?.timeoutMs, 10000);
    const key = args!.join(' '); calls.push(key);
    assert.notEqual(key, '--version', 'Version output must never be required for launch compatibility');
    if (key === failure) throw new Error('Fixture timeout');
    return {stdout:outputs[key as keyof typeof outputs], stderr:'', exitCode};
  };
  const verify = () => verifyManualCodexCompatibility('codex.exe', command, 'win32');
  for (const banner of ['codex-cli 0.167.0', 'codex-cli 0.168.0', 'codex-cli 1.0.0', 'codex-cli 99.0.0-nightly+dev', 'Custom Codex build', '']) {
    outputs['--help'] = `${banner}\n${help}`; calls.length = 0;
    await verify();
    assert.deepEqual(calls, ['--help', 'app-server --help'], 'Required features, not a version/banner allowlist, govern launch');
  }
  outputs['--help'] = help;
  calls.length = 0;
  await assert.rejects(verifyManualCodexCompatibility('codex.cmd', command, 'win32'), /native Codex executable/);
  assert.deepEqual(calls, [], 'Windows shims are rejected before execution');
  for (const missing of ['--profile', '.config.toml', '--remote', '--remote-auth-token-env', '--cd']) {
    outputs['--help'] = help.replace(missing, 'missing'); calls.length = 0;
    await assert.rejects(verify(), /layered CLI profiles|remote terminal options/);
    assert.deepEqual(calls, ['--help']);
  }
  outputs['--help'] = help;
  outputs['app-server --help'] = '--listen <URL>';
  await assert.rejects(verify(), /app-server --stdio/);
  outputs['app-server --help'] = '--stdio Use stdio transport';
  for (const key of Object.keys(outputs)) {
    failure = key;
    await assert.rejects(verify(), /Could not verify Codex CLI/);
  }
  failure = undefined; exitCode = 1;
  await assert.rejects(verify(), /Could not verify Codex CLI --help/);
  console.log('Codex compatibility: version-independent launch, future/development banners, native executable, required capabilities and failed probes passed.');
}

const sqlite = new Database(':memory:');
sqlite.exec('PRAGMA foreign_keys = ON; CREATE TABLE workspaces (id TEXT PRIMARY KEY, path TEXT); CREATE TABLE missions (id TEXT PRIMARY KEY, workspace_id TEXT);');
sqlite.prepare('INSERT INTO workspaces VALUES (?, ?)').run('project-a', process.cwd());
sqlite.prepare('INSERT INTO workspaces VALUES (?, ?)').run('project-b', process.cwd());
sqlite.prepare('INSERT INTO missions VALUES (?, ?)').run('existing-mission', 'project-a');
const store = new ManualConversationStore(sqlite);
const conversationId = randomUUID();
const conversation = store.create('project-a', 'Independent work', conversationId);
assert.equal(store.create('project-a', 'Retry', conversationId).id, conversation.id);
assert.equal(store.list('project-a').length, 1, 'Retrying conversation creation is idempotent');
assert.throws(() => store.create('project-b', 'Conflict', conversationId), /identity conflict/);
assert.equal(new ManualConversationStore(sqlite).list('project-a')[0].title, 'Independent work', 'Reload retains authoritative metadata');
assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM missions').get() as {n: number}).n, 1, 'Existing missions remain unchanged');

const providerId = randomUUID();
const record = (uuid: string, content: unknown, sessionId = providerId, extra = {}) => JSON.stringify({ uuid, sessionId, type: 'assistant', message: { content }, ...extra });
const transcript = [
  record('a', [{ type: 'text', text: 'First answer' }]),
  record('foreign', [{ type: 'text', text: 'Another agent' }], randomUUID()),
  record('sidechain', [{ type: 'text', text: 'Child context' }], providerId, { isSidechain: true }),
  record('a', [{ type: 'text', text: 'Updated answer' }]),
  record('tool', [{ type: 'tool_use', name: 'Bash', input: { command: 'private payload' } }]),
  record('hidden', [{ type: 'thinking', thinking: 'private reasoning' }]),
  '{"incomplete":',
].join('\n');
const messages = parseManualTranscript(transcript, providerId);
assert.equal(messages.length, 2);
assert.equal(messages[0].text, 'Updated answer');
assert.equal(messages[1].toolName, 'Bash');
assert.equal(messages[1].tools?.[0]?.toolKind, 'command');
assert.equal(messages[1].tools?.[0]?.labelKey, 'tool.command');
assert.ok(!JSON.stringify(messages).includes('private'));
const claudeSubagentMsgs = parseManualTranscript([
  record('sub', [{ type: 'tool_use', id: 'toolu_sub_1', name: 'Agent', input: { subagent_type: 'Explore', model: 'sonnet', prompt: 'private prompt' } }]),
  record('sub_res', [{ type: 'tool_result', tool_use_id: 'toolu_sub_1', content: 'private result' }], providerId, { type: 'user' }),
].join('\n'), providerId);
assert.equal(claudeSubagentMsgs[0].tools?.[0]?.toolKind, 'subagent');
assert.equal(claudeSubagentMsgs[0].tools?.[0]?.status, 'completed');
assert.equal(claudeSubagentMsgs[0].tools?.[0]?.subagent?.runtimeType, 'claude_code');
assert.equal(claudeSubagentMsgs[0].tools?.[0]?.subagent?.origin, 'native');
assert.equal(claudeSubagentMsgs[0].tools?.[0]?.subagent?.authority, 'observed');
assert.ok(!JSON.stringify(claudeSubagentMsgs).includes('private'));
const asked = parseManualTranscript(record('ask', [{type:'tool_use',id:'toolu_1',name:'AskUserQuestion',input:{questions:[{header:'Deploy',question:'Proceed?',options:[{label:'Yes',description:'Continue'}]}]}}]), providerId);
assert.equal(asked[0].question?.questions[0].question, 'Proceed?');
assert.ok(!JSON.stringify(asked).includes('private'));
assert.deepEqual(parseManualTranscript(transcript, randomUUID()), [], 'No cross-session attribution');
assert.equal(manualContentTitle('Merhaba!'), undefined);
assert.equal(manualContentTitle('/help'), undefined);
assert.equal(manualContentTitle('```ts\nconst sample = 1;\n```\n## **Ödeme ekranını düzenle**'), 'Ödeme ekranını düzenle');
assert.equal(manualContentTitle('Hello\nReview the [checkout](https://example.test) flow'), 'Review the checkout flow');
assert.equal(manualContentTitle('Fix `user_service.ts` and **checkout**'), 'Fix user_service.ts and checkout', 'File identifiers retain their underscores');
assert.ok(Array.from(manualContentTitle('Uzun başlık için Türkçe içerik ve emoji 🚀 '.repeat(8))!).length <= 64);

const profile = { id: 'account', runtimeType: 'claude_code', authStatus: 'connected', configDir: process.cwd(), profileMode: 'shared_cli' };
const model = { catalogId: 'claude:model', runtimeModelId: 'test-model', accountProfileId: 'account', availability: 'available', supportedReasoning: [] as string[], defaultReasoning: undefined as string | undefined };
let codexExecutable = process.execPath;
const agyFamilies = parseAntigravityModelsOutput('gemini-test  Gemini Test\nclaude-opus-4-6-thinking  Claude Opus 4.6 (Thinking)\nclaude-sonnet-4-6  Claude Sonnet 4.6 (Thinking)\ngemini-3.8-flash-low  Gemini 3.8 Flash (Low)\ngemini-3.8-flash-high  Gemini 3.8 Flash (High)');
const runtime = {
  getModelCatalogService: () => ({ resolveModelDescriptor: async (id: string) => id === model.catalogId ? model : undefined }),
  getAccountProfileManager: () => ({ getProfileById: async () => profile }),
  getAdapter: (type: string) => ({ discoverInstallation: async () => ({ installed: true, path: type === 'codex' ? codexExecutable : process.execPath }),
    resolveModelCliRoute: async (modelId: string, reasoning?: string) => resolveAntigravityCliRoute(agyFamilies, modelId, reasoning) }),
} as unknown as RuntimeHost;
const app = express(); app.use(express.json());
app.use((req, _res, next) => {
  const uid = typeof req.headers['x-test-user-id'] === 'string' ? req.headers['x-test-user-id'] : 'test-user';
  if (uid !== '__none__') {
    (req as any).atrisAuth = {
      tokenHash: 'h',
      stale: false,
      session: { user: { id: uid }, appAccess: { appId: 'agent', mode: 'PREMIUM', allowed: true, announcement: '', version: 1 } },
    };
  }
  next();
});
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-api-'));
const liveChanges = new LiveProjectChanges(sqlite);
const installedStore = installManualConversations(app, sqlite, runtime, temporary, liveChanges);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/manual`;
const post = (url: string, body: unknown) => fetch(`${base}${url}`, { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body) });
try {
  const automaticId = randomUUID();
  const automatic = await (await post('/conversations', {id:automaticId,workspaceId:'project-a'})).json();
  assert.equal(automatic.title, 'New conversation', 'No title is required at creation');
  const rename = (id: string, title: unknown) => fetch(`${base}/conversations/${id}`, {method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({title})});
  assert.equal((await rename(automaticId, '   ')).status, 400, 'Blank names are rejected');
  assert.equal((await rename(automaticId, 'a'.repeat(201))).status, 400, 'Oversized names are rejected');
  assert.equal((await rename(randomUUID(), 'Missing')).status, 404, 'Missing conversations cannot be renamed');
  const previousConfig = profile.configDir;
  profile.configDir = path.join(temporary,'provider'); profile.profileMode = 'isolated';
  fs.mkdirSync(path.join(profile.configDir,'projects','fixture'),{recursive:true});
  const automaticInputs = Array.from({length:3}, () => ({id:randomUUID(),catalogId:model.catalogId}));
  const automaticAgents = await (await post(`/conversations/${automaticId}/agents`, {agents:automaticInputs})).json();
  assert.deepEqual(automaticAgents.map((a:any)=>a.name), ['Claude Code 1','Claude Code 2','Claude Code 3'], 'Unnamed terminals have distinct automatic placeholders');
  const userRow = (agent:any, text:string, id='task') => record(id,text,agent.providerSessionId,{type:'user'});
  const fileFor = (agent:any) => path.join(profile.configDir,'projects','fixture',`${agent.providerSessionId}.jsonl`);
  fs.writeFileSync(fileFor(automaticAgents[0]), userRow(automaticAgents[0],'Merhaba','greeting'));
  const greeting = await (await fetch(`${base}/agents/${automaticAgents[0].id}/messages`)).json();
  assert.equal(greeting.naming.agentName, undefined, 'Greetings wait for a real task');
  assert.equal(installedStore.syncTitles(automaticAgents[0].id, [{ id: 's:1:answer', role: 'user', text: 'Deploy to AWS' }]).agentName, undefined, 'Synthetic ask_question answers do not set initial titles');
  const topic = 'Ödeme ekranındaki hataları düzelt';
  fs.appendFileSync(fileFor(automaticAgents[0]), '\n'+userRow(automaticAgents[0],topic));
  const named = await (await fetch(`${base}/agents/${automaticAgents[0].id}/messages`)).json();
  assert.equal(named.naming.agentName, topic);
  assert.equal(named.naming.conversationTitle, topic, 'The first actual task names the conversation');
  fs.writeFileSync(fileFor(automaticAgents[1]), userRow(automaticAgents[1],'Test kapsamını incele'));
  const background = await (await fetch(`${base}/agents/${automaticAgents[1].id}/activity`)).json();
  assert.equal(background.naming.agentName,'Test kapsamını incele','Background Code activity names an unselected terminal from its own transcript');
  assert.equal(background.naming.conversationTitle,topic,'Other terminals do not replace the conversation topic');
  // The desktop snapshot is opt-in: other clients still get the full provider window.
  const historyAgent = automaticAgents[1];
  const historyPath = fileFor(historyAgent);
  const rows = Array.from({ length: 68 }, (_, index) => userRow(historyAgent, `History message ${index}`, `history-${index}`));
  const tool = record('running-tool', [{ type: 'tool_use', name: 'Read' }], historyAgent.providerSessionId);
  fs.writeFileSync(historyPath, [...rows, tool].join('\n'));
  const historyRoute = `${base}/agents/${historyAgent.id}/messages`;
  const getPage = async (query: Record<string, string> = {}) => {
    const response = await fetch(`${historyRoute}?${new URLSearchParams({ view: 'chat', ...query })}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  };
  const tail = await getPage();
  assert.equal(tail.messages.length, 30);
  assert.equal(tail.messages[0].text, 'History message 38');
  assert.equal(tail.messages[29].text, 'History message 67');
  assert.equal(tail.hasOlder, true);
  assert.equal(tail.recentTools[0].toolName, 'Read');
  assert.deepEqual(await getPage({ known: tail.revision }), { revision: tail.revision });
  const olderPage = await getPage({ anchor: tail.messages[0].id, older: '1' });
  assert.equal(olderPage.messages.length, 60);
  assert.equal(olderPage.messages[0].text, 'History message 8');
  assert.equal(olderPage.memoryRevision, tail.memoryRevision, 'Paging alone must not trigger memory indexing');
  fs.appendFileSync(historyPath, '\n' + userRow(historyAgent, 'New live message', 'new-live'));
  const livePage = await getPage({ anchor: olderPage.messages[0].id, known: olderPage.revision });
  assert.equal(livePage.messages[0].id, olderPage.messages[0].id);
  assert.equal(livePage.messages.length, 62);
  assert.equal(livePage.messages[60].tools?.[0]?.name, 'Read', 'Tool run between user messages is preserved instead of dropped');
  assert.equal(livePage.messages[61].text, 'New live message');
  assert.notEqual(livePage.memoryRevision, olderPage.memoryRevision);
  const oldestPage = await getPage({ anchor: livePage.messages[0].id, older: '1' });
  assert.equal(oldestPage.messages.length, 70);
  assert.equal(oldestPage.hasOlder, false);
  assert.equal(new Set(oldestPage.messages.map((message: { id: string }) => message.id)).size, 70);
  assert.equal((await getPage({ anchor: 'evicted-record' })).messages.length, 30);
  assert.equal((await (await fetch(historyRoute)).json()).messages.length, 70);
  assert.equal((await fetch(`${historyRoute}?view=chat&older=1`)).status, 400);
  fs.writeFileSync(fileFor(automaticAgents[2]), userRow(automaticAgents[2],topic));
  const duplicate = await (await fetch(`${base}/agents/${automaticAgents[2].id}/activity`)).json();
  assert.equal(duplicate.naming.agentName,`${topic} (2)`,'Identical tasks still have distinct terminal titles');
  const reloaded = new ManualConversationStore(sqlite,temporary);
  assert.equal(reloaded.list('project-a').find(c=>c.id===automaticId)!.title,topic,'Content titles survive store reload');
  assert.equal(reloaded.agent(automaticAgents[1].id).name,'Test kapsamını incele');
  assert.equal(reloaded.agent(automaticAgents[0].id).providerSessionId,automaticAgents[0].providerSessionId,'Renaming does not recreate provider sessions');
  const renamedResponse = await rename(automaticId, '  My own title  ');
  assert.equal(renamedResponse.status, 200);
  assert.equal((await renamedResponse.json()).title, 'My own title');
  assert.equal(reloaded.list('project-a').find(c=>c.id===automaticId)!.title, 'My own title', 'User title persists on reload');
  assert.equal(sqlite.prepare('SELECT 1 FROM manual_automatic_titles WHERE conversation_id = ?').get(automaticId), undefined, 'User rename disables automatic title replacement');
  assert.equal(reloaded.syncTitles(automaticAgents[0].id,[{id:'future',role:'user',text:'A new task title'}]).conversationTitle, undefined);
  assert.equal(reloaded.syncTitles(automaticAgents[0].id,[{id:`${randomUUID()}:3:answer`,role:'user',text:'Option A from ask_question'}]).agentName, topic);
  assert.equal(reloaded.list('project-a').find(c=>c.id===automaticId)!.title, 'My own title');
  const stable = reloaded.syncTitles(automaticAgents[0].id,[{id:'later',role:'user',text:'Completely different task'}]);
  assert.equal(stable.agentName,topic,'A later/truncated transcript does not make established titles jump');
  const replay = await (await post(`/conversations/${automaticId}/agents`,{agents:automaticInputs})).json();
  assert.equal(replay[0].name,topic,'Creation retry retains the generated name');
  assert.equal((await (await post('/conversations',{id:automaticId,workspaceId:'project-a'})).json()).title,'My own title');
  assert.equal((await fetch(`${base}/conversations/${automaticId}`,{method:'DELETE'})).status,204);
  assert.equal(sqlite.prepare('SELECT 1 FROM manual_automatic_titles WHERE conversation_id = ?').get(automaticId),undefined,'Naming state is deleted with its conversation');
  profile.configDir = previousConfig; profile.profileMode = 'shared_cli';
  const id = randomUUID();
  const input = { id, name: 'Agent one', catalogId: model.catalogId };
  const first = await post(`/conversations/${conversationId}/agents`, input);
  assert.equal(first.status, 200);
  const agent = await first.json();
  const codex = {...agent,id:randomUUID(),runtimeType:'codex'};
  store.save(codex);
  const permissions = (
    id: string,
    mode: unknown,
    expectedMode: unknown,
    fullAccessConfirmed = false,
    fullAccessConfirmation?: Record<string, unknown>,
  ) =>
    fetch(`${base}/agents/${id}/permissions`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode,
        expectedMode,
        fullAccessConfirmed,
        ...(fullAccessConfirmation ? { fullAccessConfirmation } : {}),
      }),
    });
  assert.equal((await permissions(agent.id,'read-only',null)).status,400,'Other providers cannot use Codex permission controls');
  assert.equal((await permissions(codex.id,'unknown',null)).status,400);
  assert.equal((await permissions(codex.id,'full-access',null)).status,400,'Full Access requires explicit confirmation');
  assert.equal((await permissions(codex.id,'full-access',null,true)).status,400,'Boolean-only fullAccessConfirmed must reject with 400');
  let previousMode: string | null = null;
  let nextRevision = 1;
  for (const mode of ['ask-for-approval','approve-for-me','full-access','read-only']) {
    nextRevision += 1;
    const scopedConfirmation = mode === 'full-access'
      ? {
          confirmed: true,
          userId: 'test-user',
          workspaceId: 'project-a',
          sessionId: codex.id,
          runtimeType: 'codex',
          policyRevision: nextRevision,
          scope: 'manual',
          confirmedAt: new Date().toISOString(),
        }
      : undefined;
    const response = await permissions(codex.id, mode, previousMode, mode === 'full-access', scopedConfirmation);
    assert.equal(response.status,200);
    assert.equal((await response.json()).codexPermissionMode,mode);
    assert.equal(new ManualConversationStore(sqlite).agent(codex.id).codexPermissionMode,mode,'Permission preference survives reload');
    previousMode = mode;
  }
  assert.equal((await permissions(codex.id,'approve-for-me',null)).status,409,'Stale preference cannot overwrite a newer choice');
  assert.equal(store.agent(agent.id).codexPermissionMode,undefined,'Permission choice is isolated to this agent');
  assert.equal((await fetch(`${base}/agents/${agent.id}/permissions/live`)).status,400);
  assert.equal((await (await fetch(`${base}/agents/${codex.id}/permissions/live`)).json()).available,false,'Legacy terminals are not claimed to have live control');
  assert.equal((await post(`/agents/${codex.id}/permissions/live`,{mode:'ask-for-approval',expectedMode:null})).status,409,'Live requests retain preference CAS');
  assert.equal((await post(`/agents/${codex.id}/permissions/live`,{mode:'ask-for-approval',expectedMode:'read-only'})).status,409,'No runtime does not silently start a new conversation');
  const originalGet=installedStore.codexSessions.get.bind(installedStore.codexSessions);
  let applied=0;
  installedStore.codexSessions.get = ((id:string) => id===codex.id ? {apply:async()=>{applied++;return {available:true,mode:'ask-for-approval',threadId:'exact-thread'};}} : originalGet(id)) as typeof installedStore.codexSessions.get;
  assert.equal((await post(`/agents/${codex.id}/permissions/live`,{mode:'ask-for-approval',expectedMode:'read-only'})).status,200);
  assert.equal(applied,1); assert.equal(store.agent(codex.id).codexPermissionMode,'read-only','Live apply does not overwrite the next-open preference');
  installedStore.codexSessions.get=originalGet;
  const launchCodex = {...codex, id:randomUUID(), sharedProfile:false, configDir:path.join(temporary, 'codex-launch-home'), reasoning:'low', codexPermissionMode:'read-only' as const};
  store.save(launchCodex);
  const originalCreate = installedStore.codexSessions.create;
  const fixtureRuntimeId = randomUUID();
  let managedStarts = 0;
  installedStore.codexSessions.create = async (id, options) => {
    managedStarts++;
    assert.equal(id, launchCodex.id);
    assert.equal(options.executable, codexExecutable);
    assert.equal(options.cwd, launchCodex.cwd);
    assert.deepEqual(options.env, {CODEX_HOME:launchCodex.configDir});
    assert.equal(options.model, launchCodex.model);
    assert.equal(options.reasoning, 'low');
    assert.equal(options.mode, 'read-only', 'Managed launch retains the saved permission policy');
    return {url:'ws://127.0.0.1:12345', token:'fixture-token', runtimeId:fixtureRuntimeId};
  };
  const assertNoCodexPreparation = () => {
    assert.equal(managedStarts, 0, 'Compatibility refusal cannot start a managed server');
    assert.equal(fs.existsSync(launchCodex.configDir), false, 'Compatibility refusal cannot create a profile directory');
    assert.equal(fs.existsSync(path.join(temporary, 'manual-sessions', launchCodex.id)), false, 'Compatibility refusal cannot write a hook helper');
  };
  try {
    // Node is a real executable without the required Codex CLI features; no fake
    // compatibility helper bypasses the HTTP launch route in this regression.
    const refused = await post(`/agents/${launchCodex.id}/launch`, {});
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /layered CLI profiles/);
    assertNoCodexPreparation();
    if (process.platform === 'win32') {
      codexExecutable = path.join(temporary, 'codex.cmd');
      const shim = await post(`/agents/${launchCodex.id}/launch`, {});
      assert.equal(shim.status, 400);
      assert.match((await shim.json()).error, /native Codex executable/);
      assertNoCodexPreparation();
    }
    if (process.env.ATRIS_TEST_CODEX_EXECUTABLE) {
      codexExecutable = process.env.ATRIS_TEST_CODEX_EXECUTABLE;
      const accepted = await post(`/agents/${launchCodex.id}/launch`, {});
      const request = await accepted.json();
      assert.equal(accepted.status, 200, JSON.stringify(request));
      assert.equal(managedStarts, 1);
      assert.equal(request.executable, codexExecutable);
      assert.equal(request.cwd, launchCodex.cwd);
      assert.equal(request.codexRuntimeId, fixtureRuntimeId);
      assert.deepEqual(request.env, {CODEX_HOME:launchCodex.configDir, ATRIS_CODEX_REMOTE_TOKEN:'fixture-token'});
      assert.deepEqual(request.args.slice(-6), ['--remote', 'ws://127.0.0.1:12345', '--remote-auth-token-env', 'ATRIS_CODEX_REMOTE_TOKEN', '--cd', launchCodex.cwd]);
      assert.ok(request.args.includes('--profile'));
      assert.ok(!request.args.includes('--sandbox') && !request.args.includes('--ask-for-approval'), 'Remote TUI policy is supplied by the owning server');
      assert.ok(fs.existsSync(path.join(launchCodex.configDir, `atris-manual-${launchCodex.id}.config.toml`)));
      assert.ok(!fs.existsSync(path.join(launchCodex.configDir, 'config.toml')), 'No shared configuration is written');
      console.log('Installed Codex passed the actual HTTP launch route with managed permissions (server creation stubbed).');
    }
  } finally {
    installedStore.codexSessions.create = originalCreate;
    codexExecutable = process.execPath;
    await store.removeAgent(launchCodex.id);
  }
  await store.removeAgent(codex.id);
  store.syncTitles(agent.id,[{id:'custom',role:'user',text:'A new task title'}]);
  assert.equal(store.agent(agent.id).name,'Agent one','Existing explicit agent names are preserved');
  assert.equal(store.list('project-a').find(c=>c.id===conversationId)!.title,'Independent work','Existing explicit conversation titles are preserved');
  const again = await post(`/conversations/${conversationId}/agents`, input);
  assert.equal((await again.json()).providerSessionId, agent.providerSessionId, 'POST retry preserves provider identity');
  const second = await post(`/conversations/${conversationId}/agents`, {...input, id: randomUUID(), name: 'Agent two'});
  assert.notEqual((await second.json()).providerSessionId, agent.providerSessionId, 'Independent agents never share a provider session');
  const launch = await post(`/agents/${id}/launch`, {});
  assert.equal(launch.status, 200);
  const launchRequest = await launch.json();
  assert.deepEqual(launchRequest.args.slice(0,4), ['--model', 'test-model', '--session-id', agent.providerSessionId]);
  assert.ok(JSON.parse(fs.readFileSync(launchRequest.args[5], 'utf8')).hooks.SessionStart, 'Claude lifecycle bridge stays scoped to this launch');
  assert.ok(!launchRequest.args.some((arg: string) => arg.includes('skip-permissions')), 'Provider approvals stay enabled');
  assert.deepEqual(launchRequest.env, {}, 'Shared CLI authentication is inherited, never copied');
  const patchModel = (catalogId: string, expectedCatalogId = agent.catalogId) => fetch(`${base}/agents/${id}/model`, {method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({catalogId,expectedCatalogId})});
  assert.equal((await patchModel('missing')).status,400);
  model.catalogId = 'claude:new'; model.runtimeModelId = 'new-model';
  assert.equal((await patchModel(model.catalogId,'stale')).status,409,'Stale edits fail without overwriting the session');
  model.availability = 'unknown';
  assert.equal((await patchModel(model.catalogId)).status,400,'Unknown models are not runnable');
  model.availability = 'available';
  const changed = await patchModel(model.catalogId);
  assert.equal(changed.status,200);
  assert.equal((await changed.json()).providerSessionId,agent.providerSessionId,'Same-CLI model updates preserve exact session identity');
  const changedLaunch = await (await post(`/agents/${id}/launch`,{})).json();
  assert.equal(changedLaunch.args[1],'new-model','The changed model reaches real launch arguments');
  model.supportedReasoning = ['low','high'];
  const reasoningUpdate = await fetch(`${base}/agents/${id}/model`, {method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({catalogId:model.catalogId,expectedCatalogId:model.catalogId,reasoning:'high'})});
  assert.equal(reasoningUpdate.status,200);
  assert.equal((await reasoningUpdate.json()).reasoning,'high');
  assert.deepEqual((await (await post(`/agents/${id}/launch`,{})).json()).args.slice(-2),['--effort','high']);
  assert.equal((await fetch(`${base}/agents/${id}/model`, {method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({catalogId:model.catalogId,expectedCatalogId:model.catalogId,reasoning:'unsafe'})})).status,400);
  model.supportedReasoning = [];
  model.accountProfileId = 'other';
  assert.equal((await patchModel(model.catalogId,model.catalogId)).status,409,'Account changes require independent sessions');
  model.accountProfileId = 'account';
  model.catalogId = 'claude:model'; model.runtimeModelId = 'test-model';
  profile.runtimeType = 'antigravity';
  model.runtimeModelId = 'antigravity-active-route';
  const agy = await post(`/conversations/${conversationId}/agents`, {...input, id: randomUUID(), name: 'Antigravity'});
  assert.equal(agy.status, 200, 'Verified Antigravity models can create independent manual agents');
  const agyAgent = await agy.json();
  const agyLaunch = await (await post(`/agents/${agyAgent.id}/launch`, {})).json();
  assert.equal(agyLaunch.args[0], '--log-file', 'Active route uses a dedicated session log without invalid model or global continue flags');
  assert.equal(agyLaunch.args.length,2);
  assert.deepEqual(agyLaunch.env, {}, 'Antigravity credentials stay in the native keyring');
  manualCoordination.configure({endpoint:'http://127.0.0.1:4321',script:'bridge.mjs'});
  const coordinatedResponse = await post(`/agents/${agyAgent.id}/launch`, {});
  const coordinated = await coordinatedResponse.json();
  assert.equal(coordinatedResponse.status,200);
  assert.equal(coordinated.cwd,agyAgent.cwd,'Coordination must not replace the project working directory');
  assert.equal(coordinated.args[0],'--log-file','The dedicated transcript log remains in use');
  const addDir = coordinated.args.indexOf('--add-dir');
  assert(addDir >= 0,'Antigravity receives the separate MCP workspace');
  assert.equal(coordinated.env.ATRIS_MANUAL_COORDINATION,'1');
  const config = fs.readFileSync(path.join(coordinated.args[addDir+1],'.agents','mcp_config.json'),'utf8');
  assert(!config.includes(coordinated.env.ATRIS_CONTROL_PLANE_TOKEN),'Agent grant remains outside the config file');
  const previousLog = coordinated.args[coordinated.args.indexOf('--log-file')+1];
  const rootSession = randomUUID();
  fs.writeFileSync(previousLog, `Created conversation ${rootSession}\n`);
  const oldOverlay = coordinated.args[addDir+1];
  const artifact = path.join(oldOverlay, 'test_driver_headers.obj');
  fs.writeFileSync(artifact, 'compiler output');
  const reopenedResponse = await post(`/agents/${agyAgent.id}/launch`, {});
  assert.equal(reopenedResponse.status,200);
  const reopened = await reopenedResponse.json();
  const newOverlay = reopened.args[reopened.args.indexOf('--add-dir')+1];
  assert.notEqual(newOverlay,oldOverlay);
  assert.equal(reopened.args[reopened.args.indexOf('--conversation')+1],rootSession);
  assert.equal(fs.readFileSync(artifact,'utf8'),'compiler output');
  const bindingFile = path.join(path.dirname(previousLog),'antigravity-binding.json');
  const binding = fs.readFileSync(bindingFile,'utf8');
  const logsBeforeFailure = fs.readdirSync(path.dirname(previousLog)).sort();
  fs.writeFileSync(path.join(newOverlay,'.agents','mcp_config.json'),'{}');
  const rejected = await post(`/agents/${agyAgent.id}/launch`, {});
  assert.ok(rejected.status >= 400);
  assert.match((await rejected.json()).error,/configuration has changed/);
  assert.equal(fs.readFileSync(bindingFile,'utf8'),binding);
  assert.deepEqual(fs.readdirSync(path.dirname(previousLog)).sort(),logsBeforeFailure);
  manualCoordination.configure(undefined);
  model.runtimeModelId = 'gemini-test';
  const routed = await (await post(`/conversations/${conversationId}/agents`, {...input, id: randomUUID()})).json();
  const routedLaunch = await (await post(`/agents/${routed.id}/launch`, {})).json();
  assert.deepEqual(routedLaunch.args.slice(0,2), ['--model', 'gemini-test'], 'Concrete models are routed explicitly');
  assert.equal(routedLaunch.args[2],'--log-file');
  for (const [family, reasoning, route] of [['claude-opus-4-6','high','claude-opus-4-6-thinking'], ['claude-sonnet-4-6','high','claude-sonnet-4-6'], ['gemini-3.8-flash','low','gemini-3.8-flash-low']]) {
    model.runtimeModelId = family; model.supportedReasoning = [reasoning]; model.defaultReasoning = reasoning;
    const changed = await fetch(`${base}/agents/${routed.id}/model`, {method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({catalogId:model.catalogId,expectedCatalogId:model.catalogId,reasoning})});
    assert.equal(changed.status, 200);
    assert.equal((await changed.json()).providerSessionId, routed.providerSessionId);
    const launched = await post(`/agents/${routed.id}/launch`, {});
    const request = await launched.json();
    assert.equal(launched.status, 200, JSON.stringify(request));
    assert.deepEqual(request.args.slice(0,2), ['--model', route]);
    assert.equal(request.args.includes('--effort'), false, 'Thinking and effort variants are exact routes, not adjustable CLI effort');
    assert.equal(request.args[2], '--log-file', 'Dedicated transcript ownership survives model changes');
  }
  model.defaultReasoning = undefined;
  profile.runtimeType = 'opencode';
  model.catalogId = 'opencode:first'; model.runtimeModelId = 'provider/first'; model.supportedReasoning = ['low','high'];
  const openAgentResponse = await post(`/conversations/${conversationId}/agents`, {...input,id:randomUUID(),catalogId:model.catalogId});
  assert.equal(openAgentResponse.status,200);
  const openAgent = await openAgentResponse.json();
  const openLaunchResponse = await post(`/agents/${openAgent.id}/launch`, {});
  const openLaunch = await openLaunchResponse.json();
  assert.equal(openLaunchResponse.status,200,JSON.stringify(openLaunch));
  assert.equal(openLaunch.args[1], 'provider/first');
  const openPatch = (live: boolean) => fetch(`${base}/agents/${openAgent.id}/model`, {method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({catalogId:model.catalogId,expectedCatalogId:openAgent.catalogId,reasoning:'high',live})});
  model.catalogId = 'opencode:next'; model.runtimeModelId = 'provider/next';
  assert.equal((await openPatch(true)).status,409,'A running older plugin cannot silently claim live model support');
  const openPlugin = await import(openLaunch.env.ATRIS_MANUAL_OPENCODE_PLUGIN);
  const observer = await openPlugin.AtrisManualSession({client:{}});
  assert.equal((await openPatch(true)).status,409,'The server plugin alone cannot advertise a working TUI bridge');
  fs.writeFileSync(path.join(path.dirname(fileURLToPath(openLaunch.env.ATRIS_MANUAL_OPENCODE_PLUGIN)), 'opencode-auto-mode.json'), JSON.stringify({version:4,enabled:false,at:Date.now()}));
  await observer.event({event:{type:'session.created',properties:{info:{id:'ses_manual'}}}});
  const liveChange = await openPatch(true);
  assert.equal(liveChange.status,200,'A live OpenCode route is accepted without a terminal restart');
  assert.equal((await liveChange.json()).providerSessionId,openAgent.providerSessionId,'The live switch preserves the provider session');
  const nextPrompt = {message:{model:{providerID:'provider',modelID:'first'}},parts:[]};
  await observer['chat.message']({sessionID:'ses_manual'},nextPrompt);
  assert.deepEqual(nextPrompt.message.model,{providerID:'provider',modelID:'next',variant:'high'},'The live API update controls the next OpenCode turn');
  profile.runtimeType = 'antigravity';
  model.catalogId = 'claude:model'; model.runtimeModelId = 'gemini-test'; model.supportedReasoning = [];
  const group = store.create('project-b', 'Batch startup', randomUUID());
  const batch = Array.from({length:8}, (_, index) => ({...input, id:randomUUID(), name:`Agent ${index+1}`}));
  const batchResponse = await post(`/conversations/${group.id}/agents`, {agents:batch});
  assert.equal(batchResponse.status, 200);
  const batchAgents = await batchResponse.json();
  assert.equal(batchAgents.length, 8, 'A count of eight creates eight real persisted agents');
  assert.equal(new Set(batchAgents.map((a: any) => a.providerSessionId)).size, 8, 'Batch sessions have independent provider identities');
  const retryBatch = await (await post(`/conversations/${group.id}/agents`, {agents:batch})).json();
  assert.deepEqual(retryBatch, batchAgents, 'A retried batch preserves every identity');
  const invalidBatch = [{...input,id:randomUUID()}, {...input,id:randomUUID(),catalogId:'missing'}];
  assert.equal((await post(`/conversations/${group.id}/agents`, {agents:invalidBatch})).status,400);
  assert.equal(store.list('project-b').find(c=>c.id===group.id)!.agents.length,8,'Invalid batch cannot partially persist');
  const fill = Array.from({length:22},()=>({...input,id:randomUUID()}));
  assert.equal((await post(`/conversations/${group.id}/agents`,{agents:fill})).status,200);
  assert.equal((await post(`/conversations/${group.id}/agents`,{...input,id:randomUUID()})).status,409,'Server enforces 30-agent maximum');
  assert.equal((await post(`/conversations/${group.id}/agents`,{agents:batch})).status,200,'Idempotent retries remain allowed at capacity');
  assert.equal((await fetch(`${base}/agents/${batchAgents[0].id}`, {method:'DELETE'})).status,204);
  assert.throws(() => store.agent(batchAgents[0].id), 'Explicitly closed agent is removed, not archived');
  assert.equal(store.list('project-b').find(c=>c.id===group.id)!.agents.length,29);
  assert.equal((await fetch(`${base}/agents/${batchAgents[0].id}`, {method:'DELETE'})).status,204,'Repeated agent deletion is idempotent');
  assert.equal(store.agent(batchAgents[1].id).id,batchAgents[1].id,'Other independent agents remain intact');
  const reviewProject = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-review-route-'));
  try {
    sqlite.prepare('INSERT INTO workspaces VALUES (?, ?)').run('review-project', reviewProject);
    const reviewId = randomUUID();
    const copy = installedStore.changeReview.initialize.bind(installedStore.changeReview);
    let releaseCopy!: () => void, markCopyStarted!: () => void;
    const held = new Promise<void>(resolve => { releaseCopy = resolve; });
    const copyStarted = new Promise<void>(resolve => { markCopyStarted = resolve; });
    let preparationCount = 0;
    installedStore.changeReview.initialize = async (...args) => {
      preparationCount++; markCopyStarted(); await held; return copy(...args);
    };
    const creationBody = { workspaceId: 'review-project', id: reviewId, isolated: true };
    const creating = post('/conversations', creationBody);
    let retry: Promise<Response> | undefined;
    try {
      await copyStarted;
      retry = post('/conversations', creationBody);
      const available = await fetch(`${base}/conversations?workspaceId=review-project`, { signal: AbortSignal.timeout(3000) });
      assert.deepEqual(await available.json(), [], 'The API responds while preparing the private copy');
      assert.equal((await post(`/conversations/${reviewId}/agents`, { ...input, id: randomUUID() })).status, 404);
    } finally { releaseCopy(); installedStore.changeReview.initialize = copy; }
    assert.equal((await creating).status, 200);
    assert.equal((await retry!).status, 200);
    assert.equal(preparationCount, 1);
    const reviewAgents = await post(`/conversations/${reviewId}/agents`, { agents: batch.slice(0, 2).map(item => ({ ...item, id: randomUUID() })) });
    assert.equal(reviewAgents.status, 200);
    const [one, two] = await reviewAgents.json();
    assert.equal(one.cwd, two.cwd, 'Both tabs share the same isolated directory');
    assert.notEqual(one.cwd, fs.realpathSync(reviewProject));
    const launched = await post(`/agents/${one.id}/launch`, {});
    assert.equal(launched.status, 200);
    const launch = await launched.json();
    assert.equal(launch.cwd, one.cwd);
    assert.equal(launch.runtimeType, 'antigravity');
    fs.writeFileSync(path.join(two.cwd, 'review.ts'), 'export {};\n');
    const changesUrl = `${base}/conversations/${reviewId}/changes`;
    const { files } = await (await fetch(changesUrl)).json();
    assert.equal(files.length, 1);
    assert.equal(fs.existsSync(path.join(reviewProject, 'review.ts')), false);
    assert.equal((await fetch(`${base}/conversations/${reviewId}`, { method: 'DELETE' })).status, 409, 'Pending work blocks conversation removal');
    assert.deepEqual(await (await post(`/conversations/${reviewId}/changes/resolve`, { action: 'apply', files })).json(), { completed: ['review.ts'] });
    assert.equal(fs.readFileSync(path.join(reviewProject, 'review.ts'), 'utf8'), 'export {};\n');
    assert.deepEqual((await (await fetch(changesUrl)).json()).files, []);

    const directId = randomUUID();
    assert.equal((await post('/conversations', { workspaceId: 'review-project', id: directId, isolated: false, liveChanges: false })).status, 200);
    const directAgent = await (await post(`/conversations/${directId}/agents`, { ...input, id: randomUUID() })).json();
    const directTab2 = await (await post(`/conversations/${directId}/agents`, { ...input, id: randomUUID() })).json();
    assert.equal(directAgent.cwd, fs.realpathSync(reviewProject));
    assert.equal((await (await fetch(`${base}/conversations/${directId}/changes`)).json()).mode, 'project');
    assert.deepEqual((await (await fetch(`${base}/conversations/${directId}/changes`)).json()).files, [], 'Brand-new direct conversation starts with 0 changed files');
    const secondDirect = randomUUID();
    assert.equal((await post('/conversations', { workspaceId: 'review-project', id: secondDirect })).status, 200);
    const secondAgent = await (await post(`/conversations/${secondDirect}/agents`, { ...input, id: randomUUID() })).json();
    assert.equal(secondAgent.cwd, directAgent.cwd, 'New Manual conversations never generate a new CLI directory');
    await installedStore.projectReview.ready('review-project');
    // Idle edit with no active turn does not pollute either conversation.
    fs.writeFileSync(path.join(reviewProject, 'idle.ts'), 'external edit');
    assert.deepEqual((await (await fetch(`${base}/conversations/${directId}/changes?refresh=1`)).json()).files, []);
    assert.deepEqual((await (await fetch(`${base}/conversations/${secondDirect}/changes?refresh=1`)).json()).files, []);
    // Active turn in directId attributes edits across its tabs only to directId.
    assert.equal((await post(`/agents/${directAgent.id}/turn-started`, {})).status, 204);
    fs.writeFileSync(path.join(reviewProject, 'review.ts'), 'changed by tab 1');
    await fetch(`${base}/conversations/${directId}/changes?refresh=1`);
    assert.equal((await post(`/agents/${directTab2.id}/turn-started`, {})).status, 204);
    fs.writeFileSync(path.join(reviewProject, 'review.ts'), 'changed by tab 2');
    fs.writeFileSync(path.join(reviewProject, 'approved.ts'), 'keep after approve');
    const latest = await (await fetch(`${base}/conversations/${directId}/changes?refresh=1`)).json();
    assert.deepEqual(latest.files.map((file: any) => file.path), ['approved.ts', 'review.ts']);
    assert.deepEqual((await (await fetch(`${base}/conversations/${secondDirect}/changes?refresh=1`)).json()).files, [], 'Sibling conversation does not see directId changes');
    const approvedFile = latest.files.find((file: any) => file.path === 'approved.ts');
    const reviewFile = latest.files.find((file: any) => file.path === 'review.ts');
    assert.equal(reviewFile.state, 'pending');
    const approve = await (await post(`/conversations/${directId}/changes/resolve`, { action: 'approve', files: [approvedFile] })).json();
    assert.deepEqual(approve.completed, ['approved.ts']);
    assert.equal(fs.readFileSync(path.join(reviewProject, 'approved.ts'), 'utf8'), 'keep after approve');
    assert.deepEqual((await (await fetch(`${base}/conversations/${directId}/changes`)).json()).files.map((file: any) => file.path), ['review.ts'], 'Approved file clears from conversation changes');
    const reverted = await (await post(`/conversations/${directId}/changes/resolve`, { action: 'undo', files: [reviewFile] })).json();
    assert.deepEqual(reverted.completed, ['review.ts']);
    assert.equal(fs.readFileSync(path.join(reviewProject, 'review.ts'), 'utf8'), 'export {};\n');
    assert.deepEqual((await (await fetch(`${base}/conversations/${directId}/changes`)).json()).files, [], 'Undone file clears from conversation changes');
    // Deleting a conversation with pending changes clears them like Approve without reverting disk files.
    assert.equal((await post(`/agents/${secondAgent.id}/turn-started`, {})).status, 204);
    fs.writeFileSync(path.join(reviewProject, 'delete-keep.ts'), 'kept on conversation delete');
    assert.deepEqual((await (await fetch(`${base}/conversations/${secondDirect}/changes?refresh=1`)).json()).files.map((file: any) => file.path), ['delete-keep.ts']);
    assert.equal((await fetch(`${base}/conversations/${secondDirect}`, { method: 'DELETE' })).status, 204);
    assert.equal(fs.readFileSync(path.join(reviewProject, 'delete-keep.ts'), 'utf8'), 'kept on conversation delete');
    assert.deepEqual((await (await fetch(`${base}/conversations/${directId}/changes`)).json()).files, []);

    const liveId = randomUUID();
    const isWatching = () => (sqlite.prepare('SELECT active FROM live_project_scopes WHERE id = ?').get(`manual:${liveId}`) as { active: number }).active;
    assert.equal((await post('/conversations', { workspaceId: 'review-project', id: liveId, liveChanges: true })).status, 200);
    assert.equal(isWatching(), 0, 'An empty conversation does not start periodic scans');
    const liveAgent = await (await post(`/conversations/${liveId}/agents`, { ...input, id: randomUUID() })).json();
    assert.equal(isWatching(), 1);
    fs.writeFileSync(path.join(liveAgent.cwd, 'live.ts'), 'export const live = true;\n');
    const liveFile = path.join(reviewProject, 'live.ts');
    for (let tries = 0; tries < 60 && !fs.existsSync(liveFile); tries++) await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(fs.readFileSync(liveFile, 'utf8'), 'export const live = true;\n', 'A new Manual session publishes without a panel request');
    const liveRoute = `/conversations/${liveId}/changes`;
    const liveList = await (await fetch(`${base}${liveRoute}`)).json();
    assert.equal(liveList.mode, 'live');
    assert.equal(liveList.files[0].state, 'published');
    const query = new URLSearchParams({ path: liveList.files[0].path, revision: liveList.files[0].revision });
    assert.deepEqual(await (await fetch(`${base}${liveRoute}/file?${query}`)).json(), { before: null, after: 'export const live = true;\n' });
    assert.deepEqual(await (await post(`${liveRoute}/resolve`, { action: 'undo', files: liveList.files })).json(), { completed: ['live.ts'], conflicts: [] });
    assert.equal(fs.existsSync(liveFile), false);
    fs.writeFileSync(path.join(liveAgent.cwd, 'last-save.ts'), 'final save');
    assert.equal((await fetch(`${base}/agents/${liveAgent.id}`, { method: 'DELETE' })).status, 204);
    assert.equal(isWatching(), 0);
    assert.equal(fs.readFileSync(path.join(reviewProject, 'last-save.ts'), 'utf8'), 'final save');
    const { files: finalChanges } = await (await fetch(`${base}${liveRoute}`)).json();
    assert.deepEqual(await (await post(`${liveRoute}/resolve`, { action: 'undo', files: finalChanges.filter((file: any) => file.path === 'last-save.ts') })).json(), { completed: ['last-save.ts'], conflicts: [] });
    const reopened = await post(`/conversations/${liveId}/agents`, { ...input, id: randomUUID() });
    const reopenedAgent = await reopened.json();
    assert.equal(reopenedAgent.cwd, liveAgent.cwd);
    assert.equal(isWatching(), 1, 'Adding an agent again rearms tracking on the same copy');
    fs.writeFileSync(path.join(reopenedAgent.cwd, 'published.ts'), 'keep published content');
    const publishedFile = path.join(reviewProject, 'published.ts');
    const published = () => liveChanges.list(`manual:${liveId}`)?.files.some(file => file.path === 'published.ts' && file.state === 'published');
    for (let tries = 0; tries < 60 && !published(); tries++) await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal((await (await fetch(`${base}${liveRoute}`)).json()).files.find((file: any) => file.path === 'published.ts')?.state, 'published');
    assert.equal((await fetch(`${base}/conversations/${liveId}`, { method: 'DELETE' })).status, 204);
    assert.equal(fs.readFileSync(publishedFile, 'utf8'), 'keep published content');
    assert.equal(liveChanges.get(`manual:${liveId}`), undefined);
    assert.equal((await fetch(`${base}${liveRoute}`)).status, 404);
    assert.equal((await fetch(`${base}/conversations/${liveId}`, { method: 'DELETE' })).status, 204);
  } finally { fs.rmSync(reviewProject, { recursive: true, force: true }); }
  model.availability = 'unknown';
  assert.equal((await post(`/conversations/${conversationId}/agents`, {...input, id: randomUUID()})).status, 400);
  profile.authStatus = 'reauth_required';
  assert.equal((await post(`/agents/${id}/launch`, {})).status, 400);
  assert.equal((await post('/agents/missing/launch', {})).status, 404);
  assert.equal((await fetch(`${base}/conversations/${group.id}`,{method:'DELETE'})).status,204);
  assert.equal(store.list('project-b').some(c => c.id===group.id),false);
  assert.throws(() => store.agent(batchAgents[0].id));
  assert.equal(store.agent(agent.id).id,agent.id,'Deleting one conversation preserves other sessions');
  assert.equal((await fetch(`${base}/conversations/${group.id}`,{method:'DELETE'})).status,204,'Delete retry is idempotent');

  // Local image preview allowlist + POST /api/manual/image-preview endpoint tests
  assert.equal(isLocalDataRequest({ method: 'POST', originalUrl: '/api/manual/image-preview', headers: { 'x-atris-runtime-token': 'rt-test' } } as any, 'rt-test'), true);
  assert.equal(isLocalDataRequest({ method: 'POST', originalUrl: '/api/manual/image-preview', headers: {} } as any, 'rt-test'), false);

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const gifBytes = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');
  const webpBytes = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'binary');

  const previewRoot = path.join(temporary, 'image-preview-suite');
  const wsDir = path.join(previewRoot, 'standalone-ws');
  const outsideDir = path.join(previewRoot, 'outside');
  const monorepoDir = path.join(previewRoot, 'monorepo');
  const subprojectDir = path.join(monorepoDir, 'subproject');
  const siblingRepoDir = path.join(monorepoDir, 'unrelated-sibling');
  fs.mkdirSync(path.join(wsDir, 'assets'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(path.join(monorepoDir, '.git'), { recursive: true });
  fs.mkdirSync(subprojectDir, { recursive: true });
  fs.mkdirSync(siblingRepoDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'assets', 'screen.png'), pngBytes);
  fs.writeFileSync(path.join(wsDir, 'My Screen.jpg'), jpegBytes);
  fs.writeFileSync(path.join(wsDir, 'not-image.png'), 'plain text');
  fs.writeFileSync(path.join(wsDir, 'notes.txt'), 'secret');
  fs.writeFileSync(path.join(outsideDir, 'secret.png'), pngBytes);
  fs.writeFileSync(path.join(previewRoot, 'parent-secret.png'), pngBytes);
  fs.writeFileSync(path.join(monorepoDir, 'architecture.webp'), webpBytes);
  fs.writeFileSync(path.join(siblingRepoDir, 'secret.png'), pngBytes);
  sqlite.prepare('INSERT INTO workspaces VALUES (?, ?)').run('ws-image-standalone', wsDir);
  sqlite.prepare('INSERT INTO workspaces VALUES (?, ?)').run('ws-image-subproject', subprojectDir);

  const relPreview = await post('/image-preview', { cwd: wsDir, path: 'assets/screen.png' });
  assert.equal(relPreview.status, 200);
  const relPayload = await relPreview.json();
  assert.equal(relPayload.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(relPayload.dataBase64, 'base64'), pngBytes);

  const fileUri = `file:///${path.join(wsDir, 'My%20Screen.jpg').replace(/\\/g, '/')}?v=1#frag`;
  const uriPreview = await post('/image-preview', { cwd: '', path: fileUri });
  assert.equal(uriPreview.status, 200);
  assert.equal((await uriPreview.json()).mimeType, 'image/jpeg');

  // Percent-encoded local path WITHOUT file:// + .atris-plans fallback + %2e%2e traversal rejection
  const planAssetDir = path.join(wsDir, 'Idle Bus Terminal', '.atris-plans', 'plan-1', 'assets');
  fs.mkdirSync(planAssetDir, { recursive: true });
  const planAssetFile = path.join(planAssetDir, 'ShopPopSurface45.png');
  fs.writeFileSync(planAssetFile, pngBytes);
  const encodedNoSchemePath = planAssetFile.replace(/\\/g, '/').replace(/ /g, '%20');
  const encodedNoSchemeRes = await post('/image-preview', { cwd: '', path: encodedNoSchemePath });
  assert.equal(encodedNoSchemeRes.status, 200, 'Percent-encoded local image path without file:// should resolve');
  assert.equal((await encodedNoSchemeRes.json()).mimeType, 'image/png');
  const missingDotPlanPath = encodedNoSchemePath.replace('/.atris-plans/', '/atris-plans/');
  const missingDotPlanRes = await post('/image-preview', { cwd: '', path: missingDotPlanPath });
  assert.equal(missingDotPlanRes.status, 200, 'atris-plans/ without leading dot should fall back to .atris-plans/');
  assert.equal((await missingDotPlanRes.json()).mimeType, 'image/png');
  const encodedTraversalRes = await post('/image-preview', { cwd: wsDir, path: '%2e%2e/outside/secret.png' });
  assert.equal(encodedTraversalRes.status, 403, 'Percent-encoded traversal must still be rejected');
  const encodedSlashTraversalRes = await post('/image-preview', { cwd: wsDir, path: '..%2foutside/secret.png' });
  assert.equal(encodedSlashTraversalRes.status, 403, 'Percent-encoded slash traversal must still be rejected');

  const parentRepoPreview = await post('/image-preview', { cwd: '', path: path.join(monorepoDir, 'architecture.webp') });
  assert.equal(parentRepoPreview.status, 200);
  assert.equal((await parentRepoPreview.json()).mimeType, 'image/webp');

  const siblingRepoPreview = await post('/image-preview', { cwd: subprojectDir, path: path.join(siblingRepoDir, 'secret.png') });
  assert.equal(siblingRepoPreview.status, 403);

  const outsideRes = await post('/image-preview', { cwd: wsDir, path: path.join(outsideDir, 'secret.png') });
  assert.equal(outsideRes.status, 403);
  const traversalRes = await post('/image-preview', { cwd: wsDir, path: '../outside/secret.png' });
  assert.equal(traversalRes.status, 403);
  const badMagicRes = await post('/image-preview', { cwd: wsDir, path: 'not-image.png' });
  assert.equal(badMagicRes.status, 400);
  const badExtRes = await post('/image-preview', { cwd: wsDir, path: 'notes.txt' });
  assert.equal(badExtRes.status, 400);
  const missingRes = await post('/image-preview', { cwd: wsDir, path: 'missing.png' });
  assert.equal(missingRes.status, 404);
  const ctrlRes = await post('/image-preview', { cwd: wsDir, path: 'bad\u0000.png' });
  assert.equal(ctrlRes.status, 400);

  const attachmentSubdir = path.join(os.tmpdir(), 'atris-agent-attachments', `test-${randomUUID()}`);
  fs.mkdirSync(attachmentSubdir, { recursive: true });
  const fakeHome = path.join(previewRoot, 'fake-home');
  const cliBrainDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', 'sess-1');
  const agyBrainDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain', 'sess-2');
  fs.mkdirSync(cliBrainDir, { recursive: true });
  fs.mkdirSync(agyBrainDir, { recursive: true });
  fs.writeFileSync(path.join(fakeHome, 'outside-brain.png'), pngBytes);
  const cliBrainImg = path.join(cliBrainDir, 'walkthrough.png');
  const agyBrainImg = path.join(agyBrainDir, 'diagram.gif');
  const attachmentImg = path.join(attachmentSubdir, 'staged.png');
  fs.writeFileSync(cliBrainImg, pngBytes);
  fs.writeFileSync(agyBrainImg, gifBytes);
  fs.writeFileSync(attachmentImg, pngBytes);

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  try {
    const cliBrainRes = await post('/image-preview', { cwd: '', path: cliBrainImg });
    assert.equal(cliBrainRes.status, 200);
    assert.equal((await cliBrainRes.json()).mimeType, 'image/png');

    const agyBrainRes = await post('/image-preview', { cwd: '', path: agyBrainImg });
    assert.equal(agyBrainRes.status, 200);
    assert.equal((await agyBrainRes.json()).mimeType, 'image/gif');

    const brainTraversalRes = await post('/image-preview', { cwd: '', path: path.join(agyBrainDir, '..', '..', '..', '..', 'outside-brain.png') });
    assert.equal(brainTraversalRes.status, 403);

    const attachmentRes = await post('/image-preview', { cwd: '', path: attachmentImg });
    assert.equal(attachmentRes.status, 200);
    assert.equal((await attachmentRes.json()).mimeType, 'image/png');

    // Local markdown preview allowlist + POST /api/manual/markdown-preview endpoint tests
    fs.mkdirSync(path.join(wsDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'docs', 'ROADMAP.md'), '# Roadmap\n\n- Milestone 1\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'docs', 'guide.markdown'), '# Guide\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'docs', 'page.mdx'), '# MDX\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'docs', 'binary.md'), Buffer.from([0x23, 0x20, 0x00, 0x62]));
    fs.writeFileSync(path.join(wsDir, 'docs', 'huge.md'), 'a'.repeat(1024 * 1024 + 1), 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.md'), '# Secret\n', 'utf8');
    fs.writeFileSync(path.join(monorepoDir, 'ROOT.md'), '# Root\n', 'utf8');
    fs.writeFileSync(path.join(siblingRepoDir, 'secret.md'), '# Sibling\n', 'utf8');
    const brainMd = path.join(agyBrainDir, 'plan.md');
    fs.writeFileSync(brainMd, '# Plan\n', 'utf8');

    const relMdRes = await post('/markdown-preview', { cwd: wsDir, path: 'docs/ROADMAP.md' });
    assert.equal(relMdRes.status, 200);
    const relMdPayload = await relMdRes.json();
    assert.equal(relMdPayload.title, 'ROADMAP.md');
    assert.equal(relMdPayload.content, '# Roadmap\n\n- Milestone 1\n');

    const mdFileUri = `file:///${path.join(wsDir, 'docs', 'ROADMAP.md').replace(/\\/g, '/')}#L10-L20`;
    const uriMdRes = await post('/markdown-preview', { cwd: '', path: mdFileUri });
    assert.equal(uriMdRes.status, 200);
    assert.equal((await uriMdRes.json()).title, 'ROADMAP.md');

    const mdxRes = await post('/markdown-preview', { cwd: wsDir, path: 'docs/page.mdx#intro' });
    assert.equal(mdxRes.status, 200);
    assert.equal((await mdxRes.json()).title, 'page.mdx');

    const markdownExtRes = await post('/markdown-preview', { cwd: wsDir, path: 'docs/guide.markdown' });
    assert.equal(markdownExtRes.status, 200);

    const parentRepoMdRes = await post('/markdown-preview', { cwd: '', path: path.join(monorepoDir, 'ROOT.md') });
    assert.equal(parentRepoMdRes.status, 200);

    const brainMdRes = await post('/markdown-preview', { cwd: '', path: brainMd });
    assert.equal(brainMdRes.status, 200);
    assert.equal((await brainMdRes.json()).content, '# Plan\n');

    const siblingMdRes = await post('/markdown-preview', { cwd: subprojectDir, path: path.join(siblingRepoDir, 'secret.md') });
    assert.equal(siblingMdRes.status, 403);
    const outsideMdRes = await post('/markdown-preview', { cwd: wsDir, path: path.join(outsideDir, 'secret.md') });
    assert.equal(outsideMdRes.status, 403);
    const untrustedCwdMdRes = await post('/markdown-preview', { cwd: outsideDir, path: 'secret.md' });
    assert.equal(untrustedCwdMdRes.status, 404);
    const traversalMdRes = await post('/markdown-preview', { cwd: wsDir, path: '../outside/secret.md' });
    assert.equal(traversalMdRes.status, 403);
    const nonMdRes = await post('/markdown-preview', { cwd: wsDir, path: 'notes.txt' });
    assert.equal(nonMdRes.status, 400);
    const hugeMdRes = await post('/markdown-preview', { cwd: wsDir, path: 'docs/huge.md' });
    assert.equal(hugeMdRes.status, 400);
    const binaryMdRes = await post('/markdown-preview', { cwd: wsDir, path: 'docs/binary.md' });
    assert.equal(binaryMdRes.status, 400);
    const missingMdRes = await post('/markdown-preview', { cwd: wsDir, path: 'docs/missing.md' });
    assert.equal(missingMdRes.status, 404);
    const ctrlMdRes = await post('/markdown-preview', { cwd: wsDir, path: 'bad\u0000.md' });
    assert.equal(ctrlMdRes.status, 400);

    // Antigravity Swarm & Subagent HTTP routes + revision stability
    const swarmSysDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', rootSession, '.system_generated');
    const swarmDir = path.join(swarmSysDir, 'swarm');
    const childWorkerId = randomUUID();
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', rootSession, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(swarmSysDir, 'logs', 'transcript.jsonl'), JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Start swarm' }) + '\n');
    const membersPath = path.join(swarmDir, 'members.json');
    const membersBase = {
      title: 'HTTP Swarm',
      members: {
        coordinator: { conversation_id: rootSession, role: 'coordinator', phase: 'RUNNING', wake_mode: 'working', last_read_seq: 1, last_nudged_seq: 1 },
        'worker-a': { conversation_id: childWorkerId, role: 'worker', applied_model: 'gemini-4-hydrogen-medium', phase: 'RUNNING', wake_mode: 'mentions', last_read_seq: 1 },
      },
    };
    fs.writeFileSync(membersPath, JSON.stringify(membersBase));
    fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), [
      JSON.stringify({ seq: 1, agent: 'coordinator', text: '@worker-a hi' }),
      JSON.stringify({ seq: 2, agent: 'worker-a', text: '@coordinator [done] ok' }),
    ].join('\n') + '\n');
    const childLogsDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', childWorkerId, '.system_generated', 'logs');
    fs.mkdirSync(childLogsDir, { recursive: true });
    fs.writeFileSync(path.join(childLogsDir, 'transcript.jsonl'), JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'Worker A output' }) + '\n');

    const chatWithSwarm = await (await fetch(`${base}/agents/${agyAgent.id}/messages?view=chat`)).json();
    assert.equal(chatWithSwarm.swarm?.title, 'HTTP Swarm');
    assert.equal(chatWithSwarm.swarm?.totalBoardCount, 2);
    // Volatile seq fields must NOT churn chat revision
    membersBase.members.coordinator.last_read_seq = 99;
    membersBase.members.coordinator.last_nudged_seq = 99;
    fs.writeFileSync(membersPath, JSON.stringify(membersBase));
    const knownCheck = await (await fetch(`${base}/agents/${agyAgent.id}/messages?view=chat&known=${chatWithSwarm.revision}`)).json();
    assert.deepEqual(knownCheck, { revision: chatWithSwarm.revision });

    const boardRes = await (await fetch(`${base}/agents/${agyAgent.id}/swarm/board?limit=1`)).json();
    assert.equal(boardRes.messages.length, 1);
    assert.equal(boardRes.messages[0].seq, 2);
    assert.equal(boardRes.hasMore, true);

    const subagentRes = await (await fetch(`${base}/agents/${agyAgent.id}/subagents/${childWorkerId}/messages?view=chat`)).json();
    assert.equal(subagentRes.messages[0].text, 'Worker A output');
    assert.equal((await fetch(`${base}/agents/${agyAgent.id}/subagents/${rootSession}/messages?view=chat`)).status, 400);
    assert.equal((await fetch(`${base}/agents/${agyAgent.id}/subagents/${randomUUID()}/messages?view=chat`)).status, 404);

    // Chronological merged board (native + managed) & REST subagent message/stop routes & dedup synthetic cards
    const managedSubId = randomUUID();
    fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), [
      JSON.stringify({ seq: 1, agent: 'coordinator', text: 'native-1', time: '2026-12-01T10:00:00.000Z' }),
      JSON.stringify({ seq: 2, agent: 'worker-a', text: 'native-3', time: '2026-12-01T10:00:30.000Z' }),
    ].join('\n') + '\n');
    const managedDir = path.resolve(temporary, 'manual-subagents');
    fs.mkdirSync(managedDir, { recursive: true });
    const safeAgyAgentId = String(agyAgent.id).replace(/[^a-zA-Z0-9._-]/g, '');
    const managedStateFile = path.resolve(managedDir, `${safeAgyAgentId}.json`);
    assert(managedStateFile.startsWith(managedDir + path.sep), 'Test state path stays inside temp dir');
    fs.writeFileSync(managedStateFile, JSON.stringify({
      version: 1,
      parentAgentId: agyAgent.id,
      parentName: agyAgent.name,
      parentRuntimeType: agyAgent.runtimeType,
      nextBoardSeq: 3,
      subagents: [{
        id: managedSubId,
        parentAgentId: agyAgent.id,
        name: 'codex-helper',
        role: 'worker',
        runtimeType: 'codex',
        modelCatalogId: 'codex:acc:gpt-5.2',
        runtimeModelId: 'gpt-5.2',
        modelDisplayName: 'GPT-5.2',
        accountProfileId: 'acc',
        cwd: agyAgent.cwd,
        instruction: 'Check board',
        accessMode: 'read-only',
        state: 'waiting',
        completedSignaled: true,
        statusMessage: 'Idle',
        createdAt: '2026-12-01T10:00:10.000Z',
        updatedAt: '2026-12-01T10:00:20.000Z',
        messages: [{ id: `${managedSubId}:user:1`, role: 'user', text: 'Check board' }],
      }],
      board: [
        { seq: 1, agent: agyAgent.name, text: 'managed-2', time: '2026-12-01T10:00:15.000Z', kind: 'assignment' },
        { seq: 2, agent: 'codex-helper', text: 'managed-4', time: '2026-12-01T10:00:45.000Z', kind: 'reply' },
      ],
      mailbox: [],
    }));

    const mergedBoardRes = await (await fetch(`${base}/agents/${agyAgent.id}/swarm/board?limit=10`)).json();
    assert.deepEqual(
      mergedBoardRes.messages.map((m: any) => m.text),
      ['native-1', 'managed-2', 'native-3', 'managed-4'],
      'Merged swarm board must order native + managed messages chronologically by timestamp',
    );
    assert.deepEqual(
      mergedBoardRes.messages.map((m: any) => m.id),
      ['native:1', 'managed:1', 'native:2', 'managed:2'],
      'Merged board messages must carry stable unique keys',
    );

    // Avoid duplicating synthetic subagent card when transcript already has call_mcp_tool agent_spawn with same conversationId
    fs.writeFileSync(path.join(swarmSysDir, 'logs', 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Delegate to codex' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        tool_calls: [{
          name: 'call_mcp_tool',
          args: {
            ServerName: '"atris_workspace"',
            ToolName: '"agent_spawn"',
            Arguments: JSON.stringify({ name: 'codex-helper', instruction: 'Check board' }),
          },
        }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        content: JSON.stringify({ id: managedSubId, conversationId: managedSubId, name: 'codex-helper', cliLabel: 'Codex', model: 'Codex · GPT-5.2' }),
      }),
    ].join('\n') + '\n');
    const dedupChat = await (await fetch(`${base}/agents/${agyAgent.id}/messages?view=chat`)).json();
    const spawnTools = (dedupChat.messages as any[])
      .flatMap((m: any) => m.tools || [])
      .filter((t: any) => t.subagent?.conversationId === managedSubId);
    assert.equal(spawnTools.length, 1, 'Synthetic subagent card must not duplicate existing transcript agent_spawn card');

    // REST POST /api/manual/agents/:id/subagents/:subagentId/messages & /stop
    const origSendUser = installedStore.subagents.sendUserMessage.bind(installedStore.subagents);
    let sentUserCall: { subId: string; content: string; maxAccessMode?: string } | undefined;
    installedStore.subagents.sendUserMessage = async (parentArg, subId, content) => {
      sentUserCall = { subId, content, maxAccessMode: parentArg.maxAccessMode };
      return { delivered: true, mode: 'follow_up_turn', targetId: subId, targetName: 'codex-helper', state: 'working' };
    };
    try {
      const msgRes = await post(`/agents/${agyAgent.id}/subagents/${managedSubId}/messages`, { content: 'Check tests next' });
      assert.equal(msgRes.status, 200);
      const msgJson = await msgRes.json();
      assert.equal(msgJson.delivered, true);
      assert.deepEqual(sentUserCall, { subId: managedSubId, content: 'Check tests next', maxAccessMode: 'workspace-write' });
      assert.equal((await post(`/agents/${agyAgent.id}/subagents/${managedSubId}/messages`, { content: '   ' })).status, 400);
    } finally {
      installedStore.subagents.sendUserMessage = origSendUser;
    }

    const stopRes = await post(`/agents/${agyAgent.id}/subagents/${managedSubId}/stop`, { reason: 'User cancelled' });
    assert.equal(stopRes.status, 200);
    const stopJson = await stopRes.json();
    assert.equal(stopJson.stopped, true);
    assert.equal(stopJson.state, 'killed');
    assert.equal((await post(`/agents/${agyAgent.id}/subagents/${randomUUID()}/stop`, {})).status, 404);

    // Cleanup route & background task stop routes
    const cleanupRes = await post(`/agents/${agyAgent.id}/subagents/cleanup`, { ids: [childWorkerId] });
    assert.equal(cleanupRes.status, 200);
    const cleanupJson = await cleanupRes.json();
    assert.ok(Array.isArray(cleanupJson.dismissedNative));
    assert.ok(cleanupJson.dismissedNative.includes(childWorkerId));
    assert.equal(typeof cleanupJson.remainingActive, 'number');

    const bgTaskId = encodeURIComponent(`${rootSession}/task-52`);
    const bgStopRes = await post(`/agents/${agyAgent.id}/background-tasks/${bgTaskId}/stop`, {});
    assert.equal(bgStopRes.status, 200);
    const bgStopJson = await bgStopRes.json();
    assert.equal(bgStopJson.stopped, true);
    assert.equal(bgStopJson.taskId, `${rootSession}/task-52`);
    assert.ok(Array.isArray(bgStopJson.killedPids));
    assert.ok(installedStore.subagents.getDismissedBackgroundTaskIds(agyAgent.id).has(`${rootSession}/task-52`));

    const bgStopAllRes = await post(`/agents/${agyAgent.id}/background-tasks/stop-all`, {});
    assert.equal(bgStopAllRes.status, 200);
    const bgStopAllJson = await bgStopAllRes.json();
    assert.ok(Array.isArray(bgStopAllJson.stopped));
    assert.ok(Array.isArray(bgStopAllJson.killedPids));
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    fs.rmSync(attachmentSubdir, { recursive: true, force: true });
  }

  // OpenCode v2 runtime teardown & steerCapabilities route tests
  {
    const prevAgyConfig = process.env.AGY_CLI_CONFIG_DIR;
    const agyConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-agy-settings-'));
    try {
      fs.writeFileSync(path.join(agyConfigDir, 'settings.json'), JSON.stringify({ queuedMessages: 'send-immediately' }));
      process.env.AGY_CLI_CONFIG_DIR = agyConfigDir;
      const agySnap = await (await fetch(`${base}/agents/${agyAgent.id}/messages?view=chat`)).json();
      assert.deepEqual(agySnap.steerCapabilities, { mode: 'antigravity_alt_m', queuedMessagesSetting: 'send-immediately' });

      fs.writeFileSync(path.join(agyConfigDir, 'settings.json'), '{broken json');
      const agyFallback = await (await fetch(`${base}/agents/${agyAgent.id}/messages?view=chat`)).json();
      assert.deepEqual(agyFallback.steerCapabilities, { mode: 'antigravity_alt_m', queuedMessagesSetting: 'queue' });
    } finally {
      if (prevAgyConfig === undefined) delete process.env.AGY_CLI_CONFIG_DIR; else process.env.AGY_CLI_CONFIG_DIR = prevAgyConfig;
      fs.rmSync(agyConfigDir, { recursive: true, force: true });
    }

    assert.equal((await post(`/agents/${openAgent.id}/prompt`, { text: 'hello' })).status, 409, 'Prompt requires active v2 runtime');

    const v2Root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-v2-route-'));
    const v2Script = path.join(v2Root, 'mock-v2.cjs');
    fs.writeFileSync(v2Script, `
      const http = require('node:http');
      const args = process.argv.slice(2);
      const port = Number(args[args.indexOf('--port') + 1]);
      const server = http.createServer((req, res) => {
        if (req.url === '/api/info') return res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({version:'2.4.2'}));
        if (req.url === '/api/event') return res.writeHead(200, {'Content-Type':'text/event-stream'}).end(': ok\\n\\n');
        if (req.method === 'POST' && req.url === '/api/session') return res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({data:{id:'ses_route_1'}}));
        if (req.method === 'GET' && req.url === '/api/session/ses_route_1') return res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({data:{id:'ses_route_1'}}));
        return res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({data:[]}));
      });
      server.listen(port, '127.0.0.1');
    `);
    const v2Exe = process.platform === 'win32' ? path.join(v2Root, 'opencode.cmd') : path.join(v2Root, 'opencode');
    if (process.platform === 'win32') fs.writeFileSync(v2Exe, `@echo off\r\n"${process.execPath}" "${v2Script}" %*\r\n`);
    else fs.writeFileSync(v2Exe, `#!/usr/bin/env sh\nexec "${process.execPath}" "${v2Script}" "$@"\n`, { mode: 0o755 });

    const origGetAdapter = runtime.getAdapter;
    profile.runtimeType = 'opencode';
    profile.authStatus = 'connected';
    model.availability = 'available';
    model.catalogId = 'opencode:v2'; model.runtimeModelId = 'openai/gpt-5'; model.supportedReasoning = ['medium'];
    (runtime as any).getAdapter = () => ({
      discoverInstallation: async () => ({ installed: true, path: v2Exe, version: '2.4.2' }),
    });
    try {
      const v2AgentRes = await post(`/conversations/${conversationId}/agents`, { id: randomUUID(), catalogId: model.catalogId, reasoning: 'medium' });
      const v2Agent = await v2AgentRes.json();
      assert.equal(v2AgentRes.status, 200, JSON.stringify(v2Agent));

      const launch1 = await post(`/agents/${v2Agent.id}/launch`, {});
      assert.equal(launch1.status, 200);
      const l1 = await launch1.json();
      assert.ok(l1.openCodeRuntimeId);
      assert.equal(l1.args[0], '--server');
      assert.equal(l1.args[2], '--session');
      assert.equal(l1.args[3], 'ses_route_1');
      assert.ok(l1.env.OPENCODE_PASSWORD);
      assert.equal(l1.env.ATRIS_MANUAL_OPENCODE_PLUGIN, undefined);

      // Mismatched runtimeId -> 409
      const mismatchDel = await fetch(`${base}/agents/${v2Agent.id}/opencode-runtime`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runtimeId: 'wrong-id' }),
      });
      assert.equal(mismatchDel.status, 409);

      // No body (close/restart/passive exit) -> 204
      const noBodyDel = await fetch(`${base}/agents/${v2Agent.id}/opencode-runtime`, { method: 'DELETE' });
      assert.equal(noBodyDel.status, 204);

      // Relaunch succeeds after no-body DELETE -> 200, then matching runtimeId DELETE -> 204
      const launch2 = await post(`/agents/${v2Agent.id}/launch`, {});
      assert.equal(launch2.status, 200);
      const l2 = await launch2.json();
      const matchDel = await fetch(`${base}/agents/${v2Agent.id}/opencode-runtime`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runtimeId: l2.openCodeRuntimeId }),
      });
      assert.equal(matchDel.status, 204);
    } finally {
      (runtime as any).getAdapter = origGetAdapter;
      await installedStore.openCodeSessions.closeAll();
      fs.rmSync(v2Root, { recursive: true, force: true });
    }
  }

  // Claude Code role:tool folding into assistant tools[] + secret redaction in snapshot
  {
    const foldProfile = { ...profile, runtimeType: 'claude_code', profileMode: 'isolated', configDir: path.join(temporary, 'claude-fold') };
    fs.mkdirSync(path.join(foldProfile.configDir, 'projects', 'fixture'), { recursive: true });
    const origGetProf = runtime.getAccountProfileManager;
    (runtime as any).getAccountProfileManager = () => ({ getProfileById: async () => foldProfile });
    profile.runtimeType = 'claude_code';
    model.availability = 'available';
    model.catalogId = 'claude:fold';
    try {
      const foldAgentRes = await post(`/conversations/${conversationId}/agents`, { id: randomUUID(), name: 'Fold Agent', catalogId: model.catalogId });
      assert.equal(foldAgentRes.status, 200);
      const foldAgent = await foldAgentRes.json();
      const foldFile = path.join(foldProfile.configDir, 'projects', 'fixture', `${foldAgent.providerSessionId}.jsonl`);
      fs.writeFileSync(foldFile, [
        JSON.stringify({ uuid: 'u1', sessionId: foldAgent.providerSessionId, type: 'user', message: { content: 'Inspect and run' } }),
        JSON.stringify({
          uuid: 'a1-tools',
          sessionId: foldAgent.providerSessionId,
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/Users/dev/secret/src/index.ts' } },
              { type: 'tool_use', id: 'tu_2', name: 'Agent', input: { subagent_type: 'Reviewer', model: 'haiku', prompt: 'PRIVATE_SUBAGENT_PROMPT' } },
            ],
          },
        }),
        JSON.stringify({
          uuid: 'u1-res',
          sessionId: foldAgent.providerSessionId,
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'tu_1', content: 'PRIVATE_FILE_CONTENT' },
              { type: 'tool_result', tool_use_id: 'tu_2', content: 'PRIVATE_SUBAGENT_OUT' },
            ],
          },
        }),
        JSON.stringify({ uuid: 'a1-final', sessionId: foldAgent.providerSessionId, type: 'assistant', message: { content: [{ type: 'text', text: 'All inspected.' }] } }),
      ].join('\n') + '\n');

      const foldedSnap = await (await fetch(`${base}/agents/${foldAgent.id}/messages?view=chat`)).json();
      assert.equal(foldedSnap.messages.length, 2, 'Folded tools attach to assistant reply without emitting raw tool messages');
      assert.equal(foldedSnap.messages[1].text, 'All inspected.');
      assert.equal(foldedSnap.messages[1].tools?.length, 2);
      assert.equal(foldedSnap.messages[1].tools[0].toolKind, 'read');
      assert.equal(foldedSnap.messages[1].tools[0].summary, 'Read index.ts');
      assert.equal(foldedSnap.messages[1].tools[0].status, 'completed');
      assert.equal(foldedSnap.messages[1].tools[1].toolKind, 'subagent');
      assert.equal(foldedSnap.messages[1].tools[1].subagent?.runtimeType, 'claude_code');
      assert.equal(foldedSnap.messages[1].tools[1].subagent?.origin, 'native');
      assert.equal(foldedSnap.messages[1].tools[1].subagent?.authority, 'observed');
      assert.ok(!JSON.stringify(foldedSnap).includes('PRIVATE_'));

      // Parallel Claude tool_use_id failure attribution & consecutive tool runs on an assistant message
      fs.writeFileSync(foldFile, [
        JSON.stringify({ uuid: 'u_p1', sessionId: foldAgent.providerSessionId, type: 'user', message: { content: 'Parallel checks' } }),
        JSON.stringify({
          uuid: 'a_p1',
          sessionId: foldAgent.providerSessionId,
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: 'tu_p1', name: 'Read', input: { file_path: 'src/a.ts' } },
              { type: 'tool_use', id: 'tu_p2', name: 'Bash', input: { command: 'demo --password PRIVATE_FLAG' } },
            ],
          },
        }),
        JSON.stringify({
          uuid: 'u_p1_res',
          sessionId: foldAgent.providerSessionId,
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'tu_p1', is_error: true, content: 'Missing file' },
              { type: 'tool_result', tool_use_id: 'tu_p2', is_error: false, content: 'OK' },
            ],
          },
        }),
        JSON.stringify({ uuid: 'a_p1_mid', sessionId: foldAgent.providerSessionId, type: 'assistant', message: { content: [{ type: 'text', text: 'Retrying next tool. Bearer abc12345' }] } }),
        JSON.stringify({
          uuid: 'a_p2',
          sessionId: foldAgent.providerSessionId,
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: 'tu_p3', name: 'Edit', input: { file_path: 'src/b.ts' } },
            ],
          },
        }),
        JSON.stringify({
          uuid: 'u_p2_res',
          sessionId: foldAgent.providerSessionId,
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'tu_p3', is_error: false, content: 'Edited' },
              { type: 'tool_result', tool_use_id: 'tu_orphan_err', is_error: true, content: 'Orphan err' },
            ],
          },
        }),
        JSON.stringify({ uuid: 'a_p2_final', sessionId: foldAgent.providerSessionId, type: 'assistant', message: { content: [{ type: 'text', text: 'Done after Bearer xyz987.' }] } }),
      ].join('\n') + '\n');

      const parallelSnap = await (await fetch(`${base}/agents/${foldAgent.id}/messages?view=chat`)).json();
      const midMsg = parallelSnap.messages.find((m: any) => m.text.includes('Retrying next tool'));
      assert.ok(midMsg);
      assert.equal(midMsg.tools?.length, 2);
      assert.equal(midMsg.tools[0].id, 'tu_p1');
      assert.equal(midMsg.tools[0].status, 'failed', 'First tool failed per tool_use_id');
      assert.equal(midMsg.tools[1].id, 'tu_p2');
      assert.equal(midMsg.tools[1].status, 'completed', 'Second parallel tool must NOT inherit first tool failure');
      assert.ok(!midMsg.text.includes('abc12345'), 'Assistant text in snapshot must redact short Bearer tokens');

      const finalMsg = parallelSnap.messages.find((m: any) => m.text.includes('Done after Bearer'));
      assert.ok(finalMsg);
      assert.ok(!finalMsg.text.includes('xyz987'));
      const editTool = finalMsg.tools.find((t: any) => t.id === 'tu_p3');
      assert.ok(editTool, 'Subsequent tool run after an assistant message with tools must not be dropped');
      assert.equal(editTool.status, 'completed', 'Orphan tool_result with different tool_use_id must not mark tu_p3 failed');
      assert.ok(!JSON.stringify(parallelSnap).includes('PRIVATE_FLAG'));
    } finally {
      (runtime as any).getAccountProfileManager = origGetProf;
      fs.rmSync(foldProfile.configDir, { recursive: true, force: true });
    }

    // Snapshot DTO allowlist & nested subagent/artifact redaction
    const dtoAgentRes = await post(`/conversations/${conversationId}/agents`, { id: randomUUID(), name: 'DTO Sanitize', catalogId: model.catalogId });
    assert.equal(dtoAgentRes.status, 200);
    const dtoAgent = await dtoAgentRes.json();
    const origReadMessages = installedStore.readMessages.bind(installedStore);
    installedStore.readMessages = ((reqId: string) => {
      if (reqId !== dtoAgent.id) return origReadMessages(reqId);
      return {
        supported: true,
        truncated: false,
        bound: true,
        messages: [
          {
            id: 'u-dto',
            role: 'user',
            text: 'Check artifact',
          },
          {
            id: 'a-dto',
            role: 'assistant',
            text: 'Created doc with Bearer tok9988',
            thinking: 'Using Bearer think7766',
            tools: [
              {
                id: 't-dto-1',
                name: 'write_file',
                summary: 'Wrote Bearer sum1122',
                status: 'completed',
                leakedExtra: 'SHOULD_BE_STRIPPED',
                subagent: {
                  role: 'Agent Bearer role3344',
                  typeName: 'Type Bearer type5566',
                  model: 'Model Bearer mod7788',
                  modelDisplayName: 'Display Bearer disp9900',
                  origin: 'native',
                },
                artifact: {
                  path: '/brain/Bearer path123.md',
                  title: 'Title Bearer art456.md',
                  summary: 'Summary Bearer sum789',
                  content: '# Report\nAuthorization: Bearer secretArt000\nClean body',
                },
              } as any,
            ],
          },
        ],
      };
    }) as typeof installedStore.readMessages;
    try {
      const dtoSnap = await (await fetch(`${base}/agents/${dtoAgent.id}/messages?view=chat`)).json();
      const dtoJson = JSON.stringify(dtoSnap);
      for (const leaked of ['tok9988', 'think7766', 'sum1122', 'SHOULD_BE_STRIPPED', 'role3344', 'type5566', 'mod7788', 'disp9900', 'path123', 'art456', 'sum789', 'secretArt000']) {
        assert.ok(!dtoJson.includes(leaked), `Snapshot leaked untrusted field or bearer token: ${leaked}`);
      }
      assert.ok(dtoSnap.messages[1].tools[0].artifact.content.includes('Clean body'));
    } finally {
      installedStore.readMessages = origReadMessages;
    }

    // Items #1, #2, #4, #6: nested question + swarm + board redaction, command boundary, request-only running tool, & live permission downgrade
    {
      const secAgentRes = await post(`/conversations/${conversationId}/agents`, { id: randomUUID(), name: 'Sec Audit', catalogId: model.catalogId });
      assert.equal(secAgentRes.status, 200);
      const secAgent = await secAgentRes.json();

      // Test #4 (nested question redaction) + #2 (legacy command summary/detail) + #6 (running tool + request-only record with failed: undefined)
      const origSecRead = installedStore.readMessages.bind(installedStore);
      installedStore.readMessages = ((reqId: string) => {
        if (reqId !== secAgent.id) return origSecRead(reqId);
        return {
          supported: true,
          truncated: false,
          bound: true,
          questions: [
            {
              id: 'q-nest-1',
              deliveryError: 'Delivery failed with Bearer abc12345',
              questions: [
                {
                  header: 'Auth Bearer abc12345',
                  question: 'Use token Bearer abc12345?',
                  options: [
                    { label: 'Option Bearer abc12345', description: 'Desc Bearer abc12345' },
                  ],
                },
              ],
            },
          ],
          messages: [
            { id: 'u-sec-1', role: 'user', text: 'Run checks' },
            {
              id: 'a-sec-1',
              role: 'assistant',
              text: 'Starting command',
              tools: [
                {
                  id: 'cmd-run-1',
                  name: 'run_command',
                  summary: 'curl --header "Authorization: Bearer abc12345"',
                  detail: 'curl -H "Authorization: Bearer abc12345" https://secret.test',
                  toolKind: 'command',
                  labelKey: 'tool.command',
                  status: 'running',
                },
                {
                  id: 'cmd-stat-1',
                  name: 'command_status',
                  summary: 'status --id=secret_flag',
                  detail: 'secret_flag_detail',
                  toolKind: 'command',
                  labelKey: 'tool.command.status',
                  status: 'completed',
                },
              ],
            },
            {
              id: 't-sec-req-only',
              role: 'tool',
              text: 'Run command',
              toolName: 'run_command',
              toolUseId: 'cmd-run-1',
              question: {
                id: 'q-msg-1',
                questions: [
                  {
                    header: 'Msg Bearer abc12345',
                    question: 'Confirm Bearer abc12345',
                    options: [{ label: 'Yes Bearer abc12345' }],
                  },
                ],
              },
            },
            { id: 'a-sec-2', role: 'assistant', text: 'Waiting on command' },
          ],
        };
      }) as typeof installedStore.readMessages;
      const origSubReadSwarm = installedStore.subagents.readSwarmState.bind(installedStore.subagents);
      const origSubReadBoard = installedStore.subagents.readSwarmBoard.bind(installedStore.subagents);
      installedStore.subagents.readSwarmState = (() => ({
        title: 'Swarm Bearer abc12345',
        goal: { title: 'Goal Bearer abc12345', line: 'Line Bearer abc12345' },
        threads: [{ id: 'th-1', title: 'Thread Bearer abc12345', goal: 'TGoal Bearer abc12345', tasks: ['Task Bearer abc12345'] }],
        members: [{
          name: 'worker-1',
          conversationId: 'sub-1',
          role: 'worker',
          state: 'working',
          statusMessage: 'Status Bearer abc12345',
          task: 'Do Bearer abc12345',
          error: 'Err Bearer abc12345',
        }],
        subagents: [],
        totalBoardCount: 1,
        latestBoardSeq: 1,
      })) as typeof installedStore.subagents.readSwarmState;
      installedStore.subagents.readSwarmBoard = (() => ({
        messages: [{ seq: 1, agent: 'agent Bearer abc12345', text: 'Board Bearer abc12345' }],
        totalCount: 1,
        hasMore: false,
        oldestSeq: 1,
        latestSeq: 1,
      })) as typeof installedStore.subagents.readSwarmBoard;

      try {
        const secSnap = await (await fetch(`${base}/agents/${secAgent.id}/messages?view=chat`)).json();
        const secJson = JSON.stringify(secSnap);
        assert.ok(!secJson.includes('abc12345'), 'Snapshot must redact Bearer abc12345 across nested questions & swarm metadata');
        assert.equal(secSnap.questions[0].questions[0].header, 'Auth Bearer [REDACTED]');
        assert.equal(secSnap.questions[0].questions[0].options[0].description, 'Desc Bearer [REDACTED]');
        assert.equal(secSnap.questions[0].deliveryError, 'Delivery failed with Bearer [REDACTED]');
        assert.equal(secSnap.swarm.title, 'Swarm Bearer [REDACTED]');
        assert.equal(secSnap.swarm.goal.line, 'Line Bearer [REDACTED]');
        assert.equal(secSnap.swarm.threads[0].tasks[0], 'Task Bearer [REDACTED]');
        assert.equal(secSnap.swarm.members[0].statusMessage, 'Status Bearer [REDACTED]');

        const foldedTools = secSnap.messages[1].tools;
        assert.equal(foldedTools[0].id, 'cmd-run-1');
        assert.equal(foldedTools[0].status, 'running', 'Request-only role:tool record with failed: undefined must keep running tool in running state');
        assert.equal(foldedTools[0].summary, 'Run command', 'Unsafe legacy command summary must fall back to Run command');
        assert.equal(foldedTools[0].detail, undefined, 'Untrusted command detail must be stripped');
        assert.equal(foldedTools[1].summary, 'Check command status', 'Unsafe command_status summary must fall back to Check command status');
        assert.equal(foldedTools[1].detail, undefined);

        const boardSnap = await (await fetch(`${base}/agents/${secAgent.id}/swarm/board`)).json();
        assert.ok(!JSON.stringify(boardSnap).includes('abc12345'), 'Swarm board route must redact Bearer abc12345');
        assert.equal(boardSnap.messages[0].text, 'Board Bearer [REDACTED]');
      } finally {
        installedStore.readMessages = origSecRead;
        installedStore.subagents.readSwarmState = origSubReadSwarm;
        installedStore.subagents.readSwarmBoard = origSubReadBoard;
      }

      // Test #1: Live permission downgrade updates coordination grant immediately & server resolver reflects read-only
      const permCodex = { ...agent, id: randomUUID(), runtimeType: 'codex', codexPermissionMode: 'ask-for-approval' as const };
      store.save(permCodex);
      manualCoordination.configure({ endpoint: 'http://127.0.0.1:4321', script: 'bridge.mjs' });
      try {
        const grant = manualCoordination.issue({ ...permCodex, maxAccessMode: 'workspace-write' });
        assert.equal(manualCoordination.subagentParent(`Bearer ${grant.token}`).maxAccessMode, 'workspace-write');
        assert.equal(installedStore.resolveParentAccessModeById(permCodex.id), 'workspace-write');

        const patchRes = await fetch(`${base}/agents/${permCodex.id}/permissions`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'read-only', expectedMode: 'ask-for-approval' }),
        });
        assert.equal(patchRes.status, 200);
        assert.equal(manualCoordination.subagentParent(`Bearer ${grant.token}`).maxAccessMode, 'read-only', 'PATCH /permissions must downgrade active coordination grant immediately');
        assert.equal(installedStore.resolveParentAccessModeById(permCodex.id), 'read-only');

        // Re-upgrade via PATCH, then test POST /permissions/live downgrade
        const upgradeRes = await fetch(`${base}/agents/${permCodex.id}/permissions`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'ask-for-approval', expectedMode: 'read-only' }),
        });
        assert.equal(upgradeRes.status, 200);
        assert.equal(manualCoordination.subagentParent(`Bearer ${grant.token}`).maxAccessMode, 'workspace-write');

        const origCodexGet = installedStore.codexSessions.get.bind(installedStore.codexSessions);
        installedStore.codexSessions.get = ((reqId: string) => reqId === permCodex.id
          ? {
              apply: async () => ({ available: true, mode: 'read-only', threadId: 't-live' }),
              status: () => ({ available: true, mode: 'read-only', threadId: 't-live' }),
            }
          : origCodexGet(reqId)) as typeof installedStore.codexSessions.get;
        try {
          const liveDowngradeRes = await post(`/agents/${permCodex.id}/permissions/live`, {
            mode: 'read-only',
            expectedMode: 'ask-for-approval',
          });
          assert.equal(liveDowngradeRes.status, 200);
          assert.equal(manualCoordination.subagentParent(`Bearer ${grant.token}`).maxAccessMode, 'read-only', 'POST /permissions/live downgrade must update active coordination grant immediately');
          assert.equal(installedStore.resolveParentAccessModeById(permCodex.id), 'read-only');
        } finally {
          installedStore.codexSessions.get = origCodexGet;
        }
      } finally {
        manualCoordination.revoke(permCodex.id);
        manualCoordination.configure(undefined);
        await store.removeAgent(permCodex.id);
      }
    }
  }

  // Production-path integration tests (P1-08 ExecutionStore wiring + worker approval bubbling & P1-02 Codex launch/confirmation)
  {
    const prodDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-prod-int-'));
    const prodWsDir = path.join(prodDir, 'workspace');
    fs.mkdirSync(prodWsDir, { recursive: true });
    const prodSqlite = new Database(':memory:');
    prodSqlite.pragma('foreign_keys = ON');
    migrateDatabase(prodSqlite as any);
    prodSqlite
      .prepare("INSERT INTO workspaces (id, name, path, git_initialized, created_at, updated_at) VALUES ('ws-prod-1', 'ProdWS', ?, 0, 'now', 'now')")
      .run(prodWsDir);

    const prodProfile = {
      id: 'acc-prod-codex',
      runtimeType: 'codex',
      provider: 'openai',
      profileName: 'Codex Prod',
      authMethod: 'cli_login',
      authStatus: 'connected',
      configDir: path.join(prodDir, 'codex-home'),
      profileMode: 'isolated',
      supportedModels: [],
      usageScope: 'account',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const prodModel = {
      catalogId: 'codex:acc-prod-codex:gpt-5.2-codex',
      runtimeId: 'codex',
      accountProfileId: 'acc-prod-codex',
      providerId: 'openai',
      runtimeModelId: 'gpt-5.2-codex',
      displayName: 'GPT-5.2 Codex',
      supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
      supportedReasoning: ['medium', 'high'],
      defaultReasoning: 'high',
      inputModalities: ['text'],
      availability: 'available',
      source: 'discovered',
    };

    const prodRuntime = {
      getModelCatalogService: () => ({
        resolveModelDescriptor: async (id: string) => (id === prodModel.catalogId ? prodModel : undefined),
        getCachedCatalog: () => [prodModel],
        discoverLiveModels: async () => [prodModel],
      }),
      getAccountProfileManager: () => ({
        getProfileById: async () => prodProfile,
        getProfiles: async () => [prodProfile],
      }),
      getAdapter: () => ({
        discoverInstallation: async () => ({ installed: true, path: process.execPath }),
      }),
    } as unknown as RuntimeHost;

    const prodApp = express();
    prodApp.use(express.json());
    prodApp.use((req, _res, next) => {
      const uid = typeof req.headers['x-test-user-id'] === 'string' ? req.headers['x-test-user-id'] : 'hub-user-prod';
      (req as any).atrisAuth = {
        tokenHash: 'h',
        stale: false,
        session: { user: { id: uid }, appAccess: { appId: 'agent', mode: 'PREMIUM', allowed: true, announcement: '', version: 1 } },
      };
      next();
    });

    const prodStore = installManualConversations(prodApp, prodSqlite, prodRuntime, prodDir);
    assert.ok(prodStore.executionStore, 'Production ManualConversationStore must instantiate ExecutionStore when v31 tables exist');

    const prodServer = prodApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => prodServer.once('listening', resolve));
    const prodBase = `http://127.0.0.1:${(prodServer.address() as AddressInfo).port}/api/manual`;

    try {
      const convId = randomUUID();
      await fetch(`${prodBase}/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: convId, workspaceId: 'ws-prod-1', title: 'Prod Conv' }),
      });
      const parentId = randomUUID();
      await fetch(`${prodBase}/conversations/${convId}/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: parentId, name: 'Codex Parent', catalogId: prodModel.catalogId }),
      });
      // Save parent as codex runtime
      const parentAgent = prodStore.agent(parentId);
      assert.equal(parentAgent.runtimeType, 'codex');

      // P1-08: Spawn a subagent via production store.subagents (using stubbed adapter factory only for child process)
      const approvalDecisions: Array<{ id: string; decision: string }> = [];
      let childBus!: LocalEventBus;
      let childOpts: any;
      (prodStore.subagents as any).createAdapter = (_rt: string, bus: LocalEventBus) => ({
        configureProfile: () => undefined,
        getSessionTransport: () => 'persistent-rpc',
        spawnAgent: async (options: any) => {
          childBus = bus;
          childOpts = options;
          const sid = options.sessionId || 'prod-sub-sess';
          return { id: sid, agentInstanceId: sid, runtimeSessionId: `provider-${sid}`, startedAt: new Date().toISOString(), endedAt: null };
        },
        respondToApproval: async (reqId: string, decision: string) => {
          approvalDecisions.push({ id: reqId, decision });
        },
        cancel: async () => undefined,
        shutdown: async () => undefined,
      });

      const parentCtx = prodStore.resolveParentAuthoritativeContextById(parentId)!;
      assert.equal(parentCtx.workspaceId, 'ws-prod-1');
      assert.equal(parentCtx.policyRevision, 1);

      const childWorker = await prodStore.subagents.spawn(
        {
          agentId: parentId,
          cwd: prodWsDir,
          name: parentAgent.name,
          runtimeType: parentAgent.runtimeType,
          model: parentAgent.model,
          maxAccessMode: 'workspace-write',
          workspaceId: parentCtx.workspaceId,
          policyRevision: parentCtx.policyRevision,
        },
        { role: 'builder', name: 'prod-sub', instruction: 'Run task', cli: 'Codex CLI' },
      );
      await new Promise((r) => setTimeout(r, 20));

      // Verify ExecutionStore received worker_runs row in production wiring
      const prodRuns = prodStore.executionStore!.listWorkerRunsByParent(parentId);
      assert.equal(prodRuns.length, 1);
      assert.equal(prodRuns[0].id, childWorker.id);

      // Emit approval_requested -> must bubble onto chat snapshot workerApprovals AND approvals route
      childBus.emit({
        id: 'prod-apr-ev',
        type: 'approval_requested',
        missionId: childOpts.missionId,
        agentInstanceId: childOpts.sessionId,
        approvalId: 'provider-prod-apr-1',
        approvalType: 'command',
        toolName: 'run_command',
        command: 'npm test',
        description: 'Run production tests',
        timestamp: new Date().toISOString(),
      });
      await new Promise((r) => setTimeout(r, 15));

      const snapWithApr = await (await fetch(`${prodBase}/agents/${parentId}/messages?view=chat`)).json();
      assert.equal(snapWithApr.workerApprovals?.length, 1, 'Pending worker approval must surface on chat snapshot workerApprovals');
      const listedAprRes = await (await fetch(`${prodBase}/agents/${parentId}/subagents/approvals`)).json();
      assert.equal(listedAprRes.approvals.length, 1);
      const apr = listedAprRes.approvals[0];
      assert.equal(apr.workspaceId, 'ws-prod-1');
      assert.equal(apr.policyRevision, 1);

      // Mismatched binding on HTTP decide route is rejected with 409 without calling adapter
      const badDecide = await fetch(`${prodBase}/agents/${parentId}/subagents/approvals/${apr.approvalId}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', expectedBinding: { ...apr, workspaceId: 'ws-other' } }),
      });
      assert.equal(badDecide.status, 409);
      assert.equal(approvalDecisions.length, 0);

      // Valid binding approves cleanly via HTTP route
      const goodDecide = await fetch(`${prodBase}/agents/${parentId}/subagents/approvals/${apr.approvalId}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', expectedBinding: apr }),
      });
      assert.equal(goodDecide.status, 200);
      assert.equal((await goodDecide.json()).status, 'approved');
      assert.deepEqual(approvalDecisions, [{ id: 'provider-prod-apr-1', decision: 'approved' }]);

      const afterDecideSnap = await (await fetch(`${prodBase}/agents/${parentId}/messages?view=chat`)).json();
      assert.equal(afterDecideSnap.workerApprovals, undefined);

      // Finish child turn so ExecutionStore records terminal status
      childBus.emit({
        id: 'prod-done',
        type: 'task_completed',
        missionId: childOpts.missionId,
        taskId: childOpts.taskId,
        agentInstanceId: childOpts.sessionId,
        result: 'Done',
        timestamp: new Date().toISOString(),
      });
      await prodStore.subagents.awaitSubagents(parentId, { agentId: String(childWorker.id), timeoutMs: 2_000 });
      assert.equal(prodStore.executionStore!.getWorkerRun(String(childWorker.id))?.status, 'completed');

      // P1-02: Boolean-only fullAccessConfirmed: true without scoped confirmation must reject with 400
      const booleanOnlyPatch = await fetch(`${prodBase}/agents/${parentId}/permissions`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'full-access',
          expectedMode: null,
          fullAccessConfirmed: true,
        }),
      });
      assert.equal(booleanOnlyPatch.status, 400, 'Boolean-only fullAccessConfirmed must reject on PATCH /permissions');

      // P1-02: Scoped confirmation validation on PATCH /permissions, POST /permissions/live, and scoped launch authorization
      const badPatch = await fetch(`${prodBase}/agents/${parentId}/permissions`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'full-access',
          expectedMode: null,
          fullAccessConfirmation: {
            confirmed: true,
            userId: 'spoofed-user',
            workspaceId: 'ws-prod-1',
            sessionId: parentId,
            runtimeType: 'codex',
            policyRevision: 2,
            scope: 'manual',
            confirmedAt: new Date().toISOString(),
          },
        }),
      });
      assert.equal(badPatch.status, 400, 'Spoofed userId in fullAccessConfirmation must reject on PATCH /permissions');

      const goodPatch = await fetch(`${prodBase}/agents/${parentId}/permissions`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'full-access',
          expectedMode: null,
          fullAccessConfirmation: {
            confirmed: true,
            userId: 'hub-user-prod',
            workspaceId: 'ws-prod-1',
            sessionId: parentId,
            runtimeType: 'codex',
            policyRevision: 2,
            scope: 'manual',
            confirmedAt: new Date().toISOString(),
          },
        }),
      });
      assert.equal(goodPatch.status, 200);
      assert.equal((await goodPatch.json()).codexPermissionMode, 'full-access');

      const savedAgent = prodStore.agent(parentId);
      assert.equal(prodStore.codexDefault('hub-user-prod', 'ws-prod-1'), 'ask-for-approval');
      assert.equal(prodStore.codexDefault('another-user','ws-prod-1'), undefined);
      assert.equal(prodStore.codexLaunchMode(savedAgent, 'hub-user-prod'), 'full-access');
      assert.equal(prodStore.codexLaunchMode(savedAgent, 'another-user'), 'ask-for-approval');
      assert.equal(prodStore.codexLaunchMode({ ...savedAgent, policyRevision: 3 }, 'hub-user-prod'), 'ask-for-approval');
      assert.equal(prodStore.codexLaunchMode({ ...savedAgent, id: 'other-agent' }, 'hub-user-prod'), 'ask-for-approval');
      assert.equal(prodStore.agent(parentId).codexPermissionMode, 'full-access');
      const downgradedAgent = prodStore.updateCodexPermissions(parentId, 'ask-for-approval', 'full-access', false, {userId: 'hub-user-prod'});
      assert.equal(prodStore.codexDefault('hub-user-prod','ws-prod-1'), 'ask-for-approval');
      assert.equal(prodStore.codexDefault('hub-user-prod','ws-other'), undefined);
      prodStore.executionStore!.saveWorkspacePermission('ws-other', 'hub-user-prod','auto_safe');
      assert.equal(prodStore.codexDefault('hub-user-prod','ws-other'), 'approve-for-me');
      assert.equal(prodStore.codexDefault('hub-user-prod','ws-prod-1'), 'ask-for-approval');
      assert.equal(prodStore.codexDefault('another-user','ws-other'), undefined);
      assert.equal(downgradedAgent.codexPermissionMode, 'ask-for-approval');
      assert.equal(prodStore.agent(parentId).codexPermissionMode, 'ask-for-approval');

      // POST /permissions/live rejects invalid scoped confirmation and passes server context to session.apply
      const capturedApplyInputs: Array<Record<string, any>> = [];
      const origProdGet = prodStore.codexSessions.get.bind(prodStore.codexSessions);
      prodStore.codexSessions.get = ((reqId: string) =>
        reqId === parentId
          ? {
              apply: async (input: any) => {
                capturedApplyInputs.push(input);
                return { available: true, mode: input.mode, threadId: 't-prod' };
              },
              status: () => ({ available: true, mode: 'ask-for-approval', threadId: 't-prod' }),
            }
          : origProdGet(reqId)) as typeof prodStore.codexSessions.get;

      const booleanOnlyLive = await fetch(`${prodBase}/agents/${parentId}/permissions/live`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'full-access',
          expectedMode: 'ask-for-approval',
          fullAccessConfirmed: true,
        }),
      });
      assert.equal(booleanOnlyLive.status, 400, 'Boolean-only fullAccessConfirmed must reject on POST /permissions/live');
      assert.equal(capturedApplyInputs.length, 0);

      const badLive = await fetch(`${prodBase}/agents/${parentId}/permissions/live`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'full-access',
          expectedMode: 'ask-for-approval',
          fullAccessConfirmation: {
            confirmed: true,
            userId: 'other-user',
            workspaceId: 'ws-prod-1',
            sessionId: parentId,
            runtimeType: 'codex',
            policyRevision: 3,
            scope: 'manual',
            confirmedAt: new Date().toISOString(),
          },
        }),
      });
      assert.equal(badLive.status, 400);
      assert.equal(capturedApplyInputs.length, 0);

      const goodLive = await fetch(`${prodBase}/agents/${parentId}/permissions/live`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'full-access',
          expectedMode: 'ask-for-approval',
          fullAccessConfirmation: {
            confirmed: true,
            userId: 'hub-user-prod',
            workspaceId: 'ws-prod-1',
            sessionId: parentId,
            runtimeType: 'codex',
            policyRevision: 3,
            scope: 'manual',
            confirmedAt: new Date().toISOString(),
          },
        }),
      });
      assert.equal(goodLive.status, 200);
      assert.equal(capturedApplyInputs.length, 1);
      const capturedApplyInput = capturedApplyInputs[0];
      assert.equal(capturedApplyInput.userId, 'hub-user-prod');
      assert.equal(capturedApplyInput.workspaceId, 'ws-prod-1');
      assert.equal(capturedApplyInput.sessionId, parentId);
      assert.equal(capturedApplyInput.policyRevision, 3);
      assert.equal(capturedApplyInput.scope, 'manual');
      prodStore.codexSessions.get = origProdGet;

    } finally {
      await prodStore.subagents.closeAll();
      await new Promise<void>((resolve, reject) => prodServer.close((err) => (err ? reject(err) : resolve())));
      prodSqlite.close();
      fs.rmSync(prodDir, { recursive: true, force: true });
    }
  }

  // Regression tests for toolUseId preservation, foldRoleToolRuns question & synthetic assistant, all-tool recentTools, Claude line-index & isMeta
  {
    const claudeId = randomUUID();
    const sharedMsgId = 'msg_shared_1';
    const parsedClaude = parseManualTranscript([
      JSON.stringify({ sessionId: claudeId, type: 'user', uuid: 'u-meta', isMeta: true, message: { content: 'synthetic meta prompt' } }),
      JSON.stringify({ sessionId: claudeId, type: 'user', uuid: 'u-real', message: { content: 'real user prompt' } }),
      JSON.stringify({ sessionId: claudeId, type: 'assistant', message: { id: sharedMsgId, content: [{ type: 'text', text: 'Part 1' }] } }),
      JSON.stringify({ sessionId: claudeId, type: 'assistant', message: { id: sharedMsgId, content: [{ type: 'text', text: 'Part 2' }] } }),
    ].join('\n'), claudeId);
    assert.deepEqual(parsedClaude.map((m) => m.text), ['real user prompt', 'Part 1', 'Part 2']);
    assert.equal(new Set(parsedClaude.map((m) => m.id)).size, 3);

    const captureRes = () => {
      let body: any;
      return {
        set: () => {},
        type: () => ({ send: (s: string) => { body = JSON.parse(s); return body; } }),
        json: (v: any) => { body = v; return v; },
        getBody: () => body,
      };
    };
    const allToolRes = captureRes();
    sendPaginatedChatSnapshot(allToolRes as any, {}, [
      { id: 't1', role: 'tool', toolName: 'read_file', toolUseId: 'use_123', text: 'reading' },
    ], {});
    assert.equal(allToolRes.getBody().recentTools.length, 1);
    assert.equal(allToolRes.getBody().recentTools[0].toolUseId, 'use_123');

    const betweenUsersRes = captureRes();
    sendPaginatedChatSnapshot(betweenUsersRes as any, {}, [
      { id: 'u1', role: 'user', text: 'first' },
      { id: 't-run', role: 'tool', toolName: 'read_file', toolUseId: 'use_a', text: 'ok', failed: false },
      { id: 't-q', role: 'tool', toolName: 'ask_question', text: 'pick one', question: { id: 'q1', questions: [{ header: 'H', question: 'Pick?', options: [{ label: 'A' }], multiple: false, custom: false }] } },
      { id: 'u2', role: 'user', text: 'second' },
    ], {});
    const folded = betweenUsersRes.getBody().messages;
    assert.equal(folded.length, 4, 'tool run between users becomes synthetic assistant and question stays standalone');
    assert.equal(folded[1].role, 'assistant');
    assert.equal(folded[1].tools?.[0]?.id, 'use_a');
    assert.equal(folded[2].role, 'tool');
    assert.equal(folded[2].question?.id, 'q1');

    // Turn-aware pagination: multi-step assistant turns (thoughts + tool calls + final reply)
    // count as 1 visual turn so Show older messages never cuts a turn in half.
    const bigTurnHistory: ManualMessage[] = [];
    for (let i = 0; i < 35; i++) {
      bigTurnHistory.push({ id: `u-${i}`, role: 'user', text: `prompt ${i}` });
      bigTurnHistory.push({ id: `a-${i}-think`, role: 'assistant', text: '', thinking: `thought ${i}`, model: 'claude' });
      bigTurnHistory.push({ id: `a-${i}-reply`, role: 'assistant', text: `reply ${i}`, model: 'claude' });
    }
    bigTurnHistory.push({ id: 'u-final', role: 'user', text: 'complex prompt' });
    for (let step = 0; step < 39; step++) {
      bigTurnHistory.push({
        id: `a-final-step-${step}`,
        role: 'assistant',
        text: '',
        thinking: `step thought ${step}`,
        tools: [{ id: `tool-${step}`, name: 'read_file', summary: `Read f${step}.ts`, status: 'completed' }],
        model: 'claude',
      });
    }
    bigTurnHistory.push({ id: 'a-final-reply', role: 'assistant', text: 'Final synthesized answer', model: 'claude' });

    const spans = partitionManualTurnSpans(bigTurnHistory);
    // 35*(user + grouped assistant) + 1 user + 1 grouped 40-step assistant = 72 visual turns
    assert.equal(spans.length, 72);
    const lastSpan = spans[spans.length - 1];
    assert.equal(lastSpan.end - lastSpan.start, 40, 'all 40 assistant sub-messages belong to 1 visual turn span');

    const page1Res = captureRes();
    sendPaginatedChatSnapshot(page1Res as any, {}, bigTurnHistory, {});
    const page1 = page1Res.getBody();
    assert.equal(page1.hasOlder, true);
    assert.equal(page1.messages[page1.messages.length - 1].id, 'a-final-reply');
    // All 40 sub-messages of the final turn must be present (never sliced mid-turn)
    assert.ok(page1.messages.some((m: ManualMessage) => m.id === 'a-final-step-0'), 'first thought of final turn stays visible');
    assert.ok(page1.messages.some((m: ManualMessage) => m.id === 'u-final'), 'preceding user turn stays visible');
    // Page 1 contains 30 visual turns: turns 42..71 (u-21..u-34 + a-21..a-34 = 28 turns, plus u-final + a-final = 2 turns)
    assert.equal(page1.messages[0].id, 'u-21');

    // Anchoring to a mid-turn assistant sub-message snaps to the enclosing turn start (never splits a turn)
    const midAnchorRes = captureRes();
    sendPaginatedChatSnapshot(midAnchorRes as any, {}, bigTurnHistory, { anchor: 'a-final-step-25' });
    assert.equal(midAnchorRes.getBody().messages[0].id, 'u-21', 'mid-turn anchor clamps to tail window without splitting');

    const olderRes = captureRes();
    sendPaginatedChatSnapshot(olderRes as any, {}, bigTurnHistory, { anchor: page1.messages[0].id, older: true });
    const olderPage = olderRes.getBody();
    assert.equal(olderPage.hasOlder, true);
    assert.equal(olderPage.messages[0].id, 'u-6');

    const oldestRes = captureRes();
    sendPaginatedChatSnapshot(oldestRes as any, {}, bigTurnHistory, { anchor: olderPage.messages[0].id, older: true });
    assert.equal(oldestRes.getBody().hasOlder, false);
    assert.equal(oldestRes.getBody().messages[0].id, 'u-0');
  }

  console.log('Manual conversation persistence, isolation, idempotency, transcript and route tests passed.');
} finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await liveChanges.close(); await installedStore.projectReview.close(); sqlite.close(); fs.rmSync(temporary, {recursive:true, force:true}); }

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  buildAntigravityToolItem,
  ManualAntigravityBridge,
  parseAntigravityQuestions,
  parseAntigravityTranscript,
} from './manual-antigravity-bridge';
import { ManualProviderBridge } from './manual-provider-bridge';
import type { ManualAgent } from './manual-conversations';

const root = fs.mkdtempSync(path.join(os.tmpdir(),'atris-manual-agy-'));
try {
  const provider = path.join(root,'provider');fs.mkdirSync(provider);
  const bridge = new ManualAntigravityBridge(path.join(root,'app'),provider);
  const first = {id:randomUUID(),runtimeType:'antigravity'} as ManualAgent;
  const other = {...first,id:randomUUID()};
  const session = randomUUID(), secondSession = randomUUID();
  const rows = [
    {step_index:0,type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content:'Merhaba'},
    {step_index:1,type:'CHECKPOINT',source:'SYSTEM',status:'DONE',content:'Private system details'},
    {step_index:2,type:'PLANNER_RESPONSE',source:'MODEL',status:'RUNNING',content:'Partial reply'},
    {step_index:2,type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',content:'Hello!'},
    {step_index:3,type:'TOOL_CALL',source:'MODEL',status:'DONE',content:'Raw tool payload'},
  ].map(row=>JSON.stringify(row)).join('\n');
  const messages = parseAntigravityTranscript(rows,session);
  assert.deepEqual(messages.map(message=>message.text),['Merhaba','Hello!']);
  assert.equal(parseAntigravityTranscript(rows+'\n{"partial":',session).length,2);
  const wrapped = '<USER_REQUEST>\nMerhaba\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-09-10T08:32:44+03:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting Model Selection to Gemini 3.8 Flash.\n</USER_SETTINGS_CHANGE>';
  const parseUser = (content: string) => parseAntigravityTranscript(JSON.stringify({step_index:4,type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content}),session);
  assert.equal(parseUser(wrapped)[0].text,'Merhaba','Provider metadata is not part of the visible user message');
  assert.equal(parseUser(wrapped.replaceAll('USER_SETTINGS_CHANGE','USERSETTINGSCHANGE'))[0].text,'Merhaba');
  assert.equal(parseUser(wrapped.replaceAll('\n','\r\n'))[0].text,'Merhaba','Windows transcript line endings are supported');
  const codeRequest = 'Review this XML:\n```xml\n<ADDITIONAL_METADATA>keep this</ADDITIONAL_METADATA>\n<USER_REQUEST>example</USER_REQUEST>\n```';
  assert.equal(parseUser(`<USER_REQUEST>\n${codeRequest}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>clock</ADDITIONAL_METADATA>`)[0].text,codeRequest,'Nested tag examples inside the request are preserved');
  for (const unchanged of [codeRequest,'<USER_REQUEST>unfinished', '<USER_REQUEST>hello</USER_REQUEST>\nUser-authored trailing text', '<USER_REQUEST>hello</USER_REQUEST><ADDITIONAL_METADATA>unfinished']) {
    assert.equal(parseUser(unchanged)[0].text,unchanged,'Ordinary content, unknown suffixes and incomplete envelopes are preserved');
  }
  assert.equal(parseUser('<USER_REQUEST>hello</USER_REQUEST><UNKNOWN>keep</UNKNOWN>')[0].text,'hello','Unknown self-contained trailing metadata tags are unwrapped');
  assert.equal(parseUser('<USER_REQUEST>\n \n</USER_REQUEST><ADDITIONAL_METADATA>clock</ADDITIONAL_METADATA>').length,0,'Empty requests do not create empty bubbles');
  const assistantEnvelope = parseAntigravityTranscript(JSON.stringify({step_index:5,type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',content:wrapped}),session);
  assert.equal(assistantEnvelope[0].text,wrapped,'Assistant explanations are not normalized as user envelopes');
  const launch = bridge.prepare(first); assert.equal(launch[0],'--log-file');assert.equal(launch.includes('--continue'),false);
  const second = bridge.prepare(other);assert.notEqual(launch[1],second[1]);
  const transcript = path.join(provider,'brain',session,'.system_generated','logs','transcript.jsonl');
  fs.mkdirSync(path.dirname(transcript),{recursive:true});fs.writeFileSync(transcript,rows);
  fs.writeFileSync(path.join(provider,'cli.log'),`Created conversation ${session}`);
  assert.equal(bridge.read(first).bound,false,'Shared logs/newest transcripts never establish identity');
  fs.appendFileSync(launch[1],`INFO Created conversation ${session}\n`);
  assert.equal((bridge as any).session(first),session,'Dedicated creation event resolves exact identity');
  assert.equal(path.relative(fs.realpathSync(provider),fs.realpathSync(transcript)).toLowerCase(),path.join('brain',session,'.system_generated','logs','transcript.jsonl').toLowerCase());
  assert.equal(bridge.read(first).bound,true,'Transcript path is bound');
  assert.deepEqual(bridge.read(first).messages,messages,'Only the launch-owned log binds its exact transcript');
  assert.equal(bridge.read(other).bound,false,'Independent agent does not inherit this session');
  fs.writeFileSync(launch[1],'log rolled beyond creation');
  assert.equal(bridge.read(first).bound,true,'Verified identity survives bounded log rotation');
  const resumed = bridge.prepare(first);assert.deepEqual(resumed.slice(2),['--conversation',session]);
  fs.writeFileSync(resumed[1],`Created conversation ${secondSession}\n`);
  assert.equal(bridge.read(first).bound,false,'A contradictory resumed identity is not silently accepted');
  fs.writeFileSync(second[1],`Created conversation ${session}\nCreated conversation ${secondSession}\n`);
  assert.equal(bridge.read(other).bound,false,'Ambiguous root/subagent logs fail closed');
  assert.throws(()=>bridge.prepare({...first,id:'../../outside'}),'Agent identity cannot escape app data');

  // parseAntigravityQuestions coverage
  const singleQ = parseAntigravityQuestions(
    JSON.stringify([{ question: 'Which runtime?', options: ['(Recommended) Node', 'Deno'] }]),
    'q-single',
  );
  assert.deepEqual(singleQ, {
    id: 'q-single',
    questions: [{
      header: '',
      question: 'Which runtime?',
      options: [{ label: '(Recommended) Node' }, { label: 'Deno' }],
      multiple: false,
      custom: true,
    }],
  });

  const multiQ = parseAntigravityQuestions([
    { question: 'Pick frameworks', options: [{ label: 'React', description: 'UI' }, { text: 'Solid' }], is_multi_select: true, custom: false },
    { header: 'Target', question: 'Deploy?', options: ['Fly', 'AWS'] },
  ], 'q-multi');
  assert.equal(multiQ?.questions[0].header, 'Question 1/2');
  assert.equal(multiQ?.questions[0].multiple, true);
  assert.equal(multiQ?.questions[0].custom, false);
  assert.equal(multiQ?.questions[1].header, 'Target');

  // Backward compatibility: plain PLANNER_RESPONSE emits no extra keys
  const plainMsg = parseAntigravityTranscript(
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'Plain' }),
    session,
  )[0];
  assert.deepEqual(plainMsg, { id: `${session}:0`, role: 'assistant', text: 'Plain' });

  // Rich transcript: thinking, stringified args, tools, subagents, artifacts, ask_question + answer
  const subagentId = randomUUID();
  const richRows = [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Audit the repo' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      thinking: 'Need to read config and spawn researcher.',
      output_tokens: 42,
      content: 'Inspecting files now.',
      tool_calls: [
        { id: 'c1', name: 'read_file', args: { Path: JSON.stringify('D:\\repo\\package.json') } },
        { id: 'c2', name: 'run_command', args: { CommandLine: JSON.stringify('npm test'), toolSummary: JSON.stringify('Run unit tests') } },
        { id: 'c3', name: 'write_file', args: { Path: JSON.stringify(path.join(provider, 'brain', session, 'plan.md')), Content: JSON.stringify('# Plan'), ArtifactMetadata: JSON.stringify({ Summary: 'Implementation plan', RequestFeedback: true }) } },
        { id: 'c4', name: 'invoke_subagent', args: { Role: JSON.stringify('Codebase Researcher'), TypeName: JSON.stringify('research'), Model: JSON.stringify('flash') } },
      ],
    },
    { step_index: 2, type: 'GENERIC', status: 'DONE', content: '{"name":"app"}' },
    { step_index: 3, type: 'GENERIC', status: 'ERROR', content: 'Test failed' },
    { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Wrote plan.md' },
    { step_index: 5, type: 'GENERIC', status: 'DONE', content: `Launched subagent ${subagentId}` },
    { step_index: 6, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', content: `[Message] sender=${subagentId} content=Done` },
    {
      step_index: 7,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      content: '',
      tool_calls: [
        { id: 'c5', name: 'ask_question', args: { questions: JSON.stringify([{ question: 'Proceed?', options: ['Yes', 'No'] }]) } },
      ],
    },
    { step_index: 8, type: 'GENERIC', status: 'RUNNING', content: '' },
  ].map(row => JSON.stringify(row)).join('\n');

  const richMessages = parseAntigravityTranscript(richRows, session);
  const planner1 = richMessages.find(m => m.id === `${session}:1`)!;
  assert.equal(planner1.thinking, 'Need to read config and spawn researcher.');
  assert.equal(planner1.thinkingTokens, 42);
  assert.equal(planner1.tools?.length, 4);
  assert.equal(planner1.tools?.[0].summary, 'Read package.json');
  assert.equal(planner1.tools?.[0].status, 'completed');
  assert.equal(planner1.tools?.[1].summary, 'Run unit tests');
  assert.equal(planner1.tools?.[1].status, 'failed');
  assert.equal(planner1.tools?.[2].artifact?.requestFeedback, true);
  assert.equal(planner1.tools?.[2].artifact?.summary, 'Implementation plan');
  assert.equal(planner1.tools?.[3].summary, 'Codebase Researcher (flash)');
  assert.equal(planner1.tools?.[3].subagent?.conversationId, subagentId);
  assert.equal(planner1.tools?.[3].status, 'completed');

  // Answered ask_question emits :answer user message and resolves question
  const answeredRows = richRows.replace(
    JSON.stringify({ step_index: 8, type: 'GENERIC', status: 'RUNNING', content: '' }),
    JSON.stringify({ step_index: 8, type: 'GENERIC', status: 'DONE', content: 'Q1: Proceed?\nA1: Yes' }),
  );
  const answeredMessages = parseAntigravityTranscript(answeredRows, session);
  assert.equal(answeredMessages.find(m => m.id === `${session}:8:answer`)?.text, 'Yes');

  // transcript_full.jsonl preference + pendingQuestions + activity states
  const third = { ...first, id: randomUUID() };
  const thirdLaunch = bridge.prepare(third);
  const thirdSession = randomUUID();
  assert.equal(bridge.activity(third).state, 'unknown');
  fs.appendFileSync(thirdLaunch[1], `2026-11-18T00:00:00Z INFO Created conversation ${thirdSession}\n2026-11-18T00:00:01Z INFO CLI ready for user input\n`);
  assert.equal(bridge.activity(third).state, 'ready');
  fs.appendFileSync(thirdLaunch[1], `2026-11-18T00:00:02Z INFO Surfacing ask_question at step 7\n`);
  assert.equal(bridge.activity(third).state, 'attention');

  const fullTranscript = path.join(provider, 'brain', thirdSession, '.system_generated', 'logs', 'transcript_full.jsonl');
  const compactTranscript = path.join(provider, 'brain', thirdSession, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(fullTranscript), { recursive: true });
  fs.writeFileSync(compactTranscript, JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Compact' }));
  fs.writeFileSync(fullTranscript, richRows);
  const readThird = bridge.read(third);
  assert.equal(readThird.messages[0].text, 'Audit the repo', 'prefers transcript_full.jsonl over transcript.jsonl');
  assert.equal(readThird.questions.length, 1);
  assert.equal(bridge.pendingQuestions(third).length, 1);
  assert.equal(bridge.activity(third).state, 'attention');

  fs.writeFileSync(fullTranscript, answeredRows + '\n' + JSON.stringify({ step_index: 9, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'All done!' }));
  fs.appendFileSync(thirdLaunch[1], `2026-11-18T00:00:03Z INFO AskQuestion response for step 7\n`);
  assert.equal(bridge.pendingQuestions(third).length, 0);
  assert.equal(bridge.activity(third).state, 'completed');

  // Swarm worker subagent cards, MCP tool summaries, board tools, and timestamp header stripping
  const swarmWorkerId = randomUUID();
  const swarmRows = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Analyze with swarm' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      thinking: 'Spawning swarm worker and claiming workspace paths.',
      tool_calls: [
        { name: 'swarm', args: { action: '"title"', title: '"AtrisHub Audit"' } },
        { name: 'swarm', args: { action: '"add"', name: '"arch-analyst"', model: '"gemini-4-hydrogen-high"', brief: '"Inspect architecture"' } },
        { name: 'call_mcp_tool', args: { ServerName: '"atris_workspace"', ToolName: '"workspace_send_message"', Arguments: JSON.stringify({ body: 'Started audit' }) } },
        { name: 'read_board', args: { since: '2' } },
        { name: 'post_message', args: { text: '"@arch-analyst check routes"' } },
      ],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-18T10:00:00Z\nCompleted At: 2026-11-18T10:00:01Z\n{"status":"titled","title":"AtrisHub Audit"}' }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', content: `Created At: 2026-11-18T10:00:01Z\nCompleted At: 2026-11-18T10:00:02Z\n{"status":"added","name":"arch-analyst","model":"gemini-4-hydrogen-high","model_display_name":"Gemini 4 Hydrogen (High)","conversation_id":"${swarmWorkerId}"}` }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-18T10:00:02Z\nCompleted At: 2026-11-18T10:00:03Z\n{"ok":true}' }),
    JSON.stringify({ step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-18T10:00:03Z\nCompleted At: 2026-11-18T10:00:04Z\n{"messages":[]}' }),
    JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-18T10:00:04Z\nCompleted At: 2026-11-18T10:00:05Z\n{"seq":3}' }),
  ].join('\n');
  const parsedSwarmRunning = parseAntigravityTranscript(swarmRows, session);
  const swarmTurn = parsedSwarmRunning.find(m => m.id === `${session}:1`)!;
  assert.equal(swarmTurn.tools?.[0].summary, 'Swarm title: AtrisHub Audit');
  assert.equal(swarmTurn.tools?.[1].summary, 'arch-analyst (Gemini 4 Hydrogen (High))');
  assert.deepEqual(swarmTurn.tools?.[1].subagent, {
    conversationId: swarmWorkerId,
    role: 'arch-analyst',
    typeName: 'swarm',
    model: 'Gemini 4 Hydrogen (High)',
    runtimeType: 'antigravity',
    modelId: 'gemini-4-hydrogen-high',
    modelDisplayName: 'Gemini 4 Hydrogen (High)',
    reasoningLevel: 'high',
    modelSource: 'reported',
    origin: 'native',
    authority: 'observed',
    outcome: 'running',
  });
  assert.equal(swarmTurn.tools?.[1].status, 'running', 'Swarm add stays running until worker finishes or is killed');
  assert.equal(swarmTurn.tools?.[2].summary, 'atris_workspace: workspace_send_message');
  assert.equal(swarmTurn.tools?.[2].detail, 'Started audit');
  const externalTool = buildAntigravityToolItem('call_mcp_tool', {
    ServerName: 'external', ToolName: 'lookup', Arguments: JSON.stringify({ token: 'private-fixture', query: 'private-query' }),
  }, { id: 'external-tool', status: 'completed' });
  assert.equal(externalTool.summary, 'external: lookup');
  assert.equal(externalTool.detail, undefined, 'Arbitrary MCP arguments must not appear in the chat card');
  assert.equal(swarmTurn.tools?.[3].summary, 'Read board (since #2)');
  assert.equal(swarmTurn.tools?.[4].summary, 'Post to @arch-analyst');

  const swarmKilledRows = swarmRows + '\n' + [
    JSON.stringify({
      step_index: 7,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      tool_calls: [{ name: 'swarm', args: { action: '"kill"', name: '"arch-analyst"' } }],
    }),
    JSON.stringify({ step_index: 8, type: 'GENERIC', status: 'DONE', content: '{"status":"killed","name":"arch-analyst"}' }),
  ].join('\n');
  const parsedSwarmKilled = parseAntigravityTranscript(swarmKilledRows, session);
  assert.equal(parsedSwarmKilled.find(m => m.id === `${session}:1`)?.tools?.[1].status, 'completed');

  // Cancelled/errored final step must not stay stuck in 'working', and ManualProviderBridge must forward custom transcriptRoot
  const interruptedRows = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Long task' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'CANCELLED', content: '' }),
  ].join('\n');
  fs.writeFileSync(fullTranscript, interruptedRows);
  const providerBridge = new ManualProviderBridge(path.join(root, 'app'), provider);
  assert.equal(providerBridge.activity(third).state, 'completed');
  assert.deepEqual(providerBridge.pendingQuestions(third), []);

  // Swarm & Subagent readSwarmState / readSwarmBoard / readSubagentTranscript tests
  const swarmRoot = path.join(provider, 'brain', thirdSession, '.system_generated', 'swarm');
  const subagentsRoot = path.join(provider, 'brain', thirdSession, '.system_generated', 'subagents');
  fs.mkdirSync(swarmRoot, { recursive: true });
  fs.mkdirSync(subagentsRoot, { recursive: true });
  const workerId = randomUUID();
  const swarmSubagentId = randomUUID();
  fs.writeFileSync(path.join(swarmRoot, 'members.json'), JSON.stringify({
    title: 'Audit Swarm',
    members: {
      coordinator: {
        conversation_id: thirdSession,
        role: 'coordinator',
        applied_model: 'gemini-4-neon-high',
        workspace_mode: 'inherit',
        phase: 'RUNNING',
        wake_mode: 'working',
        last_read_seq: 3,
      },
      'worker-1': {
        conversation_id: workerId,
        role: 'worker',
        applied_model: 'gemini-4-hydrogen-medium',
        workspace_mode: 'share',
        phase: 'RUNNING',
        wake_mode: 'mentions',
        last_read_seq: 2,
      },
    },
  }));
  fs.writeFileSync(path.join(swarmRoot, 'plan.json'), JSON.stringify({
    goal: { title: 'Audit Goal', line: 'Check everything' },
    tasks: { 'worker-1': 'Inspect API' },
    threads: [{ id: 't1', title: 'Thread 1', goal: 'Backend', tasks: ['worker-1'] }],
  }));
  fs.writeFileSync(path.join(swarmRoot, 'board.jsonl'), [
    JSON.stringify({ seq: 1, agent: 'coordinator', text: '@worker-1 go', time: '2026-11-26 00:00:01', kind: 'brief' }),
    JSON.stringify({ seq: 2, agent: 'worker-1', text: '@coordinator working', time: '2026-11-26 00:00:02' }),
    JSON.stringify({ seq: 3, agent: 'worker-1', text: '@coordinator [done] finished', time: '2026-11-26 00:00:03' }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(subagentsRoot, `${swarmSubagentId}.json`), JSON.stringify({
    conversationId: swarmSubagentId,
    subagentDescriptor: { typeName: 'researcher', role: 'Code Researcher', model: 'gemini-4-hydrogen-medium' },
    state: 'SUBAGENT_STATE_ALIVE',
  }));
  const childTranscriptDir = path.join(provider, 'brain', workerId, '.system_generated', 'logs');
  fs.mkdirSync(childTranscriptDir, { recursive: true });
  fs.writeFileSync(path.join(childTranscriptDir, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Inspect API' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'API looks clean.' }),
  ].join('\n') + '\n');

  const swarmSummary = bridge.readSwarmState(third);
  assert.ok(swarmSummary);
  assert.equal(swarmSummary.title, 'Audit Swarm');
  assert.equal(swarmSummary.goal?.title, 'Audit Goal');
  assert.equal(swarmSummary.threads?.[0].title, 'Thread 1');
  assert.equal(swarmSummary.totalBoardCount, 3);
  assert.equal(swarmSummary.latestBoardSeq, 3);
  const coordMember = swarmSummary.members.find(m => m.name === 'coordinator');
  const workerMember = swarmSummary.members.find(m => m.name === 'worker-1');
  assert.equal(coordMember?.role, 'coordinator');
  assert.equal(coordMember?.state, 'working');
  assert.equal(workerMember?.role, 'worker');
  assert.equal(workerMember?.state, 'waiting');
  assert.equal(workerMember?.completedSignaled, true);
  assert.equal(workerMember?.task, 'Inspect API');
  assert.equal(workerMember?.threadTitle, 'Thread 1');
  assert.equal(swarmSummary.subagents[0].conversationId, swarmSubagentId);
  assert.equal(swarmSummary.subagents[0].state, 'alive');

  const boardPage1 = bridge.readSwarmBoard(third, { limit: 2 });
  assert.deepEqual(boardPage1.messages.map(m => m.seq), [2, 3]);
  assert.equal(boardPage1.hasMore, true);
  assert.equal(boardPage1.oldestSeq, 2);
  assert.equal(boardPage1.latestSeq, 3);
  const boardPage2 = bridge.readSwarmBoard(third, { beforeSeq: boardPage1.oldestSeq, limit: 2 });
  assert.deepEqual(boardPage2.messages.map(m => m.seq), [1]);
  assert.equal(boardPage2.hasMore, false);

  const childChat = bridge.readSubagentTranscript(third, workerId);
  assert.equal(childChat.bound, true);
  assert.equal(childChat.messages.at(-1)?.text, 'API looks clean.');
  assert.throws(() => bridge.readSubagentTranscript(third, 'not-a-uuid'), (err: any) => err.status === 400);
  assert.throws(() => bridge.readSubagentTranscript(third, thirdSession), (err: any) => err.status === 400);
  assert.throws(() => bridge.readSubagentTranscript(third, randomUUID()), (err: any) => err.status === 404);

  // Optional missing plan.json & subagents/ handled cleanly
  fs.rmSync(path.join(swarmRoot, 'plan.json'));
  fs.rmSync(subagentsRoot, { recursive: true, force: true });
  const minimalSwarm = bridge.readSwarmState(third);
  assert.ok(minimalSwarm);
  assert.equal(minimalSwarm.members.length, 2);

  // Main-agent activity in Swarm mode: coordinator wake_mode governs working vs completed,
  // even while background workers are still running.
  const swarmParkRows = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Run swarm' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      tool_calls: [
        { name: 'swarm', args: { action: '"add"', name: '"worker-1"', brief: '"Work"' } },
        { name: 'swarm_wait', args: { since: 1 } },
      ],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: `{"status":"added","name":"worker-1","conversation_id":"${workerId}"}` }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', content: '{"status":"waiting"}' }),
  ].join('\n');
  fs.writeFileSync(fullTranscript, swarmParkRows);
  assert.equal(bridge.activity(third).state, 'working', 'Coordinator wake_mode=working reports working');

  fs.writeFileSync(path.join(swarmRoot, 'members.json'), JSON.stringify({
    title: 'Audit Swarm',
    members: {
      coordinator: {
        conversation_id: thirdSession,
        role: 'coordinator',
        phase: 'RUNNING',
        wake_mode: 'mentions',
      },
      'worker-1': {
        conversation_id: workerId,
        role: 'worker',
        phase: 'RUNNING',
        wake_mode: 'working',
      },
    },
  }));
  assert.equal(bridge.activity(third).state, 'completed', 'Idle coordinator waiting on mentions must not report working while worker runs');

  // Even without members.json, a completed swarm_wait park turn must not fall through to working
  fs.rmSync(path.join(swarmRoot, 'members.json'));
  assert.equal(bridge.activity(third).state, 'completed', 'Completed swarm_wait turn must not report working');

  // Even when coordinator.wake_mode=working in members.json, terminal user-reply completions take precedence:
  fs.writeFileSync(path.join(swarmRoot, 'members.json'), JSON.stringify({
    title: 'Audit Swarm',
    members: {
      coordinator: { conversation_id: thirdSession, role: 'coordinator', phase: 'RUNNING', wake_mode: 'working' },
    },
  }));

  // 1. Terminal PLANNER_RESPONSE (DONE, no tool_calls) -> completed
  fs.writeFileSync(fullTranscript, [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Finish up' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'All finished.' }),
  ].join('\n'));
  assert.equal(bridge.activity(third).state, 'completed', 'Terminal PLANNER_RESPONSE without tool_calls completes even if members.json says working');

  // 2. Terminal write_file with RequestFeedback -> completed
  fs.writeFileSync(fullTranscript, [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Write plan' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      tool_calls: [{ name: 'write_file', args: { Path: '"plan.md"', ArtifactMetadata: JSON.stringify({ RequestFeedback: true }) } }],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Wrote plan.md' }),
  ].join('\n'));
  assert.equal(bridge.activity(third).state, 'completed', 'Terminal RequestFeedback artifact completes even if members.json says working');

  // 3. Multi-turn USER_INPUT after RequestFeedback -> working (not falsely completed by stale turn)
  fs.writeFileSync(fullTranscript, [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Write plan' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      tool_calls: [{ name: 'write_file', args: { Path: '"plan.md"', ArtifactMetadata: JSON.stringify({ RequestFeedback: true }) } }],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Wrote plan.md' }),
    JSON.stringify({ step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Now revise section 2' }),
  ].join('\n'));
  assert.equal(bridge.activity(third).state, 'working', 'New USER_INPUT after RequestFeedback reports working');

  // 4. Multi-turn USER_INPUT after swarm_wait (without members.json) -> working (not falsely completed)
  fs.rmSync(path.join(swarmRoot, 'members.json'));
  fs.writeFileSync(fullTranscript, swarmParkRows + '\n' + JSON.stringify({
    step_index: 4,
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    status: 'DONE',
    content: 'Wake up and summarize',
  }));
  assert.equal(bridge.activity(third).state, 'working', 'New USER_INPUT after swarm_wait reports working');

  // 4b. Normal tool result (GENERIC DONE) mid-turn without members.json reports working,
  // while a final tool-less PLANNER_RESPONSE reports completed.
  const midTurnRows = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Read file' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      tool_calls: [{ name: 'read_file', args: { Path: '"README.md"' } }],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: '# README' }),
  ].join('\n');
  fs.writeFileSync(fullTranscript, midTurnRows);
  assert.equal(bridge.activity(third).state, 'working', 'GENERIC DONE after normal tool call mid-turn reports working');
  fs.writeFileSync(fullTranscript, [
    midTurnRows,
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'Done reading.' }),
  ].join('\n'));
  assert.equal(bridge.activity(third).state, 'completed', 'Final tool-less PLANNER_RESPONSE reports completed');

  // 5. Historical backgrounded run_command tasks remain status="RUNNING" forever in Antigravity
  // transcripts even after finishing via SYSTEM_MESSAGE or after the turn completes. They must NOT
  // keep activity stuck in 'working' once a final PLANNER_RESPONSE completes.
  const bgTaskId = `${thirdSession}/task-2`;
  const bgCompletedRows = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Run tests' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Run tests"' } }],
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'RUNNING',
      content: `Created At: 2026-12-01T18:00:00+03:00\nTool is running as a background task with task id: ${bgTaskId}\nTask logs are available at: file:///tmp/task-2.log`,
    }),
    JSON.stringify({
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-01T15:00:10Z sender=${bgTaskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${bgTaskId}" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
    }),
    JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      content: 'All tests passed.',
    }),
  ].join('\n');
  fs.writeFileSync(fullTranscript, bgCompletedRows);
  assert.equal(bridge.activity(third).state, 'completed', 'Completed turn with historical RUNNING background task must report completed');
  const bgParsed = bridge.read(third).messages;
  assert.equal(bgParsed.find(m => m.id === `${thirdSession}:1`)?.tools?.[0].status, 'completed', 'Finished background task tool item must report completed');

  // Same historical backgrounded task inside a Swarm whose members.json still says coordinator working:
  fs.writeFileSync(path.join(swarmRoot, 'members.json'), JSON.stringify({
    title: 'Audit Swarm',
    members: {
      coordinator: { conversation_id: thirdSession, role: 'coordinator', phase: 'RUNNING', wake_mode: 'working' },
    },
  }));
  assert.equal(bridge.activity(third).state, 'completed', 'Swarm coordinator with final PLANNER_RESPONSE and historical RUNNING background tasks must report completed');

  // While a backgrounded run_command just yielded and no later PLANNER_RESPONSE exists yet, agent IS working:
  const bgInProgressRows = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Run tests' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }],
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'RUNNING',
      content: `Created At: 2026-12-01T18:00:00+03:00\nTool is running as a background task with task id: ${bgTaskId}`,
    }),
  ].join('\n');
  fs.writeFileSync(fullTranscript, bgInProgressRows);
  assert.equal(bridge.activity(third).state, 'working', 'Fresh backgrounded task before next PLANNER_RESPONSE stays working');

  // Foreground (non-background) RUNNING tool in the current turn stays working:
  fs.writeFileSync(fullTranscript, [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Read file' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm run build"' } }],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'RUNNING', content: '' }),
  ].join('\n'));
  assert.equal(bridge.activity(third).state, 'working', 'Active foreground RUNNING tool in current turn stays working');

  // 6. Log-based cancellation after an trailing SYSTEM_MESSAGE / USER_INPUT resolves stuck working -> completed,
  // and a subsequent new USER_INPUT flips back to working.
  const trailingSysMsgRows = [
    ...bgCompletedRows.split('\n'),
    JSON.stringify({
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      content: `<SYSTEM_MESSAGE>\n[Message] sender=${thirdSession}/task-99 content=Task id "${thirdSession}/task-99" finished\n</SYSTEM_MESSAGE>`,
    }),
  ].join('\n');
  fs.writeFileSync(fullTranscript, trailingSysMsgRows);
  const olderTranscriptTime = new Date(Date.now() - 10_000);
  fs.utimesSync(fullTranscript, olderTranscriptTime, olderTranscriptTime);
  const cancelIso = new Date(Date.now() - 2_000).toISOString();
  fs.appendFileSync(
    thirdLaunch[1],
    `\n${cancelIso} Cancelling in-progress response for conversation ${thirdSession}\n${cancelIso} Cancel requested for cascade ${thirdSession} (kill_background_tasks=false)\n`,
  );
  assert.equal(bridge.activity(third).state, 'completed', 'Log cancellation after transcript mtime must resolve stuck turn to completed');

  // New user turn after cancellation flips back to working:
  const newerTurnTime = new Date(Date.now() + 2_000);
  fs.writeFileSync(fullTranscript, trailingSysMsgRows + '\n' + JSON.stringify({
    step_index: 6,
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    status: 'DONE',
    content: 'Continue with next task',
  }));
  fs.utimesSync(fullTranscript, newerTurnTime, newerTurnTime);
  assert.equal(bridge.activity(third).state, 'working', 'New USER_INPUT after cancellation must resume working state');

  // 7. recentFileTouches must respect per-step Created At / Completed At timestamps so historical
  // reads from hours ago are not treated as touched 1 second ago when the transcript mtime updates.
  const recentIso = new Date().toISOString();
  fs.writeFileSync(fullTranscript, [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Old turn' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      tool_calls: [{ name: 'read_file', args: { Path: '"/repo/old-read.ts"' } }],
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      content: 'Created At: 2020-01-01T00:00:00Z\nCompleted At: 2020-01-01T00:00:01Z\nold file content',
    }),
    JSON.stringify({ step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'New turn' }),
    JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      tool_calls: [{ name: 'edit_file', args: { Path: '"/repo/fresh-edit.ts"' } }],
    }),
    JSON.stringify({
      step_index: 5,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      content: `Created At: ${recentIso}\nCompleted At: ${recentIso}\nEdited`,
    }),
  ].join('\n'));
  const touches = bridge.recentFileTouches(third, Date.now() - 60_000);
  assert.deepEqual(touches.map(t => ({ path: t.path, kind: t.kind })), [{ path: '/repo/fresh-edit.ts', kind: 'write' }]);

  // 8. Structured mcpServer / mcpTool / toolCategory & call_mcp_tool agent_spawn conversationId extraction
  const mcpSpawnConvId = randomUUID();
  const mcpSpawnRows = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Spawn codex worker' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      tool_calls: [
        {
          name: 'call_mcp_tool',
          args: {
            ServerName: '"atris_workspace"',
            ToolName: '"agent_spawn"',
            Arguments: JSON.stringify({ name: 'codex-audit', cli: 'codex', model: 'GPT 5.2 medium', instruction: 'Audit gateway' }),
          },
        },
        {
          name: 'call_mcp_tool',
          args: {
            ServerName: '"atris_workspace"',
            ToolName: '"workspace_claim_paths"',
            Arguments: JSON.stringify({ paths: ['src/index.ts'], intent: 'edit' }),
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      content: `Created At: 2026-12-01T10:00:00Z\n${JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ id: mcpSpawnConvId, conversationId: mcpSpawnConvId, name: 'codex-audit', cliLabel: 'Codex', model: 'Codex · GPT-5.2' }) }] })}`,
    }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', content: '{"claims":[]}' }),
  ].join('\n');
  const mcpParsed = parseAntigravityTranscript(mcpSpawnRows, session);
  const mcpTurn = mcpParsed.find((m) => m.id === `${session}:1`)!;
  assert.equal(mcpTurn.tools?.[0].mcpServer, 'atris_workspace');
  assert.equal(mcpTurn.tools?.[0].mcpTool, 'agent_spawn');
  assert.equal(mcpTurn.tools?.[0].toolCategory, 'subagent');
  assert.equal(mcpTurn.tools?.[0].subagent?.conversationId, mcpSpawnConvId);
  assert.equal(mcpTurn.tools?.[1].mcpServer, 'atris_workspace');
  assert.equal(mcpTurn.tools?.[1].mcpTool, 'workspace_claim_paths');
  assert.equal(mcpTurn.tools?.[1].toolCategory, 'coordination');
  assert.equal(mcpTurn.tools?.[0].toolKind, 'subagent');
  assert.equal(mcpTurn.tools?.[1].toolKind, 'coordination');

  // 9. Normalized tool kinds across Antigravity tools & secret redaction before truncation
  {
    const planItem = buildAntigravityToolItem('update_steps', {
      steps: JSON.stringify([
        { title: 'Secret internal detail', status: 'done' },
        { title: 'Next step', status: 'pending' },
      ]),
    }, { id: 'plan-1', status: 'completed' });
    assert.equal(planItem.toolKind, 'plan');
    assert.equal(planItem.labelKey, 'tool.plan');
    assert.equal(planItem.summary, 'Updated steps (1/2 done)');
    assert.ok(!JSON.stringify(planItem).includes('Secret internal detail'));

    const searchItem = buildAntigravityToolItem('grep_search', {
      Query: `"Authorization: Bearer secret_token_1234567890 ${'x'.repeat(80)}"`,
    }, { id: 'search-1', status: 'completed' });
    assert.equal(searchItem.toolKind, 'search');
    assert.equal(searchItem.labelKey, 'tool.search');
    assert.ok((searchItem.target?.length ?? 0) <= 60);
    assert.ok(!searchItem.summary.includes('secret_token_1234567890'));

    const editItem = buildAntigravityToolItem('replace_file_content', {
      TargetFile: '"D:\\\\repo\\\\src\\\\auth.ts"',
    }, { id: 'edit-1', status: 'completed' });
    assert.equal(editItem.toolKind, 'edit');
    assert.equal(editItem.labelKey, 'tool.edit');
    assert.equal(editItem.target, 'auth.ts');
    assert.equal(editItem.summary, 'Edited auth.ts');

    const cmdItem = buildAntigravityToolItem('run_command', {
      CommandLine: '"demo --password PRIVATE_ARG token=super_secret_token_999"',
    }, { id: 'cmd-1', status: 'completed', output: 'Authorization: Bearer top_secret_output_123456' });
    assert.equal(cmdItem.toolKind, 'command');
    assert.equal(cmdItem.labelKey, 'tool.command');
    assert.equal(cmdItem.summary, 'Run command');
    assert.equal(cmdItem.detail, undefined);
    assert.equal(cmdItem.target, undefined);
    assert.ok(!cmdItem.summary.includes('PRIVATE_ARG'));
    assert.ok(!cmdItem.summary.includes('super_secret_token_999'));
    assert.ok(!cmdItem.output?.includes('top_secret_output_123456'));

    // Artifact fields (title, summary, content) & slice-boundary secret redaction
    const artifactItem = buildAntigravityToolItem('write_file', {
      Path: JSON.stringify(path.join(provider, 'brain', session, 'secret Bearer abc12345.md')),
      Content: JSON.stringify('Header\nAuthorization: Bearer abc12345\nFooter'),
      ArtifactMetadata: JSON.stringify({ Summary: 'Token Bearer abc12345 summary', RequestFeedback: false }),
    }, { id: 'art-1', status: 'completed' });
    assert.ok(artifactItem.artifact);
    assert.ok(!artifactItem.artifact?.content?.includes('abc12345'));
    assert.ok(!artifactItem.artifact?.summary?.includes('abc12345'));
    assert.ok(!artifactItem.artifact?.title?.includes('abc12345'));

    // Secret straddling the 4000-char output slice boundary in transcript parsing
    const boundaryTranscript = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Test boundary' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ id: 'c_bound', name: 'read_file', args: { Path: '"src/a.ts"' } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: `${'a'.repeat(3992)}Bearer abc12345 tail` }),
    ].join('\n');
    const boundaryMsgs = parseAntigravityTranscript(boundaryTranscript, session);
    assert.ok(!JSON.stringify(boundaryMsgs).includes('abc12345'));
    const boundaryToolMsg = boundaryMsgs.find((m) => m.id === `${session}:2`);
    assert.ok(boundaryToolMsg && !boundaryToolMsg.text.includes('abc12345'));
  }

  // 10. invoke_subagent model back-resolution + Swarm accurate completion (killed vs completed vs ended)
  {
    const agyParent = { id: randomUUID(), runtimeType: 'antigravity' } as ManualAgent;
    const agyLaunch = bridge.prepare(agyParent);
    const parentSess = randomUUID();
    fs.writeFileSync(agyLaunch[1], `INFO Created conversation ${parentSess}\n`);

    const subWithTranscript = randomUUID();
    const subWithoutTranscript = randomUUID();
    const parentTranscript = path.join(provider, 'brain', parentSess, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(parentTranscript), { recursive: true });
    fs.writeFileSync(parentTranscript, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Delegate tasks' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        tool_calls: [
          { id: 's1', name: 'invoke_subagent', args: { Role: '"Code Researcher"', Model: '"inherit"' } },
          { id: 's2', name: 'invoke_subagent', args: { Role: '"Pending Helper"', Model: '"flash"' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: `Launched ${subWithTranscript}` }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'RUNNING', content: `Launched ${subWithoutTranscript}` }),
    ].join('\n') + '\n');

    const childLogs = path.join(provider, 'brain', subWithTranscript, '.system_generated', 'logs');
    fs.mkdirSync(childLogs, { recursive: true });
    fs.writeFileSync(path.join(childLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Research' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'gemini-4-hydrogen-tiered-medium', content: 'Findings ready.' }),
    ].join('\n') + '\n');

    const parentRead = bridge.read(agyParent);
    const inv1 = parentRead.messages.find((m) => m.id === `${parentSess}:1`)?.tools?.[0]?.subagent;
    const inv2 = parentRead.messages.find((m) => m.id === `${parentSess}:1`)?.tools?.[1]?.subagent;
    assert.equal(inv1?.modelId, 'gemini-4-hydrogen-tiered-medium');
    assert.equal(inv1?.modelDisplayName, 'Gemini 4 Hydrogen (Medium)');
    assert.equal(inv1?.reasoningLevel, 'medium');
    assert.equal(inv1?.modelSource, 'reported');
    assert.equal(inv1?.runtimeType, 'antigravity');
    assert.equal(inv1?.origin, 'native');
    assert.equal(inv1?.authority, 'observed');

    assert.equal(inv2?.modelSource, 'requested');
    assert.equal(inv2?.modelDisplayName, 'Flash (Fast)');
    assert.equal(inv2?.runtimeType, 'antigravity');

    const swarmDir2 = path.join(provider, 'brain', parentSess, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir2, { recursive: true });

    const wKilledAfterBoardDone = randomUUID();
    const wKilledAfterTranscriptDone = randomUUID();
    const wKilledWithError = randomUUID();
    const wKilledUnclear = randomUUID();
    const wQuotedDoneOnly = randomUUID();

    // Clean final PLANNER_RESPONSE child transcript
    const cleanDoneLogs = path.join(provider, 'brain', wKilledAfterTranscriptDone, '.system_generated', 'logs');
    fs.mkdirSync(cleanDoneLogs, { recursive: true });
    fs.writeFileSync(path.join(cleanDoneLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Work' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'gemini-4-neon-medium', content: 'Done cleanly.' }),
    ].join('\n') + '\n');

    // Error child transcript
    const errLogs = path.join(provider, 'brain', wKilledWithError, '.system_generated', 'logs');
    fs.mkdirSync(errLogs, { recursive: true });
    fs.writeFileSync(path.join(errLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Work' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'ERROR', content: 'Crashed' }),
    ].join('\n') + '\n');

    // Mid-turn incomplete child transcript
    const unclearLogs = path.join(provider, 'brain', wKilledUnclear, '.system_generated', 'logs');
    fs.mkdirSync(unclearLogs, { recursive: true });
    fs.writeFileSync(path.join(unclearLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Work' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ name: 'run_command', args: {} }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: '' }),
    ].join('\n') + '\n');

    fs.writeFileSync(path.join(swarmDir2, 'members.json'), JSON.stringify({
      title: 'Lifecycle Swarm',
      members: {
        coordinator: { conversation_id: parentSess, role: 'coordinator', applied_model: 'gemini-4-neon-high', phase: 'RUNNING', wake_mode: 'mentions' },
        'w-board-done': { conversation_id: wKilledAfterBoardDone, role: 'worker', desired_model: 'gemini-4-hydrogen-medium', killed: true, phase: 'STOPPED', wake_mode: 'mentions' },
        'w-transcript-done': { conversation_id: wKilledAfterTranscriptDone, role: 'worker', killed: true, phase: 'STOPPED', wake_mode: 'mentions' },
        'w-error-killed': { conversation_id: wKilledWithError, role: 'worker', applied_model: 'gemini-4-hydrogen-medium', killed: true, phase: 'STOPPED', wake_mode: 'mentions' },
        'w-unclear-killed': { conversation_id: wKilledUnclear, role: 'worker', applied_model: 'gemini-4-hydrogen-medium', killed: true, phase: 'STOPPED', wake_mode: 'mentions' },
        'w-quoted-done': { conversation_id: wQuotedDoneOnly, role: 'worker', applied_model: 'gemini-4-hydrogen-medium', phase: 'RUNNING', wake_mode: 'mentions' },
      },
    }));

    fs.writeFileSync(path.join(swarmDir2, 'board.jsonl'), [
      JSON.stringify({ seq: 1, agent: 'w-board-done', text: '@coordinator [done] finished audit' }),
      // Later follow-up message without [done] must not erase earlier completion
      JSON.stringify({ seq: 2, agent: 'w-board-done', text: '@coordinator uploaded summary artifact' }),
      // Quoted/backticked [done] must NOT falsely mark completion
      JSON.stringify({ seq: 3, agent: 'w-quoted-done', text: 'Remember to post `[done]` when finished' }),
    ].join('\n') + '\n');

    const lifecycleSwarm = bridge.readSwarmState(agyParent);
    assert.ok(lifecycleSwarm);
    const mBoardDone = lifecycleSwarm.members.find((m) => m.name === 'w-board-done')!;
    const mTranscriptDone = lifecycleSwarm.members.find((m) => m.name === 'w-transcript-done')!;
    const mErrKilled = lifecycleSwarm.members.find((m) => m.name === 'w-error-killed')!;
    const mUnclear = lifecycleSwarm.members.find((m) => m.name === 'w-unclear-killed')!;
    const mQuoted = lifecycleSwarm.members.find((m) => m.name === 'w-quoted-done')!;

    assert.equal(mBoardDone.runtimeType, 'antigravity');
    assert.equal(mBoardDone.origin, 'native');
    assert.equal(mBoardDone.authority, 'observed');
    assert.equal(mBoardDone.completedSignaled, true);
    assert.equal(mBoardDone.outcome, 'completed');
    assert.equal(mBoardDone.cleanedUp, true);
    assert.equal(mBoardDone.termination, 'coordinator-cleanup');

    assert.equal(mTranscriptDone.completedSignaled, true);
    assert.equal(mTranscriptDone.outcome, 'completed');
    assert.equal(mTranscriptDone.cleanedUp, true);
    assert.equal(mTranscriptDone.termination, 'coordinator-cleanup');
    assert.equal(mTranscriptDone.modelId, 'gemini-4-neon-medium');
    assert.equal(mTranscriptDone.modelDisplayName, 'Gemini 4 Neon (Medium)');

    assert.equal(mErrKilled.outcome, 'killed');
    assert.equal(mErrKilled.termination, 'aborted');

    assert.equal(mUnclear.outcome, 'ended');
    assert.equal(mUnclear.cleanedUp, true);
    assert.equal(mUnclear.termination, 'coordinator-cleanup');
    assert.notEqual(mUnclear.completedSignaled, true);

    assert.equal(mQuoted.outcome, 'waiting');
    assert.notEqual(mQuoted.completedSignaled, true);

    const swarmSub = lifecycleSwarm.subagents.find((s) => s.conversationId === subWithTranscript);
    assert.equal(swarmSub?.modelSource, 'reported');
    assert.equal(swarmSub?.modelDisplayName, 'Gemini 4 Hydrogen (Medium)');
    assert.equal(swarmSub?.runtimeType, 'antigravity');
    assert.equal(swarmSub?.origin, 'native');
    assert.equal(swarmSub?.authority, 'observed');

    // Failed native subagent, ambiguous stopped subagent, and unanswered trailing coordination calls
    const failedSubId = randomUUID();
    const ambiguousStoppedId = randomUUID();
    const unansweredCoordId = randomUUID();
    const failParent = { ...first, id: randomUUID() };
    const failLaunch = bridge.prepare(failParent);
    const failSess = randomUUID();
    fs.writeFileSync(failLaunch[1], `INFO Created conversation ${failSess}\n`);
    const failTranscript = path.join(provider, 'brain', failSess, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(failTranscript), { recursive: true });
    fs.writeFileSync(failTranscript, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Spawn' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        tool_calls: [
          { id: 'f1', name: 'invoke_subagent', args: { Role: '"Failing Worker"', conversationId: `"${failedSubId}"` } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'ERROR', content: 'Subagent crashed' }),
    ].join('\n') + '\n');

    const failSubagentsDir = path.join(provider, 'brain', failSess, '.system_generated', 'subagents');
    fs.mkdirSync(failSubagentsDir, { recursive: true });
    fs.writeFileSync(path.join(failSubagentsDir, `${ambiguousStoppedId}.json`), JSON.stringify({
      conversationId: ambiguousStoppedId,
      state: 'stopped',
      subagentDescriptor: { role: 'Ambiguous Worker' },
    }));

    // Unanswered trailing post_message with no GENERIC DONE step must NOT mark cleanCompleted
    const unansweredLogs = path.join(provider, 'brain', unansweredCoordId, '.system_generated', 'logs');
    fs.mkdirSync(unansweredLogs, { recursive: true });
    fs.writeFileSync(path.join(unansweredLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Work' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        tool_calls: [{ name: 'post_message', args: { text: '"@coordinator hi"' } }],
      }),
    ].join('\n') + '\n');
    const failSwarmDir = path.join(provider, 'brain', failSess, '.system_generated', 'swarm');
    fs.mkdirSync(failSwarmDir, { recursive: true });
    fs.writeFileSync(path.join(failSwarmDir, 'members.json'), JSON.stringify({
      members: {
        'w-unanswered': { conversation_id: unansweredCoordId, role: 'worker', killed: true, phase: 'STOPPED' },
      },
    }));

    const failSwarm = bridge.readSwarmState(failParent);
    assert.ok(failSwarm);
    const failedSub = failSwarm.subagents.find((s) => s.conversationId === failedSubId);
    assert.equal(failedSub?.outcome, 'failed', 'Failed native subagent must report failed, never completed');
    const ambiguousSub = failSwarm.subagents.find((s) => s.conversationId === ambiguousStoppedId);
    assert.equal(ambiguousSub?.outcome, 'stopped', 'Ambiguous stopped subagent must not be marked completed');
    const unansweredMember = failSwarm.members.find((m) => m.name === 'w-unanswered');
    assert.equal(unansweredMember?.outcome, 'ended', 'Unanswered trailing coordination calls must not mark clean completion');
    assert.notEqual(unansweredMember?.completedSignaled, true);

    // Request-only / still-running invoke_subagent must not emit failed: false in stepToolMessages,
    // and command_status emits distinct tool.command.status labelKey with no detail
    const cmdStatusItem = buildAntigravityToolItem('command_status', { TaskId: '"t-1"' }, { id: 'cs-1', status: 'completed' });
    assert.equal(cmdStatusItem.labelKey, 'tool.command.status');
    assert.equal(cmdStatusItem.summary, 'Check command status');
    assert.equal(cmdStatusItem.detail, undefined);

    const runningSubId = randomUUID();
    const runningTranscript = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Run subagent' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        tool_calls: [{ id: 'inv-run-1', name: 'invoke_subagent', args: { Role: '"Active Worker"' } }],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: `Launched ${runningSubId}` }),
    ].join('\n');
    const runningMsgs = parseAntigravityTranscript(runningTranscript, session);
    const invToolMsg = runningMsgs.filter((m) => m.role === 'tool');
    assert.ok(invToolMsg.every((m) => m.failed === undefined), 'Running invoke_subagent stepToolMessages must leave failed undefined until subagent completes');
  }

  // 11. External Cross-CLI detection (codex exec, claude -p, opencode run), direct MCP agent_spawn,
  //     secret-free detail/task, native-swarm worker transcript scanning, and synthetic readSubagentTranscript.
  {
    const extParent = { id: randomUUID(), runtimeType: 'antigravity' } as ManualAgent;
    const extLaunch = bridge.prepare(extParent);
    const extSess = randomUUID();
    const nativeWorkerSess = randomUUID();
    fs.writeFileSync(extLaunch[1], `INFO Created conversation ${extSess}\n`);

    const directSpawnId = 'sub-direct-001';
    const extParentTranscript = path.join(provider, 'brain', extSess, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(extParentTranscript), { recursive: true });
    fs.writeFileSync(extParentTranscript, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Run cross-cli checks' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        tool_calls: [
          {
            id: 'ext-1',
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('codex exec -m gpt-5.2-codex -c model_reasoning_effort=high --token SECRET_TOKEN_XYZ "Audit gateway auth"'),
              toolSummary: JSON.stringify('Codex Auth Audit'),
            },
          },
          {
            id: 'ext-2',
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('claude -p --model claude-sonnet-4 --effort medium "Review diff"'),
              toolSummary: JSON.stringify('Claude Diff Review'),
            },
          },
          {
            id: 'ext-3',
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('opencode run --model gemini-2.5-pro "Check tests"'),
              toolSummary: JSON.stringify('OpenCode Test Check'),
            },
          },
          {
            id: 'ext-4',
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('codex --version'),
              toolSummary: JSON.stringify('Check codex version'),
            },
          },
          {
            id: 'mcp-direct-1',
            name: 'mcp_atris_workspace_agent_spawn',
            args: {
              name: JSON.stringify('direct-codex'),
              cli: JSON.stringify('codex'),
              model: JSON.stringify('gpt-5.2-codex'),
              instruction: JSON.stringify('Verify direct MCP spawn'),
            },
          },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-12-01T10:00:00Z\nCodex found no auth issues.' }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'ERROR', content: 'Rate limited' }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'RUNNING', content: '' }),
      JSON.stringify({ step_index: 5, type: 'GENERIC', status: 'DONE', content: 'codex 0.1.0' }),
      JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'DONE', content: JSON.stringify({ id: directSpawnId, name: 'direct-codex', runtimeType: 'codex', model: 'GPT-5.2 Codex (Medium)' }) }),
    ].join('\n') + '\n');

    // Direct native swarm worker also invoked an external CLI command
    const workerTranscript = path.join(provider, 'brain', nativeWorkerSess, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(workerTranscript), { recursive: true });
    fs.writeFileSync(workerTranscript, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Do worker job' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        tool_calls: [
          {
            id: 'w-ext-1',
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('codex exec -m o3 "Deep check"'),
              toolSummary: JSON.stringify('Worker Codex Check'),
            },
          },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Deep check passed.' }),
    ].join('\n') + '\n');

    const extSwarmDir = path.join(provider, 'brain', extSess, '.system_generated', 'swarm');
    fs.mkdirSync(extSwarmDir, { recursive: true });
    fs.writeFileSync(path.join(extSwarmDir, 'members.json'), JSON.stringify({
      title: 'Hybrid Swarm',
      members: {
        coordinator: { conversation_id: extSess, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions' },
        'native-worker': { conversation_id: nativeWorkerSess, role: 'worker', applied_model: 'gemini-4-hydrogen-medium', phase: 'RUNNING', wake_mode: 'mentions' },
      },
    }));

    const extRead = bridge.read(extParent);
    const extTools = extRead.messages.find((m) => m.id === `${extSess}:1`)?.tools || [];
    assert.equal(extTools[0].toolCategory, 'subagent');
    assert.equal(extTools[0].toolKind, 'subagent');
    assert.equal(extTools[0].subagent?.runtimeType, 'codex');
    assert.equal(extTools[0].subagent?.origin, 'managed');
    assert.equal(extTools[0].subagent?.authority, 'observed');
    assert.equal(extTools[0].subagent?.reasoningLevel, 'high');
    assert.equal(extTools[0].subagent?.conversationId, `ext-cli:${extSess}:1:0`);
    assert.ok(!JSON.stringify(extTools[0]).includes('SECRET_TOKEN_XYZ'), 'Raw CommandLine secrets must never leak into tool item');
    assert.equal(extTools[0].detail, 'Codex Auth Audit');

    assert.equal(extTools[1].subagent?.runtimeType, 'claude_code');
    assert.equal(extTools[1].subagent?.reasoningLevel, 'medium');
    assert.equal(extTools[1].subagent?.outcome, 'failed');

    assert.equal(extTools[2].subagent?.runtimeType, 'opencode');
    assert.equal(extTools[2].subagent?.outcome, 'running');

    // `codex --version` must NOT be classified as a subagent
    assert.equal(extTools[3].toolCategory, 'standard');
    assert.equal(extTools[3].subagent, undefined);

    // Direct MCP tool name `mcp_atris_workspace_agent_spawn`
    assert.equal(extTools[4].toolCategory, 'subagent');
    assert.equal(extTools[4].mcpServer, 'atris_workspace');
    assert.equal(extTools[4].mcpTool, 'agent_spawn');
    assert.equal(extTools[4].subagent?.conversationId, directSpawnId);
    assert.equal(extTools[4].subagent?.runtimeType, 'codex');
    assert.equal(extTools[4].subagent?.origin, 'managed');

    // readSwarmState surfaces all Cross-CLI members + dedicated cross-cli-workers thread alongside native worker
    const hybridSwarm = bridge.readSwarmState(extParent);
    assert.ok(hybridSwarm);
    assert.ok(hybridSwarm.members.some((m) => m.name === 'native-worker' && m.origin === 'native'));
    const codexMember = hybridSwarm.members.find((m) => m.conversationId === `ext-cli:${extSess}:1:0`);
    assert.ok(codexMember);
    assert.equal(codexMember.origin, 'managed');
    assert.equal(codexMember.authority, 'observed');
    assert.equal(codexMember.runtimeType, 'codex');
    assert.equal(codexMember.task, 'Codex Auth Audit');
    assert.equal(codexMember.outcome, 'completed');
    assert.ok(!JSON.stringify(codexMember).includes('SECRET_TOKEN_XYZ'));

    const workerExtMember = hybridSwarm.members.find((m) => m.conversationId === `ext-cli:${nativeWorkerSess}:1:0`);
    assert.ok(workerExtMember, 'External Cross-CLI invocation inside native worker transcript must surface in swarm.members');
    assert.equal(workerExtMember.runtimeType, 'codex');

    const directMcpMember = hybridSwarm.members.find((m) => m.conversationId === directSpawnId);
    assert.ok(directMcpMember, 'Non-UUID direct MCP agent_spawn must surface in swarm.members');
    assert.equal(directMcpMember.origin, 'managed');

    const crossCliThread = hybridSwarm.threads?.find((t) => t.id === 'cross-cli-workers');
    assert.ok(crossCliThread);
    assert.equal(crossCliThread.origin, 'managed');

    // Synthetic readSubagentTranscript works for both parent and authorized native worker ext-cli IDs
    const synTranscript = bridge.readSubagentTranscript(extParent, `ext-cli:${extSess}:1:0`);
    assert.equal(synTranscript.bound, true);
    assert.equal(synTranscript.messages[0].text, 'Codex Auth Audit');
    assert.match(synTranscript.messages[1].text, /no auth issues/i);
    assert.ok(!JSON.stringify(synTranscript).includes('SECRET_TOKEN_XYZ'));

    const workerSynTranscript = bridge.readSubagentTranscript(extParent, `ext-cli:${nativeWorkerSess}:1:0`);
    assert.equal(workerSynTranscript.bound, true);
    assert.match(workerSynTranscript.messages[1].text, /Deep check passed/i);

    assert.throws(() => bridge.readSubagentTranscript(extParent, `ext-cli:${randomUUID()}:1:0`), (err: any) => err.status === 404);
  }

  // Regression: persisted sessionId survives missing/ambiguous log; CANCELLED ask_question is terminal; error PLANNER_RESPONSE renders; unknown trailing metadata tag unwraps
  {
    const regSess = randomUUID();
    const regAgent: ManualAgent = {
      id: randomUUID(),
      conversationId: randomUUID(),
      providerSessionId: randomUUID(),
      name: 'Reg',
      catalogId: 'test',
      runtimeType: 'antigravity',
      model: 'gemini-test',
      accountProfileId: 'test',
      cwd: root,
      configDir: root,
      sharedProfile: false,
      createdAt: new Date().toISOString(),
    };
    const regDir = path.join(root, 'app', 'manual-sessions', regAgent.id);
    fs.mkdirSync(regDir, { recursive: true });
    const missingLaunchId = randomUUID();
    fs.writeFileSync(path.join(regDir, 'antigravity-binding.json'), JSON.stringify({ launchId: missingLaunchId, sessionId: regSess }));
    assert.equal(bridge.boundSessionId(regAgent), regSess, 'Persisted sessionId must be returned when log file is missing');
    fs.writeFileSync(path.join(regDir, `antigravity-${missingLaunchId}.log`), `Created conversation ${regSess}\nCreated conversation ${randomUUID()}\n`);
    assert.equal(bridge.boundSessionId(regAgent), regSess, 'Persisted sessionId must be returned even if log mentions multiple conversations');

    const regTranscript = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: '<USER_REQUEST>\nHello\n</USER_REQUEST>\n<NEW_METADATA_TAG>\ninfo\n</NEW_METADATA_TAG>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ id: 'tc-q', name: 'ask_question', args: { questions: [{ question: 'Proceed?', options: ['Yes'] }] } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'CANCELLED', tool_call_id: 'tc-q', content: 'Cancelled by user.' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'ERROR', error: 'Rate limit exceeded' }),
    ].join('\n') + '\n';
    const regTranscriptDir = path.join(provider, 'brain', regSess, '.system_generated', 'logs');
    fs.mkdirSync(regTranscriptDir, { recursive: true });
    fs.writeFileSync(path.join(regTranscriptDir, 'transcript_full.jsonl'), regTranscript);
    const regRead = bridge.read(regAgent);
    assert.equal(regRead.messages[0]?.text, 'Hello');
    assert.equal(regRead.questions.length, 0, 'CANCELLED ask_question must not remain pending');
    assert.equal(regRead.messages.at(-1)?.failed, true);
    assert.equal(regRead.messages.at(-1)?.text, 'Rate limit exceeded');
  }

  // Test: subagent ending cleanly with send_message is not stuck in running even if SUBAGENT_STATE_ALIVE
  {
    const parentSess = randomUUID();
    const imgChildId = randomUUID();
    const wakeChildId = randomUUID();
    const saAgent: ManualAgent = {
      id: randomUUID(),
      conversationId: randomUUID(),
      providerSessionId: randomUUID(),
      name: 'ImgParent',
      catalogId: 'test',
      runtimeType: 'antigravity',
      model: 'gemini-test',
      accountProfileId: 'test',
      cwd: root,
      configDir: root,
      sharedProfile: false,
      createdAt: new Date().toISOString(),
    };
    const saDir = path.join(root, 'app', 'manual-sessions', saAgent.id);
    fs.mkdirSync(saDir, { recursive: true });
    fs.writeFileSync(path.join(saDir, 'antigravity-binding.json'), JSON.stringify({ launchId: randomUUID(), sessionId: parentSess }));

    const parentLogs = path.join(provider, 'brain', parentSess, '.system_generated', 'logs');
    const parentSubs = path.join(provider, 'brain', parentSess, '.system_generated', 'subagents');
    fs.mkdirSync(parentLogs, { recursive: true });
    fs.mkdirSync(parentSubs, { recursive: true });
    fs.writeFileSync(path.join(parentLogs, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: '<USER_REQUEST>\nMake icon\n</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        tool_calls: [
          { id: 'c-img', name: 'invoke_subagent', args: { TypeName: 'image-generator', Role: 'Icon Artist', Prompt: 'Draw icon' } },
          { id: 'c-wake', name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Followup', Prompt: 'Check docs' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', tool_call_id: 'c-img', content: `conversation_id: ${imgChildId}` }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', tool_call_id: 'c-wake', content: `conversation_id: ${wakeChildId}` }),
    ].join('\n') + '\n');

    fs.writeFileSync(path.join(parentSubs, `${imgChildId}.json`), JSON.stringify({
      conversationId: imgChildId,
      state: 'SUBAGENT_STATE_ALIVE',
      subagentDescriptor: { role: 'Icon Artist', typeName: 'image-generator' },
    }));
    fs.writeFileSync(path.join(parentSubs, `${wakeChildId}.json`), JSON.stringify({
      conversationId: wakeChildId,
      state: 'SUBAGENT_STATE_ALIVE',
      subagentDescriptor: { role: 'Followup', typeName: 'research' },
    }));

    const imgLogs = path.join(provider, 'brain', imgChildId, '.system_generated', 'logs');
    fs.mkdirSync(imgLogs, { recursive: true });
    fs.writeFileSync(path.join(imgLogs, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ name: 'send_message', args: { Recipient: parentSess, Message: 'Saved icon.png' } }] }),
      JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'DONE', content: 'Message sent.' }),
    ].join('\n') + '\n');

    const wakeLogs = path.join(provider, 'brain', wakeChildId, '.system_generated', 'logs');
    fs.mkdirSync(wakeLogs, { recursive: true });
    fs.writeFileSync(path.join(wakeLogs, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ name: 'send_message', args: { Recipient: parentSess, Message: 'First pass' } }] }),
      JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'DONE', content: 'Message sent.' }),
      JSON.stringify({ step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `[Message] sender=${parentSess} content=One more check please` }),
    ].join('\n') + '\n');

    const swarm = bridge.readSwarmState(saAgent);
    const imgSub = swarm?.subagents.find((s) => s.conversationId === imgChildId);
    const wakeSub = swarm?.subagents.find((s) => s.conversationId === wakeChildId);
    assert.equal(imgSub?.outcome, 'completed', 'Subagent finishing with send_message must resolve to completed');
    assert.equal(imgSub?.state, 'stopped', 'Subagent finishing with send_message must resolve to stopped');
    assert.equal(wakeSub?.outcome, 'running', 'Subagent woken by non-system SYSTEM_MESSAGE must stay running');
    assert.equal(wakeSub?.state, 'alive', 'Subagent woken by non-system SYSTEM_MESSAGE must stay alive');
  }

  // Test: readBackgroundTasks & resolveBackgroundTaskCommand
  {
    const bgSess = randomUUID();
    const bgAgent: ManualAgent = {
      id: randomUUID(),
      conversationId: randomUUID(),
      providerSessionId: randomUUID(),
      name: 'BgParent',
      catalogId: 'test',
      runtimeType: 'antigravity',
      model: 'gemini-test',
      accountProfileId: 'test',
      cwd: root,
      configDir: root,
      sharedProfile: false,
      createdAt: new Date().toISOString(),
    };
    const bgDir = path.join(root, 'app', 'manual-sessions', bgAgent.id);
    fs.mkdirSync(bgDir, { recursive: true });
    fs.writeFileSync(path.join(bgDir, 'antigravity-binding.json'), JSON.stringify({ launchId: randomUUID(), sessionId: bgSess }));

    const bgLogs = path.join(provider, 'brain', bgSess, '.system_generated', 'logs');
    const bgTasksDir = path.join(provider, 'brain', bgSess, '.system_generated', 'tasks');
    fs.mkdirSync(bgLogs, { recursive: true });
    fs.mkdirSync(bgTasksDir, { recursive: true });
    fs.writeFileSync(path.join(bgTasksDir, 'dev-1.log'), 'Starting server...\nLocal: http://localhost:5173/\nNetwork: http://127.0.0.1:5173/app\nReady.\n');
    const activeId = `${bgSess}/dev-1`;
    const doneId = `${bgSess}/done-1`;
    const killedId = `${bgSess}/killed-1`;
    fs.writeFileSync(path.join(bgLogs, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [
        { id: 'bg-0', name: 'run_command', args: { CommandLine: 'npm run dev', toolSummary: 'Dev server', IsDaemon: true } },
        { id: 'bg-1', name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Unit tests' } },
        { id: 'bg-2', name: 'run_command', args: { CommandLine: 'python -m http.server 8000', toolSummary: 'Static server' } },
      ] }),
      JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'RUNNING', tool_call_id: 'bg-0', created_at: '2026-12-31T00:00:00Z', content: `Tool is running as a background task with task id: ${activeId}\nTask logs are available at: ${path.join(bgTasksDir, 'dev-1.log')}` }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', tool_call_id: 'bg-1', content: `Tool is running as a background task with task id: ${doneId}` }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'RUNNING', tool_call_id: 'bg-2', content: `Tool is running as a background task with task id: ${killedId}` }),
      JSON.stringify({ step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `Task id "${doneId}" finished with exit code 0` }),
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [
        { id: 'kill-1', name: 'manage_task', args: { Action: 'kill', TaskId: killedId } },
      ] }),
      JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'DONE', tool_call_id: 'kill-1', content: 'Task killed.' }),
    ].join('\n') + '\n');

    const activeTasks = bridge.readBackgroundTasks(bgAgent);
    assert.equal(activeTasks.length, 1, 'Only active background task must be returned');
    assert.equal(activeTasks[0].id, activeId.toLowerCase());
    assert.equal(activeTasks[0].summary, 'Dev server');
    assert.equal(activeTasks[0].isDaemon, true);
    assert.equal(activeTasks[0].source, 'antigravity');
    assert.deepEqual(activeTasks[0].urls, ['http://localhost:5173/', 'http://127.0.0.1:5173/app']);
    assert.ok(activeTasks[0].logTail?.includes('Ready.'));

    const resolved = bridge.resolveBackgroundTaskCommand(bgAgent, activeId);
    assert.equal(resolved?.commandLine, 'npm run dev');
    assert.equal(resolved?.summary, 'Dev server');
  }

  console.log('Antigravity transcript parsing, isolated log binding, resume and ambiguity tests passed.');
} finally { fs.rmSync(root,{recursive:true,force:true}); }

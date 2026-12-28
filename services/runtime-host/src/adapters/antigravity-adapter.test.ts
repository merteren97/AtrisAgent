import nodeAssert from 'node:assert/strict';
import path from 'node:path';
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import { AntigravityAdapter, findAntigravityExecutable, resolveAntigravityExecutionMode } from './antigravity-adapter';
import { MAX_TURN_OUTPUT_CHARS } from './antigravity-stream-transport';
import { configureRuntimeControlPlaneBridge } from '../control-plane';
import { getRuntimeApprovalCapabilities, translatePermissionForRuntime } from '../permission-translator';

async function runTests() {
  console.log('--- Starting Antigravity Adapter Tests ---');
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`[PASS] ${message}`);
      passed += 1;
    } else {
      console.error(`[FAIL] ${message}`);
      failed += 1;
    }
  }

  assert(resolveAntigravityExecutionMode('workspace-write') === 'accept-edits', 'maps Builder write access to Antigravity accept-edits mode');
  assert(resolveAntigravityExecutionMode('read-only') === 'plan', 'maps read-only agent access to Antigravity plan mode');
  const installDiscovery = { platform: 'win32', localAppData: 'C:\\Users\\test\\AppData\\Local', lookup: async () => undefined, isFile: async () => true };
  assert(await findAntigravityExecutable(installDiscovery) === 'C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe', 'finds the standard Windows installation when inherited PATH is stale');
  assert(await findAntigravityExecutable({ ...installDiscovery, lookup: async () => 'D:\\tools\\agy.exe' }) === 'D:\\tools\\agy.exe', 'respects an explicit CLI installation on PATH');
  assert(await findAntigravityExecutable({ ...installDiscovery, localAppData: 'relative' }) === undefined, 'rejects relative installation roots');
  assert(await findAntigravityExecutable({ ...installDiscovery, isFile: async () => false }) === undefined, 'does not report a missing executable as installed');
  assert(await findAntigravityExecutable({ ...installDiscovery, isFile: async () => { throw new Error('denied'); } }) === undefined, 'handles unavailable installation directories without crashing installDiscovery');

  const passiveInvocations: string[][] = [];
  const unsupported = new AntigravityAdapter(undefined, {
    getHelpText: async () => 'Options:\n  --version',
    runCommand: async (_command, args = []) => {
      passiveInvocations.push(args || []);
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
  unsupported.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
  const unsupportedStatus = await unsupported.verifyAuthentication();
  assert(unsupportedStatus === 'error', 'rejects verification when the installed CLI has no structured print mode');
  assert(passiveInvocations.length === 0, 'does not spawn an auth probe when structured print mode is unsupported');
  assert(
    String((unsupported as any).lastVerification?.message).includes('print mode'),
    'returns a clear print-mode compatibility explanation for unsupported verification',
  );

  const supportedInvocations: string[][] = [];
  const supported = new AntigravityAdapter(undefined, {
    getHelpText: async () => 'Options:\n  --print, -p\n  --output-format json\n  --sandbox',
    runCommand: async (_command, args = []) => {
      supportedInvocations.push(args || []);
      return { stdout: '{"model":"gemini-3.7-flash-high","response":"ATRIS_AUTH_OK"}', stderr: '', exitCode: 0 };
    },
  });
  supported.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
  const flow = await supported.beginAuthentication();
  assert(flow.status === 'pending' && Boolean(flow.instructions?.includes('background')), 'prepares existing-session attachment without launching an interactive terminal');
  assert(supportedInvocations.length === 0, 'attachment initiation does not execute an interactive login command');
  assert(await supported.verifyAuthentication() === 'connected', 'accepts authentication confirmed by a successful structured print probe');
  assert(
    JSON.stringify(supportedInvocations) === JSON.stringify([[
      '--print',
      'Reply with exactly ATRIS_AUTH_OK. Do not use tools and do not modify files.',
      '--output-format',
      'json',
      '--sandbox',
    ]]),
    'verification invokes the bounded structured print probe supported by the installed CLI',
  );
  assert((supported as any).lastVerification?.activeModel === 'gemini-3.7-flash-high', 'structured print metadata preserves the active model route');

  // Zero-token auth verification via `agy usage --json` when advertised by CLI help
  const zeroTokenCalls: string[][] = [];
  const zeroTokenAdapter = new AntigravityAdapter(undefined, {
    getHelpText: async () => 'Options:\n  --print, -p\n  --output-format json\n  --sandbox\nAvailable subcommands:\n  models  List available models\n  usage   Show account quota usage\n',
    runCommand: async (_command, args = []) => {
      zeroTokenCalls.push([...args]);
      return {
        stdout: JSON.stringify({
          status: 'SUCCESS',
          num_turns: 0,
          usage: { total_tokens: 0 },
          command: { name: 'usage', data: { groups: [] } },
        }),
        stderr: '',
        exitCode: 0,
      };
    },
  });
  zeroTokenAdapter.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
  assert(await zeroTokenAdapter.verifyAuthentication() === 'connected', 'verifies Antigravity auth with zero-token `agy usage --json`');
  assert(
    JSON.stringify(zeroTokenCalls) === JSON.stringify([['usage', '--json']]),
    'zero-token auth never falls back to a token-burning `--print` LLM prompt',
  );

  const zeroTokenLoggedOut = new AntigravityAdapter(undefined, {
    getHelpText: async () => 'Options:\n  --print, -p\n  --output-format json\n  --sandbox\nAvailable subcommands:\n  usage   Show account quota usage\n',
    runCommand: async () => ({ stdout: '{"error":"Not signed in. Login required."}', stderr: '', exitCode: 1 }),
  });
  zeroTokenLoggedOut.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
  assert(await zeroTokenLoggedOut.verifyAuthentication() === 'login_required', 'classifies unauthenticated `agy usage --json` response as login_required');

  const capabilityProbe = new AntigravityAdapter(undefined, {
    getHelpText: async () => 'Options:\n  --print, -p\n  --output-format stream-json\n  --sandbox\n  --mode\n  --print-timeout',
    runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
  });
  capabilityProbe.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
  const capabilitySnapshot = await capabilityProbe.probeCapabilities();
  assert(capabilitySnapshot.structuredEventStreaming && (capabilityProbe as any).cliOptions.supportsSandbox && (capabilityProbe as any).cliOptions.supportsMode,
    'capability probing uses the injected AGY help output and records supported execution flags');

  async function verifyOutput(stdout: string, exitCode = 0): Promise<string> {
    const adapter = new AntigravityAdapter(undefined, {
      getHelpText: async () => 'Options:\n  --print, -p\n  --output-format json\n  --sandbox',
      runCommand: async () => ({ stdout, stderr: '', exitCode }),
    });
    adapter.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
    return adapter.verifyAuthentication();
  }

  assert(await verifyOutput('{"authenticated":false,"message":"Authenticated account found"}', 1) === 'login_required', 'classifies an authentication failure from a non-zero probe');
  assert(await verifyOutput('connected: false', 1) === 'login_required', 'classifies an explicit disconnected probe');
  assert(await verifyOutput('Session expired. Previously authenticated.', 1) === 'login_required', 'prioritizes expired-session output over positive words');
  assert(await verifyOutput('rate limit exceeded', 1) === 'rate_limited', 'classifies a provider rate limit separately from authentication failure');
  assert(await verifyOutput('Authentication status check completed', 1) === 'error', 'returns error for an ambiguous failed probe');
  assert(await verifyOutput('ATRIS_AUTH_OK') === 'connected', 'treats a successful print probe as a connected CLI session');
  assert(await verifyOutput('') === 'error', 'does not treat an empty successful process as an authenticated session');

  const rejected = new AntigravityAdapter(undefined, {
    getHelpText: async () => 'Options:\n  --print, -p\n  --output-format json\n  --sandbox',
    runCommand: async () => { throw Object.assign(new Error('Authentication required'), { stdout: 'Authentication required' }); },
  });
  rejected.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
  assert(await rejected.verifyAuthentication() === 'login_required', 'classifies a rejected auth probe as login required');

  const modelRows = `
gemini-3.8-flash-high      Gemini 3.8 Flash (High)
gemini-3.8-flash-medium    Gemini 3.8 Flash (Medium)
gemini-3.8-flash-low       Gemini 3.8 Flash (Low)
`;
  let discoveryShouldFail = false;
  const discovery = new AntigravityAdapter(undefined, {
    getHelpText: async () => 'Options:\n  --print, -p\n  --output-format json\n  --sandbox',
    runCommand: async (_command, args = []) => {
      if (discoveryShouldFail) throw Object.assign(new Error('model catalog unavailable'), { stderr: 'temporary AGY failure' });
      assert(args[0] === 'models', 'live model discovery invokes the supported `agy models` command');
      return { stdout: modelRows, stderr: '', exitCode: 0 };
    },
  });
  discovery.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
  const liveFamilies = await (discovery as any).discoverLiveModelFamilies('agy.exe');
  assert(liveFamilies.some((family: any) => family.id === 'gemini-3.8-flash'), 'adapter discovery parses the current Gemini 3.8 table fixture');
  discoveryShouldFail = true;
  const failedFamilies = await (discovery as any).discoverLiveModelFamilies('agy.exe');
  assert(failedFamilies.length === 0 && (discovery as any).liveModelFamilies.length === 0, 'failed model discovery clears the prior live route snapshot');
  let unresolvedRoute = '';
  try {
    await discovery.resolveModelCliRoute('gemini-3.8-flash', 'high');
  } catch (error: any) {
    unresolvedRoute = String(error?.message || error);
  }
  assert(unresolvedRoute.includes('live model catalog is unavailable'), 'stale model routes fail closed after live discovery failure');

  let catalogOutput = modelRows + `
claude-sonnet-4-6          Claude Sonnet 4.6 (Thinking)
claude-opus-4-6-thinking   Claude Opus 4.6 (Thinking)
`;
  let routeHelp = '--print --output-format stream-json --sandbox --mode --model --effort';
  let catalogCalls = 0;
  const spawned: Array<{ args: string[]; child: ChildProcess }> = [];
  const routing = new AntigravityAdapter(undefined, {
    getHelpText: async () => routeHelp,
    runCommand: async (_command, args = []) => {
      nodeAssert.deepEqual(args, ['models'], 'Model preparation only runs the passive catalog command');
      catalogCalls++;
      return { stdout: catalogOutput, stderr: '', exitCode: 0 };
    },
  }, async (_command, args) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
    }) as unknown as ChildProcess;
    spawned.push({ args: [...args], child });
    return child;
  });
  routing.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
  routing.verifyAuthentication = async () => 'connected';
  const routeCases = [
    ['claude-opus-4-6', 'high', 'claude-opus-4-6-thinking'],
    ['claude-sonnet-4-6', 'high', 'claude-sonnet-4-6'],
    ['gemini-3.8-flash', 'low', 'gemini-3.8-flash-low'],
    ['gemini-3.8-flash', 'medium', 'gemini-3.8-flash-medium'],
    ['gemini-3.8-flash', 'high', 'gemini-3.8-flash-high'],
  ] as const;
  for (const [model, reasoning, expected] of routeCases) {
    const prepared = await routing.resolveModelCliRoute(model, reasoning);
    nodeAssert.deepEqual(prepared, { modelRoute: expected, args: ['--model', expected] });
    const session = await routing.spawnAgent({
      model, reasoningLevel: reasoning, missionId: 'fixture-mission', taskId: 'fixture-task',
      prompt: 'Fixture only; no provider is launched.', enableCoordinationMcp: false,
    });
    const { args, child } = spawned[spawned.length - 1];
    try {
      nodeAssert.deepEqual(args.slice(-2), prepared.args, 'Background spawn uses the same route preparation as interactive callers');
      nodeAssert.equal(args.includes('--effort'), false, 'Catalog-encoded reasoning never becomes an effort flag');
      assert(Boolean(session.id), `${model} + ${reasoning} reaches the spawn boundary as ${expected} without --effort`);
    } finally { child.emit('close', 0, null); }
  }
  assert(catalogCalls === 1, 'interactive preparation and background launches reuse the verified live family catalog');
  const beforeRejectedSpawns = spawned.length;
  await nodeAssert.rejects(routing.spawnAgent({ model: 'gemini-3.8-flash-low', reasoningLevel: 'high', missionId: 'fixture', taskId: 'fixture', prompt: 'unused', enableCoordinationMcp: false }), /conflicts with reasoning/);
  await nodeAssert.rejects(routing.resolveModelCliRoute('claude-sonnet-4-6', 'low'), /does not support reasoning/);
  await nodeAssert.rejects(routing.resolveModelCliRoute('missing-model'), /not present in the live model catalog/);
  await nodeAssert.rejects(routing.spawnAgent({ reasoningLevel: 'high', missionId: 'fixture', taskId: 'fixture', prompt: 'unused', enableCoordinationMcp: false }), /does not expose reasoning control/);
  await nodeAssert.rejects(routing.resolveModelCliRoute('antigravity-active-route', 'high'), /does not expose reasoning control/);
  assert(spawned.length === beforeRejectedSpawns, 'contradictory, missing and synthetic-active reasoning selections cannot spawn a process');
  nodeAssert.deepEqual(await routing.resolveModelCliRoute('antigravity-active-route'), { args: [] });
  await routing.spawnAgent({ model: 'antigravity-active-route', missionId: 'fixture', taskId: 'fixture', prompt: 'unused', enableCoordinationMcp: false });
  const activeSpawn = spawned[spawned.length - 1];
  try {
    assert(!activeSpawn.args.includes('--model') && !activeSpawn.args.includes('--effort'), 'the synthetic active route launches without fabricated model or effort flags');
  } finally { activeSpawn.child.emit('close', 0, null); }

  routeHelp = '--print --output-format stream-json --sandbox --mode --model';
  const discoveredModels = await routing.discoverModels('fixture-profile');
  const opus = discoveredModels.find(model => model.runtimeModelId === 'claude-opus-4-6');
  assert(opus?.supportedReasoning[0] === 'high' && opus.defaultReasoning === 'high', 'route-based reasoning remains available without a global --effort capability');
  assert(discoveredModels.find(model => model.runtimeModelId === 'antigravity-active-route')?.supportedReasoning.length === 0, 'live-catalog active route does not advertise unsupported reasoning');
  catalogOutput = '';
  const fallbackModels = await routing.discoverModels('fixture-profile');
  assert(fallbackModels.find(model => model.runtimeModelId === 'antigravity-active-route')?.supportedReasoning.length === 0, 'fallback active route does not advertise unsupported reasoning');
  await routing.shutdown();

  const noisyProbe = new AntigravityAdapter(undefined, {
    getHelpText: async () => 'Options:\n  --print, -p\n  --output-format json\n  --sandbox',
    runCommand: async () => {
      throw Object.assign(new Error('AGY probe failed'), {
        stderr: 'authorization: Bearer secret-token\n' + 'x'.repeat(5_000),
      });
    },
  });
  noisyProbe.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
  assert(await noisyProbe.verifyAuthentication() === 'error', 'bounded authentication diagnostics classify a failed provider probe');
  const noisyMessage = String((noisyProbe as any).lastVerification?.message || '');
  assert(noisyMessage.length <= 1_500 && !noisyMessage.includes('secret-token'), 'authentication diagnostics are bounded and redact bearer credentials');

  const streamBus = new LocalEventBus();
  const streamEvents: AgentEvent[] = [];
  streamBus.on('*', (event) => { streamEvents.push(event); });
  const streamAdapter = new AntigravityAdapter(streamBus);
  (streamAdapter as any).sessionContext.set('stream-1', { missionId: 'm-stream', taskId: 't-stream' });
  (streamAdapter as any).handleStreamLine('stream-1', JSON.stringify({
    event: 'step_update',
    step_update: {
      step_index: 1,
      step_type: 'planner_response',
      thinking_delta: 'Let me inspect the options',
      text_delta: 'I have a quick question.',
      tool_info: {
        name: 'ask_question',
        args: { questions: JSON.stringify([{ question: 'Proceed?', options: ['Yes', 'No'] }]) },
      },
    },
  }));
  const thoughtEv = streamEvents.find((e) => e.type === 'agent_thought') as any;
  const toolEv = streamEvents.find((e) => e.type === 'agent_tool_call') as any;
  const textEv = streamEvents.find((e) => e.type === 'text_delta') as any;
  assert(thoughtEv?.thought === 'Let me inspect the options', 'handleStreamLine emits agent_thought for thinking_delta');
  assert(toolEv?.toolName === 'ask_question' && Array.isArray(toolEv?.args?.questions), 'handleStreamLine emits agent_tool_call with unwrapped args');
  assert(textEv?.content === 'I have a quick question.', 'planner_response text_delta is emitted as text_delta rather than swallowed as a thought');

  // Multi-chunk text_delta accumulation + tool_call_completed + subagent soft-terminal guard
  {
    const bus2 = new LocalEventBus();
    const events2: AgentEvent[] = [];
    bus2.on('*', (event) => { events2.push(event); });
    const adapter2 = new AntigravityAdapter(bus2);
    (adapter2 as any).sessionContext.set('stream-2', { missionId: 'm-2', taskId: 't-2' });
    const fakeChild = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as unknown as ChildProcess;
    (adapter2 as any).activeProcesses.set('stream-2', fakeChild);

    (adapter2 as any).handleStreamLine('stream-2', JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        step_type: 'subagent',
        state: 'DONE',
        tool_name: 'invoke_subagent',
        args: { Role: 'Researcher' },
        output: '{"conversation_id":"11111111-1111-4111-8111-111111111111"}',
      },
    }));
    const toolDoneEv = events2.find((e) => e.type === 'tool_call_completed') as any;
    assert(toolDoneEv?.toolName === 'invoke_subagent' && toolDoneEv?.success === true, 'handleStreamLine emits tool_call_completed when step state is DONE');

    // Intermediate agent_response while subagent is active must NOT arm softTerminalTimers
    (adapter2 as any).handleStreamLine('stream-2', JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 2, step_type: 'agent_response', state: 'DONE', text_delta: 'Tamamlandıklarında olar' },
    }));
    assert((adapter2 as any).softTerminalTimers.has('stream-2') === false, 'does not arm 2.5s soft-terminal timer while subagent is active');

    (adapter2 as any).handleStreamLine('stream-2', JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 3, step_type: 'agent_response', state: 'DONE', text_delta: 'ak derleyip güncelleyeceğim.' },
    }));
    (adapter2 as any).handleStreamLine('stream-2', JSON.stringify({
      event: 'result',
      result: { status: 'SUCCESS' },
    }));
    const pendingOutcome = (adapter2 as any).pendingTerminalBySession.get('stream-2');
    assert(
      pendingOutcome?.kind === 'completed' && pendingOutcome?.result === 'Tamamlandıklarında olarak derleyip güncelleyeceğim.',
      'accumulates multi-chunk text_delta instead of overwriting with the trailing chunk',
    );
    (adapter2 as any).cleanupSessionState('stream-2');
  }

  // Whitespace-variant result deduplication + unclosed atris-plan-update / empty-state tool soft-terminal guards
  {
    const bus3 = new LocalEventBus();
    const events3: AgentEvent[] = [];
    bus3.on('*', (event) => { events3.push(event); });
    const adapter3 = new AntigravityAdapter(bus3);
    (adapter3 as any).sessionContext.set('stream-3', { missionId: 'm-3', taskId: 't-3' });
    const fakeChild3 = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as unknown as ChildProcess;
    (adapter3 as any).activeProcesses.set('stream-3', fakeChild3);

    // Tool step with RUNNING state must be treated as pending and block softTerminalTimers
    (adapter3 as any).handleStreamLine('stream-3', JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, step_type: 'tool_call', state: 'RUNNING', tool_name: 'read_file', args: { path: 'a.ts' } },
    }));
    (adapter3 as any).handleStreamLine('stream-3', JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 2, step_type: 'agent_response', state: 'DONE', text_delta: 'Checking file.' },
    }));
    assert((adapter3 as any).softTerminalTimers.has('stream-3') === false, 'does not arm soft-terminal timer while a RUNNING tool call is pending');

    // Complete the tool call
    (adapter3 as any).handleStreamLine('stream-3', JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, step_type: 'tool_call', state: 'DONE', tool_name: 'read_file', output: 'ok' },
    }));

    // Unclosed atris-plan-update fence must NOT arm softTerminalTimers
    (adapter3 as any).handleStreamLine('stream-3', JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        step_type: 'agent_response',
        state: 'DONE',
        text_delta: '\n```atris-plan-update\n{"items":[{"id":"1"}]}\n',
      },
    }));
    assert((adapter3 as any).softTerminalTimers.has('stream-3') === false, 'does not arm soft-terminal timer when atris-plan-update fence is unclosed');

    // Close the fence
    (adapter3 as any).handleStreamLine('stream-3', JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 4, step_type: 'agent_response', state: 'DONE', text_delta: '```' },
    }));
    const textDeltasBeforeResult = events3.filter((e) => e.type === 'text_delta').length;

    // Result event with slightly whitespace-variant content must NOT emit a duplicate text_delta
    (adapter3 as any).handleStreamLine('stream-3', JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'Checking file.  \r\n```atris-plan-update\n{"items":[{"id":"1"}]}\n```  ',
      },
    }));
    const textDeltasAfterResult = events3.filter((e) => e.type === 'text_delta').length;
    assert(
      textDeltasAfterResult === textDeltasBeforeResult,
      'result event with whitespace-variant content does not emit duplicate text_delta on top of accumulated',
    );
    (adapter3 as any).cleanupSessionState('stream-3');
  }

  // Inner code fence inside unclosed atris-plan-update + result with new trailing prose
  {
    const bus4 = new LocalEventBus();
    const events4: AgentEvent[] = [];
    bus4.on('*', (event) => { events4.push(event); });
    const adapter4 = new AntigravityAdapter(bus4);
    (adapter4 as any).sessionContext.set('stream-4', { missionId: 'm-4', taskId: 't-4' });
    const fakeChild4 = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as unknown as ChildProcess;
    (adapter4 as any).activeProcesses.set('stream-4', fakeChild4);

    // Unclosed atris-plan-update containing an inner ```csharp fence must NOT arm softTerminalTimers
    (adapter4 as any).handleStreamLine('stream-4', JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        step_type: 'agent_response',
        state: 'DONE',
        text_delta: '```atris-plan-update\n{"path":"plan.md","content":"```csharp\nvar x = 1;\n```\n',
      },
    }));
    assert(
      (adapter4 as any).softTerminalTimers.has('stream-4') === false,
      'does not arm soft-terminal timer when unclosed atris-plan-update contains an inner markdown fence',
    );

    // Close the JSON and outer fence cleanly
    (adapter4 as any).handleStreamLine('stream-4', JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        step_type: 'agent_response',
        state: 'DONE',
        text_delta: '"}\n```',
      },
    }));

    // Result event with the same atris-plan-update block PLUS new trailing prose must NOT suppress the new prose
    const deltasBefore = events4.filter((e) => e.type === 'text_delta').length;
    (adapter4 as any).handleStreamLine('stream-4', JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: '```atris-plan-update\n{"path":"plan.md","content":"```csharp\nvar x = 1;\n```\n"}\n```\nApplied the C# snippet.',
      },
    }));
    const deltasAfter = events4.filter((e) => e.type === 'text_delta');
    assert(
      deltasAfter.length > deltasBefore && deltasAfter[deltasAfter.length - 1]?.content?.includes('Applied the C# snippet.'),
      'result event with new trailing prose outside matched atris-plan-update block is not suppressed',
    );
    (adapter4 as any).cleanupSessionState('stream-4');
  }

  // SEC-01: Read-only and unknown roles cannot escalate via accessMode: 'workspace-write',
  // while builder defaults to accept-edits and planning_only preserves explicit server write grant.
  {
    const spawnedModes: Array<{ role?: string; mode?: string }> = [];
    const secAdapter = new AntigravityAdapter(
      new LocalEventBus(),
      {
        getHelpText: async () => '--print --output-format stream-json --sandbox --mode --model',
        runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      } as any,
      (async (_cmd: string, args: string[]) => {
        const modeIdx = args.indexOf('--mode');
        spawnedModes.push({ mode: modeIdx >= 0 ? args[modeIdx + 1] : undefined });
        const child = new EventEmitter() as any;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        child.exitCode = null;
        setTimeout(() => child.emit('close', 0, null), 10);
        return child as unknown as ChildProcess;
      }) as any,
    );
    secAdapter.discoverInstallation = async () => ({ installed: true, path: 'agy', version: '1.1.12' });
    (secAdapter as any).resolveRequestedModelRoute = async () => ({ modelRoute: 'agy-default', args: [] });

    await secAdapter.spawnAgent({
      missionId: 'm-sec', taskId: 't-sec-1', prompt: 'Review',
      role: 'reviewer', accessMode: 'workspace-write', enableCoordinationMcp: false,
    });
    await secAdapter.spawnAgent({
      missionId: 'm-sec', taskId: 't-sec-2', prompt: 'Unknown',
      role: 'unknown-role', accessMode: 'workspace-write', enableCoordinationMcp: false,
    });
    await secAdapter.spawnAgent({
      missionId: 'm-sec', taskId: 't-sec-3', prompt: 'Build',
      role: 'builder', enableCoordinationMcp: false,
    });
    await secAdapter.spawnAgent({
      missionId: 'm-sec', taskId: 't-sec-4', prompt: 'Plan',
      role: 'researcher', accessMode: 'workspace-write',
      planningScope: { workspaceId: 'w', planId: 'p', mode: 'planning_only' },
      enableCoordinationMcp: false,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert(spawnedModes[0]?.mode === 'plan', 'reviewer with workspace-write is clamped to Antigravity plan mode');
    assert(spawnedModes[1]?.mode === 'plan', 'unknown role with workspace-write is clamped to Antigravity plan mode');
    assert(spawnedModes[2]?.mode === 'accept-edits', 'builder defaults to Antigravity accept-edits mode');
    assert(spawnedModes[3]?.mode === 'accept-edits', 'planning_only explicit grant preserves accept-edits mode for planning chat');
  }

  // Phase P1B: capability-probed auto_safe, full_access clamping, and honest approvalCapabilities
  {
    assert(
      getRuntimeApprovalCapabilities('antigravity').supportsDecision === false
        && new AntigravityAdapter().getAdapterCapabilities().interactiveApproval === false,
      'Antigravity honestly reports approvalCapabilities.supportsDecision === false',
    );
    const winSupervised = translatePermissionForRuntime({
      runtimeType: 'antigravity',
      role: 'builder',
      permissionMode: 'supervised',
      platform: 'win32',
    });
    assert(
      winSupervised.effectivePolicy.enforcement === 'limited'
        && winSupervised.effectivePolicy.limitations.includes('win32_sandbox_isolation_unverified'),
      'Antigravity reports Windows sandbox isolation limitations in supervised mode',
    );

    const spawnedFlags: string[][] = [];
    let probeHelp = '--print --output-format stream-json --sandbox --mode --model';
    const p1bAdapter = new AntigravityAdapter(
      new LocalEventBus(),
      {
        getHelpText: async () => probeHelp,
        runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      } as any,
      (async (_cmd: string, args: string[]) => {
        spawnedFlags.push(args);
        const child = new EventEmitter() as any;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        child.exitCode = null;
        setTimeout(() => child.emit('close', 0, null), 10);
        return child as unknown as ChildProcess;
      }) as any,
    );
    p1bAdapter.discoverInstallation = async () => ({ installed: true, path: 'agy', version: '1.1.12' });
    (p1bAdapter as any).resolveRequestedModelRoute = async () => ({ modelRoute: 'agy-default', args: [] });

    await p1bAdapter.spawnAgent({
      missionId: 'm-p1b', taskId: 't-1', prompt: 'Auto without probe',
      role: 'builder', permissionMode: 'auto_safe', enableCoordinationMcp: false,
    });
    await p1bAdapter.spawnAgent({
      missionId: 'm-p1b', taskId: 't-2', prompt: 'Full without confirmation',
      role: 'builder', permissionMode: 'full_access', enableCoordinationMcp: false,
    });
    probeHelp = '--print --output-format stream-json --sandbox --mode auto --dangerously-skip-permissions --model';
    await p1bAdapter.spawnAgent({
      missionId: 'm-p1b', taskId: 't-3', prompt: 'Auto with probe',
      role: 'builder', permissionMode: 'auto_safe', enableCoordinationMcp: false,
    });
    await p1bAdapter.spawnAgent({
      missionId: 'm-p1b', taskId: 't-4', prompt: 'Read-only full_access clamped',
      role: 'reviewer', permissionMode: 'full_access', enableCoordinationMcp: false,
    });
    await p1bAdapter.spawnAgent({
      missionId: 'm-p1b', taskId: 't-5', prompt: 'Self-validated confirmation without expectedFullAccessScope',
      sessionId: 'agy-full-neg',
      role: 'builder', permissionMode: 'full_access', policyRevision: 1, enableCoordinationMcp: false,
      fullAccessConfirmation: {
        confirmed: true, userId: 'u-1', workspaceId: 'ws-1', sessionId: 'agy-full-neg',
        runtimeType: 'antigravity', policyRevision: 1, scope: 'manual', confirmedAt: '2026-12-16T00:00:00Z',
      },
    });
    await p1bAdapter.spawnAgent({
      missionId: 'm-p1b', taskId: 't-6', prompt: 'Valid expectedFullAccessScope + fullAccessConfirmation',
      sessionId: 'agy-full-pos',
      role: 'builder', permissionMode: 'full_access', policyRevision: 1, enableCoordinationMcp: false,
      expectedFullAccessScope: {
        userId: 'u-1', workspaceId: 'ws-1', sessionId: 'agy-full-pos',
        runtimeType: 'antigravity', policyRevision: 1, scope: 'manual',
      },
      fullAccessConfirmation: {
        confirmed: true, userId: 'u-1', workspaceId: 'ws-1', sessionId: 'agy-full-pos',
        runtimeType: 'antigravity', policyRevision: 1, scope: 'manual', confirmedAt: '2026-12-16T00:00:00Z',
      },
    });
    await new Promise((r) => setTimeout(r, 40));

    assert(spawnedFlags[0][spawnedFlags[0].indexOf('--mode') + 1] === 'accept-edits', 'auto_safe without supportsAutoMode falls back to accept-edits');
    assert(!spawnedFlags[1].includes('--dangerously-skip-permissions'), 'unconfirmed full_access never emits --dangerously-skip-permissions');
    assert(spawnedFlags[2][spawnedFlags[2].indexOf('--mode') + 1] === 'auto', 'auto_safe with probed --mode auto emits --mode auto');
    assert(spawnedFlags[3][spawnedFlags[3].indexOf('--mode') + 1] === 'plan', 'reviewer stays clamped to --mode plan even when full_access is requested');
    assert(!spawnedFlags[4].includes('--dangerously-skip-permissions') && spawnedFlags[4][spawnedFlags[4].indexOf('--mode') + 1] === 'accept-edits', 'Antigravity full_access without expectedFullAccessScope clamps to accept-edits');
    assert(spawnedFlags[5].includes('--dangerously-skip-permissions'), 'Antigravity full_access with matching expectedFullAccessScope emits --dangerously-skip-permissions');

    // Trusted workspace session settings (--settings)
    probeHelp = '--print --output-format stream-json --sandbox --mode auto --settings --model';
    await p1bAdapter.probeCapabilities();
    assert(p1bAdapter.supportsSettingsFlag(), 'Antigravity probeCapabilities detects --settings');
    await p1bAdapter.spawnAgent({
      missionId: 'm-p1b', taskId: 't-7', prompt: 'Trusted workspace run',
      role: 'builder', permissionMode: 'auto_safe', enableCoordinationMcp: false,
      trustedDirs: [process.cwd()],
    });
    await new Promise((r) => setTimeout(r, 20));
    const settingsIdx = spawnedFlags[6].indexOf('--settings');
    assert(settingsIdx >= 0, 'Antigravity passes --settings when trustedDirs and --settings capability are present');
    const settingsPayload = JSON.parse(spawnedFlags[6][settingsIdx + 1]);
    assert(Array.isArray(settingsPayload.trustedWorkspaces) && settingsPayload.trustedWorkspaces.includes(path.resolve(process.cwd())), 'Antigravity --settings includes resolved trusted workspace');
  }

  // Phase P6: Persistent NDJSON transport, per-profile probe, getSessionTransport, reuse isolation, and print fallback
  {
    const busP6 = new LocalEventBus();
    const eventsP6: AgentEvent[] = [];
    busP6.on('*', (event) => { eventsP6.push(event); });

    let helpTextP6 = '--print --input-format stream-json --output-format stream-json --sandbox --mode auto --model';
    let failPersistentStartup = false;
    const spawnedP6: Array<{ args: string[]; child: any; turnsReceived: any[] }> = [];

    const p6Adapter = new AntigravityAdapter(
      busP6,
      {
        getHelpText: async () => helpTextP6,
        runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      } as any,
      (async (_cmd: string, args: string[]) => {
        if (args.includes('--input-format') && failPersistentStartup) {
          throw new Error('simulated --input-format startup failure');
        }
        const child = new EventEmitter() as any;
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.exitCode = null;
        child.signalCode = null;
        child.killed = false;
        child.kill = () => {
          child.killed = true;
          child.exitCode = 0;
          queueMicrotask(() => child.emit('close', 0, null));
          return true;
        };
        const turnsReceived: any[] = [];
        spawnedP6.push({ args: [...args], child, turnsReceived });

        if (args.includes('--input-format')) {
          queueMicrotask(() => {
            child.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: `agy-conv-${spawnedP6.length}` })}\n`);
          });
          let stdinBuf = '';
          child.stdin.on('data', (chunk: Buffer) => {
            stdinBuf += chunk.toString('utf8');
            const lines = stdinBuf.split(/\r?\n/);
            stdinBuf = lines.pop() || '';
            for (const line of lines) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line);
              turnsReceived.push(msg);
              const n = turnsReceived.length;
              setTimeout(() => {
                child.stdout.write(`${JSON.stringify({
                  event: 'step_update',
                  step_update: { step_index: n, step_type: 'agent_response', state: 'DONE', text_delta: `turn-${n}:${msg.message.content}` },
                })}\n`);
                child.stdout.write(`${JSON.stringify({
                  event: 'result',
                  result: { status: 'SUCCESS', conversation_id: `agy-conv-${spawnedP6.length}`, response: `turn-${n}:${msg.message.content}` },
                })}\n`);
              }, 10);
            }
          });
        } else {
          setTimeout(() => {
            child.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'print-fallback-ok' } })}\n`);
            child.exitCode = 0;
            child.emit('close', 0, null);
          }, 10);
        }
        return child as unknown as ChildProcess;
      }) as any,
    );
    p6Adapter.discoverInstallation = async () => ({ installed: true, path: 'agy.exe', version: '1.2.0' });
    (p6Adapter as any).resolveRequestedModelRoute = async (model: string) => (
      model === 'antigravity-active-route' ? { args: [] } : { modelRoute: 'gemini-3.8-flash-high', args: ['--model', 'gemini-3.8-flash-high'] }
    );

    const caps = await p6Adapter.probeCapabilities('prof-persistent');
    assert(caps.structuredEventStreaming === true && p6Adapter.hasPersistentStreamJsonSupport('prof-persistent') === true, 'probes --input-format + stream-json per profile');
    assert(p6Adapter.getAdapterCapabilities().reuseWhileAlive === true, 'advertises reuseWhileAlive when persistent stream-json is probed');

    const persistentSession1 = await p6Adapter.spawnAgent({
      sessionId: 'agy-p6-1',
      missionId: 'm-p6',
      taskId: 't-p6-1',
      role: 'builder',
      profileId: 'prof-persistent',
      permissionMode: 'supervised',
      model: 'gemini-3.8-flash',
      reasoningLevel: 'high',
      prompt: 'First persistent turn',
      cwd: process.cwd(),
      preserveProviderSession: true,
      preferPersistentTransport: true,
      enableCoordinationMcp: false,
    });
    assert(p6Adapter.getSessionTransport(persistentSession1.id) === 'persistent-jsonl', 'getSessionTransport returns persistent-jsonl while persistent turn is active');
    assert(spawnedP6[0].args.includes('--input-format') && spawnedP6[0].args.includes('stream-json') && !spawnedP6[0].args.includes('--effort'), 'persistent spawn uses stream-json without --effort');
    await new Promise((r) => setTimeout(r, 50));
    assert(p6Adapter.getSessionTransport(persistentSession1.id) === undefined, 'getSessionTransport returns undefined after persistent turn completes');

    const expectedFp = translatePermissionForRuntime({
      runtimeType: 'antigravity',
      transport: 'persistent-jsonl',
      role: 'builder',
      permissionMode: 'supervised',
      cwd: process.cwd(),
      capabilities: {
        supportsAutoMode: true,
        supportsDangerouslySkipPermissions: false,
        nativeSubAgent: true,
      },
      enableCoordinationMcp: false,
    }).policyFingerprint;
    assert(await p6Adapter.probeProviderSession('agy-conv-1', { profileId: 'prof-persistent', cwd: process.cwd(), policyFingerprint: expectedFp, model: 'gemini-3.8-flash-high', role: 'builder', missionId: 'm-p6', controlPlaneEnabled: false }) === true, 'probeProviderSession verifies matching live persistent transport');
    assert(await p6Adapter.probeProviderSession('agy-conv-1', { profileId: 'prof-persistent', cwd: process.cwd(), policyFingerprint: expectedFp }) === false, 'probeProviderSession rejects incomplete context missing controlPlaneKey');
    assert(await p6Adapter.probeProviderSession('agy-conv-1', { profileId: 'other-profile', cwd: process.cwd(), policyFingerprint: expectedFp, model: 'gemini-3.8-flash-high', role: 'builder', missionId: 'm-p6', controlPlaneEnabled: false }) === false, 'probeProviderSession rejects mismatched profileId');
    assert(await p6Adapter.probeProviderSession('agy-conv-1', { profileId: 'prof-persistent', cwd: process.cwd(), policyFingerprint: 'other-fp', model: 'gemini-3.8-flash-high', role: 'builder', missionId: 'm-p6', controlPlaneEnabled: false }) === false, 'probeProviderSession rejects mismatched policyFingerprint');
    assert(await p6Adapter.probeProviderSession('agy-conv-1', { profileId: 'prof-persistent', cwd: process.cwd(), policyFingerprint: expectedFp, model: 'gemini-3.8-flash-low', role: 'builder', missionId: 'm-p6', controlPlaneEnabled: false }) === false, 'probeProviderSession rejects mismatched model');
    assert(await p6Adapter.probeProviderSession('agy-conv-1', { profileId: 'prof-persistent', cwd: process.cwd(), policyFingerprint: expectedFp, model: 'gemini-3.8-flash-high', role: 'reviewer', missionId: 'm-p6', controlPlaneEnabled: false }) === false, 'probeProviderSession rejects mismatched role');
    assert(await p6Adapter.probeProviderSession('agy-conv-1', { profileId: 'prof-persistent', cwd: process.cwd(), policyFingerprint: expectedFp, model: 'gemini-3.8-flash-high', role: 'builder', missionId: 'm-other', controlPlaneEnabled: false }) === false, 'probeProviderSession rejects mismatched missionId');

    // Continuation turn with matching context reuses live transport without respawning
    const persistentSession2 = await p6Adapter.spawnAgent({
      sessionId: 'agy-p6-2',
      missionId: 'm-p6',
      taskId: 't-p6-2',
      role: 'builder',
      profileId: 'prof-persistent',
      permissionMode: 'supervised',
      model: 'gemini-3.8-flash',
      reasoningLevel: 'high',
      providerSessionId: 'agy-conv-1',
      prompt: 'Second persistent turn',
      cwd: process.cwd(),
      preserveProviderSession: true,
      enableCoordinationMcp: false,
    });
    assert(spawnedP6.length === 1, 'continuation turn reuses live persistent transport without respawning');
    assert(p6Adapter.getSessionTransport(persistentSession2.id) === 'persistent-jsonl', 'getSessionTransport returns persistent-jsonl for reused continuation turn');
    await new Promise((r) => setTimeout(r, 50));
    assert(spawnedP6[0].turnsReceived.length === 2, 'live transport received both turns on stdin');

    // Mismatched policyFingerprint allocates a fresh persistent transport instead of reusing
    const persistentSession3 = await p6Adapter.spawnAgent({
      sessionId: 'agy-p6-3',
      missionId: 'm-p6',
      taskId: 't-p6-3',
      role: 'builder',
      profileId: 'prof-persistent',
      permissionMode: 'auto_safe',
      model: 'gemini-3.8-flash',
      reasoningLevel: 'high',
      providerSessionId: 'agy-conv-1',
      prompt: 'Different policy turn',
      cwd: process.cwd(),
      preserveProviderSession: false,
      preferPersistentTransport: true,
      enableCoordinationMcp: false,
    });
    assert(spawnedP6.length === 2, 'mismatched policyFingerprint never reuses prior persistent transport');
    await new Promise((r) => setTimeout(r, 50));
    assert(eventsP6.some((e) => e.type === 'task_completed' && e.agentInstanceId === persistentSession3.id), 'non-preserved persistent turn completes cleanly');

    // Fallback 1: preferPersistentTransport when CLI lacks --input-format falls back to print mode
    helpTextP6 = '--print --output-format stream-json --sandbox --mode --model';
    const fallbackUnprobed = await p6Adapter.spawnAgent({
      sessionId: 'agy-p6-fb-1',
      missionId: 'm-p6',
      taskId: 't-p6-fb-1',
      role: 'builder',
      profileId: 'prof-legacy',
      prompt: 'Legacy CLI fallback',
      preferPersistentTransport: true,
      enableCoordinationMcp: false,
    });
    assert(p6Adapter.getSessionTransport(fallbackUnprobed.id) === 'print', 'falls back to print transport when CLI help lacks --input-format');
    await new Promise((r) => setTimeout(r, 50));

    // Fallback 2: pre-session persistent startup failure falls back cleanly to print mode
    helpTextP6 = '--print --input-format stream-json --output-format stream-json --sandbox --mode --model';
    failPersistentStartup = true;
    const fallbackStartup = await p6Adapter.spawnAgent({
      sessionId: 'agy-p6-fb-2',
      missionId: 'm-p6',
      taskId: 't-p6-fb-2',
      role: 'builder',
      profileId: 'prof-persistent',
      prompt: 'Startup failure fallback',
      preferPersistentTransport: true,
      enableCoordinationMcp: false,
    });
    assert(p6Adapter.getSessionTransport(fallbackStartup.id) === 'print', 'falls back to print transport when persistent startup fails pre-session');
    await new Promise((r) => setTimeout(r, 50));
    assert(eventsP6.some((e) => e.type === 'task_completed' && e.agentInstanceId === fallbackStartup.id && e.result === 'print-fallback-ok'), 'fallback print turn completes normally');

    await p6Adapter.shutdown();
  }

  // P0-02: Identical filesystem and policy contexts with different mission grants NEVER share a persistent Antigravity transport,
  // and mismatched reuse revokes the previous grant and terminates the old transport cleanly before spawning fresh.
  {
    const activeGrants = new Map<string, { missionId: string; taskId: string; role: string }>();
    const revokedAgents: string[] = [];
    let grantSeq = 0;
    configureRuntimeControlPlaneBridge({
      endpoint: 'http://127.0.0.1:0/mcp',
      bridgeScriptPath: path.join(process.cwd(), 'mock-agy-bridge.js'),
      issueGrant: ({ agentInstanceId, missionId, taskId, role }) => {
        grantSeq += 1;
        activeGrants.set(agentInstanceId, { missionId, taskId, role: String(role) });
        return { token: `agy-cp-tok-${grantSeq}`, expiresAt: new Date(Date.now() + 60_000).toISOString() };
      },
      revokeAgent: (agentInstanceId) => {
        revokedAgents.push(agentInstanceId);
        activeGrants.delete(agentInstanceId);
      },
    });
    try {
      const busP0 = new LocalEventBus();
      const eventsP0: AgentEvent[] = [];
      busP0.on('*', (e) => { eventsP0.push(e); });
      const childrenP0: Array<{ args: string[]; env: Record<string, string | undefined>; child: any; killed: boolean }> = [];
      const p0Adapter = new AntigravityAdapter(
        busP0,
        {
          getHelpText: async () => '--print --input-format stream-json --output-format stream-json --sandbox --mode auto --model',
          runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
        } as any,
        (async (_cmd: string, args: string[], spawnOpts: any) => {
          const child = new EventEmitter() as any;
          child.stdin = new PassThrough();
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.exitCode = null;
          child.signalCode = null;
          child.killed = false;
          const record = { args: [...args], env: { ...(spawnOpts?.env || {}) }, child, killed: false };
          child.kill = () => {
            child.killed = true;
            record.killed = true;
            child.exitCode = 0;
            queueMicrotask(() => child.emit('close', 0, null));
            return true;
          };
          childrenP0.push(record);
          const idx = childrenP0.length;
          queueMicrotask(() => {
            child.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: `agy-p0-conv-${idx}` })}\n`);
          });
          let stdinBuf = '';
          child.stdin.on('data', (chunk: Buffer) => {
            stdinBuf += chunk.toString('utf8');
            const lines = stdinBuf.split(/\r?\n/);
            stdinBuf = lines.pop() || '';
            for (const line of lines) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line);
              setTimeout(() => {
                child.stdout.write(`${JSON.stringify({
                  event: 'result',
                  result: { status: 'SUCCESS', conversation_id: `agy-p0-conv-${idx}`, response: `ok-${idx}:${msg.message.content}` },
                })}\n`);
              }, 10);
            }
          });
          return child as unknown as ChildProcess;
        }) as any,
      );
      p0Adapter.discoverInstallation = async () => ({ installed: true, path: 'agy.exe', version: '1.2.0' });
      (p0Adapter as any).resolveRequestedModelRoute = async () => ({ modelRoute: 'gemini-3.8-flash-high', args: ['--model', 'gemini-3.8-flash-high'] });

      const s1 = await p0Adapter.spawnAgent({
        sessionId: 'agy-p0-1',
        missionId: 'mission-alpha',
        taskId: 'task-1',
        role: 'builder',
        profileId: 'prof-p0',
        permissionMode: 'supervised',
        model: 'gemini-3.8-flash',
        reasoningLevel: 'high',
        prompt: 'Mission alpha turn',
        cwd: process.cwd(),
        preserveProviderSession: true,
        preferPersistentTransport: true,
        enableCoordinationMcp: true,
      });
      await new Promise((r) => setTimeout(r, 50));
      assert(s1.runtimeSessionId === 'agy-p0-conv-1', 'first mission persistent session initialized');
      assert(activeGrants.has('agy-p0-1'), 'first mission grant is active');

      // Second spawn with identical filesystem/policy/profile/model/role/providerSessionId but DIFFERENT mission grant
      const s2 = await p0Adapter.spawnAgent({
        sessionId: 'agy-p0-2',
        missionId: 'mission-beta',
        taskId: 'task-2',
        role: 'builder',
        profileId: 'prof-p0',
        permissionMode: 'supervised',
        model: 'gemini-3.8-flash',
        reasoningLevel: 'high',
        providerSessionId: 'agy-p0-conv-1',
        prompt: 'Mission beta turn',
        cwd: process.cwd(),
        preserveProviderSession: false,
        preferPersistentTransport: true,
        enableCoordinationMcp: true,
      });
      await new Promise((r) => setTimeout(r, 50));

      assert(childrenP0.length === 2, 'different mission grant MUST spawn a fresh persistent Antigravity transport');
      assert(s2.runtimeSessionId === 'agy-p0-conv-2', 'fresh persistent session has new providerSessionId');
      assert(childrenP0[0].killed === true || childrenP0[0].child.exitCode !== null, 'old persistent transport terminated before spawning fresh');
      assert(revokedAgents.includes('agy-p0-1'), 'previous mission grant revoked when mission/controlPlaneKey changed');
      assert(revokedAgents.includes('agy-p0-2'), 'non-preserved second mission grant revoked on finish');
      assert(activeGrants.size === 0, 'all grants revoked cleanly');
      assert(childrenP0[0].env.ATRIS_CONTROL_PLANE_TOKEN !== childrenP0[1].env.ATRIS_CONTROL_PLANE_TOKEN, 'fresh transport received a distinct control-plane token');

      // P2-01: AntigravityAdapter recordSessionOutput caps aggregate output at MAX_TURN_OUTPUT_CHARS after redaction
      (p0Adapter as any).sessionContext.set('cap-sess', { missionId: 'm-cap', taskId: 't-cap' });
      const chunk256 = 'B'.repeat(256 * 1024);
      (p0Adapter as any).recordSessionOutput('cap-sess', chunk256, true);
      (p0Adapter as any).recordSessionOutput('cap-sess', chunk256, true);
      (p0Adapter as any).recordSessionOutput('cap-sess', 'Authorization: Bearer secret_at_cap\n' + chunk256, true);
      const capped = (p0Adapter as any).accumulatedOutputBySession.get('cap-sess') as string;
      assert(capped.length === MAX_TURN_OUTPUT_CHARS && !capped.includes('secret_at_cap'), 'recordSessionOutput enforces MAX_TURN_OUTPUT_CHARS cap after redaction');
      (p0Adapter as any).cleanupSessionState('cap-sess');

      await p0Adapter.shutdown();
    } finally {
      configureRuntimeControlPlaneBridge(undefined);
    }
  }

  // Regression tests: tool-step content exclusion, no placeholder on empty result, malformed doesn't reset soft-terminal timer,
  // supportsInputStreamJson requires same-line match.
  {
    const regBus = new LocalEventBus();
    const regEvents: AgentEvent[] = [];
    regBus.on('*', (e) => { regEvents.push(e); });
    const regAdapter = new AntigravityAdapter(regBus, {
      getHelpText: async () => '--input-format json\n--output-format stream-json\n--sandbox\n--mode\n',
      runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    });
    regAdapter.discoverInstallation = async () => ({ installed: true, path: 'agy.exe' });
    await regAdapter.probeCapabilities('prof-mismatch');
    assert(regAdapter.hasPersistentStreamJsonSupport('prof-mismatch') === false, 'supportsInputStreamJson requires stream-json on --input-format line');

    (regAdapter as any).sessionContext.set('agy-reg', { missionId: 'm-reg', taskId: 't-reg' });
    const fakeChild = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as unknown as ChildProcess;
    (regAdapter as any).activeProcesses.set('agy-reg', fakeChild);

    // Tool-step content must NOT be emitted as text_delta or accumulated
    (regAdapter as any).handleStreamLine('agy-reg', JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, step_type: 'tool_call', state: 'DONE', tool_name: 'read_file', text: 'TOOL_INTERNAL_OUTPUT' },
    }));
    assert(!regEvents.some((e) => e.type === 'text_delta'), 'tool-step content is excluded from assistant text_delta');
    assert(!(regAdapter as any).accumulatedOutputBySession.get('agy-reg'), 'tool-step content is excluded from accumulatedOutputBySession');

    // Empty result with no streamed text emits empty string instead of placeholder
    (regAdapter as any).handleStreamLine('agy-reg', JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } }));
    const outcome = (regAdapter as any).pendingTerminalBySession.get('agy-reg');
    assert(outcome?.kind === 'completed' && outcome.result === '', 'empty result emits empty string instead of placeholder');
    (regAdapter as any).cleanupSessionState('agy-reg');
  }

  console.log(`\nAntigravity adapter tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runTests().catch((error) => {
  console.error(error);
  process.exit(1);
});

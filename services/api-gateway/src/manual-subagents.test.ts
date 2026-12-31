import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { migrateDatabase } from '@atris-agent-code/database';
import type { AccountProfile, ModelDescriptor, RuntimeType } from '@atris-agent-code/domain';
import type { LocalEventBus } from '@atris-agent-code/event-bus';
import type { SpawnAgentOptions } from '@atris-agent-code/runtime-host';
import { ExecutionStore } from './execution-store';
import { buildAntigravityToolItem } from './manual-antigravity-bridge';
import { ManualSubagentManager, mergeSwarmSummaries, type ManualSubagentAdapter, type ScopedPendingWorkerApproval } from './manual-subagents';

async function run() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-subagents-'));
  const profiles: AccountProfile[] = [
    {
      id: 'acc-agy',
      runtimeType: 'antigravity',
      provider: 'google',
      profileName: 'Antigravity',
      authMethod: 'cli_login',
      authStatus: 'connected',
      configDir: dataDir,
      supportedModels: [],
      usageScope: 'account',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    {
      id: 'acc-codex',
      runtimeType: 'codex',
      provider: 'openai',
      profileName: 'Codex',
      authMethod: 'cli_login',
      authStatus: 'connected',
      configDir: dataDir,
      supportedModels: [],
      usageScope: 'account',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ];
  const models: ModelDescriptor[] = [
    {
      catalogId: 'antigravity:acc-agy:gemini-4-neon-high',
      runtimeId: 'antigravity',
      accountProfileId: 'acc-agy',
      providerId: 'google',
      runtimeModelId: 'gemini-4-neon-high',
      displayName: 'Gemini 4 Neon (High)',
      supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
      supportedReasoning: ['medium', 'high'],
      defaultReasoning: 'high',
      inputModalities: ['text'],
      availability: 'available',
      source: 'discovered',
    },
    {
      catalogId: 'codex:acc-codex:gpt-5.2-codex',
      runtimeId: 'codex',
      accountProfileId: 'acc-codex',
      providerId: 'openai',
      runtimeModelId: 'gpt-5.2-codex',
      displayName: 'GPT-5.2 Codex',
      supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
      supportedReasoning: ['low', 'medium', 'high', 'xhigh'],
      defaultReasoning: 'high',
      inputModalities: ['text'],
      availability: 'available',
      source: 'discovered',
    },
  ];

  const spawnedCalls: Array<{ runtimeType: RuntimeType; options: SpawnAgentOptions }> = [];
  const createAdapter = (runtimeType: RuntimeType, bus: LocalEventBus): ManualSubagentAdapter => ({
    configureProfile: () => undefined,
    spawnAgent: async (options: SpawnAgentOptions) => {
      spawnedCalls.push({ runtimeType, options });
      const sessionId = options.sessionId || 'session';
      setTimeout(() => {
        bus.emit({
          id: 't-1',
          type: 'agent_thought',
          missionId: options.missionId,
          taskId: options.taskId,
          agentInstanceId: sessionId,
          thought: 'Inspecting workspace files',
          timestamp: new Date().toISOString(),
        });
        bus.emit({
          id: 'tc-1',
          type: 'tool_call_started',
          missionId: options.missionId,
          agentInstanceId: sessionId,
          toolName: 'read_file',
          toolCallId: 'call-1',
          args: { path: 'src/app.ts' },
          timestamp: new Date().toISOString(),
        });
        bus.emit({
          id: 'tc-2',
          type: 'tool_call_completed',
          missionId: options.missionId,
          agentInstanceId: sessionId,
          toolName: 'read_file',
          toolCallId: 'call-1',
          success: true,
          result: 'ok',
          timestamp: new Date().toISOString(),
        });
        bus.emit({
          id: 'd-1',
          type: 'text_delta',
          missionId: options.missionId,
          agentInstanceId: sessionId,
          content: `Completed on ${runtimeType}/${options.model}/${options.reasoningLevel}`,
          timestamp: new Date().toISOString(),
        });
        bus.emit({
          id: 'done-1',
          type: 'task_completed',
          missionId: options.missionId,
          taskId: options.taskId,
          agentInstanceId: sessionId,
          result: `Completed on ${runtimeType}/${options.model}/${options.reasoningLevel}`,
          timestamp: new Date().toISOString(),
        });
      }, 20);
      return {
        id: sessionId,
        agentInstanceId: sessionId,
        runtimeSessionId: `provider-thread-${spawnedCalls.length}`,
        startedAt: new Date().toISOString(),
        endedAt: null,
      };
    },
    cancel: async () => undefined,
    shutdown: async () => undefined,
  });

  const manager = new ManualSubagentManager({
    resolveParentPrompt: () => 'first-prompt',
    dataDir,
    runtimeHost: {
      getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
      getModelCatalogService: () => ({
        getCachedCatalog: () => models,
        discoverLiveModels: async () => models,
      } as any),
    },
    createAdapter,
  });

  try {
    const parent = {
      agentId: 'manual-antigravity-1',
      cwd: dataDir,
      name: 'Gemini Neon',
      runtimeType: 'antigravity',
      model: 'gemini-4-neon-high',
    };

    const catalogRes = await manager.listAvailableModels();
    assert.equal(catalogRes.models.length, 2);

    // Spawn Codex GPT-5.2 medium builder from an Antigravity parent session.
    const spawned = await manager.spawn(parent, {
      role: 'builder',
      name: 'codex-worker',
      instruction: 'Inspect src/app.ts and report findings.',
      model: 'GPT 5.2 medium',
      cli: 'Codex CLI',
    });
    assert.equal(spawned.runtimeType, 'codex');
    assert.equal(spawned.modelCatalogId, 'codex:acc-codex:gpt-5.2-codex');
    assert.equal(spawned.reasoningLevel, 'medium');
    assert.equal(spawned.name, 'codex-worker');

    const awaited = await manager.awaitSubagents(parent.agentId, {
      agentId: String(spawned.id),
      timeoutMs: 3_000,
    });
    assert.equal(awaited.completed, true);
    assert.equal(awaited.timedOut, false);
    const firstState = (awaited.states as any[])[0];
    assert.equal(firstState.state, 'waiting');
    assert.equal(firstState.completedSignaled, true);
    assert.match(firstState.latestOutput, /codex\/gpt-5\.2-codex\/medium/);

    // Verify parent mailbox received reply
    const mail = manager.readMessages(parent.agentId);
    assert.equal((mail.messages as any[]).length, 1);
    assert.match((mail.messages as any[])[0].content, /codex\/gpt-5\.2-codex\/medium/);

    // Follow-up message wakes waiting worker for a second turn
    const followUp = await manager.sendMessage(parent, {
      toAgentId: 'codex-worker',
      content: 'Now check package.json too.',
    });
    assert.equal(followUp.delivered, true);
    assert.equal(followUp.mode, 'follow_up_turn');

    const awaited2 = await manager.awaitSubagents(parent.agentId, {
      agentId: 'codex-worker',
      timeoutMs: 3_000,
    });
    assert.equal(awaited2.completed, true);
    assert.equal(spawnedCalls.length, 2);
    assert.equal(spawnedCalls[1].runtimeType, 'codex');

    // Verify Swarm Summary, Board, Transcript, and Inline Tool Items
    const swarm = manager.readSwarmState({
      id: parent.agentId,
      name: parent.name,
      runtimeType: parent.runtimeType,
      model: parent.model,
    });
    assert.ok(swarm);
    assert.equal(swarm.members.length, 2);
    assert.equal(swarm.members[0].role, 'coordinator');
    assert.equal(swarm.members[1].name, 'codex-worker');
    assert.equal(swarm.members[1].model, 'GPT-5.2 Codex (Medium)');
    assert.equal(swarm.members[1].modelDisplayName, 'GPT-5.2 Codex (Medium)');
    assert.equal(swarm.members[1].modelId, 'gpt-5.2-codex');
    assert.equal(swarm.members[1].reasoningLevel, 'medium');
    assert.equal(swarm.members[1].modelSource, 'requested');
    assert.equal(swarm.members[1].origin, 'managed');
    assert.equal(swarm.members[1].authority, 'controlled');
    assert.equal(swarm.members[1].outcome, 'completed');
    assert.ok(!swarm.members[1].model?.includes('Codex ·'));
    assert.equal(swarm.totalBoardCount, 4); // assign + reply1 + message2 + reply2

    const board = manager.readSwarmBoard(parent.agentId);
    assert.equal(board.messages.length, 4);
    assert.match(board.messages[0].text, /@codex-worker/);
    assert.match(board.messages[1].text, /\[done\]/);

    const transcript = manager.readSubagentTranscript(parent.agentId, String(spawned.id));
    assert.ok(transcript);
    assert.equal(transcript.messages.length, 4); // user1, assistant1, user2, assistant2
    assert.equal(transcript.messages[1].thinking, 'Inspecting workspace files');
    assert.equal(transcript.messages[1].tools?.[0]?.summary, 'Read app.ts');
    assert.equal(transcript.messages[1].tools?.[0]?.toolKind, 'read');
    assert.equal(transcript.messages[1].tools?.[0]?.labelKey, 'tool.read');
    assert.equal(transcript.messages[1].tools?.[0]?.target, 'src/app.ts');

    const inlineTools = manager.buildSubagentToolItems(parent.agentId);
    assert.equal(inlineTools.length, 1);
    assert.equal(inlineTools[0].parentPromptId, 'first-prompt');
    assert.equal(inlineTools[0].toolKind, 'subagent');
    assert.equal(inlineTools[0].subagent?.conversationId, spawned.id);
    assert.equal(inlineTools[0].subagent?.origin, 'managed');
    assert.equal(inlineTools[0].subagent?.authority, 'controlled');
    assert.equal(inlineTools[0].subagent?.modelDisplayName, 'GPT-5.2 Codex (Medium)');
    assert.equal(inlineTools[0].subagent?.outcome, 'completed');

    // Verify Antigravity call_mcp_tool parsing turns atris_workspace:agent_spawn into a SubagentActivityCard
    const parsedCard = buildAntigravityToolItem(
      'call_mcp_tool',
      {
        ServerName: 'atris_workspace',
        ToolName: 'agent_spawn',
        Arguments: { instruction: 'Check tests', model: 'GPT 5.2 medium', cli: 'codex', name: 'codex-worker' },
      },
      {
        id: 'call-mcp-1',
        status: 'completed',
        output: JSON.stringify({
          id: spawned.id,
          conversationId: spawned.id,
          name: 'codex-worker',
          cliLabel: 'Codex',
          runtimeType: 'codex',
          runtimeModelId: 'gpt-5.2-codex',
          reasoningLevel: 'medium',
          model: 'GPT-5.2 Codex (Medium)',
        }),
      },
    );
    assert.equal(parsedCard.subagent?.conversationId, spawned.id);
    assert.equal(parsedCard.subagent?.role, 'codex-worker');
    assert.equal(parsedCard.subagent?.typeName, 'Codex');
    assert.equal(parsedCard.subagent?.model, 'GPT-5.2 Codex (Medium)');
    assert.equal(parsedCard.subagent?.runtimeType, 'codex');
    assert.equal(parsedCard.subagent?.origin, 'managed');
    assert.equal(parsedCard.subagent?.authority, 'controlled');

    // Verify mergeSwarmSummaries preserves native + managed workers, sums latestBoardSeq,
    // keeps native threads intact, adds cross-cli-workers thread, and avoids name collisions.
    const merged = mergeSwarmSummaries(
      {
        title: 'Native Swarm',
        goal: { title: 'Main Goal', line: 'Ship safely' },
        threads: [{ id: 'native-t1', title: 'Core', goal: 'Native work', tasks: ['shared-name'] }],
        members: [
          { name: 'coordinator', conversationId: 'native-coord', role: 'coordinator', state: 'working' },
          { name: 'shared-name', conversationId: 'native-w1', role: 'worker', origin: 'native', state: 'waiting' },
          { name: 'ext-codex', conversationId: 'ext-cli:11111111-1111-1111-1111-111111111111:1:0', role: 'worker', origin: 'managed', authority: 'observed', runtimeType: 'codex', task: 'Audit diff', state: 'waiting', completedSignaled: true },
        ],
        subagents: [],
        totalBoardCount: 2,
        latestBoardSeq: 10,
      },
      {
        ...swarm,
        members: [
          ...swarm.members,
          { name: 'shared-name', conversationId: 'managed-w1', role: 'worker', origin: 'managed', authority: 'controlled', runtimeType: 'claude_code', task: 'Managed check', state: 'waiting' },
        ],
      },
    );
    assert.ok(merged);
    assert.equal(merged.goal?.title, 'Main Goal');
    assert.equal(merged.members.filter((m) => m.name === 'shared-name').length, 2, 'Native and managed workers with same name remain distinct');
    assert.equal(merged.totalBoardCount, 6);
    assert.equal(merged.latestBoardSeq, 14, 'latestBoardSeq sums native + managed so managed updates always surface');
    assert.equal(merged.threads?.[0].id, 'native-t1', 'Native thread order and contents are preserved');
    const crossCliThread = merged.threads?.find((t) => t.id === 'cross-cli-workers');
    assert.ok(crossCliThread, 'Cross-CLI workstream thread is appended');
    assert.equal(crossCliThread.origin, 'managed');
    assert.ok(crossCliThread.tasks.includes('codex-worker'));
    assert.ok(crossCliThread.tasks.includes('ext-codex'));
    assert.ok(crossCliThread.tasks.includes('shared-name'));
    assert.ok(swarm.subagents.some((s) => Boolean(s.task)), 'Managed swarm subagents carry task description');
    assert.equal(swarm.threads?.[0].id, 'cross-cli-workers');
    assert.equal(swarm.threads?.[0].origin, 'managed');

    // Verify enriched fields on readSwarmState (runtimeType, accessMode)
    const workerMember = swarm.members.find((m) => m.name === 'codex-worker');
    assert.equal(workerMember?.runtimeType, 'codex');
    assert.equal(workerMember?.accessMode, 'workspace-write');

    // (1) Verify ATRIS_RUNTIME_TOKEN / ATRIS_CONTROL_PLANE_TOKEN / ATRIS_HUB_* env stripping & GIT_OPTIONAL_LOCKS
    const prevRuntimeTok = process.env.ATRIS_RUNTIME_TOKEN;
    const prevCpTok = process.env.ATRIS_CONTROL_PLANE_TOKEN;
    const prevHubSecret = process.env.ATRIS_HUB_TEST_SECRET;
    process.env.ATRIS_RUNTIME_TOKEN = 'secret-runtime-token';
    process.env.ATRIS_CONTROL_PLANE_TOKEN = 'secret-cp-token';
    process.env.ATRIS_HUB_TEST_SECRET = 'secret-hub-key';
    try {
      const envSpawn = await manager.spawn(parent, {
        role: 'researcher',
        name: 'env-check-worker',
        instruction: 'Check env sanitization',
        model: 'GPT 5.2 medium',
        cli: 'Codex CLI',
      });
      await manager.awaitSubagents(parent.agentId, { agentId: String(envSpawn.id), timeoutMs: 3_000 });
      const lastSpawnOpts = spawnedCalls.at(-1)!.options;
      assert.ok(lastSpawnOpts.env, 'spawnAgent must receive explicit sanitized env');
      assert.equal(lastSpawnOpts.env.ATRIS_RUNTIME_TOKEN, '');
      assert.equal(lastSpawnOpts.env.ATRIS_CONTROL_PLANE_TOKEN, '');
      assert.equal(lastSpawnOpts.env.ATRIS_CONTROL_PLANE_URL, '');
      assert.equal(lastSpawnOpts.env.ATRIS_HUB_TEST_SECRET, '');
      assert.equal(lastSpawnOpts.env.GIT_OPTIONAL_LOCKS, '0');
      const mergedEnv = { ...process.env, ...lastSpawnOpts.env };
      assert.equal(mergedEnv.ATRIS_RUNTIME_TOKEN, '');
      assert.equal(mergedEnv.ATRIS_HUB_TEST_SECRET, '');
    } finally {
      if (prevRuntimeTok === undefined) delete process.env.ATRIS_RUNTIME_TOKEN; else process.env.ATRIS_RUNTIME_TOKEN = prevRuntimeTok;
      if (prevCpTok === undefined) delete process.env.ATRIS_CONTROL_PLANE_TOKEN; else process.env.ATRIS_CONTROL_PLANE_TOKEN = prevCpTok;
      if (prevHubSecret === undefined) delete process.env.ATRIS_HUB_TEST_SECRET; else process.env.ATRIS_HUB_TEST_SECRET = prevHubSecret;
    }

    // (2) Verify read-only parent cannot spawn workspace-write subagent and forces read-only for builder & default roles
    const readOnlyParent = { ...parent, agentId: 'manual-ro-parent', maxAccessMode: 'read-only' as const };
    await assert.rejects(
      () => manager.spawn(readOnlyParent, {
        role: 'builder',
        instruction: 'Try to edit files',
        accessMode: 'workspace-write',
        cli: 'Codex CLI',
      }),
      (err: any) => err.status === 403,
      'Read-only parent must reject explicit workspace-write subagent',
    );
    const roDefaultSpawn = await manager.spawn(readOnlyParent, {
      role: 'builder',
      name: 'ro-worker',
      instruction: 'Inspect repo safely',
      cli: 'Codex CLI',
    });
    assert.equal(roDefaultSpawn.accessMode, 'read-only', 'Read-only parent must clamp builder role default to read-only');
    await manager.awaitSubagents(readOnlyParent.agentId, { agentId: String(roDefaultSpawn.id), timeoutMs: 3_000 });

    // (2b) SEC-01: Missing/blank role, legacy worker aliases, read-only & unknown roles all default to read-only
    //      and reject workspace-write escalation (403); builder role can narrow to read-only
    const secParent = { ...parent, agentId: 'manual-sec-parent' };
    for (const missingRole of [undefined, '', '   ']) {
      await assert.rejects(
        () => manager.spawn(secParent, {
          ...(missingRole !== undefined ? { role: missingRole } : {}),
          instruction: 'Try to escalate without role',
          accessMode: 'workspace-write',
          cli: 'Codex CLI',
        }),
        (err: any) => err.status === 403,
        'Missing/blank role must default to researcher and reject workspace-write with 403',
      );
      const defaultSpawn = await manager.spawn(secParent, {
        ...(missingRole !== undefined ? { role: missingRole } : {}),
        instruction: 'Inspect safely without role',
        cli: 'Codex CLI',
      });
      assert.equal(defaultSpawn.role, 'researcher', 'Missing/blank role must default to researcher');
      assert.equal(defaultSpawn.accessMode, 'read-only', 'Missing/blank role must default to read-only');
      await manager.awaitSubagents(secParent.agentId, { agentId: String(defaultSpawn.id), timeoutMs: 3_000 });
      assert.equal(spawnedCalls.at(-1)?.options.role, 'researcher');
      assert.equal(spawnedCalls.at(-1)?.options.accessMode, 'read-only');
    }
    for (const nonBuilderAlias of ['worker', 'developer', 'coder', 'implementer', 'fixer', 'optimizer', 'editor']) {
      await assert.rejects(
        () => manager.spawn(secParent, {
          role: nonBuilderAlias,
          instruction: 'Try to escalate non-builder alias',
          accessMode: 'workspace-write',
          cli: 'Codex CLI',
        }),
        (err: any) => err.status === 403,
        `Non-builder role '${nonBuilderAlias}' must reject workspace-write escalation with 403`,
      );
      const aliasSpawn = await manager.spawn(secParent, {
        role: nonBuilderAlias,
        instruction: 'Inspect safely',
        cli: 'Codex CLI',
      });
      assert.equal(aliasSpawn.accessMode, 'read-only', `Non-builder role '${nonBuilderAlias}' must default to read-only`);
      await manager.awaitSubagents(secParent.agentId, { agentId: String(aliasSpawn.id), timeoutMs: 3_000 });
      assert.equal(spawnedCalls.at(-1)?.options.role, 'researcher');
      assert.equal(spawnedCalls.at(-1)?.options.accessMode, 'read-only');
    }
    for (const roRole of ['reviewer', 'researcher', 'qa', 'orchestrator', 'unknown-custom-role', 'Security Auditor']) {
      await assert.rejects(
        () => manager.spawn(secParent, {
          role: roRole,
          instruction: 'Try to escalate to workspace-write',
          accessMode: 'workspace-write',
          cli: 'Codex CLI',
        }),
        (err: any) => err.status === 403,
        `Role '${roRole}' must reject workspace-write escalation with 403`,
      );
    }
    const unknownDefaultSpawn = await manager.spawn(secParent, {
      role: 'unknown-custom-role',
      name: 'unknown-ro',
      instruction: 'Inspect safely',
      cli: 'Codex CLI',
    });
    assert.equal(unknownDefaultSpawn.accessMode, 'read-only', 'Unknown role must fail closed to read-only');
    await manager.awaitSubagents(secParent.agentId, { agentId: String(unknownDefaultSpawn.id), timeoutMs: 3_000 });
    assert.equal(spawnedCalls.at(-1)?.options.role, 'researcher', 'Unknown role maps to read-only researcher runtime role');
    assert.equal(spawnedCalls.at(-1)?.options.accessMode, 'read-only');

    const narrowedBuilderSpawn = await manager.spawn(secParent, {
      role: 'builder',
      name: 'narrowed-builder',
      instruction: 'Inspect before editing',
      accessMode: 'read-only',
      cli: 'Codex CLI',
    });
    assert.equal(narrowedBuilderSpawn.accessMode, 'read-only', 'Builder may narrow accessMode to read-only');
    await manager.awaitSubagents(secParent.agentId, { agentId: String(narrowedBuilderSpawn.id), timeoutMs: 3_000 });

    // Path containment: non-existent cwd and file path cwd must be rejected
    await assert.rejects(
      () => manager.spawn({ ...parent, cwd: path.join(dataDir, 'does-not-exist-dir') }, { instruction: 'Check', cli: 'Codex CLI' }),
      (err: any) => err.status === 400,
    );
    const plainFile = path.join(dataDir, 'not-a-dir.txt');
    fs.writeFileSync(plainFile, 'hello');
    await assert.rejects(
      () => manager.spawn({ ...parent, cwd: plainFile }, { instruction: 'Check', cli: 'Codex CLI' }),
      (err: any) => err.status === 400,
    );

    // (3) Verify concurrent sendMessage() does NOT double-spawn overlapping launchTurn() calls
    {
      const raceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-sub-race-'));
      let catalogCalls = 0;
      let concurrentSpawns = 0;
      const slowCatalogManager = new ManualSubagentManager({
        dataDir: raceDir,
        runtimeHost: {
          getAccountProfileManager: () => ({
            getProfiles: async () => {
              catalogCalls += 1;
              if (catalogCalls >= 2) {
                await new Promise<void>((resolve) => setTimeout(resolve, 40));
              }
              return profiles;
            },
          } as any),
          getModelCatalogService: () => ({
            getCachedCatalog: () => models,
            discoverLiveModels: async () => models,
          } as any),
        },
        createAdapter: (_rt, bus) => ({
          configureProfile: () => undefined,
          spawnAgent: async (options) => {
            concurrentSpawns += 1;
            const sid = options.sessionId || 's';
            setTimeout(() => {
              bus.emit({
                id: `done-${concurrentSpawns}`,
                type: 'task_completed',
                missionId: options.missionId,
                taskId: options.taskId,
                agentInstanceId: sid,
                result: `Turn ${concurrentSpawns} ok`,
                timestamp: new Date().toISOString(),
              });
            }, 30);
            return { id: sid, agentInstanceId: sid, runtimeSessionId: `provider-${sid}`, startedAt: new Date().toISOString(), endedAt: null };
          },
          cancel: async () => undefined,
          shutdown: async () => undefined,
        }),
      });
      const raceParent = { ...parent, agentId: 'race-parent' };
      try {
        const w = await slowCatalogManager.spawn(raceParent, { name: 'race-worker', instruction: 'Initial', cli: 'Codex CLI' });
        await slowCatalogManager.awaitSubagents(raceParent.agentId, { agentId: String(w.id), timeoutMs: 3_000 });
        assert.equal(concurrentSpawns, 1);

        const [m1, m2] = await Promise.all([
          slowCatalogManager.sendMessage(raceParent, { toAgentId: String(w.id), content: 'Follow-up A' }),
          slowCatalogManager.sendMessage(raceParent, { toAgentId: String(w.id), content: 'Follow-up B' }),
        ]);
        assert.equal(m1.mode, 'follow_up_turn');
        assert.equal(m2.mode, 'queued_follow_up', 'Second concurrent follow-up must queue instead of double-spawning');
        await slowCatalogManager.awaitSubagents(raceParent.agentId, { agentId: String(w.id), timeoutMs: 3_000 });
        assert.equal(concurrentSpawns, 3, 'Queued follow-up runs sequentially after turn 2 finishes');
      } finally {
        await slowCatalogManager.closeAll();
        fs.rmSync(raceDir, { recursive: true, force: true });
      }
    }

    // (4) Verify approval_requested auto-decline, question_asked statusMessage, failed/statusMessage in readSwarmState,
    //     buildSubagentToolItems stopped/killed status, and closeAll() awaiting slow cancel + shutdown + flushing dirty persist
    {
      const lifecycleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-sub-life-'));
      const approvalsResponded: Array<{ id: string; decision: string }> = [];
      const delivered:string[][][]=[];
      const questionsRejected: Array<{ sid: string; reqId: string }> = [];
      let cancelResolved = false;
      let shutdownResolved = false;
      let activeBus!: LocalEventBus;
      let activeOpts!: SpawnAgentOptions;

      const lifeManager = new ManualSubagentManager({
        dataDir: lifecycleDir,
        runtimeHost: {
          getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
          getModelCatalogService: () => ({
            getCachedCatalog: () => models,
            discoverLiveModels: async () => models,
          } as any),
        },
        createAdapter: (_rt, bus) => ({
          configureProfile: () => undefined,
          spawnAgent: async (options) => {
            activeBus = bus;
            activeOpts = options;
            const sid = options.sessionId || 's';
            return { id: sid, agentInstanceId: sid, runtimeSessionId: `provider-${sid}`, startedAt: new Date().toISOString(), endedAt: null };
          },
          respondToApproval: async (reqId, decision) => {
            approvalsResponded.push({ id: reqId, decision });
          },
          respondToQuestion: async (_sid, _reqId, answers) => { delivered.push(answers); },
          rejectQuestion: async (sid, reqId) => {
            questionsRejected.push({ sid, reqId });
          },
          cancel: async () => {
            await new Promise((r) => setTimeout(r, 40));
            cancelResolved = true;
          },
          shutdown: async () => {
            await new Promise((r) => setTimeout(r, 40));
            shutdownResolved = true;
          },
        }),
      });
      const lifeParent = { ...parent, agentId: 'life-parent' };
      try {
        const w1 = await lifeManager.spawn(lifeParent, { name: 'interactive-worker', instruction: 'Run task', cli: 'Codex CLI' });
        await new Promise((r) => setTimeout(r, 20));

        // Tool start updates live statusMessage in readSwarmState
        activeBus.emit({
          id: 'ev-tool',
          type: 'tool_call_started',
          missionId: activeOpts.missionId,
          agentInstanceId: activeOpts.sessionId!,
          toolName: 'read_file',
          toolCallId: 'tc-live',
          args: { path: 'src/orchestrator-v2.ts' },
          timestamp: new Date().toISOString(),
        });
        let lifeSwarm = lifeManager.readSwarmState({ id: lifeParent.agentId, name: lifeParent.name, runtimeType: lifeParent.runtimeType });
        assert.equal(lifeSwarm?.members.find((m) => m.name === 'interactive-worker')?.statusMessage, 'Read orchestrator-v2.ts');

        // approval_requested auto-declines and records statusMessage + board
        activeBus.emit({
          id: 'ev-app',
          type: 'approval_requested',
          missionId: activeOpts.missionId,
          agentInstanceId: activeOpts.sessionId!,
          approvalId: 'apr-1',
          approvalType: 'shell',
          description: 'Run rm -rf /tmp/x',
          timestamp: new Date().toISOString(),
        });
        assert.deepEqual(approvalsResponded, [{ id: 'apr-1', decision: 'rejected' }]);

        // A question remains live until its owner answers or cancels.
        const nativeQuestion = {
          id: 'ev-q',
          type: 'question_asked',
          missionId: activeOpts.missionId,
          taskId: activeOpts.taskId,
          agentInstanceId: activeOpts.sessionId!,
          runtimeSessionId: activeOpts.sessionId!,
          adapterId: 'codex',
          questionId: 'q-1',
          requestId: 'req-1',
          questions: [{ header: 'Confirm', question: 'Which branch?', options: [] }],
          timestamp: new Date().toISOString(),
        };
        activeBus.emit({...nativeQuestion,type:'question_asked'});
        assert.equal(questionsRejected.length, 0);
        const [question] = lifeManager.exchange.questions(lifeParent.agentId);
        assert.equal(question.questions[0].question,'Which branch?');
        await assert.rejects(lifeManager.exchange.answer('other',question.questionId,null));
        const waiting=await lifeManager.awaitSubagents(lifeParent.agentId,{agentId:question.agentId});
        assert.equal(waiting.timedOut,false);
        assert.equal(waiting.completed,false);
        lifeSwarm = lifeManager.readSwarmState({ id: lifeParent.agentId, name: lifeParent.name, runtimeType: lifeParent.runtimeType });
        assert.match(lifeSwarm?.members.find((m) => m.name === 'interactive-worker')?.statusMessage || '', /Which branch\?/);

        await lifeManager.exchange.answer(lifeParent.agentId,question.questionId,null);
        assert.equal(questionsRejected.length,1);
        assert.equal(lifeManager.exchange.questions(lifeParent.agentId).length,0);
        activeBus.emit({...nativeQuestion,type:'question_asked',requestId:'req-2',questionId:'q-2',id:'ev-q2'});
        const [followup]=lifeManager.exchange.questions(lifeParent.agentId);
        await lifeManager.exchange.answer(lifeParent.agentId,followup.questionId,[['main']]);
        assert.deepEqual(delivered,[[['main']]]);
        assert.equal(lifeManager.exchange.questions(lifeParent.agentId).length,0);
        // task_failed surfaces failed=true and error in readSwarmState
        activeBus.emit({
          id: 'ev-fail',
          type: 'task_failed',
          missionId: activeOpts.missionId,
          taskId: activeOpts.taskId,
          agentInstanceId: activeOpts.sessionId!,
          error: 'Compile failed',
          timestamp: new Date().toISOString(),
        });
        lifeSwarm = lifeManager.readSwarmState({ id: lifeParent.agentId, name: lifeParent.name, runtimeType: lifeParent.runtimeType });
        const failedMember = lifeSwarm?.members.find((m) => m.name === 'interactive-worker');
        assert.equal(failedMember?.failed, true);
        assert.equal(failedMember?.error, 'Compile failed');

        // Spawn a second worker that stays running, then stop via closeAll() and verify cancel+shutdown are awaited
        const w2 = await lifeManager.spawn(lifeParent, { name: 'shutdown-worker', instruction: 'Long work', cli: 'Codex CLI' });
        await new Promise((r) => setTimeout(r, 20));
        cancelResolved = false;
        shutdownResolved = false;
        await lifeManager.closeAll();
        assert.equal(cancelResolved, true, 'closeAll() must await adapter.cancel()');
        assert.equal(shutdownResolved, true, 'closeAll() must await adapter.shutdown()');

        // Killed non-failed subagent must NOT falsely map to completed in buildSubagentToolItems()
        const killedTools = lifeManager.buildSubagentToolItems(lifeParent.agentId);
        const killedItem = killedTools.find((t) => t.subagent?.conversationId === w2.id);
        assert.ok(killedItem);
        assert.notEqual(killedItem.status, 'completed', 'Killed subagent must not report completed');
        assert.match(killedItem.summary, /stopped/i);
        assert.equal(killedItem.toolCategory, 'subagent');
        assert.equal(killedItem.mcpTool, 'agent_spawn');
        void w1;
      } finally {
        fs.rmSync(lifecycleDir, { recursive: true, force: true });
      }
    }

    // (5) Verify spawn-vs-cancel race: stopping while adapter.spawnAgent() is still pending cancels/shuts down the late session
    {
      const cancelRaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-sub-cancel-race-'));
      let releaseSpawn!: () => void;
      const spawnGate = new Promise<void>((resolve) => { releaseSpawn = resolve; });
      let cancelCount = 0;
      let shutdownCount = 0;
      const cancelRaceManager = new ManualSubagentManager({
        dataDir: cancelRaceDir,
        runtimeHost: {
          getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
          getModelCatalogService: () => ({
            getCachedCatalog: () => models,
            discoverLiveModels: async () => models,
          } as any),
        },
        createAdapter: () => ({
          configureProfile: () => undefined,
          spawnAgent: async (options) => {
            await spawnGate;
            const sid = options.sessionId || 'late-session';
            return { id: sid, agentInstanceId: sid, runtimeSessionId: `late-provider-${sid}`, startedAt: new Date().toISOString(), endedAt: null };
          },
          cancel: async () => { cancelCount += 1; },
          shutdown: async () => { shutdownCount += 1; },
        }),
      });
      const crParent = { ...parent, agentId: 'cancel-race-parent' };
      try {
        const w = await cancelRaceManager.spawn(crParent, { name: 'slow-start', instruction: 'Slow startup', cli: 'Codex CLI' });
        await new Promise((r) => setTimeout(r, 15));
        const stopRes = await cancelRaceManager.stopSubagent(crParent.agentId, String(w.id), 'Cancelled mid-spawn');
        assert.equal(stopRes.state, 'killed');
        const cancelsBeforeResolve = cancelCount;
        releaseSpawn();
        await new Promise((r) => setTimeout(r, 30));
        assert.ok(cancelCount > cancelsBeforeResolve, 'Late-resolved spawnAgent session must be cancelled immediately');
        assert.ok(shutdownCount >= 2, 'Late-resolved spawnAgent adapter must be shut down');
      } finally {
        await cancelRaceManager.closeAll();
        fs.rmSync(cancelRaceDir, { recursive: true, force: true });
      }
    }

    // (6) Finding #3: Read-only parent cannot send follow-ups to, live-steer, or resume a previously writable worker
    {
      const followUpSecDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-sub-ro-followup-'));
      let spawnCount = 0;
      let liveSteerCount = 0;
      let releaseActiveTurn: (() => void) | undefined;
      const followUpSecManager = new ManualSubagentManager({
        dataDir: followUpSecDir,
        runtimeHost: {
          getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
          getModelCatalogService: () => ({
            getCachedCatalog: () => models,
            discoverLiveModels: async () => models,
          } as any),
        },
        createAdapter: (_rt, bus) => ({
          configureProfile: () => undefined,
          getAdapterCapabilities: () => ({ liveSteer: true } as any),
          sendInput: async () => { liveSteerCount += 1; },
          spawnAgent: async (options) => {
            spawnCount += 1;
            const sid = options.sessionId || `s-${spawnCount}`;
            if (spawnCount === 1) {
              setTimeout(() => {
                bus.emit({
                  id: `done-${spawnCount}`,
                  type: 'task_completed',
                  missionId: options.missionId,
                  taskId: options.taskId,
                  agentInstanceId: sid,
                  result: 'Builder finished turn 1',
                  timestamp: new Date().toISOString(),
                });
              }, 15);
            } else {
              releaseActiveTurn = () => {
                bus.emit({
                  id: `done-${spawnCount}`,
                  type: 'task_completed',
                  missionId: options.missionId,
                  taskId: options.taskId,
                  agentInstanceId: sid,
                  result: 'Builder finished turn 2',
                  timestamp: new Date().toISOString(),
                });
              };
            }
            return { id: sid, agentInstanceId: sid, runtimeSessionId: `provider-${sid}`, startedAt: new Date().toISOString(), endedAt: null };
          },
          cancel: async () => undefined,
          shutdown: async () => undefined,
        }),
      });
      const writableParent = { ...parent, agentId: 'ro-followup-parent', maxAccessMode: 'workspace-write' as const };
      const roParentSameId = { ...writableParent, maxAccessMode: 'read-only' as const };
      try {
        const builderWorker = await followUpSecManager.spawn(writableParent, {
          role: 'builder',
          name: 'writable-builder',
          instruction: 'Edit src/app.ts',
          cli: 'Codex CLI',
        });
        assert.equal(builderWorker.accessMode, 'workspace-write');
        await followUpSecManager.awaitSubagents(writableParent.agentId, { agentId: String(builderWorker.id), timeoutMs: 3_000 });
        assert.equal(spawnCount, 1);

        const beforeTranscript = followUpSecManager.readSubagentTranscript(writableParent.agentId, String(builderWorker.id));
        const beforeMsgCount = beforeTranscript?.messages.length || 0;
        const beforeBoardCount = followUpSecManager.readSwarmBoard(writableParent.agentId).totalCount;

        // Read-only parent must be rejected with 403 BEFORE mutating state or spawning turn 2
        await assert.rejects(
          () => followUpSecManager.sendMessage(roParentSameId, {
            toAgentId: String(builderWorker.id),
            content: 'Now delete files via previously writable worker',
          }),
          (err: any) => err.status === 403,
          'Read-only parent must not send agent_send_message to writable worker',
        );
        await assert.rejects(
          () => followUpSecManager.sendUserMessage(roParentSameId, String(builderWorker.id), 'User follow-up from read-only parent'),
          (err: any) => err.status === 403,
          'Read-only parent must not sendUserMessage to writable worker',
        );
        assert.equal(spawnCount, 1, 'Rejected follow-up must not spawn a resumed turn');
        assert.equal(followUpSecManager.readSubagentTranscript(writableParent.agentId, String(builderWorker.id))?.messages.length, beforeMsgCount);
        assert.equal(followUpSecManager.readSwarmBoard(writableParent.agentId).totalCount, beforeBoardCount);

        // Start a writable turn so worker is actively working, then reject read-only parent liveSteer/queueing
        await followUpSecManager.sendMessage(writableParent, { toAgentId: String(builderWorker.id), content: 'Continue writable work' });
        await new Promise((r) => setTimeout(r, 20));
        await assert.rejects(
          () => followUpSecManager.sendMessage(roParentSameId, { toAgentId: String(builderWorker.id), content: 'Hijack active writable turn' }),
          (err: any) => err.status === 403,
          'Read-only parent must not live-steer or queue on active writable worker',
        );
        assert.equal(liveSteerCount, 0, 'Rejected read-only follow-up must not call sendInput/liveSteer');
        releaseActiveTurn?.();
        await followUpSecManager.awaitSubagents(writableParent.agentId, { agentId: String(builderWorker.id), timeoutMs: 3_000 });

        // Dispatch-time revalidation: even if a queued entry had a read-only parent, dispatchFollowUp refuses to launchTurn
        const state = (followUpSecManager as any).loadParentState(writableParent.agentId);
        const sub = state.subagents[0];
        const spawnsBeforeDirectDispatch = spawnCount;
        await (followUpSecManager as any).dispatchFollowUp(state, sub, roParentSameId, 'Queued bypass attempt');
        assert.equal(spawnCount, spawnsBeforeDirectDispatch, 'dispatchFollowUp must reject read-only parent escalation at dispatch time');
        assert.equal(sub.failed, true);
      } finally {
        await followUpSecManager.closeAll();
        fs.rmSync(followUpSecDir, { recursive: true, force: true });
      }
    }

    // (7) Findings #5 & #7: summarizeToolStart never leaks raw command args; buildSubagentToolItems sanitizes before slicing
    {
      const redactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-sub-redact-'));
      let redactBus!: LocalEventBus;
      let redactOpts!: SpawnAgentOptions;
      const boundarySecret = `Bearer ${'AbcDef1234567890'.repeat(3)}`;
      const longOutputWithBoundarySecret = `${'x'.repeat(1995)}${boundarySecret} trailing-text`;
      const redactManager = new ManualSubagentManager({
        dataDir: redactDir,
        runtimeHost: {
          getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
          getModelCatalogService: () => ({
            getCachedCatalog: () => models,
            discoverLiveModels: async () => models,
          } as any),
        },
        createAdapter: (_rt, bus) => ({
          configureProfile: () => undefined,
          spawnAgent: async (options) => {
            redactBus = bus;
            redactOpts = options;
            const sid = options.sessionId || 'redact-session';
            return { id: sid, agentInstanceId: sid, runtimeSessionId: `provider-${sid}`, startedAt: new Date().toISOString(), endedAt: null };
          },
          cancel: async () => undefined,
          shutdown: async () => undefined,
        }),
      });
      const redactParent = { ...parent, agentId: 'redact-parent' };
      try {
        const w = await redactManager.spawn(redactParent, { name: 'redact-worker', instruction: 'Run command', cli: 'Codex CLI' });
        await new Promise((r) => setTimeout(r, 20));
        redactBus.emit({
          id: 'ev-cmd',
          type: 'tool_call_started',
          missionId: redactOpts.missionId,
          agentInstanceId: redactOpts.sessionId!,
          toolName: 'run_command',
          toolCallId: 'cmd-1',
          args: {
            CommandLine: 'curl -H "Authorization: Bearer secret1234567890" https://example.com',
            command: 'echo secret-command-arg',
            cmd: 'cat .env',
          },
          timestamp: new Date().toISOString(),
        });
        redactBus.emit({
          id: 'ev-done',
          type: 'task_completed',
          missionId: redactOpts.missionId,
          taskId: redactOpts.taskId,
          agentInstanceId: redactOpts.sessionId!,
          result: longOutputWithBoundarySecret,
          timestamp: new Date().toISOString(),
        });
        await redactManager.awaitSubagents(redactParent.agentId, { agentId: String(w.id), timeoutMs: 3_000 });
        const transcript = redactManager.readSubagentTranscript(redactParent.agentId, String(w.id));
        const cmdTool = transcript?.messages[1]?.tools?.[0];
        assert.equal(cmdTool?.summary, 'Run command', 'summarizeToolStart must not leak raw command args into summary');
        assert.equal(cmdTool?.detail, undefined, 'summarizeToolStart must not leak CommandLine/command/cmd into detail');

        const toolItems = redactManager.buildSubagentToolItems(redactParent.agentId);
        const item = toolItems.find((t) => t.subagent?.conversationId === w.id);
        assert.ok(item?.output);
        assert.equal(item.output.includes('AbcDef1234567890'), false, 'buildSubagentToolItems must sanitize full output before slicing');
      } finally {
        await redactManager.closeAll();
        fs.rmSync(redactDir, { recursive: true, force: true });
      }
    }

    // (8) Queued follow-up dispatch rejects with 403 when parent is downgraded to 'read-only' after enqueue,
    //     split-chunk streaming redaction catches cross-chunk Bearer secrets, and labelParams are preserved.
    {
      const secDowngradeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-sub-downgrade-'));
      let liveParentAccess: 'read-only' | 'workspace-write' = 'workspace-write';
      let spawnCount = 0;
      let releaseTurn1!: () => void;
      let turn1Bus!: LocalEventBus;
      let turn1Opts!: SpawnAgentOptions;
      const downgradeManager = new ManualSubagentManager({
        dataDir: secDowngradeDir,
        resolveParentAccessById: (agentId) => (agentId === 'downgrade-parent' ? liveParentAccess : undefined),
        runtimeHost: {
          getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
          getModelCatalogService: () => ({
            getCachedCatalog: () => models,
            discoverLiveModels: async () => models,
          } as any),
        },
        createAdapter: (_rt, bus) => ({
          configureProfile: () => undefined,
          spawnAgent: async (options) => {
            spawnCount += 1;
            const sid = options.sessionId || `dg-${spawnCount}`;
            if (spawnCount === 1) {
              turn1Bus = bus;
              turn1Opts = options;
              releaseTurn1 = () => {
                bus.emit({
                  id: 'dg-done-1',
                  type: 'task_completed',
                  missionId: options.missionId,
                  taskId: options.taskId,
                  agentInstanceId: sid,
                  result: 'Done with Bearer split_tok_999',
                  timestamp: new Date().toISOString(),
                });
              };
            }
            return { id: sid, agentInstanceId: sid, runtimeSessionId: `provider-${sid}`, startedAt: new Date().toISOString(), endedAt: null };
          },
          cancel: async () => undefined,
          shutdown: async () => undefined,
        }),
      });
      const staleWritableParent = { ...parent, agentId: 'downgrade-parent', maxAccessMode: 'workspace-write' as const };
      try {
        const w = await downgradeManager.spawn(staleWritableParent, {
          role: 'builder',
          name: 'dg-builder',
          instruction: 'Edit src/index.ts',
          cli: 'Codex CLI',
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(spawnCount, 1);

        // Emit split Bearer token across text_delta chunks + list_dir tool event with labelParams
        turn1Bus.emit({
          id: 'dg-ls',
          type: 'tool_call_started',
          missionId: turn1Opts.missionId,
          agentInstanceId: turn1Opts.sessionId!,
          toolName: 'list_dir',
          toolCallId: 'ls-1',
          args: { DirectoryPath: '/workspace/services' },
          timestamp: new Date().toISOString(),
        });
        turn1Bus.emit({
          id: 'dg-delta-1',
          type: 'text_delta',
          missionId: turn1Opts.missionId,
          agentInstanceId: turn1Opts.sessionId!,
          content: 'Auth: Bearer ',
          timestamp: new Date().toISOString(),
        });
        turn1Bus.emit({
          id: 'dg-delta-2',
          type: 'text_delta',
          missionId: turn1Opts.missionId,
          agentInstanceId: turn1Opts.sessionId!,
          content: 'split_tok_999 ok',
          timestamp: new Date().toISOString(),
        });
        await new Promise((r) => setTimeout(r, 10));

        const midTranscript = downgradeManager.readSubagentTranscript(staleWritableParent.agentId, String(w.id));
        const midAssistant = midTranscript?.messages[1];
        assert.ok(midAssistant);
        assert.ok(!midAssistant.text.includes('split_tok_999'), 'Cross-chunk Bearer secret must be redacted during streaming');
        assert.equal(midAssistant.tools?.[0]?.labelKey, 'tool.search.list_dir');
        assert.deepEqual(midAssistant.tools?.[0]?.labelParams, { target: 'services' });

        // Queue a follow-up while parent is still writable
        const queuedRes = await downgradeManager.sendMessage(staleWritableParent, {
          toAgentId: String(w.id),
          content: 'Follow-up after downgrade',
        });
        assert.equal(queuedRes.mode, 'queued_follow_up');

        // Downgrade parent server-side BEFORE turn 1 completes
        liveParentAccess = 'read-only';

        // Even with a stale writableParent object, direct sendMessage now rejects with 403
        await assert.rejects(
          () => downgradeManager.sendMessage(staleWritableParent, {
            toAgentId: String(w.id),
            content: 'Stale parent steer attempt',
          }),
          (err: any) => err.status === 403,
          'Stale parent object must reject with 403 once server-side resolver downgrades parent to read-only',
        );

        // Complete turn 1 -> queued follow-up dispatch must reject with 403 and NOT launch turn 2
        releaseTurn1();
        await downgradeManager.awaitSubagents(staleWritableParent.agentId, { agentId: String(w.id), timeoutMs: 3_000 });
        assert.equal(spawnCount, 1, 'Queued follow-up must NOT spawn a new turn after parent downgrade to read-only');
        const dgSwarm = downgradeManager.readSwarmState({
          id: staleWritableParent.agentId,
          name: staleWritableParent.name,
          runtimeType: staleWritableParent.runtimeType,
        });
        const dgWorker = dgSwarm?.members.find((m) => m.name === 'dg-builder');
        assert.equal(dgWorker?.state, 'stopped');
        assert.equal(dgWorker?.failed, true);
        assert.match(dgWorker?.error || '', /read-only parent session/i);

        const dgBoard = downgradeManager.readSwarmBoard(staleWritableParent.agentId);
        assert.ok(!JSON.stringify(dgBoard).includes('split_tok_999'), 'Swarm board replies must redact Bearer tokens');
      } finally {
        await downgradeManager.closeAll();
        fs.rmSync(secDowngradeDir, { recursive: true, force: true });
      }
    }

    // (9) SEC-05: Capability-gated scoped approval bubbling (binding verification, replay rejection, expiry, unsupported runtime fail-closed)
    {
      const approvalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-sub-approvals-'));
      const seenApprovals: ScopedPendingWorkerApproval[] = [];
      const respondedApprovals: Array<{ runtimeType: RuntimeType; id: string; decision: string }> = [];
      const buses = new Map<string, { bus: LocalEventBus; opts: SpawnAgentOptions }>();

      const approvalManager = new ManualSubagentManager({
        dataDir: approvalDir,
        approvalTimeoutMs: 120,
        onApprovalRequested: (approval) => {
          seenApprovals.push(approval);
        },
        runtimeHost: {
          getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
          getModelCatalogService: () => ({
            getCachedCatalog: () => models,
            discoverLiveModels: async () => models,
          } as any),
        },
        createAdapter: (rt, bus) => ({
          configureProfile: () => undefined,
          getSessionTransport: () => (rt === 'codex' ? 'persistent-rpc' : rt === 'opencode' ? 'http-session' : 'print'),
          spawnAgent: async (options) => {
            const sid = options.sessionId || 'app-sess';
            buses.set(sid, { bus, opts: options });
            return {
              id: sid,
              agentInstanceId: sid,
              runtimeSessionId: `provider-${sid}`,
              startedAt: new Date().toISOString(),
              endedAt: null,
            };
          },
          respondToApproval: async (reqId, decision) => {
            respondedApprovals.push({ runtimeType: rt, id: reqId, decision });
          },
          cancel: async () => undefined,
          shutdown: async () => undefined,
        }),
      });

      const appParent = {
        ...parent,
        agentId: 'approval-parent',
        workspaceId: 'ws-approval-1',
        policyRevision: 7,
      };
      try {
        // 9a. Codex (supportsDecision: true) bubbles scoped approval when consumer is active
        const codexWorker = await approvalManager.spawn(appParent, {
          role: 'builder',
          name: 'codex-approval-worker',
          instruction: 'Apply patch',
          cli: 'Codex CLI',
        });
        await new Promise((r) => setTimeout(r, 20));
        const codexEntry = [...buses.values()].find((v) => v.opts.sessionId?.includes(String(codexWorker.id)))!;
        codexEntry.bus.emit({
          id: 'ev-apr-codex-1',
          type: 'approval_requested',
          missionId: codexEntry.opts.missionId,
          agentInstanceId: codexEntry.opts.sessionId!,
          approvalId: 'provider-apr-1',
          approvalType: 'command',
          toolName: 'run_command',
          command: 'npm test',
          description: 'Run unit tests',
          timestamp: new Date().toISOString(),
        });
        await new Promise((r) => setTimeout(r, 10));

        assert.equal(respondedApprovals.length, 0, 'Interactive consumer keeps approval pending instead of auto-rejecting');
        const pending = approvalManager.listPendingApprovals(appParent.agentId);
        assert.equal(pending.length, 1);
        const apr1 = pending[0];
        assert.equal(apr1.status, 'pending');
        assert.equal(apr1.workspaceId, 'ws-approval-1');
        assert.equal(apr1.parentAgentId, appParent.agentId);
        assert.equal(apr1.workerRunId, codexWorker.id);
        assert.equal(apr1.providerApprovalId, 'provider-apr-1');
        assert.equal(apr1.policyRevision, 7);
        assert.equal(apr1.command, 'npm test');
        assert.equal(apr1.approvalType, 'command');
        assert.equal(apr1.toolName, 'run_command');
        assert.ok(apr1.operationFingerprint.length === 64);
        assert.equal(seenApprovals.length, 1);

        // Mismatched binding (e.g. wrong operationFingerprint or policyRevision) is rejected with 409 without calling adapter
        await assert.rejects(
          () => approvalManager.decideWorkerApproval(appParent.agentId, apr1.approvalId, 'approved', {
            ...apr1,
            operationFingerprint: '0'.repeat(64),
          }),
          (err: any) => err.status === 409 && err.code === 'APPROVAL_BINDING_MISMATCH',
          'Approval decision with mismatched operationFingerprint must fail closed',
        );
        await assert.rejects(
          () => approvalManager.decideWorkerApproval(appParent.agentId, apr1.approvalId, 'approved', {
            ...apr1,
            policyRevision: 999,
          }),
          (err: any) => err.status === 409 && err.code === 'APPROVAL_BINDING_MISMATCH',
          'Approval decision with mismatched policyRevision must fail closed',
        );
        assert.equal(respondedApprovals.length, 0, 'Mismatched bindings must never forward to adapter');

        // Exact binding approves cleanly and cannot be replayed
        const { expiresAt: _omittedExpiresAt, ...bindingWithoutExpires } = apr1;
        await assert.rejects(
          () => approvalManager.decideWorkerApproval(appParent.agentId, apr1.approvalId, 'approved', bindingWithoutExpires),
          (err: any) => err.status === 409 && err.code === 'APPROVAL_BINDING_MISMATCH',
          'Approval decision missing expiresAt binding must fail closed',
        );
        await assert.rejects(
          () => approvalManager.decideWorkerApproval(appParent.agentId, apr1.approvalId, 'approved', {
            ...apr1,
            expiresAt: '2099-01-01T00:00:00.000Z',
          }),
          (err: any) => err.status === 409 && err.code === 'APPROVAL_BINDING_MISMATCH',
          'Approval decision with mismatched expiresAt must fail closed',
        );

        const decided = await approvalManager.decideWorkerApproval(appParent.agentId, apr1.approvalId, 'approved', apr1);
        assert.equal(decided.status, 'approved');
        assert.deepEqual(respondedApprovals, [{ runtimeType: 'codex', id: 'provider-apr-1', decision: 'approved' }]);
        assert.equal(approvalManager.listPendingApprovals(appParent.agentId).length, 0);

        await assert.rejects(
          () => approvalManager.decideWorkerApproval(appParent.agentId, apr1.approvalId, 'approved', apr1),
          (err: any) => err.status === 409 && err.code === 'APPROVAL_ALREADY_DECIDED',
          'Already-decided approval cannot be replayed',
        );

        // 9b. Expired approval fails closed by rejecting on adapter
        codexEntry.bus.emit({
          id: 'ev-apr-codex-exp',
          type: 'approval_requested',
          missionId: codexEntry.opts.missionId,
          agentInstanceId: codexEntry.opts.sessionId!,
          approvalId: 'provider-apr-exp',
          approvalType: 'file_write',
          description: 'Write expired file',
          timestamp: new Date().toISOString(),
        });
        await new Promise((r) => setTimeout(r, 20));
        const expPending = approvalManager.listPendingApprovals(appParent.agentId);
        assert.equal(expPending.length, 1);
        const expRecord = expPending[0];

        await new Promise((r) => setTimeout(r, 150));
        assert.equal(approvalManager.listPendingApprovals(appParent.agentId).length, 0, 'Expired approval is swept from pending queue');
        assert.ok(
          respondedApprovals.some((r) => r.id === 'provider-apr-exp' && r.decision === 'rejected'),
          'Expired approval must fail closed by rejecting on adapter',
        );
        await assert.rejects(
          () => approvalManager.decideWorkerApproval(appParent.agentId, expRecord.approvalId, 'approved', expRecord),
          (err: any) => err.status === 409,
          'Late decision on expired approval must be rejected',
        );

        // 9c. Unsupported runtime (antigravity: supportsDecision === false) fails closed immediately without hanging or queuing
        const agyWorker = await approvalManager.spawn(appParent, {
          role: 'researcher',
          name: 'agy-no-approval',
          instruction: 'Inspect safely',
          cli: 'antigravity',
        });
        await new Promise((r) => setTimeout(r, 20));
        const agyEntry = [...buses.values()].find((v) => v.opts.sessionId?.includes(String(agyWorker.id)))!;
        agyEntry.bus.emit({
          id: 'ev-apr-agy',
          type: 'approval_requested',
          missionId: agyEntry.opts.missionId,
          agentInstanceId: agyEntry.opts.sessionId!,
          approvalId: 'provider-apr-agy',
          approvalType: 'shell',
          description: 'Unsupported interactive decision',
          timestamp: new Date().toISOString(),
        });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(approvalManager.listPendingApprovals(appParent.agentId).length, 0, 'Unsupported runtime must not queue pending approval');
        assert.ok(
          respondedApprovals.some((r) => r.runtimeType === 'antigravity' && r.id === 'provider-apr-agy' && r.decision === 'rejected'),
          'Unsupported runtime must fail closed immediately instead of hanging',
        );
      } finally {
        await approvalManager.closeAll();
        fs.rmSync(approvalDir, { recursive: true, force: true });
      }
    }

    // (10) CLI-02 & OPS-01: evaluateDelegationEligibility, isolation vs accessMode separation, Builder worktree provisioning, ExecutionStore persistence
    {
      const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-sub-iso-'));
      const wtDir = path.join(isoDir, 'builder-worktree-1');
      fs.mkdirSync(wtDir, { recursive: true });
      const sqlite = new Database(':memory:');
      sqlite.pragma('foreign_keys = ON');
      migrateDatabase(sqlite as any);
      const executionStore = new ExecutionStore(sqlite);
      const worktreeProvisions: string[] = [];
      const isoSpawnCalls: SpawnAgentOptions[] = [];

      const isoManager = new ManualSubagentManager({
        dataDir: isoDir,
        executionStore,
        provisionWorktree: async ({ workerId }) => {
          worktreeProvisions.push(workerId);
          return { worktreePath: wtDir, workspaceMode: 'branch' };
        },
        runtimeHost: {
          getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
          getModelCatalogService: () => ({
            getCachedCatalog: () => models,
            discoverLiveModels: async () => models,
          } as any),
        },
        createAdapter: (_rt, bus) => ({
          configureProfile: () => undefined,
          spawnAgent: async (options) => {
            isoSpawnCalls.push(options);
            const sid = options.sessionId || 'iso-sess';
            setTimeout(() => {
              bus.emit({
                id: `done-${sid}`,
                type: 'task_completed',
                missionId: options.missionId,
                taskId: options.taskId,
                agentInstanceId: sid,
                result: `Ran in ${options.cwd}`,
                timestamp: new Date().toISOString(),
              });
            }, 15);
            return { id: sid, agentInstanceId: sid, runtimeSessionId: `provider-${sid}`, startedAt: new Date().toISOString(), endedAt: null };
          },
          cancel: async () => undefined,
          shutdown: async () => undefined,
        }),
      });

      const isoParent = { ...parent, agentId: 'iso-parent', cwd: isoDir, supportsNativeSubagents: true };
      try {
        // Builder with workspace-write gets isolated worktree + branch mode
        const builderRes = await isoManager.spawn(isoParent, {
          role: 'builder',
          name: 'isolated-builder',
          instruction: 'Edit files in isolated worktree',
          cli: 'Codex CLI',
        });
        assert.equal(builderRes.accessMode, 'workspace-write');
        assert.equal(builderRes.isolation, 'worktree');
        assert.equal(builderRes.workspaceMode, 'branch');
        assert.equal(builderRes.worktreePath, fs.realpathSync.native(wtDir));
        assert.equal((builderRes.delegationDecision as any)?.route, 'managed');
        assert.ok((builderRes.delegationDecision as any)?.reasons.includes('mandatory_worktree_isolation'));
        assert.equal(worktreeProvisions.length, 1);

        // Researcher stays shared + read-only and does NOT invoke provisionWorktree
        const researchRes = await isoManager.spawn(isoParent, {
          role: 'researcher',
          name: 'shared-researcher',
          instruction: 'Inspect files read-only',
          cli: 'Codex CLI',
        });
        assert.equal(researchRes.accessMode, 'read-only');
        assert.equal(researchRes.isolation, 'shared');
        assert.equal(researchRes.workspaceMode, 'inherit');
        assert.equal(worktreeProvisions.length, 1, 'Read-only researcher does not trigger builder worktree provisioning');

        await isoManager.awaitSubagents(isoParent.agentId, {
          agentIds: [String(builderRes.id), String(researchRes.id)],
          timeoutMs: 3_000,
        });

        const builderSpawnOpt = isoSpawnCalls.find((c) => c.role === 'builder');
        assert.equal(builderSpawnOpt?.cwd, fs.realpathSync.native(wtDir), 'Builder adapter must execute inside provisioned worktree');

        const listed = isoManager.list(isoParent.agentId) as any;
        const listedBuilder = listed.subagents.find((s: any) => s.id === builderRes.id);
        assert.equal(listedBuilder.isolation, 'worktree');
        assert.equal(listedBuilder.accessMode, 'workspace-write');
        assert.equal(listedBuilder.delegationDecision?.route, 'managed');

        const swarmState = isoManager.readSwarmState({
          id: isoParent.agentId,
          name: isoParent.name,
          runtimeType: isoParent.runtimeType,
        });
        const swarmBuilder = swarmState?.members.find((m) => m.name === 'isolated-builder');
        assert.equal(swarmBuilder?.workspaceMode, 'branch', 'readSwarmState must reflect provisioned branch mode instead of hardcoded inherit');

        // Verify SQLite ExecutionStore worker_runs persistence
        const storedRuns = executionStore.listWorkerRunsByParent(isoParent.agentId);
        assert.equal(storedRuns.length, 2, 'ExecutionStore must persist all managed worker runs');
        const storedBuilder = storedRuns.find((r) => r.id === builderRes.id);
        assert.equal(storedBuilder?.canonicalRole, 'builder');
        assert.equal(storedBuilder?.accessMode, 'workspace-write');
        assert.equal(storedBuilder?.isolation, 'worktree');
        assert.equal(storedBuilder?.worktreePath, fs.realpathSync.native(wtDir));
        assert.equal(storedBuilder?.status, 'completed');
        assert.equal(storedBuilder?.outcome, 'completed');
        assert.ok(storedBuilder?.completedAt, 'Completed worker_runs row records completedAt');

        const storedResearcher = storedRuns.find((r) => r.id === researchRes.id);
        assert.equal(storedResearcher?.canonicalRole, 'researcher');
        assert.equal(storedResearcher?.accessMode, 'read-only');
        assert.equal(storedResearcher?.isolation, 'shared');
        assert.equal(storedResearcher?.worktreePath, null);

        // P0-01: model-supplied args.worktreePath outside workspace is ignored when server provisions worktree,
        // and unprovisioned isolated builder is rejected with 503.
        const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-outside-worktree-'));
        try {
          const wtWithModelArg = await isoManager.spawn(isoParent, {
            role: 'builder',
            name: 'ignored-model-wt',
            instruction: 'Build safely',
            cli: 'Codex CLI',
            isolated: true,
            worktreePath: outsideDir,
          });
          assert.equal(wtWithModelArg.worktreePath, fs.realpathSync.native(wtDir), 'Model-supplied args.worktreePath must be ignored');
          await isoManager.awaitSubagents(isoParent.agentId, { agentId: String(wtWithModelArg.id), timeoutMs: 3_000 });
          assert.notEqual(isoSpawnCalls.at(-1)?.cwd, fs.realpathSync.native(outsideDir));

          const unprovisionedManager = new ManualSubagentManager({
            dataDir: isoDir,
            runtimeHost: {
              getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
              getModelCatalogService: () => ({
                getCachedCatalog: () => models,
                discoverLiveModels: async () => models,
              } as any),
            },
            createAdapter,
          });
          try {
            await assert.rejects(
              () => unprovisionedManager.spawn(isoParent, {
                role: 'builder',
                name: 'unprovisioned-iso-builder',
                instruction: 'Try isolated build without provisioner',
                cli: 'Codex CLI',
                isolated: true,
                worktreePath: outsideDir,
              }),
              (err: any) => err.status === 503,
              'Isolated builder without server provisionWorktree must reject with 503 even when args.worktreePath is supplied',
            );
          } finally {
            await unprovisionedManager.closeAll();
          }

          const escapingProvisionManager = new ManualSubagentManager({
            dataDir: isoDir,
            provisionWorktree: async () => ({ worktreePath: outsideDir, workspaceMode: 'branch' }),
            runtimeHost: {
              getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
              getModelCatalogService: () => ({
                getCachedCatalog: () => models,
                discoverLiveModels: async () => models,
              } as any),
            },
            createAdapter,
          });
          try {
            await assert.rejects(
              () => escapingProvisionManager.spawn(isoParent, {
                role: 'builder',
                name: 'escaped-provision-builder',
                instruction: 'Should reject uncontained worktree',
                cli: 'Codex CLI',
                isolated: true,
              }),
              (err: any) => err.status === 403,
              'Provisioned worktree outside workspace without shared git ownership must reject with 403',
            );
          } finally {
            await escapingProvisionManager.closeAll();
          }
        } finally {
          fs.rmSync(outsideDir, { recursive: true, force: true });
        }
      } finally {
        await isoManager.closeAll();
        sqlite.close();
        fs.rmSync(isoDir, { recursive: true, force: true });
      }
    }

    // (11) P1-07: Transport-derived ApprovalCapabilities (Codex exec fallback fails closed), live policyRevision/providerSessionId drift rejection
    {
      const p107Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-sub-p107-'));
      let livePolicyRevision = 3;
      const p107Responses: Array<{ id: string; decision: string }> = [];
      const p107Buses = new Map<string, { bus: LocalEventBus; opts: SpawnAgentOptions }>();
      let forceExecFallback = false;

      const p107Manager = new ManualSubagentManager({
        dataDir: p107Dir,
        enableApprovalQueue: true,
        resolveParentContextById: (agentId) =>
          agentId === 'p107-parent'
            ? { maxAccessMode: 'workspace-write', workspaceId: 'ws-p107', policyRevision: livePolicyRevision }
            : undefined,
        runtimeHost: {
          getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
          getModelCatalogService: () => ({
            getCachedCatalog: () => models,
            discoverLiveModels: async () => models,
          } as any),
        },
        createAdapter: (_rt, bus) => ({
          configureProfile: () => undefined,
          getSessionTransport: () => (forceExecFallback ? 'exec' : 'persistent-rpc'),
          spawnAgent: async (options) => {
            const sid = options.sessionId || 'p107-sess';
            p107Buses.set(sid, { bus, opts: options });
            return {
              id: sid,
              agentInstanceId: sid,
              runtimeSessionId: forceExecFallback ? '' : `provider-${sid}`,
              startedAt: new Date().toISOString(),
              endedAt: null,
            };
          },
          respondToApproval: async (reqId, decision) => {
            p107Responses.push({ id: reqId, decision });
          },
          cancel: async () => undefined,
          shutdown: async () => undefined,
        }),
      });

      const p107Parent = { ...parent, agentId: 'p107-parent', workspaceId: 'ws-p107', policyRevision: 3 };
      try {
        // 11a. Codex exec fallback (runtimeSessionId: '') has no interactive approval capability -> fails closed
        // Also verify P1-02: unknown non-empty accessMode is rejected with 400 (never coerced to builder write default)
        await assert.rejects(
          () => p107Manager.spawn(p107Parent, {
            role: 'builder',
            name: 'bad-access-mode-worker',
            instruction: 'Try unknown accessMode',
            cli: 'Codex CLI',
            accessMode: 'danger-full-access' as any,
          }),
          (err: any) => err.status === 400,
          'P1-02: unknown non-empty accessMode must fail closed with 400 instead of defaulting to builder write',
        );
        forceExecFallback = true;
        const execWorker = await p107Manager.spawn(p107Parent, {
          role: 'builder',
          name: 'codex-exec-fallback',
          instruction: 'Run via exec fallback',
          cli: 'Codex CLI',
        });
        await new Promise((r) => setTimeout(r, 20));
        const execEntry = [...p107Buses.values()].find((v) => v.opts.sessionId?.includes(String(execWorker.id)))!;
        execEntry.bus.emit({
          id: 'ev-exec-apr',
          type: 'approval_requested',
          missionId: execEntry.opts.missionId,
          agentInstanceId: execEntry.opts.sessionId!,
          approvalId: 'apr-exec-1',
          approvalType: 'command',
          description: 'Run command in exec fallback',
          timestamp: new Date().toISOString(),
        });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(p107Manager.listPendingApprovals(p107Parent.agentId).length, 0, 'Codex exec fallback must not queue interactive approvals');
        assert.ok(p107Responses.some((r) => r.id === 'apr-exec-1' && r.decision === 'rejected'));

        // 11b. Policy revision drift on parent invalidates pending approval even if caller replays old binding
        forceExecFallback = false;
        const rpcWorker = await p107Manager.spawn(p107Parent, {
          role: 'builder',
          name: 'codex-rpc-worker',
          instruction: 'Run via persistent-rpc',
          cli: 'Codex CLI',
        });
        await new Promise((r) => setTimeout(r, 20));
        const rpcEntry = [...p107Buses.values()].find((v) => v.opts.sessionId?.includes(String(rpcWorker.id)))!;
        rpcEntry.bus.emit({
          id: 'ev-rpc-apr',
          type: 'approval_requested',
          missionId: rpcEntry.opts.missionId,
          agentInstanceId: rpcEntry.opts.sessionId!,
          approvalId: 'apr-rpc-1',
          approvalType: 'command',
          description: 'Run command in persistent-rpc',
          timestamp: new Date().toISOString(),
        });
        await new Promise((r) => setTimeout(r, 15));
        const pendingRpc = p107Manager.listPendingApprovals(p107Parent.agentId);
        assert.equal(pendingRpc.length, 1);
        const aprRpc = pendingRpc[0];
        assert.equal(aprRpc.policyRevision, 3);

        // Policy revision advances on parent -> old approval binding must be rejected
        livePolicyRevision = 4;
        await assert.rejects(
          () => p107Manager.decideWorkerApproval(p107Parent.agentId, aprRpc.approvalId, 'approved', aprRpc),
          (err: any) => err.status === 409 && err.code === 'APPROVAL_BINDING_MISMATCH',
          'Approval decision must fail when authoritative policyRevision drifted since request',
        );
        assert.equal(p107Responses.filter((r) => r.id === 'apr-rpc-1').length, 0);

        // 11c. Early approval_requested emitted BEFORE spawnAgent() resolves (no transport / no providerSessionId yet) must fail closed
        let resolveSpawnHold!: () => void;
        const spawnHoldPromise = new Promise<void>((resolve) => {
          resolveSpawnHold = resolve;
        });
        const earlyResponses: Array<{ id: string; decision: string }> = [];
        let earlyBus!: LocalEventBus;
        let earlyOpts!: SpawnAgentOptions;
        const earlyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-sub-early-'));
        const earlyManager = new ManualSubagentManager({
          dataDir: earlyDir,
          enableApprovalQueue: true,
          resolveParentContextById: (agentId) =>
            agentId === 'p107-parent'
              ? { maxAccessMode: 'workspace-write', workspaceId: 'ws-p107', policyRevision: 3 }
              : undefined,
          runtimeHost: {
            getAccountProfileManager: () => ({ getProfiles: async () => profiles } as any),
            getModelCatalogService: () => ({
              getCachedCatalog: () => models,
              discoverLiveModels: async () => models,
            } as any),
          },
          createAdapter: (_rt, bus) => ({
            configureProfile: () => undefined,
            getSessionTransport: () => 'persistent-rpc',
            spawnAgent: async (options) => {
              earlyBus = bus;
              earlyOpts = options;
              await spawnHoldPromise;
              const sid = options.sessionId || 'early-sess';
              return {
                id: sid,
                agentInstanceId: sid,
                runtimeSessionId: `provider-${sid}`,
                startedAt: new Date().toISOString(),
                endedAt: null,
              };
            },
            respondToApproval: async (reqId, decision) => {
              earlyResponses.push({ id: reqId, decision });
            },
            cancel: async () => undefined,
            shutdown: async () => undefined,
          }),
        });
        try {
          const earlyWorker = await earlyManager.spawn(p107Parent, {
            role: 'builder',
            name: 'codex-early-approval',
            instruction: 'Emit approval before spawnAgent resolves',
            cli: 'Codex CLI',
          });
          await new Promise((r) => setTimeout(r, 20));
          assert.ok(earlyBus && earlyOpts, 'spawnAgent started and subscribed bus before resolving');
          earlyBus.emit({
            id: 'ev-early-apr',
            type: 'approval_requested',
            missionId: earlyOpts.missionId,
            agentInstanceId: earlyOpts.sessionId!,
            approvalId: 'apr-early-1',
            approvalType: 'command',
            description: 'Early approval before transport & providerSessionId exist',
            timestamp: new Date().toISOString(),
          });
          await new Promise((r) => setTimeout(r, 15));
          assert.equal(
            earlyManager.listPendingApprovals(p107Parent.agentId).length,
            0,
            'Early approval_requested before spawnAgent resolves must NOT queue interactive approval',
          );
          assert.ok(
            earlyResponses.some((r) => r.id === 'apr-early-1' && r.decision === 'rejected'),
            'Early approval_requested before transport & providerSessionId must fail closed by rejecting',
          );

          // Now resolve spawnAgent() and verify subsequent approval WITH real transport & providerSessionId succeeds
          resolveSpawnHold();
          await new Promise((r) => setTimeout(r, 20));
          earlyBus.emit({
            id: 'ev-post-spawn-apr',
            type: 'approval_requested',
            missionId: earlyOpts.missionId,
            agentInstanceId: earlyOpts.sessionId!,
            approvalId: 'apr-post-1',
            approvalType: 'command',
            description: 'Approval after transport & providerSessionId established',
            timestamp: new Date().toISOString(),
          });
          await new Promise((r) => setTimeout(r, 15));
          const postPending = earlyManager.listPendingApprovals(p107Parent.agentId);
          assert.equal(postPending.length, 1, 'Approval after spawnAgent establishes transport & providerSessionId queues normally');
          assert.equal(postPending[0].providerSessionId, `provider-${earlyOpts.sessionId}`);
          void earlyWorker;
        } finally {
          resolveSpawnHold();
          await earlyManager.closeAll();
          fs.rmSync(earlyDir, { recursive: true, force: true });
        }
      } finally {
        await p107Manager.closeAll();
        fs.rmSync(p107Dir, { recursive: true, force: true });
      }
    }

    // Verify parent permissionMode inheritance (auto_safe -> builder OpenCode gets auto_safe; full_access clamps child to auto_safe; read-only role stays read_only)
    {
      const permDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-subagent-perm-'));
      let currentParentMode: 'read_only' | 'supervised' | 'auto_safe' | 'full_access' = 'auto_safe';
      const capturedSpawns: Array<{ role?: string; accessMode?: string; permissionMode?: string; isChildWorker?: boolean }> = [];
      const permProfiles: AccountProfile[] = [
        ...profiles,
        {
          id: 'acc-oc',
          runtimeType: 'opencode',
          provider: 'opencode',
          profileName: 'OpenCode',
          authMethod: 'cli_login',
          authStatus: 'connected',
          configDir: permDir,
          supportedModels: [],
          usageScope: 'account',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ];
      const permModels: ModelDescriptor[] = [
        ...models,
        {
          catalogId: 'opencode:acc-oc:deepseek/deepseek-reasoner',
          runtimeId: 'opencode',
          accountProfileId: 'acc-oc',
          providerId: 'opencode',
          runtimeModelId: 'deepseek/deepseek-reasoner',
          displayName: 'DeepSeek Reasoner',
          supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
          supportedReasoning: ['medium', 'high'],
          defaultReasoning: 'high',
          inputModalities: ['text'],
          availability: 'available',
          source: 'discovered',
        },
      ];
      const permManager = new ManualSubagentManager({
        dataDir: permDir,
        runtimeHost: {
          getAccountProfileManager: () => ({ getProfiles: async () => permProfiles } as any),
          getModelCatalogService: () => ({
            getCachedCatalog: () => permModels,
            discoverLiveModels: async () => permModels,
          } as any),
        },
        resolveParentContextById: () => ({
          workspaceId: 'ws-perm',
          policyRevision: 1,
          maxAccessMode: currentParentMode === 'read_only' ? 'read-only' : 'workspace-write',
          permissionMode: currentParentMode,
        }),
        createAdapter: (_rt, bus) => ({
          configureProfile() {},
          async spawnAgent(opts: any) {
            capturedSpawns.push({
              role: opts.role,
              accessMode: opts.accessMode,
              permissionMode: opts.permissionMode,
              isChildWorker: opts.isChildWorker,
            });
            setTimeout(() => {
              bus.emit({
                id: 'ev-perm-done',
                type: 'task_completed',
                missionId: opts.missionId,
                taskId: opts.taskId,
                agentInstanceId: opts.sessionId!,
                result: 'done',
                timestamp: new Date().toISOString(),
              });
            }, 5);
            return {
              id: opts.sessionId!,
              agentInstanceId: opts.sessionId!,
              runtimeSessionId: `prov-${opts.sessionId}`,
              startedAt: new Date().toISOString(),
              endedAt: null,
            };
          },
          async cancel() {},
          async shutdown() {},
        }),
      });
      try {
        const permParent = {
          agentId: 'parent-perm-1',
          cwd: permDir,
          name: 'Codex Coordinator',
          runtimeType: 'codex',
          workspaceId: 'ws-perm',
          policyRevision: 1,
          maxAccessMode: 'workspace-write' as const,
          permissionMode: 'auto_safe' as const,
        };
        const spawnedAuto = await permManager.spawn(permParent, {
          name: 'oc-builder-auto',
          role: 'builder',
          accessMode: 'workspace-write',
          cli: 'opencode',
          instruction: 'Edit docs under auto_safe',
        });
        await permManager.awaitSubagents(permParent.agentId, { agentId: String(spawnedAuto.id), timeoutMs: 3_000 });
        assert.equal(capturedSpawns[0]?.permissionMode, 'auto_safe', 'builder subagent inherits parent auto_safe');
        assert.equal(capturedSpawns[0]?.isChildWorker, true, 'subagent always sets isChildWorker=true');

        currentParentMode = 'full_access';
        const spawnedFull = await permManager.spawn(permParent, {
          name: 'oc-builder-full',
          role: 'builder',
          accessMode: 'workspace-write',
          cli: 'opencode',
          instruction: 'Edit docs under parent full_access',
        });
        await permManager.awaitSubagents(permParent.agentId, { agentId: String(spawnedFull.id), timeoutMs: 3_000 });
        assert.equal(capturedSpawns[1]?.permissionMode, 'auto_safe', 'parent full_access clamps child builder to auto_safe (never full_access)');

        const spawnedReader = await permManager.spawn(permParent, {
          name: 'oc-reader',
          role: 'researcher',
          cli: 'opencode',
          instruction: 'Read files only',
        });
        await permManager.awaitSubagents(permParent.agentId, { agentId: String(spawnedReader.id), timeoutMs: 3_000 });
        assert.equal(capturedSpawns[2]?.permissionMode, 'read_only', 'read-only subagent stays read_only even under parent full_access');
      } finally {
        await permManager.closeAll();
        fs.rmSync(permDir, { recursive: true, force: true });
      }
    }

    // Verify persistence reloads cleanly in a new manager instance
    const reloaded = new ManualSubagentManager({ dataDir });
    const reloadedSwarm = reloaded.readSwarmState({
      id: parent.agentId,
      name: parent.name,
      runtimeType: parent.runtimeType,
      model: parent.model,
    });
    assert.equal(reloadedSwarm?.members.length, 3);

    // Inactive history must not exhaust the roster across turns.
    const rotation={...parent,agentId:'rotation-test'};
    let oldest='';
    for(let i=0;i<17;i++){
      const item=await manager.spawn(rotation,{name:'test-'+i,instruction:'Check',cli:'Codex CLI'});
      if(!i) oldest=String(item.id);
      const done=await manager.awaitSubagents(rotation.agentId,{agentId:item.id,timeoutMs:3000});
      assert.equal(done.completed,true);
    }
    assert.equal(manager.list(rotation.agentId).archivedCount,1);
    assert.equal((manager.list(rotation.agentId).subagents as unknown[]).length,16);
    assert(manager.readSubagentTranscript(rotation.agentId,oldest)?.messages.length);
    const finished=(manager.list(rotation.agentId).subagents as {id:string}[])[0];
    assert.throws(()=>manager.archiveSubagent(parent.agentId,finished.id),/Unknown worker/);
    assert(manager.archiveSubagent(rotation.agentId,finished.id).archived);
    assert(manager.readSubagentTranscript(rotation.agentId,finished.id)?.messages.length);
    assert.equal(manager.list(rotation.agentId).archivedCount,2);

    // cleanup(), dismissal persistence, and stop(cleanupInactive)
    const cleanupResult = manager.cleanup(rotation.agentId, {
      includeArchived: true,
      dismissNativeIds: ['AAAA-1111', 'aaaa-1111', 'bbbb-2222'],
    });
    assert.equal(cleanupResult.cleanedManaged.length, 15);
    assert.equal(cleanupResult.clearedArchived, 2);
    assert.deepEqual(cleanupResult.dismissedNative, ['aaaa-1111', 'bbbb-2222']);
    assert.equal(cleanupResult.remainingActive, 0);
    assert.deepEqual([...manager.getDismissedSubagentIds(rotation.agentId)].sort(), ['aaaa-1111', 'bbbb-2222']);
    manager.unDismissSubagentIds(rotation.agentId, ['AAAA-1111']);
    assert.deepEqual([...manager.getDismissedSubagentIds(rotation.agentId)], ['bbbb-2222']);

    // Minimal persisted state created when dismissing native IDs / bg tasks for native-only parent
    const nativeOnlyParentId = 'native-only-parent-1';
    const nativeCleanup = manager.cleanup(nativeOnlyParentId, { dismissNativeIds: ['cccc-3333'] });
    assert.deepEqual(nativeCleanup.dismissedNative, ['cccc-3333']);
    manager.dismissBackgroundTask(nativeOnlyParentId, 'sess/DEV-9');
    const reloadedCleanup = new ManualSubagentManager({ dataDir });
    assert.equal(reloadedCleanup.getDismissedSubagentIds(nativeOnlyParentId).has('cccc-3333'), true);
    assert.equal(reloadedCleanup.getDismissedBackgroundTaskIds(nativeOnlyParentId).has('sess/dev-9'), true);

    // stop() with cleanupInactive removes inactive worker without archiving
    const stopTarget = await manager.spawn(rotation, { name: 'cleanup-stop', instruction: 'Check', cli: 'Codex CLI' });
    await manager.awaitSubagents(rotation.agentId, { agentId: stopTarget.id, timeoutMs: 3000 });
    manager.stop(rotation.agentId, { agentId: stopTarget.id, cleanupInactive: true });
    assert.equal((manager.list(rotation.agentId).subagents as unknown[]).length, 0);
    assert.equal(manager.list(rotation.agentId).archivedCount, 0);

    // Regression: generic placeholder task_completed result does not overwrite streamedText
    {
      const phDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-subagent-ph-'));
      let phBus!: LocalEventBus;
      const claudeProfile: AccountProfile = {
        id: 'acc-claude',
        runtimeType: 'claude_code',
        provider: 'anthropic',
        profileName: 'Claude Code',
        authMethod: 'cli_login',
        authStatus: 'connected',
        configDir: phDir,
        supportedModels: [],
        usageScope: 'account',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const claudeModels: ModelDescriptor[] = [
        {
          catalogId: 'claude_code:acc-claude:claude-sonnet-4-6',
          runtimeId: 'claude_code',
          accountProfileId: 'acc-claude',
          providerId: 'anthropic',
          runtimeModelId: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6',
          supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
          supportedReasoning: ['medium', 'high'],
          defaultReasoning: 'medium',
          inputModalities: ['text'],
          availability: 'available',
          source: 'discovered',
        },
      ];
      const phManager = new ManualSubagentManager({
        dataDir: phDir,
        runtimeHost: {
          getAccountProfileManager: () => ({ getProfiles: async () => [claudeProfile] } as any),
          getModelCatalogService: () => ({
            getCachedCatalog: () => claudeModels,
            discoverLiveModels: async () => claudeModels,
          } as any),
        },
        createAdapter: (_rt, bus) => {
          phBus = bus;
          return {
            configureProfile: () => {},
            spawnAgent: async (opts) => {
              setTimeout(() => {
                phBus.emit({ id: 'd1', type: 'text_delta', missionId: opts.missionId, agentInstanceId: opts.sessionId!, content: 'Real streamed answer', timestamp: new Date().toISOString() });
                phBus.emit({ id: 'tc1', type: 'agent_tool_call', missionId: opts.missionId, agentInstanceId: opts.sessionId!, toolCallId: 'atc-1', toolName: 'read_file', args: { path: 'a.ts' }, timestamp: new Date().toISOString() } as any);
                phBus.emit({ id: 'e1', type: 'agent_error', missionId: opts.missionId, agentInstanceId: opts.sessionId!, error: 'transient warning', timestamp: new Date().toISOString() } as any);
                phBus.emit({ id: 'done1', type: 'task_completed', missionId: opts.missionId, taskId: opts.taskId, agentInstanceId: opts.sessionId!, result: 'Claude task completed', timestamp: new Date().toISOString() });
              }, 10);
              return { id: opts.sessionId!, agentInstanceId: opts.sessionId!, runtimeSessionId: 'claude-ph-1', startedAt: new Date().toISOString(), endedAt: null };
            },
            cancel: async () => {},
            shutdown: async () => {},
          };
        },
      });
      try {
        const phParent = { ...parent, agentId: 'placeholder-parent' };
        const spawned = await phManager.spawn(phParent, { name: 'ph-worker', instruction: 'Test placeholder', cli: 'Claude Code' });
        await phManager.awaitSubagents(phParent.agentId, { agentId: String(spawned.id), timeoutMs: 3000 });
        const transcript = phManager.readSubagentTranscript(phParent.agentId, String(spawned.id));
        const assistant = transcript?.messages.find((m) => m.role === 'assistant');
        assert.equal(assistant?.text, 'Real streamed answer');
        assert.equal(assistant?.tools?.[0]?.id, 'atc-1');
      } finally {
        await phManager.closeAll();
        fs.rmSync(phDir, { recursive: true, force: true });
      }
    }

    console.log('Manual cross-CLI subagent tests passed.');
  } finally {
    await manager.closeAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

void run();

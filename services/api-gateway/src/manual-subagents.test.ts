import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AccountProfile, ModelDescriptor, RuntimeType } from '@atris-agent-code/domain';
import type { LocalEventBus } from '@atris-agent-code/event-bus';
import type { SpawnAgentOptions } from '@atris-agent-code/runtime-host';
import { buildAntigravityToolItem } from './manual-antigravity-bridge';
import { ManualSubagentManager, mergeSwarmSummaries, type ManualSubagentAdapter } from './manual-subagents';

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

    // Spawn Codex GPT-5.2 medium worker from an Antigravity parent session.
    const spawned = await manager.spawn(parent, {
      role: 'worker',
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
    assert.match(swarm.members[1].model || '', /Codex · GPT-5\.2 Codex \(medium\)/);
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

    const inlineTools = manager.buildSubagentToolItems(parent.agentId);
    assert.equal(inlineTools.length, 1);
    assert.equal(inlineTools[0].subagent?.conversationId, spawned.id);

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
          model: 'Codex · GPT-5.2 Codex (medium)',
        }),
      },
    );
    assert.equal(parsedCard.subagent?.conversationId, spawned.id);
    assert.equal(parsedCard.subagent?.role, 'codex-worker');
    assert.equal(parsedCard.subagent?.typeName, 'Codex');
    assert.equal(parsedCard.subagent?.model, 'Codex · GPT-5.2 Codex (medium)');

    // Verify mergeSwarmSummaries preserves native + managed workers and sums latestBoardSeq
    const merged = mergeSwarmSummaries(
      {
        title: 'Native Swarm',
        members: [{ name: 'coordinator', conversationId: 'native-coord', role: 'coordinator', state: 'working' }],
        subagents: [],
        totalBoardCount: 2,
        latestBoardSeq: 10,
      },
      swarm,
    );
    assert.ok(merged);
    assert.equal(merged.members.length, 2);
    assert.equal(merged.totalBoardCount, 6);
    assert.equal(merged.latestBoardSeq, 14, 'latestBoardSeq sums native + managed so managed updates always surface');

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

    // (2) Verify read-only parent cannot spawn workspace-write subagent and forces read-only for default worker role
    const readOnlyParent = { ...parent, agentId: 'manual-ro-parent', maxAccessMode: 'read-only' as const };
    await assert.rejects(
      () => manager.spawn(readOnlyParent, {
        role: 'worker',
        instruction: 'Try to edit files',
        accessMode: 'workspace-write',
        cli: 'Codex CLI',
      }),
      (err: any) => err.status === 403,
      'Read-only parent must reject explicit workspace-write subagent',
    );
    const roDefaultSpawn = await manager.spawn(readOnlyParent, {
      role: 'worker',
      name: 'ro-worker',
      instruction: 'Inspect repo safely',
      cli: 'Codex CLI',
    });
    assert.equal(roDefaultSpawn.accessMode, 'read-only', 'Read-only parent must clamp worker role default to read-only');
    await manager.awaitSubagents(readOnlyParent.agentId, { agentId: String(roDefaultSpawn.id), timeoutMs: 3_000 });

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

        // question_asked records statusMessage + board + rejects headless question
        activeBus.emit({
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
        });
        assert.equal(questionsRejected.length, 1);
        lifeSwarm = lifeManager.readSwarmState({ id: lifeParent.agentId, name: lifeParent.name, runtimeType: lifeParent.runtimeType });
        assert.match(lifeSwarm?.members.find((m) => m.name === 'interactive-worker')?.statusMessage || '', /Which branch\?/);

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

    // Verify persistence reloads cleanly in a new manager instance
    const reloaded = new ManualSubagentManager({ dataDir });
    const reloadedSwarm = reloaded.readSwarmState({
      id: parent.agentId,
      name: parent.name,
      runtimeType: parent.runtimeType,
      model: parent.model,
    });
    assert.equal(reloadedSwarm?.members.length, 3);

    console.log('Manual cross-CLI subagent tests passed.');
  } finally {
    await manager.closeAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

void run();

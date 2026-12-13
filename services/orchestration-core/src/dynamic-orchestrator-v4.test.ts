import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '@atris-agent-code/database';
import { migrateDatabase, type AtrisDatabase } from '@atris-agent-code/database';
import { LocalEventBus, registerSupervisorTurnRunner, unregisterSupervisorTurnRunner } from '@atris-agent-code/event-bus';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import { WorkspaceManager } from '@atris-agent-code/workspace-manager';
import { compileTaskBrief, validateTaskBrief } from './task-brief';
import { inferQualityVerdict } from './quality-gate';
import { extractPromptDirectModelRoute, promptRequestsOrchestration } from './request-policy';
import { OrchestratorV2 } from './orchestrator-v2';

function createTestEnv() {
  const sqlite = new Database(':memory:');
  migrateDatabase(sqlite as any);
  const db = drizzle(sqlite, { schema }) as unknown as AtrisDatabase;
  const eventBus = new LocalEventBus();
  const manager = new WorkspaceManager(db, eventBus);
  return { sqlite, db, eventBus, manager };
}

async function runTests() {
  // 1. TaskBriefCompiler & TaskBriefValidator tests
  {
    const compiled = compileTaskBrief({
      objective: 'Eliminate duplicate session restoration lookups',
      role: 'builder',
      scope: {
        allowedPaths: ['src/auth/session.ts', 'tests/auth/session.test.ts'],
        nonGoals: ['Do not change login UI'],
      },
      context: {
        artifactRefs: ['art-research-1'],
        relevantFiles: ['src/auth/session.ts'],
      },
      deliverables: ['Minimal diff + regression test'],
      acceptanceCriteria: ['Single profile request per restoration'],
      accessMode: 'workspace-write',
    });
    assert.match(compiled, /MISSION/);
    assert.match(compiled, /src\/auth\/session\.ts/);
    assert.match(compiled, /Do not change login UI/);
    assert.match(compiled, /Single profile request per restoration/);

    const cloneValidation = validateTaskBrief(
      { objective: 'Analyze AtrisAgent and overhaul orchestrator', role: 'builder' },
      {
        rawUserRequest: 'Analyze AtrisAgent and overhaul orchestrator',
        existingSiblings: [{ role: 'researcher', objective: 'Analyze AtrisAgent and overhaul orchestrator' }],
        totalDelegations: 2,
      },
    );
    assert.equal(cloneValidation.issues.some((i) => i.code === 'raw_prompt_clone'), true);

    const overlapValidation = validateTaskBrief(
      {
        objective: 'Update auth handler',
        role: 'builder',
        scope: { allowedPaths: ['src/auth/login.ts'] },
      },
      {
        rawUserRequest: 'Overhaul auth',
        existingSiblings: [{ role: 'builder', objective: 'Update auth middleware', allowedPaths: ['src/auth/**'] }],
        totalDelegations: 2,
      },
    );
    assert.equal(overlapValidation.issues.some((i) => i.code === 'overlapping_write_scope'), true);
    console.log('[PASS] TaskBriefCompiler & TaskBriefValidator');
  }

  // 2. Request policy false-positive guards
  {
    assert.equal(promptRequestsOrchestration('Explain how our orchestrator works'), false);
    assert.equal(promptRequestsOrchestration('AtrisAgent projesindeki orchestrator yapısını anlat'), false);
    assert.equal(promptRequestsOrchestration('Worker olarak GPT 6.2 Sol medium (Codex CLI) başlat'), true);
    assert.equal(promptRequestsOrchestration('Use Codex for backend and Claude for frontend'), true);

    const catalog = [
      {
        catalogId: 'codex:acc-1:gpt-6.2-sol',
        accountProfileId: 'acc-1',
        runtimeId: 'codex' as const,
        runtimeModelId: 'gpt-6.2-sol',
        displayName: 'GPT-6.2-Sol',
        supportedReasoning: ['low', 'medium', 'high'] as const,
        defaultReasoning: 'medium' as const,
        supportedRoles: ['builder', 'researcher', 'reviewer', 'qa'] as const,
      },
    ];
    assert.equal(
      extractPromptDirectModelRoute('Fix the Codex adapter bug in codex-adapter.ts', catalog, 'builder'),
      undefined,
      'incidental mention of Codex adapter does not hijack model selection',
    );
    const explicit = extractPromptDirectModelRoute('Codex CLI ile GPT 6.2 Sol medium kullanarak bu testi düzelt', catalog, 'builder');
    assert.equal(explicit?.modelCatalogId, 'codex:acc-1:gpt-6.2-sol');
    assert.equal(explicit?.reasoningLevel, 'medium');
    console.log('[PASS] Request policy false-positive guards');
  }

  // 3. Quality gate blocked_by_env vs code fail classification
  {
    const envBlocked = inferQualityVerdict(
      'reviewer',
      JSON.stringify({
        type: 'quality_result',
        version: 1,
        role: 'reviewer',
        verdict: 'fail',
        summary: 'Builder değişiklikleri doğrulanamadığı için inceleme onayı verilemedi.',
        findings: [
          'Çalışma alanı erişim politikası Git ve dosya okuma komutlarını engelledi (rejected: blocked by policy).',
          'AtrisBridge sorgusu MCP -32603 hatası verdi.',
        ],
        evidence: [],
      }),
    );
    assert.ok(envBlocked);
    assert.equal(envBlocked.passed, false);
    assert.equal(envBlocked.envBlocked, true);
    assert.equal(envBlocked.verdictKind, 'blocked_by_env');

    const realFail = inferQualityVerdict(
      'reviewer',
      JSON.stringify({
        type: 'quality_result',
        version: 1,
        role: 'reviewer',
        verdict: 'fail',
        summary: 'Unit tests failed due to null reference in auth.ts.',
        findings: ['TypeError in src/auth.ts:42 when token is empty'],
        evidence: ['npm test exited with code 1'],
      }),
    );
    assert.ok(realFail);
    assert.equal(realFail.passed, false);
    assert.equal(realFail.envBlocked, false);
    assert.equal(realFail.verdictKind, 'fail');
    console.log('[PASS] Quality gate blocked_by_env vs code fail classification');
  }

  // 4. Direct single-agent read-only question does NOT dispatch writable builder
  {
    const { sqlite, db, eventBus, manager } = createTestEnv();
    try {
      const ws = await manager.createWorkspace({ name: 'ws-ro', path: process.cwd(), gitInitialized: false });
      const mission = await manager.createMission({
        workspaceId: ws.id,
        title: 'Explain orchestrator',
        description: 'Explain how the orchestrator works',
        executionMode: 'autonomous',
        automationPolicy: { profile: 'auto', strategy: 'standard', overrides: {} },
      });
      const orchestrator = new OrchestratorV2({ workspacePath: process.cwd() }, eventBus, db, manager);
      const started = await orchestrator.startMission(mission.id, 'Explain how the orchestrator works', {
        orchestrationMode: 'prompt_driven',
      });
      assert.equal(started.tasks.length, 1);
      assert.equal(started.tasks[0].assignedRole, 'researcher', 'read-only question dispatches read-only researcher, not writable builder');
      orchestrator.dispose();
    } finally {
      sqlite.close();
    }
    console.log('[PASS] Direct single-agent read-only question stays read-only');
  }

  // 5. Reviewer blocked_by_env triggers env recovery with Review Pack instead of killing mission
  {
    const { sqlite, db, eventBus, manager } = createTestEnv();
    const events: AgentEvent[] = [];
    eventBus.on('*', (e) => { events.push(e); });
    (manager as any).buildTaskReviewPack = async (taskId: string) => ({
      taskId,
      worktreePath: process.cwd(),
      changedFiles: [{ path: 'src/app.ts', status: 'modified', additions: 5, deletions: 1 }],
      diffStat: { filesChanged: 1, additions: 5, deletions: 1, summary: '1 file changed, +5/-1' },
      unifiedDiff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new',
      contentHash: 'abc12345hash',
    });
    try {
      const ws = await manager.createWorkspace({ name: 'ws-env', path: process.cwd(), gitInitialized: false });
      const mission = await manager.createMission({
        workspaceId: ws.id,
        title: 'Env recovery',
        description: 'Implement feature',
        executionMode: 'autonomous',
        automationPolicy: { profile: 'auto', strategy: 'standard', overrides: {} },
      });
      const planId = 'plan-env-recovery';
      await manager.updateMission(mission.id, { planId, status: 'running' });
      const builder = await manager.createTask({
        missionId: mission.id,
        planId,
        title: 'Builder lane',
        description: 'Implement feature',
        status: 'done',
        priority: 'high',
        assignedRole: 'builder',
        assignedAgentId: 'agent-b1',
        requiredCapabilities: ['implementation'],
        dependsOn: [],
      });
      const reviewer = await manager.createTask({
        missionId: mission.id,
        planId,
        title: 'Reviewer lane',
        description: 'Review Builder lane',
        status: 'running',
        priority: 'high',
        assignedRole: 'reviewer',
        assignedAgentId: 'agent-r1',
        requiredCapabilities: ['code-review'],
        dependsOn: [builder.id],
      });
      const orchestrator = new OrchestratorV2({ workspacePath: process.cwd(), maxEnvRecoveryRetries: 1 }, eventBus, db, manager);
      await orchestrator.handleTaskCompleted({
        id: 'evt-env-1',
        type: 'task_completed',
        missionId: mission.id,
        taskId: reviewer.id,
        agentInstanceId: 'agent-r1',
        result: JSON.stringify({
          type: 'quality_result',
          version: 1,
          role: 'reviewer',
          verdict: 'blocked_by_env',
          summary: 'git diff --stat rejected: blocked by policy',
          findings: ['sandbox blocked git command'],
          evidence: [],
        }),
        timestamp: new Date().toISOString(),
      });
      const missionAfter = await manager.getMission(mission.id);
      const reviewerAfter = await manager.getTask(reviewer.id);
      assert.notEqual(missionAfter?.status, 'failed', 'env block must not kill mission on first occurrence');
      assert.equal(reviewerAfter?.status, 'running', 'reviewer is re-dispatched with pre-computed Review Pack');
      assert.match(reviewerAfter?.description || '', /ATRIS_REVIEW_PACK_START/);
      assert.ok(events.some((e) => e.type === 'supervisor_decision' && e.kind === 'recover_env'));
      assert.ok(events.some((e) => e.type === 'task_outcome_recorded' && e.verdict === 'blocked_by_env'));
      orchestrator.dispose();
    } finally {
      sqlite.close();
    }
    console.log('[PASS] Reviewer blocked_by_env triggers env recovery with Review Pack');
  }

  // 6. Reviewer real code fail triggers bounded Builder revision without cancelling parallel sibling lane
  {
    const { sqlite, db, eventBus, manager } = createTestEnv();
    const events: AgentEvent[] = [];
    eventBus.on('*', (e) => { events.push(e); });
    try {
      const ws = await manager.createWorkspace({ name: 'ws-rev', path: process.cwd(), gitInitialized: false });
      const mission = await manager.createMission({
        workspaceId: ws.id,
        title: 'Bounded revision',
        description: 'Backend and Frontend work',
        executionMode: 'autonomous',
        automationPolicy: { profile: 'auto', strategy: 'standard', overrides: {} },
      });
      const planId = 'plan-bounded-rev';
      await manager.updateMission(mission.id, { planId, status: 'running' });
      const backendBuilder = await manager.createTask({
        missionId: mission.id,
        planId,
        title: 'Backend Builder',
        description: 'Implement backend auth',
        status: 'done',
        priority: 'high',
        assignedRole: 'builder',
        assignedAgentId: 'agent-b-be',
        worktreeId: 'C:\\temp\\wt-be',
        requiredCapabilities: ['implementation'],
        dependsOn: [],
      });
      const backendReviewer = await manager.createTask({
        missionId: mission.id,
        planId,
        title: 'Backend Reviewer',
        description: 'Review backend auth',
        status: 'running',
        priority: 'high',
        assignedRole: 'reviewer',
        assignedAgentId: 'agent-r-be',
        requiredCapabilities: ['code-review'],
        dependsOn: [backendBuilder.id],
      });
      const backendQa = await manager.createTask({
        missionId: mission.id,
        planId,
        title: 'Backend QA',
        description: 'Test backend auth',
        status: 'planned',
        priority: 'high',
        assignedRole: 'qa',
        requiredCapabilities: ['testing'],
        dependsOn: [backendReviewer.id],
      });
      const frontendBuilder = await manager.createTask({
        missionId: mission.id,
        planId,
        title: 'Frontend Builder',
        description: 'Implement frontend layout',
        status: 'running',
        priority: 'high',
        assignedRole: 'builder',
        assignedAgentId: 'agent-b-fe',
        requiredCapabilities: ['implementation'],
        dependsOn: [],
      });

      const orchestrator = new OrchestratorV2({ workspacePath: process.cwd(), maxBuilderRevisions: 2 }, eventBus, db, manager);
      await orchestrator.handleTaskCompleted({
        id: 'evt-rev-1',
        type: 'task_completed',
        missionId: mission.id,
        taskId: backendReviewer.id,
        agentInstanceId: 'agent-r-be',
        result: JSON.stringify({
          type: 'quality_result',
          version: 1,
          role: 'reviewer',
          verdict: 'fail',
          summary: 'Missing token expiry validation in session.ts.',
          findings: ['src/session.ts:24 does not reject expired JWTs'],
          evidence: ['src/session.ts:24'],
        }),
        timestamp: new Date().toISOString(),
      });

      const beBuilderAfter = await manager.getTask(backendBuilder.id);
      const beReviewerAfter = await manager.getTask(backendReviewer.id);
      const beQaAfter = await manager.getTask(backendQa.id);
      const feBuilderAfter = await manager.getTask(frontendBuilder.id);
      const missionAfter = await manager.getMission(mission.id);

      assert.equal(missionAfter?.status, 'revising');
      assert.equal(beBuilderAfter?.status, 'running', 'Backend builder re-dispatched for revision round #1');
      assert.equal(beBuilderAfter?.worktreeId, 'C:\\temp\\wt-be', 'Backend builder reuses same worktree');
      assert.match(beBuilderAfter?.description || '', /Revision Round #1\/2/);
      assert.equal(beReviewerAfter?.status, 'planned', 'Backend reviewer reset to planned until revision finishes');
      assert.equal(beQaAfter?.status, 'planned', 'Backend QA remains planned');
      assert.equal(feBuilderAfter?.status, 'running', 'Independent Frontend builder lane is NOT cancelled');
      assert.ok(events.some((e) => e.type === 'revision_requested' && e.taskId === backendBuilder.id));
      assert.ok(events.some((e) => e.type === 'supervisor_decision' && e.kind === 'revise'));
      orchestrator.dispose();
    } finally {
      sqlite.close();
    }
    console.log('[PASS] Bounded Builder revision preserves sibling lanes and worktree');
  }

  // 7. Dynamic Supervisor re-entry after Researcher completes refines planned Builder brief
  {
    const { sqlite, db, eventBus, manager } = createTestEnv();
    const events: AgentEvent[] = [];
    eventBus.on('*', (e) => { events.push(e); });
    const reentryRunner = async (req: { phase?: string; prompt: string }) => {
      if (req.phase === 'reentry') {
        const afterBuilders = req.prompt.split('Planned Builder tasks awaiting dispatch:')[1] || '';
        const match = afterBuilders.match(/"taskId":"([^"]+)"/);
        const builderId = match?.[1] || '';
        return JSON.stringify({
          decisionSummary: 'Refined Builder brief with exact auth file from Researcher findings.',
          refinements: [
            {
              taskId: builderId,
              objective: 'Deduplicate profile fetches in src/auth/session.ts',
              allowedPaths: ['src/auth/session.ts'],
              nonGoals: ['Do not modify CSS'],
              relevantFiles: ['src/auth/session.ts'],
              deliverables: ['Updated session.ts and unit test'],
              acceptanceCriteria: ['Only one profile fetch on restore'],
            },
          ],
        });
      }
      return JSON.stringify({ action: 'respond', response: 'ok' });
    };
    registerSupervisorTurnRunner(reentryRunner);
    try {
      const ws = await manager.createWorkspace({ name: 'ws-reentry', path: process.cwd(), gitInitialized: false });
      const mission = await manager.createMission({
        workspaceId: ws.id,
        title: 'Dynamic reentry',
        description: 'Improve auth',
        executionMode: 'autonomous',
        automationPolicy: { profile: 'auto', strategy: 'standard', overrides: {} },
      });
      const planId = 'plan-reentry';
      await manager.updateMission(mission.id, { planId, status: 'running' });
      const researcher = await manager.createTask({
        missionId: mission.id,
        planId,
        title: 'Research auth',
        description: 'Inspect auth latency',
        status: 'running',
        priority: 'medium',
        assignedRole: 'researcher',
        assignedAgentId: 'agent-res-1',
        requiredCapabilities: ['read_file'],
        dependsOn: [],
      });
      const builder = await manager.createTask({
        missionId: mission.id,
        planId,
        title: 'Builder auth',
        description: 'Initial broad objective',
        status: 'planned',
        priority: 'high',
        assignedRole: 'builder',
        requiredCapabilities: ['implementation'],
        dependsOn: [researcher.id],
      });
      const orchestrator = new OrchestratorV2({ workspacePath: process.cwd() }, eventBus, db, manager);
      await orchestrator.handleTaskCompleted({
        id: 'evt-res-1',
        type: 'task_completed',
        missionId: mission.id,
        taskId: researcher.id,
        agentInstanceId: 'agent-res-1',
        result: 'Found 3 duplicate sequential profile calls in src/auth/session.ts.',
        timestamp: new Date().toISOString(),
      });
      const updatedBuilder = await manager.getTask(builder.id);
      assert.match(updatedBuilder?.description || '', /Deduplicate profile fetches in src\/auth\/session\.ts/);
      assert.match(updatedBuilder?.description || '', /Do not modify CSS/);
      assert.ok(events.some((e) => e.type === 'supervisor_decision' && e.kind === 'replan'));
      orchestrator.dispose();
    } finally {
      unregisterSupervisorTurnRunner(reentryRunner);
      sqlite.close();
    }
    console.log('[PASS] Dynamic Supervisor re-entry refines Builder brief after Research');
  }

  console.log('--- Dynamic Orchestrator V4 Tests Complete: all passed ---');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

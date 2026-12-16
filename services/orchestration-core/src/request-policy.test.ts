import assert from 'node:assert/strict';
import { normalizeOrchestratorRequestOptions, type ModelRouteCandidate, type OrchestratorDecision } from '@atris-agent-code/domain';
import { buildSupervisorDecisionPrompt, decisionToTaskPlan, fallbackSupervisorDecision, normalizeSupervisorDecision, parseSupervisorDecision, type SupervisorTurnContext } from './supervisor-turn';
import { effectiveWorkMode, extractPromptDirectModelRoute, promptRequestsOrchestration } from './request-policy';
import { OrchestratorV2 } from './orchestrator-v2';
import { LocalEventBus, registerSupervisorTurnRunner, unregisterSupervisorTurnRunner } from '@atris-agent-code/event-bus';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '@atris-agent-code/database';
import { migrateDatabase, type AtrisDatabase } from '@atris-agent-code/database';
import { WorkspaceManager } from '@atris-agent-code/workspace-manager';

const context: SupervisorTurnContext = { turnId: 'turn', userMessage: 'Build the feature', conversationContext: '', workspaceContext: '' };
const execute: OrchestratorDecision = { turnId: 'turn', action: 'execute', delegations: [
  { id: 'research', role: 'researcher', objective: 'Inspect requirements', requiredCapabilities: ['write_to_file'] },
  { id: 'builder', role: 'builder', objective: 'Implement', requiredCapabilities: ['implementation'], dependsOnDelegationIds: ['research'] },
] };
assert.deepEqual(normalizeOrchestratorRequestOptions({}), { workMode: 'auto', teamLaunch: 'automatic', attachmentIds: [] });
assert.deepEqual(normalizeOrchestratorRequestOptions({ orchestrationMode: 'prompt_driven' }), { workMode: 'auto', teamLaunch: 'automatic', attachmentIds: [], orchestrationMode: 'prompt_driven' });
assert.deepEqual(normalizeOrchestratorRequestOptions({ orchestrationMode: 'fixed' }), { workMode: 'auto', teamLaunch: 'automatic', attachmentIds: [], orchestrationMode: 'fixed' });
assert.throws(() => normalizeOrchestratorRequestOptions({ orchestrationMode: 'invalid' as any }));
for (const field of ['workMode', 'teamLaunch', 'attachmentIds']) {
  assert.throws(() => normalizeOrchestratorRequestOptions({ [field]: null } as any));
}
const research = normalizeSupervisorDecision(execute, { ...context, workMode: 'research', explicitTargetRole: 'builder' });
assert.equal(research.action, 'delegate');
assert(decisionToTaskPlan(research).every((task) => task.role === 'researcher' && !task.requiredCapabilities.includes('write_to_file')));
const preview = normalizeSupervisorDecision(execute, { ...context, workMode: 'plan' });
assert.equal(preview.action, 'plan_only');
assert(decisionToTaskPlan(preview).some((task) => task.role === 'builder'));
assert.equal(normalizeSupervisorDecision({ ...research, action: 'delegate' }, { ...context, userMessage: 'Research this', workMode: 'execute' }).action, 'execute');
assert.equal(normalizeSupervisorDecision(execute, { ...context, userMessage: 'Analyze the changes then wait for my approval' }).action, 'delegate');
assert.equal(effectiveWorkMode('auto', 'Show a plan without implementing'), 'plan');
assert.equal(effectiveWorkMode('auto', 'Show a plan, do not implement'), 'plan');
assert.equal(effectiveWorkMode('auto', 'Build the feature', 'plan'), 'plan');
assert.equal(effectiveWorkMode('auto', 'Analiz et, sonra bekle.'), 'research');
assert.equal(effectiveWorkMode('auto', 'Bunu analiz et ve benden cevap bekle.'), 'research');
assert.equal(effectiveWorkMode('execute', 'Build the feature', 'plan'), 'plan', 'the explicit /plan command cannot inherit execution mode');
assert.equal(effectiveWorkMode('execute', 'Analyze then wait'), 'execute', 'explicit mode is the override');
assert.equal(normalizeSupervisorDecision(fallbackSupervisorDecision({ ...context, workMode: 'research' }), { ...context, workMode: 'research' }).action, 'delegate');
assert.equal(normalizeSupervisorDecision(fallbackSupervisorDecision({ ...context, workMode: 'plan' }), { ...context, workMode: 'plan' }).action, 'plan_only');
for (const action of ['respond', 'clarify'] as const) {
  assert.equal(normalizeSupervisorDecision({ turnId: 'turn', action, delegations: [] }, { ...context, teamLaunch: 'confirm' }).action, action);
}
assert(buildSupervisorDecisionPrompt({ ...context, teamLaunch: 'confirm', workMode: 'plan' }).includes('no workers, writes or execution'));

// Prompt-driven orchestration detection tests
assert.equal(promptRequestsOrchestration('Fix the login button styling'), false);
assert.equal(promptRequestsOrchestration('Bu repodaki auth bugını düzelt'), false);
assert.equal(promptRequestsOrchestration('Orchestrator olmasın, tek agent her şeyi yapsın'), false);
assert.equal(promptRequestsOrchestration('Do not use subagents, just fix the bug'), false);
assert.equal(promptRequestsOrchestration('worker olarak subagent oluştur ve subagent GPT 5.2 medium olsun (Codex cli)'), true);
assert.equal(promptRequestsOrchestration('Spawn a Codex worker subagent to refactor the parser'), true);
assert.equal(promptRequestsOrchestration('Orchestrator kullanarak 2 paralel researcher başlat'), true);
assert.equal(promptRequestsOrchestration('@Builder codex ile yazsın, @Reviewer claude ile incelesin'), true);
assert.equal(promptRequestsOrchestration('Show a plan', { workMode: 'plan' }), true);

// Direct model/CLI extraction from prompt
const catalog: ModelRouteCandidate[] = [
  {
    catalogId: 'codex:acc-codex:gpt-5.2-codex',
    accountProfileId: 'acc-codex',
    runtimeId: 'codex',
    runtimeModelId: 'gpt-5.2-codex',
    displayName: 'GPT-5.2 Codex',
    routeLabel: 'Codex · Default',
    availability: 'available',
    supportedReasoning: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoning: 'high',
    supportedRoles: ['builder', 'researcher', 'reviewer', 'qa'],
  },
  {
    catalogId: 'antigravity:acc-agy:gemini-4-neon-high',
    accountProfileId: 'acc-agy',
    runtimeId: 'antigravity',
    runtimeModelId: 'gemini-4-neon-high',
    displayName: 'Gemini 4 Neon (High)',
    routeLabel: 'Antigravity · Default',
    availability: 'available',
    supportedReasoning: ['medium', 'high'],
    defaultReasoning: 'high',
    supportedRoles: ['builder', 'researcher', 'reviewer', 'qa'],
  },
];
const directRoute = extractPromptDirectModelRoute('Codex CLI ile GPT 5.2 medium kullanarak şu testi düzelt', catalog, 'builder');
assert.equal(directRoute?.modelCatalogId, 'codex:acc-codex:gpt-5.2-codex');
assert.equal(directRoute?.reasoningLevel, 'medium');
assert.equal(extractPromptDirectModelRoute('Fix the navbar padding', catalog, 'builder'), undefined);

// Prompt-driven supervisor decision: fuzzy cross-CLI routePreference + skipAutoQualityGates + ignores fixed routingDefaults
const parsedPromptDriven = parseSupervisorDecision(
  JSON.stringify({
    action: 'execute',
    skipAutoQualityGates: true,
    delegations: [
      {
        id: 'w1',
        role: 'builder',
        objective: 'Implement feature with Codex worker',
        routePreference: { model: 'GPT 5.2', cli: 'codex', reasoningLevel: 'medium' },
      },
    ],
  }),
  'turn-pd',
  {
    models: catalog.map((item) => ({
      catalogId: item.catalogId,
      accountProfileId: item.accountProfileId,
      runtimeId: item.runtimeId,
      runtimeModelId: item.runtimeModelId,
      displayName: item.displayName,
      routeLabel: item.routeLabel || '',
      supportedRoles: ['researcher', 'builder', 'reviewer', 'qa'],
      supportedReasoning: [...(item.supportedReasoning || [])],
      defaultReasoning: item.defaultReasoning,
    })),
    specialists: [],
  },
);
assert.ok(parsedPromptDriven);
assert.equal((parsedPromptDriven as { skipAutoQualityGates?: unknown }).skipAutoQualityGates, undefined, 'Model JSON cannot grant skipAutoQualityGates authority');
assert.equal(parsedPromptDriven.delegations?.[0]?.routePreference?.modelCatalogId, 'codex:acc-codex:gpt-5.2-codex');
assert.equal(parsedPromptDriven.delegations?.[0]?.routePreference?.reasoningLevel, 'medium');

const promptDrivenPlan = decisionToTaskPlan(parsedPromptDriven, {
  orchestrationMode: 'prompt_driven',
  routingDefaults: { worker: { modelCatalogId: 'antigravity:acc-agy:gemini-4-neon-high' } },
});
assert.equal(promptDrivenPlan.length, 3, 'Model JSON skipAutoQualityGates cannot suppress mandatory Reviewer/QA gates');
assert.equal(promptDrivenPlan[0].routePreference?.modelCatalogId, 'codex:acc-codex:gpt-5.2-codex', 'prompt_driven mode does not let fixed routingDefaults override prompt route');

const serverAuthorizedReducedPlan = decisionToTaskPlan(parsedPromptDriven, {
  orchestrationMode: 'prompt_driven',
  skipAutoQualityGates: true,
  routingDefaults: { worker: { modelCatalogId: 'antigravity:acc-agy:gemini-4-neon-high' } },
});
assert.equal(serverAuthorizedReducedPlan.length, 1, 'Explicit server-side skipAutoQualityGates option can still relax auto gates');

// End-to-end OrchestratorV2 single-agent execution in prompt_driven mode when prompt does not mention orchestration
async function verifyDirectSingleAgentFlow() {
  const sqlite = new Database(':memory:');
  migrateDatabase(sqlite as any);
  const db = drizzle(sqlite, { schema }) as unknown as AtrisDatabase;
  const eventBus = new LocalEventBus();
  const manager = new WorkspaceManager(db, eventBus);
  const workspace = await manager.createWorkspace({ name: 'test-ws', path: process.cwd(), gitInitialized: false });
  const mission = await manager.createMission({
    workspaceId: workspace.id,
    title: 'Fix button',
    description: 'Fix the login button color',
    executionMode: 'autonomous',
    automationPolicy: { profile: 'auto', strategy: 'standard', overrides: {} },
  });

  let supervisorCalls = 0;
  const spyRunner = async () => {
    supervisorCalls += 1;
    return JSON.stringify({ action: 'respond', response: 'should not be called' });
  };
  registerSupervisorTurnRunner(spyRunner);
  try {
    const completedSummaries: string[] = [];
    eventBus.on('mission_completed', (ev) => { completedSummaries.push(ev.summary); });
    const orchestrator = new OrchestratorV2(
      {
        workspacePath: process.cwd(),
        applyTaskChanges: async () => ({ success: true, output: 'applied' }),
        postApplyVerification: async () => ({ passed: true, summary: 'Verified direct build', evidence: ['ok'] }),
      },
      eventBus,
      db,
      manager,
    );
    const started = await orchestrator.startMission(mission.id, 'Fix the login button color', {
      orchestrationMode: 'prompt_driven',
    });
    assert.equal(supervisorCalls, 0, 'prompt_driven single-agent turn bypasses Orchestrator supervisor LLM call');
    assert.equal(started.tasks.length, 1, 'prompt_driven single-agent turn creates exactly 1 task');
    assert.equal(started.tasks[0].assignedRole, 'builder');

    // Complete that single builder task and verify it completes cleanly without blocking on a missing reviewer!
    const task = await manager.getTask(started.tasks[0].id);
    assert.ok(task);
    await orchestrator.handleTaskCompleted({
      id: 'evt-done-1',
      type: 'task_completed',
      missionId: mission.id,
      taskId: task.id,
      agentInstanceId: task.assignedAgentId || undefined,
      result: 'Updated the login button color and verified build.',
      timestamp: new Date().toISOString(),
    });
    const finalMission = await manager.getMission(mission.id);
    assert.equal(finalMission?.status, 'completed', 'direct single-agent plan completes cleanly without mandatory separate reviewer');
    assert.equal(supervisorCalls, 0, 'direct single-agent completion does not invoke extra supervisor synthesis call');
    assert.equal(completedSummaries[0], 'Updated the login button color and verified build.');
    orchestrator.dispose();
  } finally {
    unregisterSupervisorTurnRunner(spyRunner);
    sqlite.close();
  }
}

void verifyDirectSingleAgentFlow().then(() => {
  console.log('Request-mode override, prompt-driven direct single-agent, fallback, natural-language wait, and strict policy prompt tests passed.');
});

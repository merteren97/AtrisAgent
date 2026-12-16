import { buildSupervisorDecisionPrompt, decisionToTaskPlan, inferExplicitBuilderTarget, isPriorResearchImplementationFollowUp, normalizeSupervisorDecision, parseSupervisorDecision } from './supervisor-turn';
import { validateAndRepairPlan } from './orchestrator';
import { OrchestratorV2 } from './orchestrator-v2';
import type { SupervisorPlanningResources } from '@atris-agent-code/event-bus';
import { LocalEventBus, registerSupervisorTurnRunner } from '@atris-agent-code/event-bus';
import type { OrchestratorRoutingDefaults } from '@atris-agent-code/domain';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '@atris-agent-code/database';
import { migrateDatabase, type AtrisDatabase } from '@atris-agent-code/database';
import { WorkspaceManager } from '@atris-agent-code/workspace-manager';

function runTests() {
  let passed = 0;
  let failed = 0;
  const assert = (condition: boolean, message: string) => {
    if (condition) {
      passed += 1;
      console.log(`[PASS] ${message}`);
    } else {
      failed += 1;
      console.error(`[FAIL] ${message}`);
    }
  };

  console.log('--- Supervisor Turn Policy Tests ---');

  const decision = parseSupervisorDecision(JSON.stringify({
    action: 'execute',
    response: 'parallel work',
    delegations: [
      { id: 'r1', role: 'researcher', objective: 'Research A', requiredCapabilities: [] },
      { id: 'r2', role: 'researcher', objective: 'Research B', requiredCapabilities: [] },
      { id: 'r3', role: 'researcher', objective: 'Research C', requiredCapabilities: [] },
      { id: 'r4', role: 'researcher', objective: 'Research D', requiredCapabilities: [] },
      { id: 'b1', role: 'builder', objective: 'Build A', requiredCapabilities: [] },
      { id: 'b2', role: 'builder', objective: 'Build B', requiredCapabilities: [] },
      { id: 'b3', role: 'builder', objective: 'Build C', requiredCapabilities: [] },
    ],
  }), 'turn-capacity');

  assert(Boolean(decision), 'structured supervisor decision parses');
  assert(decision?.delegations?.filter((item) => item.role === 'researcher').length === 3, 'Researcher fan-out is capped at three');
  assert(decision?.delegations?.filter((item) => item.role === 'builder').length === 2, 'Builder fan-out is capped at two');
  const rootDelegations = (decision?.delegations || []).filter((item) => !(item.dependsOnDelegationIds || []).length);
  assert(rootDelegations.length === 4, 'global initial parallel fan-out is capped at four');
  assert((decision?.delegations || []).some((item) => (item.dependsOnDelegationIds || []).length > 0), 'overflow independent work is deferred behind a capacity gate');

  const planningResources: SupervisorPlanningResources = {
    models: [
      { catalogId: 'builder-model', accountProfileId: 'account-builder', runtimeId: 'codex', runtimeModelId: 'builder-runtime', displayName: 'Builder Model', routeLabel: 'Codex · Work', supportedRoles: ['builder'], supportedReasoning: ['high'], defaultReasoning: 'high' },
      { catalogId: 'review-model', accountProfileId: 'account-review', runtimeId: 'claude_code', runtimeModelId: 'review-runtime', displayName: 'Review Model', routeLabel: 'Claude · Review', supportedRoles: ['reviewer'], supportedReasoning: ['medium'], defaultReasoning: 'medium' },
      { catalogId: 'qa-model', accountProfileId: 'account-qa', runtimeId: 'opencode', runtimeModelId: 'qa-runtime', displayName: 'QA Model', routeLabel: 'OpenCode · QA', supportedRoles: ['qa'], supportedReasoning: ['low'], defaultReasoning: 'low' },
    ],
    specialists: [{ id: 'frontend-builder', name: 'Frontend Specialist', role: 'builder', specialty: 'React UI', description: 'Frontend implementation', capabilities: ['implementation'], allowedRoutePolicy: { allowedCatalogIds: ['builder-model'] } }],
    defaultSpecialists: { builder: { id: 'frontend-builder', name: 'Frontend Specialist', role: 'builder', specialty: 'React UI', capabilities: ['implementation'], allowedRoutePolicy: { allowedCatalogIds: ['builder-model'] } } },
  };
  const routedDecision = parseSupervisorDecision(JSON.stringify({
    action: 'execute',
    workerRoutes: {
      builder: { modelCatalogId: 'qa-model' },
      reviewer: { modelCatalogId: 'review-model', reasoningLevel: 'medium' },
      qa: { modelCatalogId: 'qa-model', reasoningLevel: 'low' },
      researcher: { modelCatalogId: 'qa-model' },
    },
    delegations: [{
      id: 'build-ui', role: 'builder', objective: 'Implement the approved interface', requiredCapabilities: ['implementation'],
      agentProfileId: 'frontend-builder',
      routePreference: { modelCatalogId: 'builder-model', accountProfileId: 'untrusted-account', reasoningLevel: 'max', fallbackCatalogIds: ['qa-model'], reason: 'Match the frontend stack.' },
    }],
  }), 'turn-routed', planningResources);
  const routedPlan = routedDecision ? decisionToTaskPlan(routedDecision) : [];
  assert(routedDecision?.workerRoutes?.reviewer?.modelCatalogId === 'review-model'
    && routedDecision.workerRoutes.qa?.modelCatalogId === 'qa-model'
    && !routedDecision.workerRoutes.builder
    && !routedDecision.workerRoutes.researcher,
    'role-wide model routes are checked against the connected role-compatible catalog');
  assert(routedPlan[0]?.agentProfileId === 'frontend-builder'
    && routedPlan[0]?.specialty === 'React UI'
    && routedPlan[0]?.routePreference?.accountProfileId === 'account-builder'
    && routedPlan[0]?.routePreference?.reasoningLevel === 'high'
    && routedPlan[0]?.routePreference?.fallbackCatalogIds.length === 0,
    'task routing derives account identity, reasoning and fallback routes from trusted descriptors and profile constraints');
  assert(routedPlan[1]?.routePreference?.modelCatalogId === 'review-model'
    && routedPlan[2]?.routePreference?.modelCatalogId === 'qa-model',
    'generated Reviewer and QA tasks receive the manager-selected role routes');
  const routePrompt = buildSupervisorDecisionPrompt({
    turnId: 'turn-route-prompt', userMessage: 'Use the frontend expert', conversationContext: '', workspaceContext: '', planningResources,
  });
  assert(routePrompt.includes('builder-model') && routePrompt.includes('frontend-builder'), 'supervisor prompt receives live routes and workspace-bound specialist choices');
  assert(routePrompt.includes('@github') && routePrompt.includes('Never invent a tool result'), 'explicit GitHub requests are routed to a tool-capable worker without fabricating data');
  assert(routePrompt.includes('human routing checkpoint') && routePrompt.includes('Do not ask for approval for routine'),
    'supervisor only requests model-routing approval for unresolved material trade-offs');

  const malformedDecision = parseSupervisorDecision(JSON.stringify({
    action: 'execute',
    delegations: [
      { id: 'self-reference', role: 'researcher', objective: 'Self reference', requiredCapabilities: [], dependsOnDelegationIds: ['self-reference'] },
      { id: 'missing-reference', role: 'researcher', objective: 'Missing reference', requiredCapabilities: [], dependsOnDelegationIds: ['not-present'] },
    ],
  }), 'turn-malformed');
  assert(
    malformedDecision?.delegations?.[0]?.dependsOnDelegationIds?.[0] === 'self-reference'
      && malformedDecision.delegations[1]?.dependsOnDelegationIds?.[0] === 'not-present',
    'parser preserves self and missing dependency references for validation',
  );
  const assertInvalidGraph = (
    delegations: NonNullable<Parameters<typeof decisionToTaskPlan>[0]['delegations']>,
    pattern: RegExp,
    message: string,
  ) => {
    let error: unknown;
    try {
      decisionToTaskPlan({ turnId: 'turn-invalid', action: 'execute', delegations });
    } catch (caught) {
      error = caught;
    }
    assert(error instanceof Error && pattern.test(error.message), message);
  };
  assertInvalidGraph(
    malformedDecision?.delegations || [],
    /cannot depend on itself/,
    'validator reports a preserved parsed self dependency',
  );
  assertInvalidGraph(
    (malformedDecision?.delegations || []).slice(1),
    /depends on missing delegation "not-present"/,
    'validator reports a preserved parsed missing dependency',
  );

  const planOnly = decisionToTaskPlan({
    turnId: 'turn-plan',
    action: 'plan_only',
    response: 'plan only',
    delegations: [
      { id: 'builder', role: 'builder', objective: 'Refactor scanner', requiredCapabilities: ['implementation'] },
    ],
  });
  assert(planOnly.length === 3, 'plan-only Builder lane includes Builder, Reviewer and QA');
  assert(planOnly[0]?.role === 'builder' && planOnly[1]?.role === 'reviewer' && planOnly[2]?.role === 'qa', 'plan-only quality lane order is deterministic');
  assert(planOnly[1]?.dependsOnIndices?.[0] === 0, 'Reviewer depends on Builder in plan-only graph');
  assert(planOnly[2]?.dependsOnIndices?.[0] === 1, 'QA depends on Reviewer in plan-only graph');

  const builderOnlyExecute = decisionToTaskPlan({
    turnId: 'turn-builder-only',
    action: 'execute',
    delegations: [
      { id: 'builder-only', role: 'builder', objective: 'Apply the requested change', requiredCapabilities: ['implementation'] },
    ],
  });
  assert(!builderOnlyExecute.some((task) => task.role === 'researcher'), 'execute keeps Researcher optional when it is not delegated');

  const misclassifiedImplementation = normalizeSupervisorDecision({
    turnId: 'turn-misclassified-implementation',
    action: 'delegate',
    delegations: [{ id: 'inspect', role: 'researcher', objective: 'Inspect the affected code', requiredCapabilities: ['research'] }],
  }, {
    turnId: 'turn-misclassified-implementation',
    userMessage: 'Implement the fix and update the tests.',
    conversationContext: '',
    workspaceContext: '',
  });
  assert(misclassifiedImplementation.action === 'execute', 'explicit implementation intent cannot terminate as a read-only delegate turn');
  assert(
    misclassifiedImplementation.delegations?.map((item) => item.role).join(',') === 'researcher,builder'
      && misclassifiedImplementation.delegations[1]?.dependsOnDelegationIds?.[0] === 'inspect',
    'delegate normalization retains Researcher evidence and injects a dependent Builder',
  );

  const researchOnly = normalizeSupervisorDecision({
    turnId: 'turn-research-only',
    action: 'delegate',
    delegations: [{ id: 'research', role: 'researcher', objective: 'Research implementation options', requiredCapabilities: ['research'] }],
  }, {
    turnId: 'turn-research-only',
    userMessage: 'Research only how we could implement this; do not implement it.',
    conversationContext: '',
    workspaceContext: '',
  });
  assert(researchOnly.action === 'delegate', 'genuine research-only intent remains read-only delegation');

  const explicitResearchAgent = normalizeSupervisorDecision({
    turnId: 'turn-explicit-research-agent',
    action: 'delegate',
    delegations: [{ id: 'research', role: 'researcher', objective: 'Research the options', requiredCapabilities: ['research'] }],
  }, {
    turnId: 'turn-explicit-research-agent',
    userMessage: 'Research the available options.',
    conversationContext: '',
    workspaceContext: '',
    explicitCommand: 'agent',
    explicitTargetRole: 'researcher',
  });
  assert(explicitResearchAgent.action === 'delegate' && explicitResearchAgent.delegations?.every((item) => item.role !== 'builder') === true,
    'agent command with an explicit Researcher target remains read-only delegation');

  const implementationResearchAgent = normalizeSupervisorDecision({
    turnId: 'turn-implementation-research-agent', action: 'delegate',
    delegations: [{ id: 'research', role: 'researcher', objective: 'Research implementation options', requiredCapabilities: ['research'] }],
  }, {
    turnId: 'turn-implementation-research-agent', userMessage: 'Research how to implement cache invalidation in this code.',
    conversationContext: '', workspaceContext: '', explicitCommand: 'agent', explicitTargetRole: 'researcher',
  });
  assert(implementationResearchAgent.action === 'delegate' && implementationResearchAgent.delegations?.every((item) => item.role !== 'builder') === true,
    'research wording about implementation and code does not independently request writes');

  const explicitNonBuilderAgent = normalizeSupervisorDecision({
    turnId: 'turn-explicit-reviewer-agent',
    action: 'delegate',
    delegations: [{ id: 'review', role: 'reviewer', objective: 'Review the proposed behavior', requiredCapabilities: ['review'] }],
  }, {
    turnId: 'turn-explicit-reviewer-agent',
    userMessage: 'Review only the proposed behavior; do not change code.',
    conversationContext: '',
    workspaceContext: '',
    explicitCommand: 'agent',
    explicitTargetRole: 'reviewer',
  });
  assert(explicitNonBuilderAgent.action === 'delegate' && explicitNonBuilderAgent.delegations?.every((item) => item.role !== 'builder') === true,
    'agent command with an explicit non-Builder target does not imply implementation');

  const explicitResearchWrite = normalizeSupervisorDecision({
    turnId: 'turn-explicit-research-write',
    action: 'delegate',
    delegations: [{ id: 'research', role: 'researcher', objective: 'Inspect the defect', requiredCapabilities: ['research'] }],
  }, {
    turnId: 'turn-explicit-research-write',
    userMessage: 'Inspect the defect, then fix the code and update the tests.',
    conversationContext: '',
    workspaceContext: '',
    explicitCommand: 'agent',
    explicitTargetRole: 'researcher',
  });
  assert(explicitResearchWrite.action === 'execute' && explicitResearchWrite.delegations?.some((item) => item.role === 'builder') === true,
    'independent textual write intent can promote an explicit non-Builder agent request');

  const explicitBuilderResearchWording = normalizeSupervisorDecision({
    turnId: 'turn-explicit-builder', action: 'delegate',
    delegations: [{ id: 'research', role: 'researcher', objective: 'Research the options', requiredCapabilities: ['research'] }],
  }, {
    turnId: 'turn-explicit-builder', userMessage: 'Research the options.', conversationContext: '', workspaceContext: '',
    explicitCommand: 'agent', explicitTargetRole: 'builder',
  });
  assert(explicitBuilderResearchWording.action === 'execute' && explicitBuilderResearchWording.delegations?.some((item) => item.role === 'builder') === true,
    'explicit Builder target takes precedence for implementation');

  const reusedResearch = normalizeSupervisorDecision({
    turnId: 'turn-build-follow-up',
    action: 'execute',
    delegations: [{ id: 'build', role: 'builder', objective: 'Build the researched option', requiredCapabilities: ['implementation'] }],
  }, {
    turnId: 'turn-build-follow-up',
    userMessage: 'Build this.',
    conversationContext: 'Durable prior research context is available.',
    workspaceContext: '',
  }, { reusePriorResearch: true });
  assert(reusedResearch.delegations?.every((item) => item.role !== 'researcher') === true,
    'completed-research build follow-up does not inject a redundant Researcher');
  assert(isPriorResearchImplementationFollowUp({ userMessage: 'Build this.', explicitTargetRole: 'builder' }),
    'deictic implementation follow-up selects durable prior research');
  assert(!isPriorResearchImplementationFollowUp({ userMessage: 'Implement an unrelated billing export.', explicitTargetRole: 'builder' }),
    'unrelated later implementation does not suppress fresh research');

  const parsedTarget = parseSupervisorDecision(JSON.stringify({
    action: 'execute',
    delegations: [{ id: 'builder-target', role: 'builder', objective: 'Create the project', requiredCapabilities: [], targetDescriptor: { kind: 'new_sibling_project', projectName: 'AtrisTask' } }],
  }), 'turn-target');
  const targetPlan = parsedTarget ? decisionToTaskPlan(parsedTarget) : [];
  const plannedTarget = targetPlan[0]?.targetDescriptor;
  const targetRoundTrip = plannedTarget?.kind === 'new_sibling_project'
    ? plannedTarget.projectName === 'AtrisTask'
    : false;
  assert(targetRoundTrip, 'planner target metadata round-trips through parser and structured task planning');
  const unsafeParsedTarget = parseSupervisorDecision(JSON.stringify({
    action: 'execute',
    delegations: [{ id: 'builder-unsafe', role: 'builder', objective: 'Escape', requiredCapabilities: [], targetDescriptor: { kind: 'new_sibling_project', projectName: '../escape' } }],
  }), 'turn-unsafe-target');
  assert(unsafeParsedTarget?.delegations?.[0]?.targetDescriptor === undefined, 'unsafe model target metadata is discarded instead of becoming a path');
  assert(inferExplicitBuilderTarget('Create a brand-new AtrisTask project under this workspace')?.projectName === 'AtrisTask', 'explicit new sibling wording deterministically extracts AtrisTask');
  assert(inferExplicitBuilderTarget('AtrisTask klasörü içine kurulacak')?.projectName === 'AtrisTask', 'Turkish new sibling wording deterministically extracts AtrisTask');
  assert(inferExplicitBuilderTarget('Create a new AtrisTask folder')?.projectName === 'AtrisTask', 'English new sibling wording does not require an explicit workspace suffix');
  let unsafeExplicitTargetError = '';
  try {
    normalizeSupervisorDecision({
      turnId: 'turn-explicit-unsafe', action: 'execute',
      delegations: [{ id: 'builder-explicit-unsafe', role: 'builder', objective: 'Create unsafe project', requiredCapabilities: [] }],
    }, { turnId: 'turn-explicit-unsafe', userMessage: 'Create a new ../escape project under this workspace', conversationContext: '', workspaceContext: '' }, { reusePriorResearch: true });
  } catch (error) {
    unsafeExplicitTargetError = error instanceof Error ? error.message : String(error);
  }
  assert(unsafeExplicitTargetError.includes('missing or unsafe'), 'explicit unsafe new sibling wording fails before Builder dispatch');
  for (const userMessage of [
    'AtrisTask projesini incele',
    'AtrisTask ile alakalı bir proje açmıştık. Tam olarak işlevselliği tamamlandı mı yarım mı kaldı bilmiyorum bir review edilmesi gerekiyor aynı zamanda playwright ile test edilmesini istiyorum. Yapılması gereken herşeyi çıkarıp planlamanı ve düzeltmeleri uygulamanı istiyorum.',
    'AtrisTask klasörü içinde hataları düzelt',
  ]) {
    const existingReview = normalizeSupervisorDecision({ turnId: 'review-existing', action: 'execute', delegations: [
      { id: 'existing-builder', role: 'builder', objective: 'Review and fix AtrisTask', requiredCapabilities: [] },
    ] }, { turnId: 'review-existing', userMessage, conversationContext: '', workspaceContext: '' }, { reusePriorResearch: true });
    assert(Boolean(existingReview.delegations?.some(item => item.role === 'builder')), 'Existing Turkish project review reaches safe target resolution');
    assert(!existingReview.delegations?.some(item => item.targetDescriptor?.kind === 'new_sibling_project'), 'Review must not invent a new project');
  }
  let ambiguousTurkishTargetError = '';
  try {
    normalizeSupervisorDecision({
      turnId: 'turn-explicit-ambiguous-tr', action: 'execute',
      delegations: [{ id: 'builder-explicit-ambiguous-tr', role: 'builder', objective: 'Kur', requiredCapabilities: [] }],
    }, { turnId: 'turn-explicit-ambiguous-tr', userMessage: 'Yeni klasör içine kurulacak', conversationContext: '', workspaceContext: '' }, { reusePriorResearch: true });
  } catch (error) {
    ambiguousTurkishTargetError = error instanceof Error ? error.message : String(error);
  }
  assert(ambiguousTurkishTargetError.includes('missing or unsafe'), 'ambiguous Turkish new sibling wording fails before Builder dispatch');
  const duplicateTarget = normalizeSupervisorDecision({
    turnId: 'turn-duplicate-target', action: 'execute', delegations: [
      { id: 'build-a', role: 'builder', objective: 'Create A', requiredCapabilities: [] },
      { id: 'build-b', role: 'builder', objective: 'Create B', requiredCapabilities: [] },
    ],
  }, { turnId: 'turn-duplicate-target', userMessage: 'Create a new AtrisTask folder under this workspace', conversationContext: '', workspaceContext: '' }, { reusePriorResearch: true });
  assert(duplicateTarget.delegations?.filter((item) => item.role === 'builder').length === 1, 'duplicate Builder lanes for one explicit new sibling target collapse before dispatch');

  const reordered = decisionToTaskPlan({
    turnId: 'turn-dependencies',
    action: 'execute',
    delegations: [
      {
        id: 'builder',
        role: 'builder',
        objective: 'Build the selected approach',
        requiredCapabilities: ['implementation'],
        dependsOnDelegationIds: ['researcher'],
      },
      {
        id: 'researcher',
        role: 'researcher',
        objective: 'Research the selected approach',
        requiredCapabilities: ['research'],
      },
    ],
  });
  assert(reordered[0]?.role === 'researcher' && reordered[1]?.role === 'builder', 'dependency graph places Researcher before listed-before dependency Builder');
  assert(reordered[1]?.dependsOnIndices?.[0] === 0, 'remaps Builder dependency to the topologically ordered Researcher index');
  assert(reordered[2]?.dependsOnIndices?.[0] === 1 && reordered[3]?.dependsOnIndices?.[0] === 2, 'preserves generated review and QA dependency chain after reordering');

  const collisionSafe = decisionToTaskPlan({
    turnId: 'turn-generated-id-collision',
    action: 'execute',
    delegations: [
      { id: 'review-b1', role: 'researcher', objective: 'Research review constraints', requiredCapabilities: ['research'] },
      { id: 'qa-b1', role: 'researcher', objective: 'Research QA constraints', requiredCapabilities: ['research'] },
      {
        id: 'b1',
        role: 'builder',
        objective: 'Build with the researched constraints',
        requiredCapabilities: ['implementation'],
        dependsOnDelegationIds: ['review-b1', 'qa-b1'],
      },
    ],
  });
  assert(
    collisionSafe.length === 5
      && collisionSafe[0]?.role === 'researcher'
      && collisionSafe[1]?.role === 'researcher'
      && collisionSafe[2]?.role === 'builder'
      && collisionSafe[3]?.role === 'reviewer'
      && collisionSafe[4]?.role === 'qa',
    'generated Reviewer and QA IDs stay unique when model IDs use their normal names',
  );
  assert(
    collisionSafe[2]?.dependsOnIndices?.join(',') === '0,1'
      && collisionSafe[3]?.dependsOnIndices?.join(',') === '2'
      && collisionSafe[4]?.dependsOnIndices?.join(',') === '3',
    'collision-safe generated dependencies remain uniquely mapped and topological',
  );

  const independent = decisionToTaskPlan({
    turnId: 'turn-independent',
    action: 'execute',
    delegations: [
      { id: 'first', role: 'researcher', objective: 'First independent check', requiredCapabilities: [] },
      { id: 'second', role: 'researcher', objective: 'Second independent check', requiredCapabilities: [] },
      { id: 'third', role: 'researcher', objective: 'Third independent check', requiredCapabilities: [] },
    ],
  });
  const independentAgain = decisionToTaskPlan({
    turnId: 'turn-independent-again',
    action: 'execute',
    delegations: [
      { id: 'first', role: 'researcher', objective: 'First independent check', requiredCapabilities: [] },
      { id: 'second', role: 'researcher', objective: 'Second independent check', requiredCapabilities: [] },
      { id: 'third', role: 'researcher', objective: 'Third independent check', requiredCapabilities: [] },
    ],
  });
  assert(independent.map((task) => task.description).join('|') === 'First independent check|Second independent check|Third independent check', 'independent delegations retain input order');
  assert(independent.map((task) => task.title).join('|') === independentAgain.map((task) => task.title).join('|'), 'independent delegation ordering is stable across planning runs');

  assertInvalidGraph(
    [{ id: 'self', role: 'researcher', objective: 'Self dependency', requiredCapabilities: [], dependsOnDelegationIds: ['self'] }],
    /cannot depend on itself/,
    'rejects self dependencies with a clear error',
  );
  assertInvalidGraph(
    [{ id: 'missing-parent', role: 'researcher', objective: 'Missing dependency', requiredCapabilities: [], dependsOnDelegationIds: ['missing'] }],
    /depends on missing delegation "missing"/,
    'rejects missing dependencies with a clear error',
  );
  assertInvalidGraph(
    [
      { id: 'cycle-a', role: 'researcher', objective: 'Cycle A', requiredCapabilities: [], dependsOnDelegationIds: ['cycle-b'] },
      { id: 'cycle-b', role: 'researcher', objective: 'Cycle B', requiredCapabilities: [], dependsOnDelegationIds: ['cycle-a'] },
    ],
    /cyclic dependencies prevent ordering.*cycle-a, cycle-b/,
    'rejects cyclic dependencies deterministically with the unresolved IDs',
  );

  for (const action of ['execute', 'plan_only'] as const) {
    const qualityInteraction = parseSupervisorDecision(JSON.stringify({
      action,
      delegations: [
        { id: 'review-root', role: 'reviewer', objective: 'Review existing context', requiredCapabilities: [] },
        { id: 'qa-root', role: 'qa', objective: 'Validate existing context', requiredCapabilities: [] },
        { id: 'research-1', role: 'researcher', objective: 'Research one', requiredCapabilities: [] },
        { id: 'research-2', role: 'researcher', objective: 'Research two', requiredCapabilities: [] },
        { id: 'research-3', role: 'researcher', objective: 'Research three', requiredCapabilities: [] },
        { id: 'builder-1', role: 'builder', objective: 'Build one', requiredCapabilities: [] },
        { id: 'builder-2', role: 'builder', objective: 'Build two', requiredCapabilities: [] },
      ],
    }), `turn-quality-${action}`);
    const retainedDelegations = (qualityInteraction?.delegations || []).filter((item) => item.role !== 'reviewer' && item.role !== 'qa');
    assert(
      retainedDelegations.every((item) => !(item.dependsOnDelegationIds || []).some((id) => id === 'review-root' || id === 'qa-root')),
      `${action} capacity gates do not target removed quality delegations`,
    );
    const qualityPlan = qualityInteraction ? decisionToTaskPlan(qualityInteraction) : [];
    assert(
      qualityPlan.length === 9 && qualityPlan.every((task, index) => (task.dependsOnIndices || []).every((dependencyIndex) => dependencyIndex < index)),
      `${action} quality normalization leaves a valid topologically ordered plan`,
    );
  }

  const dynamicPersonaDecision = parseSupervisorDecision(JSON.stringify({
    action: 'execute',
    delegations: [
      {
        id: 'sec-audit-1',
        role: 'researcher',
        displayName: 'Security Auditor',
        sandboxTier: 'inspect',
        objective: 'Audit auth boundaries',
        requiredCapabilities: ['security-review'],
      },
      {
        id: 'impl-1',
        role: 'builder',
        displayName: 'Schema Architect',
        sandboxTier: 'implement',
        objective: 'Implement schema changes',
        requiredCapabilities: ['TypeScript'],
        dependsOnDelegationIds: ['sec-audit-1'],
      },
    ],
  }), 'turn-dynamic-persona');
  assert(
    dynamicPersonaDecision?.delegations?.[0]?.displayName === 'Security Auditor'
      && dynamicPersonaDecision?.delegations?.[0]?.sandboxTier === 'inspect'
      && dynamicPersonaDecision?.delegations?.[1]?.displayName === 'Schema Architect'
      && dynamicPersonaDecision?.delegations?.[1]?.sandboxTier === 'implement',
    'parseSupervisorDecision preserves optional displayName and sandboxTier on delegations',
  );

  const enrichedPrompt = buildSupervisorDecisionPrompt({
    turnId: 'turn-enriched-catalog',
    userMessage: 'Refactor auth',
    conversationContext: '',
    workspaceContext: '',
    planningResources: {
      models: [
        {
          catalogId: 'codex:default:gpt-5.4',
          accountProfileId: 'acc-1',
          runtimeId: 'codex',
          runtimeModelId: 'gpt-5.4',
          displayName: 'GPT-5.4',
          supportedRoles: ['builder'],
          supportedReasoning: ['medium', 'high'],
          defaultReasoning: 'high',
          tier: 'deep',
          strengths: ['code_edit', 'deep_reasoning'],
          quotaHealth: 'healthy',
        } as any,
      ],
      specialists: [],
    },
  });
  assert(
    enrichedPrompt.includes('"tier":"deep"')
      && enrichedPrompt.includes('"strengths":["code_edit","deep_reasoning"]')
      && enrichedPrompt.includes('"quotaHealth":"healthy"'),
    'buildSupervisorDecisionPrompt passes tier, strengths, and quotaHealth to the supervisor catalog',
  );

  // Prompt-cache stability: static/semi-static prefix above Turn id stays identical across turns.
  const turnA = buildSupervisorDecisionPrompt({
    turnId: 'turn-cache-a',
    userMessage: 'First question',
    conversationContext: 'Prior summary',
    workspaceContext: 'Workspace: AtrisAgent',
    planningResources: { models: [], specialists: [] },
  });
  const turnB = buildSupervisorDecisionPrompt({
    turnId: 'turn-cache-b',
    userMessage: 'Second question',
    conversationContext: 'Prior summary',
    workspaceContext: 'Workspace: AtrisAgent',
    planningResources: { models: [], specialists: [] },
  });
  const prefixA = turnA.slice(0, turnA.indexOf('Turn id: '));
  const prefixB = turnB.slice(0, turnB.indexOf('Turn id: '));
  assert(
    prefixA.length > 0
      && prefixA === prefixB
      && prefixA.includes('Live model routes by fixed worker role')
      && prefixA.includes('Workspace context:')
      && turnA.indexOf('Turn id: ') > turnA.indexOf('Workspace context:'),
    'buildSupervisorDecisionPrompt keeps static/semi-static prefix immutable above ephemeral Turn id for prompt caching',
  );

  // User-configured routingDefaults take precedence over LLM-guessed routePreference/workerRoutes with selectionMode: 'fixed'.
  const userRoutingDefaults: OrchestratorRoutingDefaults = {
    worker: { modelCatalogId: 'builder-model', reasoningLevel: 'high', fallbackCatalogIds: [] },
    review: { modelCatalogId: 'review-model', reasoningLevel: 'medium', fallbackCatalogIds: [] },
  };
  const pinnedCatalogResources: SupervisorPlanningResources = {
    models: [
      { catalogId: 'builder-model', accountProfileId: 'account-builder', runtimeId: 'codex', runtimeModelId: 'builder-runtime', displayName: 'Builder Model', routeLabel: 'Codex · Work', supportedRoles: ['researcher', 'builder'], supportedReasoning: ['medium', 'high'], defaultReasoning: 'high' },
      { catalogId: 'review-model', accountProfileId: 'account-review', runtimeId: 'claude_code', runtimeModelId: 'review-runtime', displayName: 'Review Model', routeLabel: 'Claude · Review', supportedRoles: ['reviewer', 'qa'], supportedReasoning: ['medium', 'high'], defaultReasoning: 'medium' },
      { catalogId: 'llm-guess-model', accountProfileId: 'account-guess', runtimeId: 'opencode', runtimeModelId: 'guess-runtime', displayName: 'LLM Guess Model', routeLabel: 'OpenCode · Guess', supportedRoles: ['researcher', 'builder', 'reviewer', 'qa'], supportedReasoning: ['low', 'medium'], defaultReasoning: 'low' },
    ],
    specialists: [],
  };
  const llmGuessedDecision = parseSupervisorDecision(JSON.stringify({
    action: 'execute',
    workerRoutes: {
      researcher: { modelCatalogId: 'llm-guess-model', reasoningLevel: 'low' },
      builder: { modelCatalogId: 'llm-guess-model', reasoningLevel: 'low' },
      reviewer: { modelCatalogId: 'llm-guess-model', reasoningLevel: 'low' },
      qa: { modelCatalogId: 'llm-guess-model', reasoningLevel: 'low' },
    },
    delegations: [
      {
        id: 'res-pinned',
        role: 'researcher',
        objective: 'Inspect auth module',
        requiredCapabilities: ['research'],
        routePreference: { modelCatalogId: 'llm-guess-model', reasoningLevel: 'low' },
      },
      {
        id: 'bld-pinned',
        role: 'builder',
        objective: 'Update auth module',
        requiredCapabilities: ['implementation'],
        dependsOnDelegationIds: ['res-pinned'],
        routePreference: { modelCatalogId: 'llm-guess-model', reasoningLevel: 'low' },
      },
      {
        id: 'rev-pinned',
        role: 'reviewer',
        objective: 'Review auth module',
        requiredCapabilities: ['code-review'],
        dependsOnDelegationIds: ['bld-pinned'],
        routePreference: { modelCatalogId: 'llm-guess-model', reasoningLevel: 'low' },
      },
    ],
  }), 'turn-user-pinned', pinnedCatalogResources);
  const pinnedPlan = llmGuessedDecision
    ? decisionToTaskPlan(llmGuessedDecision, { routingDefaults: userRoutingDefaults, planningResources: pinnedCatalogResources })
    : [];
  const pinnedResearcher = pinnedPlan.find((t) => t.role === 'researcher');
  const pinnedBuilder = pinnedPlan.find((t) => t.role === 'builder');
  const pinnedReviewer = pinnedPlan.find((t) => t.role === 'reviewer');
  const pinnedQa = pinnedPlan.find((t) => t.role === 'qa');
  assert(
    pinnedResearcher?.routePreference?.modelCatalogId === 'builder-model'
      && pinnedResearcher?.routePreference?.selectionMode === 'fixed'
      && pinnedResearcher?.routePreference?.accountProfileId === 'account-builder'
      && pinnedBuilder?.routePreference?.modelCatalogId === 'builder-model'
      && pinnedBuilder?.routePreference?.selectionMode === 'fixed',
    'user-configured routingDefaults.worker overrides LLM routePreference/workerRoutes with selectionMode fixed',
  );
  assert(
    pinnedReviewer?.routePreference?.modelCatalogId === 'review-model'
      && pinnedReviewer?.routePreference?.selectionMode === 'fixed'
      && pinnedReviewer?.routePreference?.accountProfileId === 'account-review'
      && pinnedQa?.routePreference?.modelCatalogId === 'review-model'
      && pinnedQa?.routePreference?.selectionMode === 'fixed',
    'user-configured routingDefaults.review overrides LLM routePreference/workerRoutes with selectionMode fixed',
  );

  // When routingDefaults is unset (Auto), LLM-picked routePreference/workerRoutes applies.
  const autoPlan = llmGuessedDecision
    ? decisionToTaskPlan(llmGuessedDecision, { routingDefaults: {}, planningResources: pinnedCatalogResources })
    : [];
  assert(
    autoPlan.every((task) => task.routePreference?.modelCatalogId === 'llm-guess-model'),
    'when routingDefaults is unset (Auto), LLM-picked routePreference/workerRoutes still applies',
  );

  // Empty catalog fallback in resolveTierRouteDefault preserves modelCatalogId, modelDisplayName, runtimeType, accountProfileId, and fixed mode.
  const emptyCatalogPlan = decisionToTaskPlan({
    turnId: 'turn-empty-catalog',
    action: 'execute',
    delegations: [
      { id: 'b-empty', role: 'builder', objective: 'Implement change', requiredCapabilities: ['implementation'] },
    ],
  }, {
    routingDefaults: {
      worker: { modelCatalogId: 'codex:acc-worker:gpt-5.4', reasoningLevel: 'high', fallbackCatalogIds: [] },
      review: { modelCatalogId: 'claude_code:acc-rev:claude-sonnet-4-6', reasoningLevel: 'medium', fallbackCatalogIds: [] },
    },
    planningResources: { models: [], specialists: [] },
  });
  const emptyCatalogBuilder = emptyCatalogPlan.find((t) => t.role === 'builder');
  const emptyCatalogReviewer = emptyCatalogPlan.find((t) => t.role === 'reviewer');
  assert(
    emptyCatalogBuilder?.routePreference?.modelCatalogId === 'codex:acc-worker:gpt-5.4'
      && emptyCatalogBuilder?.routePreference?.selectionMode === 'fixed'
      && emptyCatalogBuilder?.routePreference?.accountProfileId === 'acc-worker'
      && emptyCatalogBuilder?.routePreference?.modelDisplayName === 'gpt-5.4'
      && (emptyCatalogBuilder?.routePreference as any)?.runtimeType === 'codex'
      && emptyCatalogReviewer?.routePreference?.modelCatalogId === 'claude_code:acc-rev:claude-sonnet-4-6'
      && emptyCatalogReviewer?.routePreference?.selectionMode === 'fixed',
    'resolveTierRouteDefault returns fixed route with parsed accountProfileId, modelDisplayName, and runtimeType even when catalog is empty',
  );

  // Prompt explicitly instructs Orchestrator LLM to respect user-selected worker/review defaults.
  const pinnedPrompt = buildSupervisorDecisionPrompt({
    turnId: 'turn-pinned-prompt',
    userMessage: 'Fix the bug',
    conversationContext: '',
    workspaceContext: '',
    routingDefaults: userRoutingDefaults,
  });
  assert(
    pinnedPrompt.includes('builder-model')
      && pinnedPrompt.includes('review-model')
      && pinnedPrompt.includes('do NOT override'),
    'buildSupervisorDecisionPrompt instructs Orchestrator LLM to leverage user-selected worker/review models without overriding them',
  );

  // Prompt-driven mode ALSO includes routingDefaults in supervisor context and applies them when supervisor does not explicitly override.
  const promptDrivenPrompt = buildSupervisorDecisionPrompt({
    turnId: 'turn-pd-prompt',
    userMessage: 'Run worker subagent to refactor and review',
    conversationContext: '',
    workspaceContext: '',
    orchestrationMode: 'prompt_driven',
    routingDefaults: userRoutingDefaults,
  });
  assert(
    promptDrivenPrompt.includes('Tier routing defaults')
      && promptDrivenPrompt.includes('builder-model')
      && promptDrivenPrompt.includes('review-model'),
    'prompt_driven mode includes user-configured tier routingDefaults in supervisor decision prompt',
  );

  const promptDrivenNoOverridePlan = decisionToTaskPlan({
    turnId: 'turn-pd-defaults',
    action: 'execute',
    delegations: [
      { id: 'r1', role: 'researcher', objective: 'Research module', requiredCapabilities: ['research'] },
      { id: 'b1', role: 'builder', objective: 'Implement module', requiredCapabilities: ['implementation'], dependsOnDelegationIds: ['r1'] },
    ],
  }, {
    orchestrationMode: 'prompt_driven',
    routingDefaults: userRoutingDefaults,
    planningResources: pinnedCatalogResources,
  });
  assert(
    promptDrivenNoOverridePlan.find((t) => t.role === 'researcher')?.routePreference?.modelCatalogId === 'builder-model'
      && promptDrivenNoOverridePlan.find((t) => t.role === 'builder')?.routePreference?.modelCatalogId === 'builder-model'
      && promptDrivenNoOverridePlan.find((t) => t.role === 'reviewer')?.routePreference?.modelCatalogId === 'review-model'
      && promptDrivenNoOverridePlan.find((t) => t.role === 'qa')?.routePreference?.modelCatalogId === 'review-model',
    'prompt_driven mode honors user-configured worker and review routingDefaults when supervisor does not explicitly override',
  );

  const promptDrivenExplicitOverridePlan = decisionToTaskPlan({
    turnId: 'turn-pd-override',
    action: 'execute',
    delegations: [
      {
        id: 'b1',
        role: 'builder',
        objective: 'Implement with explicit route',
        requiredCapabilities: ['implementation'],
        routePreference: {
          modelCatalogId: 'llm-guess-model',
          accountProfileId: 'account-guess',
          fallbackCatalogIds: [],
          selectionMode: 'fixed',
          modelDisplayName: 'LLM Guess Model',
        },
      },
    ],
  }, {
    orchestrationMode: 'prompt_driven',
    routingDefaults: userRoutingDefaults,
    planningResources: pinnedCatalogResources,
  });
  assert(
    promptDrivenExplicitOverridePlan.find((t) => t.role === 'builder')?.routePreference?.modelCatalogId === 'llm-guess-model'
      && promptDrivenExplicitOverridePlan.find((t) => t.role === 'reviewer')?.routePreference?.modelCatalogId === 'review-model'
      && promptDrivenExplicitOverridePlan.find((t) => t.role === 'qa')?.routePreference?.modelCatalogId === 'review-model',
    'prompt_driven mode preserves explicit supervisor override while still honoring routingDefaults on uncovered roles',
  );

  // normalizeSupervisorDecision does not force-inject generic research-1 when Orchestrator already planned concrete delegations.
  const concreteExecute = normalizeSupervisorDecision({
    turnId: 'turn-concrete-execute',
    action: 'execute',
    delegations: [
      { id: 'build-api', role: 'builder', objective: 'Implement the concrete endpoint', requiredCapabilities: ['implementation'] },
    ],
  }, {
    turnId: 'turn-concrete-execute',
    userMessage: 'Implement the concrete endpoint.',
    conversationContext: '',
    workspaceContext: '',
  });
  assert(
    concreteExecute.action === 'execute'
      && concreteExecute.delegations?.length === 1
      && concreteExecute.delegations[0]?.id === 'build-api',
    'normalizeSupervisorDecision does not force-inject generic research-1 when Orchestrator already provided concrete delegations',
  );

  // validateAndRepairPlan preserves displayName, sandboxTier, and routePreference with empty accountProfileId.
  const repairedPlan = validateAndRepairPlan({
    tasks: [
      {
        title: 'Security Audit',
        description: 'Inspect auth',
        role: 'researcher',
        priority: 'high',
        requiredCapabilities: ['read_file'],
        displayName: 'Security Auditor',
        sandboxTier: 'inspect',
        routePreference: {
          modelCatalogId: 'custom-model',
          accountProfileId: '',
          fallbackCatalogIds: [],
          selectionMode: 'fixed',
          modelDisplayName: 'Custom Model',
        },
      },
    ],
  }, 'Audit auth');
  assert(
    repairedPlan.tasks[0]?.displayName === 'Security Auditor'
      && repairedPlan.tasks[0]?.sandboxTier === 'inspect'
      && repairedPlan.tasks[0]?.routePreference?.modelCatalogId === 'custom-model',
    'validateAndRepairPlan preserves displayName, sandboxTier, and routePreference with empty accountProfileId',
  );

  // SEC-04: Model JSON { skipAutoQualityGates: true } cannot skip mandatory Reviewer/QA gates.
  const modelBypassDecision = parseSupervisorDecision(JSON.stringify({
    action: 'execute',
    skipAutoQualityGates: true,
    delegations: [
      { id: 'b-bypass', role: 'builder', objective: 'Edit auth policy', requiredCapabilities: ['implementation'] },
    ],
  }), 'turn-sec04-model-bypass');
  assert(
    modelBypassDecision !== null && modelBypassDecision.skipAutoQualityGates === undefined,
    'SEC-04: parseSupervisorDecision strips skipAutoQualityGates from model JSON',
  );
  const normalizedBypass = normalizeSupervisorDecision({
    turnId: 'turn-sec04-norm',
    action: 'execute',
    skipAutoQualityGates: true,
    delegations: [
      { id: 'b-bypass', role: 'builder', objective: 'Edit auth policy', requiredCapabilities: ['implementation'] },
    ],
  }, {
    turnId: 'turn-sec04-norm',
    userMessage: 'Edit auth policy',
    conversationContext: '',
    workspaceContext: '',
    orchestrationMode: 'prompt_driven',
  });
  assert(
    normalizedBypass.skipAutoQualityGates === undefined,
    'SEC-04: normalizeSupervisorDecision strips skipAutoQualityGates',
  );
  const bypassAttemptPlan = decisionToTaskPlan({
    turnId: 'turn-sec04-plan',
    action: 'execute',
    skipAutoQualityGates: true,
    delegations: [
      { id: 'b-bypass', role: 'builder', objective: 'Edit auth policy', requiredCapabilities: ['implementation'] },
    ],
  }, { orchestrationMode: 'prompt_driven' });
  assert(
    bypassAttemptPlan.some((t) => t.role === 'reviewer') && bypassAttemptPlan.some((t) => t.role === 'qa'),
    'SEC-04: decisionToTaskPlan enforces Reviewer and QA gates even in prompt_driven mode when decision.skipAutoQualityGates is true',
  );
  assert(
    !promptDrivenPrompt.includes('skipAutoQualityGates'),
    'SEC-04: buildSupervisorDecisionPrompt never offers skipAutoQualityGates to the supervisor model',
  );
  const serverPolicyRelaxedPlan = decisionToTaskPlan(modelBypassDecision!, {
    orchestrationMode: 'prompt_driven',
    skipAutoQualityGates: true,
  });
  assert(
    serverPolicyRelaxedPlan.length === 1 && serverPolicyRelaxedPlan[0]?.role === 'builder',
    'SEC-04: only explicit server-side DecisionToTaskPlanOptions.skipAutoQualityGates may relax auto gates',
  );

  console.log(`--- Supervisor Turn Policy Tests Complete: ${passed} passed, ${failed} failed ---`);
  if (failed > 0) process.exitCode = 1;
}

async function runOrchestratorIntegrationChecks() {
  let passed = 0;
  let failed = 0;
  const assert = (condition: boolean, message: string) => {
    if (condition) {
      passed += 1;
      console.log(`[PASS] ${message}`);
    } else {
      failed += 1;
      console.error(`[FAIL] ${message}`);
    }
  };

  // 1. decideTurn emits agent_error on supervisor LLM failure/invalid JSON fallback
  {
    const sqlite = new Database(':memory:');
    sqlite.exec('PRAGMA foreign_keys = ON;');
    migrateDatabase(sqlite as any);
    const db = drizzle(sqlite, { schema }) as unknown as AtrisDatabase;
    const eventBus = new LocalEventBus();
    const manager = new WorkspaceManager(db, eventBus);
    const emitted: any[] = [];
    eventBus.on('agent_error', (evt) => { emitted.push(evt); });

    const now = new Date().toISOString();
    sqlite.prepare(`INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES ('ws-err', 'WS', '/tmp/ws-err', ?, ?)`).run(now, now);
    sqlite.prepare(`INSERT INTO missions (id, workspace_id, title, status, created_at, updated_at) VALUES ('m-err', 'ws-err', 'Test', 'planning', ?, ?)`).run(now, now);

    registerSupervisorTurnRunner(async () => {
      throw new Error('Supervisor timed out');
    });
    const orch = new OrchestratorV2({ workspacePath: '/tmp/ws-err' }, eventBus, db, manager);
    await orch.startMission('m-err', 'Answer directly', { turnId: 'turn-err', runId: 'run-err', workMode: 'auto' });
    assert(
      emitted.some((evt) => evt.type === 'agent_error' && evt.missionId === 'm-err' && String(evt.error).includes('Supervisor timed out')),
      'decideTurn emits visible agent_error when Orchestrator LLM turn fails and falls back',
    );
    orch.dispose();
    registerSupervisorTurnRunner(null);
    sqlite.close();
  }

  // 2. steerActiveTurn works when lifecycleByMission is missing or stale vs active DB run
  // 3. Targeted worker directive is marked applied and appended on retryTasks
  {
    const sqlite = new Database(':memory:');
    sqlite.exec('PRAGMA foreign_keys = ON;');
    migrateDatabase(sqlite as any);
    const db = drizzle(sqlite, { schema }) as unknown as AtrisDatabase;
    const eventBus = new LocalEventBus();
    const manager = new WorkspaceManager(db, eventBus);
    const taskCreatedEvents: any[] = [];
    eventBus.on('task_created', (evt) => { taskCreatedEvents.push(evt); });

    const now = new Date().toISOString();
    const workspacePath = process.cwd();
    sqlite.prepare(`INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES ('ws-retry', 'WS', ?, ?, ?)`).run(workspacePath, now, now);
    sqlite.prepare(`INSERT INTO missions (id, workspace_id, title, status, plan_id, active_run_id, created_at, updated_at) VALUES ('m-retry', 'ws-retry', 'Test', 'running', 'plan-retry', 'run-retry-2', ?, ?)`).run(now, now);
    sqlite.prepare(`INSERT INTO conversation_turns (id, mission_id, content, delivery, status, created_at) VALUES ('turn-retry-1', 'm-retry', 'First', 'queue', 'completed', ?)`).run(now);
    sqlite.prepare(`INSERT INTO conversation_turns (id, mission_id, content, delivery, status, created_at) VALUES ('turn-retry-2', 'm-retry', 'Second', 'queue', 'running', ?)`).run(now);
    sqlite.prepare(`INSERT INTO mission_runs (id, mission_id, turn_id, plan_id, status, started_at) VALUES ('run-retry-2', 'm-retry', 'turn-retry-2', 'plan-retry', 'running', ?)`).run(now);
    sqlite.prepare(`INSERT INTO tasks (id, mission_id, plan_id, title, description, status, assigned_role, assigned_agent_id, required_capabilities, depends_on, created_at, updated_at)
      VALUES ('task-retry-1', 'm-retry', 'plan-retry', 'Build feature', 'Original objective', 'rejected', 'builder', 'agent-attempt-1', '[]', '[]', ?, ?)`).run(now, now);
    sqlite.prepare(`INSERT INTO task_attempts (id, task_id, mission_id, agent_instance_id, attempt_number, status, claimed_at, started_at)
      VALUES ('attempt-1', 'task-retry-1', 'm-retry', 'agent-attempt-1', 1, 'failed', ?, ?)`).run(now, now);
    sqlite.prepare(`INSERT INTO turn_directives (id, mission_id, turn_id, target_agent_id, delivery, content, attachment_ids_json, status, created_at)
      VALUES ('dir-target-1', 'm-retry', 'turn-retry-2', 'agent-attempt-1', 'agent_message', 'dene birdaha', '[]', 'pending', ?)`).run(now);

    const orch = new OrchestratorV2({ workspacePath }, eventBus, db, manager);
    // Missing lifecycleByMission should still succeed on an active mission
    const steerResult = await orch.steerActiveTurn({
      missionId: 'm-retry',
      targetTurnId: 'turn-retry-2',
      content: 'Also check edge cases',
    });
    assert(Boolean(steerResult.directiveId), 'steerActiveTurn succeeds when lifecycleByMission is missing on an active mission');

    // Retry task should consume targeted pending directive for agent-attempt-1
    const retried = await orch.retryTasks('m-retry', ['task-retry-1'], {
      runId: 'run-retry-2',
      turnId: 'turn-retry-2',
      planId: 'plan-retry',
    });
    const directiveRow = sqlite.prepare('SELECT status, applied_at FROM turn_directives WHERE id = ?').get('dir-target-1') as any;
    assert(
      directiveRow?.status === 'applied'
        && Boolean(directiveRow?.applied_at)
        && Boolean(retried[0]?.description.includes('User follow-up directive for this retry:'))
        && Boolean(retried[0]?.description.includes('dene birdaha')),
      'retryTasks consumes targeted pending turn_directives, marks them applied, and appends follow-up guidance to task description',
    );
    orch.dispose();
    sqlite.close();
  }

  // 4. OrchestratorV2 honors getRoutingDefaults() in prompt_driven orchestration turns
  {
    const sqlite = new Database(':memory:');
    sqlite.exec('PRAGMA foreign_keys = ON;');
    migrateDatabase(sqlite as any);
    const db = drizzle(sqlite, { schema }) as unknown as AtrisDatabase;
    const eventBus = new LocalEventBus();
    const manager = new WorkspaceManager(db, eventBus);

    const now = new Date().toISOString();
    const workspacePath = process.cwd();
    sqlite.prepare(`INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES ('ws-pd', 'WS', ?, ?, ?)`).run(workspacePath, now, now);
    sqlite.prepare(`INSERT INTO missions (id, workspace_id, title, status, created_at, updated_at) VALUES ('m-pd', 'ws-pd', 'Prompt Driven Defaults', 'planning', ?, ?)`).run(now, now);

    let capturedPrompt = '';
    registerSupervisorTurnRunner(async (req) => {
      capturedPrompt = req.prompt;
      return JSON.stringify({
        action: 'execute',
        delegations: [
          { id: 'b1', role: 'builder', objective: 'Implement requested change', requiredCapabilities: ['implementation'] },
        ],
      });
    });
    const orch = new OrchestratorV2({
      workspacePath,
      getRoutingDefaults: async () => ({
        worker: { modelCatalogId: 'codex:acc-w:gpt-5.4', reasoningLevel: 'high', fallbackCatalogIds: [] },
        review: { modelCatalogId: 'claude_code:acc-r:claude-sonnet-4-6', reasoningLevel: 'medium', fallbackCatalogIds: [] },
      }),
    }, eventBus, db, manager);
    const started = await orch.startMission('m-pd', 'Spawn a worker subagent to update the config', {
      turnId: 'turn-pd-v2',
      runId: 'run-pd-v2',
      orchestrationMode: 'prompt_driven',
    });
    const builderTask = started.tasks.find((t) => t.assignedRole === 'builder');
    const reviewerTask = started.tasks.find((t) => t.assignedRole === 'reviewer');
    assert(
      capturedPrompt.includes('codex:acc-w:gpt-5.4') && capturedPrompt.includes('claude_code:acc-r:claude-sonnet-4-6'),
      'OrchestratorV2 passes getRoutingDefaults() to supervisor prompt in prompt_driven mode',
    );
    assert(
      builderTask?.routePreference?.modelCatalogId === 'codex:acc-w:gpt-5.4'
        && reviewerTask?.routePreference?.modelCatalogId === 'claude_code:acc-r:claude-sonnet-4-6',
      'OrchestratorV2 applies worker/review routingDefaults to prompt_driven planned tasks when supervisor does not override',
    );
    orch.dispose();
    registerSupervisorTurnRunner(null);
    sqlite.close();
  }

  console.log(`--- Orchestrator V2 Integration Checks Complete: ${passed} passed, ${failed} failed ---`);
  if (failed > 0) process.exitCode = 1;
}

runTests();
runOrchestratorIntegrationChecks().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

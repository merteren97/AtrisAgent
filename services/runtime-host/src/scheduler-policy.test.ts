import type { AccountProfile, ModelDescriptor, WorkerRequest } from '@atris-agent-code/domain';
import { Scheduler } from './scheduler';

function profile(id: string, runtimeType: AccountProfile['runtimeType']): AccountProfile {
  const now = new Date().toISOString();
  return {
    id,
    provider: runtimeType === 'codex' ? 'openai' : runtimeType === 'claude_code' ? 'anthropic' : 'opencode',
    runtimeType,
    profileName: `${runtimeType}-${id}`,
    authStatus: 'connected',
    configDir: '',
    supportedModels: [],
    usageScope: null,
    createdAt: now,
    updatedAt: now,
    allowedRoles: ['builder'],
    schedulerAuto: true,
    capabilitySnapshot: { worktreeAwareness: true },
  };
}

function model(
  catalogId: string,
  accountProfileId: string,
  runtimeId: ModelDescriptor['runtimeId'],
  options: Partial<ModelDescriptor> = {},
): ModelDescriptor {
  return {
    catalogId,
    runtimeId,
    accountProfileId,
    providerId: runtimeId === 'codex' ? 'openai' : runtimeId === 'claude_code' ? 'anthropic' : 'opencode',
    runtimeModelId: catalogId,
    displayName: catalogId,
    supportedRoles: ['builder'],
    supportedReasoning: ['medium', 'high'],
    inputModalities: ['text'],
    availability: 'available',
    source: 'discovered',
    ...options,
  };
}

function request(overrides: Partial<WorkerRequest> = {}): WorkerRequest {
  return {
    role: 'builder',
    capabilities: [],
    task: 'test routing',
    priority: 'medium',
    requiresWorktree: true,
    ...overrides,
  };
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`[FAIL] ${message}`);
  console.log(`[PASS] ${message}`);
}

function run(): void {
  const scheduler = new Scheduler({ availableAdapters: ['codex', 'claude_code', 'opencode'] });
  const codex = profile('profile-codex', 'codex');
  const claude = profile('profile-claude', 'claude_code');
  const codexModel = model('codex-model', codex.id, 'codex');
  const claudeModel = model('claude-model', claude.id, 'claude_code', { isDefault: true });
  const profiles = [codex, claude];
  const models = [codexModel, claudeModel];

  const auto = scheduler.resolveRoute(request({
    routeSelectionMode: 'auto',
    preferredCatalogId: codexModel.catalogId,
    preferredAccountProfileId: codex.id,
    preferredReasoning: 'low',
  }), profiles, models);
  assert(auto.model?.catalogId === claudeModel.catalogId, 'Auto mode ignores stale configured route hints and delegates selection to scheduler scoring');
  assert(auto.reasoningLevel === 'high', 'Auto mode ignores configured reasoning and defaults worker/subagent routes to High reasoning');

  const hydrogenModel = model('gemini-4-hydrogen', claude.id, 'claude_code', {
    supportedReasoning: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoning: 'high',
  });
  const hydrogenRoute = scheduler.resolveRoute(request({
    routeSelectionMode: 'auto',
  }), [claude], [hydrogenModel]);
  assert(hydrogenRoute.reasoningLevel === 'high', 'Hydrogen family routes default to High reasoning for subagents and workers');

  const autoEnabled = profile('profile-auto-enabled', 'codex');
  const autoDisabled = { ...profile('profile-auto-disabled', 'claude_code'), schedulerAuto: false };
  const autoEnabledModel = model('auto-enabled-model', autoEnabled.id, 'codex', { availability: 'unknown' });
  const autoDisabledModel = model('auto-disabled-model', autoDisabled.id, 'claude_code', { isDefault: true });
  const schedulerAutoRoute = scheduler.resolveRoute(
    request({ routeSelectionMode: 'auto' }),
    [autoEnabled, autoDisabled],
    [autoEnabledModel, autoDisabledModel],
  );
  assert(schedulerAutoRoute.profile?.id === autoEnabled.id, 'Auto mode excludes profiles whose schedulerAuto flag is disabled');

  const explicitDisabledRoute = scheduler.resolveRoute(
    request({ routeSelectionMode: 'prefer', preferredAccountProfileId: autoDisabled.id }),
    [autoEnabled, autoDisabled],
    [autoEnabledModel, autoDisabledModel],
  );
  assert(explicitDisabledRoute.profile?.id === autoDisabled.id, 'Prefer mode may explicitly target a scheduler-disabled profile');

  const preferred = scheduler.resolveRoute(request({
    routeSelectionMode: 'prefer',
    preferredCatalogId: codexModel.catalogId,
    preferredAccountProfileId: codex.id,
    preferredReasoning: 'high',
    routingSource: 'team_template',
  }), profiles, models);
  assert(preferred.model?.catalogId === codexModel.catalogId, 'Prefer mode prioritizes the configured account-scoped model');
  assert(preferred.reasoningLevel === 'high', 'Prefer mode applies configured reasoning when the model supports it');
  assert(preferred.reasons.some((reason) => reason.includes('team template')), 'Resolved route records its execution-policy source');

  const fallbackModel = model('codex-fallback', codex.id, 'codex');
  const fixedFallback = scheduler.resolveRoute(request({
    routeSelectionMode: 'fixed',
    preferredCatalogId: 'missing-primary',
    preferredAccountProfileId: codex.id,
    fallbackCatalogIds: [fallbackModel.catalogId],
  }), profiles, [...models, fallbackModel]);
  assert(fixedFallback.model?.catalogId === fallbackModel.catalogId, 'Fixed mode uses ordered fallbacks when the primary route cannot run');

  const crossAccountFallback = model('claude-cross-account-fallback', claude.id, 'claude_code');
  const fixedCrossAccount = scheduler.resolveRoute(request({
    routeSelectionMode: 'fixed',
    preferredCatalogId: 'missing-primary',
    preferredAccountProfileId: codex.id,
    fallbackCatalogIds: [crossAccountFallback.catalogId],
  }), profiles, [...models, crossAccountFallback]);
  assert(
    fixedCrossAccount.model?.catalogId === crossAccountFallback.catalogId && fixedCrossAccount.profile?.id === claude.id,
    'Fixed mode permits an explicitly listed fallback to cross account/runtime boundaries',
  );
  assert(
    fixedCrossAccount.reasons.some((reason) => reason.includes('outside preferred account')),
    'Cross-account fallback is recorded explicitly in the route reasons',
  );

  const fixedAccount = scheduler.resolveRoute(request({
    routeSelectionMode: 'fixed',
    preferredAccountProfileId: claude.id,
  }), profiles, models);
  assert(fixedAccount.profile?.id === claude.id, 'Fixed account-only policy cannot escape to another account');

  const capable = { ...codex, capabilitySnapshot: { worktreeAwareness: true } };
  const incapable = { ...claude, capabilitySnapshot: { worktreeAwareness: false } };
  const capabilityRoute = scheduler.resolveRoute(request({ capabilities: ['workspace-write'] }), [capable, incapable], [codexModel, claudeModel]);
  assert(capabilityRoute.profile?.id === capable.id, 'Scheduler excludes runtimes that do not advertise a required runtime capability');
  assert(scheduler.canFulfill(request({ capabilities: ['implementation'] })), 'Scheduler canFulfill accepts semantic task capabilities when an adapter is registered');
  assert(!new Scheduler({ availableAdapters: [] }).canFulfill(request()), 'Scheduler canFulfill rejects requests when no adapter is registered');

  let rejected = false;
  try {
    scheduler.resolveRoute(request({
      routeSelectionMode: 'fixed',
      preferredAccountProfileId: 'missing-profile',
    }), profiles, models);
  } catch (error) {
    rejected = error instanceof Error && error.message.includes('fixed');
  }
  assert(rejected, 'Fixed mode fails explicitly when no permitted route is runnable');

  // Empty/omitted allowedRoles allows all roles (zero-config local CLI readiness).
  const zeroConfigProfile: AccountProfile = { ...codex, id: 'codex-zero', allowedRoles: [] };
  const zeroConfigModel: ModelDescriptor = {
    ...codexModel,
    catalogId: 'cat-zero',
    accountProfileId: 'codex-zero',
    supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
    tier: 'fast',
  };
  const zeroConfigRoute = scheduler.resolveRoute(request({ role: 'qa' }), [zeroConfigProfile], [zeroConfigModel]);
  assert(zeroConfigRoute.profile?.id === 'codex-zero', 'Empty allowedRoles allows all roles for zero-config CLI readiness');

  // Tier matching and rateLimitedCatalogIds exclusion.
  const deepModel: ModelDescriptor = { ...zeroConfigModel, catalogId: 'cat-deep', runtimeModelId: 'o3-pro', displayName: 'o3 Pro', tier: 'deep', strengths: ['deep_reasoning'] };
  const fastModel: ModelDescriptor = { ...zeroConfigModel, catalogId: 'cat-fast', runtimeModelId: 'gpt-5-mini', displayName: 'GPT-5 Mini', tier: 'fast', strengths: ['fast_iteration'] };
  const tierRoute = scheduler.resolveRoute(
    request({ role: 'builder' }),
    [zeroConfigProfile],
    [deepModel, fastModel],
    { preferredTier: 'fast', rateLimitedCatalogIds: new Set(['cat-deep']) },
  );
  assert(tierRoute.model?.catalogId === 'cat-fast', 'Scheduler respects preferredTier and skips rateLimitedCatalogIds');

  // Role-aware reasoning caps: researcher defaults to low; builder avoids auto-escalating to xhigh.
  const researcherReasoningModel: ModelDescriptor = {
    ...zeroConfigModel,
    catalogId: 'cat-research-reasoning',
    supportedReasoning: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoning: 'xhigh',
  };
  const researcherRoute = scheduler.resolveRoute(
    request({ role: 'researcher', requiresWorktree: false }),
    [zeroConfigProfile],
    [researcherReasoningModel],
  );
  assert(researcherRoute.reasoningLevel === 'low', 'Researcher role defaults to low reasoning instead of burning xhigh tokens');

  const xhighOnlyBuilderModel: ModelDescriptor = {
    ...zeroConfigModel,
    catalogId: 'cat-builder-xhigh',
    supportedReasoning: ['medium', 'xhigh'],
    defaultReasoning: 'xhigh',
  };
  const builderCappedRoute = scheduler.resolveRoute(
    request({ role: 'builder' }),
    [zeroConfigProfile],
    [xhighOnlyBuilderModel],
  );
  assert(builderCappedRoute.reasoningLevel === 'medium', 'Builder role avoids auto-escalating to xhigh when medium is available');

  // Hybrid local offload: researcher automatically prefers free_local over frontier when available.
  const localProfile: AccountProfile = {
    ...profile('profile-local', 'openai_compatible'),
    provider: 'local',
    allowedRoles: ['researcher', 'orchestrator', 'reviewer', 'qa'],
    capabilitySnapshot: { streaming: true, toolCalling: true, readOnlyInspection: true, localEndpoint: true },
  };
  const localModel: ModelDescriptor = {
    ...model('openai_compatible:profile-local:qwen3-32b', localProfile.id, 'openai_compatible', {
      providerId: 'local',
      supportedRoles: ['researcher', 'orchestrator', 'reviewer', 'qa'],
      supportedReasoning: ['low', 'medium'],
      tier: 'balanced',
      costTier: 'free_local',
    }),
  };
  const frontierResearchModel: ModelDescriptor = {
    ...zeroConfigModel,
    catalogId: 'cat-frontier-research',
    tier: 'balanced',
    costTier: 'frontier',
  };
  const hybridScheduler = new Scheduler({ availableAdapters: ['codex', 'claude_code', 'opencode', 'openai_compatible'] });
  const hybridResearchRoute = hybridScheduler.resolveRoute(
    request({ role: 'researcher', requiresWorktree: false }),
    [zeroConfigProfile, localProfile],
    [frontierResearchModel, localModel],
  );
  assert(
    hybridResearchRoute.model?.catalogId === localModel.catalogId,
    'Hybrid routing prefers free_local model for read-only researcher tasks',
  );

  console.log('\nScheduler policy tests passed.');
}

run();

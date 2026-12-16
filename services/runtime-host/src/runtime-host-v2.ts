import {
  LocalEventBus,
  redactSensitiveValue,
  registerSupervisorPlanningResourcesProvider,
  registerSupervisorTurnRunner,
  unregisterSupervisorPlanningResourcesProvider,
  unregisterSupervisorTurnRunner,
  type SupervisorPlanningResources,
  type SupervisorPlanningResourcesProvider,
  type SupervisorPlanningRole,
  type SupervisorRequestedProfiles,
  type SupervisorTurnRuntimeRequest,
  type SupervisorTurnRunner,
  type Unsubscribe,
} from '@atris-agent-code/event-bus';
import type {
  CanonicalReasoning,
  EffectiveRoutingPreference,
  ModelDescriptor,
  RuntimeType,
  WorkerRequest,
  AgentRole,
  AgentProfileScopeType,
} from '@atris-agent-code/domain';
import { isRoleAllowedByProfile, mergeAgentProfiles } from '@atris-agent-code/domain';
import type { WorkspaceManager } from '@atris-agent-code/workspace-manager';
import {
  RuntimeHost as LegacyRuntimeHost,
  type MissionRoutingPreference,
  type RuntimeHostConfig,
} from './runtime-host';
import { classifyRuntimeFailure } from './runtime-failure';
import { Scheduler } from './scheduler';
import { translatePermissionForRuntime } from './permission-translator';
import { BaseRuntimeAdapter } from './adapters/base-adapter';
import { CodexAdapter } from './adapters/codex-adapter';
import { ClaudeCodeAdapter } from './adapters/claude-code-adapter';
import { AntigravityAdapter } from './adapters/antigravity-adapter';
import { OpenCodeAdapter } from './adapters/opencode-adapter';
import { OpenAICompatibleAdapter } from './adapters/openai-compatible-adapter';

const SUPERVISOR_TIMEOUT_MS = 180_000;
const ADAPTER_IDS: RuntimeType[] = ['codex', 'claude_code', 'antigravity', 'opencode', 'openai_compatible'];
const PLANNING_WORKER_ROLES: readonly SupervisorPlanningRole[] = ['researcher', 'builder', 'reviewer', 'qa'];
const MAX_PROCESS_DELTA_CHARS = 8_000;
const MAX_PROCESS_RESULT_CHARS = 16_000;
const DEFAULT_SUPERVISOR_IDLE_TTL_MS = 10 * 60_000;

function isPlanningWorkerRole(role: AgentRole): role is SupervisorPlanningResources['specialists'][number]['role'] {
  return (PLANNING_WORKER_ROLES as readonly AgentRole[]).includes(role);
}

interface SupervisorSession {
  adapter: BaseRuntimeAdapter;
  adapterId: RuntimeType;
  providerSessionId: string;
  profileId?: string;
  agentProfileId?: string;
  cwd: string;
  enableCoordinationMcp?: boolean;
  policyFingerprint?: string;
  controlPlaneKey?: string;
  busy: boolean;
  discarded?: boolean;
  lastUsedAt: number;
  evictionTimer?: ReturnType<typeof setTimeout>;
}

function boundedObservationText(value: unknown, maxChars: number): string {
  const safe = String(redactSensitiveValue(String(value ?? '')));
  return safe.length > maxChars ? `${safe.slice(0, maxChars)}\n[truncated]` : safe;
}

function isUnverifiedCatalogRoute(model?: ModelDescriptor): boolean {
  if (!model || model.runtimeModelId === 'antigravity-active-route') return false;
  return model.source === 'cached' || model.availability === 'unknown';
}

/**
 * Phase 2 runtime host.
 *
 * Normal worker execution continues through RuntimeHost. The V2 wrapper adds a
 * provider-independent, isolated one-shot execution lane for the persistent
 * Orchestrator. The lane deliberately uses a private LocalEventBus so supervisor
 * planning/decision events never impersonate mission task lifecycle events.
 */
export class RuntimeHostV2 extends LegacyRuntimeHost {
  private readonly v2WorkspaceManager?: WorkspaceManager;
  private readonly v2WorkspacePath: string;
  private readonly supervisorRouting = new Map<string, MissionRoutingPreference>();
  private readonly activeSupervisorTurns = new Map<string, Set<{ adapter: BaseRuntimeAdapter; cancel: () => void }>>();
  private readonly pendingSupervisorShutdowns = new Map<string, Set<BaseRuntimeAdapter>>();
  private readonly supervisorRunner: SupervisorTurnRunner;
  private readonly supervisorPlanningResourcesProvider: SupervisorPlanningResourcesProvider;
  private readonly supervisorSessions = new Map<string, SupervisorSession>();
  private readonly supervisorIdleTtlMs: number;
  private observationBus?: LocalEventBus;

  constructor(
    eventBus?: LocalEventBus,
    config: RuntimeHostConfig = {},
    workspaceManager?: WorkspaceManager,
  ) {
    super(eventBus, config, workspaceManager);
    this.v2WorkspaceManager = workspaceManager ?? config.workspaceManager;
    this.v2WorkspacePath = config.workspacePath || process.cwd();
    this.supervisorIdleTtlMs = Math.max(1, config.supervisorSessionIdleTtl ?? DEFAULT_SUPERVISOR_IDLE_TTL_MS);
    this.observationBus = eventBus;
    this.supervisorRunner = (request) => this.runSupervisorTurn(request);
    this.supervisorPlanningResourcesProvider = (missionId, requestedProfiles) => this.getSupervisorPlanningResources(missionId, requestedProfiles);
    registerSupervisorTurnRunner(this.supervisorRunner);
    registerSupervisorPlanningResourcesProvider(this.supervisorPlanningResourcesProvider);
  }

  override setMissionRoutingPreference(missionId: string, preference: MissionRoutingPreference): void {
    super.setMissionRoutingPreference(missionId, preference);
    const scope = preference.scopeRole || preference.targetRole;
    if (!scope || scope === 'orchestrator' || scope === 'mission') {
      // Keep the conversation's Orchestrator route durable across terminal turns.
      // The legacy runtime clears per-run routing on mission completion, but a
      // conversation-level supervisor should stay on the user's selected model.
      this.supervisorRouting.set(missionId, { ...preference });
    }
  }

  override clearMissionRoutingPreference(missionId: string, preserveSupervisor = true): void {
    // Clear the legacy per-run worker override while intentionally preserving the
    // supervisor route for the next turn in the same conversation.
    super.clearMissionRoutingPreference(missionId);
    if (!preserveSupervisor) this.supervisorRouting.delete(missionId);
  }

  override async stopAll(): Promise<void> {
    unregisterSupervisorTurnRunner(this.supervisorRunner);
    unregisterSupervisorPlanningResourcesProvider(this.supervisorPlanningResourcesProvider);
    this.supervisorRouting.clear();
    const failures: unknown[] = [];
    const recordFailure = (error: unknown) => failures.push(error);
    const sessions = [...this.supervisorSessions.entries()];
    await Promise.all(sessions.map(async ([missionId, session]) => {
      let sessionFailed = false;
      session.discarded = true;
      if (session.evictionTimer) clearTimeout(session.evictionTimer);
      try { await session.adapter.releaseProviderSession(session.providerSessionId); } catch (error) { sessionFailed = true; recordFailure(error); }
      try { await session.adapter.shutdown(); } catch (error) { sessionFailed = true; recordFailure(error); }
      if (!sessionFailed) this.supervisorSessions.delete(missionId);
    }));
    const turns = [...this.activeSupervisorTurns.entries()];
    for (const [, missionTurns] of turns) for (const turn of missionTurns) turn.cancel();
    const failedTurnAdapters = new Map<string, Set<BaseRuntimeAdapter>>();
    await Promise.all(turns.flatMap(([missionId, missionTurns]) => [...new Set([...missionTurns].map((turn) => turn.adapter))].map(async (adapter) => {
      try {
        await adapter.shutdown();
      } catch (error) {
        recordFailure(error);
        const retained = failedTurnAdapters.get(missionId) || new Set<BaseRuntimeAdapter>();
        retained.add(adapter);
        failedTurnAdapters.set(missionId, retained);
      }
    })));
    this.activeSupervisorTurns.clear();
    for (const [missionId, adapters] of failedTurnAdapters) {
      const retained = this.pendingSupervisorShutdowns.get(missionId) || new Set<BaseRuntimeAdapter>();
      for (const adapter of adapters) retained.add(adapter);
      this.pendingSupervisorShutdowns.set(missionId, retained);
    }
    const pendingShutdowns = [...this.pendingSupervisorShutdowns.entries()];
    await Promise.all(pendingShutdowns.map(async ([missionId, adapters]) => {
      const remaining = new Set<BaseRuntimeAdapter>();
      await Promise.all([...adapters].map(async (adapter) => {
        try { await adapter.shutdown(); } catch (error) { remaining.add(adapter); recordFailure(error); }
      }));
      if (remaining.size > 0) this.pendingSupervisorShutdowns.set(missionId, remaining);
      else this.pendingSupervisorShutdowns.delete(missionId);
    }));
    await super.stopAll().catch(recordFailure);
    if (failures.length > 0) {
      throw new AggregateError(failures, `Runtime shutdown completed with ${failures.length} cleanup failure(s).`);
    }
  }

  override setEventBus(eventBus: LocalEventBus): void {
    super.setEventBus(eventBus);
    this.observationBus = eventBus;
  }

  override async stopMission(missionId: string, runId?: string): Promise<void> {
    // A task-only retry does not own the persistent supervisor conversation.
    if (runId) return super.stopMission(missionId, runId);
    const turns = [...(this.activeSupervisorTurns.get(missionId) || [])];
    const stopSupervisor = async () => {
      const adapters = [...new Set([...turns.map((turn) => turn.adapter), ...(this.pendingSupervisorShutdowns.get(missionId) || [])])];
      if (adapters.length > 0) {
        for (const turn of turns) turn.cancel();
        const results = await Promise.allSettled(adapters.map((adapter) => adapter.shutdown()));
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failures.length) {
          // Turn completion removes activeSupervisorTurns independently. Retain
          // failed process ownership outside that map until a retry confirms exit.
          this.pendingSupervisorShutdowns.set(missionId, new Set(adapters.filter((_, index) => results[index].status === 'rejected')));
          throw new AggregateError(failures.map((result) => result.reason), 'Supervisor process cleanup failed; retry cancellation.');
        }
        this.pendingSupervisorShutdowns.delete(missionId);
        this.activeSupervisorTurns.delete(missionId);
      }
      await this.discardSupervisorSession(missionId, true);
    };
    const results = await Promise.allSettled([stopSupervisor(), super.stopMission(missionId)]);
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason), failures.map((result) => String(result.reason)).join('; '));
  }

  private async resolveSupervisorPreference(missionId: string): Promise<EffectiveRoutingPreference | undefined> {
    const explicit = this.supervisorRouting.get(missionId);
    if (explicit) {
      return {
        modelCatalogId: explicit.modelCatalogId,
        accountProfileId: explicit.accountProfileId,
        reasoningLevel: explicit.reasoningLevel,
        fallbackCatalogIds: explicit.fallbackCatalogIds || [],
        selectionMode: explicit.selectionMode || (explicit.modelCatalogId ? 'fixed' : 'prefer'),
        source: 'explicit',
      };
    }
    const persisted = await this.v2WorkspaceManager?.getLatestSupervisorSessionMetadata(missionId);
    if (persisted?.route) {
      return {
        modelCatalogId: persisted.route.modelCatalogId || undefined,
        accountProfileId: persisted.route.accountProfileId || undefined,
        reasoningLevel: persisted.route.reasoningLevel || undefined,
        fallbackCatalogIds: [],
        selectionMode: persisted.route.selectionMode,
        source: persisted.route.source,
      };
    }
    return this.v2WorkspaceManager?.resolveRoleExecutionPolicy(missionId, 'orchestrator');
  }

  private async discardSupervisorSession(missionId: string, requireStopped = false): Promise<void> {
    const session = this.supervisorSessions.get(missionId);
    if (!session) return;
    session.discarded = true;
    if (session.evictionTimer) clearTimeout(session.evictionTimer);
    await session.adapter.releaseProviderSession(session.providerSessionId).catch(() => undefined);
    if (requireStopped) await session.adapter.shutdown();
    else await session.adapter.shutdown().catch(() => undefined);
    if (this.supervisorSessions.get(missionId) === session) this.supervisorSessions.delete(missionId);
  }

  private scheduleSupervisorEviction(missionId: string, session: SupervisorSession): void {
    if (session.discarded || this.supervisorSessions.get(missionId) !== session) return;
    if (session.evictionTimer) clearTimeout(session.evictionTimer);
    const checkEviction = () => {
      if (session.busy || session.discarded || this.supervisorSessions.get(missionId) !== session) return;
      const elapsed = Date.now() - session.lastUsedAt;
      const remaining = this.supervisorIdleTtlMs - elapsed;
      if (remaining <= 0) {
        void this.discardSupervisorSession(missionId);
      } else {
        session.evictionTimer = setTimeout(checkEviction, Math.max(1, remaining));
        session.evictionTimer.unref?.();
      }
    };
    session.evictionTimer = setTimeout(checkEviction, this.supervisorIdleTtlMs);
    session.evictionTimer.unref?.();
  }

  private createIsolatedAdapter(runtimeType: RuntimeType, eventBus: LocalEventBus): BaseRuntimeAdapter {
    switch (runtimeType) {
      case 'codex': return new CodexAdapter(eventBus);
      case 'claude_code': return new ClaudeCodeAdapter(eventBus);
      case 'antigravity': return new AntigravityAdapter(eventBus);
      case 'opencode': return new OpenCodeAdapter(eventBus);
      case 'openai_compatible': return new OpenAICompatibleAdapter(eventBus);
      default: throw new Error(`Unsupported supervisor runtime '${runtimeType}'.`);
    }
  }

  private async getSupervisorPlanningResources(missionId: string, requestedProfiles?: SupervisorRequestedProfiles): Promise<SupervisorPlanningResources> {
    const manager = this.v2WorkspaceManager;
    if (!manager) return { models: [], specialists: [] };

    const mission = await manager.getMission(missionId);
    const bindingScopes: Array<{ scopeType: AgentProfileScopeType; scopeId: string }> = [];
    if (mission?.workspaceId) bindingScopes.push({ scopeType: 'workspace', scopeId: mission.workspaceId });
    if (mission?.teamTemplateId) bindingScopes.push({ scopeType: 'team_template', scopeId: mission.teamTemplateId });
    bindingScopes.push({ scopeType: 'global', scopeId: 'global' });

    const bindings = (await Promise.all(bindingScopes.map(({ scopeType, scopeId }) =>
      manager.listAgentProfileBindings({ scopeType, scopeId }),
    ))).flat().filter((binding) => binding.scopeType !== 'global' || binding.isDefault);
    const specialistsById = new Map<string, SupervisorPlanningResources['specialists'][number]>();
    for (const binding of bindings) {
      if (!isPlanningWorkerRole(binding.role)) continue;
      const profile = await manager.getAgentProfile(binding.profileId);
      if (!profile || profile.archivedAt || profile.role !== binding.role) continue;
      const merged = mergeAgentProfiles(profile, binding.override);
      if (!specialistsById.has(merged.id)) {
        specialistsById.set(merged.id, {
          id: merged.id,
          name: merged.name,
          role: binding.role,
          specialty: merged.specialty,
          description: merged.description,
          capabilities: merged.capabilities,
          allowedRoutePolicy: merged.allowedRoutePolicy,
        });
      }
    }
    for (const profile of await manager.listAgentProfiles()) {
      if (!profile.isDefault || !isPlanningWorkerRole(profile.role) || specialistsById.has(profile.id)) continue;
      specialistsById.set(profile.id, {
        id: profile.id,
        name: profile.name,
        role: profile.role,
        specialty: profile.specialty,
        description: profile.description,
        capabilities: profile.capabilities,
        allowedRoutePolicy: profile.allowedRoutePolicy,
      });
    }
    const defaultSpecialists: NonNullable<SupervisorPlanningResources['defaultSpecialists']> = {};
    if (typeof manager.resolveAgentProfileForMission === 'function') {
      for (const role of PLANNING_WORKER_ROLES) {
        const resolution = await manager.resolveAgentProfileForMission({ missionId, role, profileId: requestedProfiles?.[role] });
        const profile = resolution.profile;
        if (profile.id === role) continue;
        const specialist: SupervisorPlanningResources['specialists'][number] = {
          id: profile.id,
          name: profile.name,
          role,
          specialty: profile.specialty,
          description: profile.description,
          capabilities: profile.capabilities,
          allowedRoutePolicy: profile.allowedRoutePolicy,
        };
        defaultSpecialists[role] = specialist;
        specialistsById.set(profile.id, specialist);
      }
    }

    const accountProfiles = (await this.getAccountProfileManager().getProfiles())
      .filter((profile) => profile.authStatus === 'connected');
    const profilesById = new Map(accountProfiles.map((profile) => [profile.id, profile]));
    const connectedIds = new Set(accountProfiles.map((profile) => profile.id));
    const catalog = this.getModelCatalogService();
    let catalogModels = catalog.getCachedCatalog().filter((model) => connectedIds.has(model.accountProfileId));
    const cachedProfileIds = new Set(catalogModels.map((model) => model.accountProfileId));
    if (!catalogModels.length
      || accountProfiles.some((profile) => !cachedProfileIds.has(profile.id))
      || catalogModels.some((model) => model.source === 'cached' || model.availability === 'unknown')) {
      catalogModels = await catalog.discoverLiveModels(accountProfiles);
    }
    const models = catalogModels
      .filter((model) => connectedIds.has(model.accountProfileId)
        && model.availability === 'available'
        && model.source !== 'cached'
        && model.hidden !== true)
      .map((model) => {
        const ownerProfile = profilesById.get(model.accountProfileId);
        return {
          catalogId: model.catalogId,
          accountProfileId: model.accountProfileId,
          runtimeId: model.runtimeId,
          runtimeModelId: model.runtimeModelId,
          displayName: model.displayName,
          routeLabel: model.routeLabel,
          supportedRoles: model.supportedRoles
            .filter(isPlanningWorkerRole)
            .filter((role) => !ownerProfile || isRoleAllowedByProfile(ownerProfile, role)),
          supportedReasoning: model.supportedReasoning,
          defaultReasoning: model.defaultReasoning,
        };
      })
      .filter((model) => model.supportedRoles.length > 0);

    return { models, specialists: [...specialistsById.values()], defaultSpecialists, requestedProfileIds: requestedProfiles };
  }

  async runSupervisorTurn(request: SupervisorTurnRuntimeRequest): Promise<string> {
    const maxRetries = Math.max(0, Math.floor(this.config.maxRateLimitRetries ?? 2));
    const cooldownMs = Math.max(1_000, this.config.rateLimitCooldownMs ?? 90_000);
    const excludedCatalogIds = new Set<string>();
    let preferredTier: import('@atris-agent-code/domain').ModelRoutingTier | undefined;
    let lastRateLimitError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const selectedRouteRef: { catalogId?: string; tier?: import('@atris-agent-code/domain').ModelRoutingTier; adapterId?: string } = {};
      try {
        return await this.runSupervisorTurnOnce(request, { excludedCatalogIds, preferredTier, selectedRouteRef });
      } catch (error) {
        const classification = classifyRuntimeFailure(error, selectedRouteRef.adapterId);
        if (!classification.rateLimited || attempt >= maxRetries || !selectedRouteRef.catalogId) {
          if (lastRateLimitError) {
            const origMsg = lastRateLimitError instanceof Error ? lastRateLimitError.message : String(lastRateLimitError);
            const currMsg = error instanceof Error ? error.message : String(error);
            throw new Error(`${origMsg} (fallback unavailable: ${currMsg})`);
          }
          throw error;
        }
        lastRateLimitError = error;
        const catalog = this.getModelCatalogService();
        if (typeof catalog.markRateLimited === 'function') {
          catalog.markRateLimited(
            selectedRouteRef.catalogId,
            classification.retryAfterMs ?? cooldownMs,
            classification.reason,
          );
        }
        excludedCatalogIds.add(selectedRouteRef.catalogId);
        preferredTier = preferredTier || selectedRouteRef.tier;
      }
    }
    throw new Error('Supervisor turn failed after rate-limit retries.');
  }

  private async runSupervisorTurnOnce(
    request: SupervisorTurnRuntimeRequest,
    retryContext: {
      excludedCatalogIds: Set<string>;
      preferredTier?: import('@atris-agent-code/domain').ModelRoutingTier;
      selectedRouteRef: { catalogId?: string; tier?: import('@atris-agent-code/domain').ModelRoutingTier; adapterId?: string };
    },
  ): Promise<string> {
    const persistedSupervisor = await this.v2WorkspaceManager?.getLatestSupervisorSessionMetadata(request.missionId);
    const agentProfileId = String(request.agentProfileId || request.profileId || persistedSupervisor?.agentProfileId || '').trim() || undefined;
    const agentProfile = await this.resolveAgentProfileForDispatch({
      missionId: request.missionId,
      role: 'orchestrator',
      profileId: agentProfileId,
      explicitProfile: request.agentProfile || request.profile,
    });
    const profilePreference = this.profileRoutingPreference(agentProfile.profile, agentProfile.source);
    const preference = await this.resolveSupervisorPreference(request.missionId);
    const mergedPreference: EffectiveRoutingPreference | undefined = request.modelCatalogId
      || request.accountProfileId
      || request.reasoningLevel
      || request.fallbackCatalogIds?.length
      ? {
          modelCatalogId: request.modelCatalogId || preference?.modelCatalogId,
          accountProfileId: request.accountProfileId || preference?.accountProfileId,
          reasoningLevel: (request.reasoningLevel as CanonicalReasoning | undefined) || preference?.reasoningLevel,
          fallbackCatalogIds: request.fallbackCatalogIds || preference?.fallbackCatalogIds || [],
          selectionMode: request.selectionMode || preference?.selectionMode || (request.modelCatalogId ? 'fixed' : 'prefer'),
          source: 'explicit',
        }
      : preference || profilePreference;

    const profileManager = this.getAccountProfileManager();
    const catalog = this.getModelCatalogService();
    const connectedProfiles = (await profileManager.getProfiles()).filter((profile) => profile.authStatus === 'connected');
    const routedProfiles = mergedPreference
      ? connectedProfiles
      : connectedProfiles.filter((profile) => profile.schedulerAuto !== false);
    const constrainedCached = this.constrainProfileRoutes(agentProfile.profile, routedProfiles, catalog.getCachedCatalog());
    const profiles = constrainedCached.profiles;

    let models = constrainedCached.models;
    const requiredCatalogIds = new Set([
      ...(mergedPreference?.modelCatalogId ? [mergedPreference.modelCatalogId] : []),
      ...(mergedPreference?.fallbackCatalogIds || []),
    ]);
    const selectedModels = models.filter((model) => requiredCatalogIds.has(model.catalogId));
    if (
      models.length === 0
      || [...requiredCatalogIds].some((id) => !models.some((model) => model.catalogId === id))
      || models.some((model) => model.source === 'cached' || model.availability === 'unknown')
      || selectedModels.some((model) => isUnverifiedCatalogRoute(model))
    ) {
      models = await catalog.discoverLiveModels(profiles);
    }
    models = this.constrainProfileRoutes(agentProfile.profile, profiles, models).models;

    const workerRequest: WorkerRequest = {
      role: 'orchestrator',
      capabilities: [...new Set(['planning', 'evaluation', 'delegation', 'conversation', ...agentProfile.profile.capabilities])],
      task: request.prompt,
      priority: 'high',
      requiresWorktree: false,
      preferredCatalogId: mergedPreference?.modelCatalogId,
      preferredAccountProfileId: mergedPreference?.accountProfileId,
      preferredReasoning: mergedPreference?.reasoningLevel,
      fallbackCatalogIds: mergedPreference?.fallbackCatalogIds,
      routeSelectionMode: mergedPreference?.selectionMode,
      routingSource: mergedPreference?.source,
    };

    const scheduler = new Scheduler({ availableAdapters: ADAPTER_IDS });
    const rateLimitedCatalogIds = typeof catalog.getActiveRateLimitedCatalogIds === 'function'
      ? catalog.getActiveRateLimitedCatalogIds()
      : undefined;
    const route = scheduler.resolveRoute(workerRequest, profiles, models, {
      preferredTier: retryContext.preferredTier,
      excludedCatalogIds: retryContext.excludedCatalogIds,
      rateLimitedCatalogIds,
    });
    retryContext.selectedRouteRef.catalogId = route.model?.catalogId;
    retryContext.selectedRouteRef.tier = route.model?.tier;
    retryContext.selectedRouteRef.adapterId = route.adapterId;
    if (isUnverifiedCatalogRoute(route.model)) {
      throw new Error(
        `The selected ${route.model?.displayName || route.model?.runtimeModelId || 'model'} route is not verified by a live runtime catalog. Refresh the connected runtime before starting the supervisor.`,
      );
    }
    const turnBus = new LocalEventBus();
    const cwd = request.workspacePath || this.v2WorkspacePath;
    const enableCoordinationMcp = request.enableCoordinationMcp === true;
    const expectedAccountProfileId = route.profile?.id || 'default';
    const supervisorTransport = route.adapterId === 'opencode'
      ? 'http-session'
      : route.adapterId === 'codex'
        ? 'app-server'
        : route.adapterId === 'claude_code'
          ? 'resumable-process'
          : route.adapterId === 'antigravity'
            ? 'print'
            : undefined;
    const expectedPolicyFingerprint = translatePermissionForRuntime({
      runtimeType: route.adapterId as RuntimeType,
      transport: supervisorTransport,
      role: 'orchestrator',
      isolated: false,
      cwd,
      enableCoordinationMcp,
    }).policyFingerprint;
    const expectedControlPlaneKey = enableCoordinationMcp ? undefined : 'none';
    const probeContext = {
      profileId: expectedAccountProfileId,
      accountProfileId: expectedAccountProfileId,
      cwd,
      policyFingerprint: expectedPolicyFingerprint,
      controlPlaneEnabled: enableCoordinationMcp,
      ...(expectedControlPlaneKey ? { controlPlaneKey: expectedControlPlaneKey } : {}),
    };
    let continuity = this.supervisorSessions.get(request.missionId);
    let continuityRejected = false;
    if (continuity?.busy) throw new Error('A supervisor turn is already in flight for this conversation.');
    if (continuity && (continuity.adapterId !== route.adapterId || continuity.profileId !== route.profile?.id
      || continuity.agentProfileId !== agentProfile.profile.id
      || Boolean(continuity.enableCoordinationMcp) !== enableCoordinationMcp
      || (continuity.policyFingerprint && continuity.policyFingerprint !== expectedPolicyFingerprint)
      || !(await continuity.adapter.probeProviderSession(continuity.providerSessionId, probeContext)))) {
      await this.discardSupervisorSession(request.missionId);
      continuity = undefined;
      continuityRejected = true;
    }
    let adapter = continuity?.adapter || this.createIsolatedAdapter(route.adapterId as RuntimeType, turnBus);
    if (continuity) adapter.setEventBus(turnBus);
    if (route.profile) adapter.configureProfile(route.profile);
    const capabilities = adapter.getSessionContinuityCapabilities();
    if (!continuity && !continuityRejected && capabilities.resumeAfterRestart) {
      const persisted = persistedSupervisor;
      if (persisted?.providerSessionId && persisted.resumeCapability === 'restart'
        && persisted.route.adapterId === route.adapterId
        && persisted.route.accountProfileId === route.profile?.id
        && (persisted.agentProfileId || 'orchestrator') === agentProfile.profile.id
        && await adapter.probeProviderSession(persisted.providerSessionId, probeContext)) {
        continuity = {
          adapter, adapterId: route.adapterId as RuntimeType, providerSessionId: persisted.providerSessionId,
          profileId: route.profile?.id, agentProfileId: agentProfile.profile.id, cwd, enableCoordinationMcp,
          policyFingerprint: expectedPolicyFingerprint, controlPlaneKey: expectedControlPlaneKey,
          busy: false, lastUsedAt: Date.now(),
        };
        this.supervisorSessions.set(request.missionId, continuity);
      }
    }
    if (continuity) continuity.busy = true;

    const sessionId = `orchestrator-${request.turnId}`;
    const syntheticMissionId = `supervisor-${request.missionId}`;
    const effectiveMissionId = enableCoordinationMcp ? request.missionId : syntheticMissionId;
    const syntheticTaskId = `turn-${request.turnId}`;
    const supervisorAttemptId = crypto.randomUUID();
    const unregisterQuestions = this.registerQuestionSessionAdapter(sessionId, adapter, request.missionId);
    let streamedText = '';
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let unsubscribeDelta: Unsubscribe = () => undefined;
    let unsubscribeCompleted: Unsubscribe = () => undefined;
    let unsubscribeFailed: Unsubscribe = () => undefined;
    let unsubscribeActivity: Unsubscribe = () => undefined;
    let cancelTurn: () => void = () => undefined;
    const processBase = {
      missionId: request.missionId,
      turnId: request.turnId,
      processId: sessionId,
      runtimeSessionId: sessionId,
      role: 'orchestrator',
    } as const;
    const emitObservation = (event: Record<string, unknown>) => {
      this.observationBus?.emit({
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        ...processBase,
        ...event,
      } as any);
    };

    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      timeout = undefined;
      unsubscribeDelta();
      unsubscribeCompleted();
      unsubscribeFailed();
      unsubscribeActivity();
      unsubscribeDelta = () => undefined;
      unsubscribeCompleted = () => undefined;
      unsubscribeFailed = () => undefined;
      unsubscribeActivity = () => undefined;
    };

    const armTimeout = (onTimeout: () => void) => {
      if (timeout) clearTimeout(timeout);
      timeout = setTimeout(onTimeout, SUPERVISOR_TIMEOUT_MS);
    };

    const resultPromise = new Promise<string>((resolve, reject) => {
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback();
      };
      cancelTurn = () => finish(() => reject(new Error('Supervisor turn cancelled.')));
      unsubscribeDelta = turnBus.on('text_delta', (event) => {
        if (event.agentInstanceId !== sessionId) return;
        streamedText += event.content || '';
        emitObservation({ type: 'process_output_delta', content: boundedObservationText(event.content, MAX_PROCESS_DELTA_CHARS) });
      });
      unsubscribeCompleted = turnBus.on('task_completed', (event) => {
        if (event.taskId !== syntheticTaskId) return;
        const output = String(event.result || streamedText || '').trim();
        emitObservation({ type: 'process_completed', summary: boundedObservationText(output, MAX_PROCESS_RESULT_CHARS) });
        finish(() => resolve(output));
      });
      unsubscribeFailed = turnBus.on('task_failed', (event) => {
        if (event.taskId !== syntheticTaskId) return;
        emitObservation({ type: 'process_failed', error: boundedObservationText(event.error || 'Supervisor runtime failed.', MAX_PROCESS_DELTA_CHARS) });
        finish(() => reject(new Error(event.error || 'Supervisor runtime failed.')));
      });
      unsubscribeActivity = turnBus.on('*', (event) => {
        if (!('agentInstanceId' in event) || event.agentInstanceId !== sessionId) return;
        if (event.type === 'question_asked' || event.type === 'question_replied' || event.type === 'question_rejected') {
          this.observationBus?.emit({ ...event, missionId: request.missionId, turnId: request.turnId });
          if (adapter.isAwaitingUser?.(sessionId)) {
            if (timeout) clearTimeout(timeout);
            timeout = undefined;
          } else {
            armTimeout(() => {
              emitObservation({ type: 'process_failed', error: 'Supervisor turn timed out after question response.' });
              finish(() => reject(new Error('Supervisor turn timed out after question response.')));
            });
          }
        }
        if (event.type === 'tool_call_started') {
          emitObservation({
            type: 'process_tool_started',
            toolName: event.toolName,
            toolCallId: event.toolCallId,
          });
        } else if (event.type === 'tool_call_completed') {
          emitObservation({
            type: 'process_tool_completed',
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            success: event.success,
            result: boundedObservationText(event.result, MAX_PROCESS_RESULT_CHARS),
          });
        }
      });
      armTimeout(() => {
        emitObservation({ type: 'process_failed', error: `Supervisor turn timed out after ${SUPERVISOR_TIMEOUT_MS / 1000}s.` });
        finish(() => reject(new Error(`Supervisor turn timed out after ${SUPERVISOR_TIMEOUT_MS / 1000}s.`)));
      });
    });
    const activeTurn = { adapter, cancel: () => cancelTurn() };
    const missionTurns = this.activeSupervisorTurns.get(request.missionId) || new Set();
    missionTurns.add(activeTurn);
    this.activeSupervisorTurns.set(request.missionId, missionTurns);

    const turnStartedAt = Date.now();
    let outcome: 'completed' | 'failed' = 'failed';
    try {
      try {
        emitObservation({ type: 'process_started', model: route.model?.displayName || route.model?.runtimeModelId, phase: request.phase || 'turn', agentProfileId: agentProfile.profile.id, agentProfileName: agentProfile.profile.name });
        const requestAttachments = Array.isArray((request as SupervisorTurnRuntimeRequest & { attachments?: unknown[] }).attachments)
          ? (request as SupervisorTurnRuntimeRequest & { attachments?: any[] }).attachments
          : undefined;
        const spawned = await adapter.spawnAgent({
          sessionId,
          attemptId: supervisorAttemptId,
          taskId: syntheticTaskId,
          missionId: effectiveMissionId,
          prompt: [
            `Agent profile: ${agentProfile.profile.name}${agentProfile.profile.specialty ? ` (${agentProfile.profile.specialty})` : ''}`,
            agentProfile.profile.instructions ? `Profile instructions:\n${agentProfile.profile.instructions}` : undefined,
            request.prompt,
          ].filter(Boolean).join('\n\n'),
          role: 'orchestrator',
          model: route.model?.runtimeModelId,
          reasoningLevel: route.reasoningLevel,
          profileId: route.profile?.id,
          agentProfileId: agentProfile.profile.id,
          profileName: agentProfile.profile.name,
          specialty: agentProfile.profile.specialty,
          profileInstructions: agentProfile.profile.instructions,
          profileCapabilities: agentProfile.profile.capabilities,
          allowedRoutePolicy: (agentProfile.profile.allowedRoutePolicy || agentProfile.profile.routePolicy) as Record<string, unknown> | undefined,
          isolated: false,
          cwd,
          attachments: requestAttachments,
          enableCoordinationMcp,
          providerSessionId: continuity?.providerSessionId,
          preserveProviderSession: capabilities.reuseWhileAlive,
        });
        if (capabilities.reuseWhileAlive) {
          const reusable = continuity || {
            adapter, adapterId: route.adapterId as RuntimeType, providerSessionId: spawned.runtimeSessionId || spawned.id,
            profileId: route.profile?.id, agentProfileId: agentProfile.profile.id, cwd, enableCoordinationMcp,
            policyFingerprint: expectedPolicyFingerprint, controlPlaneKey: expectedControlPlaneKey,
            busy: true, lastUsedAt: Date.now(),
          };
          this.supervisorSessions.set(request.missionId, reusable);
          continuity = reusable;
          await this.v2WorkspaceManager?.saveSupervisorSessionMetadata(request.turnId, {
            providerSessionId: reusable.providerSessionId,
            agentProfileId: agentProfile.profile.id,
            agentProfileName: agentProfile.profile.name,
            agentProfileSource: agentProfile.source,
            resumeCapability: capabilities.resumeAfterRestart ? 'restart' : 'live',
            route: {
              adapterId: route.adapterId, provider: route.profile?.provider, accountProfileId: route.profile?.id,
              modelCatalogId: route.model?.catalogId, runtimeModelId: route.model?.runtimeModelId,
              reasoningLevel: route.reasoningLevel, source: mergedPreference?.source || 'scheduler',
              selectionMode: mergedPreference?.selectionMode || 'auto',
            },
            updatedAt: new Date().toISOString(),
          });
        } else {
          await this.v2WorkspaceManager?.saveSupervisorSessionMetadata(request.turnId, {
            resumeCapability: 'none',
            route: {
              adapterId: route.adapterId, provider: route.profile?.provider, accountProfileId: route.profile?.id,
              modelCatalogId: route.model?.catalogId, runtimeModelId: route.model?.runtimeModelId,
              reasoningLevel: route.reasoningLevel, source: mergedPreference?.source || 'scheduler',
              selectionMode: mergedPreference?.selectionMode || 'auto',
            },
            agentProfileId: agentProfile.profile.id,
            agentProfileName: agentProfile.profile.name,
            agentProfileSource: agentProfile.source,
            updatedAt: new Date().toISOString(),
          });
        }
      } catch (error) {
        settled = true;
        cleanup();
        emitObservation({ type: 'process_failed', error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
      const result = await resultPromise;
      outcome = 'completed';
      return result;
    } finally {
      unregisterQuestions();
      cleanup();
      if (this.observationBus) {
        const now = Date.now();
        let usage: Awaited<ReturnType<BaseRuntimeAdapter['getUsage']>> = null;
        try {
          usage = await adapter.getUsage(sessionId);
        } catch {
          // Usage discovery is best effort; lifecycle telemetry remains durable.
        }
        const maxSessions = Math.max(1, this.config.maxConcurrentSessions || 1);
        const attemptId = request.turnId || sessionId;
        this.observationBus.emit({
          id: `runtime-telemetry:${attemptId}`,
          type: 'runtime_telemetry',
          missionId: request.missionId,
          taskId: 'supervisor',
          agentInstanceId: 'supervisor',
          adapterId: route.adapterId,
          accountProfileId: route.profile?.id,
          agentProfileId: agentProfile.profile.id,
          profileId: agentProfile.profile.id,
          profileName: agentProfile.profile.name,
          profileSource: agentProfile.source,
          attemptId,
          outcome,
          usageAvailable: usage !== null,
          usageSource: usage ? 'provider_reported' : 'unavailable',
          inputTokens: Math.max(0, Math.round(usage?.inputTokens || 0)),
          outputTokens: Math.max(0, Math.round(usage?.outputTokens || 0)),
          cost: usage?.totalCost == null ? null : Math.max(0, Number(usage.totalCost) || 0),
          currency: usage?.currency || null,
          queueWaitMs: 0,
          durationMs: Math.max(0, now - turnStartedAt),
          retryCount: 0,
          workerUtilization: Math.min(1, 1 / maxSessions),
          timestamp: new Date(now).toISOString(),
        });
      }
      const active = this.activeSupervisorTurns.get(request.missionId);
      active?.delete(activeTurn);
      if (active?.size === 0) this.activeSupervisorTurns.delete(request.missionId);
      if (continuity) {
        continuity.busy = false;
        continuity.lastUsedAt = Date.now();
        if (!continuity.discarded) {
          this.scheduleSupervisorEviction(request.missionId, continuity);
        }
      } else {
        await adapter.shutdown().catch(() => undefined);
      }
    }
  }
}

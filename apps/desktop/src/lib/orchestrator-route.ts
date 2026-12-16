import { formatRuntimeCliLabel, validateExecutableRoute, type ExecutableRouteCandidate } from '@atris-agent-code/domain';
import { buildComposerRouteOptions, type AgentDirective } from './agent-directive';
import type { DiscoveredModel } from '@/stores/account-store';
import type { OrchestratorPreferences } from '@/stores/orchestrator-preferences-store';

function toRouteCandidate(model: DiscoveredModel): ExecutableRouteCandidate {
  return {
    catalogId: model.catalogId,
    accountProfileId: model.accountProfileId,
    runtimeId: model.runtimeType,
    runtimeModelId: model.runtimeModelId,
    displayName: model.name,
    routeLabel: model.routeLabel,
    availability: model.availability,
    available: model.available,
    supportedReasoning: model.supportedReasoning,
    defaultReasoning: model.defaultReasoning,
    suitableRoles: model.suitableRoles,
  };
}

function formatCoordinatorUnavailableError(selected?: DiscoveredModel): string {
  if (!selected) {
    return 'The coordinator model is unavailable. Choose another model or Auto.';
  }
  const cli = selected.runtimeType ? formatRuntimeCliLabel(selected.runtimeType) : '';
  const label = cli ? `${cli} · ${selected.name}` : selected.name;
  if (selected.statusBadge && selected.statusBadge !== 'Connected') {
    return `The selected coordinator model (${label}) is unavailable (${selected.statusBadge}). Reconnect the account or choose another model or Auto.`;
  }
  if (selected.availability === 'unknown') {
    return `The selected coordinator model (${label}) is cached and unverified. Refresh models or choose another model or Auto.`;
  }
  return `The selected coordinator model (${label}) is unavailable. Choose another model or Auto.`;
}

export function resolveOrchestratorRoute(directive: AgentDirective, preferences: OrchestratorPreferences, models: DiscoveredModel[]) {
  const candidates = models.map(toRouteCandidate);
  const selected = models.find((model) => model.catalogId === preferences.selectedModel);

  let effectiveDirective = directive;
  if (directive.modelError && directive.ambiguousCandidateIds?.length && !directive.cliHint && selected?.runtimeType) {
    const narrowed = models.filter(
      (model) => directive.ambiguousCandidateIds!.includes(model.catalogId) && model.runtimeType === selected.runtimeType,
    );
    if (narrowed.length === 1) {
      effectiveDirective = {
        ...directive,
        modelCatalogId: narrowed[0].catalogId,
        modelName: narrowed[0].name,
        modelError: undefined,
        ambiguousCandidateIds: undefined,
      };
    }
  }

  const directed = models.find((model) => model.catalogId === effectiveDirective.modelCatalogId);
  if (effectiveDirective.modelCatalogId) {
    const directedCheck = validateExecutableRoute(
      { catalogId: effectiveDirective.modelCatalogId, allowAntigravityActiveRoute: true },
      candidates,
    );
    if (!directedCheck.ok) {
      return { options: {}, error: 'The requested model is unavailable. Choose an available model.' };
    }
  }

  const workerDirective = effectiveDirective.teamWideModel
    || Boolean(effectiveDirective.targetRole && effectiveDirective.targetRole.toLowerCase() !== 'orchestrator');
  const retainsCoordinator = workerDirective || !effectiveDirective.modelCatalogId;
  if (retainsCoordinator && preferences.selectedModel) {
    const selectedExecCheck = validateExecutableRoute(
      { catalogId: preferences.selectedModel, allowAntigravityActiveRoute: true },
      candidates,
    );
    if (!selectedExecCheck.ok) {
      return { options: {}, error: formatCoordinatorUnavailableError(selected) };
    }
    const selectedRoleCheck = validateExecutableRoute(
      { catalogId: preferences.selectedModel, requiredRole: 'orchestrator', allowAntigravityActiveRoute: true },
      candidates,
    );
    if (!selectedRoleCheck.ok) {
      return { options: {}, error: 'The coordinator model does not support orchestration.' };
    }
  }

  const selectedReasoning = selected?.supportedReasoning.length
    ? selected.supportedReasoning.includes(preferences.reasoningLevel as never) ? preferences.reasoningLevel : selected.defaultReasoning || selected.supportedReasoning[0]
    : undefined;
  const resolution = buildComposerRouteOptions(effectiveDirective, {
    selectedModel: selected?.available ? selected.catalogId : undefined,
    selectedReasoning,
    directiveModelDefaultReasoning: directed?.defaultReasoning || directed?.supportedReasoning[0],
    directiveReasoningSupported: !effectiveDirective.reasoningLevel
      || !directed?.supportedReasoning.length
      || directed.supportedReasoning.includes(effectiveDirective.reasoningLevel as never),
  });
  if (resolution.error) return resolution;
  if (workerDirective && selected?.available) {
    resolution.options.orchestratorModel = selected.catalogId;
    resolution.options.orchestratorReasoningLevel = selectedReasoning;
  }
  // Explicit text directives retain their own scope; the UI scope applies to a normal model selection.
  const all = preferences.modelScope === 'all'
    && !effectiveDirective.teamWideModel
    && !effectiveDirective.targetRole
    && !effectiveDirective.modelCatalogId;
  const model = directed || selected;
  const required = effectiveDirective.teamWideModel
    ? ['builder', 'reviewer', 'researcher', 'qa']
    : all
      ? ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa']
      : [effectiveDirective.targetRole || 'orchestrator'];
  if (model) {
    const roleCheck = validateExecutableRoute(
      { catalogId: model.catalogId, requiredRoles: required, allowAntigravityActiveRoute: true },
      candidates,
    );
    if (!roleCheck.ok) {
      return {
        options: {},
        error: roleCheck.reason === 'unsupported_role'
          ? 'This model does not support every selected role. Choose a compatible model or limit its scope.'
          : formatCoordinatorUnavailableError(model),
      };
    }
  }
  return all && resolution.options.model
    ? { options: { ...resolution.options, routeRole: undefined, routeScope: 'mission' as const } }
    : resolution;
}

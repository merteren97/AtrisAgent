import type {
  OrchestratorDecision,
  OrchestratorDelegation,
  OrchestratorTurnAction,
  OrchestrationMode,
  BuilderTargetDescriptor,
  TaskRoutePreference,
  WorkMode,
  TeamLaunch,
  ProviderAttachment,
  ModelRoutingTier,
  ModelStrengthTag,
  SandboxTier,
  OrchestratorRoutingDefaults,
  TierRouteDefault,
  TaskBrief,
  TaskBriefScope,
  TaskBriefContext,
} from '@atris-agent-code/domain';
import {
  parseBuilderTargetDescriptor,
  resolveModelRouteHint,
  roleToSandboxTier,
  validateDirectChildProjectName,
} from '@atris-agent-code/domain';
import type { SupervisorPlanningModel, SupervisorPlanningResources, SupervisorPlanningSpecialist } from '@atris-agent-code/event-bus';
import type { StructuredTaskPlan } from './orchestrator';
import { attachmentContext, effectiveWorkMode } from './request-policy';
import { compileTaskBrief } from './task-brief';

export interface DelegationBriefFields {
  rationale?: string;
  scope?: TaskBriefScope;
  context?: TaskBriefContext;
  deliverables?: string[];
  acceptanceCriteria?: string[];
  escalationConditions?: string[];
  accessMode?: 'read-only' | 'workspace-write';
  taskBrief?: TaskBrief;
}

type EnrichedOrchestratorDelegation = OrchestratorDelegation & DelegationBriefFields;

function cleanStringArray(value: unknown, limit = 20): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const cleaned = value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, limit);
  return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeBriefScope(value: unknown): TaskBriefScope | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const allowedPaths = cleanStringArray(record.allowedPaths, 30);
  const forbiddenPaths = cleanStringArray(record.forbiddenPaths, 30);
  const nonGoals = cleanStringArray(record.nonGoals, 15);
  if (!allowedPaths && !forbiddenPaths && !nonGoals) return undefined;
  return {
    ...(allowedPaths ? { allowedPaths } : {}),
    ...(forbiddenPaths ? { forbiddenPaths } : {}),
    ...(nonGoals ? { nonGoals } : {}),
  };
}

function normalizeBriefContext(value: unknown): TaskBriefContext | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const artifactRefs = cleanStringArray(record.artifactRefs, 20);
  const relevantFiles = cleanStringArray(record.relevantFiles, 30);
  const establishedFacts = cleanStringArray(record.establishedFacts, 20);
  const unresolvedQuestions = cleanStringArray(record.unresolvedQuestions, 15);
  if (!artifactRefs && !relevantFiles && !establishedFacts && !unresolvedQuestions) return undefined;
  return {
    ...(artifactRefs ? { artifactRefs } : {}),
    ...(relevantFiles ? { relevantFiles } : {}),
    ...(establishedFacts ? { establishedFacts } : {}),
    ...(unresolvedQuestions ? { unresolvedQuestions } : {}),
  };
}

function hasStructuredBriefFields(delegation: EnrichedOrchestratorDelegation): boolean {
  return Boolean(
    delegation.taskBrief
    || delegation.rationale?.trim()
    || delegation.scope
    || delegation.context
    || delegation.deliverables?.length
    || delegation.acceptanceCriteria?.length
    || delegation.escalationConditions?.length
  );
}

const ACTIONS = new Set<OrchestratorTurnAction>(['respond', 'clarify', 'delegate', 'execute', 'plan_only']);
const WORKER_ROLES = new Set<OrchestratorDelegation['role']>(['researcher', 'builder', 'reviewer', 'qa']);
const ROLE_LIMITS: Record<OrchestratorDelegation['role'], number> = {
  researcher: 3,
  builder: 2,
  reviewer: 2,
  qa: 2,
};
const MAX_INITIAL_PARALLEL_DELEGATIONS = 4;

const PROJECT_NAME_PATTERN = '[a-z0-9][a-z0-9._-]*';

function isNewSiblingProjectRequest(message: string): boolean {
  return [
    // English requests that explicitly introduce a new child project/folder.
    new RegExp(`\\b(?:brand[- ]new|new)\\s+(?:[^\\n,;]+\\s+)?(?:folder|project|directory)\\b`, 'i'),
    new RegExp(`\\b(?:create|build|make|install|set\\s+up|scaffold)\\s+(?:a[n]?\\s+)?(?:brand[- ]new\\s+|new\\s+)?(?:[^\\n,;]+\\s+)?(?:folder|project|directory)\\b`, 'i'),
    // Mentioning an existing project is not creation intent. Require a new
    // object or a nearby creation verb, never a later "fixes uygulanmalı".
    /(?:^|\s)yeni(?:\s+bir)?\s+(?:[^\n,;.!?]+\s+)?(?:klasör|klasor|proje|dizin)(?:\s|$)/iu,
    /(?:klasör[üu]?|klasor[üu]?|proje(?:si|sı)?|dizin[iı]?)\s+(?:(?:içine|icine|içerisine|icerisine|içinde|icinde|altına|altina|altında|altinda)\s+)?(?:kur(?:ulacak|uluyor|ulur)?|oluştur(?:ulacak|uluyor|ulur)?|olustur(?:ulacak|uluyor|ulur)?|yerleştir(?:ilecek|iliyor)?|yerlestir(?:ilecek|iliyor)?|yap(?:ılacak|iliyor|ılır)?)(?:\s|$|[.!?])/iu,
  ].some((pattern) => pattern.test(message));
}

export function inferExplicitBuilderTarget(message: string): Extract<BuilderTargetDescriptor, { kind: 'new_sibling_project' }> | undefined {
  const patterns = [
    new RegExp(`\\b(?:brand[- ]new|new)\\s+["']?(${PROJECT_NAME_PATTERN})["']?\\s+(?:folder|project|directory)\\b`, 'i'),
    new RegExp(`\\b(?:brand[- ]new|new)\\s+(?:folder|project|directory)\\s+(?:named|called)\\s+["']?(${PROJECT_NAME_PATTERN})["']?`, 'i'),
    new RegExp(`\\b(?:create|build|make|install|set\\s+up|scaffold)\\s+(?:a[n]?\\s+)?(?:brand[- ]new\\s+|new\\s+)?["']?(${PROJECT_NAME_PATTERN})["']?\\s+(?:folder|project|directory)\\b`, 'i'),
    new RegExp(`\\b(${PROJECT_NAME_PATTERN})\\s+(?:klas(?:ör|or)(?:ü|u)?|proje(?:si|sı)?|dizin(?:i|ı)?)\\s+(?:içine|icine|içerisine|icerisine|içinde|icinde|altına|altina|altında|altinda)\\s+(?:kurul(?:acak|uyor|ur)?|oluştur(?:ulacak|uluyor|ulur)?|olustur(?:ulacak|uluyor|ulur)?|yerleştir(?:ilecek|iliyor)?|yerlestir(?:ilecek|iliyor)?)\\b`, 'iu'),
    new RegExp(`\\b(?:yeni(?:\\s+bir)?\\s+)?["']?(${PROJECT_NAME_PATTERN})["']?\\s+(?:klas(?:ör|or)(?:ü|u)?|proje(?:si|sı)?|dizin(?:i|ı)?)\\s+(?:oluştur(?:ulacak|uluyor|ulur)?|olustur(?:ulacak|uluyor|ulur)?|kur(?:ulacak|uluyor|ulur)?|yap(?:ılacak|iliyor|ılır)?|yapilacak|yapiliyor|yapilir)\\b`, 'iu'),
  ];
  for (const pattern of patterns) {
    const candidate = message.match(pattern)?.[1];
    if (!candidate) continue;
    if (candidate.toLocaleLowerCase('tr-TR') === 'yeni') continue;
    try {
      return { kind: 'new_sibling_project', projectName: validateDirectChildProjectName(candidate) };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function normalizeBuilderTargets(delegations: OrchestratorDelegation[], userMessage: string): OrchestratorDelegation[] {
  const explicitTarget = inferExplicitBuilderTarget(userMessage);
  if (!explicitTarget
    && delegations.some((item) => item.role === 'builder')
    && isNewSiblingProjectRequest(userMessage)) {
    throw new Error('New sibling project target is missing or unsafe; provide one direct-child project name.');
  }
  const targeted = explicitTarget
    ? delegations.map((item) => item.role === 'builder' ? { ...item, targetDescriptor: explicitTarget } : item)
    : delegations;
  const retainedByTarget = new Map<string, string>();
  const replacements = new Map<string, string>();
  for (const item of targeted) {
    if (item.role !== 'builder' || item.targetDescriptor?.kind !== 'new_sibling_project') continue;
    const key = item.targetDescriptor.projectName.toLocaleLowerCase('en-US');
    const retainedId = retainedByTarget.get(key);
    if (!retainedId) {
      retainedByTarget.set(key, item.id);
      continue;
    }
    replacements.set(item.id, retainedId);
  }
  const retained = targeted.filter((item) => !replacements.has(item.id));
  return retained.map((item) => ({
    ...item,
    dependsOnDelegationIds: (item.dependsOnDelegationIds || []).map((id) => replacements.get(id) || id),
  }));
}

function isRetainedDelegationRole(
  role: OrchestratorDelegation['role'],
  action: OrchestratorTurnAction,
): boolean {
  if (action === 'delegate') return role !== 'builder';
  if (action === 'execute' || action === 'plan_only') return role !== 'reviewer' && role !== 'qa';
  return true;
}

export interface SupervisorTurnContext {
  turnId: string;
  userMessage: string;
  conversationContext: string;
  workspaceContext: string;
  explicitCommand?: string;
  explicitTargetRole?: string;
  planningResources?: SupervisorPlanningResources;
  routingDefaults?: OrchestratorRoutingDefaults;
  workMode?: WorkMode;
  teamLaunch?: TeamLaunch;
  orchestrationMode?: OrchestrationMode;
  attachments?: ProviderAttachment[];
}

const EMPTY_PLANNING_RESOURCES: SupervisorPlanningResources = { models: [], specialists: [] };

function routeAllowedBySpecialist(model: SupervisorPlanningModel, specialist?: SupervisorPlanningSpecialist): boolean {
  const policy = specialist?.allowedRoutePolicy;
  if (!policy) return true;
  const allowedCatalogIds = policy.allowedCatalogIds ?? policy.allowedModelCatalogIds;
  if (Array.isArray(allowedCatalogIds) && !allowedCatalogIds.includes(model.catalogId)) return false;
  if (Array.isArray(policy.allowedAccountProfileIds) && !policy.allowedAccountProfileIds.includes(model.accountProfileId)) return false;
  if (Array.isArray(policy.allowedRuntimeTypes) && !policy.allowedRuntimeTypes.includes(model.runtimeId)) return false;
  return true;
}

function normalizeRoutePreference(
  value: unknown,
  role: OrchestratorDelegation['role'],
  resources: SupervisorPlanningResources,
  specialist?: SupervisorPlanningSpecialist,
): TaskRoutePreference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const modelCatalogId = typeof record.modelCatalogId === 'string' ? record.modelCatalogId.trim() : '';
  const modelHint = typeof record.model === 'string' ? record.model.trim() : '';
  const cliHint = typeof record.cli === 'string' ? record.cli.trim() : typeof record.runtimeType === 'string' ? record.runtimeType.trim() : '';
  const rawReasoning = typeof record.reasoningLevel === 'string' ? record.reasoningLevel.trim() : undefined;

  const eligibleModels = resources.models.filter((candidate) =>
    candidate.supportedRoles.includes(role) && routeAllowedBySpecialist(candidate, specialist),
  );
  let model = modelCatalogId
    ? eligibleModels.find((candidate) => candidate.catalogId === modelCatalogId)
    : undefined;
  let resolvedReasoning: TaskRoutePreference['reasoningLevel'] | undefined;

  if (!model && (modelCatalogId || modelHint || cliHint)) {
    const resolved = resolveModelRouteHint(
      {
        modelCatalogId: modelCatalogId || undefined,
        model: modelHint || undefined,
        cli: cliHint || undefined,
        reasoningLevel: rawReasoning,
        role,
      },
      eligibleModels.map((candidate) => ({
        catalogId: candidate.catalogId,
        accountProfileId: candidate.accountProfileId,
        runtimeId: candidate.runtimeId,
        runtimeModelId: candidate.runtimeModelId,
        displayName: candidate.displayName,
        routeLabel: candidate.routeLabel,
        availability: 'available',
        supportedReasoning: candidate.supportedReasoning,
        defaultReasoning: candidate.defaultReasoning,
        supportedRoles: candidate.supportedRoles,
      })),
    );
    if (resolved.ok) {
      model = eligibleModels.find((candidate) => candidate.catalogId === resolved.model.catalogId);
      resolvedReasoning = resolved.reasoningLevel;
    }
  }
  if (!model) return undefined;
  const reasoningLevel = rawReasoning
    && model.supportedReasoning.includes(rawReasoning as SupervisorPlanningModel['supportedReasoning'][number])
    ? rawReasoning as TaskRoutePreference['reasoningLevel']
    : resolvedReasoning && model.supportedReasoning.includes(resolvedReasoning)
      ? resolvedReasoning
      : model.defaultReasoning;
  const fallbackCatalogIds = Array.isArray(record.fallbackCatalogIds)
    ? Array.from(new Set(record.fallbackCatalogIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => id && id !== model.catalogId)
        .filter((id) => resources.models.some((candidate) => candidate.catalogId === id
          && candidate.supportedRoles.includes(role)
          && routeAllowedBySpecialist(candidate, specialist)))))
      .slice(0, 4)
    : [];
  const reason = typeof record.reason === 'string' ? record.reason.trim().slice(0, 300) : '';
  return {
    modelCatalogId: model.catalogId,
    accountProfileId: model.accountProfileId,
    reasoningLevel,
    fallbackCatalogIds,
    selectionMode: 'fixed',
    modelDisplayName: model.displayName,
    routeLabel: model.routeLabel,
    reason: reason || undefined,
  };
}

function availableSpecialist(
  value: unknown,
  role: OrchestratorDelegation['role'],
  resources: SupervisorPlanningResources,
): SupervisorPlanningSpecialist | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return resources.specialists.find((profile) => profile.id === value.trim() && profile.role === role);
}

function normalizeWorkerRoutes(
  value: unknown,
  resources: SupervisorPlanningResources,
): OrchestratorDecision['workerRoutes'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const result: NonNullable<OrchestratorDecision['workerRoutes']> = {};
  for (const role of WORKER_ROLES) {
    const route = normalizeRoutePreference(record[role], role, resources, resources.defaultSpecialists?.[role]);
    if (route) result[role] = route;
  }
  return Object.keys(result).length ? result : undefined;
}

export function hasExplicitImplementationIntent(context: Pick<SupervisorTurnContext, 'userMessage' | 'explicitCommand' | 'explicitTargetRole'>): boolean {
  const text = context.userMessage.toLocaleLowerCase('tr-TR');
  const command = String(context.explicitCommand || '').toLowerCase();
  const targetRole = String(context.explicitTargetRole || '').toLowerCase();
  if (targetRole === 'builder') return true;
  if (command === 'plan') return false;
  if (/\b(?:research|analysis|analyze|investigate|review)\s+only\b|\b(?:only|just)\s+(?:research|analyze|investigate|review)\b|(?:sadece|yalnızca)\s+(?:araştır|analiz|incele)|(?:do not|don't)\s+(?:implement|build|change|code)|(?:uygulama yapma|uygulamayın|değişiklik yapma|kod yazma)/i.test(text)) {
    return false;
  }
  const directWriteRequest = /^(?:please\s+)?(?:implement|build|create|add|fix|change|modify|refactor|write|update|remove|delete|wire|ship)\b|\b(?:then|and then|and also|also|please|must|should|can you|could you|i need you to)\s+(?:implement|build|create|add|fix|change|modify|refactor|write|update|remove|delete|wire|ship)\b|^(?:lütfen\s+)?(?:uygula|oluştur|ekle|düzelt|değiştir|geliştir|yeniden düzenle|kodla|yaz|güncelle|kaldır|sil)\b/i.test(text);
  const explicitNonBuilder = Boolean(targetRole && targetRole !== 'builder');
  const researchDirected = /^(?:please\s+)?(?:research|analyze|investigate|review|compare|find out|look into)\b|^(?:lütfen\s+)?(?:araştır|analiz et|incele|karşılaştır)\b/i.test(text);
  if (explicitNonBuilder || researchDirected) return directWriteRequest;
  return /\b(?:implement|build|create|add|fix|change|modify|refactor|write|update|remove|delete|wire|ship)\b|(?:uygula|oluştur|ekle|düzelt|değiştir|geliştir|yeniden düzenle|kodla|yaz|güncelle|kaldır|sil)/i.test(text);
}

export function isPriorResearchImplementationFollowUp(context: Pick<SupervisorTurnContext, 'userMessage' | 'explicitCommand' | 'explicitTargetRole'>): boolean {
  if (!hasExplicitImplementationIntent(context)) return false;
  return /\b(?:this|that|it|above|previous|prior|research(?:ed)?|finding|findings|approach|option|recommendation)\b|(?:bunu|şunu|onu|yukarıdaki|önceki|araştırılan|araştırdığımız|bulgu|yaklaşım|seçenek|öneri)/i.test(context.userMessage);
}

export function normalizeSupervisorDecision(
  decision: OrchestratorDecision,
  context: SupervisorTurnContext,
  options?: { reusePriorResearch?: boolean },
): OrchestratorDecision {
  const { skipAutoQualityGates: _ignoredModelSkipGates, ...sanitizedDecision } = decision;
  const mode = effectiveWorkMode(context.workMode, context.userMessage, context.explicitCommand);
  if (mode === 'research' && sanitizedDecision.action !== 'respond' && sanitizedDecision.action !== 'clarify') {
    const researchers = (sanitizedDecision.delegations || []).filter((item) => item.role === 'researcher');
    const ids = new Set(researchers.map((item) => item.id));
    return { ...sanitizedDecision, action: 'delegate', delegations: researchers.length ? researchers.map((item) => ({ ...item,
      requiredCapabilities: ['read_file', 'grep_search', 'view_file'],
      dependsOnDelegationIds: (item.dependsOnDelegationIds || []).filter((id) => ids.has(id)),
    })) : [{ id: 'research-1', role: 'researcher', objective: context.userMessage, requiredCapabilities: ['read_file', 'grep_search', 'view_file'] }] };
  }
  if (mode === 'plan' && sanitizedDecision.action !== 'clarify') {
    return { ...sanitizedDecision, action: 'plan_only', delegations: sanitizedDecision.delegations?.length ? sanitizedDecision.delegations
      : [{ id: 'plan-1', role: 'researcher', objective: context.userMessage, requiredCapabilities: ['research'] }] };
  }
  const normalized = sanitizedDecision.action === 'delegate' && (mode === 'execute' || hasExplicitImplementationIntent(context))
    ? { ...sanitizedDecision, action: 'execute' as const }
    : sanitizedDecision;
  let delegations = [...(normalized.delegations || [])];

  if (normalized.action === 'delegate' && delegations.length === 0) {
    delegations = [{ id: 'research-1', role: 'researcher', objective: context.userMessage, requiredCapabilities: ['research', 'codebase-analysis'] }];
  }
  if (normalized.action !== 'execute') {
    return { ...normalized, delegations: normalizeBuilderTargets(delegations, context.userMessage) };
  }

  if (delegations.length === 0) {
    delegations = [
      {
        id: 'builder-1',
        role: 'builder',
        objective: context.userMessage,
        requiredCapabilities: ['implementation', 'workspace-write'],
      },
    ];
  } else if (!delegations.some((item) => item.role === 'builder')) {
    const researchers = delegations.filter((item) => item.role === 'researcher');
    const scopedBuilder: EnrichedOrchestratorDelegation = {
      id: 'builder-1',
      role: 'builder',
      objective: researchers.length > 0
        ? `Implement the requested changes using the completed research findings: ${context.userMessage}`
        : context.userMessage,
      requiredCapabilities: ['implementation', 'workspace-write'],
      dependsOnDelegationIds: researchers.map((item) => item.id),
      ...(researchers.length > 0
        ? {
            deliverables: ['Implemented code changes aligned with upstream research findings', 'Targeted verification results'],
            acceptanceCriteria: ['Changes satisfy the user request and pass relevant typecheck/tests'],
          }
        : {}),
    };
    delegations.push(scopedBuilder);
  }
  return { ...normalized, delegations: normalizeBuilderTargets(delegations, context.userMessage) };
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]?.trim();
  if (fenced) candidates.unshift(fenced);
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Try the next extraction form.
    }
  }
  return null;
}

function normalizeDelegations(
  value: unknown,
  action: OrchestratorTurnAction,
  resources: SupervisorPlanningResources,
): OrchestratorDelegation[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const roleCounts = new Map<OrchestratorDelegation['role'], number>();
  const result: OrchestratorDelegation[] = [];
  for (let index = 0; index < value.length && result.length < 12; index += 1) {
    const item = value[index];
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const role = String(record.role || '').toLowerCase() as OrchestratorDelegation['role'];
    if (!WORKER_ROLES.has(role)) continue;
    const currentRoleCount = roleCounts.get(role) || 0;
    if (currentRoleCount >= ROLE_LIMITS[role]) continue;

    let id = String(record.id || `${role}-${index + 1}`).trim();
    if (!id || seen.has(id)) id = `${role}-${index + 1}-${crypto.randomUUID().slice(0, 6)}`;
    seen.add(id);
    const objective = String(record.objective || '').trim();
    if (!objective) continue;
    const requiredCapabilities = Array.isArray(record.requiredCapabilities)
      ? record.requiredCapabilities.map(String).map((item) => item.trim()).filter(Boolean).slice(0, 12)
      : [];
    const dependsOnDelegationIds = Array.isArray(record.dependsOnDelegationIds)
      ? record.dependsOnDelegationIds.map(String).map((item) => item.trim())
      : [];
    const specialist = resources.requestedProfileIds?.[role]
      ? resources.defaultSpecialists?.[role]
      : availableSpecialist(record.agentProfileId, role, resources);
    const specialty = specialist
      ? (specialist.specialty || specialist.name).slice(0, 100)
      : (typeof record.specialty === 'string' ? record.specialty.trim().slice(0, 100) : '') || undefined;
    const displayName = typeof record.displayName === 'string' && record.displayName.trim()
      ? record.displayName.trim().slice(0, 80)
      : undefined;
    const rawSandboxTier = typeof record.sandboxTier === 'string' ? record.sandboxTier.trim().toLowerCase() : '';
    const sandboxTier: SandboxTier | undefined = rawSandboxTier === 'inspect' || rawSandboxTier === 'implement' || rawSandboxTier === 'verify'
      ? rawSandboxTier
      : undefined;
    const routeSpecialist = specialist || resources.defaultSpecialists?.[role];
    const nestedBrief = (record.taskBrief && typeof record.taskBrief === 'object' && !Array.isArray(record.taskBrief))
      ? record.taskBrief as Record<string, unknown>
      : undefined;
    const rationaleRaw = typeof record.rationale === 'string'
      ? record.rationale
      : typeof nestedBrief?.rationale === 'string'
        ? nestedBrief.rationale
        : '';
    const rationale = rationaleRaw.trim() ? rationaleRaw.trim().slice(0, 600) : undefined;
    const scope = normalizeBriefScope(record.scope ?? nestedBrief?.scope);
    const briefContext = normalizeBriefContext(
      record.context
      ?? nestedBrief?.context
      ?? (record.artifactRefs ? { artifactRefs: record.artifactRefs } : undefined),
    );
    const deliverables = cleanStringArray(record.deliverables ?? nestedBrief?.deliverables, 12);
    const acceptanceCriteria = cleanStringArray(record.acceptanceCriteria ?? nestedBrief?.acceptanceCriteria, 12);
    const escalationConditions = cleanStringArray(record.escalationConditions ?? nestedBrief?.escalationConditions, 10);
    const rawAccessMode = typeof (record.accessMode ?? nestedBrief?.accessMode) === 'string'
      ? String(record.accessMode ?? nestedBrief?.accessMode).trim()
      : '';
    const accessMode: 'read-only' | 'workspace-write' | undefined =
      role === 'builder'
        ? (rawAccessMode === 'read-only' ? 'read-only' : 'workspace-write')
        : 'read-only';

    const enrichedDelegation: EnrichedOrchestratorDelegation = {
      id,
      role,
      objective,
      requiredCapabilities,
      dependsOnDelegationIds,
      preferredParallelGroup: typeof record.preferredParallelGroup === 'string' ? record.preferredParallelGroup : undefined,
      targetDescriptor: role === 'builder' ? parseBuilderTargetDescriptor(record.targetDescriptor) : undefined,
      agentProfileId: resources.requestedProfileIds?.[role] ? undefined : specialist?.id,
      specialty,
      ...(displayName ? { displayName } : {}),
      ...(sandboxTier ? { sandboxTier } : {}),
      ...(rationale ? { rationale } : {}),
      ...(scope ? { scope } : {}),
      ...(briefContext ? { context: briefContext } : {}),
      ...(deliverables ? { deliverables } : {}),
      ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
      ...(escalationConditions ? { escalationConditions } : {}),
      ...(accessMode ? { accessMode } : {}),
      routePreference: normalizeRoutePreference(record.routePreference ?? record.route, role, resources, routeSpecialist),
    };
    result.push(enrichedDelegation);
    roleCounts.set(role, currentRoleCount + 1);
  }

  // The Phase 1 pool has a global parallel ceiling of four. The legacy execution
  // engine dispatches every zero-dependency root immediately, so encode only the
  // overflow capacity as a scheduler dependency until the V2 allocator fully owns
  // initial dispatch. Semantic dependencies from the model are preserved.
  const initialRoots: string[] = [];
  let overflowIndex = 0;
  return result.map((item) => {
    // Do not point a capacity gate at a delegation that decisionToTaskPlan will remove.
    if (!isRetainedDelegationRole(item.role, action)) return item;
    const dependencies = item.dependsOnDelegationIds || [];
    if (dependencies.length > 0) return item;
    if (initialRoots.length < MAX_INITIAL_PARALLEL_DELEGATIONS) {
      initialRoots.push(item.id);
      return item;
    }
    const capacityGate = initialRoots[overflowIndex % initialRoots.length];
    overflowIndex += 1;
    return { ...item, dependsOnDelegationIds: [capacityGate] };
  });
}

export function parseSupervisorDecision(
  raw: string,
  turnId: string,
  resources: SupervisorPlanningResources = EMPTY_PLANNING_RESOURCES,
): OrchestratorDecision | null {
  const parsed = extractJsonObject(raw);
  if (!parsed) return null;
  const action = String(parsed.action || '').toLowerCase() as OrchestratorTurnAction;
  if (!ACTIONS.has(action)) return null;
  const questions = Array.isArray(parsed.clarifyingQuestions)
    ? parsed.clarifyingQuestions.map(String).map((item) => item.trim()).filter(Boolean).slice(0, 4)
    : [];
  return {
    turnId,
    action,
    response: typeof parsed.response === 'string' ? parsed.response.trim() : undefined,
    clarifyingQuestions: questions,
    delegations: normalizeDelegations(parsed.delegations, action, resources),
    workerRoutes: normalizeWorkerRoutes(parsed.workerRoutes, resources),
    needsUserApproval: Boolean(parsed.needsUserApproval),
  };
}

export function buildSupervisorDecisionPrompt(context: SupervisorTurnContext): string {
  const resources = context.planningResources || EMPTY_PLANNING_RESOURCES;
  const modelsByRole = Object.fromEntries([...WORKER_ROLES].map((role) => [
    role,
    resources.models.filter((model) => model.supportedRoles.includes(role)).map((model) => {
      const enriched = model as SupervisorPlanningModel & {
        tier?: ModelRoutingTier;
        strengths?: ModelStrengthTag[];
        costTier?: string;
        quotaHealth?: unknown;
      };
      return {
        catalogId: model.catalogId,
        displayName: model.displayName,
        routeLabel: model.routeLabel,
        accountProfileId: model.accountProfileId,
        supportedReasoning: model.supportedReasoning,
        defaultReasoning: model.defaultReasoning,
        ...(enriched.tier ? { tier: enriched.tier } : {}),
        ...(enriched.costTier ? { costTier: enriched.costTier } : {}),
        ...(Array.isArray(enriched.strengths) && enriched.strengths.length ? { strengths: enriched.strengths } : {}),
        ...(enriched.quotaHealth !== undefined ? { quotaHealth: enriched.quotaHealth } : {}),
      };
    }),
  ]));
  const specialists = resources.specialists.map(({ id, name, role, specialty, description, capabilities, allowedRoutePolicy }) => ({
    id, name, role, specialty, description, capabilities, allowedRoutePolicy,
  }));
  const defaultSpecialists = resources.defaultSpecialists || {};
  return [
    'You are the persistent AtrisAgent Orchestrator for one project conversation.',
    'You retain control of the conversation. Specialist agents are workers you delegate to; they do not replace you as the user-facing agent.',
    '',
    'Decide what THIS user turn needs. Do not create an execution plan just because a message arrived.',
    'Allowed actions:',
    '- respond: answer directly from the supplied conversation/project context; create no workers and no plan.',
    '- clarify: ask only the minimum blocking question(s); create no workers and no plan.',
    '- delegate: read-only investigation/research/validation. Use 1-3 independent Researchers in parallel when the work naturally splits.',
    '- execute: source changes are requested. Research first is the default for coding or complex execution. Use at most 3 parallel Researchers, then at most 2 Builders for genuinely independent implementation lanes. Every Builder must depend on all Researcher tasks whose evidence it needs and must be reviewable and testable.',
    '- plan_only: the user explicitly asks to create/show a plan without beginning execution; include the intended review/QA path but do not start it.',
    '',
    'Capacity policy: at most 3 Researchers, 2 Builders, 2 Reviewers, 2 QA workers; no more than 4 dependency-free workers may start concurrently.',
    '',
    'Important behavior:',
    '- Interpret short follow-ups such as "devam edelim", "2. yöntemi uygula", "öncekini boşver" from conversation context instead of treating them as new isolated requests.',
    '- Prefer a direct response when the existing context already answers the user.',
    '- Direct response and clarification remain valid for simple turns. Do not create workers when they are unnecessary.',
    '- Split independent research topics into multiple researcher delegations with no dependencies and the same preferredParallelGroup.',
    '- For execute, Builder dependencies should reference only research that is actually required.',
    '- When the user explicitly names a new child project in English or Turkish (for example, "Create AtrisTask under this workspace" or "AtrisTask klasörü içine kurulacak"), preserve that name as the Builder new-sibling target. Ask for a direct-child name when the wording is ambiguous.',
    '- Assign a named specialist only by choosing an exact id from the available bound specialist list; the fixed role remains unchanged. If no listed specialist fits, provide a concise task specialty instead.',
    '- You may give any worker a custom dynamic persona using `displayName`, `specialty`, and `sandboxTier` (`inspect` | `implement` | `verify`) while keeping `role` (`researcher`|`builder`|`reviewer`|`qa`) as the enforced sandbox boundary.',
    '- In `execute` or `plan_only`, you may include tailored `reviewer` or `qa` (`verify`) delegations with `dependsOnDelegationIds` pointing at builder lanes (or at a custom reviewer covering a builder lane); they will be preserved. Any builder lane without an explicit reviewer or QA will automatically receive default verification nodes.',
    '- Choose task model routes only from the live, role-compatible catalog below. For an explicit model requested by the user, choose its exact catalogId when available. Otherwise select the best route for the task. Never invent catalog IDs or account profiles.',
    '- Keep model selection dynamic per task: use the task objective, required capabilities, specialist constraints and explicit user model instructions. Do not copy the Orchestrator model to workers unless the user requests that. For routine read-only researcher tasks, prefer low/medium reasoning and fast, free_local, or cheap_api routes when available instead of burning deep/xhigh frontier tokens.',
    '- Ask for a human routing checkpoint only when live compatible choices have a material unresolved trade-off and no route clearly matches the user’s goals. In that case set needsUserApproval=true, choose and explain the best current recommendation in routePreference, and make response state why the user is being asked. Do not ask for approval for routine, clear route choices.',
    '- Put per-task routing in delegation.routePreference. Put role defaults in workerRoutes; these defaults also route the generated Reviewer and QA tasks. A selected model route is fixed and will be verified again before dispatch.',
    '- Never imply a route is guaranteed before dispatch. User-fixed routes and role policies take precedence where applicable; an unavailable fixed route must fail closed instead of silently switching models.',
    '- Never invent completed work. If current code/evidence must be inspected, delegate it.',
    '- When the user asks @github for live GitHub information, delegate a focused read-only task to a Researcher. Preserve @github and the target repository or issue in the objective. Workers may discover GitHub tools through Atris MCP; availability depends on the connected account. Never invent a tool result.',
    '- Keep delegations focused; each objective should be independently understandable. NEVER clone the raw user prompt verbatim across multiple delegated workers.',
    '- Write sharp, role-scoped task briefs: provide `scope` (`allowedPaths`, `forbiddenPaths`, `nonGoals`), `context` (`artifactRefs`, `relevantFiles`, `establishedFacts`), `deliverables`, and `acceptanceCriteria` on each delegation, or defer Builder creation until research evidence is gathered so each Builder receives exact file paths and non-overlapping write scopes.',
    '- Talking about the word "orchestrator" or mentioning a provider adapter in code (e.g. "Explain how our orchestrator works" or "Fix the Codex adapter bug") is NOT a multi-agent trigger by itself.',
    '- When live mission coordination MCP tools are active, you may inspect and coordinate workers dynamically using `agent_list_models`, `agent_spawn`, `agent_steer`, `agent_await`, `agent_stop`, `task_revise`, `plan_mutate`, `artifact_read`, and `task_get_diff`.',
    '- Work mode is independent of trust/action approval policy. Explicit plan means preview only: no workers, writes or execution, even under Auto trust. Research means read-only research, never Builder dispatch. Execute permits implementation when intent and requirements are clear. Auto infers the appropriate action from this turn.',
    '- Honor explicit natural-language stopping boundaries such as "analyze then wait" and "show a plan, do not implement". Research followed by waiting is not permission to build. If execution intent is genuinely ambiguous, clarify before any write delegation.',
    '- Team launch confirm means propose a concrete team/task plan for approval before any worker starts. Direct answers and blocking clarification require no team launch. This approval is independent of tool/action trust.',
    ...(context.orchestrationMode === 'prompt_driven'
      ? [
          '- PROMPT-DRIVEN ORCHESTRATION MODE IS ACTIVE: Follow the user prompt directly for which workers/subagents, roles, CLIs, and models to create. You may assign workers across ANY connected CLI/model in the live catalog below (Codex, Claude Code, Antigravity, OpenCode, Local/API).',
        ]
      : []),
    '',
    'Return STRICT JSON only with this shape:',
    '{',
    '  "action": "respond|clarify|delegate|execute|plan_only",',
    '  "response": "user-facing response when action is respond/clarify, otherwise a short intent summary",',
    '  "clarifyingQuestions": ["..."],',
    '  "needsUserApproval": false,',
    '  "workerRoutes": { "researcher": { "modelCatalogId": "catalog-id", "reasoningLevel": "high", "fallbackCatalogIds": [], "reason": "..." } },',
    '  "delegations": [',
    '    {',
    '      "id": "stable-short-id",',
    '      "role": "researcher|builder|reviewer|qa",',
    '      "objective": "focused role-specific objective (never clone raw prompt across workers)",',
    '      "rationale": "optional why this task exists",',
    '      "scope": { "allowedPaths": ["optional/paths/**"], "forbiddenPaths": [], "nonGoals": ["..."] },',
    '      "context": { "artifactRefs": ["optional-artifact-id"], "relevantFiles": ["..."] },',
    '      "deliverables": ["concrete output expected from this worker"],',
    '      "acceptanceCriteria": ["verifiable done criteria"],',
    '      "requiredCapabilities": ["..."],',
    '      "dependsOnDelegationIds": ["..."],',
    '      "preferredParallelGroup": "optional-group",',
    '      "agentProfileId": "optional-id-from-available-specialists",',
    '      "displayName": "optional dynamic specialist persona label (e.g. Security Auditor, Schema Architect)",',
    '      "sandboxTier": "optional inspect|implement|verify",',
    '      "specialty": "optional task focus when no profile is selected",',
    '      "routePreference": { "modelCatalogId": "catalog-id", "reasoningLevel": "medium", "fallbackCatalogIds": [], "reason": "..." },',
    '      "targetDescriptor": { "kind": "workspace_root|existing_project|new_sibling_project", "projectName": "direct-child name except for workspace_root" }',
    '    }',
    '  ]',
    '}',
    '',
    'Live model routes by fixed worker role (an empty list means scheduler-selected route):',
    JSON.stringify(modelsByRole),
    '',
    'Bound specialists available in this workspace or team template:',
    JSON.stringify(specialists),
    '',
    'Effective role-default specialists used when a task does not name one (or an explicit user profile selection):',
    JSON.stringify(defaultSpecialists),
    ...(context.routingDefaults && (context.routingDefaults.worker || context.routingDefaults.review)
      ? [
          '',
          context.orchestrationMode === 'prompt_driven'
            ? 'Tier routing defaults (user-configured subagent default preferences; use these as the default for worker/review roles unless the prompt explicitly requests a different model/CLI):'
            : 'Tier routing defaults (user-configured subagent model preferences; explicit user selections take precedence over LLM route guesses):',
          ...(context.routingDefaults.worker?.modelCatalogId?.trim()
            ? [`- Worker tier (researcher/builder subagents): the user explicitly selected "${context.routingDefaults.worker.modelCatalogId.trim()}"${context.routingDefaults.worker.reasoningLevel ? ` (reasoning: ${context.routingDefaults.worker.reasoningLevel})` : ''}. ${context.orchestrationMode === 'prompt_driven' ? 'Use this default for researcher/builder tasks unless the prompt explicitly specifies another model or CLI.' : 'Plan the appropriate researcher/builder subagent tasks/roles to leverage this model and do NOT override it with unrelated models via routePreference or workerRoutes unless specifically requested.'}`]
            : []),
          ...(context.routingDefaults.review?.modelCatalogId?.trim()
            ? [`- Review tier (reviewer/qa subagents): the user explicitly selected "${context.routingDefaults.review.modelCatalogId.trim()}"${context.routingDefaults.review.reasoningLevel ? ` (reasoning: ${context.routingDefaults.review.reasoningLevel})` : ''}. ${context.orchestrationMode === 'prompt_driven' ? 'Use this default for reviewer/qa tasks unless the prompt explicitly specifies another model or CLI.' : 'Plan the appropriate reviewer/qa subagent tasks/roles to leverage this model and do NOT override it with unrelated models via routePreference or workerRoutes unless specifically requested.'}`]
            : []),
          JSON.stringify(context.routingDefaults),
        ]
      : []),
    '',
    'Workspace context:',
    context.workspaceContext || '(workspace context unavailable)',
    '',
    'Conversation context (oldest to newest, compacted):',
    context.conversationContext || '(no earlier conversation context)',
    '',
    // Ephemeral per-turn footer stays at the bottom so the static/semi-static prefix above remains prompt-cacheable.
    `Turn id: ${context.turnId}`,
    `Explicit command: ${context.explicitCommand || '(none)'}`,
    `Explicit target role: ${context.explicitTargetRole || '(none)'}`,
    `Work mode: ${effectiveWorkMode(context.workMode, context.userMessage, context.explicitCommand)}`,
    `Team launch: ${context.teamLaunch || 'automatic'}`,
    attachmentContext(context.attachments),
    '',
    'Current user message:',
    context.userMessage,
  ].join('\n');
}

export function fallbackSupervisorDecision(context: SupervisorTurnContext): OrchestratorDecision {
  const text = context.userMessage.toLocaleLowerCase('tr-TR');
  const command = String(context.explicitCommand || '').toLowerCase();
  const targetRole = String(context.explicitTargetRole || '').toLowerCase();
  const planRequested = command === 'plan' || /\b(plan|planla|planlama|plan oluştur|plan yap)\b/i.test(text);
  const implementationRequested = context.workMode === 'execute' || hasExplicitImplementationIntent(context);
  const researchRequested = targetRole === 'researcher'
    || /(araştır|research|analiz|incele|investigate|karşılaştır|compare|explain|how\s+does|what\s+does|inspect|summarize|nasıl\s+çalış|açıkla|acikla|anlat|özetle|ozetle)/i.test(text);

  if (planRequested) {
    return {
      turnId: context.turnId,
      action: 'plan_only',
      response: 'İsteğin için yürütmeden önce bir plan hazırlıyorum.',
      delegations: implementationRequested
        ? [{ id: 'builder-1', role: 'builder', objective: context.userMessage, requiredCapabilities: ['implementation'] }]
        : [{ id: 'research-1', role: 'researcher', objective: context.userMessage, requiredCapabilities: ['codebase-analysis'] }],
    };
  }
  if (implementationRequested) {
    return {
      turnId: context.turnId,
      action: 'execute',
      response: 'İsteği mevcut konuşma bağlamını koruyarak odaklı bir uygulama çalışmasına dönüştürüyorum.',
      delegations: [
        { id: 'builder-1', role: 'builder', objective: context.userMessage, requiredCapabilities: ['implementation', 'workspace-write'] },
      ],
    };
  }
  if (researchRequested) {
    return {
      turnId: context.turnId,
      action: 'delegate',
      response: 'İsteği mevcut konuşma bağlamına bağlı bir araştırma çalışması olarak yürütüyorum.',
      delegations: [{ id: 'research-1', role: 'researcher', objective: context.userMessage, requiredCapabilities: ['research', 'codebase-analysis'] }],
    };
  }
  return {
    turnId: context.turnId,
    action: 'clarify',
    response: context.conversationContext
      ? 'Önceki konuşmanın bağlamını koruyorum. Devam ederken hangi bulgu veya öneri üzerinde işlem yapmamı istediğini netleştirir misin?'
      : 'Bu isteği doğrudan yanıtlamam mı, araştırmam mı yoksa projede değişiklik yapmam mı gerektiğini netleştirir misin?',
    clarifyingQuestions: [],
    delegations: [],
  };
}

function topologicallyOrderDelegations(delegations: OrchestratorDelegation[]): OrchestratorDelegation[] {
  const idToInputIndex = new Map<string, number>();
  for (const [index, delegation] of delegations.entries()) {
    if (idToInputIndex.has(delegation.id)) {
      throw new Error(`Invalid delegation dependency graph: duplicate delegation id "${delegation.id}".`);
    }
    idToInputIndex.set(delegation.id, index);
  }

  const remainingDependencyCounts = delegations.map(() => 0);
  const dependentsByInputIndex = delegations.map(() => [] as number[]);
  for (const [index, delegation] of delegations.entries()) {
    const dependencyIds = new Set(delegation.dependsOnDelegationIds || []);
    remainingDependencyCounts[index] = dependencyIds.size;
    for (const dependencyId of dependencyIds) {
      if (dependencyId === delegation.id) {
        throw new Error(`Invalid delegation dependency graph: delegation "${delegation.id}" cannot depend on itself.`);
      }
      const dependencyIndex = idToInputIndex.get(dependencyId);
      if (dependencyIndex === undefined) {
        throw new Error(`Invalid delegation dependency graph: delegation "${delegation.id}" depends on missing delegation "${dependencyId}".`);
      }
      dependentsByInputIndex[dependencyIndex].push(index);
    }
  }

  // Prefer the original input order whenever multiple delegations are ready.
  const ready = delegations
    .map((_, index) => index)
    .filter((index) => remainingDependencyCounts[index] === 0);
  const orderedInputIndices: number[] = [];
  const orderedInputIndexSet = new Set<number>();
  while (ready.length > 0) {
    const currentIndex = ready.shift() as number;
    orderedInputIndices.push(currentIndex);
    orderedInputIndexSet.add(currentIndex);
    for (const dependentIndex of dependentsByInputIndex[currentIndex]) {
      remainingDependencyCounts[dependentIndex] -= 1;
      if (remainingDependencyCounts[dependentIndex] === 0) {
        ready.push(dependentIndex);
        ready.sort((left, right) => left - right);
      }
    }
  }

  if (orderedInputIndices.length !== delegations.length) {
    const unresolvedIds = delegations
      .filter((_, index) => !orderedInputIndexSet.has(index))
      .map((delegation) => delegation.id)
      .join(', ');
    throw new Error(`Invalid delegation dependency graph: cyclic dependencies prevent ordering (unresolved delegations: ${unresolvedIds}).`);
  }

  return orderedInputIndices.map((index) => delegations[index]);
}

export interface DecisionToTaskPlanOptions {
  routingDefaults?: OrchestratorRoutingDefaults;
  planningResources?: SupervisorPlanningResources;
  orchestrationMode?: OrchestrationMode;
  /** Explicit server-side policy override only; model-parsed JSON cannot skip reviewer/QA gates. */
  skipAutoQualityGates?: boolean;
}

function resolveTierRouteDefault(
  role: OrchestratorDelegation['role'],
  sandboxTier: SandboxTier | undefined,
  routingDefaults?: OrchestratorRoutingDefaults,
  planningResources?: SupervisorPlanningResources,
): TaskRoutePreference | undefined {
  if (!routingDefaults) return undefined;
  const effectiveTier = sandboxTier || roleToSandboxTier(role);
  const tierDefault: TierRouteDefault | undefined = effectiveTier === 'verify'
    ? routingDefaults.review
    : routingDefaults.worker;
  const modelCatalogId = tierDefault?.modelCatalogId?.trim();
  if (!modelCatalogId) return undefined;

  const models = planningResources?.models || [];
  const matched = models.find((candidate) => candidate.catalogId === modelCatalogId
    && candidate.supportedRoles.includes(role))
    || models.find((candidate) => candidate.catalogId === modelCatalogId);

  const extendedDefault = tierDefault as TierRouteDefault & {
    accountProfileId?: string;
    modelDisplayName?: string;
    runtimeType?: string;
    routeLabel?: string;
  };
  const catalogParts = modelCatalogId.split(':');
  const parsedRuntimeType = catalogParts.length >= 3 && catalogParts[0]?.trim() ? catalogParts[0].trim() : undefined;
  const parsedAccountProfileId = catalogParts.length >= 3 && catalogParts[1]?.trim() ? catalogParts[1].trim() : '';
  const parsedDisplayName = catalogParts.length >= 3 && catalogParts.slice(2).join(':').trim()
    ? catalogParts.slice(2).join(':').trim()
    : modelCatalogId;

  const reasoningLevel = tierDefault?.reasoningLevel && (!matched || matched.supportedReasoning.includes(tierDefault.reasoningLevel))
    ? tierDefault.reasoningLevel
    : matched?.defaultReasoning ?? tierDefault?.reasoningLevel;
  const fallbackCatalogIds = Array.isArray(tierDefault?.fallbackCatalogIds)
    ? Array.from(new Set(tierDefault.fallbackCatalogIds
        .map((id) => id.trim())
        .filter((id) => id && id !== modelCatalogId)))
      .slice(0, 4)
    : [];

  const accountProfileId = matched?.accountProfileId
    || extendedDefault?.accountProfileId?.trim()
    || parsedAccountProfileId
    || '';
  const modelDisplayName = matched?.displayName
    || extendedDefault?.modelDisplayName?.trim()
    || parsedDisplayName
    || modelCatalogId;
  const runtimeType = matched?.runtimeId
    || extendedDefault?.runtimeType?.trim()
    || parsedRuntimeType;

  const route: TaskRoutePreference & { runtimeType?: string } = {
    modelCatalogId,
    accountProfileId,
    reasoningLevel,
    fallbackCatalogIds,
    selectionMode: 'fixed',
    modelDisplayName,
    routeLabel: matched?.routeLabel || extendedDefault?.routeLabel,
    ...(runtimeType ? { runtimeType } : {}),
    reason: effectiveTier === 'verify' ? 'Review tier routing default' : 'Worker tier routing default',
  };
  return route;
}

function toStructuredTaskPlan(
  delegations: OrchestratorDelegation[],
  workerRoutes: OrchestratorDecision['workerRoutes'] = {},
  options?: DecisionToTaskPlanOptions,
): StructuredTaskPlan[] {
  const orderedDelegations = topologicallyOrderDelegations(delegations);
  const idToIndex = new Map(orderedDelegations.map((item, index) => [item.id, index]));

  return orderedDelegations.map((rawItem) => {
    const item = rawItem as EnrichedOrchestratorDelegation;
    const effectiveSandboxTier = item.sandboxTier || roleToSandboxTier(item.role);
    const effectiveAccessMode: 'read-only' | 'workspace-write' = item.accessMode
      ?? (item.role === 'builder' ? 'workspace-write' : 'read-only');
    const tierDefault = resolveTierRouteDefault(item.role, effectiveSandboxTier, options?.routingDefaults, options?.planningResources);
    const resolvedRoutePreference = options?.orchestrationMode === 'prompt_driven'
      ? (item.routePreference || workerRoutes?.[item.role] || tierDefault)
      : (tierDefault || item.routePreference || workerRoutes?.[item.role]);
    const structuredBrief: TaskBrief | undefined = hasStructuredBriefFields(item)
      ? {
          ...(item.taskBrief || {}),
          objective: item.taskBrief?.objective || item.objective,
          role: item.role,
          ...(item.rationale ? { rationale: item.rationale } : {}),
          ...(item.displayName ? { displayName: item.displayName } : {}),
          ...(item.specialty ? { specialty: item.specialty } : {}),
          ...(item.scope ? { scope: item.scope } : {}),
          ...(item.context ? { context: item.context } : {}),
          ...(item.deliverables ? { deliverables: item.deliverables } : {}),
          ...(item.acceptanceCriteria ? { acceptanceCriteria: item.acceptanceCriteria } : {}),
          ...(item.escalationConditions ? { escalationConditions: item.escalationConditions } : {}),
          accessMode: effectiveAccessMode,
          ...(resolvedRoutePreference ? { routePreference: resolvedRoutePreference } : {}),
        }
      : undefined;
    const compiledDescription = structuredBrief ? compileTaskBrief(structuredBrief) : item.objective;
    return {
      title: `${item.role.charAt(0).toUpperCase() + item.role.slice(1)}${item.specialty ? ` · ${item.specialty}` : ''}: ${item.objective}`,
      description: compiledDescription,
      role: item.role,
      priority: item.role === 'builder' || item.role === 'reviewer' || item.role === 'qa' ? 'high' : 'medium',
      requiredCapabilities: item.requiredCapabilities.length
        ? item.requiredCapabilities
        : item.role === 'builder'
          ? ['write_to_file', 'replace_file_content', 'run_command']
          : ['read_file', 'grep_search', 'view_file'],
      dependsOnIndices: (item.dependsOnDelegationIds || []).map((id) => {
        const index = idToIndex.get(id);
        if (index === undefined) {
          throw new Error(`Invalid delegation dependency graph: delegation "${item.id}" depends on missing delegation "${id}".`);
        }
        return index;
      }),
      targetDescriptor: item.role === 'builder' ? item.targetDescriptor : undefined,
      agentProfileId: item.agentProfileId,
      specialty: item.specialty,
      ...(item.displayName ? { displayName: item.displayName } : {}),
      sandboxTier: effectiveSandboxTier,
      accessMode: effectiveAccessMode,
      ...(structuredBrief ? { taskBrief: structuredBrief } : {}),
      routePreference: resolvedRoutePreference,
    };
  });
}

/**
 * Normalizes model delegations into a runtime-safe task graph.
 * Builder lanes are isolated. Each lane gets its own Reviewer and QA dependency,
 * preserving explicit tailored Reviewer/QA delegations that target builder lanes
 * and auto-generating missing verification nodes for uncovered lanes.
 */
export function decisionToTaskPlan(
  decision: OrchestratorDecision,
  options?: DecisionToTaskPlanOptions,
): StructuredTaskPlan[] {
  let delegations = [...(decision.delegations || [])];
  // Validate before action-specific role normalization so malformed references in
  // discarded quality roles cannot silently disappear.
  topologicallyOrderDelegations(delegations);
  const usedDelegationIds = new Set(delegations.map((item) => item.id));
  const allocateGeneratedDelegationId = (baseId: string): string => {
    let candidate = baseId;
    let suffix = 2;
    while (usedDelegationIds.has(candidate)) {
      candidate = `${baseId}-${suffix}`;
      suffix += 1;
    }
    usedDelegationIds.add(candidate);
    return candidate;
  };
  if (decision.action === 'delegate') {
    delegations = delegations.filter((item) => isRetainedDelegationRole(item.role, decision.action));
  }

  if (decision.action === 'execute' || decision.action === 'plan_only') {
    const builders = delegations.filter((item) => item.role === 'builder');
    const builderIds = new Set(builders.map((item) => item.id));
    const nonQuality = delegations.filter((item) => isRetainedDelegationRole(item.role, decision.action));

    // Preserve explicit reviewer delegations that depend on at least one builder lane.
    const explicitReviewers = delegations.filter((item) =>
      item.role === 'reviewer' && (item.dependsOnDelegationIds || []).some((depId) => builderIds.has(depId)));
    const explicitReviewerIds = new Set(explicitReviewers.map((item) => item.id));
    const explicitReviewerBuildersById = new Map<string, string[]>();
    const coveredByReviewer = new Set<string>();
    const explicitReviewerIdsByBuilder = new Map<string, string[]>();
    for (const reviewer of explicitReviewers) {
      const covered = (reviewer.dependsOnDelegationIds || []).filter((depId) => builderIds.has(depId));
      explicitReviewerBuildersById.set(reviewer.id, covered);
      for (const builderId of covered) {
        coveredByReviewer.add(builderId);
        const list = explicitReviewerIdsByBuilder.get(builderId) || [];
        list.push(reviewer.id);
        explicitReviewerIdsByBuilder.set(builderId, list);
      }
    }

    // Preserve explicit QA delegations that depend on a builder lane or a preserved reviewer.
    const explicitQas = delegations.filter((item) =>
      item.role === 'qa' && (item.dependsOnDelegationIds || []).some((depId) => builderIds.has(depId) || explicitReviewerIds.has(depId)));
    const coveredByQa = new Set<string>();
    for (const qa of explicitQas) {
      for (const depId of qa.dependsOnDelegationIds || []) {
        if (builderIds.has(depId)) coveredByQa.add(depId);
        for (const builderId of explicitReviewerBuildersById.get(depId) || []) {
          coveredByQa.add(builderId);
        }
      }
    }

    const retainedIds = new Set([
      ...nonQuality.map((item) => item.id),
      ...explicitReviewers.map((item) => item.id),
      ...explicitQas.map((item) => item.id),
    ]);
    delegations = [...nonQuality, ...explicitReviewers, ...explicitQas].map((item) => ({
      ...item,
      dependsOnDelegationIds: (item.dependsOnDelegationIds || []).filter((depId) => retainedIds.has(depId)),
    }));

    if (options?.skipAutoQualityGates !== true) {
      for (const builder of builders) {
        let reviewerIdsForQa = explicitReviewerIdsByBuilder.get(builder.id) || [];
        if (!coveredByReviewer.has(builder.id)) {
          const reviewerId = allocateGeneratedDelegationId(`review-${builder.id}`);
          delegations.push({
            id: reviewerId,
            role: 'reviewer',
            objective: `Review Builder lane "${builder.objective}" against the user request, repository rules, architecture and security constraints.`,
            requiredCapabilities: ['code-review', 'security-review', 'architecture-review'],
            dependsOnDelegationIds: [builder.id],
            routePreference: options?.orchestrationMode === 'prompt_driven'
              ? (decision.workerRoutes?.reviewer || resolveTierRouteDefault('reviewer', 'verify', options?.routingDefaults, options?.planningResources))
              : (resolveTierRouteDefault('reviewer', 'verify', options?.routingDefaults, options?.planningResources)
                || decision.workerRoutes?.reviewer),
          });
          reviewerIdsForQa = [reviewerId];
        }
        if (!coveredByQa.has(builder.id)) {
          const qaId = allocateGeneratedDelegationId(`qa-${builder.id}`);
          delegations.push({
            id: qaId,
            role: 'qa',
            objective: `Validate the reviewed Builder lane "${builder.objective}" with the safest relevant build, tests, lint and static checks.`,
            requiredCapabilities: ['testing', 'build', 'lint', 'validation'],
            dependsOnDelegationIds: reviewerIdsForQa.length ? reviewerIdsForQa : [builder.id],
            routePreference: options?.orchestrationMode === 'prompt_driven'
              ? (decision.workerRoutes?.qa || resolveTierRouteDefault('qa', 'verify', options?.routingDefaults, options?.planningResources))
              : (resolveTierRouteDefault('qa', 'verify', options?.routingDefaults, options?.planningResources)
                || decision.workerRoutes?.qa),
          });
        }
      }
    }
  }

  return toStructuredTaskPlan(delegations, decision.workerRoutes, options);
}

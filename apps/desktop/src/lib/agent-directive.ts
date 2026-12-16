import { formatRuntimeCliLabel, normalizeRuntimeTypeHint } from '@atris-agent-code/domain';
import type { DiscoveredModel } from '@/stores/account-store';

export const AGENT_ROLES = ['Orchestrator', 'Builder', 'Reviewer', 'Researcher', 'QA'] as const;
export type AgentRoleLabel = (typeof AGENT_ROLES)[number];
export type ChatCommand = 'plan' | 'agent' | 'review' | 'summarize';

export interface AgentDirective {
  command?: ChatCommand;
  targetRole?: AgentRoleLabel;
  teamWideModel: boolean;
  modelCatalogId?: string;
  modelName?: string;
  reasoningLevel?: string;
  dynamicAgent: boolean;
  matchedBy?: 'explicit-model' | 'catalog-name' | 'runtime-id';
  modelError?: string;
  cliHint?: string;
  ambiguousCandidateIds?: string[];
}

export interface ParseAgentDirectiveOptions {
  preferredRuntimeType?: string;
}

const ROLE_ALIAS_MAP: Record<string, AgentRoleLabel> = {
  orchestrator: 'Orchestrator',
  orkestrator: 'Orchestrator',
  master: 'Orchestrator',
  coordinator: 'Orchestrator',
  builder: 'Builder',
  developer: 'Builder',
  gelistirici: 'Builder',
  coder: 'Builder',
  kodlayici: 'Builder',
  reviewer: 'Reviewer',
  review: 'Reviewer',
  inceleyici: 'Reviewer',
  denetci: 'Reviewer',
  researcher: 'Researcher',
  research: 'Researcher',
  arastirmaci: 'Researcher',
  qa: 'QA',
  tester: 'QA',
  testci: 'QA',
};

const ROLE_TOKEN = '(orchestrator|orkestrator|master|coordinator|builder|developer|gelistirici|geliştirici|coder|kodlayici|kodlayıcı|reviewer|review|inceleyici|denetci|denetçi|researcher|research|arastirmaci|araştırmacı|qa|tester|testci|testçi)';
const LEADING_ROLE_PATTERN = new RegExp(`^@${ROLE_TOKEN}\\b`, 'i');
const COMMAND_ROLE_PATTERN = new RegExp(`(?:^|\\s)@${ROLE_TOKEN}\\b`, 'i');
const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

type ModelKey = { value: string; source: 'catalog-name' | 'runtime-id' };

function normalize(value: string): string {
  return value
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function mapRoleAlias(raw?: string): AgentRoleLabel | undefined {
  if (!raw) return undefined;
  return ROLE_ALIAS_MAP[normalize(raw)];
}

function findLeadingCommand(input: string): { command?: ChatCommand; rest: string } {
  const trimmed = input.trimStart();
  const match = trimmed.match(/^\/(delegate|agent|plan|review|summarize)\b/i);
  if (!match) return { rest: trimmed };
  const raw = match[1].toLowerCase();
  return {
    command: raw === 'delegate' ? 'agent' : (raw as ChatCommand),
    rest: trimmed.slice(match[0].length).trimStart(),
  };
}

function findLeadingRole(trimmed: string, afterCommand: string, command?: ChatCommand): AgentRoleLabel | undefined {
  if (command) {
    return mapRoleAlias(afterCommand.match(COMMAND_ROLE_PATTERN)?.[1]);
  }
  return mapRoleAlias(trimmed.match(LEADING_ROLE_PATTERN)?.[1]);
}

function hasTeamWideModelIntent(input: string, namedModel: boolean): boolean {
  if (/\?\s*$/.test(input.trim())) return false;
  const value = ` ${normalize(input)} `;
  if (/^\s*(?:how|what|why|when|where|which|compare|explain|review|nasil|nedir|neden|niye|hangi|karsilastir|acikla)\b/.test(value.trimStart()) && !explicitModelQuery(input)) {
    return false;
  }
  const mentionsTeam = /\b(?:all|every)\s+(?:the\s+)?(?:subagents?|sub\s+agents?|child\s+agents?|mission\s+agents?|agents?)\b/.test(value)
    || /\b(?:subagents|sub\s+agents|child\s+agents|sub\s*agent\s+lar\w*|sub\s*engine\s+lar\w*)\b/.test(value)
    || /\b(?:tum|butun|her)\s+(?:alt\s+ajanlar?|ajanlar?)\b/.test(value)
    || /\balt\s+ajanlar\b/.test(value);
  const sameModel = /\b(?:the\s+)?same\s+(?:selected\s+)?model\b/.test(value)
    || /\bayni\s+(?:secili\s+)?model(?:i|le)?\b/.test(value);
  const directive = /\b(?:use|uses|using|share|run|runs|keep|stick|have|be|should|must|kullansin|kullansinlar|kullan|calissin|calissinlar|olsun|olarak\s+olsun)\b/.test(value);
  const negated = /\b(?:not|different|separate|farkli|ayri)\b.{0,30}\b(?:same|ayni)\s+(?:selected\s+|secili\s+)?model/.test(value)
    || /\b(?:same|ayni)\s+(?:selected\s+|secili\s+)?model\b.{0,20}\b(?:not|degil)\b/.test(value);
  if (!namedModel && /\b(?:different|separate|farkli|ayri)\s+model/.test(value)) return false;
  return mentionsTeam && (sameModel || namedModel || /\bmodel\w*\b/.test(value)) && directive && !negated;
}

// Only direct instructions change routing. Quoted examples, code and negation
// remain conversation content, never hidden execution settings.
function instructionText(input: string): string {
  return input.replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/(?:^|\s)["“][^"”]*["”]/g, ' ')
    .replace(/(?:^|\s)'[^'\n]+'/g, ' ');
}

function isNegatedInstruction(input: string): boolean {
  return /\b(?:(?:never|dont|don t|do not|avoid)\s+(?:use|using|run|running|select)|not\s+all\s+(?:sub|child|agent)|kullanma\w*|kullanilma\w*|istemiyorum|degil)\b/.test(normalize(input));
}

function findReasoning(input: string): string | undefined {
  const explicit = input.match(/(?:reasoning|effort|dusunme|düşünme)\s*(?:level|seviyesi)?\s*[:=]\s*["']?([a-z-]+)/i)?.[1];
  const normalizedExplicit = explicit ? normalize(explicit).replace(/\s+/g, '') : undefined;
  if (normalizedExplicit) {
    if (normalizedExplicit === 'extrahigh' || normalizedExplicit === 'cokyuksek') return 'xhigh';
    if ((REASONING_LEVELS as readonly string[]).includes(normalizedExplicit)) return normalizedExplicit;
  }

  const natural = input.match(/\b(low|medium|high|xhigh|max|minimal|dusuk|düşük|orta|yuksek|yüksek|cok\s+yuksek|çok\s+yüksek)\s+(?:reasoning|effort|dusunme|düşünme)\b/i)?.[1];
  if (!natural) return undefined;
  const value = normalize(natural).replace(/\s+/g, '');
  if (value === 'dusuk') return 'low';
  if (value === 'orta') return 'medium';
  if (value === 'yuksek') return 'high';
  if (value === 'cokyuksek') return 'xhigh';
  return value;
}

function explicitModelQuery(input: string): string | undefined {
  const quoted = input.match(/(?:model|model-id|modelid)\s*[:=]\s*(["'])(.*?)\1/i)?.[2]?.trim();
  if (quoted) return quoted;
  const flag = input.match(/--model(?:=|\s+)([a-z0-9._:/-]+)/i)?.[1]?.trim();
  if (flag) return flag;
  const unquoted = input.match(/(?:model|model-id|modelid)\s*[:=]\s*([^,\n]+?)(?=\s+(?:reasoning|effort|dusunme|düşünme)\s*(?:level|seviyesi)?\s*[:=]|\s+(?:cli|runtime)\s*[:=]|\s+--(?:cli|model)|\s+@\w+|\s+(?:on|via|with|using)\s+(?:codex|antigravity|agy|opencode|claude)|$)/i)?.[1]?.trim();
  return unquoted || undefined;
}

function isExecutableModel(model: DiscoveredModel): boolean {
  if (!model.available) return false;
  if (model.availability === undefined || model.availability === 'available') return true;
  return model.runtimeType === 'antigravity' && model.runtimeModelId === 'antigravity-active-route';
}

function formatUnrecognizedCliError(explicitCli: string): string {
  return `Unrecognized CLI "${explicitCli}". Choose one of: Antigravity, Codex, Claude Code, OpenCode.`;
}

function extractCliHint(
  input: string,
  matchedText?: string,
): { cliHint?: string; invalidExplicitCli?: string } {
  const explicitQuoted = input.match(/(?:^|[\s,;])(?:cli|runtime)\s*[:=]\s*(["'])([^"'\n]+)\1/i)?.[2]?.trim();
  const explicitUnquoted = input.match(/(?:^|[\s,;])(?:cli|runtime)\s*[:=]\s*([^"'\s,;\n]+)/i)?.[1]?.trim();
  const flagQuoted = input.match(/(?:^|[\s,;])--cli(?:=|\s+)(["'])([^"'\n]+)\1/i)?.[2]?.trim();
  const flagUnquoted = input.match(/(?:^|[\s,;])--cli(?:=|\s+)([a-z0-9._-]+)/i)?.[1]?.trim();
  const explicitCli = explicitQuoted || explicitUnquoted || flagQuoted || flagUnquoted;
  if (explicitCli) {
    const resolved = normalizeRuntimeTypeHint(explicitCli);
    if (!resolved) return { invalidExplicitCli: explicitCli };
    return { cliHint: resolved };
  }

  // Strip the matched model phrase so model families like "Claude Opus" do not
  // masquerade as an explicit Claude Code CLI filter unless a CLI cue remains.
  let surface = input;
  if (matchedText) {
    const escaped = matchedText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    surface = surface.replace(new RegExp(escaped, 'gi'), ' ');
  }
  const cue = surface.match(/\b(codex(?:\s+cli)?|antigravity(?:\s+cli)?|agy(?:\s+cli)?|open\s*code(?:\s+cli)?|claude\s+code(?:\s+cli)?|claude\s+cli|openai\s+compatible|local\s*\/?\s*api)\b/i)?.[1]
    || surface.match(/\b(?:on|via|with|using|from)\s+(claude)\b/i)?.[1]
    || surface.match(/\b(claude)\s+(?:ile|uzerinden|üzerinden)\b/i)?.[1]
    || surface.match(/(?:^|\s)(claude)(?=\s|$)/i)?.[1];
  return { cliHint: cue ? normalizeRuntimeTypeHint(cue) : undefined };
}

function formatRouteOption(model: DiscoveredModel, sameCliDuplicate: boolean): string {
  const cli = model.runtimeType ? formatRuntimeCliLabel(model.runtimeType) : '';
  if (!cli) return model.accountName ? `${model.name} (${model.accountName})` : model.name;
  if (sameCliDuplicate && model.accountName) return `${cli} (${model.accountName}) · ${model.name}`;
  return `${cli} · ${model.name}`;
}

function formatAmbiguousRoutesError(matches: DiscoveredModel[]): string {
  const runtimeCounts = new Map<string, number>();
  for (const match of matches) {
    const key = match.runtimeType || 'unknown';
    runtimeCounts.set(key, (runtimeCounts.get(key) || 0) + 1);
  }
  const hasSameCliDuplicate = [...runtimeCounts.values()].some((count) => count > 1);
  const optionsText = matches.map((match) => formatRouteOption(match, hasSameCliDuplicate)).join(' vs ');
  return `Multiple connected routes match this model (${optionsText}). Specify the CLI in your directive.`;
}

function modelKeys(model: DiscoveredModel): ModelKey[] {
  const keys: ModelKey[] = [
    { value: model.name, source: 'catalog-name' },
    { value: model.runtimeModelId, source: 'runtime-id' },
    { value: model.catalogId, source: 'runtime-id' },
  ];
  return keys
    .map((item) => ({ ...item, value: normalize(item.value) }))
    .filter((item) => item.value.length >= 4);
}

function findModel(
  input: string,
  models: DiscoveredModel[],
  preferredRuntimeType?: string,
): Pick<AgentDirective, 'modelCatalogId' | 'modelName' | 'matchedBy' | 'modelError' | 'cliHint' | 'ambiguousCandidateIds'> {
  const explicitQuery = explicitModelQuery(input);
  const resolve = (
    matches: DiscoveredModel[],
    source: AgentDirective['matchedBy'],
    matchedSurface?: string,
  ): Pick<AgentDirective, 'modelCatalogId' | 'modelName' | 'matchedBy' | 'modelError' | 'cliHint' | 'ambiguousCandidateIds'> => {
    const available = [...new Map(matches.filter(isExecutableModel).map((model) => [model.catalogId, model])).values()];
    const { cliHint, invalidExplicitCli } = extractCliHint(input, matchedSurface);
    if (invalidExplicitCli) {
      return {
        modelError: formatUnrecognizedCliError(invalidExplicitCli),
      };
    }

    if (available.length === 0) {
      if (cliHint) {
        return {
          modelError: `No available ${formatRuntimeCliLabel(cliHint)} route matches the requested model. Connect that CLI or choose a connected route.`,
          cliHint,
        };
      }
      return { modelError: 'The requested model is unavailable. Connect its account or choose an available model.' };
    }

    let narrowed = available;
    if (cliHint) {
      const byCli = available.filter((model) => model.runtimeType === cliHint);
      if (byCli.length === 0) {
        return {
          modelError: `No available ${formatRuntimeCliLabel(cliHint)} route matches the requested model. Connect that CLI or choose a connected route.`,
          cliHint,
        };
      }
      if (byCli.length === 1) {
        return { modelCatalogId: byCli[0].catalogId, modelName: byCli[0].name, matchedBy: source, cliHint };
      }
      narrowed = byCli;
    } else {
      if (available.length === 1) {
        return { modelCatalogId: available[0].catalogId, modelName: available[0].name, matchedBy: source };
      }
      if (preferredRuntimeType) {
        const byCoordinatorCli = available.filter((model) => model.runtimeType === preferredRuntimeType);
        if (byCoordinatorCli.length === 1) {
          return { modelCatalogId: byCoordinatorCli[0].catalogId, modelName: byCoordinatorCli[0].name, matchedBy: source };
        }
      }
    }

    return {
      modelError: formatAmbiguousRoutesError(narrowed),
      cliHint,
      ambiguousCandidateIds: narrowed.map((model) => model.catalogId),
    };
  };

  if (explicitQuery) {
    const query = normalize(explicitQuery);
    const catalogMatch = models.filter((model) => model.catalogId === explicitQuery);
    return resolve(
      catalogMatch.length ? catalogMatch : models.filter((model) => modelKeys(model).some((key) => key.value === query)),
      'explicit-model',
      explicitQuery,
    );
  }

  const normalizedInput = ` ${normalize(input)} `;
  const candidates = models.flatMap((model) => modelKeys(model).map((key) => ({ model, ...key })))
    .filter((candidate) => candidate.value.length >= 5)
    .sort((a, b) => b.value.length - a.value.length);

  const match = candidates.find((candidate) => normalizedInput.includes(` ${candidate.value} `));
  if (!match) {
    const { invalidExplicitCli } = extractCliHint(input);
    if (invalidExplicitCli) {
      return { modelError: formatUnrecognizedCliError(invalidExplicitCli) };
    }
    return {};
  }
  return resolve(
    candidates.filter((candidate) => candidate.value.length === match.value.length
      && normalizedInput.includes(` ${candidate.value} `)).map((candidate) => candidate.model),
    match.source,
    match.value,
  );
}

export function parseAgentDirective(
  input: string,
  models: DiscoveredModel[],
  selectedRole: string = 'Orchestrator',
  options?: ParseAgentDirectiveOptions,
): AgentDirective {
  input = instructionText(input);
  if (isNegatedInstruction(input)) return { teamWideModel: false, dynamicAgent: false };
  const { command, rest } = findLeadingCommand(input);
  const explicitRole = findLeadingRole(input.trimStart(), rest, command);
  const teamWideCandidate = hasTeamWideModelIntent(input, true);
  const hasExplicitModel = Boolean(explicitModelQuery(input));
  const shouldResolveModel = command === 'agent'
    || Boolean(explicitRole)
    || teamWideCandidate
    || (Boolean(command) && hasExplicitModel);

  const matchedModel = shouldResolveModel
    ? findModel(input, models, options?.preferredRuntimeType)
    : {};
  const teamWideModel = hasTeamWideModelIntent(input, Boolean(matchedModel.modelCatalogId || matchedModel.modelError));
  const sameModel = /\b(?:same|ayni)\s+(?:selected\s+|secili\s+)?model\w*\b/.test(normalize(input));
  if (teamWideModel && !sameModel && !matchedModel.modelCatalogId && !matchedModel.modelError) {
    matchedModel.modelError = 'The requested subagent model was not found. Specify an available connected model name.';
  }
  const dynamicAgent = command === 'agent'
    || Boolean(!teamWideModel && explicitRole && (matchedModel.modelCatalogId || matchedModel.modelError));

  let targetRole = teamWideModel ? undefined : explicitRole;
  if (!targetRole && command === 'review') targetRole = 'Reviewer';
  if (!targetRole && command === 'summarize') targetRole = 'Orchestrator';
  if (!targetRole && dynamicAgent) {
    targetRole = selectedRole !== 'Orchestrator' && AGENT_ROLES.includes(selectedRole as AgentRoleLabel)
      ? selectedRole as AgentRoleLabel
      : 'Builder';
  }

  return {
    command: command || (dynamicAgent ? 'agent' : undefined),
    targetRole,
    teamWideModel,
    reasoningLevel: (command || explicitRole || teamWideModel) ? findReasoning(input) : undefined,
    dynamicAgent,
    ...matchedModel,
  };
}

export interface ComposerRouteOptions {
  model?: string;
  orchestratorModel?: string;
  orchestratorReasoningLevel?: string;
  reasoningLevel?: string;
  targetRole?: AgentRoleLabel;
  routeRole?: AgentRoleLabel;
  routeScope?: 'mission' | 'role' | 'subagents';
  command?: ChatCommand;
}

interface ComposerRouteContext {
  selectedModel?: string;
  selectedReasoning?: string;
  directiveModelDefaultReasoning?: string;
  directiveReasoningSupported?: boolean;
}

export function buildComposerRouteOptions(
  directive: AgentDirective,
  context: ComposerRouteContext,
): { options: ComposerRouteOptions; error?: string } {
  if (directive.modelError) return { options: {}, error: directive.modelError };
  const model = directive.modelCatalogId || context.selectedModel;
  const reasoningLevel = directive.reasoningLevel && context.directiveReasoningSupported !== false
    ? directive.reasoningLevel
    : directive.modelCatalogId
      ? context.directiveModelDefaultReasoning
      : context.selectedModel
        ? context.selectedReasoning
        : undefined;

  if (directive.teamWideModel && !model) {
    return {
      options: { command: directive.command, targetRole: directive.targetRole },
      error: 'Select an available model before applying it to all subagents.',
    };
  }

  return {
    options: {
      model,
      ...(directive.teamWideModel ? {orchestratorModel: context.selectedModel, orchestratorReasoningLevel: context.selectedReasoning} : {}),
      reasoningLevel,
      targetRole: directive.targetRole,
      routeRole: directive.teamWideModel ? undefined : directive.targetRole || 'Orchestrator',
      routeScope: model ? (directive.teamWideModel ? 'subagents' : 'role') : undefined,
      command: directive.command,
    },
  };
}

import type { RuntimeType } from './account-profile';
import type { AgentRole } from './agent';
import type { CanonicalReasoning } from './model-profile';

export interface ModelRouteCandidate {
  catalogId: string;
  accountProfileId: string;
  runtimeId: RuntimeType;
  runtimeModelId: string;
  displayName: string;
  routeLabel?: string;
  availability?: 'available' | 'unavailable' | 'rate_limited' | 'deprecated' | 'unknown';
  supportedReasoning?: readonly CanonicalReasoning[];
  defaultReasoning?: CanonicalReasoning;
  supportedRoles?: readonly AgentRole[];
}

export interface ModelRouteHint {
  model?: string;
  modelCatalogId?: string;
  cli?: string;
  runtimeType?: string;
  reasoningLevel?: string;
  accountProfileId?: string;
  role?: AgentRole;
}

export interface ResolvedModelRoute {
  ok: true;
  model: ModelRouteCandidate;
  reasoningLevel?: CanonicalReasoning;
  matchedBy: 'catalog_id' | 'runtime_model_id' | 'display_name' | 'fuzzy' | 'runtime_default';
}

export interface UnresolvedModelRoute {
  ok: false;
  error: string;
  suggestions: Array<{
    catalogId: string;
    runtimeType: RuntimeType;
    displayName: string;
    runtimeModelId: string;
    supportedReasoning: readonly CanonicalReasoning[];
  }>;
}

export type ModelRouteResolution = ResolvedModelRoute | UnresolvedModelRoute;

const CANONICAL_REASONING = new Set<CanonicalReasoning>([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

const CLI_LABELS: Record<string, string> = {
  codex: 'Codex',
  claude_code: 'Claude Code',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  openai_compatible: 'Local / API',
};

export function formatRuntimeCliLabel(runtimeType: string): string {
  return CLI_LABELS[runtimeType] || runtimeType;
}

export function normalizeRouteText(value: string): string {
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
    .replace(/[^a-z0-9.]+/g, ' ')
    .replace(/(^|\s)\.(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeRuntimeTypeHint(value?: string): RuntimeType | undefined {
  if (!value || !value.trim()) return undefined;
  const norm = normalizeRouteText(value);
  if (!norm) return undefined;
  if (norm === 'codex' || /\bcodex(?:\s+cli)?\b/.test(norm) || /\bopenai\s+codex\b/.test(norm)) {
    return 'codex';
  }
  if (norm === 'claude code' || norm === 'claude_code' || /\bclaude(?:\s+code)?(?:\s+cli)?\b/.test(norm)) {
    return 'claude_code';
  }
  if (norm === 'antigravity' || norm === 'agy' || /\b(?:antigravity|agy)(?:\s+cli)?\b/.test(norm)) {
    return 'antigravity';
  }
  if (norm === 'opencode' || norm === 'open code' || /\bopen\s*code(?:\s+cli)?\b/.test(norm)) {
    return 'opencode';
  }
  if (norm === 'openai compatible' || norm === 'openai_compatible' || /\b(?:openai\s+compatible|local\s+api|ollama|lmstudio)\b/.test(norm)) {
    return 'openai_compatible';
  }
  return undefined;
}

export function normalizeReasoningHint(value?: string): CanonicalReasoning | undefined {
  if (!value || !value.trim()) return undefined;
  const compact = normalizeRouteText(value).replace(/[\s.-]+/g, '');
  if (compact === 'extrahigh' || compact === 'xhigh' || compact === 'cokyuksek' || compact === 'veryhigh') return 'xhigh';
  if (compact === 'dusuk') return 'low';
  if (compact === 'orta' || compact === 'med') return 'medium';
  if (compact === 'yuksek') return 'high';
  if (compact === 'maks' || compact === 'maksimum' || compact === 'maximum') return 'max';
  if (compact === 'yok' || compact === 'kapali' || compact === 'off') return 'none';
  if (CANONICAL_REASONING.has(compact as CanonicalReasoning)) return compact as CanonicalReasoning;
  return undefined;
}

const EMBEDDED_REASONING_PATTERNS: Array<[RegExp, CanonicalReasoning]> = [
  [/\b(?:x-?high|extra[\s-]?high|cok[\s-]?yuksek|çok[\s-]?yüksek)\b/giu, 'xhigh'],
  [/\b(?:minimal)\b/giu, 'minimal'],
  [/\b(?:medium|med|orta)\b/giu, 'medium'],
  [/\b(?:high|yuksek|yüksek)\b/giu, 'high'],
  [/\b(?:low|dusuk|düşük)\b/giu, 'low'],
  [/\b(?:max|maksimum)\b/giu, 'max'],
];

export function extractReasoningHint(text?: string): { reasoning?: CanonicalReasoning; stripped: string } {
  if (!text || !text.trim()) return { stripped: '' };
  let found: CanonicalReasoning | undefined;
  let stripped = text;
  for (const [pattern, level] of EMBEDDED_REASONING_PATTERNS) {
    if (pattern.test(stripped)) {
      found = level;
      stripped = stripped.replace(pattern, ' ');
      break;
    }
  }
  return { reasoning: found, stripped: stripped.replace(/\s+/g, ' ').trim() };
}

function stripRuntimeWords(text: string): string {
  return text
    .replace(/\b(?:codex|claude\s+code|claude-code|antigravity|agy|opencode|open\s+code|openai\s+compatible|cli)\b/gi, ' ')
    .replace(/[()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(value: string): string[] {
  const norm = normalizeRouteText(value);
  if (!norm) return [];
  const raw = norm.split(' ').filter(Boolean);
  const out: string[] = [];
  for (const token of raw) {
    out.push(token);
    // Split versioned/compound tokens like "gpt5.2" into ["gpt", "5.2"] as secondary helpers.
    const alphaNum = token.match(/^([a-z]+)(\d+(?:\.\d+)*)$/);
    if (alphaNum) {
      out.push(alphaNum[1], alphaNum[2]);
    }
  }
  return [...new Set(out)];
}

function isVersionToken(token: string): boolean {
  return /^\d+(?:\.\d+)+$/.test(token) || /^\d+$/.test(token);
}

const NOISE_TOKENS = new Set([
  'model', 'modeli', 'cli', 'ile', 'olarak', 'olsun', 'kullan', 'kullansin',
  'subagent', 'worker', 'agent', 'ajan', 'the', 'with', 'use', 'using', 'for', 'as', 'and', 've',
]);

function scoreCandidate(queryTokens: string[], candidate: ModelRouteCandidate, preferredRuntime?: RuntimeType): number {
  const meaningful = queryTokens.filter((token) => !NOISE_TOKENS.has(token));
  if (!meaningful.length) return 0;

  const targetText = `${candidate.displayName} ${candidate.runtimeModelId} ${candidate.catalogId} ${candidate.routeLabel || ''}`;
  const targetTokens = new Set(tokenize(targetText));
  const targetNorm = normalizeRouteText(targetText);
  const targetCompact = targetNorm.replace(/[\s.]+/g, '');

  let matched = 0;
  let versionRequired = 0;
  let versionMatched = 0;
  let bonus = 0;

  for (const token of meaningful) {
    const version = isVersionToken(token);
    if (version) versionRequired += 1;
    if (targetTokens.has(token)) {
      matched += 1;
      if (version) {
        versionMatched += 1;
        bonus += 3;
      } else {
        bonus += 2;
      }
      continue;
    }
    // Check substring match for longer tokens or hyphen-collapsed identifiers (e.g. "5.2" inside "5.2-codex").
    const tokenCompact = token.replace(/\./g, '');
    if (
      (token.length >= 2 && targetNorm.includes(token))
      || (tokenCompact.length >= 3 && targetCompact.includes(tokenCompact))
    ) {
      matched += 0.8;
      if (version) versionMatched += 0.8;
      bonus += 1;
    }
  }

  if (matched === 0) return 0;
  const coverage = matched / meaningful.length;
  // Require meaningful token coverage; if explicit version numbers were provided, penalize mismatches heavily.
  if (coverage < 0.45) return 0;
  if (versionRequired > 0 && versionMatched === 0) {
    // Allow matching the same model family only if all non-version family tokens matched and runtime matches.
    if (matched < 1) return 0;
    bonus -= 4;
  }

  let score = coverage * 10 + bonus;
  if (preferredRuntime && candidate.runtimeId === preferredRuntime) score += 3;
  // Prefer cleaner/shorter display names on ties (e.g. exact base model before verbose variants).
  score -= Math.min(1, candidate.runtimeModelId.length / 200);
  return score;
}

function pickReasoning(
  requested: CanonicalReasoning | undefined,
  candidate: ModelRouteCandidate,
): CanonicalReasoning | undefined {
  if (!requested) return undefined;
  const supported = candidate.supportedReasoning || [];
  if (!supported.length || supported.includes(requested)) return requested;
  // Map common closest reasoning levels if exact level is unsupported.
  if (requested === 'xhigh' && supported.includes('high')) return 'high';
  if (requested === 'max' && supported.includes('high')) return 'high';
  return candidate.defaultReasoning || supported[0];
}

function buildSuggestions(candidates: readonly ModelRouteCandidate[]) {
  return candidates.slice(0, 12).map((model) => ({
    catalogId: model.catalogId,
    runtimeType: model.runtimeId,
    displayName: model.displayName,
    runtimeModelId: model.runtimeModelId,
    supportedReasoning: model.supportedReasoning || [],
  }));
}

export function resolveModelRouteHint(
  hint: ModelRouteHint,
  catalog: readonly ModelRouteCandidate[],
): ModelRouteResolution {
  const available = catalog.filter((item) => item.availability === undefined || item.availability === 'available');
  const roleScoped = hint.role
    ? available.filter((item) => !item.supportedRoles?.length || item.supportedRoles.includes(hint.role!))
    : available;
  const pool = roleScoped.length ? roleScoped : available;

  if (!pool.length) {
    return {
      ok: false,
      error: 'No connected and available models are currently discovered in the catalog.',
      suggestions: [],
    };
  }

  const rawCatalogId = hint.modelCatalogId?.trim() || '';
  const rawModel = hint.model?.trim() || '';
  const combinedHintText = [hint.runtimeType, hint.cli, rawModel].filter(Boolean).join(' ');
  const explicitRuntime = normalizeRuntimeTypeHint(hint.runtimeType) || normalizeRuntimeTypeHint(hint.cli);
  const inferredRuntime = explicitRuntime || normalizeRuntimeTypeHint(rawModel);

  const explicitReasoning = normalizeReasoningHint(hint.reasoningLevel);
  const extractedFromModel = extractReasoningHint(rawModel);
  const effectiveReasoning = explicitReasoning || extractedFromModel.reasoning;

  const accountPool = hint.accountProfileId?.trim()
    ? pool.filter((item) => item.accountProfileId === hint.accountProfileId!.trim())
    : pool;
  const runtimePool = explicitRuntime
    ? accountPool.filter((item) => item.runtimeId === explicitRuntime)
    : accountPool;

  if (explicitRuntime && !runtimePool.length) {
    return {
      ok: false,
      error: `No available models were found for CLI '${formatRuntimeCliLabel(explicitRuntime)}'. Connect that CLI account in Accounts first.`,
      suggestions: buildSuggestions(pool),
    };
  }

  const searchPool = runtimePool.length ? runtimePool : accountPool.length ? accountPool : pool;

  // 1. Exact catalogId match (accept either modelCatalogId or model containing a full catalogId).
  const directCatalogQuery = rawCatalogId || rawModel;
  if (directCatalogQuery) {
    const exactCatalog = searchPool.find((item) => item.catalogId === directCatalogQuery)
      || pool.find((item) => item.catalogId === directCatalogQuery);
    if (exactCatalog) {
      return {
        ok: true,
        model: exactCatalog,
        reasoningLevel: pickReasoning(effectiveReasoning, exactCatalog),
        matchedBy: 'catalog_id',
      };
    }
  }

  // 2. Exact runtimeModelId match (case-insensitive, with or without stripped reasoning suffix).
  const modelCandidatesToCheck = [
    rawCatalogId,
    rawModel,
    extractedFromModel.stripped,
    stripRuntimeWords(extractedFromModel.stripped),
  ].map((item) => item.trim()).filter(Boolean);

  for (const query of modelCandidatesToCheck) {
    const lower = query.toLowerCase();
    const byRuntimeId = searchPool.find((item) => item.runtimeModelId.toLowerCase() === lower);
    if (byRuntimeId) {
      return {
        ok: true,
        model: byRuntimeId,
        reasoningLevel: pickReasoning(effectiveReasoning, byRuntimeId),
        matchedBy: 'runtime_model_id',
      };
    }
  }

  // 3. Exact normalized displayName match.
  for (const query of modelCandidatesToCheck) {
    const norm = normalizeRouteText(query);
    if (!norm) continue;
    const byDisplayName = searchPool.find((item) => normalizeRouteText(item.displayName) === norm);
    if (byDisplayName) {
      return {
        ok: true,
        model: byDisplayName,
        reasoningLevel: pickReasoning(effectiveReasoning, byDisplayName),
        matchedBy: 'display_name',
      };
    }
  }

  // 4. Runtime-only request (e.g. cli="codex" with no specific model string).
  const cleanedModelQuery = stripRuntimeWords(extractedFromModel.stripped);
  if (!rawCatalogId && !cleanedModelQuery && inferredRuntime) {
    const candidatesForRuntime = searchPool.filter((item) => item.runtimeId === inferredRuntime);
    if (candidatesForRuntime.length) {
      return {
        ok: true,
        model: candidatesForRuntime[0],
        reasoningLevel: pickReasoning(effectiveReasoning, candidatesForRuntime[0]),
        matchedBy: 'runtime_default',
      };
    }
  }

  // 5. Fuzzy token matching against searchPool (preferring inferredRuntime if any).
  const fuzzyInput = cleanedModelQuery || rawCatalogId || rawModel;
  const queryTokens = tokenize(fuzzyInput);
  if (queryTokens.length) {
    const narrowPool = inferredRuntime
      ? searchPool.filter((item) => item.runtimeId === inferredRuntime)
      : searchPool;
    const effectivePool = narrowPool.length ? narrowPool : searchPool;
    const scored = effectivePool
      .map((candidate) => ({
        candidate,
        score: scoreCandidate(queryTokens, candidate, inferredRuntime),
      }))
      .filter((entry) => entry.score >= 5)
      .sort((a, b) => b.score - a.score);

    if (scored.length) {
      return {
        ok: true,
        model: scored[0].candidate,
        reasoningLevel: pickReasoning(effectiveReasoning, scored[0].candidate),
        matchedBy: 'fuzzy',
      };
    }
  }

  // 6. If no model or CLI was requested at all, return the first available model.
  if (!rawCatalogId && !rawModel && !explicitRuntime) {
    return {
      ok: true,
      model: searchPool[0],
      reasoningLevel: pickReasoning(effectiveReasoning, searchPool[0]),
      matchedBy: 'runtime_default',
    };
  }

  const requestedLabel = [rawCatalogId || rawModel, explicitRuntime ? `CLI=${explicitRuntime}` : undefined]
    .filter(Boolean)
    .join(' · ') || combinedHintText;
  return {
    ok: false,
    error: `Could not match requested model route "${requestedLabel}" to any connected model. Check available models and retry with a listed catalogId or model name.`,
    suggestions: buildSuggestions(searchPool),
  };
}

export interface ExecutableRouteCandidate extends ModelRouteCandidate {
  available?: boolean;
  suitableRoles?: readonly string[];
}

export interface ExecutableRouteValidationRequest {
  catalogId?: string | null;
  requiredRole?: AgentRole | string;
  requiredRoles?: ReadonlyArray<AgentRole | string>;
  reasoningLevel?: string;
  /** Allows the synthetic Antigravity active-route entry when runtime validates it at spawn. */
  allowAntigravityActiveRoute?: boolean;
}

export type ExecutableRouteValidationFailureReason =
  | 'missing_catalog_id'
  | 'not_found'
  | 'unavailable'
  | 'unverified_route'
  | 'unsupported_role';

export type ExecutableRouteValidationResult =
  | {
      ok: true;
      model: ExecutableRouteCandidate;
      reasoningLevel?: CanonicalReasoning;
    }
  | {
      ok: false;
      reason: ExecutableRouteValidationFailureReason;
      error: string;
    };

/**
 * Strictly validates that a concrete model route catalogId exists, is verified
 * available (failing closed on `availability === 'unknown'` cached routes),
 * and supports every required canonical role.
 */
export function validateExecutableRoute(
  request: ExecutableRouteValidationRequest,
  catalog: readonly ExecutableRouteCandidate[],
): ExecutableRouteValidationResult {
  const catalogId = request.catalogId?.trim() || '';
  if (!catalogId) {
    return {
      ok: false,
      reason: 'missing_catalog_id',
      error: 'Model route catalogId is required.',
    };
  }

  const candidate = catalog.find((item) => item.catalogId === catalogId);
  if (!candidate) {
    return {
      ok: false,
      reason: 'not_found',
      error: `Model route "${catalogId}" was not found in the connected model catalog.`,
    };
  }

  const isAntigravityActiveRoute = Boolean(
    request.allowAntigravityActiveRoute
    && candidate.runtimeId === 'antigravity'
    && candidate.runtimeModelId === 'antigravity-active-route',
  );

  if (candidate.available === false
    || candidate.availability === 'unavailable'
    || candidate.availability === 'rate_limited'
    || candidate.availability === 'deprecated') {
    return {
      ok: false,
      reason: 'unavailable',
      error: `Model route "${formatRuntimeCliLabel(candidate.runtimeId)} · ${candidate.displayName}" is unavailable (${candidate.availability || 'disabled'}).`,
    };
  }

  if (candidate.availability === 'unknown' && !isAntigravityActiveRoute) {
    return {
      ok: false,
      reason: 'unverified_route',
      error: `Model route "${formatRuntimeCliLabel(candidate.runtimeId)} · ${candidate.displayName}" is a cached unverified route and cannot run until verified.`,
    };
  }

  const hasVerifiedAvailability = candidate.available === true || candidate.availability === 'available';
  if (!hasVerifiedAvailability && !(isAntigravityActiveRoute && candidate.availability === 'unknown')) {
    return {
      ok: false,
      reason: 'unverified_route',
      error: `Model route "${formatRuntimeCliLabel(candidate.runtimeId)} · ${candidate.displayName}" has unverified availability and cannot run until verified.`,
    };
  }

  const requiredRoles = Array.from(new Set([
    ...(request.requiredRole ? [request.requiredRole] : []),
    ...(request.requiredRoles || []),
  ].map((role) => role.trim().toLowerCase()).filter(Boolean)));

  if (requiredRoles.length > 0) {
    const candidateRoles = Array.from(new Set([
      ...(candidate.suitableRoles || []),
      ...(candidate.supportedRoles || []),
    ].map((role) => role.trim().toLowerCase()).filter(Boolean)));

    if (candidateRoles.length === 0) {
      return {
        ok: false,
        reason: 'unsupported_role',
        error: `Model route "${formatRuntimeCliLabel(candidate.runtimeId)} · ${candidate.displayName}" does not declare supported roles for "${requiredRoles[0]}".`,
      };
    }

    const missingRole = requiredRoles.find((role) => !candidateRoles.includes(role));
    if (missingRole) {
      return {
        ok: false,
        reason: 'unsupported_role',
        error: `Model route "${formatRuntimeCliLabel(candidate.runtimeId)} · ${candidate.displayName}" does not support role "${missingRole}".`,
      };
    }
  }

  const requestedReasoning = normalizeReasoningHint(request.reasoningLevel);
  return {
    ok: true,
    model: candidate,
    reasoningLevel: pickReasoning(requestedReasoning, candidate),
  };
}

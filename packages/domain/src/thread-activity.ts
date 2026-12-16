import type { RuntimeType } from './account-profile';

export type ActivityToolKind =
  | 'read'
  | 'search'
  | 'edit'
  | 'command'
  | 'plan'
  | 'subagent'
  | 'coordination'
  | 'mcp'
  | 'artifact'
  | 'other';

export type WorkerOrigin = 'native' | 'managed';
export type WorkerAuthority = 'observed' | 'controlled';
export type WorkerModelSource = 'reported' | 'requested' | 'inferred' | 'unknown';
export type WorkerOutcome =
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'killed'
  | 'ended'
  | 'unknown';
export type WorkerTermination = 'none' | 'coordinator-cleanup' | 'user-stopped' | 'aborted';

export interface PublicActivityMetadata {
  toolKind?: ActivityToolKind;
  labelKey?: string;
  target?: string;
}

export interface WorkerIdentityFields {
  runtimeType?: RuntimeType;
  modelId?: string;
  modelDisplayName?: string;
  reasoningLevel?: string;
  modelSource?: WorkerModelSource;
  origin?: WorkerOrigin;
  authority?: WorkerAuthority;
  outcome?: WorkerOutcome;
  cleanedUp?: boolean;
  termination?: WorkerTermination;
}

const CLI_PREFIX_PATTERN = /^(?:antigravity|codex|claude\s+code|opencode|openai-compatible|agy)\s*(?:[·:|/]|-\s+)\s*/i;

const EFFORT_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  med: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  minimal: 'Minimal',
  thinking: 'Thinking',
};

const BRAND_TOKENS: Record<string, string> = {
  gpt: 'GPT',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
  claude: 'Claude',
  gemini: 'Gemini',
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  neon: 'Neon',
  hydrogen: 'Hydrogen',
  carbon: 'Carbon',
  argon: 'Argon',
  astra: 'Astra',
  sol: 'Sol',
  terra: 'Terra',
  luna: 'Luna',
  flash: 'Flash',
  pro: 'Pro',
  mini: 'Mini',
  nano: 'Nano',
  codex: 'Codex',
  orchestrator: 'Orchestrator',
};

export function stripCliPrefixFromModelLabel(value?: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(CLI_PREFIX_PATTERN, '').trim();
  return stripped || trimmed;
}

export function extractReasoningFromModelSlug(value?: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const paren = trimmed.match(/\((low|medium|med|high|xhigh|max|minimal|thinking)\)\s*$/i);
  if (paren) {
    const key = paren[1].toLowerCase();
    return key === 'med' ? 'medium' : key;
  }
  const suffix = trimmed.match(/[-_\s](low|medium|med|high|xhigh|max|minimal|thinking)$/i);
  if (suffix) {
    const key = suffix[1].toLowerCase();
    return key === 'med' ? 'medium' : key;
  }
  return undefined;
}

/**
 * Formats a raw provider model slug (e.g. "gemini-4-hydrogen-tiered-high",
 * "gpt-6.3-astra", "claude-opus-5-5-medium") into a clean human-readable model
 * display name without any CLI prefix. Already-humanized labels are preserved
 * (with redundant CLI prefixes stripped).
 */
export function formatCleanModelDisplayName(raw?: string, reasoningHint?: string): string | undefined {
  const cleaned = stripCliPrefixFromModelLabel(raw);
  if (!cleaned) return undefined;

  // Preserve generic Antigravity tier aliases cleanly when no resolved slug exists yet
  const lower = cleaned.toLowerCase();
  if (lower === 'inherit') return 'Inherited';
  if (lower === 'flash') return 'Flash (Fast)';
  if (lower === 'flash_lite' || lower === 'flash-lite') return 'Flash Lite';
  if (lower === 'pro') return 'Pro';

  // Already a human-readable display name (contains space and uppercase letter, e.g. "Gemini 4 Hydrogen (Medium)")
  if (/\s/.test(cleaned) && /[A-Z]/.test(cleaned)) {
    const trimmedEnd = cleaned.trimEnd();
    const lastOpenParen = trimmedEnd.lastIndexOf('(');
    const hasTrailingEffortParen =
      trimmedEnd.endsWith(')') && lastOpenParen >= 0 && lastOpenParen < trimmedEnd.length - 2;
    if (reasoningHint && !hasTrailingEffortParen) {
      const effort = EFFORT_LABELS[reasoningHint.toLowerCase()] || reasoningHint;
      return `${cleaned} (${effort})`;
    }
    return cleaned;
  }

  // Strip provider prefixes like "openai/gpt-6.3-astra" or "anthropic/claude-..."
  const withoutProvider = cleaned.includes('/') ? cleaned.slice(cleaned.lastIndexOf('/') + 1) : cleaned;
  const rawTokens = withoutProvider.split(/[-_]+/).filter(Boolean);
  if (!rawTokens.length) return cleaned;

  let effort: string | undefined;
  const tail = rawTokens[rawTokens.length - 1].toLowerCase();
  if (EFFORT_LABELS[tail]) {
    effort = EFFORT_LABELS[tail];
    rawTokens.pop();
  }
  if (!effort && reasoningHint) {
    effort = EFFORT_LABELS[reasoningHint.toLowerCase()] || reasoningHint;
  }

  // Drop internal routing noise tokens such as "tiered" (e.g. gemini-4-hydrogen-tiered-high)
  const filtered = rawTokens.filter((token) => token.toLowerCase() !== 'tiered');
  if (!filtered.length) return cleaned;

  // Recombine adjacent numeric version pairs for Claude/Gemini slugs (e.g. ["5", "5"] -> "5.5", ["4", "6"] -> "4.6")
  const formatted: string[] = [];
  for (let i = 0; i < filtered.length; i += 1) {
    const token = filtered[i];
    const next = filtered[i + 1];
    if (/^\d+$/.test(token) && next && /^\d+$/.test(next) && i > 0) {
      formatted.push(`${token}.${next}`);
      i += 1;
      continue;
    }
    const lowerToken = token.toLowerCase();
    if (BRAND_TOKENS[lowerToken]) {
      formatted.push(BRAND_TOKENS[lowerToken]);
    } else if (/^\d+(\.\d+)*$/.test(token)) {
      formatted.push(token);
    } else {
      formatted.push(token.charAt(0).toUpperCase() + token.slice(1));
    }
  }

  // Special case: "GPT 6.3 Astra" -> "GPT-6.3-Astra" when starting with GPT + version
  let label = formatted.join(' ');
  if (formatted[0] === 'GPT' && formatted.length >= 2 && /^\d/.test(formatted[1])) {
    label = `GPT-${formatted.slice(1).join('-')}`;
  }

  return effort ? `${label} (${effort})` : label;
}

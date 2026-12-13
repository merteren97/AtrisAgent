import type {
  TaskBrief,
  TaskBriefValidationIssue,
  TaskBriefValidationResult,
} from '@atris-agent-code/domain';

export interface ValidateTaskBriefSibling {
  role: string;
  objective: string;
  allowedPaths?: string[];
}

export interface ValidateTaskBriefOptions {
  rawUserRequest: string;
  existingSiblings: ValidateTaskBriefSibling[];
  totalDelegations?: number;
}

function cleanList(items?: readonly string[]): string[] {
  if (!Array.isArray(items)) return [];
  return items.map((item) => String(item || '').trim()).filter(Boolean);
}

function normalizeText(value: string): string {
  return String(value || '')
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9./_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(value: string): Set<string> {
  const normalized = normalizeText(value);
  if (!normalized) return new Set();
  return new Set(normalized.split(' ').filter(Boolean));
}

export function jaccardTokenSimilarity(left: string, right: string): number {
  const a = tokenize(left);
  const b = tokenize(right);
  if (a.size === 0 && b.size === 0) return 0;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function normalizeScopePath(rawPath: string): string {
  let normalized = String(rawPath || '').trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  let collapsed = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '/' && collapsed.endsWith('/')) continue;
    collapsed += ch;
  }
  // Strip trailing glob wildcards so `src/**` and `src/auth.ts` overlap cleanly.
  while (collapsed.endsWith('/**') || collapsed.endsWith('/*') || collapsed.endsWith('/')) {
    if (collapsed.endsWith('/**')) collapsed = collapsed.slice(0, -3);
    else if (collapsed.endsWith('/*')) collapsed = collapsed.slice(0, -2);
    else collapsed = collapsed.slice(0, -1);
  }
  return collapsed.toLowerCase();
}

export function scopePathsOverlap(pathA: string, pathB: string): boolean {
  const a = normalizeScopePath(pathA);
  const b = normalizeScopePath(pathB);
  if (!a || !b) return false;
  if (a === '.' || a === '*' || a === '**' || b === '.' || b === '*' || b === '**') return true;
  if (a === b) return true;
  if (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
  return false;
}

function isRawPromptClone(objective: string, rawUserRequest: string): boolean {
  const normObjective = normalizeText(objective);
  const normRaw = normalizeText(rawUserRequest);
  if (!normObjective || !normRaw) return false;
  if (normObjective === normRaw) return true;
  if (normRaw.length >= 20 && jaccardTokenSimilarity(normObjective, normRaw) >= 0.92) return true;
  return false;
}

function hasRoleSpecificScoping(brief: TaskBrief): boolean {
  const allowedPaths = cleanList(brief.scope?.allowedPaths);
  const forbiddenPaths = cleanList(brief.scope?.forbiddenPaths);
  const nonGoals = cleanList(brief.scope?.nonGoals);
  const deliverables = cleanList(brief.deliverables);
  const acceptanceCriteria = cleanList(brief.acceptanceCriteria);
  return allowedPaths.length > 0
    || forbiddenPaths.length > 0
    || nonGoals.length > 0
    || deliverables.length > 0
    || acceptanceCriteria.length > 0;
}

/**
 * Compile a structured `TaskBrief` into a crisp, readable worker prompt.
 */
export function compileTaskBrief(brief: TaskBrief): string {
  const sections: string[] = [];

  const headerLines = [brief.objective.trim()];
  const metaParts: string[] = [];
  if (brief.displayName?.trim()) metaParts.push(`Persona: ${brief.displayName.trim()}`);
  if (brief.specialty?.trim()) metaParts.push(`Specialty: ${brief.specialty.trim()}`);
  if (brief.accessMode) metaParts.push(`Access: ${brief.accessMode}`);
  if (metaParts.length > 0) headerLines.push(metaParts.join(' | '));
  sections.push(`MISSION\n${headerLines.join('\n')}`);

  if (brief.revisionRound || brief.revisionOfTaskId) {
    const revLines: string[] = [];
    if (brief.revisionRound) revLines.push(`Round: #${brief.revisionRound}`);
    if (brief.revisionOfTaskId) revLines.push(`Revision Of Task: ${brief.revisionOfTaskId}`);
    sections.push(`REVISION ROUND\n${revLines.join('\n')}`);
  }

  if (brief.rationale?.trim()) {
    sections.push(`RATIONALE\n${brief.rationale.trim()}`);
  }

  const allowedPaths = cleanList(brief.scope?.allowedPaths);
  const forbiddenPaths = cleanList(brief.scope?.forbiddenPaths);
  const nonGoals = cleanList(brief.scope?.nonGoals);
  if (allowedPaths.length > 0 || forbiddenPaths.length > 0 || nonGoals.length > 0) {
    const scopeLines: string[] = [];
    if (allowedPaths.length > 0) {
      scopeLines.push(`Allowed Paths:\n${allowedPaths.map((item) => `- ${item}`).join('\n')}`);
    }
    if (forbiddenPaths.length > 0) {
      scopeLines.push(`Forbidden Paths:\n${forbiddenPaths.map((item) => `- ${item}`).join('\n')}`);
    }
    if (nonGoals.length > 0) {
      scopeLines.push(`Non-Goals:\n${nonGoals.map((item) => `- ${item}`).join('\n')}`);
    }
    sections.push(`SCOPE / ALLOWED PATHS / NON-GOALS\n${scopeLines.join('\n')}`);
  }

  const artifactRefs = cleanList(brief.context?.artifactRefs);
  const relevantFiles = cleanList(brief.context?.relevantFiles);
  const establishedFacts = cleanList(brief.context?.establishedFacts);
  const unresolvedQuestions = cleanList(brief.context?.unresolvedQuestions);
  if (
    artifactRefs.length > 0
    || relevantFiles.length > 0
    || establishedFacts.length > 0
    || unresolvedQuestions.length > 0
  ) {
    const ctxLines: string[] = [];
    if (artifactRefs.length > 0) {
      ctxLines.push(`Artifact Refs:\n${artifactRefs.map((item) => `- ${item}`).join('\n')}`);
    }
    if (relevantFiles.length > 0) {
      ctxLines.push(`Relevant Files:\n${relevantFiles.map((item) => `- ${item}`).join('\n')}`);
    }
    if (establishedFacts.length > 0) {
      ctxLines.push(`Established Facts:\n${establishedFacts.map((item) => `- ${item}`).join('\n')}`);
    }
    if (unresolvedQuestions.length > 0) {
      ctxLines.push(`Unresolved Questions:\n${unresolvedQuestions.map((item) => `- ${item}`).join('\n')}`);
    }
    sections.push(`CONTEXT & ARTIFACT REFS\n${ctxLines.join('\n')}`);
  }

  const acceptanceCriteria = cleanList(brief.acceptanceCriteria);
  if (acceptanceCriteria.length > 0) {
    sections.push(`ACCEPTANCE CRITERIA\n${acceptanceCriteria.map((item) => `- ${item}`).join('\n')}`);
  }

  const deliverables = cleanList(brief.deliverables);
  if (deliverables.length > 0) {
    sections.push(`DELIVERABLES\n${deliverables.map((item) => `- ${item}`).join('\n')}`);
  }

  const escalationConditions = cleanList(brief.escalationConditions);
  if (escalationConditions.length > 0) {
    sections.push(`ESCALATION CONDITIONS\n${escalationConditions.map((item) => `- ${item}`).join('\n')}`);
  }

  return sections.join('\n\n').trim();
}

/**
 * Validate a structured `TaskBrief` against raw prompt cloning, duplicate
 * same-role siblings, and overlapping Builder write scopes.
 */
export function validateTaskBrief(
  brief: TaskBrief,
  options: ValidateTaskBriefOptions,
): TaskBriefValidationResult {
  const issues: TaskBriefValidationIssue[] = [];
  const objective = String(brief.objective || '').trim();
  const siblings = Array.isArray(options.existingSiblings) ? options.existingSiblings : [];
  const isMultiTaskPlan = siblings.length > 0 || (options.totalDelegations ?? 0) > 1;

  if (!objective) {
    issues.push({
      code: 'empty_objective',
      severity: 'error',
      message: 'TaskBrief objective must not be empty.',
    });
  }

  if (objective && isMultiTaskPlan && isRawPromptClone(objective, options.rawUserRequest) && !hasRoleSpecificScoping(brief)) {
    const siblingAlsoClonesRaw = siblings.some((sibling) => isRawPromptClone(sibling.objective, options.rawUserRequest));
    issues.push({
      code: 'raw_prompt_clone',
      severity: siblingAlsoClonesRaw ? 'error' : 'warning',
      message: siblingAlsoClonesRaw
        ? 'Multiple delegated tasks copy the raw user prompt verbatim without role-specific scoping.'
        : 'Delegated task copies the raw user prompt without role-specific scope, deliverables, or acceptance criteria.',
    });
  }

  if (objective) {
    const duplicateSibling = siblings.find(
      (sibling) => sibling.role === brief.role && jaccardTokenSimilarity(objective, sibling.objective) >= 0.85,
    );
    if (duplicateSibling) {
      issues.push({
        code: 'duplicate_sibling_brief',
        severity: 'error',
        message: `TaskBrief duplicates an existing active ${brief.role} sibling brief (Jaccard similarity >= 0.85).`,
      });
    }
  }

  if (brief.role === 'builder') {
    const myAllowedPaths = cleanList(brief.scope?.allowedPaths);
    if (myAllowedPaths.length > 0) {
      const overlappingPair: [string, string] | null = (() => {
        for (const sibling of siblings) {
          if (sibling.role !== 'builder') continue;
          const siblingPaths = cleanList(sibling.allowedPaths);
          for (const mine of myAllowedPaths) {
            for (const theirs of siblingPaths) {
              if (scopePathsOverlap(mine, theirs)) return [mine, theirs];
            }
          }
        }
        return null;
      })();
      if (overlappingPair) {
        issues.push({
          code: 'overlapping_write_scope',
          severity: 'error',
          message: `Concurrent Builder allowedPaths overlap ("${overlappingPair[0]}" conflicts with "${overlappingPair[1]}").`,
        });
      }
    }
  }

  return {
    valid: !issues.some((issue) => issue.severity === 'error'),
    issues,
  };
}

export const TaskBriefCompiler = {
  compile: compileTaskBrief,
};

export const TaskBriefValidator = {
  validate: validateTaskBrief,
  jaccardTokenSimilarity,
  scopePathsOverlap,
};

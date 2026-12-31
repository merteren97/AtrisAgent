export const MAX_BATCH_STEPS = 12;
const MAX_SELECT_PATHS = 16;
const MAX_ARG_DEPTH = 32;
const MAX_EMBEDDED_STRING_BYTES = 512 * 1024;
const STEP_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const EXACT_STEP_REF_RE = /^\$steps\.([a-zA-Z0-9_-]{1,32})(?:\.([A-Za-z0-9_.-]+))?$/;
const EMBEDDED_STEP_REF_RE = /\{\{\$steps\.([a-zA-Z0-9_-]{1,32})(?:\.([A-Za-z0-9_.-]+))?\}\}/g;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_BATCH_TOOLS = new Set([
  'atris_batch',
  'atris_tool_call',
  'atris_tools_find',
  'heartbeat',
  'integration_list',
  'integration_call',
]);

export type McpBatchStep = {
  id?: string;
  tool: string;
  arguments?: Record<string, unknown>;
  select?: string[];
  omitResult?: boolean;
  onError?: 'stop' | 'continue';
};

export type McpBatchArgs = {
  steps: McpBatchStep[];
  parallel?: boolean;
};

export type McpBatchStepResult = {
  id: string;
  tool: string;
  ok: boolean;
  result?: unknown;
  omitted?: boolean;
  error?: string;
};

export type McpBatchResult = {
  ok: boolean;
  executed: number;
  succeeded: number;
  failed: number;
  results: McpBatchStepResult[];
};

export type McpBatchOptions = {
  maxSteps?: number;
};

type NormalizedStep = {
  id: string;
  tool: string;
  arguments: Record<string, unknown>;
  select?: string[];
  omitResult: boolean;
  onError: 'stop' | 'continue';
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validatePathSegments(rawPath: string): string[] {
  const segments = rawPath.split('.');
  for (const segment of segments) {
    if (!segment) {
      throw new Error(`Invalid empty path segment in "${rawPath}".`);
    }
    if (FORBIDDEN_KEYS.has(segment)) {
      throw new Error(`Forbidden path segment "${segment}" in "${rawPath}".`);
    }
  }
  return segments;
}

function readDotPathWithPresence(source: unknown, rawPath: string): { found: boolean; value: unknown } {
  const segments = validatePathSegments(rawPath);
  let current: unknown = source;
  for (const segment of segments) {
    if (current === null || current === undefined) return { found: false, value: undefined };
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return { found: false, value: undefined };
      const idx = Number(segment);
      if (idx < 0 || idx >= current.length) return { found: false, value: undefined };
      current = current[idx];
      continue;
    }
    if (typeof current === 'object') {
      if (!Object.prototype.hasOwnProperty.call(current, segment)) return { found: false, value: undefined };
      current = (current as Record<string, unknown>)[segment];
      continue;
    }
    return { found: false, value: undefined };
  }
  return { found: true, value: current };
}

function readDotPath(source: unknown, rawPath: string): unknown {
  return readDotPathWithPresence(source, rawPath).value;
}

function isArrayIndexSegment(segment: string): boolean {
  return /^\d+$/.test(segment) && Number(segment) <= 1024;
}

function defineOwnProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    throw new Error(`Forbidden property key "${key}".`);
  }
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function setDotPath(target: Record<string, unknown>, rawPath: string, value: unknown): void {
  const segments = validatePathSegments(rawPath);
  let cursor: Record<string, unknown> | unknown[] = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (seg === '__proto__' || seg === 'constructor' || seg === 'prototype') {
      throw new Error(`Forbidden path segment "${seg}" in "${rawPath}".`);
    }
    const nextIsIndex = isArrayIndexSegment(segments[i + 1]);
    if (Array.isArray(cursor)) {
      const idx = Number(seg);
      const existing = cursor[idx];
      if (nextIsIndex) {
        if (!Array.isArray(existing)) cursor[idx] = [];
      } else if (!isPlainObject(existing)) {
        cursor[idx] = {};
      }
      cursor = cursor[idx] as Record<string, unknown> | unknown[];
    } else {
      const existing = Object.prototype.hasOwnProperty.call(cursor, seg) ? cursor[seg] : undefined;
      if (nextIsIndex) {
        if (!Array.isArray(existing)) defineOwnProp(cursor, seg, []);
      } else if (!isPlainObject(existing)) {
        defineOwnProp(cursor, seg, {});
      }
      cursor = cursor[seg] as Record<string, unknown> | unknown[];
    }
  }
  const last = segments[segments.length - 1];
  if (last === '__proto__' || last === 'constructor' || last === 'prototype') {
    throw new Error(`Forbidden path segment "${last}" in "${rawPath}".`);
  }
  if (Array.isArray(cursor)) {
    cursor[Number(last)] = value;
  } else {
    defineOwnProp(cursor, last, value);
  }
}

function projectResult(raw: unknown, select: string[]): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const rawPath of select) {
    const { found, value } = readDotPathWithPresence(raw, rawPath);
    if (found) {
      setDotPath(projected, rawPath, value);
    }
  }
  return projected;
}

function containsStepRef(value: unknown, depth = 0): boolean {
  if (depth > MAX_ARG_DEPTH) {
    throw new Error(`Batch arguments exceed maximum nesting depth (${MAX_ARG_DEPTH}).`);
  }
  if (typeof value === 'string') {
    if (EXACT_STEP_REF_RE.test(value)) return true;
    EMBEDDED_STEP_REF_RE.lastIndex = 0;
    return EMBEDDED_STEP_REF_RE.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsStepRef(item, depth + 1));
  }
  if (isPlainObject(value)) {
    return Object.entries(value).some(([k, v]) => !FORBIDDEN_KEYS.has(k) && containsStepRef(v, depth + 1));
  }
  return false;
}

function resolveRefValue(stepOutputs: Map<string, unknown>, stepId: string, rawPath?: string): unknown {
  if (!stepOutputs.has(stepId)) {
    throw new Error(`Batch step reference "$steps.${stepId}" has no available output.`);
  }
  const base = stepOutputs.get(stepId);
  if (!rawPath) return base;
  return readDotPath(base, rawPath);
}

function resolveArguments(value: unknown, stepOutputs: Map<string, unknown>, depth = 0): unknown {
  if (depth > MAX_ARG_DEPTH) {
    throw new Error(`Batch arguments exceed maximum nesting depth (${MAX_ARG_DEPTH}).`);
  }
  if (typeof value === 'string') {
    const exactMatch = EXACT_STEP_REF_RE.exec(value);
    if (exactMatch) {
      return resolveRefValue(stepOutputs, exactMatch[1], exactMatch[2]);
    }
    EMBEDDED_STEP_REF_RE.lastIndex = 0;
    if (EMBEDDED_STEP_REF_RE.test(value)) {
      EMBEDDED_STEP_REF_RE.lastIndex = 0;
      let totalBytes = Buffer.byteLength(value, 'utf8');
      return value.replace(EMBEDDED_STEP_REF_RE, (full, stepId: string, rawPath?: string) => {
        const resolved = resolveRefValue(stepOutputs, stepId, rawPath);
        const replacement = resolved === null || resolved === undefined
          ? ''
          : typeof resolved === 'object'
            ? JSON.stringify(resolved)
            : String(resolved);
        totalBytes += Buffer.byteLength(replacement, 'utf8') - Buffer.byteLength(full, 'utf8');
        if (totalBytes > MAX_EMBEDDED_STRING_BYTES) {
          throw new Error(`Batch template expansion exceeds maximum string size (${MAX_EMBEDDED_STRING_BYTES} bytes).`);
        }
        return replacement;
      });
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveArguments(item, stepOutputs, depth + 1));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) {
        throw new Error(`Forbidden argument key "${k}".`);
      }
      out[k] = resolveArguments(v, stepOutputs, depth + 1);
    }
    return out;
  }
  return value;
}

function normalizeSteps(args: unknown, maxSteps: number): { steps: NormalizedStep[]; parallel: boolean } {
  if (!isPlainObject(args)) {
    throw new Error('atris_batch arguments must be an object.');
  }
  const rawSteps = args.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new Error('atris_batch requires a non-empty "steps" array.');
  }
  if (rawSteps.length > maxSteps) {
    throw new Error(`atris_batch supports at most ${maxSteps} steps per call.`);
  }
  const parallel = args.parallel === true;
  const seenIds = new Set<string>();
  const steps: NormalizedStep[] = rawSteps.map((raw, index) => {
    if (!isPlainObject(raw)) {
      throw new Error(`Batch step at index ${index} must be an object.`);
    }
    if (typeof raw.tool !== 'string' || !raw.tool.trim()) {
      throw new Error(`Batch step at index ${index} requires a non-empty "tool" string.`);
    }
    const tool = raw.tool.trim();
    if (FORBIDDEN_BATCH_TOOLS.has(tool)) {
      throw new Error(`Tool "${tool}" is not allowed inside atris_batch.`);
    }
    const id = raw.id === undefined ? `s${index + 1}` : raw.id;
    if (typeof id !== 'string' || !STEP_ID_RE.test(id)) {
      throw new Error(`Batch step ID "${String(id)}" must match ${STEP_ID_RE}.`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate batch step ID "${id}".`);
    }
    seenIds.add(id);

    let stepArgs: Record<string, unknown> = {};
    if (raw.arguments !== undefined && raw.arguments !== null) {
      if (!isPlainObject(raw.arguments)) {
        throw new Error(`Batch step "${id}" arguments must be a plain object.`);
      }
      stepArgs = raw.arguments;
    }

    if (parallel && containsStepRef(stepArgs)) {
      throw new Error(`Batch step "${id}" cannot use $steps references when parallel is true.`);
    }

    let select: string[] | undefined;
    if (raw.select !== undefined) {
      if (!Array.isArray(raw.select) || raw.select.length > MAX_SELECT_PATHS) {
        throw new Error(`Batch step "${id}" select must be an array of at most ${MAX_SELECT_PATHS} paths.`);
      }
      select = raw.select.map((entry) => {
        if (typeof entry !== 'string' || !entry.trim()) {
          throw new Error(`Batch step "${id}" select entries must be non-empty strings.`);
        }
        const trimmed = entry.trim();
        validatePathSegments(trimmed);
        return trimmed;
      });
    }

    const onError = raw.onError === 'continue' ? 'continue' : 'stop';
    return {
      id,
      tool,
      arguments: stepArgs,
      select,
      omitResult: raw.omitResult === true,
      onError,
    };
  });

  return { steps, parallel };
}

function formatSuccess(step: NormalizedStep, rawResult: unknown): McpBatchStepResult {
  if (step.omitResult) {
    return { id: step.id, tool: step.tool, ok: true, omitted: true };
  }
  const result = step.select ? projectResult(rawResult, step.select) : rawResult;
  return { id: step.id, tool: step.tool, ok: true, result };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error || 'Step failed.');
}

export async function executeMcpBatch(
  args: McpBatchArgs | Record<string, unknown>,
  executor: (tool: string, stepArgs: Record<string, unknown>) => Promise<unknown>,
  options?: McpBatchOptions,
): Promise<McpBatchResult> {
  const maxSteps = options?.maxSteps ?? MAX_BATCH_STEPS;
  const { steps, parallel } = normalizeSteps(args, maxSteps);

  if (parallel) {
    const results = await Promise.all(
      steps.map(async (step): Promise<McpBatchStepResult> => {
        try {
          const resolvedArgs = resolveArguments(step.arguments, new Map()) as Record<string, unknown>;
          const rawResult = await executor(step.tool, resolvedArgs);
          return formatSuccess(step, rawResult);
        } catch (error) {
          return { id: step.id, tool: step.tool, ok: false, error: errorMessage(error) };
        }
      }),
    );
    const succeeded = results.filter((entry) => entry.ok).length;
    const failed = results.length - succeeded;
    return {
      ok: failed === 0,
      executed: results.length,
      succeeded,
      failed,
      results,
    };
  }

  const stepOutputs = new Map<string, unknown>();
  const results: McpBatchStepResult[] = [];
  let succeeded = 0;
  let failed = 0;

  for (const step of steps) {
    try {
      const resolvedArgs = resolveArguments(step.arguments, stepOutputs) as Record<string, unknown>;
      const rawResult = await executor(step.tool, resolvedArgs);
      stepOutputs.set(step.id, rawResult);
      results.push(formatSuccess(step, rawResult));
      succeeded += 1;
    } catch (error) {
      results.push({ id: step.id, tool: step.tool, ok: false, error: errorMessage(error) });
      failed += 1;
      if (step.onError !== 'continue') {
        break;
      }
    }
  }

  return {
    ok: failed === 0 && results.length === steps.length,
    executed: results.length,
    succeeded,
    failed,
    results,
  };
}

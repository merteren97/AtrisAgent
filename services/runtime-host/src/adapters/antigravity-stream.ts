import { redactSecrets } from '../runtime-utils';

export interface AntigravitySubagentInfo {
  conversationId?: string;
  role?: string;
  typeName?: string;
  model?: string;
  state?: string;
}

export interface AntigravityFieldViolation {
  field?: string;
  description?: string;
}

export interface AntigravityErrorDiagnostics {
  code?: string | number;
  status?: string;
  message?: string;
  reason?: string;
  domain?: string;
  fieldViolations: AntigravityFieldViolation[];
  isInvalidArgument: boolean;
  isUnityMcpToolError: boolean;
  toolName?: string;
}

export type AntigravityParsedEvent =
  | { kind: 'init'; conversationId?: string; transcriptPath?: string; raw: Record<string, any> }
  | {
      kind: 'step';
      stepIndex?: number;
      stepType: string;
      content: string;
      contentIsDelta?: boolean;
      thinking?: string;
      toolName?: string;
      args?: Record<string, unknown>;
      output?: string;
      error?: string;
      errorDiagnostics?: AntigravityErrorDiagnostics;
      state?: string;
      subagent?: AntigravitySubagentInfo;
      raw: Record<string, any>;
    }
  | {
      kind: 'result';
      success: boolean;
      content: string;
      error?: string;
      status?: string;
      errorCode?: string | number;
      errorStatus?: string;
      errorDiagnostics?: AntigravityErrorDiagnostics;
      finishedReason?: string;
      conversationId?: string;
      transcriptPath?: string;
      raw: Record<string, any>;
    }
  | { kind: 'unknown'; eventName?: string; raw: Record<string, any> }
  | { kind: 'malformed'; rawLine: string };

function stringValue(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function rawStringValue(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return '';
}

function structuredErrorFallback(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      if (typeof rec.message === 'string' && rec.message.trim()) return rec.message;
      const parts: string[] = [];
      if (typeof rec.status === 'string' && rec.status.trim()) parts.push(rec.status.trim());
      if (rec.code !== undefined && rec.code !== null && String(rec.code).trim()) parts.push(`code=${String(rec.code).trim()}`);
      if (parts.length > 0) return parts.join(' ');
    }
  }
  return '';
}

function numberValue(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function recordValue(value: unknown): Record<string, any> {
  const unwrapped = typeof value === 'string' ? unwrapAntigravityArg(value) : value;
  return unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)
    ? unwrapped as Record<string, any>
    : {};
}

function parseOutputRecord(rawOutput: string | undefined): Record<string, any> {
  if (!rawOutput) return {};
  const stripped = rawOutput.replace(/^(?:(?:Created At|Completed At):\s*[^\r\n]*\r?\n)+/i, '').trim();
  if (!stripped) return {};
  const direct = recordValue(stripped);
  if (Object.keys(direct).length > 0) return direct;
  const braceStart = stripped.indexOf('{');
  if (braceStart > 0) {
    return recordValue(stripped.slice(braceStart));
  }
  return {};
}

function nonEmptyRecord(...values: unknown[]): Record<string, any> {
  for (const value of values) {
    const record = recordValue(value);
    if (Object.keys(record).length > 0) return record;
  }
  return {};
}

export function unwrapAntigravityArg(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

export function unwrapAntigravityArgsRecord(record: Record<string, any>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    result[key] = unwrapAntigravityArg(value);
  }
  return result;
}

const MAX_FIELD_VIOLATIONS = 6;
const MAX_DIAGNOSTIC_FIELD_CHARS = 240;
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 500;
const MAX_DIAGNOSTIC_TOTAL_CHARS = 1_200;
const SENSITIVE_FIELD_RE = /(?:^|[._[\]/-])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret|token|credential|credentials|authorization|cookie|set-cookie|x-api-key|bearer)(?:$|[._[\]/-])/i;
const UNITY_MCP_TOOL_NAME_RE = /^(?:mcp(?:__|[_:/.-])?unity|unity(?:__|[_:/.-])?mcp)(?:$|[a-z0-9_:/.-]*)/i;
const UNITY_MCP_ERROR_TEXT_RE = /\b(?:unity[_ -]?mcp|mcp[_:/.-]+unity|server\s+["']?unity["']?)\b/i;

function truncateDiagnostic(value: string, maxChars: number): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 3))}...`;
}

function sanitizeDiagnosticText(value: string, maxChars = MAX_DIAGNOSTIC_MESSAGE_CHARS): string {
  const redacted = redactSecrets(value)
    .replace(/("(?:apiKey|accessToken|refreshToken|clientSecret|privateKey|credential|credentials|cookie|set-cookie|x-api-key|id_token|idToken)"\s*:\s*")([^"]*)(")/gi, '$1[REDACTED]$3')
    .replace(/(\b(?:cookie|set-cookie|credential|credentials|id[_-]?token)\s*[:=]\s*)[^\s,"'{}]+/gi, '$1[REDACTED]');
  return truncateDiagnostic(redacted, maxChars);
}

export function isUnityMcpToolName(toolName: string | undefined): boolean {
  if (!toolName) return false;
  return UNITY_MCP_TOOL_NAME_RE.test(toolName.trim());
}

function isInvalidArgumentCodeOrStatus(code: string | number | undefined, status: string | undefined, message: string | undefined): boolean {
  if (code === 400 || String(code ?? '').trim() === '400') return true;
  if (typeof code === 'string' && /^INVALID_ARGUMENT$/i.test(code.trim())) return true;
  if (typeof status === 'string' && /^(?:INVALID_ARGUMENT|400|BAD_REQUEST)$/i.test(status.trim())) return true;
  if (typeof message === 'string' && /\b(?:INVALID_ARGUMENT|HTTP\s+400|status(?:\s+code)?\s*[:=]?\s*400|error\s+400)\b/i.test(message)) return true;
  return false;
}

function collectFieldViolations(candidate: unknown, out: AntigravityFieldViolation[], seen: Set<string>): void {
  if (!Array.isArray(candidate)) return;
  for (const entry of candidate) {
    if (out.length >= MAX_FIELD_VIOLATIONS) return;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawField = typeof rec.field === 'string' ? rec.field.trim() : '';
    const field = rawField ? sanitizeDiagnosticText(rawField, MAX_DIAGNOSTIC_FIELD_CHARS) : undefined;
    const rawDescription = typeof rec.description === 'string'
      ? rec.description.trim()
      : typeof rec.message === 'string'
        ? rec.message.trim()
        : '';
    const description = rawDescription
      ? (field && SENSITIVE_FIELD_RE.test(field) ? '[REDACTED]' : sanitizeDiagnosticText(rawDescription, MAX_DIAGNOSTIC_FIELD_CHARS))
      : undefined;
    if (!field && !description) continue;
    const key = `${field || ''}|${description || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...(field ? { field } : {}),
      ...(description ? { description } : {}),
    });
  }
}

function parseMaybeJsonRecord(value: unknown): Record<string, any> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, any>;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, any>;
      } catch {
        // Ignore non-JSON string errors.
      }
    }
    const braceStart = trimmed.indexOf('{');
    const braceEnd = trimmed.lastIndexOf('}');
    if (braceStart >= 0 && braceEnd > braceStart) {
      try {
        const parsed = JSON.parse(trimmed.slice(braceStart, braceEnd + 1));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, any>;
      } catch {
        // Ignore embedded non-JSON braces.
      }
    }
  }
  return {};
}

function codeValue(...values: unknown[]): string | number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed && trimmed.length <= 64 && /^[A-Za-z0-9_.:-]+$/.test(trimmed)) return trimmed;
    }
  }
  return undefined;
}

function extractStructuredErrorDiagnostics(
  sources: unknown[],
  options: { toolName?: string; fallbackMessage?: string } = {},
): AntigravityErrorDiagnostics | undefined {
  const expanded: Record<string, any>[] = [];
  const pushSource = (value: unknown, depth = 0): void => {
    if (depth > 3 || value === null || value === undefined) return;
    const rec = parseMaybeJsonRecord(value);
    if (Object.keys(rec).length === 0) return;
    expanded.push(rec);
    if (rec.error !== undefined) pushSource(rec.error, depth + 1);
    if (rec.result !== undefined) pushSource(rec.result, depth + 1);
  };
  for (const source of sources) pushSource(source);

  let code: string | number | undefined;
  let status: string | undefined;
  let message: string | undefined;
  let reason: string | undefined;
  let domain: string | undefined;
  const fieldViolations: AntigravityFieldViolation[] = [];
  const seenViolations = new Set<string>();

  for (const rec of expanded) {
    if (code === undefined) code = codeValue(rec.code, rec.error_code, rec.errorCode, rec.http_status, rec.httpStatus);
    if (!status) {
      const candidateStatus = stringValue(rec.status, rec.error_status, rec.errorStatus);
      if (candidateStatus && candidateStatus.length <= 64 && /^[A-Za-z0-9_.:-]+$/.test(candidateStatus)) {
        status = candidateStatus;
      }
    }
    if (!message) {
      const candidateMessage = typeof rec.message === 'string' && rec.message.trim()
        ? rec.message
        : typeof rec.error_message === 'string' && rec.error_message.trim()
          ? rec.error_message
          : undefined;
      if (candidateMessage) message = sanitizeDiagnosticText(candidateMessage);
    }
    collectFieldViolations(rec.fieldViolations, fieldViolations, seenViolations);
    collectFieldViolations(rec.field_violations, fieldViolations, seenViolations);
    if (Array.isArray(rec.details)) {
      for (const detail of rec.details) {
        if (!detail || typeof detail !== 'object' || Array.isArray(detail)) continue;
        const d = detail as Record<string, unknown>;
        collectFieldViolations(d.fieldViolations, fieldViolations, seenViolations);
        collectFieldViolations(d.field_violations, fieldViolations, seenViolations);
        if (!reason && typeof d.reason === 'string' && d.reason.trim() && /^[A-Za-z0-9_.:-]+$/.test(d.reason.trim())) {
          reason = d.reason.trim().slice(0, 80);
        }
        if (!domain && typeof d.domain === 'string' && d.domain.trim() && /^[A-Za-z0-9_.:-]+$/.test(d.domain.trim())) {
          domain = d.domain.trim().slice(0, 120);
        }
      }
    }
  }

  const rawFallback = options.fallbackMessage?.trim() ? sanitizeDiagnosticText(options.fallbackMessage) : undefined;
  const effectiveMessage = message || rawFallback;
  const toolName = options.toolName?.trim() || undefined;
  const isInvalidArgument = isInvalidArgumentCodeOrStatus(code, status, effectiveMessage);
  const isUnityMcpToolError = isUnityMcpToolName(toolName)
    || Boolean(effectiveMessage && UNITY_MCP_ERROR_TEXT_RE.test(effectiveMessage))
    || fieldViolations.some((v) => Boolean(v.field && UNITY_MCP_ERROR_TEXT_RE.test(v.field)));

  if (!isInvalidArgument && fieldViolations.length === 0 && !reason && !domain && !isUnityMcpToolError && code === undefined) {
    return undefined;
  }

  return {
    ...(code !== undefined ? { code } : {}),
    ...(status ? { status } : {}),
    ...(effectiveMessage ? { message: effectiveMessage } : {}),
    ...(reason ? { reason } : {}),
    ...(domain ? { domain } : {}),
    fieldViolations,
    isInvalidArgument,
    isUnityMcpToolError,
    ...(toolName ? { toolName } : {}),
  };
}

export function formatAntigravityErrorDiagnostics(diag: AntigravityErrorDiagnostics): string {
  const headerParts: string[] = [];
  if (diag.isUnityMcpToolError) {
    headerParts.push(diag.toolName ? `[Unity MCP tool error: ${sanitizeDiagnosticText(diag.toolName, 80)}]` : '[Unity MCP tool error]');
  }
  if (diag.status && diag.code !== undefined && String(diag.code) !== diag.status) {
    headerParts.push(`${diag.status} (${diag.code})`);
  } else if (diag.status) {
    headerParts.push(diag.status);
  } else if (diag.code !== undefined) {
    headerParts.push(`code ${diag.code}`);
  } else if (diag.isInvalidArgument) {
    headerParts.push('INVALID_ARGUMENT');
  }

  const segments: string[] = [];
  const prefix = headerParts.join(' ');
  if (prefix && diag.message) {
    const msgAlreadyHasCode = (diag.status ? diag.message.toUpperCase().includes(diag.status.toUpperCase()) : false)
      && (diag.code !== undefined ? diag.message.includes(String(diag.code)) : true);
    segments.push(msgAlreadyHasCode && !diag.isUnityMcpToolError ? diag.message : `${prefix}: ${diag.message}`);
  } else if (prefix) {
    segments.push(prefix);
  } else if (diag.message) {
    segments.push(diag.message);
  }

  if (diag.reason || diag.domain) {
    const info = [diag.reason ? `reason=${diag.reason}` : '', diag.domain ? `domain=${diag.domain}` : ''].filter(Boolean).join(', ');
    if (info) segments.push(info);
  }
  if (diag.fieldViolations.length > 0) {
    const formattedViolations = diag.fieldViolations.map((v) => {
      if (v.field && v.description) return `${v.field}: ${v.description}`;
      return v.field || v.description || '';
    }).filter(Boolean);
    if (formattedViolations.length > 0) {
      segments.push(`fieldViolations: ${formattedViolations.join('; ')}`);
    }
  }

  return truncateDiagnostic(segments.join(' | '), MAX_DIAGNOSTIC_TOTAL_CHARS);
}

export function extractAntigravityStderrDiagnostics(stderr: string): AntigravityErrorDiagnostics | undefined {
  if (!stderr || !stderr.trim()) return undefined;
  const trimmed = stderr.trim();
  const candidates: unknown[] = [];

  for (const line of trimmed.split(/\r?\n/)) {
    const lineTrimmed = line.trim();
    if (!lineTrimmed) continue;
    const braceStart = lineTrimmed.indexOf('{');
    const braceEnd = lineTrimmed.lastIndexOf('}');
    if (braceStart >= 0 && braceEnd > braceStart) {
      try {
        const parsed = JSON.parse(lineTrimmed.slice(braceStart, braceEnd + 1));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          candidates.push(parsed);
        }
      } catch {
        // Not a JSON line.
      }
    }
  }

  // Also try extracting a multi-line JSON object from stderr if present.
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        candidates.push(parsed);
      }
    } catch {
      // Not a valid JSON block.
    }
  }

  if (candidates.length > 0) {
    const structured = extractStructuredErrorDiagnostics(candidates);
    if (structured && (structured.isInvalidArgument || structured.fieldViolations.length > 0 || structured.isUnityMcpToolError || structured.reason || structured.domain)) {
      return structured;
    }
  }

  // Fall back to plain-text structured INVALID_ARGUMENT/400 or Unity MCP error markers.
  const hasInvalidArg = /\b(?:INVALID_ARGUMENT|HTTP\s+400|status(?:\s+code)?\s*[:=]?\s*400)\b/i.test(trimmed);
  const hasUnityMcp = UNITY_MCP_ERROR_TEXT_RE.test(trimmed);
  const fieldViolations: AntigravityFieldViolation[] = [];
  const seen = new Set<string>();
  const violationRe = /field\s*[:=]\s*["']?([^"',;\r\n]+)["']?\s*[,;]\s*description\s*[:=]\s*["']?([^"'\r\n]+)["']?/gi;
  let match: RegExpExecArray | null;
  while ((match = violationRe.exec(trimmed)) !== null && fieldViolations.length < MAX_FIELD_VIOLATIONS) {
    const field = sanitizeDiagnosticText(match[1], MAX_DIAGNOSTIC_FIELD_CHARS);
    const description = SENSITIVE_FIELD_RE.test(field) ? '[REDACTED]' : sanitizeDiagnosticText(match[2], MAX_DIAGNOSTIC_FIELD_CHARS);
    const key = `${field}|${description}`;
    if (!seen.has(key)) {
      seen.add(key);
      fieldViolations.push({ field, description });
    }
  }

  if (!hasInvalidArg && !hasUnityMcp && fieldViolations.length === 0) return undefined;

  const firstRelevantLine = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /\b(?:INVALID_ARGUMENT|400|unity[_ -]?mcp|mcp[_:/.-]+unity|fieldViolations)\b/i.test(l));

  return {
    ...(hasInvalidArg ? { code: 400, status: 'INVALID_ARGUMENT' } : {}),
    ...(firstRelevantLine ? { message: sanitizeDiagnosticText(firstRelevantLine) } : {}),
    fieldViolations,
    isInvalidArgument: hasInvalidArg,
    isUnityMcpToolError: hasUnityMcp,
  };
}

export function parseAntigravityStreamLine(line: string): AntigravityParsedEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: 'malformed', rawLine: line };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'malformed', rawLine: line };
  const envelope = parsed as Record<string, any>;

  const eventName = stringValue(envelope.event, envelope.type);
  if (eventName === 'init') {
    const init = recordValue(envelope.init);
    const transcriptPath = stringValue(envelope.transcript_path, init.transcript_path) || undefined;
    return {
      kind: 'init',
      conversationId: stringValue(envelope.conversation_id, envelope.session_id, init.conversation_id, init.session_id) || undefined,
      ...(transcriptPath ? { transcriptPath } : {}),
      raw: envelope,
    };
  }

  if (eventName === 'step_update') {
    const step = nonEmptyRecord(envelope.step_update, envelope);
    const nestedStep = recordValue(step.step);
    const toolInfo = recordValue(step.tool_info);
    const nestedToolInfo = recordValue(nestedStep.tool_info);
    const stepIndex = numberValue(step.step_index, nestedStep.step_index, envelope.step_index);
    const stepType = stringValue(step.step_type, nestedStep.type) || 'progress';
    const deltaContent = rawStringValue(step.text_delta, nestedStep.text_delta);
    const snapshotContent = stringValue(
      step.text,
      step.message,
      step.summary,
      nestedStep.text,
      nestedStep.summary,
    );
    const content = deltaContent || snapshotContent;
    const contentIsDelta = Boolean(deltaContent);
    const thinking = (
      rawStringValue(
        step.thinking_delta,
        step.thought_delta,
        nestedStep.thinking_delta,
        nestedStep.thought_delta,
      )
      || stringValue(
        step.thinking,
        step.thought,
        nestedStep.thinking,
        nestedStep.thought,
      )
    ) || undefined;
    const toolName = stringValue(
      step.tool_name,
      toolInfo.name,
      toolInfo.tool_name,
      nestedStep.tool_name,
      nestedStep.name,
      nestedToolInfo.name,
      nestedToolInfo.tool_name,
    ) || undefined;
    const rawArgs = nonEmptyRecord(
      step.args,
      step.input,
      toolInfo.args,
      toolInfo.input,
      nestedStep.args,
      nestedStep.input,
      nestedToolInfo.args,
      nestedToolInfo.input,
    );
    const args = unwrapAntigravityArgsRecord(rawArgs);
    const output = stringValue(
      step.output,
      step.result,
      toolInfo.output,
      toolInfo.result,
      nestedStep.output,
      nestedStep.result,
    ) || undefined;
    const rawError = stringValue(
      step.error?.message,
      step.error,
      toolInfo.error?.message,
      toolInfo.error,
      nestedStep.error?.message,
      nestedStep.error,
    ) || undefined;
    const errorDiagnostics = (
      step.error !== undefined
      || toolInfo.error !== undefined
      || nestedStep.error !== undefined
      || (rawError !== undefined)
    )
      ? extractStructuredErrorDiagnostics(
          [step.error, toolInfo.error, nestedStep.error, step, toolInfo, nestedStep],
          { toolName, fallbackMessage: rawError },
        )
      : undefined;
    const shouldFormatStepError = Boolean(
      errorDiagnostics && (
        errorDiagnostics.isInvalidArgument
        || errorDiagnostics.fieldViolations.length > 0
        || errorDiagnostics.reason
        || errorDiagnostics.domain
        || errorDiagnostics.isUnityMcpToolError
      ),
    );
    const error = shouldFormatStepError && errorDiagnostics
      ? formatAntigravityErrorDiagnostics(errorDiagnostics)
      : rawError;
    const subagentInfo = nonEmptyRecord(
      step.subagent_info,
      nestedStep.subagent_info,
      toolInfo.subagent_info,
      nestedToolInfo.subagent_info,
    );
    const isSwarmAdd = toolName === 'swarm' && stringValue(args.action).toLowerCase() === 'add';
    const outputJson = (toolName === 'invoke_subagent' || isSwarmAdd) ? parseOutputRecord(output) : {};
    let subagent: AntigravitySubagentInfo | undefined;
    if (Object.keys(subagentInfo).length > 0 || toolName === 'invoke_subagent' || isSwarmAdd) {
      const conversationId = stringValue(
        subagentInfo.conversation_id,
        subagentInfo.conversationId,
        outputJson.conversation_id,
        outputJson.conversationId,
        args.conversationId,
        args.conversation_id,
      ) || undefined;
      const role = stringValue(
        subagentInfo.role,
        args.Role,
        args.role,
        isSwarmAdd ? stringValue(outputJson.name, args.name) : '',
      ) || undefined;
      const typeName = stringValue(
        subagentInfo.type_name,
        subagentInfo.typeName,
        args.TypeName,
        args.typeName,
        isSwarmAdd ? 'swarm' : '',
      ) || undefined;
      const model = stringValue(
        subagentInfo.model,
        outputJson.model_display_name,
        outputJson.model,
        args.Model,
        args.model,
        toolName === 'invoke_subagent' ? 'inherit' : '',
      ) || undefined;
      const subagentState = stringValue(subagentInfo.state, subagentInfo.status, outputJson.status) || undefined;
      subagent = {
        ...(conversationId ? { conversationId } : {}),
        ...(role ? { role } : {}),
        ...(typeName ? { typeName } : {}),
        ...(model ? { model } : {}),
        ...(subagentState ? { state: subagentState } : {}),
      };
    }
    return {
      kind: 'step',
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      stepType,
      content,
      ...(contentIsDelta ? { contentIsDelta: true } : {}),
      ...(thinking ? { thinking } : {}),
      toolName,
      args,
      ...(output ? { output } : {}),
      ...(error ? { error } : {}),
      ...(errorDiagnostics ? { errorDiagnostics } : {}),
      state: stringValue(step.state, nestedStep.state) || undefined,
      ...(subagent ? { subagent } : {}),
      raw: envelope,
    };
  }

  if (eventName === 'result') {
    const result = nonEmptyRecord(envelope.result, envelope);
    const status = stringValue(result.status, envelope.status);
    const rawError = structuredErrorFallback(result.error, envelope.error);
    const booleanSuccess = typeof result.success === 'boolean'
      ? result.success
      : typeof envelope.success === 'boolean' ? envelope.success : undefined;
    const explicitFailure = /(?:^|[^a-z])(?:timeout|timed_out|abort|aborted|interrupt|interrupted|max[_-]?turns|incomplete|partial|fail|failed|failure|err|error|cancel|canceled|cancelled|denied|rejected|refused|blocked|stopped|rate_limited|quota_exceeded)(?:$|[^a-z])/i.test(status);
    const explicitSuccess = /^(?:ok|success|succeeded|completed|complete|done|finished)$/i.test(status);
    const success = explicitFailure
      ? false
      : (booleanSuccess ?? (explicitSuccess ? true : (rawError ? false : undefined)));
    if (success === undefined) return { kind: 'malformed', rawLine: line };
    const errorDiagnostics = !success
      ? extractStructuredErrorDiagnostics(
          [result.error, envelope.error, result, envelope],
          { fallbackMessage: rawError || undefined },
        )
      : undefined;
    const shouldFormatResultError = Boolean(
      errorDiagnostics && (
        errorDiagnostics.isInvalidArgument
        || errorDiagnostics.fieldViolations.length > 0
        || errorDiagnostics.reason
        || errorDiagnostics.domain
        || errorDiagnostics.isUnityMcpToolError
      ),
    );
    const error = shouldFormatResultError && errorDiagnostics
      ? formatAntigravityErrorDiagnostics(errorDiagnostics)
      : (rawError || undefined);
    const finishedReason = stringValue(result.finished_reason, result.finish_reason, envelope.finished_reason, envelope.finish_reason) || undefined;
    const conversationId = stringValue(result.conversation_id, result.session_id, envelope.conversation_id, envelope.session_id) || undefined;
    const transcriptPath = stringValue(result.transcript_path, envelope.transcript_path) || undefined;
    return {
      kind: 'result',
      success,
      content: stringValue(result.response, result.text, result.output, typeof result.result === 'string' ? result.result : undefined),
      error,
      status: status || undefined,
      ...(errorDiagnostics?.code !== undefined ? { errorCode: errorDiagnostics.code } : {}),
      ...(errorDiagnostics?.status ? { errorStatus: errorDiagnostics.status } : {}),
      ...(errorDiagnostics ? { errorDiagnostics } : {}),
      ...(finishedReason ? { finishedReason } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(transcriptPath ? { transcriptPath } : {}),
      raw: envelope,
    };
  }

  if (eventName === 'error') {
    const errorRecord = nonEmptyRecord(envelope.error, envelope);
    const rawError = stringValue(envelope.error?.message, envelope.error, envelope.message);
    const status = stringValue(errorRecord.status, envelope.status) || 'ERROR';
    const errorDiagnostics = extractStructuredErrorDiagnostics(
      [envelope.error, errorRecord, envelope],
      { fallbackMessage: rawError || undefined },
    );
    const shouldFormatError = Boolean(
      errorDiagnostics && (
        errorDiagnostics.isInvalidArgument
        || errorDiagnostics.fieldViolations.length > 0
        || errorDiagnostics.reason
        || errorDiagnostics.domain
        || errorDiagnostics.isUnityMcpToolError
        || errorDiagnostics.code !== undefined
      ),
    );
    const error = shouldFormatError && errorDiagnostics
      ? formatAntigravityErrorDiagnostics(errorDiagnostics)
      : (rawError ? sanitizeDiagnosticText(rawError) : 'Antigravity stream error');
    const conversationId = stringValue(envelope.conversation_id, envelope.session_id, errorRecord.conversation_id, errorRecord.session_id) || undefined;
    return {
      kind: 'result',
      success: false,
      content: '',
      error,
      status,
      ...(errorDiagnostics?.code !== undefined ? { errorCode: errorDiagnostics.code } : {}),
      ...(errorDiagnostics?.status ? { errorStatus: errorDiagnostics.status } : {}),
      ...(errorDiagnostics ? { errorDiagnostics } : {}),
      ...(conversationId ? { conversationId } : {}),
      raw: envelope,
    };
  }

  return { kind: 'unknown', eventName: eventName || undefined, raw: envelope };
}

export type MobileCapability =
  | 'chatSnapshot'
  | 'steer'
  | 'swarm'
  | 'changes'
  | 'missionGraph'
  | 'planningBoard'
  | 'planChat'
  | 'planHandoff'
  | 'createConversation'
  | 'markdownPreview'
  | 'thread.activity.v1'
  | 'workers.summary.v1'
  | 'permissions.effective.v1'
  | 'workers.approval.v1';

export const MOBILE_V1_CAPABILITIES = [
  'thread.activity.v1',
  'workers.summary.v1',
  'permissions.effective.v1',
  'workers.approval.v1',
] as const satisfies readonly MobileCapability[];

export function hasMobileCapability(
  capabilities: readonly string[] | undefined | null,
  capability: MobileCapability,
): boolean {
  return Array.isArray(capabilities) && capabilities.includes(capability);
}

export type MobilePublicActivityKindV1 =
  | 'read'
  | 'search'
  | 'edit'
  | 'command'
  | 'plan'
  | 'subagent'
  | 'coordination'
  | 'mcp'
  | 'artifact'
  | 'turn'
  | 'approval'
  | 'other';

export interface MobilePublicActivityItemV1 {
  id: string;
  turnId?: string;
  sequence: number;
  kind: MobilePublicActivityKindV1;
  labelKey: string;
  labelParams?: Record<string, string | number>;
  target?: string;
  status: 'running' | 'completed' | 'failed' | 'pending';
  startedAt?: string;
  completedAt?: string;
  publicDetail?: string;
}

export interface MobileThreadActivityV1 {
  scope: 'manual' | 'mission';
  targetId: string;
  items: MobilePublicActivityItemV1[];
  truncated?: boolean;
}

export interface MobileWorkerSummaryV1 {
  id: string;
  name: string;
  role: string;
  runtimeType: string;
  modelDisplayName: string;
  origin: 'native' | 'managed';
  authority: 'observed' | 'controlled';
  status: 'idle' | 'working' | 'waiting' | 'stopped' | 'killed' | 'error' | 'done';
  isolation?: 'shared' | 'worktree' | 'inherit' | 'share' | 'branch' | 'external-sandbox';
  outcome?: string;
  cleanedUp?: boolean;
  error?: string;
}

export interface MobileWorkersSummaryV1 {
  scope: 'manual' | 'mission';
  targetId: string;
  workers: MobileWorkerSummaryV1[];
  truncated?: boolean;
}

export interface MobileEffectivePermissionV1 {
  scopeKey: string;
  runtimeType: string;
  requestedMode: 'read_only' | 'supervised' | 'auto_safe' | 'full_access';
  effectiveMode: 'read_only' | 'supervised' | 'auto_safe' | 'full_access';
  enforcement: 'verified' | 'limited' | 'unsupported';
  files: 'read-only' | 'workspace-write' | 'unrestricted';
  commands: 'disabled' | 'restricted' | 'provider-managed';
  approvals: 'user' | 'provider' | 'atris' | 'none';
  remoteApproval: boolean;
  limitations: string[];
}

export interface MobileWorkerApprovalBindingV1 {
  approvalId: string;
  workspaceId: string;
  parentAgentId: string;
  workerRunId?: string;
  workerId?: string;
  attemptId: string;
  providerSessionId?: string;
  providerApprovalId?: string;
  policyRevision: number;
  operationFingerprint?: string;
  expiresAt: string;
}

export interface MobileWorkerApprovalV1 {
  approvalId: string;
  workerId: string;
  workerName: string;
  runtimeType: string;
  workspaceId: string;
  parentAgentId: string;
  attemptId: string;
  providerSessionId?: string;
  providerApprovalId?: string;
  operationFingerprint?: string;
  policyRevision: number;
  approvalType: string;
  toolName?: string;
  summary: string;
  requestedAt: string;
  expiresAt: string;
}

export interface MobileWorkerApprovalsV1 {
  parentAgentId: string;
  approvals: MobileWorkerApprovalV1[];
}

export interface MobileWorkerApprovalDecisionResultV1 {
  ok: boolean;
  approvalId: string;
  decision: 'approved' | 'rejected';
}

export interface MobileToolItem {
  id: string;
  name: string;
  status: 'running' | 'completed' | 'error' | 'pending';
  summary?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface MobileQuestionOption {
  id?: string;
  label: string;
  description?: string;
}

export interface MobileQuestion {
  id: string;
  prompt: string;
  options?: MobileQuestionOption[];
  multiSelect?: boolean;
  answered?: boolean;
  answer?: string | string[];
}

export interface MobileInboxItem {
  id: string;
  kind: 'approval' | 'question' | 'notification';
  title: string;
  detail?: string;
  agentId?: string;
  conversationId?: string;
  createdAt?: string;
  options?: MobileQuestionOption[];
}

export interface MobileSteerCapabilities {
  canQueue: boolean;
  canSteer: boolean;
  canInterrupt?: boolean;
  supportsDeliveryMode?: boolean;
}

export interface MobileSwarmWorker {
  id: string;
  name: string;
  role?: string;
  status: 'idle' | 'working' | 'waiting' | 'error' | 'stopped';
  model?: string;
  summary?: string;
  origin?: 'native' | 'managed';
  authority?: 'observed' | 'controlled';
  runtimeType?: string;
  accessMode?: string;
  task?: string;
  cleanedUp?: boolean;
  failed?: boolean;
  error?: string;
}

export interface MobileSwarmThread {
  id: string;
  title: string;
  goal?: string;
  origin?: 'native' | 'managed';
  tasks: string[];
}

export interface MobileSwarmSummary {
  title?: string;
  active: boolean;
  workers: MobileSwarmWorker[];
  goal?: { title: string; line: string };
  threads?: MobileSwarmThread[];
  totalBoardCount?: number;
}

export interface MobileMarkdownPreviewResponse {
  title: string;
  path: string;
  content: string;
  truncated?: boolean;
}

export interface MobileMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  text: string;
  createdAt?: string;
  attachments?: Array<{ name: string; path: string }>;
  tools?: MobileToolItem[];
  question?: MobileQuestion;
  streaming?: boolean;
}

export interface MobileChatSnapshot {
  conversationId: string;
  workspaceId?: string;
  agentId?: string;
  title?: string;
  status: 'idle' | 'running' | 'waiting' | 'error';
  messages: MobileMessage[];
  truncated?: boolean;
  capabilities?: MobileCapability[];
  steer?: MobileSteerCapabilities;
  inbox?: MobileInboxItem[];
  swarm?: MobileSwarmSummary;
}

export interface MobileChangeFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';
  additions?: number;
  deletions?: number;
  oldPath?: string;
}

export interface MobileChangesSummary {
  workspaceId: string;
  branch?: string;
  files: MobileChangeFile[];
  truncated?: boolean;
}

export interface MobileChangeDiff {
  path: string;
  diff: string;
  truncated?: boolean;
  binary?: boolean;
}

export interface MobileMissionTask {
  id: string;
  title: string;
  status: 'pending' | 'in-progress' | 'done' | 'failed' | 'skipped' | 'blocked';
  assignee?: string;
  dependencies?: string[];
}

export interface MobileMissionAgent {
  id: string;
  name: string;
  status: 'idle' | 'working' | 'waiting' | 'error' | 'done';
  currentTaskId?: string;
}

export interface MobileMissionApproval {
  id: string;
  title: string;
  detail?: string;
  agentId?: string;
  status: 'pending' | 'approved' | 'rejected';
}

export interface MobileMissionQuestion {
  id: string;
  prompt: string;
  agentId?: string;
  options?: MobileQuestionOption[];
  answered?: boolean;
}

export interface MobileMissionGraph {
  missionId: string;
  title?: string;
  tasks: MobileMissionTask[];
  agents: MobileMissionAgent[];
  approvals: MobileMissionApproval[];
  questions: MobileMissionQuestion[];
}

export type MobilePlanningBoardStatus = 'idea' | 'in-progress' | 'review' | 'done' | 'blocked';

export type MobilePlanningBoardSectionKind =
  | 'backlog'
  | 'active'
  | 'review'
  | 'done'
  | 'blocked'
  | 'notes'
  | 'custom';

export interface MobilePlanningBoardItem {
  id: string;
  title: string;
  status: MobilePlanningBoardStatus;
  summary?: string;
  priority?: string;
  tags?: string[];
  linkedFiles?: string[];
  updatedAt?: string;
}

export interface MobilePlanningBoardSection {
  id: string;
  title: string;
  kind: MobilePlanningBoardSectionKind;
  items: MobilePlanningBoardItem[];
}

export interface MobilePlanningBoard {
  id: string;
  title: string;
  workspaceId?: string;
  sections: MobilePlanningBoardSection[];
  updatedAt?: string;
}

export interface MobilePlanningBoardSummary {
  id: string;
  title: string;
  workspaceId?: string;
  itemCount: number;
  countsByStatus?: Partial<Record<MobilePlanningBoardStatus, number>>;
  updatedAt?: string;
}

export interface MobilePlanningExecution {
  status: 'idle' | 'running' | 'completed' | 'failed';
  activeItemId?: string;
  conversationId?: string;
  summary?: string;
}

export interface MobilePlanningFile {
  path: string;
  name: string;
  kind: 'doc' | 'media' | 'diagram' | 'other';
  sizeBytes?: number;
}

export interface MobilePlanBoardResponse {
  board: MobilePlanningBoard;
  summary?: MobilePlanningBoardSummary;
  execution?: MobilePlanningExecution;
  files?: MobilePlanningFile[];
}

export interface MobilePlanDocumentResponse {
  path: string;
  content: string;
  truncated?: boolean;
}

export interface MobilePlanMediaResponse {
  path: string;
  mimeType: string;
  dataBase64: string;
  truncated?: boolean;
}

export interface MobilePlanChatProposal {
  id: string;
  title: string;
  summary?: string;
  status: 'pending' | 'applied' | 'dismissed';
}

export interface MobilePlanChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt?: string;
  proposals?: MobilePlanChatProposal[];
}

export interface MobilePlanChatState {
  boardId: string;
  messages: MobilePlanChatMessage[];
  streaming?: boolean;
  truncated?: boolean;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/**
 * Strips ANSI CSI/OSC escape sequences and normalizes `\r` progress overwrites
 * in a single linear pass (no ReDoS risk).
 */
export function stripAnsi(input: string): string {
  const out: string[] = [];
  let lineStart = 0;
  const len = input.length;

  for (let i = 0; i < len; ) {
    const code = input.charCodeAt(i);

    if (code === 0x1b) {
      const next = i + 1 < len ? input.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        // CSI sequence: ESC [ ... <0x40..0x7E>
        let j = i + 2;
        while (j < len) {
          const c = input.charCodeAt(j);
          if (c >= 0x40 && c <= 0x7e) {
            j++;
            break;
          }
          if (c < 0x20 || c > 0x3f) break;
          j++;
        }
        i = j;
        continue;
      }
      if (next === 0x5d) {
        // OSC sequence: ESC ] ... (BEL | ST)
        let j = i + 2;
        while (j < len) {
          const c = input.charCodeAt(j);
          if (c === 0x07) {
            j++;
            break;
          }
          if (c === 0x1b && j + 1 < len && input.charCodeAt(j + 1) === 0x5c) {
            j += 2;
            break;
          }
          j++;
        }
        i = j;
        continue;
      }
      // Other 2-byte ESC sequence
      i += next !== -1 ? 2 : 1;
      continue;
    }

    if (code === 0x0d) {
      if (i + 1 < len && input.charCodeAt(i + 1) === 0x0a) {
        out.push('\n');
        lineStart = out.length;
        i += 2;
      } else {
        out.length = lineStart;
        i++;
      }
      continue;
    }

    if (code === 0x0a) {
      out.push('\n');
      lineStart = out.length;
      i++;
      continue;
    }

    out.push(input[i]);
    i++;
  }

  return out.join('');
}

/**
 * Extracts `Attached files (...):\n- "name": "path"` trailers from user prompts.
 */
export function parsePromptAttachments(text: string): {
  text: string;
  attachments: Array<{ name: string; path: string }>;
} {
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const attachments: Array<{ name: string; path: string }> = [];

  let headerIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^Attached files?(?: \([^)]*\))?:$/.test(trimmed)) {
      headerIndex = i;
    }
  }

  if (headerIndex === -1) {
    return { text, attachments };
  }

  let validTrailer = true;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('- "')) {
      validTrailer = false;
      break;
    }
    const sep = trimmed.indexOf('": "', 3);
    if (sep === -1 || !trimmed.endsWith('"') || sep + 4 > trimmed.length - 1) {
      validTrailer = false;
      break;
    }
    const name = trimmed.slice(3, sep);
    const path = trimmed.slice(sep + 4, trimmed.length - 1);
    attachments.push({ name, path });
  }

  if (!validTrailer || attachments.length === 0) {
    return { text, attachments: [] };
  }

  const body = lines.slice(0, headerIndex).join('\n').trimEnd();
  return { text: body, attachments };
}

export function utf8ByteLength(str: string): number {
  return utf8Encoder.encode(str).byteLength;
}

export function truncateUtf8(str: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: '', truncated: str.length > 0 };
  }
  const bytes = utf8Encoder.encode(str);
  if (bytes.byteLength <= maxBytes) {
    return { text: str, truncated: false };
  }
  let end = maxBytes;
  if (end < bytes.length && (bytes[end] & 0xc0) === 0x80) {
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
      end--;
    }
  }
  return {
    text: utf8Decoder.decode(bytes.subarray(0, end)),
    truncated: true,
  };
}

export function budgetJsonArray<T>(
  items: T[],
  maxBytes: number,
  keepFromEnd = false,
): { items: T[]; truncated: boolean; byteLength: number } {
  if (items.length === 0) {
    return { items: [], truncated: false, byteLength: 2 };
  }
  const fullBytes = utf8ByteLength(JSON.stringify(items));
  if (fullBytes <= maxBytes) {
    return { items: [...items], truncated: false, byteLength: fullBytes };
  }
  if (maxBytes < 2) {
    return { items: [], truncated: true, byteLength: 2 };
  }

  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = keepFromEnd ? items.slice(items.length - mid) : items.slice(0, mid);
    if (utf8ByteLength(JSON.stringify(candidate)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const result = keepFromEnd ? items.slice(items.length - lo) : items.slice(0, lo);
  const byteLength = utf8ByteLength(JSON.stringify(result));
  return {
    items: result,
    truncated: lo < items.length,
    byteLength,
  };
}

export type MobileTrustProfile = 'ask' | 'review' | 'auto';
export type MobileWorkMode = 'auto' | 'research' | 'plan' | 'execute';

export interface MobileCreateRuntimeOption {
  id: string;
  label: string;
  available: boolean;
  connected: boolean;
  reason?: string;
}

export interface MobileCreateModelOption {
  id: string;
  name: string;
  runtime: string;
  available: boolean;
  reasoning: string[];
  defaultReasoning?: string;
}

export interface MobileTeamTemplateOption {
  id: string;
  name: string;
  description?: string;
}

export interface MobileCreateOptionsResult {
  runtimes: MobileCreateRuntimeOption[];
  models: MobileCreateModelOption[];
  teamTemplates: MobileTeamTemplateOption[];
  trustModes: MobileTrustProfile[];
  workModes: MobileWorkMode[];
  defaults: {
    runtime?: string;
    modelId?: string;
    teamTemplate?: string;
    trustProfile: MobileTrustProfile;
    workMode: MobileWorkMode;
  };
}

export interface MobileCreateManualResult {
  workspaceId: string;
  conversationId: string;
  agentId: string;
  title?: string;
  model?: string;
  runtime?: string;
  /** Only present when an initialPrompt was supplied; false = chat exists but the first prompt was not delivered. */
  initialPromptSent?: boolean;
}

export interface MobileStartMissionResult {
  workspaceId: string;
  missionId: string;
  planId?: string;
  title?: string;
  status?: string;
}

export interface MobileCreatePlanResult {
  workspaceId: string;
  planId: string;
  title: string;
  chatStarted?: boolean;
}

export function isMobileTrustProfile(value: unknown): value is MobileTrustProfile {
  return value === 'ask' || value === 'review' || value === 'auto';
}

export function isMobileWorkMode(value: unknown): value is MobileWorkMode {
  return value === 'auto' || value === 'research' || value === 'plan' || value === 'execute';
}

const PEM_BEGIN_PREFIX = '-----BEGIN ';
const PEM_FOOTER_PREFIX = '-----END ';
const PEM_MARKER_SUFFIX = '-----';
const PRIVATE_KEY_SUFFIX = 'PRIVATE KEY';
const MAX_PEM_LABEL_LENGTH = 64;
const PUBLIC_LABEL_KEY_RE = /^[a-z0-9._-]{1,64}$/i;
const PUBLIC_TOOL_NAME_RE = /^[a-z0-9._:-]{1,64}$/i;

function isPrivateKeyPemLabel(label: string): boolean {
  if (!label.endsWith(PRIVATE_KEY_SUFFIX) || label.length > MAX_PEM_LABEL_LENGTH) return false;
  for (let index = 0; index < label.length; index += 1) {
    const code = label.charCodeAt(index);
    const isUppercase = code >= 65 && code <= 90;
    const isDigit = code >= 48 && code <= 57;
    if (!isUppercase && !isDigit && code !== 32) return false;
  }
  return true;
}

/**
 * Redacts multiline PEM private-key blocks in linear time before whitespace
 * normalization or truncation so private key material never leaks.
 */
function redactPemPrivateKeyBlocks(value: string): string {
  let cursor = 0;
  let output = '';

  while (cursor < value.length) {
    const begin = value.indexOf(PEM_BEGIN_PREFIX, cursor);
    if (begin < 0) {
      output += value.slice(cursor);
      break;
    }

    output += value.slice(cursor, begin);
    const labelStart = begin + PEM_BEGIN_PREFIX.length;
    const headerEnd = value.indexOf(PEM_MARKER_SUFFIX, labelStart);
    if (headerEnd < 0) {
      output += value.slice(begin);
      break;
    }

    const label = value.slice(labelStart, headerEnd);
    if (!isPrivateKeyPemLabel(label)) {
      output += value.slice(begin, headerEnd + PEM_MARKER_SUFFIX.length);
      cursor = headerEnd + PEM_MARKER_SUFFIX.length;
      continue;
    }

    const footer = `${PEM_FOOTER_PREFIX}${label}${PEM_MARKER_SUFFIX}`;
    const footerStart = value.indexOf(footer, headerEnd + PEM_MARKER_SUFFIX.length);
    if (footerStart < 0) {
      output += '[REDACTED]';
      break;
    }

    output += '[REDACTED]';
    cursor = footerStart + footer.length;
  }

  return output;
}

/**
 * Validates public activity label keys against a strict identifier grammar,
 * falling back to `'tool.unknown'` when invalid.
 */
export function sanitizePublicLabelKey(value: unknown, fallback = 'tool.unknown'): string {
  const safeFallback = PUBLIC_LABEL_KEY_RE.test(fallback) ? fallback : 'tool.unknown';
  if (typeof value !== 'string') return safeFallback;
  const trimmed = value.trim();
  if (!trimmed) return safeFallback;
  return PUBLIC_LABEL_KEY_RE.test(trimmed) ? trimmed : 'tool.unknown';
}

/**
 * Validates public tool names against a strict identifier grammar and drops
 * invalid values so raw payloads or secrets never leak as tool names.
 */
export function sanitizePublicToolName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return PUBLIC_TOOL_NAME_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Strips ANSI control sequences, redacts multiline PEM blocks, quoted JSON
 * secrets, Bearer/API tokens, and key=value secrets before whitespace
 * normalization and truncation so partial credentials never leak across mobile boundaries.
 */
export function redactPublicText(input: string, maxBytes = 240): string {
  const stripped = stripAnsi(input);
  if (!stripped.trim()) return '';
  const pemRedacted = stripped.includes(PEM_BEGIN_PREFIX)
    ? redactPemPrivateKeyBlocks(stripped)
    : stripped;
  const redacted = pemRedacted
    .replace(
      /"((?:api[_-]?key|token|secret|password|passwd|authorization|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|session[_-]?token|client[_-]?secret))"\s*:\s*"[^"]*"/gi,
      '"$1": "[REDACTED]"',
    )
    .replace(/\b(Bearer\s+|Basic\s+|Token\s+)[^\s"'`\r\n]+/gi, '$1[REDACTED]')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+@/g, '$1[REDACTED]@')
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|atris_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
      '[REDACTED]',
    )
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]')
    .replace(
      /\b(password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|session[_-]?token|client[_-]?secret|token)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (!redacted) return '';
  if (maxBytes > 0) {
    return truncateUtf8(redacted, maxBytes).text;
  }
  return redacted;
}
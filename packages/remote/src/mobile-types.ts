export type MobileCapability =
  | 'chatSnapshot'
  | 'steer'
  | 'swarm'
  | 'changes'
  | 'missionGraph'
  | 'planningBoard'
  | 'planChat'
  | 'planHandoff'
  | 'createConversation';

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
}

export interface MobileSwarmSummary {
  title?: string;
  active: boolean;
  workers: MobileSwarmWorker[];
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
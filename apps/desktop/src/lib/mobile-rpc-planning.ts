import {
  budgetJsonArray,
  toBase64,
  truncateUtf8,
  utf8ByteLength,
} from '@atris-agent-code/remote';
import { getApiOrigin, runtimeHeaders } from './api-client';
import { getAuthToken } from './token-provider';

export interface PlanningRpcDeps {
  apiRequest: <T>(path: string, init?: RequestInit) => Promise<T>;
  fetchBinary?: (path: string) => Promise<{ bytes: Uint8Array; mimeType: string }>;
  required: (value: unknown) => string;
}

export const PLANNING_MUTATING_METHODS = [
  'planBoardUpdate',
  'planChatSend',
  'planChatApply',
  'planChatStop',
  'planHandoff',
] as const;

const MAX_PLANNING_RPC_BYTES = 350_000;
const MAX_SECTION_RPC_BYTES = 250_000;
const MAX_DOCUMENT_CHARS = 150_000;
const MAX_MEDIA_BYTES = 150_000;
const MAX_CHAT_RPC_BYTES = 300_000;
const MAX_CHAT_MESSAGES = 50;

const VALID_BOARD_STATUSES = new Set<PlanningBoardStatus>([
  'idea',
  'in-progress',
  'review',
  'done',
  'blocked',
]);

export type PlanningBoardStatus = 'idea' | 'in-progress' | 'review' | 'done' | 'blocked';
export type PlanningBoardKind = 'section' | 'gallery' | 'comparison' | 'checklist' | 'research' | 'note';

export interface GatewayPlanningDocument {
  schemaVersion?: number;
  id: string;
  workspaceId: string;
  title: string;
  createdAt?: string;
  updatedAt: string;
  status: 'draft' | 'ready';
  pinned: boolean;
  archivedAt: string | null;
}

export interface GatewayPlanningBoardItem {
  id: string;
  title: string;
  status?: PlanningBoardStatus;
  body?: string;
  media?: Array<{ path: string; alt?: string; label?: string }>;
  compare?: { mode: 'slider' | 'side-by-side'; before: string; after: string };
  prompt?: string;
  source?: string;
}

export interface GatewayPlanningBoardSection {
  id: string;
  title: string;
  kind: PlanningBoardKind;
  status?: PlanningBoardStatus;
  summary?: string;
  cover?: string;
  body?: string;
  children?: GatewayPlanningBoardSection[];
  items?: GatewayPlanningBoardItem[];
}

export interface GatewayPlanningBoard {
  schemaVersion: 1;
  planId: string;
  updatedAt: string;
  sections: GatewayPlanningBoardSection[];
  title?: string;
  summary?: string;
  cover?: string;
  coverFit?: string;
  navLabel?: string;
  appearance?: Record<string, unknown>;
}

export interface GatewayPlanningBoardVersion {
  board: GatewayPlanningBoard;
  revision: string;
}

export interface GatewayPlanningBoardOutline {
  sourceDocument: 'plan.md';
  revision: string;
  sections: Array<{ id: string; title: string; level: 2 | 3; body: string }>;
}

export interface GatewayPlanningExecutionSummary {
  executionId: string;
  target: 'manual' | 'orchestrator';
  targetId: string | null;
  createdAt: string;
  boardRevision: string | null;
  planRevision: string | null;
  sharedRevision?: number | null;
}

export interface GatewayPlanningFile {
  path: string;
  byteSize: number;
  mimeType: string;
}

export interface BoardSummaryCounts {
  totalItems: number;
  doneItems: number;
  inProgressItems: number;
  blockedItems: number;
}

export interface WorkspacePlanSummary {
  id: string;
  title: string;
  status: 'draft' | 'ready';
  updatedAt?: string;
  pinned?: boolean;
  boardSummary?: BoardSummaryCounts;
}

interface GatewayPlanningChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content?: string;
  text?: string;
  turnId?: string;
  createdAt?: string;
  partial?: boolean;
  attachmentPaths?: string[];
  tools?: unknown[];
}

interface GatewayPlanningChatState {
  messages?: GatewayPlanningChatMessage[];
  status?: string;
  turnId?: string | null;
  revision?: number;
  proposals?: unknown[];
  error?: string;
  activity?: string;
  catalogId?: string;
  reasoning?: string;
  sessionId?: string;
  updatedAt?: string;
  conversation?: { catalogId?: string; reasoning?: string; [key: string]: unknown };
  approvals?: unknown[];
  questions?: unknown[];
  queue?: unknown[];
  modifiedPaths?: string[];
  queued?: boolean;
  queuedItem?: unknown;
}

function planBase(workspaceId: string, planId: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(planId)}`;
}

function planningChatBase(workspaceId: string, planId: string, conversationId?: string): string {
  const root = `/planning/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(planId)}/chat`;
  return conversationId ? `${root}/conversations/${encodeURIComponent(conversationId)}` : root;
}

function countBoardItems(sections: GatewayPlanningBoardSection[] | undefined): BoardSummaryCounts {
  const counts: BoardSummaryCounts = { totalItems: 0, doneItems: 0, inProgressItems: 0, blockedItems: 0 };
  if (!Array.isArray(sections)) return counts;

  const visit = (list: GatewayPlanningBoardSection[]) => {
    for (const section of list) {
      for (const item of section.items ?? []) {
        counts.totalItems++;
        if (item.status === 'done') counts.doneItems++;
        else if (item.status === 'in-progress') counts.inProgressItems++;
        else if (item.status === 'blocked') counts.blockedItems++;
      }
      if (section.children?.length) visit(section.children);
    }
  };
  visit(sections);
  return counts;
}

/**
 * Enriches non-archived workspace plans with board progress counts.
 * Individual board fetch failures are swallowed so workspace listing never breaks.
 */
export async function summarizeWorkspacePlans(
  workspaceId: string,
  apiRequest: PlanningRpcDeps['apiRequest'],
): Promise<WorkspacePlanSummary[] | null> {
  if (workspaceId.startsWith('shared:')) return [];
  let plans: GatewayPlanningDocument[];
  try {
    plans = await apiRequest<GatewayPlanningDocument[]>(`/workspaces/${encodeURIComponent(workspaceId)}/plans`);
  } catch {
    return null;
  }
  if (!Array.isArray(plans)) return [];

  const active = plans.filter((item) => !item.archivedAt);
  return Promise.all(
    active.map(async (plan) => {
      const boardVersion = await apiRequest<GatewayPlanningBoardVersion | null>(
        `${planBase(workspaceId, plan.id)}/board`,
      ).catch(() => null);

      const summary: WorkspacePlanSummary = {
        id: plan.id,
        title: plan.title,
        status: plan.status,
        ...(typeof plan.updatedAt === 'string' ? { updatedAt: plan.updatedAt } : {}),
        ...(typeof plan.pinned === 'boolean' ? { pinned: plan.pinned } : {}),
      };
      if (boardVersion?.board?.sections) {
        summary.boardSummary = countBoardItems(boardVersion.board.sections);
      }
      return summary;
    }),
  );
}

async function requireActivePlan(
  workspaceId: string,
  planId: string,
  deps: PlanningRpcDeps,
): Promise<GatewayPlanningDocument> {
  if (workspaceId.startsWith('shared:')) {
    throw new Error('Shared workspace plans are not supported on mobile.');
  }
  const plans = await deps.apiRequest<GatewayPlanningDocument[]>(
    `/workspaces/${encodeURIComponent(workspaceId)}/plans`,
  );
  const plan = Array.isArray(plans)
    ? plans.find((item) => item.id === planId && !item.archivedAt)
    : undefined;
  if (!plan) {
    throw new Error('Plan no longer exists.');
  }
  return plan;
}

function validateRelativePlanPath(rawPath: unknown, options: { allowPlanMd?: boolean; requireResearchPrefix?: boolean } = {}): string {
  if (typeof rawPath !== 'string' || !rawPath) {
    throw new Error('Invalid path.');
  }
  if (
    rawPath.startsWith('/') ||
    rawPath.includes('\\') ||
    rawPath.includes('\0') ||
    rawPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new Error('Invalid path.');
  }
  if (options.requireResearchPrefix && rawPath !== 'plan.md' && !rawPath.startsWith('research/')) {
    throw new Error('Document path must be plan.md or under research/.');
  }
  if (!options.allowPlanMd && rawPath === 'plan.md') {
    throw new Error('Invalid media path.');
  }
  return rawPath;
}

function trimBodyText(body: string | undefined, maxBytes: number): { value: string | undefined; changed: boolean } {
  if (body === undefined) return { value: undefined, changed: false };
  if (maxBytes <= 0) return { value: body.length > 0 ? '' : body, changed: body.length > 0 };
  const result = truncateUtf8(body, maxBytes);
  if (!result.truncated) return { value: body, changed: false };
  return { value: `${result.text}…`, changed: true };
}

function trimSectionBodies(
  sections: GatewayPlanningBoardSection[],
  maxBodyBytes: number,
): { sections: GatewayPlanningBoardSection[]; truncated: boolean } {
  let truncated = false;
  const next = sections.map((section) => {
    const sectionBody = trimBodyText(section.body, maxBodyBytes);
    if (sectionBody.changed) truncated = true;

    const items = section.items?.map((item) => {
      const itemBody = trimBodyText(item.body, maxBodyBytes);
      if (itemBody.changed) truncated = true;
      return itemBody.changed ? { ...item, body: itemBody.value } : item;
    });

    const children = section.children ? trimSectionBodies(section.children, maxBodyBytes) : undefined;
    if (children?.truncated) truncated = true;

    return {
      ...section,
      ...(sectionBody.value !== undefined ? { body: sectionBody.value } : {}),
      ...(items ? { items } : {}),
      ...(children ? { children: children.sections } : {}),
    };
  });
  return { sections: next, truncated };
}

function findSectionById(
  sections: GatewayPlanningBoardSection[],
  sectionId: string,
): GatewayPlanningBoardSection | undefined {
  for (const section of sections) {
    if (section.id === sectionId) return section;
    if (section.children?.length) {
      const nested = findSectionById(section.children, sectionId);
      if (nested) return nested;
    }
  }
  return undefined;
}

function updateSectionTree(
  sections: GatewayPlanningBoardSection[],
  sectionId: string,
  updater: (section: GatewayPlanningBoardSection) => GatewayPlanningBoardSection | null,
): { sections: GatewayPlanningBoardSection[]; updated: boolean } {
  let updated = false;
  const next = sections.map((section) => {
    if (section.id === sectionId) {
      const result = updater(section);
      if (result) {
        updated = true;
        return result;
      }
    }
    if (section.children?.length) {
      const childResult = updateSectionTree(section.children, sectionId, updater);
      if (childResult.updated) {
        updated = true;
        return { ...section, children: childResult.sections };
      }
    }
    return section;
  });
  return { sections: next, updated };
}

function isConflictError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; statusCode?: unknown; details?: unknown; message?: unknown };
  if (err.status === 409 || err.statusCode === 409) return true;
  if (err.details && typeof err.details === 'object' && (err.details as { code?: unknown }).code === 'REVISION_CONFLICT') {
    return true;
  }
  return typeof err.message === 'string' && /revision_conflict|changed on disk/i.test(err.message);
}

/**
 * Strips `atris-plan-update` fenced blocks from planning chat message text
 * while keeping surrounding prose intact.
 */
export function stripPlanUpdateFences(input: string): string {
  if (!input) return input;
  // Separate a fence opening accidentally glued onto the end of a sentence.
  const normalized = input.replace(/([^\r\n`])(`{3,}atris-plan-update\b)/gi, '$1\n$2');
  const lines = normalized.split('\n');
  const kept: string[] = [];
  let inFence = false;
  let fenceTicks = '';

  for (const line of lines) {
    if (!inFence) {
      const openMatch = /^[ ]{0,3}(`{3,})atris-plan-update\b/i.exec(line);
      if (openMatch) {
        inFence = true;
        fenceTicks = openMatch[1];
        continue;
      }
      kept.push(line);
    } else {
      const closeMatch = new RegExp(`^[ ]{0,3}${fenceTicks}\\s*$`);
      if (closeMatch.test(line)) {
        inFence = false;
        fenceTicks = '';
      }
    }
  }

  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function sanitizePlanningChatState(raw: GatewayPlanningChatState): Record<string, unknown> {
  const rawMessages = Array.isArray(raw.messages) ? raw.messages : [];
  const recent = rawMessages.slice(-MAX_CHAT_MESSAGES);
  let truncated = rawMessages.length > MAX_CHAT_MESSAGES;

  const cleaned = recent.map((msg) => {
    const rawBody = typeof msg.content === 'string' ? msg.content : (typeof msg.text === 'string' ? msg.text : '');
    const stripped = stripPlanUpdateFences(rawBody);
    return {
      ...msg,
      ...(typeof msg.content === 'string' || msg.text === undefined ? { content: stripped } : {}),
      ...(typeof msg.text === 'string' ? { text: stripped } : {}),
    };
  });

  const basePayload: Record<string, unknown> = {
    status: raw.status ?? 'idle',
    turnId: raw.turnId ?? null,
    revision: raw.revision ?? 0,
    proposals: Array.isArray(raw.proposals) ? raw.proposals : [],
    approvals: Array.isArray(raw.approvals) ? raw.approvals : [],
    questions: Array.isArray(raw.questions) ? raw.questions : [],
    queue: Array.isArray(raw.queue) ? raw.queue : [],
    ...(raw.error !== undefined ? { error: raw.error } : {}),
    ...(raw.activity !== undefined ? { activity: raw.activity } : {}),
    ...(raw.catalogId !== undefined ? { catalogId: raw.catalogId } : {}),
    ...(raw.reasoning !== undefined ? { reasoning: raw.reasoning } : {}),
    ...(raw.conversation !== undefined ? { conversation: raw.conversation } : {}),
    ...(raw.modifiedPaths !== undefined ? { modifiedPaths: raw.modifiedPaths } : {}),
    ...(raw.updatedAt !== undefined ? { updatedAt: raw.updatedAt } : {}),
    ...(raw.queued !== undefined ? { queued: raw.queued } : {}),
    ...(raw.queuedItem !== undefined ? { queuedItem: raw.queuedItem } : {}),
  };

  const baseBytes = utf8ByteLength(JSON.stringify({ ...basePayload, messages: [], truncated: true }));
  const messageBudget = Math.max(2, MAX_CHAT_RPC_BYTES - baseBytes - 64);
  const budgeted = budgetJsonArray(cleaned, messageBudget, true);
  if (budgeted.truncated) truncated = true;

  return {
    ...basePayload,
    messages: budgeted.items,
    truncated,
  };
}

async function defaultFetchBinary(path: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const url = path.startsWith('http://') || path.startsWith('https://')
    ? path
    : `${getApiOrigin()}${path.startsWith('/') ? path : `/${path}`}`;
  const headers = runtimeHeaders();
  const token = getAuthToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`Media fetch failed with ${response.status}`);
  }
  const buffer = await response.arrayBuffer();
  return {
    bytes: new Uint8Array(buffer),
    mimeType: response.headers.get('content-type') || 'application/octet-stream',
  };
}

async function handlePlanBoard(params: Record<string, unknown>, deps: PlanningRpcDeps) {
  const workspaceId = deps.required(params.workspaceId);
  const planId = deps.required(params.planId);
  const plan = await requireActivePlan(workspaceId, planId, deps);
  const base = planBase(workspaceId, planId);

  const [boardVersion, outline, executionsRes, files] = await Promise.all([
    deps.apiRequest<GatewayPlanningBoardVersion | null>(`${base}/board`).catch(() => null),
    deps.apiRequest<GatewayPlanningBoardOutline | null>(`${base}/outline`).catch(() => null),
    deps.apiRequest<{ executions: GatewayPlanningExecutionSummary[] }>(`${base}/executions`).catch(() => ({ executions: [] })),
    deps.apiRequest<GatewayPlanningFile[]>(`${base}/files`).catch(() => []),
  ]);

  const executions = Array.isArray(executionsRes?.executions) ? executionsRes.executions : [];
  const latestExecution = executions[0] ?? null;
  const planUpdatedSinceLastRun = Boolean(
    latestExecution &&
      ((boardVersion?.revision && latestExecution.boardRevision !== boardVersion.revision) ||
        (outline?.revision && latestExecution.planRevision !== outline.revision)),
  );

  const boardSummary = boardVersion?.board?.sections
    ? countBoardItems(boardVersion.board.sections)
    : undefined;

  let currentBoard = boardVersion;
  let currentOutline = outline;
  let truncated = false;

  const buildPayload = () => ({
    plan: {
      id: plan.id,
      title: plan.title,
      status: plan.status,
      updatedAt: plan.updatedAt,
      pinned: Boolean(plan.pinned),
    },
    board: currentBoard?.board ?? null,
    revision: currentBoard?.revision ?? null,
    outline: currentOutline,
    executions,
    files: Array.isArray(files) ? files : [],
    boardSummary,
    planUpdatedSinceLastRun,
    truncated,
  });

  let payload = buildPayload();
  if (utf8ByteLength(JSON.stringify(payload)) > MAX_PLANNING_RPC_BYTES) {
    const bodyBudgets = [512, 160, 0];
    for (const bodyLimit of bodyBudgets) {
      if (currentBoard?.board?.sections) {
        const trimmed = trimSectionBodies(currentBoard.board.sections, bodyLimit);
        if (trimmed.truncated) truncated = true;
        currentBoard = {
          ...currentBoard,
          board: { ...currentBoard.board, sections: trimmed.sections },
        };
      }
      if (currentOutline && utf8ByteLength(JSON.stringify(buildPayload())) > MAX_PLANNING_RPC_BYTES) {
        currentOutline = {
          ...currentOutline,
          sections: currentOutline.sections.map((sec) => {
            const t = trimBodyText(sec.body, bodyLimit);
            if (t.changed) truncated = true;
            return { ...sec, body: t.value ?? '' };
          }),
        };
      }
      payload = buildPayload();
      if (utf8ByteLength(JSON.stringify(payload)) <= MAX_PLANNING_RPC_BYTES) break;
    }
  }

  return payload;
}

async function handlePlanBoardSection(params: Record<string, unknown>, deps: PlanningRpcDeps) {
  const workspaceId = deps.required(params.workspaceId);
  const planId = deps.required(params.planId);
  const sectionId = deps.required(params.sectionId);
  await requireActivePlan(workspaceId, planId, deps);

  const boardVersion = await deps.apiRequest<GatewayPlanningBoardVersion | null>(
    `${planBase(workspaceId, planId)}/board`,
  );
  if (!boardVersion?.board?.sections) {
    throw new Error('Planning board has not been created yet.');
  }

  let section = findSectionById(boardVersion.board.sections, sectionId);
  if (!section) {
    throw new Error('Planning board section not found.');
  }

  let truncated = false;
  let payload = { planId, revision: boardVersion.revision, section, truncated };
  if (utf8ByteLength(JSON.stringify(payload)) > MAX_SECTION_RPC_BYTES) {
    for (const bodyLimit of [1024, 256, 0]) {
      const trimmed = trimSectionBodies([section], bodyLimit);
      section = trimmed.sections[0];
      truncated = true;
      payload = { planId, revision: boardVersion.revision, section, truncated };
      if (utf8ByteLength(JSON.stringify(payload)) <= MAX_SECTION_RPC_BYTES) break;
    }
  }
  return payload;
}

async function handlePlanDocument(params: Record<string, unknown>, deps: PlanningRpcDeps) {
  const workspaceId = deps.required(params.workspaceId);
  const planId = deps.required(params.planId);
  await requireActivePlan(workspaceId, planId, deps);

  const rawPath = params.path === undefined || params.path === null || params.path === ''
    ? 'plan.md'
    : params.path;
  const docPath = validateRelativePlanPath(rawPath, { allowPlanMd: true, requireResearchPrefix: true });

  const offsetRaw = params.offset === undefined ? 0 : Number(params.offset);
  const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;
  const limitRaw = params.limit === undefined ? MAX_DOCUMENT_CHARS : Number(params.limit);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0
    ? Math.min(limitRaw, MAX_DOCUMENT_CHARS)
    : MAX_DOCUMENT_CHARS;

  const doc = await deps.apiRequest<{ path?: string; content: string; revision: string }>(
    `${planBase(workspaceId, planId)}/document?path=${encodeURIComponent(docPath)}`,
  );

  const fullContent = doc.content ?? '';
  const totalLength = fullContent.length;
  const safeOffset = Math.min(offset, totalLength);
  const charSlice = fullContent.slice(safeOffset, safeOffset + limit);
  const bounded = truncateUtf8(charSlice, MAX_DOCUMENT_CHARS);
  const hasMore = safeOffset + bounded.text.length < totalLength;

  return {
    path: docPath,
    revision: doc.revision,
    content: bounded.text,
    offset: safeOffset,
    totalLength,
    hasMore,
    truncated: bounded.truncated || hasMore,
  };
}

async function handlePlanBoardUpdate(params: Record<string, unknown>, deps: PlanningRpcDeps) {
  const workspaceId = deps.required(params.workspaceId);
  const planId = deps.required(params.planId);
  await requireActivePlan(workspaceId, planId, deps);

  if (typeof params.expectedRevision !== 'string' || !params.expectedRevision.trim()) {
    throw new Error('expectedRevision is required.');
  }
  const expectedRevision = params.expectedRevision;

  if (!params.op || typeof params.op !== 'object') {
    throw new Error('Board update operation is required.');
  }
  const op = params.op as Record<string, unknown>;
  const base = planBase(workspaceId, planId);

  try {
    if (op.type === 'convertBoard') {
      return await deps.apiRequest<GatewayPlanningBoardVersion>(`${base}/board/convert`, {
        method: 'POST',
        body: JSON.stringify({ expectedRevision }),
      });
    }

    if (op.type === 'setItemStatus' || op.type === 'setSectionStatus') {
      const sectionId = deps.required(op.sectionId);
      const status = op.status as PlanningBoardStatus;
      if (!VALID_BOARD_STATUSES.has(status)) {
        throw new Error('Invalid board status.');
      }

      const current = await deps.apiRequest<GatewayPlanningBoardVersion | null>(`${base}/board`);
      if (!current?.board?.sections) {
        throw new Error('Planning board has not been created yet.');
      }

      let result: { sections: GatewayPlanningBoardSection[]; updated: boolean };
      if (op.type === 'setItemStatus') {
        const itemId = deps.required(op.itemId);
        result = updateSectionTree(current.board.sections, sectionId, (section) => {
          const items = section.items ?? [];
          const idx = items.findIndex((item) => item.id === itemId);
          if (idx === -1) return null;
          const nextItems = items.map((item, i) => (i === idx ? { ...item, status } : item));
          return { ...section, items: nextItems };
        });
        if (!result.updated) {
          throw new Error('Planning board item not found.');
        }
      } else {
        result = updateSectionTree(current.board.sections, sectionId, (section) => ({
          ...section,
          status,
        }));
        if (!result.updated) {
          throw new Error('Planning board section not found.');
        }
      }

      const nextBoard: GatewayPlanningBoard = {
        ...current.board,
        sections: result.sections,
      };
      return await deps.apiRequest<GatewayPlanningBoardVersion>(`${base}/board`, {
        method: 'PUT',
        body: JSON.stringify({ board: nextBoard, expectedRevision }),
      });
    }

    throw new Error('Unsupported board update operation.');
  } catch (error) {
    if (isConflictError(error)) {
      throw new Error('Board changed on desktop. Refresh to load latest revision.');
    }
    throw error;
  }
}

async function handlePlanMedia(params: Record<string, unknown>, deps: PlanningRpcDeps) {
  const workspaceId = deps.required(params.workspaceId);
  const planId = deps.required(params.planId);
  await requireActivePlan(workspaceId, planId, deps);

  const mediaPath = validateRelativePlanPath(params.path, { allowPlanMd: false });
  const base = planBase(workspaceId, planId);
  const files = await deps.apiRequest<GatewayPlanningFile[]>(`${base}/files`);
  const file = Array.isArray(files) ? files.find((entry) => entry.path === mediaPath) : undefined;
  if (!file) {
    throw new Error('Media file not found.');
  }
  if (!file.mimeType.startsWith('image/')) {
    throw new Error('Only image media files are supported on mobile.');
  }
  if (file.byteSize > MAX_MEDIA_BYTES) {
    return {
      path: file.path,
      mimeType: file.mimeType,
      byteSize: file.byteSize,
      tooLarge: true,
    };
  }

  const grant = await deps.apiRequest<{ url: string; expiresAt: string }>(`${base}/media-grant`, {
    method: 'POST',
    body: JSON.stringify({ path: file.path }),
  });
  const fetchBinary = deps.fetchBinary ?? defaultFetchBinary;
  const { bytes, mimeType } = await fetchBinary(grant.url);
  if (bytes.byteLength > MAX_MEDIA_BYTES) {
    return {
      path: file.path,
      mimeType: mimeType || file.mimeType,
      byteSize: bytes.byteLength,
      tooLarge: true,
    };
  }

  const resolvedMime = (mimeType || file.mimeType || '').split(';')[0].trim().toLowerCase();
  if (!resolvedMime.startsWith('image/')) {
    throw new Error('Only image media can be previewed on mobile.');
  }
  return {
    path: file.path,
    mimeType: resolvedMime,
    byteSize: bytes.byteLength,
    dataUrl: `data:${resolvedMime};base64,${toBase64(bytes)}`,
  };
}

async function handlePlanChatState(params: Record<string, unknown>, deps: PlanningRpcDeps) {
  const workspaceId = deps.required(params.workspaceId);
  const planId = deps.required(params.planId);
  const conversationId = params.conversationId ? deps.required(params.conversationId) : undefined;
  await requireActivePlan(workspaceId, planId, deps);

  const raw = await deps.apiRequest<GatewayPlanningChatState>(
    planningChatBase(workspaceId, planId, conversationId),
  );
  return sanitizePlanningChatState(raw);
}

async function handlePlanChatSend(params: Record<string, unknown>, deps: PlanningRpcDeps) {
  const workspaceId = deps.required(params.workspaceId);
  const planId = deps.required(params.planId);
  const conversationId = params.conversationId ? deps.required(params.conversationId) : undefined;
  await requireActivePlan(workspaceId, planId, deps);

  if (typeof params.text !== 'string' || !params.text.trim() || params.text.length > 32_000) {
    throw new Error('Invalid chat message.');
  }
  const chatBase = planningChatBase(workspaceId, planId, conversationId);
  const clientId = typeof params.id === 'string' && params.id ? params.id : crypto.randomUUID();
  let catalogId = typeof params.catalogId === 'string' && params.catalogId ? params.catalogId : undefined;
  let reasoning = typeof params.reasoning === 'string' && params.reasoning ? params.reasoning : undefined;

  if (!catalogId) {
    const current = await deps.apiRequest<GatewayPlanningChatState>(chatBase);
    catalogId = current.conversation?.catalogId || current.catalogId;
    if (!reasoning) {
      reasoning = current.conversation?.reasoning || current.reasoning;
    }
  }
  if (!catalogId) {
    throw new Error('No model configured for planning chat.');
  }

  const sent = await deps.apiRequest<GatewayPlanningChatState>(`${chatBase}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      id: clientId,
      text: params.text,
      catalogId,
      ...(reasoning ? { reasoning } : {}),
    }),
  });

  if (params.delivery === 'steer' && sent.queued && sent.queuedItem && typeof sent.queuedItem === 'object') {
    const queuedId = (sent.queuedItem as { id?: unknown }).id;
    if (typeof queuedId === 'string' && queuedId) {
      const steered = await deps.apiRequest<GatewayPlanningChatState>(
        `${chatBase}/queue/${encodeURIComponent(queuedId)}/steer`,
        { method: 'POST' },
      );
      return sanitizePlanningChatState(steered);
    }
  }

  return sanitizePlanningChatState(sent);
}

async function handlePlanChatApply(params: Record<string, unknown>, deps: PlanningRpcDeps) {
  const workspaceId = deps.required(params.workspaceId);
  const planId = deps.required(params.planId);
  const conversationId = params.conversationId ? deps.required(params.conversationId) : undefined;
  const proposalId = deps.required(params.proposalId);
  await requireActivePlan(workspaceId, planId, deps);

  const chatBase = planningChatBase(workspaceId, planId, conversationId);
  const applied = await deps.apiRequest<GatewayPlanningChatState>(
    `${chatBase}/updates/${encodeURIComponent(proposalId)}/apply`,
    {
      method: 'POST',
      body: JSON.stringify(
        params.expectedRevision !== undefined ? { expectedRevision: params.expectedRevision } : {},
      ),
    },
  );
  return sanitizePlanningChatState(applied);
}

async function handlePlanChatStop(params: Record<string, unknown>, deps: PlanningRpcDeps) {
  const workspaceId = deps.required(params.workspaceId);
  const planId = deps.required(params.planId);
  const conversationId = params.conversationId ? deps.required(params.conversationId) : undefined;
  await requireActivePlan(workspaceId, planId, deps);

  const chatBase = planningChatBase(workspaceId, planId, conversationId);
  const stopped = await deps.apiRequest<GatewayPlanningChatState>(`${chatBase}/stop`, {
    method: 'POST',
    body: JSON.stringify(params.turnId !== undefined ? { turnId: params.turnId } : {}),
  });
  return sanitizePlanningChatState(stopped);
}

async function handlePlanHandoff(params: Record<string, unknown>, deps: PlanningRpcDeps) {
  const workspaceId = deps.required(params.workspaceId);
  const planId = deps.required(params.planId);
  await requireActivePlan(workspaceId, planId, deps);

  const target = params.target;
  if (target !== 'manual' && target !== 'orchestrator') {
    throw new Error('Invalid handoff target.');
  }

  const id = typeof params.idempotencyKey === 'string' && params.idempotencyKey
    ? params.idempotencyKey
    : (typeof params.id === 'string' && params.id ? params.id : crypto.randomUUID());

  const payload = await deps.apiRequest<Record<string, unknown>>(
    `${planBase(workspaceId, planId)}/handoff`,
    {
      method: 'POST',
      body: JSON.stringify({
        id,
        target,
        ...(typeof params.catalogId === 'string' && params.catalogId ? { catalogId: params.catalogId } : {}),
        ...(typeof params.reasoning === 'string' && params.reasoning ? { reasoning: params.reasoning } : {}),
      }),
    },
  );

  if (utf8ByteLength(JSON.stringify(payload)) > MAX_PLANNING_RPC_BYTES && typeof payload.prompt === 'string') {
    const trimmed = truncateUtf8(payload.prompt, 64_000);
    return { ...payload, prompt: trimmed.text, truncated: trimmed.truncated };
  }
  return payload;
}

export async function handlePlanningMobileRpc(
  method: string,
  params: Record<string, unknown>,
  deps: PlanningRpcDeps,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  switch (method) {
    case 'planBoard':
      return { handled: true, result: await handlePlanBoard(params, deps) };
    case 'planBoardSection':
      return { handled: true, result: await handlePlanBoardSection(params, deps) };
    case 'planDocument':
      return { handled: true, result: await handlePlanDocument(params, deps) };
    case 'planBoardUpdate':
      return { handled: true, result: await handlePlanBoardUpdate(params, deps) };
    case 'planMedia':
      return { handled: true, result: await handlePlanMedia(params, deps) };
    case 'planChatState':
      return { handled: true, result: await handlePlanChatState(params, deps) };
    case 'planChatSend':
      return { handled: true, result: await handlePlanChatSend(params, deps) };
    case 'planChatApply':
      return { handled: true, result: await handlePlanChatApply(params, deps) };
    case 'planChatStop':
      return { handled: true, result: await handlePlanChatStop(params, deps) };
    case 'planHandoff':
      return { handled: true, result: await handlePlanHandoff(params, deps) };
    default:
      return { handled: false };
  }
}

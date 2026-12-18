import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Link } from './mcp-links';
import {
  PlanningError,
  planningMime,
  validatePlanningPath,
  type PlanningBoardSection,
  type PlanningStore,
} from './planning-store';

type Args = Record<string, unknown>;
type Field = { type: 'string'; maxLength: number; minLength: number; description?: string; enum?: string[] };
type Rule =
  | Field
  | { type: 'integer'; minimum: number; maximum: number; description?: string }
  | { type: 'boolean'; description?: string };

export const MAX_ASSET_CHUNK_BASE64_CHARS = 65_536;
export const MAX_ASSET_READ_BYTES = 49_152;
export const DEFAULT_ASSET_READ_BYTES = 32_768;
export const DEFAULT_ASSET_UPLOAD_TTL_MS = 10 * 60_000;
export const DEFAULT_MAX_ASSET_UPLOAD_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_CHAT_PENDING_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_GLOBAL_PENDING_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_PENDING_UPLOADS_PER_CHAT = 8;

const UPLOAD_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MARKDOWN_LINK_RE = /!?\[[^\]]*\]\(\s*(<([^>\n]+)>|([^\s)\n]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const HTML_SRC_RE = /<(?:img|video|audio|source)\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;

function tool(name: string, description: string, properties: Record<string, Rule>, required = Object.keys(properties)) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object' as const,
      properties,
      required,
      additionalProperties: false,
    },
  };
}

export const assetTools = [
  tool(
    'asset_import',
    'Import a planning asset under assets/ using base64-encoded chunks (single or multi-chunk). No URLs or arbitrary paths.',
    {
      filename: {
        type: 'string',
        minLength: 1,
        maxLength: 180,
        description: 'Safe basename for the asset (no paths or URLs), e.g. "diagram.png".',
      },
      mimeType: {
        type: 'string',
        minLength: 3,
        maxLength: 100,
        description: 'Expected MIME type matching the filename extension (e.g. "image/png", "text/plain").',
      },
      data: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_ASSET_CHUNK_BASE64_CHARS,
        description: 'Base64-encoded bytes for this chunk (max 64 KiB base64 per call).',
      },
      uploadId: {
        type: 'string',
        minLength: 1,
        maxLength: 80,
        description: 'Chunked upload session ID. Omit on chunk 0 to start a new upload, or supply a unique ID.',
      },
      chunkIndex: {
        type: 'integer',
        minimum: 0,
        maximum: 511,
        description: 'Zero-based chunk index (default 0).',
      },
      totalChunks: {
        type: 'integer',
        minimum: 1,
        maximum: 512,
        description: 'Total number of chunks in this upload (default 1).',
      },
    },
    ['filename', 'mimeType', 'data'],
  ),
  tool(
    'asset_list',
    'List imported planning assets (and optionally planning documents) in the active plan.',
    {
      includeDocuments: {
        type: 'boolean',
        description: 'When true, include plan.md and research/*.md alongside assets/.',
      },
    },
    [],
  ),
  tool(
    'asset_read',
    'Read a bounded base64 chunk of an existing planning asset under assets/.',
    {
      path: {
        type: 'string',
        minLength: 1,
        maxLength: 512,
        description: 'Plan-relative asset path under assets/ (e.g. "assets/diagram.png").',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        maximum: 536_870_912,
        description: 'Byte offset to start reading from (default 0).',
      },
      length: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_ASSET_READ_BYTES,
        description: 'Maximum bytes to read in this chunk (default 32768, max 49152).',
      },
    },
    ['path'],
  ),
  tool(
    'plan_validate',
    'Validate the active plan for missing or unreadable asset references across board and documents.',
    {},
    [],
  ),
];

export interface AssetRunnerOptions {
  now?: () => number;
  uploadTtlMs?: number;
  maxUploadBytes?: number;
  maxChatPendingBytes?: number;
  maxGlobalPendingBytes?: number;
  maxPendingUploadsPerChat?: number;
}

interface UploadSession {
  uploadId: string;
  chatId: string;
  workspaceId: string;
  planId: string;
  filename: string;
  mimeType: string;
  totalChunks: number;
  chunks: Map<number, Buffer>;
  totalBytes: number;
  createdAt: number;
  updatedAt: number;
}

function validArgument(rule: Rule, value: unknown): boolean {
  if (rule.type === 'boolean') {
    return typeof value === 'boolean';
  }
  if (rule.type === 'integer') {
    return typeof value === 'number' && Number.isInteger(value) && value >= rule.minimum && value <= rule.maximum;
  }
  return (
    typeof value === 'string' &&
    !value.includes('\0') &&
    value.length >= rule.minLength &&
    value.length <= rule.maxLength &&
    (!rule.enum || rule.enum.includes(value)) &&
    Buffer.from(value).toString() === value
  );
}

function validateToolArgs(name: string, args: Args): void {
  const schema = assetTools.find((t) => t.name === name)?.inputSchema;
  if (!schema) throw new Error('Unknown asset tool.');
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Invalid tool arguments.');
  }
  if (Object.keys(args).some((key) => !Object.prototype.hasOwnProperty.call(schema.properties, key))) {
    throw new Error('Unknown argument.');
  }
  for (const [key, rule] of Object.entries(schema.properties)) {
    const value = args[key];
    if (value === undefined) {
      if (schema.required.includes(key)) throw new Error(`Invalid argument: ${key}`);
      continue;
    }
    if (!validArgument(rule as Rule, value)) {
      throw new Error(`Invalid argument: ${key}`);
    }
  }
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Operation aborted.');
  }
}

function assertSafeAssetFilename(filename: string): string {
  const trimmed = filename.trim();
  if (!trimmed || trimmed !== filename) {
    throw new Error('Invalid asset filename.');
  }
  if (URL_SCHEME_RE.test(filename) || filename.includes('://')) {
    throw new Error('URLs are not allowed in asset_import.');
  }
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..') || path.isAbsolute(filename)) {
    throw new Error('Arbitrary paths are not allowed; provide a filename only.');
  }
  return filename;
}

function decodeBase64Chunk(raw: string): Buffer {
  const normalized = raw.replace(/[\r\n\t ]+/g, '');
  if (!normalized || normalized.length % 4 !== 0 || !BASE64_RE.test(normalized)) {
    throw new Error('Invalid base64 chunk.');
  }
  const decoded = Buffer.from(normalized, 'base64');
  if (decoded.length === 0) {
    throw new Error('Asset chunk cannot be empty.');
  }
  return decoded;
}

function addAssetRef(refs: Map<string, Set<string>>, rawTarget: string, location: string): void {
  let stripped = rawTarget.trim().split(/[?#]/, 1)[0]?.replace(/^\.\//, '').replace(/^\/+/, '') ?? '';
  if (!stripped || /^(?:[a-z]+:|\/\/)/i.test(rawTarget.trim())) return;
  try { stripped = decodeURIComponent(stripped); } catch { /* Report malformed paths below. */ }
  if (!stripped.startsWith('assets/') && !/\.(png|jpe?g|gif|webp)$/i.test(stripped)) return;
  let locations = refs.get(stripped);
  if (!locations) {
    locations = new Set<string>();
    refs.set(stripped, locations);
  }
  locations.add(location);
}

function collectMarkdownAssetRefs(refs: Map<string, Set<string>>, content: string, docPath: string): void {
  MARKDOWN_LINK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKDOWN_LINK_RE.exec(content)) !== null) {
    const target = match[2] ?? match[3];
    if (target) addAssetRef(refs, target, docPath);
  }
  HTML_SRC_RE.lastIndex = 0;
  while ((match = HTML_SRC_RE.exec(content)) !== null) {
    const target = match[1] ?? match[2];
    if (target) addAssetRef(refs, target, docPath);
  }
}

function collectBoardSectionRefs(refs: Map<string, Set<string>>, sections: PlanningBoardSection[]): void {
  for (const section of sections) {
    if (section.cover) {
      addAssetRef(refs, section.cover, `board.sections[${section.id}].cover`);
    }
    for (const item of section.items ?? []) {
      if (item.media) {
        item.media.forEach((entry, index) => {
          addAssetRef(refs, entry.path, `board.items[${item.id}].media[${index}]`);
        });
      }
      if (item.compare) {
        addAssetRef(refs, item.compare.before, `board.items[${item.id}].compare.before`);
        addAssetRef(refs, item.compare.after, `board.items[${item.id}].compare.after`);
      }
    }
    if (section.children?.length) {
      collectBoardSectionRefs(refs, section.children);
    }
  }
}

export function createAssetRunner(store: PlanningStore, options: AssetRunnerOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const uploadTtlMs = options.uploadTtlMs ?? DEFAULT_ASSET_UPLOAD_TTL_MS;
  const maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_ASSET_UPLOAD_BYTES;
  const maxChatPendingBytes = options.maxChatPendingBytes ?? DEFAULT_MAX_CHAT_PENDING_BYTES;
  const maxGlobalPendingBytes = options.maxGlobalPendingBytes ?? DEFAULT_MAX_GLOBAL_PENDING_BYTES;
  const maxPendingUploadsPerChat = options.maxPendingUploadsPerChat ?? DEFAULT_MAX_PENDING_UPLOADS_PER_CHAT;

  const uploadsByChat = new Map<string, Map<string, UploadSession>>();

  function pruneExpired(currentTime: number): void {
    for (const [chatId, sessions] of uploadsByChat.entries()) {
      for (const [uploadId, session] of sessions.entries()) {
        if (currentTime - session.updatedAt >= uploadTtlMs) {
          sessions.delete(uploadId);
        }
      }
      if (sessions.size === 0) {
        uploadsByChat.delete(chatId);
      }
    }
  }

  function pendingBytesForChat(chatId: string): number {
    const sessions = uploadsByChat.get(chatId);
    if (!sessions) return 0;
    let total = 0;
    for (const session of sessions.values()) {
      total += session.totalBytes;
    }
    return total;
  }

  function globalPendingBytes(): number {
    let total = 0;
    for (const sessions of uploadsByChat.values()) {
      for (const session of sessions.values()) {
        total += session.totalBytes;
      }
    }
    return total;
  }

  function deleteSession(chatId: string, uploadId: string): void {
    const sessions = uploadsByChat.get(chatId);
    if (!sessions) return;
    sessions.delete(uploadId);
    if (sessions.size === 0) {
      uploadsByChat.delete(chatId);
    }
  }

  async function handleAssetImport(link: Link, args: Args, signal: AbortSignal) {
    const filename = assertSafeAssetFilename(args.filename as string);
    const mimeType = args.mimeType as string;
    const expectedMime = planningMime(filename);
    if (expectedMime === 'application/octet-stream' || expectedMime !== mimeType) {
      throw new Error('Unsupported MIME type or filename extension.');
    }

    const chunkIndex = typeof args.chunkIndex === 'number' ? args.chunkIndex : 0;
    const totalChunks = typeof args.totalChunks === 'number' ? args.totalChunks : 1;
    if (chunkIndex >= totalChunks) {
      throw new Error('chunkIndex must be less than totalChunks.');
    }

    const chunkBytes = decodeBase64Chunk(args.data as string);
    const currentTime = now();
    pruneExpired(currentTime);

    const rawUploadId = args.uploadId as string | undefined;
    if (rawUploadId !== undefined && !UPLOAD_ID_RE.test(rawUploadId)) {
      throw new Error('Invalid uploadId.');
    }

    if (totalChunks === 1 && rawUploadId === undefined) {
      if (chunkBytes.length > maxUploadBytes) {
        throw new Error('Asset exceeds maximum upload size limit.');
      }
      assertNotAborted(signal);
      const file = await store.importAsset(link.workspaceId, link.planId!, {
        filename,
        mimeType,
        stream: Readable.from([chunkBytes]),
      });
      assertNotAborted(signal);
      return { status: 'completed', file };
    }

    const chatId = link.id;
    let chatSessions = uploadsByChat.get(chatId);
    const uploadId = rawUploadId ?? (chunkIndex === 0 ? randomUUID() : '');
    if (!uploadId) {
      throw new Error('uploadId is required for subsequent chunks.');
    }

    let session = chatSessions?.get(uploadId);
    if (!session) {
      if (chunkIndex !== 0) {
        throw new Error('Upload session expired or not found.');
      }
      if (chunkBytes.length > maxUploadBytes) {
        throw new Error('Asset exceeds maximum upload size limit.');
      }
      if ((chatSessions?.size ?? 0) >= maxPendingUploadsPerChat) {
        throw new Error('Too many pending asset uploads for this chat.');
      }
      if (pendingBytesForChat(chatId) + chunkBytes.length > maxChatPendingBytes) {
        throw new Error('Pending asset upload bytes exceed per-chat limit.');
      }
      if (globalPendingBytes() + chunkBytes.length > maxGlobalPendingBytes) {
        throw new Error('Pending asset upload bytes exceed global limit.');
      }
      if (!chatSessions) {
        chatSessions = new Map<string, UploadSession>();
        uploadsByChat.set(chatId, chatSessions);
      }
      session = {
        uploadId,
        chatId,
        workspaceId: link.workspaceId,
        planId: link.planId!,
        filename,
        mimeType,
        totalChunks,
        chunks: new Map([[0, chunkBytes]]),
        totalBytes: chunkBytes.length,
        createdAt: currentTime,
        updatedAt: currentTime,
      };
      chatSessions.set(uploadId, session);
    } else {
      if (
        session.workspaceId !== link.workspaceId ||
        session.planId !== link.planId ||
        session.filename !== filename ||
        session.mimeType !== mimeType ||
        session.totalChunks !== totalChunks
      ) {
        throw new Error('Upload metadata mismatch for uploadId.');
      }
      if (session.chunks.has(chunkIndex)) {
        throw new Error('Duplicate chunk index.');
      }
      if (session.totalBytes + chunkBytes.length > maxUploadBytes) {
        throw new Error('Asset exceeds maximum upload size limit.');
      }
      if (pendingBytesForChat(chatId) + chunkBytes.length > maxChatPendingBytes) {
        throw new Error('Pending asset upload bytes exceed per-chat limit.');
      }
      if (globalPendingBytes() + chunkBytes.length > maxGlobalPendingBytes) {
        throw new Error('Pending asset upload bytes exceed global limit.');
      }
      session.chunks.set(chunkIndex, chunkBytes);
      session.totalBytes += chunkBytes.length;
      session.updatedAt = currentTime;
    }

    if (session.chunks.size < session.totalChunks) {
      return {
        status: 'uploading',
        uploadId,
        chunkIndex,
        totalChunks,
        receivedChunks: session.chunks.size,
        bytesReceived: session.totalBytes,
      };
    }

    const orderedChunks: Buffer[] = [];
    for (let i = 0; i < session.totalChunks; i++) {
      const part = session.chunks.get(i);
      if (!part) {
        throw new Error('Missing chunk in upload session.');
      }
      orderedChunks.push(part);
    }
    const combined = Buffer.concat(orderedChunks, session.totalBytes);
    deleteSession(chatId, uploadId);

    assertNotAborted(signal);
    const file = await store.importAsset(link.workspaceId, link.planId!, {
      filename,
      mimeType,
      stream: Readable.from([combined]),
    });
    assertNotAborted(signal);
    return { status: 'completed', uploadId, file };
  }

  function handleAssetList(link: Link, args: Args) {
    const allFiles = store.listFiles(link.workspaceId, link.planId!);
    const includeDocuments = args.includeDocuments === true;
    const files = includeDocuments ? allFiles : allFiles.filter((file) => file.path.startsWith('assets/'));
    const totalBytes = files.reduce((sum, file) => sum + file.byteSize, 0);
    return {
      planId: link.planId!,
      count: files.length,
      totalBytes,
      files,
    };
  }

  function handleAssetRead(link: Link, args: Args) {
    const assetPath = validatePlanningPath(args.path as string);
    if (!assetPath.startsWith('assets/')) {
      throw new Error('Only assets/ paths can be read with asset_read.');
    }
    const resolved = store.resolveFile(link.workspaceId, link.planId!, assetPath);
    const offset = typeof args.offset === 'number' ? args.offset : 0;
    const length = typeof args.length === 'number' ? args.length : DEFAULT_ASSET_READ_BYTES;

    if (offset >= resolved.byteSize) {
      return {
        path: resolved.path,
        mimeType: resolved.mimeType,
        byteSize: resolved.byteSize,
        offset,
        bytesRead: 0,
        eof: true,
        nextOffset: null,
        encoding: 'base64',
        data: '',
      };
    }

    const toRead = Math.min(length, resolved.byteSize - offset);
    const buffer = Buffer.allocUnsafe(toRead);
    const fd = fs.openSync(resolved.absolutePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let bytesRead = 0;
    try {
      while (bytesRead < toRead) {
        const count = fs.readSync(fd, buffer, bytesRead, toRead - bytesRead, offset + bytesRead);
        if (count === 0) break;
        bytesRead += count;
      }
    } finally {
      fs.closeSync(fd);
    }

    const nextOffset = offset + bytesRead < resolved.byteSize ? offset + bytesRead : null;
    return {
      path: resolved.path,
      mimeType: resolved.mimeType,
      byteSize: resolved.byteSize,
      offset,
      bytesRead,
      eof: nextOffset === null,
      nextOffset,
      encoding: 'base64',
      data: buffer.subarray(0, bytesRead).toString('base64'),
    };
  }

  function handlePlanValidate(link: Link) {
    const workspaceId = link.workspaceId;
    const planId = link.planId!;
    const refs = new Map<string, Set<string>>();

    const boardVersion = store.readBoard(workspaceId, planId);
    if (boardVersion) {
      if (boardVersion.board.cover) {
        addAssetRef(refs, boardVersion.board.cover, 'board.cover');
      }
      collectBoardSectionRefs(refs, boardVersion.board.sections);
    }

    const docFiles = store
      .listFiles(workspaceId, planId)
      .filter((file) => file.path === 'plan.md' || (file.path.startsWith('research/') && file.path.endsWith('.md')));

    for (const file of docFiles) {
      const doc = store.readDocument(workspaceId, planId, file.path);
      collectMarkdownAssetRefs(refs, doc.content, file.path);
    }

    const missingAssets: Array<{ path: string; locations: string[] }> = [];
    const invalidAssets: Array<{ path: string; locations: string[]; error: string }> = [];

    for (const assetPath of [...refs.keys()].sort()) {
      const locations = [...refs.get(assetPath)!].sort();
      try {
        if (!assetPath.startsWith('assets/')) {
          invalidAssets.push({ path: assetPath, locations, error: 'Import this image into assets/ and use its returned path.' });
          continue;
        }
        store.resolveFile(workspaceId, planId, assetPath);
      } catch (error) {
        if (error instanceof PlanningError && error.statusCode === 404) {
          missingAssets.push({ path: assetPath, locations });
        } else {
          invalidAssets.push({
            path: assetPath,
            locations,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    return {
      valid: missingAssets.length === 0 && invalidAssets.length === 0,
      planId,
      checkedDocuments: docFiles.length,
      checkedBoard: boardVersion !== null,
      referencedAssets: [...refs.keys()].sort(),
      missingAssets,
      invalidAssets,
    };
  }

  return async (link: Link, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> => {
    assertNotAborted(signal);
    if (!link || !link.workspaceId || !link.planId) {
      throw new Error('Plan ID is required for asset tools.');
    }
    validateToolArgs(name, args);

    switch (name) {
      case 'asset_import':
        return handleAssetImport(link, args, signal);
      case 'asset_list':
        return handleAssetList(link, args);
      case 'asset_read':
        return handleAssetRead(link, args);
      case 'plan_validate':
        return handlePlanValidate(link);
      default:
        throw new Error(`Unknown asset tool: ${name}`);
    }
  };
}

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { validateConversations, type PlanningConversation } from './planning-conversations';
import { applyBoardEdits, canAutoMergeBoardEdits, parseBoardEdits } from './planning-board-edits';

export const MAX_PLANNING_DOCUMENT_BYTES = 4 * 1024 * 1024;
export const MAX_PLANNING_ASSET_BYTES = 512 * 1024 * 1024;
export const MAX_PLANNING_CHAT_REQUEST_BYTES = 1024 * 1024;
export const MAX_PLANNING_BOARD_BYTES = 1024 * 1024;
export const MAX_PLANNING_BOARD_BODY_BYTES = 256 * 1024;
export const MAX_PLANNING_BOARD_DEPTH = 4;
export const MAX_PLANNING_BOARD_NODES = 500;
const CHAT_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Shared by store instances in this gateway; a cancelled turn may still be spawning.
const activeChatRequests = new Set<string>();
const MAX_FILES = 2000;
const MAX_CHAT_BYTES = 16 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 1024 * 1024 * 1024;
export interface PlanningCollaborator {
  userId: string;
  displayName: string;
  email: string;
  avatarUrl?: string | null;
  color: string;
  role: 'owner' | 'editor' | 'viewer';
}
export interface PlanningSyncMetadata {
  mode: 'auto';
  lastSyncedAt?: string | null;
  serverRevision?: number | null;
  pendingOps: number;
}
export interface PlanningDocument {
  schemaVersion: 1 | 2;
  id: string;
  workspaceId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  status: 'draft' | 'ready';
  pinned: boolean;
  archivedAt: string | null;
  sharedMirror?: boolean;
  collaborators?: PlanningCollaborator[];
  sync?: PlanningSyncMetadata;
}
export interface PlanningMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  createdAt: string;
  turnId?: string;
  catalogId?: string;
  /** Versioned planning-controller journal data; never native provider credentials. */
  planningChat?: Record<string, unknown>;
}
export interface PlanningFile { path: string; byteSize: number; mimeType: string; }
export type PlanningBoardKind =
  | 'section'
  | 'gallery'
  | 'comparison'
  | 'checklist'
  | 'research'
  | 'note'
  | 'timeline'
  | 'rules'
  | 'risks'
  | 'decisions'
  | 'metrics'
  | 'roadmap';
export type PlanningBoardStatus = 'idea' | 'in-progress' | 'review' | 'done' | 'blocked';
export type PlanningBoardCompareMode = 'slider' | 'side-by-side';
export type PlanningBoardVerdict = 'pass' | 'warn' | 'fail' | 'info';
export type PlanningBoardRuleSeverity = 'must' | 'should' | 'info';
export type PlanningBoardRiskImpact = 'low' | 'medium' | 'high' | 'critical';
export type PlanningBoardRiskLikelihood = 'low' | 'medium' | 'high';
export type PlanningBoardDecisionState = 'proposed' | 'accepted' | 'superseded' | 'rejected';
export type PlanningBoardMetricTrend = 'up' | 'down' | 'flat';
export interface PlanningBoardAuthor {
  userId: string;
  displayName: string;
  avatarUrl?: string | null;
  agentModel?: string;
}
export interface PlanningBoardItemUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  model?: string;
  provider?: string;
}
export interface PlanningBoardItemMetric {
  value: string;
  target?: string;
  unit?: string;
  trend?: PlanningBoardMetricTrend;
  progress?: number;
}
export interface PlanningBoardItemMeta {
  commitRef?: string;
  branch?: string;
  testSummary?: string;
  verdict?: PlanningBoardVerdict;
  tags?: string[];
  usage?: PlanningBoardItemUsage;
  durationMs?: number;
  startedAt?: string;
  severity?: PlanningBoardRuleSeverity;
  scope?: string[];
  enforcement?: string;
  impact?: PlanningBoardRiskImpact;
  likelihood?: PlanningBoardRiskLikelihood;
  mitigation?: string;
  killSwitch?: string;
  decisionState?: PlanningBoardDecisionState;
  rationale?: string;
  alternatives?: string[];
  metric?: PlanningBoardItemMetric;
  phase?: string;
  targetDate?: string;
  progress?: number;
}
export interface PlanningBoardAttachment {
  id: string;
  path: string;
  remoteUrl?: string;
  caption?: string;
  width?: number;
  height?: number;
  sha256?: string;
}
export interface PlanningBoardMedia { path: string; alt?: string; label?: string; }
export interface PlanningBoardCompare { mode: PlanningBoardCompareMode; before: string; after: string; }
export interface PlanningBoardItem {
  id: string; title: string; status?: PlanningBoardStatus; body?: string;
  media?: PlanningBoardMedia[]; compare?: PlanningBoardCompare; prompt?: string; source?: string;
  createdAt?: string; updatedAt?: string;
  createdBy?: PlanningBoardAuthor; updatedBy?: PlanningBoardAuthor;
  meta?: PlanningBoardItemMeta;
  attachments?: PlanningBoardAttachment[];
  corrupt?: boolean; bodyError?: string;
}
export interface PlanningBoardSection {
  id: string; title: string; kind: PlanningBoardKind; status?: PlanningBoardStatus;
  summary?: string; cover?: string; body?: string;
  children?: PlanningBoardSection[]; items?: PlanningBoardItem[];
  corrupt?: boolean; bodyError?: string;
}
export interface PlanningBoardError {
  nodeId: string;
  kind: 'section' | 'item';
  title: string;
  bodyPath: string;
  error: string;
}
export interface PlanningBoardHealth {
  corruptCount: number;
  errors: PlanningBoardError[];
}
export interface PlanningHistoryEntry {
  id: string;
  kind: 'board' | 'document';
  targetPath: string;
  createdAt: string;
  byteSize: number;
  revision?: string;
  source?: string;
  summary?: string;
}
export type PlanningCoverFit = 'cover' | 'logo' | 'contain';
export type PlanningNavFont = 'inherit' | 'sans' | 'editorial' | 'mono' | 'display' | 'rounded';
export type PlanningNavSize = 'xs' | 'sm' | 'md' | 'lg';
export type PlanningNavWeight = 'normal' | 'medium' | 'semibold' | 'bold';

export interface PlanningAppearance {
  font: 'sans' | 'editorial' | 'mono';
  accent: 'default' | 'blue' | 'sage' | 'amber' | 'rose';
  density: 'comfortable' | 'compact';
  navFont?: PlanningNavFont;
  navSize?: PlanningNavSize;
  navWeight?: PlanningNavWeight;
}
export interface PlanningBoard {
  schemaVersion: 1 | 2; planId: string; updatedAt: string; sections: PlanningBoardSection[];
  title?: string; summary?: string; cover?: string; coverFit?: PlanningCoverFit; navLabel?: string; versionLabel?: string; appearance?: PlanningAppearance;
  boardHealth?: PlanningBoardHealth;
}
export interface PlanningBoardVersion { board: PlanningBoard; revision: string; }
export interface PlanningBoardOutlineSection { id: string; title: string; level: 2 | 3; body: string; }
export interface PlanningBoardOutline { sourceDocument: 'plan.md'; revision: string; sections: PlanningBoardOutlineSection[]; }
interface StoredBoardMedia extends PlanningBoardMedia {}
interface StoredBoardCompare extends PlanningBoardCompare {}
interface StoredBoardItem {
  id: string; title: string; status?: PlanningBoardStatus; bodyPath: string;
  media?: StoredBoardMedia[]; compare?: StoredBoardCompare; prompt?: string; source?: string;
  createdAt?: string; updatedAt?: string;
  createdBy?: PlanningBoardAuthor; updatedBy?: PlanningBoardAuthor;
  meta?: PlanningBoardItemMeta;
  attachments?: PlanningBoardAttachment[];
}
interface StoredBoardSection {
  id: string; title: string; kind: PlanningBoardKind; status?: PlanningBoardStatus;
  summary?: string; cover?: string; bodyPath: string;
  children?: StoredBoardSection[]; items?: StoredBoardItem[];
}
interface StoredBoard {
  schemaVersion: 1 | 2; planId: string; updatedAt: string; sections: StoredBoardSection[];
  title?: string; summary?: string; cover?: string; coverFit?: PlanningCoverFit; navLabel?: string; versionLabel?: string; appearance?: PlanningAppearance;
}
const BOARD_KINDS: PlanningBoardKind[] = [
  'section',
  'gallery',
  'comparison',
  'checklist',
  'research',
  'note',
  'timeline',
  'rules',
  'risks',
  'decisions',
  'metrics',
  'roadmap',
];
const BOARD_STATUSES: PlanningBoardStatus[] = ['idea', 'in-progress', 'review', 'done', 'blocked'];
const BOARD_VERDICTS: PlanningBoardVerdict[] = ['pass', 'warn', 'fail', 'info'];
const BOARD_RULE_SEVERITIES: PlanningBoardRuleSeverity[] = ['must', 'should', 'info'];
const BOARD_RISK_IMPACTS: PlanningBoardRiskImpact[] = ['low', 'medium', 'high', 'critical'];
const BOARD_RISK_LIKELIHOODS: PlanningBoardRiskLikelihood[] = ['low', 'medium', 'high'];
const BOARD_DECISION_STATES: PlanningBoardDecisionState[] = ['proposed', 'accepted', 'superseded', 'rejected'];
const BOARD_METRIC_TRENDS: PlanningBoardMetricTrend[] = ['up', 'down', 'flat'];
const BOARD_META_KEYS = new Set([
  'commitRef',
  'branch',
  'testSummary',
  'verdict',
  'tags',
  'usage',
  'durationMs',
  'startedAt',
  'severity',
  'scope',
  'enforcement',
  'impact',
  'likelihood',
  'mitigation',
  'killSwitch',
  'decisionState',
  'rationale',
  'alternatives',
  'metric',
  'phase',
  'targetDate',
  'progress',
]);
const BOARD_USAGE_KEYS = new Set([
  'inputTokens',
  'outputTokens',
  'cachedTokens',
  'reasoningTokens',
  'totalTokens',
  'costUsd',
  'model',
  'provider',
]);
const BOARD_METRIC_KEYS = new Set(['value', 'target', 'unit', 'trend', 'progress']);
const BOARD_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const COLLABORATOR_PALETTE = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#14b8a6', '#f97316'];
export function deterministicCollaboratorColor(seed: string): string {
  const digest = createHash('sha256').update(seed || 'atris').digest();
  return COLLABORATOR_PALETTE[digest[0] % COLLABORATOR_PALETTE.length];
}
export function parseImageDimensions(bytes: Buffer, mime: string): { width?: number; height?: number } {
  try {
    if (mime === 'image/png' && bytes.length >= 24) {
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      if (width > 0 && height > 0 && width <= 32768 && height <= 32768) return { width, height };
    } else if (mime === 'image/gif' && bytes.length >= 10) {
      const width = bytes.readUInt16LE(6);
      const height = bytes.readUInt16LE(8);
      if (width > 0 && height > 0 && width <= 32768 && height <= 32768) return { width, height };
    } else if (mime === 'image/jpeg' && bytes.length >= 4) {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) { offset += 1; continue; }
        const marker = bytes[offset + 1];
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const length = bytes.readUInt16BE(offset + 2);
        if (length < 2) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          if (offset + 9 <= bytes.length) {
            const height = bytes.readUInt16BE(offset + 5);
            const width = bytes.readUInt16BE(offset + 7);
            if (width > 0 && height > 0 && width <= 32768 && height <= 32768) return { width, height };
          }
          break;
        }
        offset += 2 + length;
      }
    } else if (mime === 'image/webp' && bytes.length >= 30) {
      const chunk = bytes.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8X' && bytes.length >= 30) {
        const width = 1 + bytes.readUIntLE(24, 3);
        const height = 1 + bytes.readUIntLE(27, 3);
        if (width > 0 && height > 0 && width <= 32768 && height <= 32768) return { width, height };
      } else if (chunk === 'VP8 ' && bytes.length >= 30) {
        const width = bytes.readUInt16LE(26) & 0x3fff;
        const height = bytes.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0 && width <= 32768 && height <= 32768) return { width, height };
      } else if (chunk === 'VP8L' && bytes.length >= 25) {
        const bits = bytes.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0 && width <= 32768 && height <= 32768) return { width, height };
      }
    }
  } catch { /* Non-fatal dimension sniff */ }
  return {};
}
export interface PlanningExecution {
  schemaVersion: 1;
  id: string;
  workspaceId: string;
  planId: string;
  target: 'manual' | 'orchestrator';
  createdAt: string;
  status: 'prepared' | 'linked';
  targetId?: string;
  boardRevision?: string;
  files: Array<PlanningFile & { sha256: string }>;
}
export class PlanningError extends Error {
  constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_PLANNING_REQUEST') { super(message); }
}
function fail(message: string, status = 400, code?: string): never { throw new PlanningError(message, status, code); }
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const now = () => new Date().toISOString();
function identifier(value: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(value)) fail('Invalid identifier.');
  return value;
}
function safeName(value: string): string {
  if (typeof value !== 'string' || !value || value.length > 180 || /[\\/:<>"|?*\x00-\x1f\x7f]/.test(value)
    || value.startsWith('.') || /[. ]$/.test(value) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) fail('Expected a safe filename.');
  return value;
}
export function validatePlanningPath(value: string, documentsOnly = false): string {
  if (typeof value !== 'string' || value.length > 512 || value.includes('\\')) fail('Invalid planning file path.');
  const parts = value.split('/');
  parts.forEach(safeName);
  if (value !== 'plan.md' && !(parts.length >= 2 && (parts[0] === 'research' || (!documentsOnly && parts[0] === 'assets')))) fail('Only plan.md, research and assets files are accessible.');
  if (parts.length > 8 || (documentsOnly && !/\.md$/i.test(value))) fail('Expected a Markdown document path.');
  return value;
}
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }

/** Walk every component; never follow descendant symlinks/junctions or hard-linked files. */
function assertPathWithin(safeRoot: string, candidate: string): string {
  const resolvedRoot = path.resolve(safeRoot);
  const resolvedCandidate = path.resolve(candidate);
  if (resolvedCandidate !== resolvedRoot && !resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)) {
    fail('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
  }
  return resolvedCandidate;
}

function contained(root: string, relative: string, makeParents = false): string {
  if (fs.lstatSync(root).isSymbolicLink() || fs.realpathSync(root) !== root || !fs.statSync(root).isDirectory()) {
    throw new PlanningError('Unsafe planning root.', 409, 'UNSAFE_PLANNING_PATH');
  }
  const safeRoot = path.resolve(root);
  const parts = relative.split('/');
  let current = safeRoot;
  const resolvedFinal = path.resolve(safeRoot, ...parts);
  if (resolvedFinal !== safeRoot && !resolvedFinal.startsWith(safeRoot + path.sep)) {
    throw new PlanningError('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
  }
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part === '.' || part === '..' || /[\\/:\x00-\x1f]/.test(part)) {
      throw new PlanningError('Unsafe planning path.', 400);
    }
    const next = path.resolve(current, part);
    if (!next.startsWith(safeRoot + path.sep)) {
      throw new PlanningError('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
    }
    current = next;
    let stat: fs.Stats;
    try { stat = fs.lstatSync(current); }
    catch (error) {
      if (!missing(error)) throw error;
      if (i === parts.length - 1) return current;
      if (!makeParents) throw new PlanningError('Planning file not found.', 404, 'PLANNING_FILE_NOT_FOUND');
      fs.mkdirSync(current, { mode: 0o700 });
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink() || fs.realpathSync(current) !== current || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))
      || (i < parts.length - 1 && !stat.isDirectory())) {
      throw new PlanningError('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
    }
  }
  return current;
}
function directory(root: string, relative: string): string {
  const result = contained(root, relative, true);
  if (!fs.existsSync(result)) fs.mkdirSync(result, { mode: 0o700 });
  if (!fs.lstatSync(result).isDirectory()) fail('Expected planning directory.', 409);
  return result;
}
function readBytes(root: string, relative: string, max: number): Buffer {
  const filename = assertPathWithin(root, contained(root, relative));
  let stat: fs.Stats;
  try { stat = fs.lstatSync(filename); } catch (error) { if (missing(error)) fail('Planning file not found.', 404, 'PLANNING_FILE_NOT_FOUND'); throw error; }
  if (!stat.isFile()) fail('Expected a planning file.', 409);
  if (stat.size > max) fail('Planning file exceeds the size limit.', 413);
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) fail('Unsafe planning file.', 409);
    if (opened.size > max) fail('Planning file exceeds the size limit.', 413);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, max + 1 - total));
      const count = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!count) break;
      total += count;
      if (total > max) fail('Planning file exceeds the size limit.', 413);
      chunks.push(chunk.subarray(0, count));
    }
    return Buffer.concat(chunks, total);
  } finally { fs.closeSync(fd); }
}
function text(data: Buffer): string {
  if (data.length >= 2 && ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff))) {
    fail('Document is UTF-16 encoded; convert to UTF-8.');
  }
  const body = data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? data.subarray(3) : data;
  if (body.includes(0) || !Buffer.from(body.toString('utf8')).equals(body)) fail('Document must be UTF-8 without NUL bytes.');
  return body.toString('utf8');
}
export function assertValidUtf8Text(value: string, message = 'Document must be UTF-8 without NUL bytes.'): string {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.from(value, 'utf8').toString('utf8') !== value) {
    fail(message);
  }
  return value;
}
function sanitizeUtf8Bytes(data: Buffer): string {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return data.subarray(2).toString('utf16le').replace(/\0/g, '');
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    const body = data.subarray(2);
    const swapped = Buffer.allocUnsafe(body.length - (body.length % 2));
    for (let i = 0; i + 1 < body.length; i += 2) {
      swapped[i] = body[i + 1];
      swapped[i + 1] = body[i];
    }
    return swapped.toString('utf16le').replace(/\0/g, '');
  }
  const stripped = (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? data.subarray(3) : data)
    .filter((byte) => byte !== 0);
  return Buffer.from(stripped).toString('utf8');
}
function atomic(root: string, relative: string, data: string | Buffer): void {
  const filename = assertPathWithin(root, contained(root, relative, true));
  if (fs.existsSync(filename) && !fs.lstatSync(filename).isFile()) fail('Expected a planning file.', 409);
  const temporary = assertPathWithin(root, `${filename}.tmp-${randomUUID()}`);
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    contained(root, relative);
    fs.renameSync(temporary, filename);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
function json<T>(root: string, relative: string, max = 1024 * 1024): T {
  try { return JSON.parse(text(readBytes(root, relative, max))) as T; }
  catch (error) { if (error instanceof SyntaxError) fail('Planning JSON is invalid; existing files were preserved.', 409, 'INVALID_PLANNING_DATA'); throw error; }
}
function writeJson(root: string, relative: string, value: unknown): void { atomic(root, relative, `${JSON.stringify(value, null, 2)}\n`); }
function fileDigest(filename: string, maximum: number): { byteSize: number; sha256: string } {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum) fail('Unsafe or oversized snapshot file.', 409, 'EXECUTION_CHANGED');
    const digest = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let byteSize = 0;
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      byteSize += count;
      if (byteSize > maximum) fail('Snapshot changed during read.', 409, 'EXECUTION_CHANGED');
      digest.update(buffer.subarray(0, count));
    }
    const after = fs.fstatSync(fd);
    if (stat.size !== byteSize || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) fail('Snapshot changed during read.', 409, 'EXECUTION_CHANGED');
    return { byteSize, sha256: digest.digest('hex') };
  } finally { fs.closeSync(fd); }
}
const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf', '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
};
export function planningMime(filename: string): string { return MIME[path.extname(filename).toLowerCase()] || 'application/octet-stream'; }
export function sniffImageMime(sample: Buffer): string | null {
  if (sample.length >= 8 && sample.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (sample.length >= 3 && sample[0] === 255 && sample[1] === 216 && sample[2] === 255) return 'image/jpeg';
  if (sample.length >= 6 && /^GIF8[79]a$/.test(sample.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (sample.length >= 12 && sample.subarray(0, 4).toString('ascii') === 'RIFF' && sample.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}
function validateMime(sample: Buffer, mime: string): void {
  const ascii = (start: number, end: number) => sample.subarray(start, end).toString('ascii');
  const checks: Record<string, boolean> = {
    'image/png': sample.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'image/jpeg': sample[0] === 255 && sample[1] === 216 && sample[2] === 255,
    'image/gif': /^GIF8[79]a$/.test(ascii(0, 6)),
    'image/webp': ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP',
    'application/pdf': ascii(0, 5) === '%PDF-',
    'video/mp4': ascii(4, 8) === 'ftyp', 'video/quicktime': ['ftyp', 'moov', 'mdat', 'wide'].includes(ascii(4, 8)),
    'video/webm': sample.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163])),
    'audio/mpeg': ascii(0, 3) === 'ID3' || (sample[0] === 255 && (sample[1] & 224) === 224),
    'audio/wav': ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE', 'audio/ogg': ascii(0, 4) === 'OggS',
  };
  if (mime in checks && !checks[mime]) fail('File bytes do not match the declared MIME type.');
}
const BOARD_CONTENT_PREFIX = 'board/content/';
const boardBodyPath = (id: string) => `${BOARD_CONTENT_PREFIX}${id}.md`;
function boardId(value: unknown): string {
  if (typeof value !== 'string' || !BOARD_ID.test(value)) fail('Board node IDs must be 1-80 letters, digits, hyphens or underscores.');
  return value;
}
function boardTitle(value: unknown, field = 'Board node title'): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\x00-\x1f\x7f]/.test(value)) fail(`${field} must be 1-200 characters.`);
  return value.trim();
}
function boardKind(value: unknown): PlanningBoardKind {
  if (value === undefined) return 'section';
  if (typeof value !== 'string' || !BOARD_KINDS.includes(value as PlanningBoardKind)) fail('Invalid board section kind.');
  return value as PlanningBoardKind;
}
function boardStatus(value: unknown): PlanningBoardStatus | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !BOARD_STATUSES.includes(value as PlanningBoardStatus)) fail('Invalid board status.');
  return value as PlanningBoardStatus;
}
function boardText(value: unknown, field: string, maximum = MAX_PLANNING_BOARD_BODY_BYTES): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail(`${field} must be text.`);
  if (Buffer.byteLength(value) > maximum) fail(`${field} exceeds the size limit.`, 413);
  if (text(Buffer.from(value)) !== value) fail(`${field} must be valid UTF-8 text.`);
  return value;
}
function boardAsset(value: unknown, field: string): string {
  if (typeof value !== 'string') fail(`${field} must be an assets/ path.`);
  const relative = validatePlanningPath(value);
  if (!relative.startsWith('assets/')) fail(`${field} must be an assets/ path.`);
  return relative;
}
function boardMedia(value: unknown): StoredBoardMedia[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 24) fail('Board media must be an array of at most 24 entries.');
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('Invalid board media entry.');
    const media = entry as Record<string, unknown>;
    return {
      path: boardAsset(media.path, 'Media path'),
      ...(media.alt === undefined ? {} : { alt: boardText(media.alt, 'Media alt text', 300) }),
      ...(media.label === undefined ? {} : { label: boardText(media.label, 'Media label', 100) }),
    };
  });
}
function boardCompare(value: unknown): StoredBoardCompare | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Invalid board comparison.');
  const compare = value as Record<string, unknown>;
  if (compare.mode !== 'slider' && compare.mode !== 'side-by-side') fail('Comparison mode must be slider or side-by-side.');
  return { mode: compare.mode, before: boardAsset(compare.before, 'Comparison before image'), after: boardAsset(compare.after, 'Comparison after image') };
}
function boardSource(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 2048) fail('Board source must be an absolute URL.');
  let parsed: URL;
  try { parsed = new URL(value); } catch { fail('Board source must be an absolute URL.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') fail('Board source must use http or https.');
  return value;
}
function boardIsoTimestamp(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 64 || !Number.isFinite(Date.parse(value))) {
    fail(`${field} must be an ISO-8601 timestamp.`);
  }
  return value;
}
const BOARD_ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
function boardIso8601(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 64 || !BOARD_ISO_8601.test(value) || !Number.isFinite(Date.parse(value))) {
    fail(`${field} must be an ISO-8601 timestamp.`);
  }
  return value;
}
const MAX_BOARD_DURATION_MS = 2_592_000_000;
function boardOptionalDurationMs(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > MAX_BOARD_DURATION_MS) {
    fail(`${field} must be a non-negative integer at most ${MAX_BOARD_DURATION_MS}.`);
  }
  return value;
}
function boardAuthor(value: unknown, field: string): PlanningBoardAuthor | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) fail(`Invalid ${field}.`);
  const raw = value as Record<string, unknown>;
  if (typeof raw.userId !== 'string' || !raw.userId.trim() || raw.userId.length > 128 || /[\x00-\x1f\x7f]/.test(raw.userId)) {
    fail(`${field}.userId is invalid.`);
  }
  if (typeof raw.displayName !== 'string' || !raw.displayName.trim() || raw.displayName.length > 200 || /[\x00-\x1f\x7f]/.test(raw.displayName)) {
    fail(`${field}.displayName is invalid.`);
  }
  const avatarUrl = raw.avatarUrl === undefined || raw.avatarUrl === null
    ? (raw.avatarUrl === null ? null : undefined)
    : (() => {
        if (typeof raw.avatarUrl !== 'string' || raw.avatarUrl.length > 2048 || /[\x00-\x1f\x7f]/.test(raw.avatarUrl)) {
          fail(`${field}.avatarUrl is invalid.`);
        }
        return raw.avatarUrl;
      })();
  const agentModel = raw.agentModel === undefined || raw.agentModel === null || raw.agentModel === ''
    ? undefined
    : (() => {
        if (typeof raw.agentModel !== 'string' || raw.agentModel.length > 128 || /[\x00-\x1f\x7f]/.test(raw.agentModel)) {
          fail(`${field}.agentModel is invalid.`);
        }
        return raw.agentModel.trim();
      })();
  return {
    userId: raw.userId.trim(),
    displayName: raw.displayName.trim(),
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    ...(agentModel ? { agentModel } : {}),
  };
}
function boardByteString(value: unknown, field: string, maxBytes: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') fail(`${field} must be text.`);
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return undefined;
  if (Buffer.byteLength(cleaned, 'utf8') > maxBytes) fail(`${field} must be at most ${maxBytes} bytes.`);
  return cleaned;
}
function boardOptionalTokenCount(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > 1_000_000_000) {
    fail(`${field} must be a non-negative integer at most 1000000000.`);
  }
  return value;
}
function boardOptionalProgress(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    fail(`${field} must be a number between 0 and 100.`);
  }
  return value;
}
function boardOptionalEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) fail(`Invalid ${field}.`);
  return value as T;
}
function boardStringArray(value: unknown, field: string, maxEntries: number, maxBytes: number, dedupeCaseInsensitive = false): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > maxEntries) fail(`${field} must contain at most ${maxEntries} entries.`);
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const item = boardByteString(entry, field, maxBytes);
    if (!item) continue;
    const key = dedupeCaseInsensitive ? item.toLowerCase() : item;
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(item);
  }
  return cleaned.length ? cleaned : undefined;
}
function boardItemUsage(value: unknown): PlanningBoardItemUsage | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) fail('Invalid item meta usage.');
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!BOARD_USAGE_KEYS.has(key)) fail(`Unknown item meta usage key: ${key}.`);
  }
  const inputTokens = boardOptionalTokenCount(raw.inputTokens, 'Usage inputTokens');
  const outputTokens = boardOptionalTokenCount(raw.outputTokens, 'Usage outputTokens');
  const cachedTokens = boardOptionalTokenCount(raw.cachedTokens, 'Usage cachedTokens');
  const reasoningTokens = boardOptionalTokenCount(raw.reasoningTokens, 'Usage reasoningTokens');
  const totalTokens = boardOptionalTokenCount(raw.totalTokens, 'Usage totalTokens');
  const costUsd = raw.costUsd === undefined || raw.costUsd === null
    ? undefined
    : (() => {
        if (typeof raw.costUsd !== 'number' || !Number.isFinite(raw.costUsd) || raw.costUsd < 0 || raw.costUsd > 100_000) {
          fail('Usage costUsd must be a non-negative finite number at most 100000.');
        }
        return raw.costUsd;
      })();
  const model = boardByteString(raw.model, 'Usage model', 128);
  const provider = boardByteString(raw.provider, 'Usage provider', 64);
  const out: PlanningBoardItemUsage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}
function boardItemMetric(value: unknown): PlanningBoardItemMetric | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) fail('Invalid item meta metric.');
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!BOARD_METRIC_KEYS.has(key)) fail(`Unknown item meta metric key: ${key}.`);
  }
  const metricValue = boardByteString(raw.value, 'Metric value', 64);
  if (!metricValue) fail('Metric value is required and must be non-empty text (max 64 bytes).');
  const target = boardByteString(raw.target, 'Metric target', 64);
  const unit = boardByteString(raw.unit, 'Metric unit', 32);
  const trend = boardOptionalEnum(raw.trend, BOARD_METRIC_TRENDS, 'item meta metric trend');
  const progress = boardOptionalProgress(raw.progress, 'Metric progress');
  return {
    value: metricValue,
    ...(target ? { target } : {}),
    ...(unit ? { unit } : {}),
    ...(trend ? { trend } : {}),
    ...(progress !== undefined ? { progress } : {}),
  };
}
function boardItemMeta(value: unknown): PlanningBoardItemMeta | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) fail('Invalid item metadata.');
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!BOARD_META_KEYS.has(key)) fail(`Unknown item meta key: ${key}.`);
  }
  const commitRef = boardOptionalLabel(raw.commitRef, 'Commit reference', 128);
  const branch = boardOptionalLabel(raw.branch, 'Branch name', 200);
  const testSummary = boardText(raw.testSummary, 'Test summary', 500)?.trim() || undefined;
  const verdict = boardOptionalEnum(raw.verdict, BOARD_VERDICTS, 'item meta verdict');
  const tags = raw.tags === undefined || raw.tags === null
    ? undefined
    : (() => {
        if (!Array.isArray(raw.tags) || raw.tags.length > 24) fail('Item meta tags must contain at most 24 entries.');
        const cleaned: string[] = [];
        const seen = new Set<string>();
        for (const tag of raw.tags) {
          const item = boardOptionalLabel(tag, 'Tag', 64);
          if (!item) continue;
          const key = item.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          cleaned.push(item);
        }
        return cleaned.length ? cleaned : undefined;
      })();
  const usage = boardItemUsage(raw.usage);
  const durationMs = boardOptionalDurationMs(raw.durationMs, 'Item meta durationMs');
  const startedAt = boardIso8601(raw.startedAt, 'Item meta startedAt');
  const severity = boardOptionalEnum(raw.severity, BOARD_RULE_SEVERITIES, 'item meta severity');
  const scope = boardStringArray(raw.scope, 'Item meta scope', 16, 48, true);
  const enforcement = boardByteString(raw.enforcement, 'Item meta enforcement', 240);
  const impact = boardOptionalEnum(raw.impact, BOARD_RISK_IMPACTS, 'item meta impact');
  const likelihood = boardOptionalEnum(raw.likelihood, BOARD_RISK_LIKELIHOODS, 'item meta likelihood');
  const mitigation = boardText(raw.mitigation, 'Item meta mitigation', 1200)?.trim() || undefined;
  const killSwitch = boardText(raw.killSwitch, 'Item meta killSwitch', 1200)?.trim() || undefined;
  const decisionState = boardOptionalEnum(raw.decisionState, BOARD_DECISION_STATES, 'item meta decisionState');
  const rationale = boardText(raw.rationale, 'Item meta rationale', 1200)?.trim() || undefined;
  const alternatives = boardStringArray(raw.alternatives, 'Item meta alternatives', 12, 240);
  const metric = boardItemMetric(raw.metric);
  const phase = boardByteString(raw.phase, 'Item meta phase', 64);
  const targetDate = boardByteString(raw.targetDate, 'Item meta targetDate', 64);
  const progress = boardOptionalProgress(raw.progress, 'Item meta progress');
  const out: PlanningBoardItemMeta = {
    ...(commitRef ? { commitRef } : {}),
    ...(branch ? { branch } : {}),
    ...(testSummary ? { testSummary } : {}),
    ...(verdict ? { verdict } : {}),
    ...(tags ? { tags } : {}),
    ...(usage ? { usage } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(severity ? { severity } : {}),
    ...(scope ? { scope } : {}),
    ...(enforcement ? { enforcement } : {}),
    ...(impact ? { impact } : {}),
    ...(likelihood ? { likelihood } : {}),
    ...(mitigation ? { mitigation } : {}),
    ...(killSwitch ? { killSwitch } : {}),
    ...(decisionState ? { decisionState } : {}),
    ...(rationale ? { rationale } : {}),
    ...(alternatives ? { alternatives } : {}),
    ...(metric ? { metric } : {}),
    ...(phase ? { phase } : {}),
    ...(targetDate ? { targetDate } : {}),
    ...(progress !== undefined ? { progress } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}
function boardAttachments(value: unknown): PlanningBoardAttachment[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 32) fail('Board attachments must be an array of at most 32 entries.');
  return value.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('Invalid board attachment entry.');
    const raw = entry as Record<string, unknown>;
    const id = typeof raw.id === 'string' && BOARD_ID.test(raw.id) ? raw.id : `att-${idx + 1}`;
    const assetPath = boardAsset(raw.path, 'Attachment path');
    const remoteUrl = raw.remoteUrl === undefined || raw.remoteUrl === null || raw.remoteUrl === ''
      ? undefined
      : (() => {
          if (typeof raw.remoteUrl !== 'string' || raw.remoteUrl.length > 2048 || /[\x00-\x1f\x7f]/.test(raw.remoteUrl)) {
            fail('Invalid attachment remoteUrl.');
          }
          if (!/^https?:\/\//i.test(raw.remoteUrl) && !raw.remoteUrl.startsWith('/')) {
            fail('Invalid attachment remoteUrl.');
          }
          return raw.remoteUrl;
        })();
    const caption = boardText(raw.caption, 'Attachment caption', 1000);
    const width = raw.width === undefined || raw.width === null
      ? undefined
      : (() => {
          if (typeof raw.width !== 'number' || !Number.isInteger(raw.width) || raw.width < 1 || raw.width > 32768) {
            fail('Invalid attachment width.');
          }
          return raw.width;
        })();
    const height = raw.height === undefined || raw.height === null
      ? undefined
      : (() => {
          if (typeof raw.height !== 'number' || !Number.isInteger(raw.height) || raw.height < 1 || raw.height > 32768) {
            fail('Invalid attachment height.');
          }
          return raw.height;
        })();
    const sha256 = raw.sha256 === undefined || raw.sha256 === null || raw.sha256 === ''
      ? undefined
      : (() => {
          if (typeof raw.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(raw.sha256)) {
            fail('Invalid attachment sha256.');
          }
          return raw.sha256.toLowerCase();
        })();
    return {
      id,
      path: assetPath,
      ...(remoteUrl !== undefined ? { remoteUrl } : {}),
      ...(caption !== undefined ? { caption } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(sha256 !== undefined ? { sha256 } : {}),
    };
  });
}
function boardItemSemanticSignature(item: PlanningBoardItem): string {
  return JSON.stringify({
    title: item.title,
    status: item.status ?? null,
    body: item.body ?? '',
    media: item.media ?? null,
    compare: item.compare ?? null,
    prompt: item.prompt ?? null,
    source: item.source ?? null,
    meta: item.meta ?? null,
    attachments: item.attachments ?? null,
  });
}
export function stampBoardAttribution(
  nextBoard: PlanningBoard,
  previousBoard: PlanningBoard | null,
  actor: PlanningBoardAuthor,
  timestamp = now(),
): PlanningBoard {
  const prevItems = new Map<string, PlanningBoardItem>();
  const indexItems = (sections: PlanningBoardSection[]) => {
    for (const sec of sections) {
      for (const item of sec.items ?? []) prevItems.set(item.id, item);
      if (sec.children) indexItems(sec.children);
    }
  };
  if (previousBoard) indexItems(previousBoard.sections);

  const serverActor = (agentModel?: string): PlanningBoardAuthor => ({
    userId: actor.userId,
    displayName: actor.displayName,
    ...(actor.avatarUrl !== undefined ? { avatarUrl: actor.avatarUrl } : {}),
    ...(agentModel || actor.agentModel ? { agentModel: agentModel || actor.agentModel } : {}),
  });

  const stampSections = (sections: PlanningBoardSection[]): PlanningBoardSection[] =>
    sections.map((section) => ({
      ...section,
      ...(section.items
        ? {
            items: section.items.map((item) => {
              const prev = prevItems.get(item.id);
              const requestedModel = item.updatedBy?.agentModel || item.createdBy?.agentModel;
              if (!prev) {
                const author = serverActor(requestedModel);
                return {
                  ...item,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                  createdBy: author,
                  updatedBy: author,
                };
              }
              const changed = boardItemSemanticSignature(item) !== boardItemSemanticSignature(prev);
              const preservedCreatedBy = prev.createdBy ?? serverActor();
              const preservedCreatedAt = prev.createdAt ?? timestamp;
              if (changed) {
                return {
                  ...item,
                  createdAt: preservedCreatedAt,
                  createdBy: preservedCreatedBy,
                  updatedAt: timestamp,
                  updatedBy: serverActor(requestedModel),
                };
              }
              return {
                ...item,
                createdAt: preservedCreatedAt,
                createdBy: preservedCreatedBy,
                ...(prev.updatedAt ? { updatedAt: prev.updatedAt } : {}),
                ...(prev.updatedBy ? { updatedBy: prev.updatedBy } : {}),
              };
            }),
          }
        : {}),
      ...(section.children ? { children: stampSections(section.children) } : {}),
    }));

  return {
    ...nextBoard,
    schemaVersion: 2,
    sections: stampSections(nextBoard.sections),
  };
}
const BOARD_COVER_FITS: PlanningCoverFit[] = ['cover', 'logo', 'contain'];
const BOARD_NAV_FONTS: PlanningNavFont[] = ['inherit', 'sans', 'editorial', 'mono', 'display', 'rounded'];
const BOARD_NAV_SIZES: PlanningNavSize[] = ['xs', 'sm', 'md', 'lg'];
const BOARD_NAV_WEIGHTS: PlanningNavWeight[] = ['normal', 'medium', 'semibold', 'bold'];

function boardOptionalLabel(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') fail(`${field} must be text.`);
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return undefined;
  if (cleaned.length > maxLength) fail(`${field} must be at most ${maxLength} characters.`);
  return cleaned;
}

function boardCoverFit(value: unknown): PlanningCoverFit | undefined {
  if (typeof value === 'string' && BOARD_COVER_FITS.includes(value as PlanningCoverFit)) {
    return value as PlanningCoverFit;
  }
  return undefined;
}

export function validatePlanningBoard(value: unknown, planId: string): void { normalizeBoard(value, planId); }
function boardAppearance(value: unknown): PlanningAppearance | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Invalid board appearance.');
  const appearance = value as Record<string, unknown>;
  if (!['sans', 'editorial', 'mono'].includes(appearance.font as string)
    || !['default', 'blue', 'sage', 'amber', 'rose'].includes(appearance.accent as string)
    || !['comfortable', 'compact'].includes(appearance.density as string)) fail('Invalid board appearance.');
  if (appearance.navFont !== undefined && (typeof appearance.navFont !== 'string' || !BOARD_NAV_FONTS.includes(appearance.navFont as PlanningNavFont))) {
    fail('Invalid board appearance.');
  }
  if (appearance.navSize !== undefined && (typeof appearance.navSize !== 'string' || !BOARD_NAV_SIZES.includes(appearance.navSize as PlanningNavSize))) {
    fail('Invalid board appearance.');
  }
  if (appearance.navWeight !== undefined && (typeof appearance.navWeight !== 'string' || !BOARD_NAV_WEIGHTS.includes(appearance.navWeight as PlanningNavWeight))) {
    fail('Invalid board appearance.');
  }
  return {
    font: appearance.font as PlanningAppearance['font'],
    accent: appearance.accent as PlanningAppearance['accent'],
    density: appearance.density as PlanningAppearance['density'],
    ...(appearance.navFont === undefined ? {} : { navFont: appearance.navFont as PlanningNavFont }),
    ...(appearance.navSize === undefined ? {} : { navSize: appearance.navSize as PlanningNavSize }),
    ...(appearance.navWeight === undefined ? {} : { navWeight: appearance.navWeight as PlanningNavWeight }),
  };
}
function normalizeBoard(value: unknown, planId: string): { manifest: StoredBoard; bodies: Map<string, string> } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Expected a board object.');
  const input = value as Record<string, unknown>;
  if (input.schemaVersion !== 1 && input.schemaVersion !== 2) fail('Unsupported board schema version.');
  if (input.planId !== planId) fail('Board planId does not match this plan.');
  if (!Array.isArray(input.sections)) fail('Board sections must be an array.');
  const ids = new Set<string>();
  const bodies = new Map<string, string>();
  let nodes = 0;
  const uniqueId = (value: unknown) => {
    const id = boardId(value);
    if (ids.has(id)) fail('Board node IDs must be unique.');
    ids.add(id);
    return id;
  };
  const items = (value: unknown, where: string): StoredBoardItem[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 200) fail(`${where} items must be an array of at most 200.`);
    return value.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('Invalid board item.');
      if (++nodes > MAX_PLANNING_BOARD_NODES) fail('Board exceeds the node limit.', 413);
      const item = entry as Record<string, unknown>;
      const id = uniqueId(item.id);
      const body = boardText(item.body, 'Item body') ?? '';
      if (Buffer.byteLength(body) > MAX_PLANNING_BOARD_BODY_BYTES) fail('Item body exceeds the size limit.', 413);
      bodies.set(id, body);
      const createdAt = boardIsoTimestamp(item.createdAt, 'Item createdAt');
      const updatedAt = boardIsoTimestamp(item.updatedAt, 'Item updatedAt');
      const createdBy = boardAuthor(item.createdBy, 'Item createdBy');
      const updatedBy = boardAuthor(item.updatedBy, 'Item updatedBy');
      const meta = boardItemMeta(item.meta);
      const attachments = boardAttachments(item.attachments);
      return {
        id, title: boardTitle(item.title, 'Item title'), bodyPath: boardBodyPath(id),
        ...(boardStatus(item.status) === undefined ? {} : { status: boardStatus(item.status)! }),
        ...(boardMedia(item.media) === undefined ? {} : { media: boardMedia(item.media)! }),
        ...(boardCompare(item.compare) === undefined ? {} : { compare: boardCompare(item.compare)! }),
        ...(boardText(item.prompt, 'Item prompt', 20_000) === undefined ? {} : { prompt: boardText(item.prompt, 'Item prompt', 20_000)! }),
        ...(boardSource(item.source) === undefined ? {} : { source: boardSource(item.source)! }),
        ...(createdAt === undefined ? {} : { createdAt }),
        ...(updatedAt === undefined ? {} : { updatedAt }),
        ...(createdBy === undefined ? {} : { createdBy }),
        ...(updatedBy === undefined ? {} : { updatedBy }),
        ...(meta === undefined ? {} : { meta }),
        ...(attachments === undefined ? {} : { attachments }),
      };
    });
  };
  const sections = (value: unknown, depth: number, where: string): StoredBoardSection[] => {
    if (!Array.isArray(value) || value.length > 200) fail(`${where} must be an array of at most 200 sections.`);
    if (depth > MAX_PLANNING_BOARD_DEPTH) fail(`Board sections cannot be nested deeper than ${MAX_PLANNING_BOARD_DEPTH} levels.`);
    return value.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('Invalid board section.');
      if (++nodes > MAX_PLANNING_BOARD_NODES) fail('Board exceeds the node limit.', 413);
      const section = entry as Record<string, unknown>;
      const id = uniqueId(section.id);
      const body = boardText(section.body, 'Section body') ?? '';
      if (Buffer.byteLength(body) > MAX_PLANNING_BOARD_BODY_BYTES) fail('Section body exceeds the size limit.', 413);
      bodies.set(id, body);
      const children = section.children === undefined ? undefined : sections(section.children, depth + 1, 'Section children');
      const sectionItems = items(section.items, 'Section');
      return {
        id, title: boardTitle(section.title, 'Section title'), kind: boardKind(section.kind), bodyPath: boardBodyPath(id),
        ...(boardStatus(section.status) === undefined ? {} : { status: boardStatus(section.status)! }),
        ...(boardText(section.summary, 'Section summary', 2000) === undefined ? {} : { summary: boardText(section.summary, 'Section summary', 2000)! }),
        ...(section.cover === undefined ? {} : { cover: boardAsset(section.cover, 'Section cover') }),
        ...(children === undefined ? {} : { children }),
        ...(sectionItems === undefined ? {} : { items: sectionItems }),
      };
    });
  };
  const normalizedSections = sections(input.sections, 1, 'Board sections');
  const title = boardOptionalLabel(input.title, 'Board title', 200);
  const coverFit = boardCoverFit(input.coverFit);
  const navLabel = boardOptionalLabel(input.navLabel, 'Navigation label', 40);
  const versionLabel = boardByteString(input.versionLabel, 'Board versionLabel', 64);
  const appearance = boardAppearance(input.appearance);
  const manifest: StoredBoard = {
    schemaVersion: 2, planId, updatedAt: now(), sections: normalizedSections,
    ...(title === undefined ? {} : { title }),
    ...(input.summary === undefined ? {} : { summary: boardText(input.summary, 'Plan summary', 4000)! }),
    ...(input.cover === undefined ? {} : { cover: boardAsset(input.cover, 'Plan cover') }),
    ...(coverFit === undefined ? {} : { coverFit }),
    ...(navLabel === undefined ? {} : { navLabel }),
    ...(versionLabel === undefined ? {} : { versionLabel }),
    ...(appearance === undefined ? {} : { appearance }),
  };
  let total = Buffer.byteLength(JSON.stringify(manifest));
  for (const body of bodies.values()) total += Buffer.byteLength(body);
  if (total > MAX_PLANNING_BOARD_BYTES) fail('Board exceeds the 1 MiB limit.', 413);
  return { manifest, bodies };
}
function hydrateBoardWithPaths(raw: unknown, root: string, planId: string): { board: PlanningBoard; bodyPaths: string[] } {
  if (!raw || typeof raw !== 'object' || ((raw as StoredBoard).schemaVersion !== 1 && (raw as StoredBoard).schemaVersion !== 2) || (raw as StoredBoard).planId !== planId || !Array.isArray((raw as StoredBoard).sections)) {
    fail('Invalid planning board.', 409, 'INVALID_PLANNING_DATA');
  }
  const errors: PlanningBoardError[] = [];
  const bodyPaths: string[] = [];
  const readBody = (id: string, kind: 'section' | 'item', title: string, storedPath: unknown): { body: string; corrupt?: true; bodyError?: string } => {
    boardId(id);
    const legacyPath = boardBodyPath(id);
    const relative = storedPath === undefined ? legacyPath : storedPath;
    const contentAddressed = typeof relative === 'string'
      ? new RegExp(`^${BOARD_CONTENT_PREFIX}${id}-([a-f0-9]{64})\\.md$`).exec(relative)
      : null;
    if (typeof relative !== 'string' || (relative !== legacyPath && !contentAddressed)) fail('Invalid board body path.', 409, 'INVALID_PLANNING_DATA');
    bodyPaths.push(relative);
    try {
      const filename = contained(root, relative);
      if (!fs.existsSync(filename)) {
        if (relative === legacyPath) return { body: '' };
        fail('Board body is missing.', 409, 'INVALID_PLANNING_DATA');
      }
      const bytes = readBytes(root, relative, MAX_PLANNING_BOARD_BODY_BYTES);
      const decoded = text(bytes);
      if (contentAddressed && hash(bytes) !== contentAddressed[1]) {
        fail('Board body checksum mismatch.', 409, 'INVALID_PLANNING_DATA');
      }
      return { body: decoded };
    } catch (error) {
      if (error instanceof PlanningError && error.code === 'UNSAFE_PLANNING_PATH') throw error;
      const message = error instanceof Error ? error.message : 'Unable to read board body.';
      errors.push({ nodeId: id, kind, title, bodyPath: relative, error: message });
      return { body: '', corrupt: true, bodyError: message };
    }
  };
  const walk = (entries: unknown, depth: number): PlanningBoardSection[] => {
    if (!Array.isArray(entries) || depth > MAX_PLANNING_BOARD_DEPTH) fail('Invalid planning board.', 409, 'INVALID_PLANNING_DATA');
    return entries.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('Invalid planning board.', 409, 'INVALID_PLANNING_DATA');
      const section = entry as Record<string, unknown>;
      if (typeof section.id !== 'string') fail('Invalid planning board.', 409, 'INVALID_PLANNING_DATA');
      const { bodyPath, ...sectionFields } = section;
      const children = section.children === undefined ? undefined : walk(section.children, depth + 1);
      const items = section.items === undefined ? undefined : (section.items as unknown[]);
      if (items !== undefined && !Array.isArray(items)) fail('Invalid planning board.', 409, 'INVALID_PLANNING_DATA');
      const sectionTitle = typeof section.title === 'string' ? section.title : section.id;
      const sectionBody = readBody(section.id, 'section', sectionTitle, bodyPath);
      return {
        ...sectionFields,
        ...sectionBody,
        ...(children === undefined ? {} : { children }),
        ...(items === undefined ? {} : { items: items.map((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item) || typeof (item as Record<string, unknown>).id !== 'string') fail('Invalid planning board.', 409, 'INVALID_PLANNING_DATA');
          const { bodyPath: itemBodyPath, ...node } = item as Record<string, unknown>;
          const itemTitle = typeof node.title === 'string' ? node.title : (node.id as string);
          const itemBody = readBody(node.id as string, 'item', itemTitle, itemBodyPath);
          return { ...node, ...itemBody } as unknown as PlanningBoardItem;
        }) }),
      } as unknown as PlanningBoardSection;
    });
  };
  const stored = raw as StoredBoard;
  const coverFit = boardCoverFit(stored.coverFit);
  const board: PlanningBoard = { schemaVersion: 2, planId, updatedAt: stored.updatedAt, sections: walk(stored.sections, 1),
    ...(stored.title === undefined ? {} : { title: stored.title }),
    ...(stored.summary === undefined ? {} : { summary: stored.summary }),
    ...(stored.cover === undefined ? {} : { cover: stored.cover }),
    ...(coverFit === undefined ? {} : { coverFit }),
    ...(stored.navLabel === undefined ? {} : { navLabel: stored.navLabel }),
    ...(stored.versionLabel === undefined ? {} : { versionLabel: stored.versionLabel }),
    ...(stored.appearance === undefined ? {} : { appearance: stored.appearance }),
    ...(errors.length > 0 ? { boardHealth: { corruptCount: errors.length, errors } } : {}),
  };
  return { board, bodyPaths };
}
function hydrateBoard(raw: unknown, root: string, planId: string): PlanningBoard {
  return hydrateBoardWithPaths(raw, root, planId).board;
}
function boardDigest(manifest: StoredBoard, bodies: Map<string, string>): string {
  const digest = createHash('sha256');
  digest.update(JSON.stringify(manifest));
  const walk = (entries: StoredBoardSection[]) => {
    for (const section of entries) {
      digest.update(`\0${section.id}\0`).update(bodies.get(section.id) ?? '');
      if (section.children) walk(section.children);
      for (const item of section.items ?? []) digest.update(`\0${item.id}\0`).update(bodies.get(item.id) ?? '');
    }
  };
  walk(manifest.sections);
  return digest.digest('hex');
}
function expectedBoardRevision(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail('expectedRevision is required (null for a new board).');
  return value;
}
function outlineFromMarkdown(content: string): PlanningBoardOutlineSection[] {
  const result: Array<{ title: string; level: 2 | 3; lines: string[] }> = [];
  let current: { title: string; level: 2 | 3; lines: string[] } | null = null;
  let fenced = false;
  const flush = () => { if (current) result.push(current); };
  for (const line of content.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : /^(#{2,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) {
      flush();
      current = { title: match[2].trim(), level: match[1].length === 2 ? 2 : 3, lines: [] };
    } else if (current) current.lines.push(line);
  }
  flush();
  const used = new Set<string>();
  return result.map((entry) => {
    const base = entry.title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'section';
    let id = base; let suffix = 2;
    while (used.has(id)) id = `${base.slice(0, 70)}-${suffix++}`;
    used.add(id);
    return { id, title: entry.title.slice(0, 200), level: entry.level, body: entry.lines.join('\n').trim() };
  });
}

export class PlanningStore {
  private static readonly MAX_CACHE_ENTRIES = 50;
  readonly maxAssetBytes: number;
  private readonly planDirCache = new Map<string, string>();
  private readonly messageCache = new Map<string, { mtimeMs: number; size: number; messages: PlanningMessage[]; ids: Set<string> }>();
  private readonly boardCache = new Map<string, {
    mtimeMs: number;
    size: number;
    bodyStats: Array<{ relative: string; mtimeMs: number; size: number }>;
    version: PlanningBoardVersion;
  }>();
  private readonly planLocks = new Map<string, Promise<unknown>>();
  withPlanLock<T>(workspaceId: string, planId: string, fn: () => Promise<T> | T): Promise<T> {
    const key = `${workspaceId}\0${planId}`;
    const previous = this.planLocks.get(key) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(() => fn());
    this.planLocks.set(key, operation);
    return operation.finally(() => {
      if (this.planLocks.get(key) === operation) this.planLocks.delete(key);
    });
  }
  private setLruCache<V>(cache: Map<string, V>, key: string, value: V): void {
    cache.delete(key);
    while (cache.size >= PlanningStore.MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(key, value);
  }
  constructor(private readonly resolveWorkspace: (id: string) => { id: string; path: string } | undefined, options: { maxAssetBytes?: number } = {}) {
    this.maxAssetBytes = Math.min(options.maxAssetBytes ?? MAX_PLANNING_ASSET_BYTES, MAX_PLANNING_ASSET_BYTES);
    if (!Number.isSafeInteger(this.maxAssetBytes) || this.maxAssetBytes < 1) fail('Invalid asset size limit.');
  }
  workspace(workspaceId: string): { id: string; path: string } {
    if (typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 200) fail('workspaceId is required.');
    const workspace = this.resolveWorkspace(workspaceId);
    if (!workspace || workspace.id !== workspaceId) fail('Workspace not found.', 404, 'WORKSPACE_NOT_FOUND');
    return { id: workspaceId, path: fs.realpathSync(workspace.path) };
  }
  private root(workspaceId: string, create = false): string | undefined {
    const canonical = this.workspace(workspaceId).path;
    const root = contained(canonical, '.atris-plans');
    if (!fs.existsSync(root)) { if (!create) return undefined; fs.mkdirSync(root, { mode: 0o700 }); }
    if (!fs.lstatSync(root).isDirectory()) fail('Unsafe planning root.', 409);
    return root;
  }
  private records(workspaceId: string): Array<{ root: string; metadata: PlanningDocument }> {
    const root = this.root(workspaceId);
    if (!root) return [];
    const entries = fs.readdirSync(root, { withFileTypes: true });
    if (entries.length > 5000) fail('Planning library exceeds the entry limit.', 413);
    const records: Array<{ root: string; metadata: PlanningDocument }> = [];
    const ids = new Set<string>();
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      safeName(entry.name);
      const planRoot = contained(root, entry.name);
      if (!fs.lstatSync(planRoot).isDirectory()) continue;
      const metadata = json<PlanningDocument>(planRoot, 'plan.json');
      if (!metadata || typeof metadata !== 'object' || typeof metadata.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(metadata.id)
        || (metadata.schemaVersion !== 1 && metadata.schemaVersion !== 2) || typeof metadata.title !== 'string' || !metadata.title.trim() || metadata.title.length > 200 || !['draft', 'ready'].includes(metadata.status)
        || typeof metadata.pinned !== 'boolean' || typeof metadata.createdAt !== 'string' || typeof metadata.updatedAt !== 'string'
        || (metadata.archivedAt !== null && typeof metadata.archivedAt !== 'string')
        || (metadata.sharedMirror !== undefined && typeof metadata.sharedMirror !== 'boolean')
        || ids.has(metadata.id)) fail('Invalid or duplicate planning metadata.', 409, 'INVALID_PLANNING_DATA');
      ids.add(metadata.id);
      // Portable folders belong to the workspace in which they are currently opened.
      records.push({ root: planRoot, metadata: { ...metadata, schemaVersion: 2, workspaceId } });
    }
    return records;
  }
  private plan(workspaceId: string, planId: string): { root: string; metadata: PlanningDocument } {
    identifier(planId);
    const cacheKey = `${workspaceId}\0${planId}`;
    const cachedDir = this.planDirCache.get(cacheKey);
    if (cachedDir) {
      try {
        const root = this.root(workspaceId);
        if (root) {
          const planRoot = contained(root, cachedDir);
          if (fs.existsSync(planRoot) && fs.lstatSync(planRoot).isDirectory()) {
            const metadata = json<PlanningDocument>(planRoot, 'plan.json');
            if (metadata && (metadata.schemaVersion === 1 || metadata.schemaVersion === 2) && (metadata.id === planId || cachedDir === planId || (planId.includes('--') && metadata.id === planId.split('--').pop()))) {
              return { root: planRoot, metadata: { ...metadata, schemaVersion: 2, workspaceId } };
            }
          }
        }
      } catch {
        // Fall through to full directory scan if cached entry moved or became invalid.
      }
      this.planDirCache.delete(cacheKey);
    }
    const result = this.records(workspaceId).find((record) => record.metadata.id === planId || path.basename(record.root) === planId || (planId.includes('--') && record.metadata.id === planId.split('--').pop()));
    if (!result) fail('Plan not found in this workspace.', 404, 'PLANNING_NOT_FOUND');
    this.planDirCache.set(cacheKey, path.basename(result.root));
    return result;
  }
  list(workspaceId: string, options?: { includeMirrors?: boolean }): PlanningDocument[] {
    const includeMirrors = options?.includeMirrors === true;
    return this.records(workspaceId)
      .map((entry) => entry.metadata)
      .filter((entry) => includeMirrors || entry.sharedMirror !== true)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  }
  create(workspaceId: string, input: { id: string; title: string; content?: string; sharedMirror?: boolean }): PlanningDocument {
    const id = identifier(input.id);
    const title = this.title(input.title);
    if (input.content !== undefined) {
      if (typeof input.content !== 'string' || Buffer.byteLength(input.content) > MAX_PLANNING_DOCUMENT_BYTES) fail('Imported Markdown exceeds 4 MiB or is not text.', 413);
      text(Buffer.from(input.content));
    }
    if (this.list(workspaceId, { includeMirrors: true }).some((plan) => plan.id === id)) fail('Plan already exists.', 409, 'PLANNING_EXISTS');
    const root = this.root(workspaceId, true)!;
    const slug = title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'plan';
    const name = `${slug}--${id}`;
    const destination = contained(root, name);
    if (fs.existsSync(destination)) fail('Plan directory already exists.', 409);
    const staging = directory(root, `.create-${randomUUID()}`);
    const metadata: PlanningDocument = {
      schemaVersion: 2,
      id,
      workspaceId,
      title,
      createdAt: now(),
      updatedAt: now(),
      status: 'draft',
      pinned: false,
      archivedAt: null,
      ...(input.sharedMirror ? { sharedMirror: true } : {}),
    };
    for (const dir of ['research', 'assets', 'chat', '.history', 'runs', 'board', 'board/content']) directory(staging, dir);
    atomic(staging, 'plan.md', input.content ?? `# ${title}\n\n`);
    atomic(staging, 'chat/messages.jsonl', '');
    writeJson(staging, 'chat/conversations.json', { schemaVersion: 1, conversations: [] });
    writeJson(staging, 'board/board.json', { schemaVersion: 2, planId: id, updatedAt: now(), sections: [] } satisfies StoredBoard);
    writeJson(staging, 'plan.json', metadata);
    fs.renameSync(staging, destination);
    return metadata;
  }
  private title(value: string): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\x00-\x1f\x7f]/.test(value)) fail('A title of 1–200 characters is required.');
    return value.trim();
  }
  get(workspaceId: string, planId: string): PlanningDocument { return this.plan(workspaceId, planId).metadata; }
  update(workspaceId: string, planId: string, input: {
    title?: string;
    status?: 'draft' | 'ready';
    pinned?: boolean;
    archivedAt?: string | null;
    collaborators?: PlanningCollaborator[];
    sync?: PlanningSyncMetadata;
  }): PlanningDocument {
    const { root, metadata } = this.plan(workspaceId, planId);
    metadata.schemaVersion = 2;
    if (input.title !== undefined) metadata.title = this.title(input.title);
    if (input.status !== undefined) { if (!['draft', 'ready'].includes(input.status)) fail('Invalid plan status.'); metadata.status = input.status; }
    if (input.pinned !== undefined) { if (typeof input.pinned !== 'boolean') fail('pinned must be boolean.'); metadata.pinned = input.pinned; }
    if (input.archivedAt !== undefined) {
      if (input.archivedAt !== null && (typeof input.archivedAt !== 'string' || !Number.isFinite(Date.parse(input.archivedAt)))) fail('archivedAt must be an ISO date or null.');
      metadata.archivedAt = input.archivedAt;
    }
    if (input.collaborators !== undefined) {
      metadata.collaborators = input.collaborators;
    }
    if (input.sync !== undefined) {
      metadata.sync = input.sync;
    }
    metadata.updatedAt = now();
    writeJson(root, 'plan.json', metadata);
    if (input.title !== undefined) {
      const boardPath = contained(root, 'board/board.json');
      if (fs.existsSync(boardPath)) {
        const raw = json<StoredBoard>(root, 'board/board.json', MAX_PLANNING_BOARD_BYTES);
        if (typeof raw.title === 'string' && raw.title !== metadata.title) {
          writeJson(root, 'board/board.json', { ...raw, title: metadata.title });
        }
      }
    }
    return metadata;
  }
  resolvePlanFilePath(workspaceId: string, planId: string, relative = 'plan.md'): string | null {
    try {
      validatePlanningPath(relative, false);
      const { root } = this.plan(workspaceId, planId);
      return assertPathWithin(root, contained(root, relative));
    } catch {
      return null;
    }
  }
  delete(workspaceId: string, planId: string): { deleted: true; id: string; workspaceId: string } {
    return this.deleteInternal(workspaceId, planId, false);
  }
  deleteMirror(workspaceId: string, planId: string): { deleted: true; id: string; workspaceId: string } {
    return this.deleteInternal(workspaceId, planId, true);
  }
  private deleteInternal(workspaceId: string, planId: string, mirrorOnly: boolean): { deleted: true; id: string; workspaceId: string } {
    const { root: planRoot, metadata } = this.plan(workspaceId, planId);
    if (mirrorOnly) {
      if (metadata.sharedMirror !== true) {
        fail('Cannot delete a non-mirror local plan via mirror cleanup.', 409, 'NOT_SHARED_MIRROR');
      }
    } else if (!metadata.archivedAt) {
      fail('Archive this plan before deleting it permanently.', 409, 'PLAN_NOT_ARCHIVED');
    }
    const resolvedPlanRoot = path.resolve(planRoot);
    const planPrefix = `${resolvedPlanRoot}${path.sep}`;
    for (const requestPath of activeChatRequests) {
      const resolvedRequest = path.resolve(requestPath);
      if (resolvedRequest === resolvedPlanRoot || resolvedRequest.startsWith(planPrefix)) {
        fail('A planning assistant turn is currently running for this plan.', 409, 'PLAN_CHAT_ACTIVE');
      }
    }
    const plansRoot = this.root(workspaceId);
    if (!plansRoot || !fs.existsSync(plansRoot)) fail('Planning root not found.', 404, 'PLANNING_NOT_FOUND');
    const plansRootStat = fs.lstatSync(plansRoot);
    if (plansRootStat.isSymbolicLink() || !plansRootStat.isDirectory() || fs.realpathSync(plansRoot) !== plansRoot) {
      fail('Unsafe planning root.', 409, 'UNSAFE_PLANNING_PATH');
    }
    const planDirName = path.basename(resolvedPlanRoot);
    safeName(planDirName);
    const verifiedPlanRoot = contained(plansRoot, planDirName);
    if (verifiedPlanRoot !== resolvedPlanRoot) {
      fail('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
    }
    const planStat = fs.lstatSync(verifiedPlanRoot);
    if (planStat.isSymbolicLink() || !planStat.isDirectory() || fs.realpathSync(verifiedPlanRoot) !== verifiedPlanRoot) {
      fail('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
    }
    const trashPath = contained(plansRoot, `.delete-${randomUUID()}`);
    fs.renameSync(verifiedPlanRoot, trashPath);
    fs.rmSync(trashPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    for (const [key, value] of this.planDirCache) {
      if (
        key === `${workspaceId}\0${planId}`
        || key === `${workspaceId}\0${metadata.id}`
        || key === `${workspaceId}\0${planDirName}`
        || (key.startsWith(`${workspaceId}\0`) && value === planDirName)
      ) {
        this.planDirCache.delete(key);
      }
    }
    for (const key of this.boardCache.keys()) {
      if (key === verifiedPlanRoot || key.startsWith(planPrefix)) {
        this.boardCache.delete(key);
      }
    }
    for (const key of this.messageCache.keys()) {
      if (key === verifiedPlanRoot || key.startsWith(planPrefix)) {
        this.messageCache.delete(key);
      }
    }
    return { deleted: true as const, id: metadata.id, workspaceId };
  }
  readBoard(workspaceId: string, planId: string): PlanningBoardVersion | null {
    const { root } = this.plan(workspaceId, planId);
    const manifestPath = contained(root, 'board/board.json');
    if (!fs.existsSync(manifestPath)) {
      this.boardCache.delete(manifestPath);
      return null;
    }
    let manifestStat: fs.Stats | undefined;
    try {
      manifestStat = fs.lstatSync(manifestPath);
      const cached = this.boardCache.get(manifestPath);
      if (cached && manifestStat.isFile() && !manifestStat.isSymbolicLink()
        && cached.mtimeMs === manifestStat.mtimeMs && cached.size === manifestStat.size
        && cached.bodyStats.every(({ relative, mtimeMs, size }) => {
          try {
            const stat = fs.lstatSync(contained(root, relative));
            return stat.isFile() && !stat.isSymbolicLink() && stat.mtimeMs === mtimeMs && stat.size === size;
          } catch {
            return false;
          }
        })) {
        this.boardCache.delete(manifestPath);
        this.boardCache.set(manifestPath, cached);
        return structuredClone(cached.version);
      }
    } catch {
      this.boardCache.delete(manifestPath);
    }
    const raw = json<StoredBoard>(root, 'board/board.json', MAX_PLANNING_BOARD_BYTES);
    const { board, bodyPaths } = hydrateBoardWithPaths(raw, root, planId);
    const { manifest, bodies } = normalizeBoard(board, planId);
    manifest.updatedAt = raw.updatedAt ?? manifest.updatedAt;
    const version: PlanningBoardVersion = { board: { ...board, updatedAt: manifest.updatedAt }, revision: boardDigest(manifest, bodies) };
    // Only cache when all body paths are content-addressed, healthy, and stat-verified.
    const allContentAddressed = (entries: StoredBoardSection[]): boolean => entries.every(sec =>
      typeof sec.bodyPath === 'string' && /-[a-f0-9]{64}\.md$/.test(sec.bodyPath)
      && (sec.items ?? []).every(it => typeof it.bodyPath === 'string' && /-[a-f0-9]{64}\.md$/.test(it.bodyPath))
      && (!sec.children || allContentAddressed(sec.children)));
    if (!board.boardHealth?.corruptCount && manifestStat && manifestStat.isFile() && !manifestStat.isSymbolicLink() && allContentAddressed(raw.sections)) {
      try {
        const bodyStats = bodyPaths.map((relative) => {
          const stat = fs.lstatSync(contained(root, relative));
          return { relative, mtimeMs: stat.mtimeMs, size: stat.size };
        });
        this.setLruCache(this.boardCache, manifestPath, { mtimeMs: manifestStat.mtimeMs, size: manifestStat.size, bodyStats, version: structuredClone(version) });
      } catch {
        this.boardCache.delete(manifestPath);
      }
    } else {
      this.boardCache.delete(manifestPath);
    }
    return version;
  }
  private assertNoCorruptNodes(boardInput: unknown, existing: PlanningBoardVersion | null): void {
    const existingCorrupt = new Set(existing?.board.boardHealth?.errors.map((entry) => entry.nodeId) ?? []);
    const walk = (entries: unknown): void => {
      if (!Array.isArray(entries)) return;
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const node = entry as Record<string, unknown>;
        const id = typeof node.id === 'string' ? node.id : '';
        if (node.corrupt === true) {
          fail('Board contains corrupt node(s); repair or remove them before saving.', 409, 'CORRUPT_BOARD_NODE');
        }
        if (existingCorrupt.has(id) && node.corrupt !== false && (node.body === undefined || node.body === '')) {
          fail('Board contains corrupt node(s); repair or remove them before saving.', 409, 'CORRUPT_BOARD_NODE');
        }
        if (Array.isArray(node.items)) walk(node.items);
        if (Array.isArray(node.children)) walk(node.children);
      }
    };
    if (boardInput && typeof boardInput === 'object' && !Array.isArray(boardInput)) {
      walk((boardInput as Record<string, unknown>).sections);
    }
  }
  writeBoard(workspaceId: string, planId: string, input: {
    board: unknown;
    expectedRevision: unknown;
    allowCorruptClear?: boolean;
    preserveUntouchedCorrupt?: boolean;
    source?: string;
    summary?: string;
    actor?: PlanningBoardAuthor;
  }): PlanningBoardVersion {
    const { root, metadata } = this.plan(workspaceId, planId);
    const expected = expectedBoardRevision(input.expectedRevision);
    const existing = this.readBoard(workspaceId, planId);
    if (existing ? existing.revision !== expected : expected !== null) fail('Board changed on disk. Reload and merge the draft.', 409, 'REVISION_CONFLICT');
    if (!input.allowCorruptClear && !input.preserveUntouchedCorrupt) this.assertNoCorruptNodes(input.board, existing);
    const boardInput = input.actor && input.board && typeof input.board === 'object' && !Array.isArray(input.board)
      ? stampBoardAttribution(input.board as PlanningBoard, existing?.board ?? null, input.actor)
      : input.board;
    const { manifest, bodies } = normalizeBoard(boardInput, planId);
    directory(root, 'board/content');
    const existingManifest = existing ? json<StoredBoard>(root, 'board/board.json', MAX_PLANNING_BOARD_BYTES) : null;
    if (existing && existingManifest) {
      const history = directory(root, '.history');
      const snapshot = {
        schemaVersion: 1,
        timestamp: now(),
        source: input.source ?? 'board_write',
        ...(input.summary ? { summary: input.summary } : {}),
        manifest: existingManifest,
      };
      atomic(history, `board-${Date.now()}-${randomUUID()}.json`, `${JSON.stringify(snapshot, null, 2)}\n`);
      for (const name of fs.readdirSync(history).filter((entry) => entry.startsWith('board-')).sort().slice(0, -20)) {
        try { fs.unlinkSync(contained(history, name)); } catch { /* Board history pruning is best-effort. */ }
      }
    }
    const preservedCorruptPaths = new Map<string, string>();
    if (input.preserveUntouchedCorrupt && existingManifest && existing?.board.boardHealth?.corruptCount) {
      const corruptIds = new Set(existing.board.boardHealth.errors.map((entry) => entry.nodeId));
      const stillCorruptIds = new Set<string>();
      const collectStillCorrupt = (entries: unknown) => {
        if (!Array.isArray(entries)) return;
        for (const entry of entries) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          const node = entry as Record<string, unknown>;
          if (typeof node.id === 'string' && corruptIds.has(node.id) && node.corrupt === true) {
            stillCorruptIds.add(node.id);
          }
          if (Array.isArray(node.items)) collectStillCorrupt(node.items);
          if (Array.isArray(node.children)) collectStillCorrupt(node.children);
        }
      };
      collectStillCorrupt((input.board as Record<string, unknown> | null)?.sections);
      const collectExistingPaths = (sections: StoredBoardSection[]) => {
        for (const sec of sections) {
          if (stillCorruptIds.has(sec.id) && sec.bodyPath) preservedCorruptPaths.set(sec.id, sec.bodyPath);
          for (const it of sec.items ?? []) if (stillCorruptIds.has(it.id) && it.bodyPath) preservedCorruptPaths.set(it.id, it.bodyPath);
          if (sec.children) collectExistingPaths(sec.children);
        }
      };
      collectExistingPaths(existingManifest.sections);
    }
    // Content-addressed bodies never replace the files referenced by the current
    // manifest. A failed or interrupted manifest publish therefore leaves the
    // previously committed board readable in full.
    const bodyPath = (id: string) => preservedCorruptPaths.get(id) ?? `${BOARD_CONTENT_PREFIX}${id}-${hash(bodies.get(id) ?? '')}.md`;
    const assignPaths = (sections: StoredBoardSection[]) => {
      for (const section of sections) {
        section.bodyPath = bodyPath(section.id);
        for (const item of section.items ?? []) item.bodyPath = bodyPath(item.id);
        if (section.children) assignPaths(section.children);
      }
    };
    assignPaths(manifest.sections);
    for (const [id, body] of bodies) {
      if (preservedCorruptPaths.has(id)) continue;
      atomic(root, bodyPath(id), body);
    }
    writeJson(root, 'board/board.json', manifest);
    this.boardCache.delete(contained(root, 'board/board.json'));
    const syncedTitle = manifest.title && manifest.title !== metadata.title ? manifest.title : undefined;
    this.update(workspaceId, planId, syncedTitle ? { title: syncedTitle } : {});
    return this.readBoard(workspaceId, planId)!;
  }
  deriveOutline(workspaceId: string, planId: string): PlanningBoardOutline {
    const document = this.readDocument(workspaceId, planId, 'plan.md');
    return { sourceDocument: 'plan.md', revision: document.revision, sections: outlineFromMarkdown(document.content) };
  }
  convertBoard(workspaceId: string, planId: string, expectedRevision: unknown = null): PlanningBoardVersion {
    const existing = this.readBoard(workspaceId, planId);
    if (existing && existing.board.sections.length) fail('This plan already has a board.', 409, 'PLANNING_EXISTS');
    const outline = this.deriveOutline(workspaceId, planId);
    const sections: PlanningBoardSection[] = [];
    let current: PlanningBoardSection | null = null;
    for (const entry of outline.sections) {
      const section: PlanningBoardSection = { id: entry.id, title: entry.title, kind: 'section', body: entry.body };
      if (entry.level === 2) { sections.push(section); current = section; }
      else if (current) (current.children ??= []).push(section);
      else sections.push(section);
    }
    if (!sections.length) {
      const document = this.readDocument(workspaceId, planId, 'plan.md');
      sections.push({ id: 'plan', title: this.plan(workspaceId, planId).metadata.title, kind: 'section', body: document.content.replace(/^#\s+.*\n?/, '').trim() });
    }
    return this.writeBoard(workspaceId, planId, { board: { schemaVersion: 2, planId, updatedAt: now(), sections }, expectedRevision: existing ? existing.revision : expectedRevision });
  }
  readDocument(workspaceId: string, planId: string, relative: string): { path: string; content: string; revision: string } {
    validatePlanningPath(relative, true);
    const { root } = this.plan(workspaceId, planId);
    const data = readBytes(root, relative, MAX_PLANNING_DOCUMENT_BYTES);
    return { path: relative, content: text(data), revision: hash(data) };
  }
  writeDocument(workspaceId: string, planId: string, input: { path: string; content: string; expectedRevision: string | null }): { path: string; content: string; revision: string } {
    const relative = validatePlanningPath(input.path, true);
    if (typeof input.content !== 'string' || Buffer.byteLength(input.content) > MAX_PLANNING_DOCUMENT_BYTES) fail('Document exceeds 4 MiB or is not text.', 413);
    text(Buffer.from(input.content));
    if (input.expectedRevision !== null && (typeof input.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedRevision))) fail('expectedRevision is required (null for a new document).');
    const { root } = this.plan(workspaceId, planId);
    const filename = assertPathWithin(root, contained(root, relative, true));
    const previous = fs.existsSync(filename) ? readBytes(root, relative, MAX_PLANNING_DOCUMENT_BYTES) : null;
    if ((previous === null ? null : hash(previous)) !== input.expectedRevision) fail('Document changed on disk. Reload and merge the draft.', 409, 'REVISION_CONFLICT');
    if (previous !== null && previous.equals(Buffer.from(input.content))) return { path: relative, content: input.content, revision: hash(previous) };
    if (previous !== null) {
      const history = directory(root, '.history');
      const prefix = `${hash(relative).slice(0, 16)}-`;
      atomic(history, `${prefix}${Date.now()}-${randomUUID()}.md`, previous);
      const entries = fs.readdirSync(history).filter((name) => name.startsWith(prefix) && name.endsWith('.md')).sort();
      for (const name of entries.slice(0, Math.max(0, entries.length - 20))) fs.unlinkSync(contained(history, name));
    }
    // Recheck after recovery is durable; external editors are not filesystem transactions.
    const current = fs.existsSync(filename) ? readBytes(root, relative, MAX_PLANNING_DOCUMENT_BYTES) : null;
    if ((current === null ? null : hash(current)) !== input.expectedRevision) fail('Document changed on disk.', 409, 'REVISION_CONFLICT');
    atomic(root, relative, input.content);
    this.update(workspaceId, planId, {});
    return { path: relative, content: input.content, revision: hash(input.content) };
  }
  listFiles(workspaceId: string, planId: string): PlanningFile[] {
    const { root } = this.plan(workspaceId, planId);
    const files: PlanningFile[] = [];
    let visited = 0;
    const walk = (relative: string, depth: number) => {
      if (++visited > MAX_FILES || depth > 8) fail('Plan file listing exceeds the limit.', 413);
      const filename = contained(root, relative);
      if (!fs.existsSync(filename)) return;
      const stat = fs.lstatSync(filename);
      if (stat.isDirectory()) {
        const names = fs.readdirSync(filename);
        if (names.length > MAX_FILES) fail('Plan file listing exceeds the limit.', 413);
        for (const name of names) { if (name.startsWith('.')) continue; safeName(name); walk(`${relative}/${name}`, depth + 1); }
      } else { validatePlanningPath(relative); files.push({ path: relative, byteSize: stat.size, mimeType: planningMime(relative) }); }
    };
    for (const relative of ['plan.md', 'research', 'assets']) walk(relative, 0);
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }
  async importAsset(workspaceId: string, planId: string, input: { filename: string; mimeType: string; stream: Readable }): Promise<PlanningFile> {
    safeName(input.filename);
    let mime = planningMime(input.filename);
    if (mime === 'application/octet-stream' || mime !== input.mimeType) fail('Unsupported MIME type or filename extension.');
    const { root } = this.plan(workspaceId, planId);
    const assets = directory(root, 'assets');
    const temporaryName = `.upload-${randomUUID()}`;
    const temporary = contained(assets, temporaryName);
    let byteSize = 0;
    let sample = Buffer.alloc(0);
    const fd = fs.openSync(temporary, 'wx', 0o600);
    const output = fs.createWriteStream(temporary, { fd, autoClose: true, flush: true });
    try {
      const meter = new Transform({ transform: (chunk: Buffer, _encoding, callback) => {
        byteSize += chunk.length;
        if (byteSize > this.maxAssetBytes) return callback(new PlanningError('Asset exceeds the upload size limit.', 413));
        if (sample.length < 64) sample = Buffer.concat([sample, chunk.subarray(0, 64 - sample.length)]);
        callback(null, chunk);
      } });
      // Keep an HTTP request out of pipeline's destroy-on-error set so a limit
      // failure can still return a structured 413 response to the client.
      const onError = (error: Error) => meter.destroy(error);
      const onClose = () => { if (!input.stream.readableEnded) meter.destroy(new PlanningError('Upload interrupted.')); };
      input.stream.on('error', onError).on('close', onClose);
      input.stream.pipe(meter);
      try { await pipeline(meter, output); }
      finally {
        input.stream.unpipe(meter);
        input.stream.removeListener('error', onError).removeListener('close', onClose);
        if (!input.stream.readableEnded) input.stream.resume();
      }
      const sniffed = sniffImageMime(sample); if (sniffed && (mime.startsWith('image/') || mime === 'application/octet-stream')) mime = sniffed; validateMime(sample, mime);
      if (mime.startsWith('text/') || mime === 'application/json') {
        const content = text(readBytes(assets, temporaryName, MAX_PLANNING_DOCUMENT_BYTES));
        if (mime === 'application/json') { try { JSON.parse(content); } catch { fail('Invalid JSON asset.'); } }
      }
      // The stream yielded: revalidate the entire workspace/plan ancestry before publishing.
      if (this.plan(workspaceId, planId).root !== root) fail('Plan moved during upload.', 409);
      contained(root, `assets/${temporaryName}`);
      const extension = path.extname(input.filename);
      const stem = input.filename.slice(0, input.filename.length - extension.length).slice(0, 100);
      let name = input.filename;
      if (fs.existsSync(contained(assets, name))) name = `${stem}-${randomUUID()}${extension}`;
      const destination = contained(assets, name);
      // Exclusive hard link publishes without overwriting another in-flight upload.
      try { fs.linkSync(temporary, destination); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('Asset filename conflict. Retry upload.', 409); throw error; }
      fs.unlinkSync(temporary);
      this.update(workspaceId, planId, {});
      return { path: `assets/${name}`, byteSize, mimeType: mime };
    } finally {
      // Never unlink through a root replaced while the stream was in flight.
      try { const filename = contained(root, `assets/${temporaryName}`); if (fs.existsSync(filename)) fs.unlinkSync(filename); } catch { /* Preserve unsafe paths for explicit recovery. */ }
    }
  }
  importAssetBuffer(
    workspaceId: string,
    planId: string,
    input: { filename: string; mimeType?: string; bytes: Buffer; exactPath?: string; overwriteIfSameOrExact?: boolean },
  ): PlanningFile & { sha256: string; width?: number; height?: number } {
    if (!Buffer.isBuffer(input.bytes) || input.bytes.length === 0) fail('Asset bytes are required.');
    if (input.bytes.length > this.maxAssetBytes) fail('Asset exceeds the upload size limit.', 413);
    const targetRelative = input.exactPath ? validatePlanningPath(input.exactPath) : `assets/${safeName(input.filename)}`;
    if (!targetRelative.startsWith('assets/')) fail('Asset path must start with assets/.');
    let mime = input.mimeType || planningMime(targetRelative);
    const sniffed = sniffImageMime(input.bytes.subarray(0, 64));
    if (sniffed && (mime.startsWith('image/') || mime === 'application/octet-stream')) mime = sniffed;
    if (mime === 'application/octet-stream') fail('Unsupported MIME type or filename extension.');
    validateMime(input.bytes.subarray(0, 64), mime);
    const sha256 = hash(input.bytes);
    const dims = parseImageDimensions(input.bytes, mime);
    const { root } = this.plan(workspaceId, planId);
    const safeRoot = path.resolve(root);
    let finalRelative = targetRelative;
    const candidateAbs = path.resolve(contained(root, finalRelative, true));
    if (!candidateAbs.startsWith(safeRoot + path.sep)) fail('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
    if (fs.existsSync(candidateAbs)) {
      const existingBytes = readBytes(root, finalRelative, this.maxAssetBytes);
      if (hash(existingBytes) === sha256) {
        return { path: finalRelative, byteSize: existingBytes.length, mimeType: mime, sha256, ...dims };
      }
      if (!input.overwriteIfSameOrExact) {
        const ext = path.extname(input.filename);
        const stem = input.filename.slice(0, input.filename.length - ext.length).slice(0, 100);
        finalRelative = `assets/${safeName(`${stem}-${sha256.slice(0, 8)}${ext}`)}`;
      }
    }
    const finalAbs = path.resolve(contained(root, finalRelative, true));
    if (!finalAbs.startsWith(safeRoot + path.sep)) fail('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
    atomic(root, finalRelative, input.bytes);
    this.update(workspaceId, planId, {});
    return { path: finalRelative, byteSize: input.bytes.length, mimeType: mime, sha256, ...dims };
  }
  readAssetBytes(workspaceId: string, planId: string, relative: string): { bytes: Buffer; sha256: string; mimeType: string } {
    const safeRel = validatePlanningPath(relative);
    if (!safeRel.startsWith('assets/')) fail('Asset path must start with assets/.');
    const { root } = this.plan(workspaceId, planId);
    const bytes = readBytes(root, safeRel, this.maxAssetBytes);
    let mimeType = planningMime(safeRel);
    const sniffed = sniffImageMime(bytes.subarray(0, 64));
    if (sniffed && (mimeType.startsWith('image/') || mimeType === 'application/octet-stream')) mimeType = sniffed;
    return { bytes, sha256: hash(bytes), mimeType };
  }
  resolveFile(workspaceId: string, planId: string, relative: string): PlanningFile & { absolutePath: string } {
    validatePlanningPath(relative);
    const { root } = this.plan(workspaceId, planId);
    const absolutePath = contained(root, relative);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(absolutePath); } catch (error) { if (missing(error)) fail('Planning file not found.', 404); throw error; }
    if (!stat.isFile()) fail('Expected a planning file.', 404);
    let mimeType = planningMime(relative);
    const fd = fs.openSync(absolutePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const sample = Buffer.alloc(64);
      const size = fs.readSync(fd, sample, 0, 64, 0);
      const sniffed = sniffImageMime(sample.subarray(0, size));
      if (sniffed && (mimeType.startsWith('image/') || mimeType === 'application/octet-stream')) mimeType = sniffed;
      validateMime(sample.subarray(0, size), mimeType);
    }
    finally { fs.closeSync(fd); }
    return { path: relative, byteSize: stat.size, mimeType, absolutePath };
  }
  private rewriteAssetBoardRefs(
    root: string,
    mode: { kind: 'rename'; fromPath: string; toPath: string } | { kind: 'delete'; targetPath: string },
  ): boolean {
    const manifestPath = contained(root, 'board/board.json');
    if (!fs.existsSync(manifestPath)) return false;
    let raw: StoredBoard;
    try {
      raw = json<StoredBoard>(root, 'board/board.json', MAX_PLANNING_BOARD_BYTES);
    } catch {
      return false;
    }
    let changed = false;
    const rewritePath = (value?: string): string | undefined => {
      if (!value) return value;
      if (mode.kind === 'rename') {
        if (value === mode.fromPath) { changed = true; return mode.toPath; }
        return value;
      }
      if (value === mode.targetPath) { changed = true; return undefined; }
      return value;
    };
    const nextCover = rewritePath(raw.cover);
    if (nextCover === undefined) delete raw.cover;
    else raw.cover = nextCover;
    const walkSections = (sections: StoredBoardSection[]) => {
      for (const sec of sections) {
        const secCover = rewritePath(sec.cover);
        if (secCover === undefined) delete sec.cover;
        else sec.cover = secCover;
        for (const item of sec.items ?? []) {
          if (item.media) {
            if (mode.kind === 'rename') {
              for (const m of item.media) {
                if (m.path === mode.fromPath) { m.path = mode.toPath; changed = true; }
              }
            } else {
              const filtered = item.media.filter(m => m.path !== mode.targetPath);
              if (filtered.length !== item.media.length) {
                changed = true;
                if (filtered.length) item.media = filtered;
                else delete item.media;
              }
            }
          }
          if (item.attachments) {
            if (mode.kind === 'rename') {
              for (const att of item.attachments) {
                if (att.path === mode.fromPath) { att.path = mode.toPath; changed = true; }
              }
            } else {
              const filtered = item.attachments.filter(att => att.path !== mode.targetPath);
              if (filtered.length !== item.attachments.length) {
                changed = true;
                if (filtered.length) item.attachments = filtered;
                else delete item.attachments;
              }
            }
          }
          if (item.compare) {
            if (mode.kind === 'rename') {
              if (item.compare.before === mode.fromPath) { item.compare.before = mode.toPath; changed = true; }
              if (item.compare.after === mode.fromPath) { item.compare.after = mode.toPath; changed = true; }
            } else if (item.compare.before === mode.targetPath || item.compare.after === mode.targetPath) {
              delete item.compare;
              changed = true;
            }
          }
        }
        if (sec.children) walkSections(sec.children);
      }
    };
    walkSections(raw.sections);
    if (changed) {
      raw.updatedAt = now();
      writeJson(root, 'board/board.json', raw);
      this.boardCache.delete(manifestPath);
    }
    return changed;
  }
  private rewriteDocumentPathRefs(root: string, fromPath: string, toPath: string): string[] {
    const encodedFrom = fromPath.split('/').map(encodeURIComponent).join('/');
    const encodedTo = toPath.split('/').map(encodeURIComponent).join('/');
    const updatedDocs: string[] = [];
    const docPaths = ['plan.md'];
    const researchDir = contained(root, 'research');
    if (fs.existsSync(researchDir) && fs.lstatSync(researchDir).isDirectory()) {
      const walk = (dirRel: string, depth: number) => {
        if (depth > 7) return;
        const abs = contained(root, dirRel);
        for (const name of fs.readdirSync(abs)) {
          if (name.startsWith('.')) continue;
          try { safeName(name); } catch { continue; }
          const rel = `${dirRel}/${name}`;
          const st = fs.lstatSync(contained(root, rel));
          if (st.isDirectory()) walk(rel, depth + 1);
          else if (st.isFile() && /\.md$/i.test(name)) docPaths.push(rel);
        }
      };
      walk('research', 0);
    }
    for (const docPath of docPaths) {
      try {
        const abs = contained(root, docPath);
        if (!fs.existsSync(abs) || !fs.lstatSync(abs).isFile()) continue;
        const original = text(readBytes(root, docPath, MAX_PLANNING_DOCUMENT_BYTES));
        let next = original;
        if (next.includes(encodedFrom)) next = next.split(encodedFrom).join(encodedTo);
        if (encodedFrom !== fromPath && next.includes(fromPath)) next = next.split(fromPath).join(toPath);
        if (next !== original) {
          atomic(root, docPath, next);
          updatedDocs.push(docPath);
        }
      } catch {
        // Best-effort reference update; never fail rename on unreadable sibling docs.
      }
    }
    return updatedDocs;
  }
  renameFile(
    workspaceId: string,
    planId: string,
    input: { fromPath: string; toPath: string },
  ): { oldPath: string; newPath: string; file: PlanningFile; updatedReferences: { board: boolean; documents: string[] } } {
    const fromPath = validatePlanningPath(input.fromPath);
    if (fromPath === 'plan.md') fail('plan.md cannot be renamed.', 400, 'PLAN_CORE_FILE_PROTECTED');
    const isResearch = fromPath.startsWith('research/');
    const isAsset = fromPath.startsWith('assets/');
    const toPath = validatePlanningPath(input.toPath, isResearch);
    if (toPath === 'plan.md') fail('Cannot rename onto plan.md.', 400, 'PLAN_CORE_FILE_PROTECTED');
    if ((isResearch && !toPath.startsWith('research/')) || (isAsset && !toPath.startsWith('assets/'))) {
      fail('Files must stay within their folder (assets/ or research/).', 400, 'INVALID_RENAME_FOLDER');
    }
    if (isAsset) {
      const fromExt = path.extname(fromPath).toLowerCase();
      const toExt = path.extname(toPath).toLowerCase();
      if (toExt !== fromExt && planningMime(toPath) === 'application/octet-stream') {
        fail('Unsupported file extension.', 400, 'UNSUPPORTED_EXTENSION');
      }
    }
    const { root } = this.plan(workspaceId, planId);
    const safeRoot = path.resolve(root);
    const sourceAbs = path.resolve(contained(root, fromPath));
    if (!sourceAbs.startsWith(safeRoot + path.sep)) {
      throw new PlanningError('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
    }
    let sourceStat: fs.Stats;
    try { sourceStat = fs.lstatSync(sourceAbs); }
    catch (error) {
      if (missing(error)) throw new PlanningError('Planning file not found.', 404, 'PLANNING_FILE_NOT_FOUND');
      throw error;
    }
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.nlink !== 1) {
      throw new PlanningError('Expected a planning file.', 409, 'UNSAFE_PLANNING_PATH');
    }
    if (fromPath === toPath) {
      return {
        oldPath: fromPath,
        newPath: toPath,
        file: { path: toPath, byteSize: sourceStat.size, mimeType: planningMime(toPath) },
        updatedReferences: { board: false, documents: [] },
      };
    }
    const targetAbs = path.resolve(contained(root, toPath, true));
    if (!targetAbs.startsWith(safeRoot + path.sep)) {
      throw new PlanningError('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
    }
    const caseOnlyRename = fromPath.toLowerCase() === toPath.toLowerCase();
    if (!caseOnlyRename && fs.existsSync(targetAbs)) {
      throw new PlanningError('A file with that name already exists.', 409, 'FILE_EXISTS');
    }
    if (caseOnlyRename) {
      const tempAbs = path.resolve(path.dirname(sourceAbs), `.rename-${randomUUID()}`);
      if (!tempAbs.startsWith(safeRoot + path.sep)) {
        throw new PlanningError('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
      }
      fs.renameSync(sourceAbs, tempAbs);
      try {
        fs.renameSync(tempAbs, targetAbs);
      } catch (error) {
        try { fs.renameSync(tempAbs, sourceAbs); } catch { /* Best-effort rollback */ }
        throw error;
      }
    } else {
      fs.renameSync(sourceAbs, targetAbs);
    }
    const updatedBoard = isAsset ? this.rewriteAssetBoardRefs(root, { kind: 'rename', fromPath, toPath }) : false;
    const updatedDocuments = this.rewriteDocumentPathRefs(root, fromPath, toPath);
    this.update(workspaceId, planId, {});
    return {
      oldPath: fromPath,
      newPath: toPath,
      file: { path: toPath, byteSize: sourceStat.size, mimeType: planningMime(toPath) },
      updatedReferences: { board: updatedBoard, documents: updatedDocuments },
    };
  }
  deleteFile(
    workspaceId: string,
    planId: string,
    relative: string,
  ): { deleted: true; path: string; updatedBoard: boolean } {
    const safePath = validatePlanningPath(relative);
    if (safePath === 'plan.md') throw new PlanningError('plan.md cannot be deleted.', 400, 'PLAN_CORE_FILE_PROTECTED');
    const { root } = this.plan(workspaceId, planId);
    const safeRoot = path.resolve(root);
    const targetAbs = path.resolve(contained(root, safePath));
    if (!targetAbs.startsWith(safeRoot + path.sep)) {
      throw new PlanningError('Unsafe planning path.', 409, 'UNSAFE_PLANNING_PATH');
    }
    let stat: fs.Stats;
    try { stat = fs.lstatSync(targetAbs); }
    catch (error) {
      if (missing(error)) throw new PlanningError('Planning file not found.', 404, 'PLANNING_FILE_NOT_FOUND');
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      throw new PlanningError('Expected a planning file.', 409, 'UNSAFE_PLANNING_PATH');
    }
    fs.unlinkSync(targetAbs);
    const updatedBoard = safePath.startsWith('assets/')
      ? this.rewriteAssetBoardRefs(root, { kind: 'delete', targetPath: safePath })
      : false;
    this.update(workspaceId, planId, {});
    return { deleted: true, path: safePath, updatedBoard };
  }
  readMessages(workspaceId: string, planId: string, options?: { recoverTrailingPartial?: boolean }): PlanningMessage[] {
    const { root } = this.plan(workspaceId, planId);
    const filename = contained(root, 'chat/messages.jsonl');
    if (!fs.existsSync(filename)) {
      this.messageCache.delete(filename);
      return [];
    }
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail('Unsafe planning file.', 409);
    const cached = this.messageCache.get(filename);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      this.messageCache.delete(filename);
      this.messageCache.set(filename, cached);
      return cached.messages.slice();
    }
    const source = text(readBytes(root, 'chat/messages.jsonl', MAX_CHAT_BYTES));
    try {
      const lines = source.split('\n').filter(Boolean);
      const result: PlanningMessage[] = [];
      for (let i = 0; i < lines.length; i++) {
        try {
          result.push(JSON.parse(lines[i]) as PlanningMessage);
        } catch (lineError) {
          if (options?.recoverTrailingPartial && i === lines.length - 1 && lineError instanceof SyntaxError) {
            break;
          }
          throw lineError;
        }
      }
      const ids = new Set<string>();
      for (const message of result) { this.validateMessage(message); if (ids.has(message.id)) fail('Duplicate chat message ID.', 409); ids.add(message.id); }
      if (result.length === lines.length) {
        this.setLruCache(this.messageCache, filename, { mtimeMs: stat.mtimeMs, size: stat.size, messages: result, ids });
      }
      return result.slice();
    } catch (error) {
      this.messageCache.delete(filename);
      if (error instanceof SyntaxError) fail('Chat log is invalid; existing history was preserved.', 409, 'INVALID_PLANNING_DATA');
      throw error;
    }
  }
  readConversations(workspaceId: string, planId: string): PlanningConversation[] {
    const { root } = this.plan(workspaceId, planId);
    if (!fs.existsSync(contained(root, 'chat/conversations.json'))) return [];
    const registry = json<{ schemaVersion: number; conversations: unknown }>(root, 'chat/conversations.json');
    if (registry?.schemaVersion !== 1) fail('Invalid conversation registry version.', 409);
    return validateConversations(registry.conversations, workspaceId, planId);
  }
  writeConversations(workspaceId: string, planId: string, conversations: PlanningConversation[]): void {
    validateConversations(conversations, workspaceId, planId);
    const serialized = JSON.stringify({ schemaVersion: 1, conversations });
    if (Buffer.byteLength(serialized) > 1024 * 1024) fail('Conversation registry exceeds 1 MiB.', 413);
    const { root } = this.plan(workspaceId, planId);
    atomic(root, 'chat/conversations.json', `${serialized}\n`);
  }
  deleteConversationMessages(workspaceId: string, planId: string, conversationId: string): { deletedMessages: number; turnIds: string[] } {
    const normalizedId = typeof conversationId === 'string' ? conversationId.toLowerCase() : '';
    if (normalizedId !== 'default' && !CHAT_REQUEST_ID.test(normalizedId)) fail('Invalid conversation ID.');
    const { root } = this.plan(workspaceId, planId);
    const filename = contained(root, 'chat/messages.jsonl');
    if (!fs.existsSync(filename)) return { deletedMessages: 0, turnIds: [] };
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail('Unsafe planning file.', 409);
    const messages = this.readMessages(workspaceId, planId);
    const kept: PlanningMessage[] = [];
    const removedTurnIds = new Set<string>();
    const keptTurnIds = new Set<string>();
    let deletedMessages = 0;
    for (const message of messages) {
      const msgConvId = String(message.planningChat?.conversationId || 'default').toLowerCase();
      const turnId = typeof message.planningChat?.turnId === 'string' ? message.planningChat.turnId.toLowerCase() : undefined;
      if (msgConvId === normalizedId) {
        deletedMessages += 1;
        if (turnId && CHAT_REQUEST_ID.test(turnId)) removedTurnIds.add(turnId);
      } else {
        kept.push(message);
        if (turnId && CHAT_REQUEST_ID.test(turnId)) keptTurnIds.add(turnId);
      }
    }
    if (deletedMessages > 0) {
      const serialized = kept.length ? `${kept.map(entry => JSON.stringify(entry)).join('\n')}\n` : '';
      atomic(root, 'chat/messages.jsonl', serialized);
      this.messageCache.delete(filename);
    }
    const turnIds = [...removedTurnIds].filter(turnId => !keptTurnIds.has(turnId));
    for (const turnId of turnIds) {
      try {
        const requestFile = contained(root, `chat/requests/${turnId}.md`);
        if (activeChatRequests.has(requestFile)) continue;
        if (fs.existsSync(requestFile) && fs.lstatSync(requestFile).isFile()) {
          fs.unlinkSync(requestFile);
        }
      } catch {
        // Request prompt cleanup is best effort and must not fail conversation deletion.
      }
    }
    return { deletedMessages, turnIds };
  }
  /** Publish the entire bounded task atomically and exclusively, outside public file APIs. */
  prepareChatPrompt(workspaceId: string, planId: string, turnId: string, prompt: string): string {
    if (typeof turnId !== 'string' || !CHAT_REQUEST_ID.test(turnId)) fail('Expected a unique chat turn UUID.');
    if (typeof prompt !== 'string' || !prompt.length || Buffer.byteLength(prompt) > MAX_PLANNING_CHAT_REQUEST_BYTES) fail('Chat request exceeds 1 MiB or is not text.', 413);
    if (text(Buffer.from(prompt)) !== prompt) fail('Chat request must be valid UTF-8 text.');
    const { root } = this.plan(workspaceId, planId);
    directory(root, 'chat/requests');
    const relative = `chat/requests/${turnId.toLowerCase()}.md`;
    const filename = contained(root, relative);
    if (fs.existsSync(filename)) fail('Chat turn request already exists.', 409, 'CHAT_REQUEST_EXISTS');
    const temporaryRelative = `chat/requests/.request-${randomUUID()}`;
    const temporary = contained(root, temporaryRelative);
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      try { fs.writeFileSync(fd, prompt); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (this.plan(workspaceId, planId).root !== root) fail('Plan moved during request preparation.', 409);
      contained(root, temporaryRelative);
      contained(root, relative);
      // A rename can overwrite; an exclusive hard link publishes complete bytes only.
      try { fs.linkSync(temporary, filename); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('Chat turn request already exists.', 409, 'CHAT_REQUEST_EXISTS'); throw error; }
      fs.unlinkSync(temporary);
      activeChatRequests.add(filename);
      this.pruneChatRequests(root);
      return fs.realpathSync(filename);
    } finally {
      const remaining = contained(root, temporaryRelative);
      if (fs.existsSync(remaining)) fs.unlinkSync(remaining);
    }
  }
  /** Retain the latest 20 inputs for recovery, plus any older inputs still in use. */
  releaseChatPrompt(workspaceId: string, planId: string, turnId: string): void {
    if (typeof turnId !== 'string' || !CHAT_REQUEST_ID.test(turnId)) fail('Expected a unique chat turn UUID.');
    const { root } = this.plan(workspaceId, planId);
    activeChatRequests.delete(contained(root, `chat/requests/${turnId.toLowerCase()}.md`));
    this.pruneChatRequests(root);
  }
  private pruneChatRequests(root: string): void {
    const requests = contained(root, 'chat/requests');
    const entries: Array<{ filename: string; modified: number }> = [];
    for (const name of fs.readdirSync(requests)) {
      if (!name.endsWith('.md') || !CHAT_REQUEST_ID.test(name.slice(0, -3))) continue;
      // External edits/unsafe entries must never turn retention into an outside unlink.
      try {
        const filename = contained(root, `chat/requests/${name}`);
        const stat = fs.lstatSync(filename);
        if (stat.isFile()) entries.push({ filename, modified: stat.mtimeMs });
      } catch { /* Preserve unsafe or concurrently removed entries. */ }
    }
    entries.sort((a, b) => b.modified - a.modified || a.filename.localeCompare(b.filename));
    for (const entry of entries.slice(20)) {
      if (activeChatRequests.has(entry.filename)) continue;
      try { fs.unlinkSync(contained(root, `chat/requests/${path.basename(entry.filename)}`)); }
      catch { /* Recovery retention must not invalidate an already-published input. */ }
    }
  }
  private validateMessage(message: PlanningMessage): void {
    if (!message || typeof message !== 'object') fail('Invalid planning message.');
    identifier(message.id);
    if (!['user', 'assistant', 'system'].includes(message.role) || typeof message.text !== 'string' || Buffer.byteLength(message.text) > MAX_PLANNING_DOCUMENT_BYTES
      || typeof message.createdAt !== 'string' || !Number.isFinite(Date.parse(message.createdAt))) fail('Invalid planning message.');
    for (const field of ['turnId', 'catalogId'] as const) if (message[field] !== undefined && (typeof message[field] !== 'string' || message[field]!.length > 200)) fail('Invalid message reference.');
    if (message.planningChat !== undefined && (!message.planningChat || typeof message.planningChat !== 'object' || Array.isArray(message.planningChat))) fail('Invalid planning chat journal data.');
    if (Buffer.byteLength(JSON.stringify(message)) > MAX_PLANNING_DOCUMENT_BYTES) fail('Planning message exceeds 4 MiB.', 413);
  }
  appendMessage(workspaceId: string, planId: string, message: PlanningMessage): PlanningMessage {
    this.validateMessage(message);
    const normalized: PlanningMessage = { id: message.id, role: message.role, text: message.text, createdAt: message.createdAt,
      ...(message.turnId === undefined ? {} : { turnId: message.turnId }), ...(message.catalogId === undefined ? {} : { catalogId: message.catalogId }),
      ...(message.planningChat === undefined ? {} : { planningChat: JSON.parse(JSON.stringify(message.planningChat)) as Record<string, unknown> }) };
    const { root } = this.plan(workspaceId, planId);
    const filename = contained(root, 'chat/messages.jsonl', true);
    const exists = fs.existsSync(filename);
    const messages = exists ? this.readMessages(workspaceId, planId) : [];
    const cachedBefore = exists ? this.messageCache.get(filename) : undefined;
    const existing = cachedBefore && !cachedBefore.ids.has(message.id)
      ? undefined
      : messages.find((entry) => entry.id === message.id);
    if (existing) {
      if ((Object.keys(normalized) as Array<keyof PlanningMessage>).some((key) => key === 'planningChat' ? JSON.stringify(existing[key]) !== JSON.stringify(normalized[key]) : existing[key] !== normalized[key])
        || existing.turnId !== normalized.turnId || existing.catalogId !== normalized.catalogId
        || JSON.stringify(existing.planningChat) !== JSON.stringify(normalized.planningChat)) fail('Message ID already has different content.', 409, 'MESSAGE_CONFLICT');
      return existing;
    }
    const line = `${JSON.stringify(normalized)}\n`;
    const lineBytes = Buffer.byteLength(line);
    if (!exists) {
      if (lineBytes > MAX_CHAT_BYTES) fail('Chat log exceeds 16 MiB.', 413);
      atomic(root, 'chat/messages.jsonl', line);
      const stat = fs.lstatSync(filename);
      this.setLruCache(this.messageCache, filename, { mtimeMs: stat.mtimeMs, size: stat.size, messages: [normalized], ids: new Set([normalized.id]) });
      return normalized;
    }
    const beforeStat = fs.lstatSync(filename);
    if (!beforeStat.isFile() || beforeStat.isSymbolicLink() || beforeStat.nlink !== 1) fail('Unsafe planning file.', 409);
    const needsLeadingNewline = beforeStat.size > 0 && (() => {
      const probe = Buffer.alloc(1);
      const probeFd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try { fs.readSync(probeFd, probe, 0, 1, beforeStat.size - 1); } finally { fs.closeSync(probeFd); }
      return probe[0] !== 0x0a;
    })();
    const chunk = needsLeadingNewline ? `\n${line}` : line;
    const chunkBytes = Buffer.byteLength(chunk);
    if (beforeStat.size + chunkBytes > MAX_CHAT_BYTES) fail('Chat log exceeds 16 MiB.', 413);
    const fd = fs.openSync(filename, fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0), 0o600);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1) fail('Unsafe planning file.', 409);
      fs.writeFileSync(fd, chunk);
      const afterStat = fs.fstatSync(fd);
      const cached = this.messageCache.get(filename);
      if (cached && cached.size === beforeStat.size) {
        cached.messages.push(normalized);
        cached.ids.add(normalized.id);
        cached.size = afterStat.size;
        cached.mtimeMs = afterStat.mtimeMs;
      } else {
        this.messageCache.delete(filename);
      }
    } finally { fs.closeSync(fd); }
    return normalized;
  }
  readChatState<T = Record<string, unknown>>(workspaceId: string, planId: string): T | null {
    const { root } = this.plan(workspaceId, planId);
    return fs.existsSync(contained(root, 'chat/state.json')) ? json<T>(root, 'chat/state.json') : null;
  }
  writeChatState<T>(workspaceId: string, planId: string, state: T): T {
    const serialized = JSON.stringify(state);
    if (serialized === undefined || Buffer.byteLength(serialized) > 1024 * 1024) fail('Chat state exceeds 1 MiB or is not JSON.', 413);
    const { root } = this.plan(workspaceId, planId);
    atomic(root, 'chat/state.json', `${serialized}\n`);
    return state;
  }
  createExecution(workspaceId: string, planId: string, input: { id: string; target: 'manual' | 'orchestrator'; paths?: string[] }): PlanningExecution & { snapshotPath: string } {
    identifier(input.id);
    if (!['manual', 'orchestrator'].includes(input.target)) fail('Invalid execution target.');
    if (input.paths !== undefined && (!Array.isArray(input.paths) || input.paths.length > MAX_FILES)) fail('Invalid snapshot file selection.');
    const selected = [...new Set(['plan.md', ...(input.paths ?? [])])].map((relative) => validatePlanningPath(relative)).sort();
    if (selected.length > MAX_FILES) fail('Snapshot selection exceeds the file limit.', 413);
    const { root } = this.plan(workspaceId, planId);
    const runs = directory(root, 'runs');
    const destination = contained(runs, input.id);
    if (fs.existsSync(destination)) {
      const existing = this.getExecution(workspaceId, planId, input.id);
      if (existing.target !== input.target || JSON.stringify(existing.files.filter((file) => !file.path.startsWith('board/')).map((file) => file.path).sort()) !== JSON.stringify(selected)) fail('Execution ID already has a different request.', 409, 'EXECUTION_CONFLICT');
      return existing;
    }
    const staging = directory(runs, `.prepare-${input.id}-${randomUUID()}`);
    const files: PlanningExecution['files'] = [];
    let total = 0;
    for (const relative of selected) {
      const source = this.resolveFile(workspaceId, planId, relative);
      total += source.byteSize;
      if (total > MAX_SNAPSHOT_BYTES) fail('Execution snapshot exceeds 1 GiB.', 413);
      const output = contained(staging, relative, true);
      const sourceFd = fs.openSync(source.absolutePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const before = fs.fstatSync(sourceFd);
      const outputFd = fs.openSync(output, 'wx', 0o400);
      const digest = createHash('sha256');
      let copied = 0;
      try {
        const buffer = Buffer.alloc(1024 * 1024);
        for (;;) {
          const count = fs.readSync(sourceFd, buffer, 0, buffer.length, null);
          if (!count) break;
          copied += count;
          if (copied > source.byteSize) fail('Source changed during snapshot.', 409, 'REVISION_CONFLICT');
          digest.update(buffer.subarray(0, count));
          let written = 0;
          while (written < count) written += fs.writeSync(outputFd, buffer, written, count - written);
        }
        fs.fsyncSync(outputFd);
        const after = fs.fstatSync(sourceFd);
        if (copied !== source.byteSize || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) fail('Source changed during snapshot.', 409, 'REVISION_CONFLICT');
      } finally { fs.closeSync(sourceFd); fs.closeSync(outputFd); }
      files.push({ path: relative, mimeType: source.mimeType, byteSize: copied, sha256: digest.digest('hex') });
    }
    // Materialize a self-contained board from one hydrated revision. Its manifest
    // uses snapshot-local body paths, independent of future board writes.
    const board = this.readBoard(workspaceId, planId);
    if (board && board.board.sections.length) {
      const { manifest, bodies } = normalizeBoard(board.board, planId);
      manifest.updatedAt = board.board.updatedAt;
      const snapshotFiles: Array<[string, string]> = [
        ['board/board.json', `${JSON.stringify(manifest, null, 2)}\n`],
        ...[...bodies].map(([id, body]): [string, string] => [boardBodyPath(id), body]),
      ];
      if (files.length + snapshotFiles.length > MAX_FILES) fail('Snapshot selection exceeds the file limit.', 413);
      for (const [relative, content] of snapshotFiles) {
        const bytes = Buffer.from(content, 'utf8');
        total += bytes.length;
        if (total > MAX_SNAPSHOT_BYTES) fail('Execution snapshot exceeds 1 GiB.', 413);
        const output = contained(staging, relative, true);
        const fd = fs.openSync(output, 'wx', 0o400);
        try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        files.push({ path: relative, mimeType: relative.endsWith('.json') ? 'application/json' : 'text/markdown', byteSize: bytes.length, sha256: hash(bytes) });
      }
    }
    const receipt: PlanningExecution = { schemaVersion: 1, id: input.id, workspaceId, planId, target: input.target, createdAt: now(), status: 'prepared', files, ...(board?.board.sections.length ? { boardRevision: board.revision } : {}) };
    writeJson(staging, 'request.json', receipt); // Manifest last; incomplete staging directories are never executions.
    contained(root, `runs/${input.id}`);
    fs.renameSync(staging, destination);
    return { ...receipt, snapshotPath: destination };
  }
  getExecution(workspaceId: string, planId: string, executionId: string): PlanningExecution & { snapshotPath: string } {
    identifier(executionId);
    const { root } = this.plan(workspaceId, planId);
    const snapshotPath = contained(root, `runs/${executionId}`);
    if (!fs.existsSync(snapshotPath)) fail('Execution not found.', 404, 'EXECUTION_NOT_FOUND');
    const receipt = json<PlanningExecution>(snapshotPath, 'request.json');
    if (receipt.schemaVersion !== 1 || receipt.id !== executionId || receipt.planId !== planId || !['manual', 'orchestrator'].includes(receipt.target)
      || !['prepared', 'linked'].includes(receipt.status) || !Array.isArray(receipt.files) || receipt.files.length > MAX_FILES
      || !receipt.files.some((file) => file.path === 'plan.md') || new Set(receipt.files.map((file) => file.path)).size !== receipt.files.length
      || (receipt.boardRevision !== undefined && (!/^[a-f0-9]{64}$/.test(receipt.boardRevision) || !receipt.files.some((file) => file.path === 'board/board.json')))) fail('Invalid execution receipt.', 409);
    let total = 0;
    for (const file of receipt.files) {
      if (file.path !== 'board/board.json' && !/^board\/content\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.md$/.test(file.path)) validatePlanningPath(file.path);
      if (!/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.byteSize) || file.byteSize < 0) fail('Invalid execution manifest.', 409);
      total += file.byteSize;
      if (total > MAX_SNAPSHOT_BYTES) fail('Execution manifest exceeds the size limit.', 413);
      const filename = contained(snapshotPath, file.path);
      if (!fs.existsSync(filename)) fail('Execution snapshot file is missing.', 409, 'EXECUTION_CHANGED');
      const actual = fileDigest(filename, file.byteSize);
      if (actual.byteSize !== file.byteSize || actual.sha256 !== file.sha256) fail('Execution snapshot changed.', 409, 'EXECUTION_CHANGED');
    }
    return { ...receipt, workspaceId, snapshotPath };
  }
  recordExecutionTarget(workspaceId: string, planId: string, executionId: string, targetId: string): PlanningExecution & { snapshotPath: string } {
    identifier(targetId);
    const { snapshotPath, ...receipt } = this.getExecution(workspaceId, planId, executionId);
    if (receipt.targetId && receipt.targetId !== targetId) fail('Execution is already linked to another target.', 409, 'EXECUTION_CONFLICT');
    receipt.targetId = targetId;
    receipt.status = 'linked';
    writeJson(snapshotPath, 'request.json', receipt);
    return { ...receipt, snapshotPath };
  }
  listExecutions(workspaceId: string, planId: string): {
    executions: Array<{
      executionId: string;
      target: 'manual' | 'orchestrator';
      targetId: string | null;
      createdAt: string;
      boardRevision: string | null;
      planRevision: string | null;
    }>;
  } {
    const { root } = this.plan(workspaceId, planId);
    const runs = contained(root, 'runs');
    return { executions: readExecutionSummariesFromDir(runs) };
  }
  private historyPrefixMap(workspaceId: string, planId: string, extraPath?: string): Map<string, string> {
    const map = new Map<string, string>([[hash('plan.md').slice(0, 16), 'plan.md']]);
    for (const file of this.listFiles(workspaceId, planId)) {
      if (file.path.endsWith('.md')) map.set(hash(file.path).slice(0, 16), file.path);
    }
    if (extraPath) {
      const normalized = validatePlanningPath(extraPath, true);
      map.set(hash(normalized).slice(0, 16), normalized);
    }
    return map;
  }
  listHistory(workspaceId: string, planId: string, filter?: { kind?: 'board' | 'document'; path?: string }): PlanningHistoryEntry[] {
    const { root } = this.plan(workspaceId, planId);
    const historyDir = contained(root, '.history');
    if (!fs.existsSync(historyDir)) return [];
    const prefixMap = this.historyPrefixMap(workspaceId, planId, filter?.path);
    const entries: PlanningHistoryEntry[] = [];
    for (const name of fs.readdirSync(historyDir)) {
      if (name.startsWith('.')) continue;
      let stat: fs.Stats;
      try {
        const filename = contained(historyDir, name);
        stat = fs.lstatSync(filename);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
      } catch {
        continue;
      }
      if (name.startsWith('board-') && name.endsWith('.json')) {
        if (filter?.kind && filter.kind !== 'board') continue;
        if (filter?.path && filter.path !== 'board/board.json') continue;
        const match = /^board-(\d+)-/.exec(name);
        let createdAt = new Date(match ? Number(match[1]) : stat.mtimeMs).toISOString();
        let source: string | undefined;
        let summary: string | undefined;
        try {
          const parsed = JSON.parse(text(readBytes(historyDir, name, MAX_PLANNING_BOARD_BYTES))) as Record<string, unknown>;
          if (typeof parsed.timestamp === 'string' && Number.isFinite(Date.parse(parsed.timestamp))) createdAt = parsed.timestamp;
          if (typeof parsed.source === 'string') source = parsed.source;
          if (typeof parsed.summary === 'string') summary = parsed.summary;
        } catch { /* Preserve unreadable history entry metadata from stat/filename. */ }
        entries.push({
          id: name,
          kind: 'board',
          targetPath: 'board/board.json',
          createdAt,
          byteSize: stat.size,
          ...(source ? { source } : {}),
          ...(summary ? { summary } : {}),
        });
      } else if (name.endsWith('.md')) {
        if (filter?.kind && filter.kind !== 'document') continue;
        const match = /^([a-f0-9]{16})-(\d+)-[^.]+\.md$/.exec(name);
        if (!match) continue;
        const targetPath = prefixMap.get(match[1]) ?? 'unknown.md';
        if (filter?.path && targetPath !== filter.path) continue;
        entries.push({
          id: name,
          kind: 'document',
          targetPath,
          createdAt: new Date(Number(match[2])).toISOString(),
          byteSize: stat.size,
        });
      }
    }
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }
  readHistoryEntry(workspaceId: string, planId: string, entryId: string): PlanningHistoryEntry & { content?: string; board?: PlanningBoard; revision?: string } {
    safeName(entryId);
    const { root } = this.plan(workspaceId, planId);
    const historyDir = contained(root, '.history');
    const filename = contained(historyDir, entryId);
    if (!fs.existsSync(filename)) fail('History entry not found.', 404, 'HISTORY_NOT_FOUND');
    const entry = this.listHistory(workspaceId, planId).find((item) => item.id === entryId);
    if (!entry) fail('History entry not found.', 404, 'HISTORY_NOT_FOUND');
    if (entry.kind === 'board') {
      const parsed = json<Record<string, unknown>>(historyDir, entryId, MAX_PLANNING_BOARD_BYTES);
      const manifest = (parsed.manifest && typeof parsed.manifest === 'object' ? parsed.manifest : parsed) as StoredBoard;
      const board = hydrateBoard(manifest, root, planId);
      const { manifest: normalized, bodies } = normalizeBoard(board, planId);
      normalized.updatedAt = manifest.updatedAt ?? normalized.updatedAt;
      const revision = boardDigest(normalized, bodies);
      return { ...entry, board, content: JSON.stringify(board, null, 2), revision };
    }
    const raw = readBytes(historyDir, entryId, MAX_PLANNING_DOCUMENT_BYTES);
    const content = text(raw);
    return { ...entry, content, revision: hash(raw) };
  }
  restoreHistory(
    workspaceId: string,
    planId: string,
    entryId: string,
    expectedRevision?: string | null,
    nodeId?: string,
  ): { kind: 'board'; board: PlanningBoardVersion } | { kind: 'document'; document: { path: string; content: string; revision: string } } {
    const entry = this.readHistoryEntry(workspaceId, planId, entryId);
    if (entry.kind === 'document') {
      if (entry.targetPath === 'unknown.md') fail('Cannot determine target document path for this history entry.', 409, 'INVALID_PLANNING_DATA');
      const { root } = this.plan(workspaceId, planId);
      const targetFile = contained(root, entry.targetPath);
      const currentRev = fs.existsSync(targetFile) ? hash(readBytes(root, entry.targetPath, MAX_PLANNING_DOCUMENT_BYTES)) : null;
      if (expectedRevision !== undefined && expectedRevision !== currentRev) {
        fail('Document changed on disk. Reload and merge the draft.', 409, 'REVISION_CONFLICT');
      }
      const document = this.writeDocument(workspaceId, planId, {
        path: entry.targetPath,
        content: entry.content ?? '',
        expectedRevision: currentRev,
      });
      return { kind: 'document', document };
    }
    const current = this.readBoard(workspaceId, planId);
    if (expectedRevision !== undefined && (current?.revision ?? null) !== expectedRevision) {
      fail('Board changed on disk. Reload and merge the draft.', 409, 'REVISION_CONFLICT');
    }
    if (!entry.board) fail('History snapshot does not contain a valid board.', 409, 'INVALID_PLANNING_DATA');
    if (nodeId) {
      boardId(nodeId);
      if (!current) fail('Board not found.', 404, 'PLANNING_NOT_FOUND');
      const findNodeBody = (sections: PlanningBoardSection[]): { body: string; corrupt?: boolean } | undefined => {
        for (const sec of sections) {
          if (sec.id === nodeId) return { body: sec.body ?? '', corrupt: sec.corrupt };
          const item = sec.items?.find((it) => it.id === nodeId);
          if (item) return { body: item.body ?? '', corrupt: item.corrupt };
          if (sec.children) {
            const nested = findNodeBody(sec.children);
            if (nested) return nested;
          }
        }
        return undefined;
      };
      const historicalNode = findNodeBody(entry.board.sections);
      if (!historicalNode) fail(`Node "${nodeId}" not found in history snapshot.`, 404, 'HISTORY_NOT_FOUND');
      if (historicalNode.corrupt) fail(`Node "${nodeId}" is also corrupt in history snapshot.`, 409, 'INVALID_PLANNING_DATA');
      const nextBoard = structuredClone(current.board);
      const applyNodeBody = (sections: PlanningBoardSection[]): boolean => {
        for (const sec of sections) {
          if (sec.id === nodeId) {
            sec.body = historicalNode.body;
            sec.corrupt = false;
            delete sec.bodyError;
            return true;
          }
          const item = sec.items?.find((it) => it.id === nodeId);
          if (item) {
            item.body = historicalNode.body;
            item.corrupt = false;
            delete item.bodyError;
            return true;
          }
          if (sec.children && applyNodeBody(sec.children)) return true;
        }
        return false;
      };
      if (!applyNodeBody(nextBoard.sections)) fail(`Node "${nodeId}" not found on current board.`, 404, 'PLANNING_NOT_FOUND');
      const board = this.writeBoard(workspaceId, planId, {
        board: nextBoard,
        expectedRevision: current.revision,
        allowCorruptClear: true,
        source: 'history_restore',
        summary: `Restored node ${nodeId} from ${entryId}`,
      });
      return { kind: 'board', board };
    }
    if (entry.board.boardHealth?.corruptCount) {
      fail('History snapshot contains corrupt nodes and cannot be restored cleanly.', 409, 'CORRUPT_BOARD_NODE');
    }
    const board = this.writeBoard(workspaceId, planId, {
      board: entry.board,
      expectedRevision: current?.revision ?? null,
      allowCorruptClear: true,
      source: 'history_restore',
      summary: `Restored board from ${entryId}`,
    });
    return { kind: 'board', board };
  }
  repairPlan(
    workspaceId: string,
    planId: string,
    input: { mode: 'sanitize' | 'restore_history' | 'rebuild_from_plan'; path?: string; nodeId?: string },
  ): { repaired: boolean; mode: string; board?: PlanningBoardVersion; document?: { path: string; content: string; revision: string }; summary: string } {
    if (!['sanitize', 'restore_history', 'rebuild_from_plan'].includes(input.mode)) {
      fail('Invalid repair mode.');
    }
    const { root } = this.plan(workspaceId, planId);
    if (input.mode === 'restore_history') {
      const targetKind = input.path && input.path !== 'board/board.json' ? 'document' : 'board';
      const candidates = this.listHistory(workspaceId, planId, {
        kind: targetKind,
        ...(input.path ? { path: input.path } : {}),
      });
      for (const candidate of candidates) {
        try {
          const loaded = this.readHistoryEntry(workspaceId, planId, candidate.id);
          if (targetKind === 'document') {
            const restored = this.restoreHistory(workspaceId, planId, candidate.id);
            return { repaired: true, mode: input.mode, document: (restored as { document: { path: string; content: string; revision: string } }).document, summary: `Restored ${candidate.targetPath} from ${candidate.id}` };
          }
          if (input.nodeId) {
            const restored = this.restoreHistory(workspaceId, planId, candidate.id, undefined, input.nodeId);
            return { repaired: true, mode: input.mode, board: (restored as { board: PlanningBoardVersion }).board, summary: `Restored node ${input.nodeId} from ${candidate.id}` };
          }
          if (!loaded.board?.boardHealth?.corruptCount) {
            const restored = this.restoreHistory(workspaceId, planId, candidate.id);
            return { repaired: true, mode: input.mode, board: (restored as { board: PlanningBoardVersion }).board, summary: `Restored board from ${candidate.id}` };
          }
        } catch {
          // Try older history entry.
        }
      }
      fail('No valid history snapshot found to restore.', 404, 'HISTORY_NOT_FOUND');
    }
    if (input.mode === 'rebuild_from_plan') {
      const existing = (() => { try { return this.readBoard(workspaceId, planId); } catch { return null; } })();
      const outline = this.deriveOutline(workspaceId, planId);
      const sections: PlanningBoardSection[] = [];
      let current: PlanningBoardSection | null = null;
      for (const entry of outline.sections) {
        const section: PlanningBoardSection = { id: entry.id, title: entry.title, kind: 'section', body: entry.body };
        if (entry.level === 2) { sections.push(section); current = section; }
        else if (current) (current.children ??= []).push(section);
        else sections.push(section);
      }
      if (!sections.length) {
        const doc = this.readDocument(workspaceId, planId, 'plan.md');
        sections.push({ id: 'plan', title: this.plan(workspaceId, planId).metadata.title, kind: 'section', body: doc.content.replace(/^#\s+.*\n?/, '').trim() });
      }
      if (!existing && fs.existsSync(contained(root, 'board/board.json'))) {
        const history = directory(root, '.history');
        atomic(history, `board-${Date.now()}-${randomUUID()}.json`, readBytes(root, 'board/board.json', MAX_PLANNING_BOARD_BYTES));
      }
      const board = this.writeBoard(workspaceId, planId, {
        board: { schemaVersion: 1, planId, updatedAt: now(), sections },
        expectedRevision: existing?.revision ?? null,
        allowCorruptClear: true,
        source: 'repair_rebuild',
        summary: 'Rebuilt board from plan.md',
      });
      return { repaired: true, mode: input.mode, board, summary: 'Rebuilt board from plan.md' };
    }
    // mode === 'sanitize'
    if (input.path === 'chat/messages.jsonl') {
      const msgPath = contained(root, 'chat/messages.jsonl');
      if (!fs.existsSync(msgPath)) return { repaired: false, mode: input.mode, summary: 'No chat log to repair.' };
      const raw = sanitizeUtf8Bytes(readBytes(root, 'chat/messages.jsonl', MAX_CHAT_BYTES));
      const validLines: string[] = [];
      for (const line of raw.split('\n').filter(Boolean)) {
        try {
          const parsed = JSON.parse(line) as PlanningMessage;
          this.validateMessage(parsed);
          validLines.push(JSON.stringify(parsed));
        } catch {
          break;
        }
      }
      atomic(root, 'chat/messages.jsonl', validLines.length ? `${validLines.join('\n')}\n` : '');
      this.messageCache.delete(msgPath);
      return { repaired: true, mode: input.mode, summary: `Sanitized chat/messages.jsonl (${validLines.length} valid messages kept)` };
    }
    const isBoardTarget = !input.path || input.path === 'board.json' || input.path === 'board/board.json';
    if (!isBoardTarget) {
      const relative = validatePlanningPath(input.path!, true);
      const raw = readBytes(root, relative, MAX_PLANNING_DOCUMENT_BYTES);
      const history = directory(root, '.history');
      const prefix = `${hash(relative).slice(0, 16)}-`;
      atomic(history, `${prefix}${Date.now()}-${randomUUID()}.md`, raw);
      const sanitized = sanitizeUtf8Bytes(raw);
      atomic(root, relative, sanitized);
      this.update(workspaceId, planId, {});
      return {
        repaired: true,
        mode: input.mode,
        document: { path: relative, content: sanitized, revision: hash(sanitized) },
        summary: `Sanitized UTF-8/NUL bytes in ${relative}`,
      };
    }
    // Sanitize board/board.json (if needed) and corrupt board/content/*.md nodes
    const manifestFile = contained(root, 'board/board.json');
    if (!fs.existsSync(manifestFile)) fail('Board not found.', 404, 'PLANNING_NOT_FOUND');
    const rawManifestBytes = readBytes(root, 'board/board.json', MAX_PLANNING_BOARD_BYTES);
    let currentBoard: PlanningBoardVersion;
    try {
      currentBoard = this.readBoard(workspaceId, planId)!;
    } catch {
      const history = directory(root, '.history');
      atomic(history, `board-${Date.now()}-${randomUUID()}.json`, rawManifestBytes);
      const sanitizedManifest = JSON.parse(sanitizeUtf8Bytes(rawManifestBytes)) as StoredBoard;
      validatePlanningBoard(hydrateBoard(sanitizedManifest, root, planId), planId);
      writeJson(root, 'board/board.json', sanitizedManifest);
      this.boardCache.delete(manifestFile);
      currentBoard = this.readBoard(workspaceId, planId)!;
    }
    const rawManifest = json<StoredBoard>(root, 'board/board.json', MAX_PLANNING_BOARD_BYTES);
    const storedPaths = new Map<string, string>();
    const collectPaths = (sections: StoredBoardSection[]) => {
      for (const sec of sections) {
        if (sec.bodyPath) storedPaths.set(sec.id, sec.bodyPath);
        for (const it of sec.items ?? []) if (it.bodyPath) storedPaths.set(it.id, it.bodyPath);
        if (sec.children) collectPaths(sec.children);
      }
    };
    collectPaths(rawManifest.sections);
    const nextBoard = structuredClone(currentBoard.board);
    let repairedCount = 0;
    const sanitizeNode = (node: PlanningBoardSection | PlanningBoardItem) => {
      if (input.nodeId && node.id !== input.nodeId) return;
      if (!node.corrupt && !input.nodeId) return;
      const bodyPath = storedPaths.get(node.id);
      if (bodyPath) {
        try {
          const file = contained(root, bodyPath);
          node.body = fs.existsSync(file) ? sanitizeUtf8Bytes(readBytes(root, bodyPath, MAX_PLANNING_BOARD_BODY_BYTES)) : '';
        } catch {
          node.body = '';
        }
      } else {
        node.body = '';
      }
      node.corrupt = false;
      delete node.bodyError;
      repairedCount++;
    };
    const walkSanitize = (sections: PlanningBoardSection[]) => {
      for (const sec of sections) {
        sanitizeNode(sec);
        for (const it of sec.items ?? []) sanitizeNode(it);
        if (sec.children) walkSanitize(sec.children);
      }
    };
    walkSanitize(nextBoard.sections);
    if (repairedCount === 0) return { repaired: false, mode: input.mode, board: currentBoard, summary: 'No corrupt board nodes found.' };
    const saved = this.writeBoard(workspaceId, planId, {
      board: nextBoard,
      expectedRevision: currentBoard.revision,
      allowCorruptClear: true,
      source: 'repair_sanitize',
      summary: `Sanitized ${repairedCount} board node(s)`,
    });
    return { repaired: true, mode: input.mode, board: saved, summary: `Sanitized ${repairedCount} board node(s)` };
  }
  patchBoard(workspaceId: string, planId: string, input: { expectedRevision: unknown; edits: unknown; actor?: PlanningBoardAuthor }): PlanningBoardVersion {
    const expected = expectedBoardRevision(input.expectedRevision);
    const edits = parseBoardEdits(input.edits);
    const current = this.readBoard(workspaceId, planId);
    if (!current) {
      if (expected !== null) fail('Board changed on disk. Reload and merge the draft.', 409, 'REVISION_CONFLICT');
      const empty: PlanningBoard = { schemaVersion: 2, planId, updatedAt: now(), sections: [] };
      const next = applyBoardEdits(empty, edits);
      return this.writeBoard(workspaceId, planId, { board: next, expectedRevision: null, source: 'board_patch', actor: input.actor });
    }
    if (current.revision === expected) {
      const corruptIds = new Set(current.board.boardHealth?.errors.map((entry) => entry.nodeId) ?? []);
      const repairedIds = new Set<string>();
      for (const edit of edits) {
        if ((edit.op === undefined || edit.op === 'update') && edit.target !== 'board' && edit.id && corruptIds.has(edit.id)) {
          if (typeof edit.changes.body !== 'string') {
            fail(`Board node "${edit.id}" is corrupt; repair or replace its body before editing other fields.`, 409, 'CORRUPT_BOARD_NODE');
          }
          repairedIds.add(edit.id);
        }
      }
      const next = applyBoardEdits(current.board, edits);
      if (repairedIds.size > 0) {
        const clearRepaired = (sections: PlanningBoardSection[]) => {
          for (const sec of sections) {
            if (repairedIds.has(sec.id)) { sec.corrupt = false; delete sec.bodyError; }
            for (const it of sec.items ?? []) {
              if (repairedIds.has(it.id)) { it.corrupt = false; delete it.bodyError; }
            }
            if (sec.children) clearRepaired(sec.children);
          }
        };
        clearRepaired(next.sections);
      }
      return this.writeBoard(workspaceId, planId, {
        board: next,
        expectedRevision: current.revision,
        preserveUntouchedCorrupt: corruptIds.size > 0,
        source: 'board_patch',
        actor: input.actor,
      });
    }
    // Attempt safe disjoint node auto-merge if a matching base revision exists in .history/
    if (expected !== null && !current.board.boardHealth?.corruptCount) {
      const baseBoard = this.findBoardHistoryByRevision(workspaceId, planId, expected);
      if (baseBoard && canAutoMergeBoardEdits(baseBoard, current.board, edits)) {
        const merged = applyBoardEdits(current.board, edits);
        return this.writeBoard(workspaceId, planId, {
          board: merged,
          expectedRevision: current.revision,
          source: 'board_patch_merge',
          summary: 'Auto-merged disjoint board edits',
          actor: input.actor,
        });
      }
    }
    fail('Board changed on disk. Reload and merge the draft.', 409, 'REVISION_CONFLICT');
  }
  private findBoardHistoryByRevision(workspaceId: string, planId: string, revision: string): PlanningBoard | null {
    for (const entry of this.listHistory(workspaceId, planId, { kind: 'board' })) {
      try {
        const loaded = this.readHistoryEntry(workspaceId, planId, entry.id);
        if (loaded.revision === revision && loaded.board && !loaded.board.boardHealth?.corruptCount) {
          return loaded.board;
        }
      } catch { /* Skip unreadable history entries. */ }
    }
    return null;
  }
}

export interface PlanningExecutionSummary {
  executionId: string;
  target: 'manual' | 'orchestrator';
  targetId: string | null;
  createdAt: string;
  boardRevision: string | null;
  planRevision: string | null;
  sharedRevision: number | null;
}

export function readExecutionSummariesFromDir(runsDir: string): PlanningExecutionSummary[] {
  if (!fs.existsSync(runsDir)) return [];
  const entries = fs.readdirSync(runsDir, { withFileTypes: true });
  const results: PlanningExecutionSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const requestPath = path.join(runsDir, entry.name, 'request.json');
    if (!fs.existsSync(requestPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(requestPath, 'utf8')) as Partial<PlanningExecution> & { sharedRevision?: unknown };
      if (raw.schemaVersion !== 1 || typeof raw.id !== 'string' || !['manual', 'orchestrator'].includes(String(raw.target))
        || typeof raw.createdAt !== 'string' || !Array.isArray(raw.files)) continue;
      const planFile = raw.files.find((file) => file && file.path === 'plan.md');
      results.push({
        executionId: raw.id,
        target: raw.target as 'manual' | 'orchestrator',
        targetId: typeof raw.targetId === 'string' ? raw.targetId : null,
        createdAt: raw.createdAt,
        boardRevision: typeof raw.boardRevision === 'string' ? raw.boardRevision : null,
        planRevision: typeof planFile?.sha256 === 'string' ? planFile.sha256 : null,
        sharedRevision: typeof raw.sharedRevision === 'number' && Number.isSafeInteger(raw.sharedRevision) ? raw.sharedRevision : null,
      });
    } catch {
      // Skip malformed or partially-written receipts.
    }
  }
  results.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.executionId.localeCompare(a.executionId));
  return results;
}

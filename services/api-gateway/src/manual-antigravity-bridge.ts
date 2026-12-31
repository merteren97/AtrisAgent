import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { unwrapAntigravityArg, unwrapAntigravityArgsRecord } from '@atris-agent-code/runtime-host';
import {
  extractReasoningFromModelSlug,
  formatCleanModelDisplayName,
  stripCliPrefixFromModelLabel,
  type ActivityToolKind,
  type RuntimeType,
  type WorkerAuthority,
  type WorkerModelSource,
  type WorkerOrigin,
  type WorkerOutcome,
  type WorkerTermination,
} from '@atris-agent-code/domain';
import { readTail } from './manual-provider-bridge';
import { normalizeManualTool, sanitizePublicText } from './manual-tool-normalizer';
import type { ManualAgent, ManualMessage, ManualQuestion } from './manual-conversations';

export interface ManualToolSubagent {
  conversationId?: string;
  role?: string;
  typeName?: string;
  model?: string;
  runtimeType?: RuntimeType | string;
  modelId?: string;
  modelDisplayName?: string;
  reasoningLevel?: string;
  modelSource?: WorkerModelSource;
  origin?: WorkerOrigin;
  authority?: WorkerAuthority;
  outcome?: WorkerOutcome;
}

export interface ManualToolArtifact {
  path: string;
  title: string;
  summary?: string;
  content?: string;
  requestFeedback?: boolean;
}

export interface ManualSwarmMember {
  name: string;
  conversationId: string;
  role: 'coordinator' | 'worker';
  model?: string;
  workspaceMode?: 'inherit' | 'share' | 'branch';
  state: 'working' | 'waiting' | 'stopped' | 'killed';
  completedSignaled?: boolean;
  failed?: boolean;
  error?: string;
  statusMessage?: string;
  runtimeType?: string;
  accessMode?: 'read-only' | 'workspace-write';
  task?: string;
  threadTitle?: string;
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

export interface ManualSwarmSubagent {
  conversationId: string;
  role: string;
  typeName?: string;
  model?: string;
  task?: string;
  state: 'alive' | 'stopped' | 'unknown';
  runtimeType?: RuntimeType | string;
  modelId?: string;
  modelDisplayName?: string;
  reasoningLevel?: string;
  modelSource?: WorkerModelSource;
  origin?: WorkerOrigin;
  authority?: WorkerAuthority;
  outcome?: WorkerOutcome;
}

export interface ManualSwarmThread {
  id: string;
  title: string;
  goal?: string;
  origin?: WorkerOrigin;
  tasks: string[];
}

export interface ManualSwarmSummary {
  title?: string;
  goal?: { title: string; line: string };
  threads?: ManualSwarmThread[];
  members: ManualSwarmMember[];
  subagents: ManualSwarmSubagent[];
  totalBoardCount: number;
  latestBoardSeq: number;
}

export interface ManualBackgroundTask {
  id: string;
  command: string;
  summary?: string;
  status: 'running';
  startedAt?: string;
  isDaemon?: boolean;
  urls?: string[];
  logTail?: string;
  source: 'antigravity' | 'pty';
  pid?: number;
}

export interface ManualSwarmBoardMessage {
  id?: string;
  source?: 'native' | 'managed';
  seq: number;
  agent: string;
  text: string;
  time?: string;
  kind?: string;
}

export interface ManualSwarmBoardResponse {
  messages: ManualSwarmBoardMessage[];
  totalCount: number;
  hasMore: boolean;
  oldestSeq?: number;
  latestSeq?: number;
}

export type ManualToolCategory = 'coordination' | 'subagent' | 'artifact' | 'standard';

export interface ManualToolItem {
  id: string;
  name: string;
  summary: string;
  detail?: string;
  output?: string;
  status: 'running' | 'completed' | 'failed';
  subagent?: ManualToolSubagent;
  artifact?: ManualToolArtifact;
  mcpServer?: string;
  mcpTool?: string;
  toolCategory?: ManualToolCategory;
  toolKind?: ActivityToolKind;
  labelKey?: string;
  labelParams?: Record<string, string | number>;
  target?: string;
}

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const UUID_FINDER = /\b([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\b/i;
const EXT_CLI_ID_RE = /^ext-cli:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}):(\d+):(\d+)$/i;
const SAFE_MODEL_SLUG_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const SAFE_REASONING_RE = /^[a-zA-Z0-9_-]{1,24}$/;
const BACKGROUND_TASK_RE = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/i;
const GLOG_TS_RE = /^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/;

interface ExternalCrossCliMeta {
  runtimeType: 'codex' | 'claude_code' | 'opencode';
  cliLabel: string;
  modelSlug?: string;
  reasoningLevel?: string;
  modelDisplayName?: string;
  displayName: string;
  task?: string;
}

function formatExternalCliLabel(runtimeType: ExternalCrossCliMeta['runtimeType']): string {
  if (runtimeType === 'codex') return 'Codex';
  if (runtimeType === 'claude_code') return 'Claude Code';
  return 'OpenCode';
}

function extractSafeModelFromCommand(cmd: string): string | undefined {
  const match = /(?:^|\s)(?:-m|--model)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"';&|]+))/i.exec(cmd);
  const raw = (match?.[1] || match?.[2] || match?.[3] || '').trim();
  if (!raw || raw.startsWith('-') || !SAFE_MODEL_SLUG_RE.test(raw)) return undefined;
  return raw;
}

function extractSafeReasoningFromCommand(cmd: string): string | undefined {
  const configMatch = /(?:^|\s)-c\s+(?:"([^"]*)"|'([^']*)'|([^\s"';&|]+))/gi;
  for (const m of cmd.matchAll(configMatch)) {
    const val = (m[1] || m[2] || m[3] || '').trim();
    const effort = /^model_reasoning_effort\s*=\s*["']?([a-zA-Z0-9_-]{1,24})["']?$/i.exec(val);
    if (effort?.[1] && SAFE_REASONING_RE.test(effort[1])) return effort[1].toLowerCase();
  }
  const flagMatch = /(?:^|\s)(?:--reasoning-effort|--effort)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"';&|]+))/i.exec(cmd);
  const raw = (flagMatch?.[1] || flagMatch?.[2] || flagMatch?.[3] || '').trim().toLowerCase();
  if (!raw || !SAFE_REASONING_RE.test(raw)) return undefined;
  return raw;
}

/**
 * Detects external Cross-CLI subagent invocations inside a `run_command` string.
 * SECURITY: Never returns or echoes raw `CommandLine`, env vars, or shell args.
 */
function detectExternalCrossCliCommand(
  rawCommand: unknown,
  rawToolSummary: unknown,
): ExternalCrossCliMeta | undefined {
  if (typeof rawCommand !== 'string' || !rawCommand.trim()) return undefined;
  const cmd = rawCommand.trim();
  const cmdPrefix = '(?:^|[;&|\\n]\\s*)(?:(?:\\$env:[A-Za-z0-9_]+\\s*=\\s*[^;\\n]+;\\s*)*)(?:(?:[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*)(?:&\\s*)?(?:["\']?(?:[A-Za-z]:\\\\|\\/)?[^\\s"\';&|]*[\\\\/])?';
  let runtimeType: ExternalCrossCliMeta['runtimeType'] | undefined;
  if (new RegExp(`${cmdPrefix}codex(?:\\.(?:exe|cmd|bat))?["']?\\s+(?:exec|review|apply|e)\\b`, 'i').test(cmd)
    || (new RegExp(`${cmdPrefix}codex(?:\\.(?:exe|cmd|bat))?["']?\\s+(?:-m|--model)\\b`, 'i').test(cmd)
      && !/\b(?:--help|-h|--version|-V|login|logout|auth|mcp|completion)\b/i.test(cmd))) {
    runtimeType = 'codex';
  } else if (new RegExp(`${cmdPrefix}claude(?:\\.(?:exe|cmd|bat))?["']?\\s+(?:[^;&|\\n]*\\s)?(?:-p|--print)(?:\\s|$)`, 'i').test(cmd)) {
    runtimeType = 'claude_code';
  } else if (new RegExp(`${cmdPrefix}opencode(?:\\.(?:exe|cmd|bat))?["']?\\s+run(?:\\s|$)`, 'i').test(cmd)) {
    runtimeType = 'opencode';
  }
  if (!runtimeType) return undefined;

  const cliLabel = formatExternalCliLabel(runtimeType);
  const modelSlug = extractSafeModelFromCommand(cmd);
  const reasoningLevel = extractSafeReasoningFromCommand(cmd)
    || (modelSlug ? extractReasoningFromModelSlug(modelSlug) : undefined);
  const modelDisplayName = modelSlug
    ? (formatCleanModelDisplayName(modelSlug, reasoningLevel) || modelSlug)
    : undefined;
  const safeSummary = typeof rawToolSummary === 'string' && rawToolSummary.trim()
    ? sanitizePublicText(rawToolSummary.trim(), 240)
    : undefined;
  const displayName = safeSummary
    ? (sanitizePublicText(safeSummary, 80) || `${cliLabel} CLI`)
    : `${cliLabel} CLI`;

  return {
    runtimeType,
    cliLabel,
    ...(modelSlug ? { modelSlug } : {}),
    ...(reasoningLevel ? { reasoningLevel } : {}),
    ...(modelDisplayName ? { modelDisplayName } : {}),
    displayName,
    ...(safeSummary ? { task: safeSummary } : {}),
  };
}

function extractBackgroundTaskId(step: any): string | undefined {
  if (!step || step.type !== 'GENERIC' || typeof step.content !== 'string') return undefined;
  const match = BACKGROUND_TASK_RE.exec(step.content);
  return match?.[1]?.trim().toLowerCase() || undefined;
}

function parseLogLineTimestampMs(line: string, refMs: number | undefined): number | undefined {
  const isoMatch = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(line);
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed)) return parsed;
  }
  const glogMatch = GLOG_TS_RE.exec(line);
  if (glogMatch) {
    const refDate = refMs !== undefined && Number.isFinite(refMs) ? new Date(refMs) : new Date();
    const month = Number(glogMatch[1]) - 1;
    const day = Number(glogMatch[2]);
    const hour = Number(glogMatch[3]);
    const minute = Number(glogMatch[4]);
    const second = Number(glogMatch[5]);
    const ms = glogMatch[6] ? Number(glogMatch[6].slice(0, 3).padEnd(3, '0')) : 0;
    let year = refDate.getFullYear();
    let candidate = new Date(year, month, day, hour, minute, second, ms).getTime();
    if (candidate - refDate.getTime() > 180 * 24 * 60 * 60 * 1000) {
      year -= 1;
      candidate = new Date(year, month, day, hour, minute, second, ms).getTime();
    }
    if (Number.isFinite(candidate)) return candidate;
  }
  return undefined;
}
interface Binding { launchId: string; sessionId?: string }
interface CachedTranscript { mtimeMs: number; size: number; truncated: boolean; parsed: ParsedTranscriptState }
const TRANSCRIPT_CACHE = new Map<string, CachedTranscript>();
const TRANSCRIPT_CACHE_LIMIT = 32;
interface CachedFileValue { mtimeMs: number; size: number; value: unknown }
const SWARM_FILE_CACHE = new Map<string, CachedFileValue>();
const SWARM_FILE_CACHE_LIMIT = 64;
const CHILD_HEAD_MODEL_CACHE = new Map<string, { mtimeMs: number; size: number; model?: string }>();
const CHILD_STATUS_CACHE = new Map<string, { mtimeMs: number; size: number; cleanCompleted: boolean; hasError: boolean; hasActiveWork: boolean }>();
const CHILD_CACHE_LIMIT = 128;

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function readChildTranscriptHeadModel(filename: string): string | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return undefined;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const canonical = fs.realpathSync(filename);
    const cached = CHILD_HEAD_MODEL_CACHE.get(canonical);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      CHILD_HEAD_MODEL_CACHE.delete(canonical);
      CHILD_HEAD_MODEL_CACHE.set(canonical, cached);
      return cached.model;
    }
    const maxBytes = Math.min(stat.size, 64 * 1024);
    let model: string | undefined;
    if (maxBytes > 0) {
      const buf = Buffer.allocUnsafe(maxBytes);
      const read = fs.readSync(fd, buf, 0, maxBytes, 0);
      const text = buf.subarray(0, read).toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let item: any;
        try { item = JSON.parse(line); } catch { continue; }
        if (
          item
          && typeof item === 'object'
          && item.type === 'PLANNER_RESPONSE'
          && (!item.source || item.source === 'MODEL')
          && typeof item.model === 'string'
          && item.model.trim()
        ) {
          model = item.model.trim();
          break;
        }
      }
    }
    setBoundedCache(CHILD_HEAD_MODEL_CACHE, canonical, { mtimeMs: stat.mtimeMs, size: stat.size, model }, CHILD_CACHE_LIMIT);
    return model;
  } catch {
    return undefined;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function readChildTranscriptCompletion(filename: string): { cleanCompleted: boolean; hasError: boolean; hasActiveWork: boolean } {
  let fd: number;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return { cleanCompleted: false, hasError: false, hasActiveWork: false };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { cleanCompleted: false, hasError: false, hasActiveWork: false };
    const canonical = fs.realpathSync(filename);
    const cached = CHILD_STATUS_CACHE.get(canonical);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      CHILD_STATUS_CACHE.delete(canonical);
      CHILD_STATUS_CACHE.set(canonical, cached);
      return { cleanCompleted: cached.cleanCompleted, hasError: cached.hasError, hasActiveWork: cached.hasActiveWork };
    }
    const maxBytes = Math.min(stat.size, 256 * 1024);
    let cleanCompleted = false;
    let hasError = false;
    let hasActiveWork = false;
    if (maxBytes > 0) {
      const offset = stat.size - maxBytes;
      const buf = Buffer.allocUnsafe(maxBytes);
      const read = fs.readSync(fd, buf, 0, maxBytes, offset);
      const raw = buf.subarray(0, read).toString('utf8');
      const lines = raw.split(/\r?\n/);
      if (offset > 0 && lines.length > 0) lines.shift();
      const steps = new Map<number, any>();
      for (const line of lines) {
        if (!line.trim()) continue;
        let item: any;
        try { item = JSON.parse(line); } catch { continue; }
        if (item && typeof item === 'object' && Number.isInteger(item.step_index) && item.step_index >= 0) {
          steps.set(item.step_index, item);
        }
      }
      const sorted = [...steps.entries()].sort(([a], [b]) => a - b);
      if (sorted.length > 0) {
        const [latestIdx, latestStep] = sorted[sorted.length - 1];
        const latestStatus = String(latestStep?.status || '').toUpperCase();
        if (latestStatus === 'ERROR' || latestStatus === 'CANCELLED' || latestStatus === 'CANCELED') {
          hasError = true;
        } else {
          const lastPlanner = [...sorted].reverse().find(([, step]) => step?.type === 'PLANNER_RESPONSE' && step?.source === 'MODEL');
          if (lastPlanner) {
            const [plannerIdx, plannerStep] = lastPlanner;
            const plannerStatus = String(plannerStep?.status || '').toUpperCase();
            if (plannerStatus === 'ERROR' || plannerStatus === 'CANCELLED' || plannerStatus === 'CANCELED') {
              hasError = true;
            } else if (plannerStatus === 'DONE') {
              const calls = Array.isArray(plannerStep.tool_calls) ? plannerStep.tool_calls : [];
              const afterPlanner = sorted.filter(([idx]) => idx > plannerIdx);
              const anyErrorAfter = afterPlanner.some(([, s]) => {
                const st = String(s?.status || '').toUpperCase();
                return st === 'ERROR' || st === 'CANCELLED' || st === 'CANCELED';
              });
              const anyUserAfter = afterPlanner.some(([, s]) => s?.type === 'USER_INPUT' && s?.source === 'USER_EXPLICIT');
              const anyRunningAfter = afterPlanner.some(([, s]) => {
                const st = String(s?.status || '').toUpperCase();
                return (st === 'RUNNING' || st === 'PENDING' || st === 'WAITING') && !extractBackgroundTaskId(s);
              });
              const anyWakeupMessageAfter = afterPlanner.some(([, s]) =>
                s?.type === 'SYSTEM_MESSAGE'
                && typeof s?.content === 'string'
                && !/\bsender=system\b/i.test(s.content),
              );
              if (anyErrorAfter) {
                hasError = true;
              } else if (anyUserAfter || anyRunningAfter || anyWakeupMessageAfter) {
                hasActiveWork = true;
              } else {
                const onlySystemAfter = afterPlanner.every(([, s]) => s?.type === 'SYSTEM_MESSAGE');
                if (calls.length === 0 && (plannerIdx === latestIdx || onlySystemAfter)) {
                  cleanCompleted = true;
                } else if (
                  calls.length > 0
                  && afterPlanner.length > 0
                  && calls.every((c: any) => c?.name === 'swarm_wait' || c?.name === 'post_message' || c?.name === 'send_message')
                  && calls.every((_: unknown, callIdx: number) => {
                    const resultStep = steps.get(plannerIdx + 1 + callIdx);
                    return resultStep?.type === 'GENERIC' && String(resultStep?.status || '').toUpperCase() === 'DONE';
                  })
                  && afterPlanner.every(([, s]) => s?.type !== 'GENERIC' || String(s?.status || '').toUpperCase() === 'DONE')
                ) {
                  cleanCompleted = true;
                }
              }
            } else {
              hasActiveWork = true;
            }
          } else {
            hasActiveWork = sorted.some(([, s]) => {
              const st = String(s?.status || '').toUpperCase();
              return st === 'RUNNING' || st === 'PENDING' || st === 'WAITING' || s?.type === 'USER_INPUT';
            });
          }
        }
      }
    }
    setBoundedCache(CHILD_STATUS_CACHE, canonical, { mtimeMs: stat.mtimeMs, size: stat.size, cleanCompleted, hasError, hasActiveWork }, CHILD_CACHE_LIMIT);
    return { cleanCompleted, hasError, hasActiveWork };
  } catch {
    return { cleanCompleted: false, hasError: false, hasActiveWork: false };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function stripQuotedAndCodeSegments(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/"[^"]*"/g, ' ')
    .replace(/'[^']*'/g, ' ');
}

function hasUnquotedDoneSignal(text: string): boolean {
  return /\[done\]/i.test(stripQuotedAndCodeSegments(text));
}

function hasUnquotedFailureSignal(text: string): boolean {
  return /\[(?:failed|error)\]/i.test(stripQuotedAndCodeSegments(text));
}

function inferRuntimeTypeFromHint(raw?: string): RuntimeType | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower.includes('antigravity') || lower === 'agy') return 'antigravity';
  if (lower.includes('codex')) return 'codex';
  if (lower.includes('claude')) return 'claude_code';
  if (lower.includes('opencode')) return 'opencode';
  if (lower.includes('openai')) return 'openai_compatible';
  return undefined;
}

function readCachedSwarmFile<T>(filename: string, parse: (raw: string) => T): T | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return undefined;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return undefined;
    const cached = SWARM_FILE_CACHE.get(filename);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      SWARM_FILE_CACHE.delete(filename);
      SWARM_FILE_CACHE.set(filename, cached);
      return cached.value as T;
    }
    const raw = fs.readFileSync(fd, 'utf8');
    const value = parse(raw);
    SWARM_FILE_CACHE.delete(filename);
    SWARM_FILE_CACHE.set(filename, { mtimeMs: stat.mtimeMs, size: stat.size, value });
    if (SWARM_FILE_CACHE.size > SWARM_FILE_CACHE_LIMIT) {
      const oldest = SWARM_FILE_CACHE.keys().next().value;
      if (oldest) SWARM_FILE_CACHE.delete(oldest);
    }
    return value;
  } catch {
    return undefined;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function parseBoardJsonl(raw: string): ManualSwarmBoardMessage[] {
  const messages: ManualSwarmBoardMessage[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (!item || typeof item !== 'object') continue;
      if (typeof item.seq !== 'number' || !Number.isFinite(item.seq)) continue;
      if (typeof item.agent !== 'string' || typeof item.text !== 'string') continue;
      messages.push({
        seq: item.seq,
        agent: item.agent,
        text: item.text,
        ...(typeof item.time === 'string' && item.time ? { time: item.time } : {}),
        ...(typeof item.kind === 'string' && item.kind ? { kind: item.kind } : {}),
      });
    } catch {
      // Ignore partial mid-write JSONL lines.
    }
  }
  return messages;
}

function normalizeSubagentState(rawState: unknown): ManualSwarmSubagent['state'] {
  if (typeof rawState !== 'string') return 'unknown';
  if (/alive/i.test(rawState)) return 'alive';
  if (/stop|done|finish|cancel|fail|error|kill/i.test(rawState)) return 'stopped';
  return 'unknown';
}

function readParsedTranscript(filename: string, sessionId: string): { parsed: ParsedTranscriptState; truncated: boolean; mtimeIso?: string } {
  let stat: fs.Stats | undefined;
  try { stat = fs.statSync(filename); } catch {}
  const key = `${filename}\u0000${sessionId}`;
  if (stat) {
    const cached = TRANSCRIPT_CACHE.get(key);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      TRANSCRIPT_CACHE.delete(key);
      TRANSCRIPT_CACHE.set(key, cached);
      return { parsed: cached.parsed, truncated: cached.truncated, mtimeIso: stat.mtime.toISOString() };
    }
  }
  const tail = readTail(filename);
  const parsed = parseTranscriptInternal(tail.source, sessionId);
  if (stat) {
    TRANSCRIPT_CACHE.delete(key);
    TRANSCRIPT_CACHE.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, truncated: tail.truncated, parsed });
    if (TRANSCRIPT_CACHE.size > TRANSCRIPT_CACHE_LIMIT) {
      const oldest = TRANSCRIPT_CACHE.keys().next().value;
      if (oldest) TRANSCRIPT_CACHE.delete(oldest);
    }
  }
  return { parsed, truncated: tail.truncated, mtimeIso: stat?.mtime.toISOString() };
}

function basenameAny(filePath: string): string {
  return filePath.includes('\\') ? path.win32.basename(filePath) : path.basename(filePath);
}

export function stripAntigravityResultHeaders(content: string): string {
  return content
    .replace(/^(?:(?:Created At|Completed At):\s*[^\r\n]*\r?\n?)+/i, '')
    .trim();
}

function parseGenericResultJson(content: string): Record<string, any> | undefined {
  const cleaned = stripAntigravityResultHeaders(content);
  if (!cleaned) return undefined;
  const tryParse = (candidate: string): Record<string, any> | undefined => {
    try {
      const parsed = JSON.parse(candidate);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, any>
        : undefined;
    } catch {
      return undefined;
    }
  };
  const direct = tryParse(cleaned);
  if (direct) return direct;
  const braceIndex = cleaned.indexOf('{');
  if (braceIndex > 0) {
    return tryParse(cleaned.slice(braceIndex));
  }
  return undefined;
}

function parseMcpToolResultJson(
  resultJson: Record<string, any> | undefined,
  rawOutput: string | undefined,
): Record<string, any> | undefined {
  if (resultJson && typeof resultJson === 'object') {
    if (Array.isArray(resultJson.content) && typeof resultJson.content[0]?.text === 'string') {
      const inner = parseGenericResultJson(resultJson.content[0].text);
      if (inner) return inner;
    }
    if (resultJson.result && typeof resultJson.result === 'object' && !Array.isArray(resultJson.result)) {
      return resultJson.result as Record<string, any>;
    }
    return resultJson;
  }
  if (typeof rawOutput === 'string' && rawOutput.trim()) {
    const parsed = parseGenericResultJson(rawOutput);
    if (parsed) return parseMcpToolResultJson(parsed, undefined);
  }
  return undefined;
}

function extractMcpSubagentConversationId(
  parsedResult: Record<string, any> | undefined,
  rawOutput: string | undefined,
): string | undefined {
  const candidates = [
    parsedResult?.conversationId,
    parsedResult?.conversation_id,
    parsedResult?.id,
    parsedResult?.result?.conversationId,
    parsedResult?.result?.conversation_id,
    parsedResult?.result?.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  if (typeof rawOutput === 'string') {
    const match = UUID_FINDER.exec(rawOutput);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function userRequestText(content: string): string {
  // The CLI records a prompt envelope, not just what was typed. Only unwrap a
  // complete envelope with self-contained trailing metadata tags; never strip
  // arbitrary XML/Markdown from a user's request or from an assistant's response.
  const envelope = /^\s*<USER_REQUEST>\s*\n?([\s\S]*)<\/USER_REQUEST>([\s\S]*)$/.exec(content);
  if (!envelope) return content;
  const metadata = /\s*<([A-Z][A-Z0-9_]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/y;
  const suffix = envelope[2];
  let offset = 0;
  while (suffix.slice(offset).trim()) {
    metadata.lastIndex = offset;
    if (!metadata.exec(suffix)) return content;
    offset = metadata.lastIndex;
  }
  return envelope[1].trim();
}

export function parseAntigravityQuestions(rawQuestions: unknown, id: string): ManualQuestion | undefined {
  let value = unwrapAntigravityArg(rawQuestions);
  if (typeof value === 'string') value = unwrapAntigravityArg(value);
  const rawList = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && Array.isArray((value as Record<string, unknown>).questions)
      ? (value as Record<string, unknown>).questions as unknown[]
      : null;
  if (!rawList || rawList.length === 0) return undefined;

  const validEntries = rawList.filter((entry): entry is Record<string, any> =>
    Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as any).question === 'string' && (Array.isArray((entry as any).options) || (entry as any).custom !== false)),
  );
  if (validEntries.length === 0) return undefined;

  const questions: ManualQuestion['questions'] = validEntries.map((entry, idx) => {
    const options: Array<{ label: string; description?: string }> = [];
    for (const option of (Array.isArray(entry.options) ? entry.options : []) as unknown[]) {
      if (typeof option === 'string') {
        if (option.trim()) options.push({ label: option });
      } else if (option && typeof option === 'object' && !Array.isArray(option)) {
        const optRecord = option as Record<string, unknown>;
        const label = typeof optRecord.label === 'string'
          ? optRecord.label
          : typeof optRecord.text === 'string'
            ? optRecord.text
            : undefined;
        if (label) {
          options.push({
            label,
            ...(typeof optRecord.description === 'string' ? { description: optRecord.description } : {}),
          });
        }
      }
    }
    const header = typeof entry.header === 'string' && entry.header.trim()
      ? entry.header
      : validEntries.length > 1
        ? `Question ${idx + 1}/${validEntries.length}`
        : '';
    return {
      header,
      question: entry.question,
      options,
      multiple: Boolean(entry.is_multi_select ?? entry.multiple ?? entry.multiSelect),
      custom: entry.custom !== false,
    };
  });

  return questions.length ? { id, questions } : undefined;
}

export function buildAntigravityToolItem(
  toolName: string,
  rawArgs: Record<string, any>,
  options: {
    id: string;
    status: ManualToolItem['status'];
    output?: string;
    subagentId?: string;
    question?: ManualQuestion;
  },
): ManualToolItem {
  const args = unwrapAntigravityArgsRecord(rawArgs);
  const filePath = typeof args.Path === 'string'
    ? args.Path
    : typeof args.path === 'string'
      ? args.path
      : typeof args.TargetFile === 'string'
        ? args.TargetFile
        : '';
  let customSummary: string | undefined;
  let detail: string | undefined;
  let subagent: ManualToolSubagent | undefined;
  let artifact: ManualToolArtifact | undefined;
  let mcpServer: string | undefined;
  let mcpTool: string | undefined;
  let toolCategory: ManualToolCategory = 'standard';
  let forceArtifactKind = false;
  let forceSubagentKind = false;
  const resultJson = options.output ? parseGenericResultJson(options.output) : undefined;
  const subagentOutcome: WorkerOutcome = options.status === 'running'
    ? 'running'
    : options.status === 'failed'
      ? 'failed'
      : 'completed';

  const buildMcpAgentSpawnFields = (mcpArgs: Record<string, any> | undefined, parsedResult: Record<string, any> | undefined) => {
    mcpServer = 'atris_workspace';
    mcpTool = 'agent_spawn';
    toolCategory = 'subagent';
    const workerName = sanitizePublicText(String(
      parsedResult?.name || mcpArgs?.displayName || mcpArgs?.name || mcpArgs?.role || 'Subagent',
    ).trim(), 80) || 'Subagent';
    const cliLabel = sanitizePublicText(String(
      parsedResult?.cliLabel || parsedResult?.runtimeType || mcpArgs?.cli || mcpArgs?.runtimeType || '',
    ).trim(), 80) || '';
    const rawModelIdRaw = (typeof parsedResult?.runtimeModelId === 'string' && parsedResult.runtimeModelId.trim())
      || (typeof mcpArgs?.model === 'string' && mcpArgs.model.trim())
      || (typeof mcpArgs?.modelCatalogId === 'string' && mcpArgs.modelCatalogId.trim())
      || undefined;
    const rawModelId = rawModelIdRaw ? sanitizePublicText(rawModelIdRaw, 80) : undefined;
    const rawModelDisplay = String(
      parsedResult?.modelDisplayName || parsedResult?.model || mcpArgs?.model || mcpArgs?.modelCatalogId || 'default',
    ).trim();
    const modelDisplay = sanitizePublicText(
      formatCleanModelDisplayName(rawModelDisplay)
        || stripCliPrefixFromModelLabel(rawModelDisplay)
        || rawModelDisplay,
      80,
    ) || 'default';
    const reasoningLevel = (typeof parsedResult?.reasoningLevel === 'string' && parsedResult.reasoningLevel.trim())
      || extractReasoningFromModelSlug(rawModelDisplay)
      || extractReasoningFromModelSlug(rawModelId);
    const inferredRuntime = inferRuntimeTypeFromHint(
      String(parsedResult?.runtimeType || mcpArgs?.runtimeType || mcpArgs?.cli || cliLabel || ''),
    );
    const conversationId = options.subagentId
      || extractMcpSubagentConversationId(parsedResult, options.output);
    customSummary = `${workerName} (${modelDisplay})`;
    const instruction = mcpArgs?.instruction ?? mcpArgs?.prompt ?? mcpArgs?.task;
    if (typeof instruction === 'string' && instruction.trim()) {
      detail = instruction.trim();
    }
    subagent = {
      ...(conversationId ? { conversationId } : {}),
      role: workerName,
      typeName: cliLabel || 'subagent',
      model: modelDisplay,
      ...(inferredRuntime ? { runtimeType: inferredRuntime } : {}),
      ...(rawModelId ? { modelId: rawModelId } : {}),
      ...(modelDisplay ? { modelDisplayName: modelDisplay } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
      modelSource: 'requested',
      origin: 'managed',
      authority: 'controlled',
      outcome: subagentOutcome,
    };
  };

  if (toolName === 'invoke_subagent') {
    toolCategory = 'subagent';
    const rawModel = typeof args.Model === 'string' && args.Model.trim()
      ? sanitizePublicText(args.Model.trim(), 80)
      : typeof args.model === 'string' && args.model.trim()
        ? sanitizePublicText(args.model.trim(), 80)
        : undefined;
    const friendlyModel = rawModel || 'inherit';
    const modelDisplayName = formatCleanModelDisplayName(friendlyModel);
    const reasoningLevel = extractReasoningFromModelSlug(friendlyModel);
    const rawRole = typeof args.Role === 'string' && args.Role.trim()
      ? args.Role.trim()
      : typeof args.TypeName === 'string' && args.TypeName.trim()
        ? args.TypeName.trim()
        : 'Subagent';
    const role = sanitizePublicText(rawRole, 80) || 'Subagent';
    const typeName = typeof args.TypeName === 'string' && args.TypeName.trim()
      ? sanitizePublicText(args.TypeName.trim(), 80)
      : undefined;
    const jsonConvId = typeof resultJson?.conversationId === 'string'
      ? resultJson.conversationId
      : typeof resultJson?.conversation_id === 'string'
        ? resultJson.conversation_id
        : typeof resultJson?.result?.conversationId === 'string'
          ? resultJson.result.conversationId
          : undefined;
    const conversationId = options.subagentId
      || jsonConvId
      || (typeof args.conversationId === 'string' && args.conversationId.trim() ? args.conversationId.trim() : undefined);
    customSummary = `${role} (${friendlyModel})`;
    detail = typeof args.Prompt === 'string' && args.Prompt.trim() ? args.Prompt.trim() : undefined;
    subagent = {
      ...(conversationId ? { conversationId } : {}),
      role,
      ...(typeName ? { typeName } : {}),
      model: friendlyModel,
      runtimeType: 'antigravity',
      ...(rawModel && rawModel.toLowerCase() !== 'inherit' ? { modelId: rawModel } : {}),
      ...(modelDisplayName ? { modelDisplayName } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
      modelSource: 'requested',
      origin: 'native',
      authority: 'observed',
      outcome: subagentOutcome,
    };
  } else if (toolName === 'run_command') {
    // Never echo raw CommandLine flags/arguments into public tool detail.
    const extCli = detectExternalCrossCliCommand(
      args.CommandLine ?? args.command,
      args.toolSummary ?? args.ToolSummary,
    );
    if (extCli) {
      toolCategory = 'subagent';
      forceSubagentKind = true;
      customSummary = extCli.modelDisplayName
        ? `${extCli.displayName} (${extCli.modelDisplayName})`
        : extCli.displayName;
      detail = extCli.task;
      const conversationId = options.subagentId || undefined;
      subagent = {
        ...(conversationId ? { conversationId } : {}),
        role: extCli.displayName,
        typeName: extCli.cliLabel,
        ...(extCli.modelDisplayName ? { model: extCli.modelDisplayName, modelDisplayName: extCli.modelDisplayName } : {}),
        runtimeType: extCli.runtimeType,
        ...(extCli.modelSlug ? { modelId: extCli.modelSlug } : {}),
        ...(extCli.reasoningLevel ? { reasoningLevel: extCli.reasoningLevel } : {}),
        modelSource: extCli.modelSlug ? 'requested' : 'unknown',
        origin: 'managed',
        authority: 'observed',
        outcome: subagentOutcome,
      };
    }
  } else if (toolName === 'agent_spawn' || toolName === 'mcp_atris_workspace_agent_spawn') {
    const parsedResult = parseMcpToolResultJson(resultJson, options.output);
    buildMcpAgentSpawnFields(args, parsedResult);
  } else if (toolName === 'read_file' || toolName === 'view_file' || toolName === 'edit_file' || toolName === 'replace_file_content' || toolName === 'multi_replace_file_content') {
    detail = filePath || undefined;
  } else if (toolName === 'write_file' || toolName === 'write_to_file') {
    detail = filePath || undefined;
    const artifactMeta = args.ArtifactMetadata && typeof args.ArtifactMetadata === 'object' && !Array.isArray(args.ArtifactMetadata)
      ? args.ArtifactMetadata as Record<string, any>
      : undefined;
    const isArtifact = Boolean(artifactMeta) || (filePath.toLowerCase().endsWith('.md') && /(?:^|[\\/])brain[\\/]/i.test(filePath));
    if (isArtifact) {
      toolCategory = 'artifact';
      forceArtifactKind = true;
      const safeTitle = sanitizePublicText(basenameAny(filePath || 'artifact.md'), 160) || 'artifact.md';
      const safeArtifactSummary = typeof artifactMeta?.Summary === 'string'
        ? sanitizePublicText(artifactMeta.Summary, 400)
        : undefined;
      const safeArtifactContent = typeof args.Content === 'string'
        ? (sanitizePublicText(args.Content, args.Content.length + 64) ?? '')
        : undefined;
      artifact = {
        path: sanitizePublicText(filePath, 500) || filePath,
        title: safeTitle,
        ...(safeArtifactSummary ? { summary: safeArtifactSummary } : {}),
        ...(safeArtifactContent !== undefined ? { content: safeArtifactContent } : {}),
        requestFeedback: Boolean(artifactMeta?.RequestFeedback),
      };
    }
  } else if (toolName === 'ask_question') {
    customSummary = options.question
      ? `Asked ${options.question.questions.length} question${options.question.questions.length === 1 ? '' : 's'}`
      : 'Asked question';
  } else if (toolName === 'send_message') {
    toolCategory = 'subagent';
    const safeRecipient = args.Recipient ? sanitizePublicText(String(args.Recipient), 36) : undefined;
    customSummary = safeRecipient ? `Message ${safeRecipient}` : 'Send message';
    detail = typeof args.Message === 'string' && args.Message.trim() ? args.Message.trim() : undefined;
  } else if (toolName === 'swarm') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    toolCategory = action === 'add' ? 'subagent' : 'coordination';
    if (action === 'add') {
      const baseName = String(resultJson?.name || args.name || 'Swarm worker').trim();
      const count = Array.isArray(args.tasks) && args.tasks.length > 1
        ? args.tasks.length
        : typeof args.n === 'number' && args.n > 1
          ? args.n
          : undefined;
      const role = sanitizePublicText(count ? `${baseName} (×${count})` : baseName, 80) || 'Swarm worker';
      const rawModel = (typeof resultJson?.model === 'string' && resultJson.model.trim())
        || (typeof args.model === 'string' && args.model.trim())
        || undefined;
      const safeRawModel = rawModel ? sanitizePublicText(rawModel, 80) : undefined;
      const rawDisplay = String(
        resultJson?.model_display_name || safeRawModel || 'inherit',
      ).trim();
      const modelDisplay = sanitizePublicText(formatCleanModelDisplayName(rawDisplay) || rawDisplay, 80) || 'inherit';
      const reasoningLevel = extractReasoningFromModelSlug(safeRawModel || rawDisplay);
      const workspace = typeof args.workspace === 'string' && args.workspace.trim() && args.workspace.trim() !== 'inherit'
        ? sanitizePublicText(args.workspace.trim(), 40)
        : undefined;
      const typeName = workspace ? `swarm · ${workspace}` : 'swarm';
      const conversationId = options.subagentId
        || (typeof resultJson?.conversation_id === 'string' ? resultJson.conversation_id : undefined)
        || (typeof resultJson?.conversationId === 'string' ? resultJson.conversationId : undefined)
        || (typeof args.conversationId === 'string' && args.conversationId.trim() ? args.conversationId.trim() : undefined);
      customSummary = `${role} (${modelDisplay})`;
      detail = typeof args.brief === 'string' && args.brief.trim() ? args.brief.trim() : undefined;
      subagent = {
        ...(conversationId ? { conversationId } : {}),
        role,
        typeName,
        model: modelDisplay,
        runtimeType: 'antigravity',
        ...(safeRawModel && safeRawModel.toLowerCase() !== 'inherit' ? { modelId: safeRawModel } : {}),
        ...(modelDisplay ? { modelDisplayName: modelDisplay } : {}),
        ...(reasoningLevel ? { reasoningLevel } : {}),
        modelSource: resultJson?.model ? 'reported' : 'requested',
        origin: 'native',
        authority: 'observed',
        outcome: subagentOutcome,
      };
    } else if (action === 'title') {
      const safeTitle = args.title ? sanitizePublicText(String(args.title), 120) : undefined;
      customSummary = safeTitle ? `Swarm title: ${safeTitle}` : 'Swarm title';
    } else if (action === 'status') {
      const memberCount = Array.isArray(resultJson?.members) ? resultJson.members.length : undefined;
      customSummary = memberCount !== undefined ? `Swarm status (${memberCount} members)` : 'Swarm status';
    } else if (action === 'kill') {
      customSummary = args.name ? `Swarm kill: ${String(args.name)}` : 'Swarm kill';
    } else if (action === 'model') {
      const target = resultJson?.name || args.name;
      const nextModel = resultJson?.model_display_name || resultJson?.model || args.model;
      customSummary = `Swarm model${target ? `: ${String(target)}` : ''}${nextModel ? ` -> ${String(nextModel)}` : ''}`;
    } else if (action === 'models') {
      customSummary = `List swarm models${args.all ? ' (all)' : ''}`;
    } else {
      customSummary = action ? `Swarm ${action}${args.name ? ` (${String(args.name)})` : ''}` : 'Swarm';
    }
  } else if (toolName === 'call_mcp_tool') {
    const server = String(args.ServerName ?? args.serverName ?? args.server_name ?? '').trim();
    const tool = String(args.ToolName ?? args.toolName ?? args.tool_name ?? '').trim();
    if (server) mcpServer = server;
    if (tool) mcpTool = tool;
    customSummary = server && tool
      ? `${server}: ${tool}`
      : tool
        ? `MCP: ${tool}`
        : server
          ? `MCP: ${server}`
          : 'Call MCP tool';
    const rawMcpArgs = unwrapAntigravityArg(args.Arguments ?? args.arguments);
    const mcpArgs = rawMcpArgs && typeof rawMcpArgs === 'object' && !Array.isArray(rawMcpArgs)
      ? rawMcpArgs as Record<string, any>
      : undefined;
    // Only display known chat text; arbitrary tool arguments may contain credentials.
    if (server === 'atris_workspace') {
      if (
        tool === 'agent_spawn'
        || tool === 'agent_send_message'
        || tool === 'agent_await'
        || tool === 'agent_read_messages'
        || tool === 'agent_list'
        || tool === 'agent_list_models'
        || tool === 'agent_stop'
        || tool === 'agent_cleanup'
      ) {
        toolCategory = 'subagent';
      } else if (tool.startsWith('workspace_') || tool.startsWith('plan_') || tool.startsWith('board_')) {
        toolCategory = 'coordination';
      }
      if (tool === 'workspace_send_message' && mcpArgs) {
        const preview = mcpArgs.body;
        if (typeof preview === 'string' && preview.trim()) {
          detail = preview.trim();
        }
      } else if (tool === 'agent_spawn') {
        const parsedResult = parseMcpToolResultJson(resultJson, options.output);
        buildMcpAgentSpawnFields(mcpArgs, parsedResult);
      } else if (tool === 'agent_send_message' && mcpArgs) {
        const target = String(mcpArgs.toAgentId || mcpArgs.agentId || mcpArgs.name || '').trim();
        customSummary = target ? `Message @${target}` : 'Message subagent';
        const preview = mcpArgs.content ?? mcpArgs.message ?? mcpArgs.body;
        if (typeof preview === 'string' && preview.trim()) {
          detail = preview.trim();
        }
      } else if (tool === 'agent_await') {
        const ids = Array.isArray(mcpArgs?.agentIds)
          ? mcpArgs.agentIds.map(String)
          : mcpArgs?.agentId ? [String(mcpArgs.agentId)] : [];
        customSummary = ids.length ? `Await ${ids.join(', ')}` : 'Await subagents';
      } else if (tool === 'agent_read_messages') {
        customSummary = 'Read subagent messages';
      } else if (tool === 'agent_list') {
        customSummary = 'List subagents';
      } else if (tool === 'agent_list_models') {
        customSummary = mcpArgs?.cli ? `List models (${String(mcpArgs.cli)})` : 'List available models';
      } else if (tool === 'agent_stop') {
        customSummary = mcpArgs?.agentId ? `Stop ${String(mcpArgs.agentId)}` : 'Stop subagents';
      } else if (tool === 'agent_cleanup') {
        customSummary = mcpArgs?.agentId ? `Clean up ${String(mcpArgs.agentId)}` : 'Clean up inactive subagents';
      }
    }
  } else if (toolName === 'read_board') {
    toolCategory = 'coordination';
    if (args.status) {
      customSummary = 'Read swarm status';
    } else if (Array.isArray(args.seqs) && args.seqs.length > 0) {
      customSummary = `Read board (${args.seqs.map((s: unknown) => `#${String(s)}`).join(', ')})`;
    } else if (args.since !== undefined) {
      customSummary = `Read board (since #${String(args.since)})`;
    } else {
      customSummary = 'Read swarm board';
    }
  } else if (toolName === 'post_message') {
    toolCategory = 'coordination';
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    const mention = /^(@[a-z0-9_-]+)/i.exec(text)?.[1];
    customSummary = mention ? `Post to ${mention}` : 'Post to swarm board';
    detail = text || undefined;
  } else if (toolName === 'swarm_wait') {
    toolCategory = 'coordination';
    customSummary = `Wait for board${args.since !== undefined ? ` (after #${String(args.since)})` : ''}`;
    detail = args.mentions_only === false ? 'All board messages' : 'Waiting for @mention or @all';
  } else if (toolName === 'run_workflow') {
    const safeDesc = typeof args.Description === 'string' ? sanitizePublicText(args.Description, 120) : undefined;
    customSummary = safeDesc
      || (typeof args.ScriptPath === 'string' && args.ScriptPath.trim()
        ? `Run workflow ${basenameAny(args.ScriptPath.trim())}`
        : 'Run workflow');
    detail = (typeof args.ScriptPath === 'string' && args.ScriptPath.trim())
      || (typeof args.Cwd === 'string' && args.Cwd.trim())
      || undefined;
  } else if (toolName === 'list_resources') {
    customSummary = args.ServerName ? `List resources (${String(args.ServerName)})` : 'List MCP resources';
  } else if (toolName === 'read_resource') {
    customSummary = args.Uri
      ? `Read resource ${basenameAny(String(args.Uri))}`
      : args.ServerName
        ? `Read resource (${String(args.ServerName)})`
        : 'Read MCP resource';
    detail = typeof args.Uri === 'string' && args.Uri.trim() ? args.Uri.trim() : undefined;
  } else if (toolName === 'manage_subagents') {
    toolCategory = 'subagent';
    customSummary = args.Action ? `Subagents: ${String(args.Action)}` : 'Manage subagents';
  } else if (toolName === 'manage_task') {
    customSummary = args.Action ? `Task: ${String(args.Action)}` : 'Manage task';
  } else if (toolName === 'define_subagent') {
    toolCategory = 'subagent';
    customSummary = args.Name ? `Define subagent ${String(args.Name)}` : 'Define subagent';
  } else if (toolName === 'schedule') {
    customSummary = args.CronExpression
      ? `Schedule ${String(args.CronExpression)}`
      : args.DurationSeconds
        ? `Timer ${String(args.DurationSeconds)}s`
        : 'Schedule';
  }

  const normalized = normalizeManualTool(toolName, args, customSummary);
  const toolKind: ActivityToolKind = forceArtifactKind
    ? 'artifact'
    : forceSubagentKind
      ? 'subagent'
      : normalized.toolKind;
  const labelKey = forceArtifactKind
    ? 'tool.artifact'
    : forceSubagentKind
      ? 'tool.subagent'
      : normalized.labelKey;
  const safeDetail = toolKind === 'command' ? undefined : sanitizePublicText(detail, 240);
  const safeOutput = sanitizePublicText(options.output, 4000);

  return {
    id: options.id,
    name: toolName,
    summary: normalized.summary,
    ...(safeDetail ? { detail: safeDetail } : {}),
    ...(safeOutput ? { output: safeOutput } : {}),
    status: options.status,
    ...(subagent ? { subagent } : {}),
    ...(artifact ? { artifact } : {}),
    ...(mcpServer ? { mcpServer } : {}),
    ...(mcpTool ? { mcpTool } : {}),
    toolCategory,
    toolKind,
    labelKey,
    ...(normalized.labelParams && !forceArtifactKind && !forceSubagentKind ? { labelParams: normalized.labelParams } : {}),
    ...(normalized.target && !forceSubagentKind ? { target: normalized.target } : {}),
  };
}

interface ParsedTranscriptState {
  messages: ManualMessage[];
  questions: ManualQuestion[];
  steps: Map<number, any>;
  sortedSteps: Array<[number, any]>;
  completedSubagents: Set<string>;
  hasRunningSubagent: boolean;
}

function parseTranscriptInternal(source: string, sessionId: string): ParsedTranscriptState {
  const steps = new Map<number, any>();
  const completedSubagents = new Set<string>();
  const completedTasks = new Set<string>();
  const lastSystemSenderStep = new Map<string, number>();
  const killedSwarmWorkers = new Set<string>();
  const lastMentionPostStep = new Map<string, number>();

  for (const line of source.split('\n')) {
    let item: any;
    try { item = JSON.parse(line); } catch { continue; }
    if (!item || typeof item !== 'object' || !Number.isInteger(item.step_index) || item.step_index < 0) continue;
    steps.set(item.step_index, item);
    if (item.type === 'SYSTEM_MESSAGE' && typeof item.content === 'string') {
      for (const match of item.content.matchAll(/\bsender=([a-f0-9-]{36})\b/gi)) {
        const senderId = match[1].toLowerCase();
        completedSubagents.add(senderId);
        const prev = lastSystemSenderStep.get(senderId) ?? -1;
        if (item.step_index > prev) lastSystemSenderStep.set(senderId, item.step_index);
      }
      for (const match of item.content.matchAll(/\bsender=([a-f0-9-]{36}\/[^\s\]]+)/gi)) {
        completedTasks.add(match[1].toLowerCase());
      }
      for (const match of item.content.matchAll(/Task id "([^"]+)" finished/gi)) {
        completedTasks.add(match[1].trim().toLowerCase());
      }
    }
  }

  const sortedSteps = [...steps.entries()].sort(([a], [b]) => a - b);
  const candidateExplicitCallId = (candidate: any): string | undefined => {
    if (typeof candidate?.tool_call_id === 'string' && candidate.tool_call_id.trim()) return candidate.tool_call_id.trim();
    if (typeof candidate?.call_id === 'string' && candidate.call_id.trim()) return candidate.call_id.trim();
    if (typeof candidate?.id === 'string' && candidate.id.trim()) return candidate.id.trim();
    return undefined;
  };
  const resolveToolResultStep = (stepIdx: number, call: any, callIdx: number, usedResultSteps: Set<number>): any => {
    const callId = typeof call?.id === 'string' && call.id.trim()
      ? call.id.trim()
      : typeof call?.tool_call_id === 'string' && call.tool_call_id.trim()
        ? call.tool_call_id.trim()
        : undefined;
    const isCompatibleCandidate = (candidate: any): boolean => {
      if (!callId) return true;
      const candidateCallId = candidateExplicitCallId(candidate);
      return !candidateCallId || candidateCallId === callId;
    };
    if (callId) {
      for (const [candidateIdx, candidate] of sortedSteps) {
        if (candidateIdx <= stepIdx || candidate?.type !== 'GENERIC' || usedResultSteps.has(candidateIdx)) continue;
        const candidateCallId = candidateExplicitCallId(candidate);
        if (candidateCallId && candidateCallId === callId) {
          usedResultSteps.add(candidateIdx);
          return candidate;
        }
      }
    }
    const parentMatched: Array<[number, any]> = [];
    for (const [candidateIdx, candidate] of sortedSteps) {
      if (candidateIdx <= stepIdx || candidate?.type !== 'GENERIC' || usedResultSteps.has(candidateIdx)) continue;
      if (candidate.parent_step_index === stepIdx && isCompatibleCandidate(candidate)) {
        parentMatched.push([candidateIdx, candidate]);
      }
    }
    if (parentMatched.length > 0) {
      const [candidateIdx, candidate] = parentMatched[0];
      usedResultSteps.add(candidateIdx);
      return candidate;
    }
    const direct = steps.get(stepIdx + 1 + callIdx);
    if (direct?.type === 'GENERIC' && !usedResultSteps.has(stepIdx + 1 + callIdx) && isCompatibleCandidate(direct)) {
      usedResultSteps.add(stepIdx + 1 + callIdx);
      return direct;
    }
    for (const [candidateIdx, candidate] of sortedSteps) {
      if (candidateIdx <= stepIdx || usedResultSteps.has(candidateIdx)) continue;
      if (candidate?.type === 'PLANNER_RESPONSE' || candidate?.type === 'USER_INPUT') break;
      if (candidate?.type === 'GENERIC' && isCompatibleCandidate(candidate)) {
        usedResultSteps.add(candidateIdx);
        return candidate;
      }
    }
    return undefined;
  };
  const prePassUsedResults = new Set<number>();
  for (const [stepIdx, step] of sortedSteps) {
    if (step.type !== 'PLANNER_RESPONSE' || step.source !== 'MODEL' || !Array.isArray(step.tool_calls)) continue;
    step.tool_calls.forEach((call: any, callIdx: number) => {
      const name = typeof call?.name === 'string' ? call.name.trim() : '';
      const rawArgs = call?.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args : {};
      const args = unwrapAntigravityArgsRecord(rawArgs);
      const resultStep = resolveToolResultStep(stepIdx, call, callIdx, prePassUsedResults);
      if (name === 'swarm') {
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
        if (action === 'kill' && typeof args.name === 'string' && args.name.trim() && resultStep?.status !== 'ERROR') {
          killedSwarmWorkers.add(args.name.trim().toLowerCase());
        } else if (action === 'status' && typeof resultStep?.content === 'string') {
          const statusJson = parseGenericResultJson(resultStep.content);
          if (Array.isArray(statusJson?.members)) {
            for (const member of statusJson.members) {
              if (member && typeof member === 'object' && member.killed === true && typeof member.name === 'string') {
                killedSwarmWorkers.add(member.name.trim().toLowerCase());
              }
            }
          }
        }
      } else if (name === 'post_message' && typeof args.text === 'string') {
        for (const match of args.text.matchAll(/@([a-z0-9_-]+)/gi)) {
          const mention = match[1].toLowerCase();
          lastMentionPostStep.set(mention, stepIdx);
        }
      }
    });
  }

  const finalPlannerStepIndices = sortedSteps
    .filter(([, step]) => step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL' && step.status === 'DONE'
      && (!Array.isArray(step.tool_calls) || step.tool_calls.length === 0))
    .map(([index]) => index);
  const lastFinalPlannerIndex = finalPlannerStepIndices.at(-1) ?? -1;

  const messages: ManualMessage[] = [];
  const unresolvedQuestions = new Map<number, ManualQuestion[]>();
  const usedResultSteps = new Set<number>();
  let hasRunningSubagent = false;

  for (const [stepIndex, item] of sortedSteps) {
    if (item.type === 'USER_INPUT' && item.source === 'USER_EXPLICIT' && item.status === 'DONE') {
      if (typeof item.content !== 'string') continue;
      const text = userRequestText(item.content);
      if (!text.trim()) continue;
      unresolvedQuestions.clear();
      messages.push({ id: `${sessionId}:${stepIndex}`, role: 'user', text });
      continue;
    }

    const itemStatus = String(item.status || '').toUpperCase();
    const isCancelledStatus = (st: string) => st === 'CANCELLED' || st === 'CANCELED';

    if (item.type === 'PLANNER_RESPONSE' && item.source === 'MODEL' && (itemStatus === 'ERROR' || isCancelledStatus(itemStatus))) {
      const rawText = typeof item.content === 'string' ? item.content : '';
      const errorText = typeof item.error === 'string' && item.error.trim() ? item.error.trim() : '';
      const text = rawText.trim() || errorText;
      if (text) {
        unresolvedQuestions.clear();
        const model = typeof item.model === 'string' && item.model.trim() ? item.model.trim() : undefined;
        messages.push({
          id: `${sessionId}:${stepIndex}`,
          role: 'assistant',
          text,
          failed: true,
          ...(model ? { model } : {}),
        });
      }
      continue;
    }

    if (item.type === 'PLANNER_RESPONSE' && item.source === 'MODEL' && item.status === 'DONE') {
      const text = typeof item.content === 'string' ? item.content : '';
      const thinking = typeof item.thinking === 'string' && item.thinking.trim() ? item.thinking.trim() : undefined;
      const thinkingTokens = thinking && typeof item.output_tokens === 'number' ? item.output_tokens : undefined;
      const model = typeof item.model === 'string' && item.model.trim() ? item.model.trim() : undefined;
      const toolCalls = Array.isArray(item.tool_calls) ? item.tool_calls : [];
      const hasLaterFinalPlannerResponse = lastFinalPlannerIndex > stepIndex;

      if (toolCalls.length === 0) {
        if (!text.trim() && !thinking) continue;
        unresolvedQuestions.clear();
        messages.push({
          id: `${sessionId}:${stepIndex}`,
          role: 'assistant',
          text,
          ...(thinking ? { thinking } : {}),
          ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
          ...(model ? { model } : {}),
        });
        continue;
      }

      const tools: ManualToolItem[] = [];
      const stepToolMessages: ManualMessage[] = [];
      const stepPendingQuestions: ManualQuestion[] = [];

      toolCalls.forEach((call: any, callIndex: number) => {
        const toolName = typeof call?.name === 'string' && call.name.trim() ? call.name.trim() : 'Tool';
        const rawArgs = call?.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args : {};
        const args = unwrapAntigravityArgsRecord(rawArgs);
        const resultStep = resolveToolResultStep(stepIndex, call, callIndex, usedResultSteps);
        const resultStatus = String(resultStep?.status || '').toUpperCase();
        const isTerminalResult = resultStatus === 'DONE' || resultStatus === 'ERROR' || isCancelledStatus(resultStatus);
        const question = toolName === 'ask_question'
          ? parseAntigravityQuestions(args.questions, `${sessionId}:question:${stepIndex}:${callIndex}`)
          : undefined;

        const resultContent = typeof resultStep?.content === 'string' ? resultStep.content : '';
        const cleanedResultContent = stripAntigravityResultHeaders(resultContent);
        const resultJson = cleanedResultContent ? parseGenericResultJson(cleanedResultContent) : undefined;
        const isSwarmAdd = toolName === 'swarm' && typeof args.action === 'string' && args.action.trim().toLowerCase() === 'add';
        const isMcpAgentSpawn = (
          toolName === 'agent_spawn'
          || toolName === 'mcp_atris_workspace_agent_spawn'
          || (toolName === 'call_mcp_tool'
            && String(args.ServerName ?? args.serverName ?? args.server_name ?? '').trim() === 'atris_workspace'
            && String(args.ToolName ?? args.toolName ?? args.tool_name ?? '').trim() === 'agent_spawn')
        );
        const isExtCliCommand = toolName === 'run_command'
          && Boolean(detectExternalCrossCliCommand(
            args.CommandLine ?? args.command,
            args.toolSummary ?? args.ToolSummary,
          ));
        const jsonConversationId = typeof resultJson?.conversation_id === 'string'
          ? resultJson.conversation_id
          : typeof resultJson?.conversationId === 'string'
            ? resultJson.conversationId
            : typeof resultJson?.result?.conversationId === 'string'
              ? resultJson.result.conversationId
              : undefined;
        const subagentIdMatch = (toolName === 'invoke_subagent' || isSwarmAdd)
          ? (typeof args.conversationId === 'string' && UUID.test(args.conversationId)
            ? args.conversationId
            : (jsonConversationId && UUID.test(jsonConversationId) ? jsonConversationId : UUID_FINDER.exec(cleanedResultContent)?.[1]))
          : isMcpAgentSpawn
            ? extractMcpSubagentConversationId(parseMcpToolResultJson(resultJson, cleanedResultContent), cleanedResultContent)
            : isExtCliCommand
              ? `ext-cli:${sessionId}:${stepIndex}:${callIndex}`
              : undefined;

        let status: ManualToolItem['status'];
        if (resultStatus === 'ERROR' || isCancelledStatus(resultStatus)) {
          status = 'failed';
        } else if (toolName === 'invoke_subagent') {
          if ((subagentIdMatch && completedSubagents.has(subagentIdMatch.toLowerCase())) || hasLaterFinalPlannerResponse) {
            status = 'completed';
          } else {
            status = 'running';
            hasRunningSubagent = true;
          }
        } else if (isSwarmAdd) {
          const workerName = String(resultJson?.name || args.name || '').trim().toLowerCase();
          const lastWakeStep = Math.max(
            stepIndex,
            workerName ? (lastMentionPostStep.get(workerName) ?? -1) : -1,
            lastMentionPostStep.get('all') ?? -1,
          );
          const senderDoneAfterWake = Boolean(
            subagentIdMatch && (lastSystemSenderStep.get(subagentIdMatch.toLowerCase()) ?? -1) > lastWakeStep,
          );
          const workerKilled = Boolean(workerName && killedSwarmWorkers.has(workerName));
          if (senderDoneAfterWake || workerKilled || hasLaterFinalPlannerResponse) {
            status = 'completed';
          } else {
            status = 'running';
            hasRunningSubagent = true;
          }
        } else {
          const bgTaskId = extractBackgroundTaskId(resultStep);
          if (resultStep?.status === 'DONE') {
            status = 'completed';
          } else if (bgTaskId) {
            status = completedTasks.has(bgTaskId) || hasLaterFinalPlannerResponse ? 'completed' : 'running';
          } else {
            status = hasLaterFinalPlannerResponse ? 'completed' : 'running';
          }
        }

        const safeOutput = resultStep && isTerminalResult && cleanedResultContent
          ? sanitizePublicText(cleanedResultContent, 4000)
          : undefined;
        const toolId = typeof call?.id === 'string' && call.id.trim()
          ? call.id.trim()
          : `${sessionId}:${stepIndex}:tool:${callIndex}`;

        const toolItem = buildAntigravityToolItem(toolName, rawArgs, {
          id: toolId,
          status,
          output: safeOutput,
          subagentId: subagentIdMatch,
          question,
        });
        tools.push(toolItem);

        stepToolMessages.push({
          id: `${sessionId}:${stepIndex}:tool:${callIndex}`,
          role: 'tool',
          text: toolItem.summary,
          toolName,
          toolUseId: toolId,
          // Request-only record: leave failed undefined so running tools stay running until a result arrives.
          ...(question ? { question } : {}),
        });

        if (resultStep && isTerminalResult) {
          stepToolMessages.push({
            id: `${sessionId}:${resultStep.step_index}`,
            role: 'tool',
            text: safeOutput || (isCancelledStatus(resultStatus) ? 'Tool cancelled.' : resultStatus === 'ERROR' ? 'Tool failed.' : 'Tool completed.'),
            toolName,
            toolUseId: toolId,
            ...(status === 'running' ? {} : { failed: status === 'failed' || resultStatus === 'ERROR' || isCancelledStatus(resultStatus) }),
          });
          if (toolName === 'ask_question' && resultStatus === 'DONE' && cleanedResultContent) {
            const parsedAnswers: Array<{ index: string; value: string }> = [];
            for (const rawLine of cleanedResultContent.replace(/\r/g, '').split('\n')) {
              const line = rawLine.trim();
              if (!line) continue;
              const match = /^A(\d+):\s*(.+)$/.exec(line);
              if (match && match[2].trim()) {
                parsedAnswers.push({ index: match[1], value: match[2].trim() });
              } else if (parsedAnswers.length > 0 && !/^(?:Q\d+:|Created At:|Completed At:)/i.test(line)) {
                parsedAnswers[parsedAnswers.length - 1].value += `\n${line}`;
              }
            }
            if (parsedAnswers.length > 0) {
              const formattedAnswers = parsedAnswers.length === 1
                ? parsedAnswers[0].value
                : parsedAnswers.map(entry => `A${entry.index}: ${entry.value}`).join('\n');
              stepToolMessages.push({
                id: `${sessionId}:${resultStep.step_index}:answer`,
                role: 'user',
                text: formattedAnswers,
              });
            }
          }
        } else if (question) {
          stepPendingQuestions.push(question);
        }
      });

      unresolvedQuestions.clear();
      if (stepPendingQuestions.length > 0) {
        unresolvedQuestions.set(stepIndex, stepPendingQuestions);
      }

      if (text.trim() || thinking || tools.length > 0) {
        messages.push({
          id: `${sessionId}:${stepIndex}`,
          role: 'assistant',
          text,
          ...(thinking ? { thinking } : {}),
          ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
          ...(tools.length > 0 ? { tools } : {}),
          ...(model ? { model } : {}),
        });
      }
      messages.push(...stepToolMessages);
    }
  }

  return {
    messages,
    questions: [...unresolvedQuestions.values()].flat(),
    steps,
    sortedSteps,
    completedSubagents,
    hasRunningSubagent,
  };
}

export function parseAntigravityTranscript(source: string, sessionId: string): ManualMessage[] {
  return parseTranscriptInternal(source, sessionId).messages;
}

function stepTimestamp(step: any): string | undefined {
  if (!step || typeof step !== 'object') return undefined;
  for (const key of ['updated_at', 'created_at', 'timestamp', 'at']) {
    const value = step[key];
    if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return value;
  }
  return undefined;
}

function parseLogActivity(logText: string, fallbackAt?: string, sessionId?: string): {
  pendingQuestionSteps: Set<string>;
  readyForInput: boolean;
  latestAt?: string;
  lastCancelAtMs?: number;
  lastUserSendAtMs?: number;
} {
  const pendingQuestionSteps = new Set<string>();
  let readyForInput = false;
  let latestAt = fallbackAt;
  const fallbackMs = fallbackAt ? Date.parse(fallbackAt) : undefined;
  const normalizedSession = sessionId?.toLowerCase();
  let lastCancelAtMs: number | undefined;
  let lastUserSendAtMs: number | undefined;

  for (const line of logText.split(/\r?\n/)) {
    const lineMs = parseLogLineTimestampMs(line, fallbackMs);
    if (lineMs !== undefined) latestAt = new Date(lineMs).toISOString();

    const surfaceMatch = /Surfacing ask_question at step (\d+)/i.exec(line);
    if (surfaceMatch) pendingQuestionSteps.add(surfaceMatch[1]);

    const responseMatch = /AskQuestion response\b.*\bstep (\d+)/i.exec(line);
    if (responseMatch) pendingQuestionSteps.delete(responseMatch[1]);

    if (/CLI ready for user input/i.test(line)) readyForInput = true;

    if (normalizedSession && line.toLowerCase().includes(normalizedSession)) {
      const lower = line.toLowerCase();
      if (
        lower.includes(`cancelling in-progress response for conversation ${normalizedSession}`)
        || lower.includes(`cancel requested for cascade ${normalizedSession}`)
        || (lower.includes(`stream completed for ${normalizedSession}`) && lower.includes('clearing responsepending'))
      ) {
        const ts = lineMs ?? fallbackMs;
        if (ts !== undefined && Number.isFinite(ts) && (lastCancelAtMs === undefined || ts >= lastCancelAtMs)) {
          lastCancelAtMs = ts;
        }
      } else if (lower.includes('send_user_cascade_message_latency') && lower.includes(`cascade_id:${normalizedSession}`)) {
        const ts = lineMs ?? fallbackMs;
        if (ts !== undefined && Number.isFinite(ts) && (lastUserSendAtMs === undefined || ts >= lastUserSendAtMs)) {
          lastUserSendAtMs = ts;
        }
      }
    }
  }

  return { pendingQuestionSteps, readyForInput, latestAt, lastCancelAtMs, lastUserSendAtMs };
}

interface LightweightAntigravityUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  turnCount: number;
  durationMs: number;
  usageAvailable: boolean;
  maxTs: number | null;
  mtimeIso?: string;
}

const LIGHTWEIGHT_USAGE_CACHE = new Map<string, { signature: string; value: LightweightAntigravityUsage }>();
const LIGHTWEIGHT_USAGE_CACHE_LIMIT = 512;

function readLightweightAntigravityUsage(filename: string): LightweightAntigravityUsage {
  const empty: LightweightAntigravityUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    turnCount: 0,
    durationMs: 0,
    usageAvailable: false,
    maxTs: null,
  };

  let fd: number | null = null;
  let stat: fs.Stats;
  let raw = '';
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(filename, flags);
    stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return empty;
    }
    const signature = `${stat.mtimeMs}:${stat.size}`;
    const cached = LIGHTWEIGHT_USAGE_CACHE.get(filename);
    if (cached && cached.signature === signature) {
      return cached.value;
    }
    raw = fs.readFileSync(fd, 'utf8');
  } catch {
    return empty;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }

  const signature = `${stat.mtimeMs}:${stat.size}`;
  const mtimeIso = Number.isFinite(stat.mtimeMs) ? new Date(stat.mtimeMs).toISOString() : undefined;
  const steps = new Map<number, any>();
  let fallbackStepKey = 0;
  let minTs: number | null = null;
  let maxTs: number | null = null;

  try {
    const lines = raw.split('\n');
    let firstNonEmpty = -1;
    let lastNonEmpty = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim()) {
        if (firstNonEmpty === -1) firstNonEmpty = i;
        lastNonEmpty = i;
      }
    }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      const isBoundary = i === firstNonEmpty || i === lastNonEmpty;
      const isPlanner = line.includes('"PLANNER_RESPONSE"');
      if (!isBoundary && !isPlanner) continue;
      let step: any;
      try {
        step = JSON.parse(line);
      } catch {
        continue;
      }
      const tsStr = stepTimestamp(step);
      const ts = tsStr ? Date.parse(tsStr) : NaN;
      if (Number.isFinite(ts)) {
        minTs = minTs === null ? ts : Math.min(minTs, ts);
        maxTs = maxTs === null ? ts : Math.max(maxTs, ts);
      }
      if (isPlanner && step && typeof step === 'object') {
        const key = typeof step.step_index === 'number' ? step.step_index : --fallbackStepKey;
        steps.set(key, step);
      }
    }
  } catch {
    // Non-fatal read error.
  }

  const nonNeg = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let reasoningTokens = 0;
  let turnCount = 0;

  for (const step of steps.values()) {
    const tsStr = stepTimestamp(step);
    const ts = tsStr ? Date.parse(tsStr) : NaN;
    if (Number.isFinite(ts)) {
      minTs = minTs === null ? ts : Math.min(minTs, ts);
      maxTs = maxTs === null ? ts : Math.max(maxTs, ts);
    }
    if (step.type !== 'PLANNER_RESPONSE' || step.source !== 'MODEL') continue;
    turnCount += 1;
    const input = nonNeg(step.input_tokens);
    const output = nonNeg(step.output_tokens);
    const cachedTok = nonNeg(step.cache_read_tokens);
    const thinking = nonNeg(step.thinking_tokens);
    inputTokens += input;
    cachedTokens += cachedTok;
    if (step.thinking_tokens !== undefined) {
      reasoningTokens += thinking;
      outputTokens += output;
    } else if (
      step.input_tokens === undefined
      && step.cache_read_tokens === undefined
      && typeof step.thinking === 'string'
      && step.thinking.trim()
    ) {
      reasoningTokens += output;
    } else {
      outputTokens += output;
    }
  }

  const value: LightweightAntigravityUsage = {
    inputTokens,
    outputTokens,
    cachedTokens,
    reasoningTokens,
    turnCount,
    durationMs: minTs !== null && maxTs !== null ? Math.max(0, maxTs - minTs) : 0,
    usageAvailable: inputTokens > 0 || outputTokens > 0 || cachedTokens > 0 || reasoningTokens > 0,
    maxTs,
    mtimeIso,
  };

  LIGHTWEIGHT_USAGE_CACHE.delete(filename);
  LIGHTWEIGHT_USAGE_CACHE.set(filename, { signature, value });
  if (LIGHTWEIGHT_USAGE_CACHE.size > LIGHTWEIGHT_USAGE_CACHE_LIMIT) {
    const oldest = LIGHTWEIGHT_USAGE_CACHE.keys().next().value;
    if (oldest) LIGHTWEIGHT_USAGE_CACHE.delete(oldest);
  }
  return value;
}

/** Bind only through the log assigned to this specific CLI launch. Never use
 * the shared cli.log, last_conversations.json, cwd matching or the newest file. */
export class ManualAntigravityBridge {
  constructor(private dataDir: string, private transcriptRoot = path.join(os.homedir(),'.gemini','antigravity-cli')) {}
  private directory(agent: ManualAgent) {
    if (!UUID.test(agent.id)) throw new Error('Invalid manual agent identity.');
    return path.join(this.dataDir,'manual-sessions',agent.id);
  }
  private binding(agent: ManualAgent): Binding | undefined {
    try {
      const file = path.join(this.directory(agent),'antigravity-binding.json');
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return;
      const record = JSON.parse(fs.readFileSync(file,'utf8')) as Binding;
      if (!UUID.test(record.launchId) || (record.sessionId && !UUID.test(record.sessionId))) return;
      return record;
    } catch { return; }
  }
  private session(agent: ManualAgent): string | undefined {
    const binding = this.binding(agent); if (!binding) return;
    const log = path.join(this.directory(agent),`antigravity-${binding.launchId}.log`);
    let text: string;
    try {
      const stat = fs.lstatSync(log);
      if (!stat.isFile() || stat.isSymbolicLink()) return binding.sessionId;
      text = readTail(log,128*1024).source;
    } catch { return binding.sessionId; }
    const ids = new Set([...text.matchAll(/\bCreated conversation ([a-f0-9-]{36})\b/gi)].map(match=>match[1].toLowerCase()).filter(id=>UUID.test(id)));
    if (!binding.sessionId && ids.size > 1) return; // Ambiguous log: never guess a root or subagent.
    const discovered = ids.size === 1 ? [...ids][0] : undefined;
    if (discovered && binding.sessionId && discovered !== binding.sessionId.toLowerCase()) return;
    const sessionId = binding.sessionId || discovered;
    if (discovered && !binding.sessionId) {
      // Keep the exact binding after bounded logs rotate beyond the creation event.
      this.writeBinding(agent,{...binding,sessionId:discovered});
    }
    return sessionId;
  }
  boundSessionId(agent: ManualAgent): string | undefined {
    return this.session(agent);
  }
  private resolveTranscriptFile(sessionId: string, preferCompact = false): string | undefined {
    let root: string;
    try {
      root = fs.realpathSync(this.transcriptRoot);
    } catch { return undefined; }
    const fullRel = path.join('brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
    const compactRel = path.join('brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
    const candidates = preferCompact ? [compactRel, fullRel] : [fullRel, compactRel];
    for (const relative of candidates) {
      const candidate = path.join(this.transcriptRoot, relative);
      try {
        fs.lstatSync(candidate);
      } catch {
        continue;
      }
      try {
        if (path.relative(root, fs.realpathSync(candidate)).toLowerCase() !== relative.toLowerCase()) return undefined;
        return candidate;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  private writeBinding(agent: ManualAgent, binding: Binding) {
    const filename = path.join(this.directory(agent),'antigravity-binding.json');
    const temporary = `${filename}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary,JSON.stringify(binding),{mode:0o600,flag:'wx'});
    try {
      fs.renameSync(temporary,filename);
    } catch (error) {
      try { fs.rmSync(temporary, { force: true }); } catch {}
      const existing = this.binding(agent);
      if (existing && existing.launchId === binding.launchId && existing.sessionId === binding.sessionId) return;
      throw error;
    }
  }
  prepare(agent: ManualAgent): string[] {
    const sessionId = this.session(agent);
    fs.mkdirSync(this.directory(agent),{recursive:true,mode:0o700});
    const launchId = randomUUID();
    const logFile = path.join(this.directory(agent),`antigravity-${launchId}.log`);
    fs.writeFileSync(logFile,'',{flag:'wx',mode:0o600});
    this.writeBinding(agent,{launchId,sessionId});
    return ['--log-file',logFile,...(sessionId ? ['--conversation',sessionId] : [])];
  }
  private resolveChildTranscriptModel(conversationId: string): string | undefined {
    const normalized = conversationId.toLowerCase();
    if (!UUID.test(normalized)) return undefined;
    const filename = this.resolveTranscriptFile(normalized);
    if (!filename) return undefined;
    return readChildTranscriptHeadModel(filename);
  }

  private enrichSubagentIdentity(sub: ManualToolSubagent): ManualToolSubagent {
    if (!sub.conversationId || sub.origin === 'managed') return sub;
    const reported = this.resolveChildTranscriptModel(sub.conversationId);
    if (!reported) return sub;
    const modelDisplayName = formatCleanModelDisplayName(reported) || reported;
    const reasoningLevel = extractReasoningFromModelSlug(reported);
    return {
      ...sub,
      runtimeType: 'antigravity',
      origin: 'native',
      authority: 'observed',
      modelId: reported,
      modelDisplayName,
      model: modelDisplayName,
      ...(reasoningLevel ? { reasoningLevel } : {}),
      modelSource: 'reported',
    };
  }

  private enrichSwarmSubagent(sub: ManualSwarmSubagent): ManualSwarmSubagent {
    const isManaged = sub.origin === 'managed';
    const reported = !isManaged ? this.resolveChildTranscriptModel(sub.conversationId) : undefined;
    const rawModel = reported || (sub.model && sub.model !== 'inherit' ? sub.model : undefined);
    const modelDisplayName = isManaged && sub.modelDisplayName
      ? sub.modelDisplayName
      : formatCleanModelDisplayName(rawModel || sub.model, sub.reasoningLevel);
    const reasoningLevel = sub.reasoningLevel || extractReasoningFromModelSlug(rawModel || sub.model);
    const modelSource: WorkerModelSource = reported
      ? 'reported'
      : sub.modelSource || (sub.model ? 'requested' : 'unknown');
    const outcome: WorkerOutcome = sub.outcome
      || (sub.state === 'alive' ? 'running' : sub.state === 'stopped' ? 'stopped' : 'unknown');
    return {
      ...sub,
      runtimeType: sub.runtimeType || 'antigravity',
      origin: sub.origin || 'native',
      authority: sub.authority || 'observed',
      ...(sub.modelId ? { modelId: sub.modelId } : rawModel ? { modelId: rawModel } : {}),
      ...(modelDisplayName ? { modelDisplayName, model: modelDisplayName } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
      modelSource,
      outcome,
    };
  }

  read(agent: ManualAgent): { messages: ManualMessage[]; questions: ManualQuestion[]; truncated: boolean; bound: boolean } {
    const empty = {messages:[] as ManualMessage[], questions:[] as ManualQuestion[], truncated:false, bound:false};
    const sessionId = this.session(agent); if (!sessionId) return empty;
    const filename = this.resolveTranscriptFile(sessionId);
    if (!filename) return empty;
    const { parsed, truncated } = readParsedTranscript(filename, sessionId);
    const messages = parsed.messages.map((msg) => {
      if (!msg.tools?.length) return msg;
      let changed = false;
      const nextTools = msg.tools.map((tool) => {
        if (!tool.subagent?.conversationId || tool.subagent.origin === 'managed') return tool;
        const enriched = this.enrichSubagentIdentity(tool.subagent);
        if (enriched === tool.subagent) return tool;
        changed = true;
        return { ...tool, subagent: enriched };
      });
      return changed ? { ...msg, tools: nextTools } : msg;
    });
    return {messages, questions:parsed.questions, truncated, bound:true};
  }
  usageSummary(agent: ManualAgent): {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    reasoningTokens: number;
    turnCount: number;
    durationMs: number;
    usageAvailable: boolean;
    lastRecordedAt: string | null;
  } {
    const empty = {
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      turnCount: 0,
      durationMs: 0,
      usageAvailable: false,
      lastRecordedAt: null as string | null,
    };
    const sessionId = this.session(agent);
    if (!sessionId) return empty;
    const filename = this.resolveTranscriptFile(sessionId, true);
    if (!filename) return empty;
    const summary = readLightweightAntigravityUsage(filename);
    const lastRecordedAt = summary.maxTs !== null
      ? new Date(summary.maxTs).toISOString()
      : summary.mtimeIso || this.activity(agent).at || null;

    return {
      inputTokens: summary.inputTokens,
      outputTokens: summary.outputTokens,
      cachedTokens: summary.cachedTokens,
      reasoningTokens: summary.reasoningTokens,
      turnCount: summary.turnCount,
      durationMs: summary.durationMs,
      usageAvailable: summary.usageAvailable,
      lastRecordedAt,
    };
  }
  pendingQuestions(agent: ManualAgent): ManualQuestion[] {
    return this.read(agent).questions;
  }
  recentFileTouches(agent: ManualAgent, sinceMs: number): Array<{ path: string; kind: 'read' | 'write'; at: number }> {
    const sessionId = this.session(agent);
    if (!sessionId) return [];
    const filename = this.resolveTranscriptFile(sessionId);
    if (!filename) return [];
    let parsed: ReturnType<typeof readParsedTranscript>['parsed'];
    let fallbackMs: number;
    try {
      const result = readParsedTranscript(filename, sessionId);
      parsed = result.parsed;
      fallbackMs = (result.mtimeIso ? Date.parse(result.mtimeIso) : NaN) || Date.now();
    } catch {
      return [];
    }
    const lastUserIndex = [...parsed.sortedSteps].reverse().find(([, s]) => s.type === 'USER_INPUT' && s.source === 'USER_EXPLICIT')?.[0] ?? -1;
    const lastPlannerIndex = [...parsed.sortedSteps].reverse().find(([, s]) => s.type === 'PLANNER_RESPONSE' && s.source === 'MODEL')?.[0] ?? -1;
    const latestTurnStart = Math.max(lastUserIndex, lastPlannerIndex);
    const parseHeaderMs = (content: unknown): number | undefined => {
      if (typeof content !== 'string') return undefined;
      const completed = /^Completed At:\s*([^\r\n]+)/im.exec(content);
      if (completed) {
        const parsedMs = Date.parse(completed[1].trim());
        if (Number.isFinite(parsedMs)) return parsedMs;
      }
      const created = /^Created At:\s*([^\r\n]+)/im.exec(content);
      if (created) {
        const parsedMs = Date.parse(created[1].trim());
        if (Number.isFinite(parsedMs)) return parsedMs;
      }
      return undefined;
    };
    const writeTools = new Set(['edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content', 'write_to_file', 'delete_file']);
    const touches: Array<{ path: string; kind: 'read' | 'write'; at: number }> = [];
    for (const [stepIndex, step] of parsed.sortedSteps) {
      if (step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) continue;
      const stepTsStr = stepTimestamp(step);
      const stepTs = stepTsStr ? Date.parse(stepTsStr) : NaN;
      step.tool_calls.forEach((call: any, callIndex: number) => {
        const name = String(call?.name || '');
        const kind = writeTools.has(name) ? 'write' : name === 'read_file' ? 'read' : undefined;
        if (!kind) return;
        const resultStep = parsed.steps.get(stepIndex + 1 + callIndex);
        const resultTsStr = stepTimestamp(resultStep);
        const resultTs = (resultTsStr ? Date.parse(resultTsStr) : NaN);
        const headerTs = parseHeaderMs(resultStep?.content);
        const explicitAt = Number.isFinite(headerTs)
          ? headerTs!
          : Number.isFinite(resultTs)
            ? resultTs
            : Number.isFinite(stepTs)
              ? stepTs
              : undefined;
        // Only fall back to transcript mtime for the latest turn when no step/result timestamp exists;
        // never re-stamp historical tool calls from hours ago as "just touched".
        const at = explicitAt !== undefined ? explicitAt : (stepIndex >= latestTurnStart ? fallbackMs : NaN);
        if (!Number.isFinite(at) || at < sinceMs) return;
        const args = unwrapAntigravityArgsRecord(call?.args && typeof call.args === 'object' ? call.args : {});
        for (const key of ['Path', 'path', 'TargetFile', 'file_path']) {
          const candidate = args[key];
          if (typeof candidate === 'string' && candidate.trim()) {
            touches.push({ path: candidate.trim(), kind, at });
          }
        }
      });
    }
    return touches;
  }
  activity(agent: ManualAgent): { state: string; at?: string } {
    const sessionId = this.session(agent);
    if (!sessionId) return { state: 'unknown' };
    const binding = this.binding(agent);
    let logText = '';
    let logMtime: string | undefined;
    if (binding) {
      const log = path.join(this.directory(agent), `antigravity-${binding.launchId}.log`);
      try {
        const stat = fs.lstatSync(log);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          logMtime = stat.mtime.toISOString();
          logText = readTail(log, 128 * 1024).source;
        }
      } catch {}
    }
    const logInfo = parseLogActivity(logText, logMtime, sessionId);
    const filename = this.resolveTranscriptFile(sessionId);
    if (!filename) {
      if (logInfo.pendingQuestionSteps.size > 0) return { state: 'attention', at: logInfo.latestAt };
      if (logInfo.readyForInput) return { state: 'ready', at: logInfo.latestAt };
      return { state: 'unknown' };
    }

    const { parsed, mtimeIso: fileMtime } = readParsedTranscript(filename, sessionId);
    const latestStep = parsed.sortedSteps.at(-1)?.[1];
    const at = stepTimestamp(latestStep) || fileMtime || logInfo.latestAt;
    const latestStepAtMs = stepTimestamp(latestStep) ? Date.parse(stepTimestamp(latestStep)!) : NaN;
    const fileMtimeMs = fileMtime ? Date.parse(fileMtime) : NaN;
    const latestTranscriptMs = Number.isFinite(latestStepAtMs) && Number.isFinite(fileMtimeMs)
      ? Math.max(latestStepAtMs, fileMtimeMs)
      : (Number.isFinite(latestStepAtMs) ? latestStepAtMs : fileMtimeMs);
    const cancelledAfterTranscript = logInfo.lastCancelAtMs !== undefined
      && Number.isFinite(latestTranscriptMs)
      && logInfo.lastCancelAtMs > latestTranscriptMs
      && (logInfo.lastUserSendAtMs === undefined || logInfo.lastCancelAtMs > logInfo.lastUserSendAtMs);
    const cancelAtIso = cancelledAfterTranscript
      ? new Date(Math.max(latestTranscriptMs, logInfo.lastCancelAtMs!)).toISOString()
      : undefined;

    if (parsed.questions.length > 0 && !cancelledAfterTranscript) {
      return { state: 'attention', at };
    }
    const maxStepIndex = parsed.sortedSteps.at(-1)?.[0] ?? -1;
    const unresolvedLogQuestions = [...logInfo.pendingQuestionSteps].filter((rawStep) => {
      const idx = Number(rawStep);
      if (!Number.isInteger(idx)) return false;
      if (maxStepIndex >= idx) {
        const laterStep = parsed.steps.get(idx + 1);
        const currentStep = parsed.steps.get(idx);
        if (currentStep?.type === 'GENERIC' && (currentStep.status === 'DONE' || currentStep.status === 'ERROR')) return false;
        if (laterStep?.type === 'GENERIC' && (laterStep.status === 'DONE' || laterStep.status === 'ERROR')) return false;
        if (parsed.sortedSteps.some(([sIdx, s]) => sIdx > idx && ((s.type === 'USER_INPUT' && s.status === 'DONE') || (s.type === 'PLANNER_RESPONSE' && s.status === 'DONE')))) return false;
      }
      return true;
    });
    if (unresolvedLogQuestions.length > 0 && !cancelledAfterTranscript) {
      return { state: 'attention', at };
    }

    const hasConversationTurn = parsed.sortedSteps.some(([, step]) =>
      (step.type === 'USER_INPUT' && step.source === 'USER_EXPLICIT')
      || (step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL'),
    );
    if (!hasConversationTurn) {
      return logInfo.readyForInput ? { state: 'ready', at: logInfo.latestAt || at } : { state: 'unknown' };
    }

    if (cancelledAfterTranscript) {
      return { state: 'completed', at: cancelAtIso || at };
    }

    const lastUserEntry = [...parsed.sortedSteps].reverse().find(([, step]) => step.type === 'USER_INPUT' && step.source === 'USER_EXPLICIT');
    const lastPlannerEntry = [...parsed.sortedSteps].reverse().find(([, step]) => step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL');
    const latestTurnStart = Math.max(lastUserEntry?.[0] ?? -1, lastPlannerEntry?.[0] ?? -1);

    // Backgrounded run_command tasks leave their GENERIC step as status="RUNNING" permanently
    // in transcript_full.jsonl even after finishing via SYSTEM_MESSAGE or after later turns finish.
    // Only non-background steps belonging to the current turn frontier keep the agent working.
    const hasActiveCurrentTurnStep = parsed.sortedSteps.some(([stepIdx, step]) =>
      stepIdx >= latestTurnStart
      && (step.status === 'RUNNING' || step.status === 'PENDING' || step.status === 'WAITING')
      && !extractBackgroundTaskId(step),
    );
    if (hasActiveCurrentTurnStep) {
      return { state: 'working', at };
    }

    if (latestStep?.type === 'PLANNER_RESPONSE' && latestStep.source === 'MODEL' && latestStep.status === 'DONE') {
      const toolCalls = Array.isArray(latestStep.tool_calls) ? latestStep.tool_calls : [];
      if (toolCalls.length === 0) return { state: 'completed', at };
    }

    // Check if the latest turn ended with a completed artifact requesting feedback or a turn-ending park tool
    let lastPlannerIsLatestTurn = false;
    let lastPlannerAllDone = false;
    let hasSwarmParkCall = false;
    if (lastPlannerEntry && lastPlannerEntry[1].status === 'DONE' && Array.isArray(lastPlannerEntry[1].tool_calls) && lastPlannerEntry[1].tool_calls.length > 0) {
      const [plannerIdx, plannerStep] = lastPlannerEntry;
      const calls = plannerStep.tool_calls as any[];
      const afterPlanner = parsed.sortedSteps.filter(([idx]) => idx > plannerIdx);
      const onlyToolOrSystemAfter = afterPlanner.length > 0
        && afterPlanner.every(([, s]) => s?.type === 'GENERIC' || s?.type === 'SYSTEM_MESSAGE');
      lastPlannerIsLatestTurn = plannerIdx + calls.length === maxStepIndex || onlyToolOrSystemAfter;
      lastPlannerAllDone = calls.every((_, callIdx) => {
        const res = parsed.steps.get(plannerIdx + 1 + callIdx);
        return res?.type === 'GENERIC' && (res.status === 'DONE' || res.status === 'ERROR' || Boolean(extractBackgroundTaskId(res)));
      });
      const hasFeedbackArtifact = calls.some((call) => {
        if (call?.name !== 'write_file') return false;
        const args = unwrapAntigravityArgsRecord(call.args && typeof call.args === 'object' ? call.args : {});
        const meta = args.ArtifactMetadata && typeof args.ArtifactMetadata === 'object' ? args.ArtifactMetadata as Record<string, any> : undefined;
        return Boolean(meta?.RequestFeedback);
      });
      hasSwarmParkCall = calls.some((call) => call?.name === 'swarm_wait' || call?.name === 'schedule');
      if (lastPlannerIsLatestTurn && lastPlannerAllDone && hasFeedbackArtifact) {
        return { state: 'completed', at };
      }
    }

    if (latestStep?.status === 'ERROR' || latestStep?.status === 'CANCELLED' || latestStep?.status === 'CANCELED') {
      return { state: 'completed', at };
    }

    // If Swarm mode is active, coordinator.wake_mode in swarm/members.json is the authoritative
    // signal for whether the main agent is actively in a turn vs parked/waiting on the board.
    const membersFile = this.resolveBrainSubpath(sessionId, 'swarm', 'members.json');
    const membersRecord = membersFile
      ? readCachedSwarmFile(membersFile, (raw) => JSON.parse(raw) as Record<string, any>)
      : undefined;
    const rawMembers = membersRecord?.members && typeof membersRecord.members === 'object' && !Array.isArray(membersRecord.members)
      ? membersRecord.members as Record<string, any>
      : undefined;
    if (rawMembers) {
      const coordinator = rawMembers.coordinator && typeof rawMembers.coordinator === 'object'
        ? rawMembers.coordinator
        : Object.values(rawMembers).find((m) => m && typeof m === 'object' && m.role === 'coordinator');
      if (coordinator && typeof coordinator === 'object') {
        const isWorking = coordinator.phase === 'RUNNING' && coordinator.wake_mode === 'working';
        return { state: isWorking ? 'working' : 'completed', at };
      }
    }

    if (lastPlannerIsLatestTurn && lastPlannerAllDone && hasSwarmParkCall) {
      return { state: 'completed', at };
    }

    if (latestStep?.type === 'USER_INPUT' || latestStep?.type === 'PLANNER_RESPONSE') {
      return { state: 'working', at };
    }

    // Between a normal tool result finishing (GENERIC DONE) and the model writing its next
    // PLANNER_RESPONSE, report 'working' during a bounded 15s grace window so active turns
    // queue new messages cleanly without permanently trapping turns that stop on a tool step.
    if (
      latestStep?.type === 'GENERIC'
      && !extractBackgroundTaskId(latestStep)
      && Number.isFinite(latestTranscriptMs)
      && Date.now() - latestTranscriptMs <= 15_000
    ) {
      return { state: 'working', at };
    }

    return { state: 'unknown', at };
  }

  private resolveBrainSubpath(sessionId: string, ...segments: string[]): string | undefined {
    const normalized = sessionId.toLowerCase();
    if (!UUID.test(normalized)) return undefined;
    let root: string;
    try {
      root = fs.realpathSync(this.transcriptRoot);
    } catch {
      return undefined;
    }
    const relative = path.join('brain', normalized, '.system_generated', ...segments);
    const candidate = path.join(this.transcriptRoot, relative);
    try {
      fs.lstatSync(candidate);
      const actual = fs.realpathSync(candidate);
      const rel = path.relative(root, actual);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
      return candidate;
    } catch {
      return undefined;
    }
  }

  private readSubagentRecords(sessionId: string): ManualSwarmSubagent[] {
    const dir = this.resolveBrainSubpath(sessionId, 'subagents');
    if (!dir) return [];
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const result: ManualSwarmSubagent[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const fullPath = path.join(dir, entry);
      const record = readCachedSwarmFile(fullPath, (raw) => JSON.parse(raw) as Record<string, any>);
      if (!record || typeof record !== 'object') continue;
      const conversationId = typeof record.conversationId === 'string' ? record.conversationId.toLowerCase() : '';
      if (!UUID.test(conversationId)) continue;
      const desc = record.subagentDescriptor && typeof record.subagentDescriptor === 'object'
        ? record.subagentDescriptor as Record<string, any>
        : {};
      const role = typeof desc.role === 'string' && desc.role.trim() ? desc.role.trim() : 'Subagent';
      const typeName = typeof desc.typeName === 'string' && desc.typeName.trim() ? desc.typeName.trim() : undefined;
      const model = typeof desc.model === 'string' && desc.model.trim() ? desc.model.trim() : undefined;
      const rawRecordState = typeof record.state === 'string' ? record.state.trim() : '';
      const rawRecordOutcome = typeof record.outcome === 'string' ? record.outcome.trim().toLowerCase() : '';
      const explicitOutcome: WorkerOutcome | undefined =
        rawRecordOutcome === 'failed' || rawRecordOutcome === 'completed' || rawRecordOutcome === 'stopped' || rawRecordOutcome === 'killed' || rawRecordOutcome === 'ended' || rawRecordOutcome === 'running'
          ? (rawRecordOutcome as WorkerOutcome)
          : record.error || /fail|error/i.test(rawRecordState)
            ? 'failed'
            : /kill/i.test(rawRecordState)
              ? 'killed'
              : /done|complet|finish/i.test(rawRecordState)
                ? 'completed'
                : undefined;
      const normalizedState = normalizeSubagentState(record.state);
      let resolvedState = normalizedState;
      let resolvedOutcome: WorkerOutcome | undefined = explicitOutcome;
      if (normalizedState === 'alive') {
        const childFile = this.resolveTranscriptFile(conversationId);
        const childCompletion = childFile
          ? readChildTranscriptCompletion(childFile)
          : { cleanCompleted: false, hasError: false };
        if (childCompletion.hasError) {
          resolvedState = 'stopped';
          resolvedOutcome = 'failed';
        } else if (childCompletion.cleanCompleted) {
          resolvedState = 'stopped';
          resolvedOutcome = 'completed';
        } else {
          resolvedOutcome = explicitOutcome || 'running';
        }
      }
      result.push(this.enrichSwarmSubagent({
        conversationId,
        role,
        ...(typeName ? { typeName } : {}),
        ...(model ? { model } : {}),
        state: resolvedState,
        ...(resolvedOutcome ? { outcome: resolvedOutcome } : {}),
      }));
    }
    return result;
  }

  private readTranscriptSubagents(sessionId: string): ManualSwarmSubagent[] {
    const filename = this.resolveTranscriptFile(sessionId);
    if (!filename) return [];
    const { parsed } = readParsedTranscript(filename, sessionId);
    const result: ManualSwarmSubagent[] = [];
    for (const message of parsed.messages) {
      for (const tool of message.tools || []) {
        const convId = tool.subagent?.conversationId?.toLowerCase();
        if (!convId) continue;
        const isManaged = tool.subagent?.origin === 'managed';
        const isExtCli = EXT_CLI_ID_RE.test(convId);
        if (!UUID.test(convId) && !isManaged && !isExtCli) continue;
        let resolvedStatus = tool.status;
        if (resolvedStatus === 'running' && UUID.test(convId) && !isManaged && !isExtCli) {
          const childFile = this.resolveTranscriptFile(convId);
          if (childFile) {
            const childCompletion = readChildTranscriptCompletion(childFile);
            if (childCompletion.hasError) {
              resolvedStatus = 'failed';
            } else if (childCompletion.cleanCompleted) {
              resolvedStatus = 'completed';
            }
          }
        }
        const explicitOutcome: WorkerOutcome = resolvedStatus === 'failed'
          ? 'failed'
          : resolvedStatus === 'completed'
            ? 'completed'
            : resolvedStatus === 'running'
              ? 'running'
              : (tool.subagent?.outcome || 'unknown');
        const safeTask = tool.detail ? sanitizePublicText(tool.detail, 240) : undefined;
        result.push(this.enrichSwarmSubagent({
          conversationId: convId,
          role: tool.subagent?.role || 'Subagent',
          ...(tool.subagent?.typeName ? { typeName: tool.subagent.typeName } : {}),
          ...(tool.subagent?.model ? { model: tool.subagent.model } : {}),
          ...(safeTask ? { task: safeTask } : {}),
          ...(tool.subagent?.runtimeType ? { runtimeType: tool.subagent.runtimeType } : {}),
          ...(tool.subagent?.modelId ? { modelId: tool.subagent.modelId } : {}),
          ...(tool.subagent?.modelDisplayName ? { modelDisplayName: tool.subagent.modelDisplayName } : {}),
          ...(tool.subagent?.reasoningLevel ? { reasoningLevel: tool.subagent.reasoningLevel } : {}),
          ...(tool.subagent?.modelSource ? { modelSource: tool.subagent.modelSource } : {}),
          ...(tool.subagent?.origin ? { origin: tool.subagent.origin } : {}),
          ...(tool.subagent?.authority ? { authority: tool.subagent.authority } : {}),
          state: resolvedStatus === 'running' ? 'alive' : resolvedStatus === 'completed' || resolvedStatus === 'failed' ? 'stopped' : 'unknown',
          outcome: explicitOutcome,
        }));
      }
    }
    return result;
  }

  private readSwarmBoardAll(sessionId: string): ManualSwarmBoardMessage[] {
    const boardFile = this.resolveBrainSubpath(sessionId, 'swarm', 'board.jsonl');
    if (!boardFile) return [];
    return readCachedSwarmFile(boardFile, parseBoardJsonl) || [];
  }

  readSwarmState(agent: ManualAgent): ManualSwarmSummary | undefined {
    const sessionId = this.session(agent);
    if (!sessionId) return undefined;

    const membersFile = this.resolveBrainSubpath(sessionId, 'swarm', 'members.json');
    const membersRecord = membersFile
      ? readCachedSwarmFile(membersFile, (raw) => JSON.parse(raw) as Record<string, any>)
      : undefined;
    const planFile = this.resolveBrainSubpath(sessionId, 'swarm', 'plan.json');
    const planRecord = planFile
      ? readCachedSwarmFile(planFile, (raw) => JSON.parse(raw) as Record<string, any>)
      : undefined;
    const boardMessages = this.readSwarmBoardAll(sessionId);

    const boardCompletedAgents = new Set<string>();
    const boardFailedAgents = new Set<string>();
    let latestBoardSeq = 0;
    for (const msg of boardMessages) {
      if (msg.seq > latestBoardSeq) latestBoardSeq = msg.seq;
      const lowerKind = typeof msg.kind === 'string' ? msg.kind.trim().toLowerCase() : '';
      if (lowerKind === 'done' || lowerKind === 'completed' || hasUnquotedDoneSignal(msg.text)) {
        boardCompletedAgents.add(msg.agent);
      }
      if (lowerKind === 'error' || lowerKind === 'failed' || hasUnquotedFailureSignal(msg.text)) {
        boardFailedAgents.add(msg.agent);
      }
    }

    const tasksMap = planRecord?.tasks && typeof planRecord.tasks === 'object' && !Array.isArray(planRecord.tasks)
      ? planRecord.tasks as Record<string, unknown>
      : {};
    const threads: ManualSwarmThread[] = [];
    const threadByMember = new Map<string, string>();
    if (Array.isArray(planRecord?.threads)) {
      for (const rawThread of planRecord.threads) {
        if (!rawThread || typeof rawThread !== 'object') continue;
        const id = typeof rawThread.id === 'string' ? rawThread.id : '';
        const title = typeof rawThread.title === 'string' ? rawThread.title : '';
        if (!id || !title) continue;
        const threadTasks = Array.isArray(rawThread.tasks)
          ? rawThread.tasks.filter((t: unknown): t is string => typeof t === 'string')
          : [];
        for (const memberName of threadTasks) threadByMember.set(memberName, title);
        threads.push({
          id,
          title,
          ...(typeof rawThread.goal === 'string' && rawThread.goal ? { goal: rawThread.goal } : {}),
          tasks: threadTasks,
        });
      }
    }

    const members: ManualSwarmMember[] = [];
    const rawMembers = membersRecord?.members && typeof membersRecord.members === 'object' && !Array.isArray(membersRecord.members)
      ? membersRecord.members as Record<string, any>
      : {};
    for (const [name, raw] of Object.entries(rawMembers)) {
      if (!raw || typeof raw !== 'object') continue;
      const conversationId = typeof raw.conversation_id === 'string' ? raw.conversation_id.toLowerCase() : '';
      const role: ManualSwarmMember['role'] = raw.role === 'coordinator' ? 'coordinator' : 'worker';
      const appliedModel = typeof raw.applied_model === 'string' && raw.applied_model.trim() ? raw.applied_model.trim() : undefined;
      const requestedModel = (typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined)
        || (typeof raw.desired_model === 'string' && raw.desired_model.trim() ? raw.desired_model.trim() : undefined);
      const transcriptModel = (!appliedModel && !requestedModel && UUID.test(conversationId))
        ? this.resolveChildTranscriptModel(conversationId)
        : undefined;
      const rawModel = appliedModel || requestedModel || transcriptModel;
      const modelSource: WorkerModelSource = (appliedModel || transcriptModel)
        ? 'reported'
        : requestedModel
          ? 'requested'
          : 'unknown';
      const modelDisplayName = formatCleanModelDisplayName(rawModel);
      const reasoningLevel = extractReasoningFromModelSlug(rawModel);
      const workspaceMode = raw.workspace_mode === 'share' || raw.workspace_mode === 'branch' || raw.workspace_mode === 'inherit'
        ? raw.workspace_mode
        : undefined;
      const isKilled = Boolean(raw.killed);
      const state: ManualSwarmMember['state'] = isKilled
        ? 'killed'
        : raw.phase !== 'RUNNING'
          ? 'stopped'
          : raw.wake_mode === 'working'
            ? 'working'
            : 'waiting';

      const boardDone = boardCompletedAgents.has(name);
      const boardFailed = boardFailedAgents.has(name);
      const childFile = UUID.test(conversationId) ? this.resolveTranscriptFile(conversationId) : undefined;
      const childCompletion = childFile && state !== 'working'
        ? readChildTranscriptCompletion(childFile)
        : { cleanCompleted: false, hasError: false };
      const hasExplicitFailure = Boolean(raw.failed || raw.error || boardFailed || childCompletion.hasError);
      const hasCompletionEvidence = Boolean(boardDone || childCompletion.cleanCompleted);

      let completedSignaled: boolean | undefined;
      let failed: boolean | undefined;
      let outcome: WorkerOutcome;
      let cleanedUp: boolean;
      let termination: WorkerTermination;

      if (state === 'working') {
        outcome = 'running';
        cleanedUp = false;
        termination = 'none';
      } else if (isKilled) {
        cleanedUp = true;
        if (hasExplicitFailure) {
          outcome = 'killed';
          failed = true;
          termination = 'aborted';
        } else if (hasCompletionEvidence) {
          completedSignaled = true;
          outcome = 'completed';
          termination = 'coordinator-cleanup';
        } else {
          outcome = 'ended';
          termination = 'coordinator-cleanup';
        }
      } else if (state === 'stopped') {
        cleanedUp = false;
        if (hasExplicitFailure) {
          outcome = 'failed';
          failed = true;
          termination = 'aborted';
        } else if (hasCompletionEvidence) {
          completedSignaled = true;
          outcome = 'completed';
          termination = 'none';
        } else {
          outcome = 'stopped';
          termination = 'none';
        }
      } else {
        cleanedUp = false;
        termination = 'none';
        if (hasExplicitFailure) {
          outcome = 'failed';
          failed = true;
        } else if (hasCompletionEvidence) {
          completedSignaled = true;
          outcome = 'completed';
        } else {
          outcome = 'waiting';
        }
      }

      const task = typeof tasksMap[name] === 'string' ? tasksMap[name] as string : undefined;
      const threadTitle = threadByMember.get(name);
      const safeError = typeof raw.error === 'string' ? sanitizePublicText(raw.error, 400) : undefined;
      members.push({
        name,
        conversationId,
        role,
        runtimeType: 'antigravity',
        origin: 'native',
        authority: 'observed',
        ...(rawModel ? { model: rawModel, modelId: rawModel } : {}),
        ...(modelDisplayName ? { modelDisplayName } : {}),
        ...(reasoningLevel ? { reasoningLevel } : {}),
        modelSource,
        ...(workspaceMode ? { workspaceMode } : {}),
        state,
        outcome,
        cleanedUp,
        termination,
        ...(completedSignaled ? { completedSignaled } : {}),
        ...(failed ? { failed } : {}),
        ...(safeError ? { error: safeError } : {}),
        ...(task ? { task } : {}),
        ...(threadTitle ? { threadTitle } : {}),
      });
    }

    const subagentMap = new Map<string, ManualSwarmSubagent>();
    for (const item of this.readTranscriptSubagents(sessionId)) {
      subagentMap.set(item.conversationId, item);
    }
    // Also scan direct native swarm worker transcripts for any Cross-CLI invocations they ran.
    for (const member of members) {
      if (member.role === 'coordinator' || !UUID.test(member.conversationId)) continue;
      for (const item of this.readTranscriptSubagents(member.conversationId)) {
        if (item.origin !== 'managed' && !EXT_CLI_ID_RE.test(item.conversationId)) continue;
        if (!subagentMap.has(item.conversationId)) {
          subagentMap.set(item.conversationId, item);
        }
      }
    }
    for (const item of this.readSubagentRecords(sessionId)) {
      const existing = subagentMap.get(item.conversationId);
      if (existing) {
        let mergedState = item.state;
        let mergedOutcome: WorkerOutcome | undefined;
        if (item.outcome === 'completed' || item.outcome === 'failed') {
          mergedOutcome = item.outcome;
        } else if (item.state === 'alive' && existing.outcome === 'completed') {
          const childFile = UUID.test(item.conversationId) ? this.resolveTranscriptFile(item.conversationId) : undefined;
          const childCompletion = childFile ? readChildTranscriptCompletion(childFile) : undefined;
          if (!childCompletion || !childCompletion.hasActiveWork) {
            mergedOutcome = 'completed';
            mergedState = 'stopped';
          } else {
            mergedOutcome = 'running';
          }
        } else if (item.state === 'alive') {
          mergedOutcome = 'running';
        } else if (item.outcome && item.outcome !== 'stopped' && item.outcome !== 'unknown') {
          mergedOutcome = item.outcome;
        } else {
          mergedOutcome = existing.outcome || item.outcome;
        }
        const merged = {
          ...existing,
          ...item,
          state: mergedState,
          ...(existing.origin === 'managed' ? { origin: 'managed' as const } : {}),
          ...(existing.runtimeType && existing.runtimeType !== 'antigravity' ? { runtimeType: existing.runtimeType } : {}),
          ...(mergedOutcome ? { outcome: mergedOutcome } : {}),
          ...(existing.modelSource === 'reported' && item.modelSource !== 'reported'
            ? {
                model: existing.model,
                modelId: existing.modelId,
                modelDisplayName: existing.modelDisplayName,
                reasoningLevel: existing.reasoningLevel,
                modelSource: existing.modelSource,
              }
            : {}),
        };
        subagentMap.set(item.conversationId, this.enrichSwarmSubagent(merged));
      } else {
        subagentMap.set(item.conversationId, this.enrichSwarmSubagent(item));
      }
    }
    const subagents = [...subagentMap.values()];

    // Surface detected Cross-CLI subagents (agent_spawn + ext-cli:...) directly in members
    const existingMemberConvIds = new Set(
      members.map((m) => m.conversationId.toLowerCase()).filter(Boolean),
    );
    const usedManagedNames = new Set(
      members
        .filter((m) => m.role !== 'coordinator' && m.origin === 'managed')
        .map((m) => m.name.toLowerCase()),
    );
    const managedMemberNames: string[] = [];
    for (const sub of subagents) {
      if (sub.origin !== 'managed') continue;
      const key = sub.conversationId.toLowerCase();
      if (existingMemberConvIds.has(key)) continue;
      existingMemberConvIds.add(key);
      const baseName = sub.role || 'Cross-CLI worker';
      let uniqueName = baseName;
      if (usedManagedNames.has(uniqueName.toLowerCase())) {
        let suffix = 2;
        while (usedManagedNames.has(`${baseName} (${suffix})`.toLowerCase())) suffix += 1;
        uniqueName = `${baseName} (${suffix})`;
      }
      usedManagedNames.add(uniqueName.toLowerCase());
      const outcome: WorkerOutcome = sub.outcome
        || (sub.state === 'alive' ? 'running' : sub.state === 'stopped' ? 'stopped' : 'unknown');
      const state: ManualSwarmMember['state'] =
        outcome === 'running'
          ? 'working'
          : outcome === 'killed'
            ? 'killed'
            : outcome === 'failed' || outcome === 'stopped'
              ? 'stopped'
              : 'waiting';
      members.push({
        name: uniqueName,
        conversationId: sub.conversationId,
        role: 'worker',
        origin: 'managed',
        authority: sub.authority || 'observed',
        ...(sub.runtimeType ? { runtimeType: String(sub.runtimeType) } : {}),
        ...(sub.model ? { model: sub.model } : {}),
        ...(sub.modelId ? { modelId: sub.modelId } : {}),
        ...(sub.modelDisplayName ? { modelDisplayName: sub.modelDisplayName } : {}),
        ...(sub.reasoningLevel ? { reasoningLevel: sub.reasoningLevel } : {}),
        ...(sub.modelSource ? { modelSource: sub.modelSource } : {}),
        ...(sub.task ? { task: sub.task } : {}),
        state,
        outcome,
        ...(outcome === 'completed' ? { completedSignaled: true } : {}),
        ...(outcome === 'failed' ? { failed: true } : {}),
      });
      managedMemberNames.push(uniqueName);
    }

    if (managedMemberNames.length > 0 && !threads.some((t) => t.id === 'cross-cli-workers')) {
      threads.push({
        id: 'cross-cli-workers',
        title: 'Cross-CLI Subagents',
        goal: 'Managed external CLI workers with task briefs and live transcripts.',
        origin: 'managed',
        tasks: managedMemberNames,
      });
    }

    if (!members.length && !boardMessages.length && !subagents.length) {
      return undefined;
    }

    const goal = planRecord?.goal && typeof planRecord.goal === 'object'
      && typeof planRecord.goal.title === 'string' && typeof planRecord.goal.line === 'string'
      ? { title: planRecord.goal.title, line: planRecord.goal.line }
      : undefined;
    const title = typeof membersRecord?.title === 'string' && membersRecord.title.trim()
      ? membersRecord.title.trim()
      : undefined;

    return {
      ...(title ? { title } : {}),
      ...(goal ? { goal } : {}),
      ...(threads.length ? { threads } : {}),
      members,
      subagents,
      totalBoardCount: boardMessages.length,
      latestBoardSeq,
    };
  }

  readSwarmBoard(agent: ManualAgent, options: { beforeSeq?: number; limit?: number } = {}): ManualSwarmBoardResponse {
    const sessionId = this.session(agent);
    if (!sessionId) return { messages: [], totalCount: 0, hasMore: false };
    const all = this.readSwarmBoardAll(sessionId);
    const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)));
    const filtered = options.beforeSeq !== undefined
      ? all.filter((m) => m.seq < options.beforeSeq!)
      : all;
    const messages = filtered.slice(-limit);
    return {
      messages,
      totalCount: all.length,
      hasMore: filtered.length > messages.length,
      ...(messages.length ? { oldestSeq: messages[0].seq } : {}),
      ...(all.length ? { latestSeq: all[all.length - 1].seq } : {}),
    };
  }

  private collectAuthorizedSubagents(parentSessionId: string): Map<string, string> {
    const authorized = new Map<string, string>();
    const queue = [parentSessionId.toLowerCase()];
    const visited = new Set<string>();
    const MAX_DEPTH_NODES = 64;
    while (queue.length && visited.size < MAX_DEPTH_NODES) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);

      const children = new Set<string>();
      const membersFile = this.resolveBrainSubpath(current, 'swarm', 'members.json');
      const membersRecord = membersFile
        ? readCachedSwarmFile(membersFile, (raw) => JSON.parse(raw) as Record<string, any>)
        : undefined;
      if (membersRecord?.members && typeof membersRecord.members === 'object') {
        for (const raw of Object.values(membersRecord.members as Record<string, any>)) {
          if (raw && typeof raw === 'object' && typeof raw.conversation_id === 'string' && UUID.test(raw.conversation_id)) {
            children.add(raw.conversation_id.toLowerCase());
          }
        }
      }
      for (const item of this.readSubagentRecords(current)) children.add(item.conversationId);
      for (const item of this.readTranscriptSubagents(current)) children.add(item.conversationId);

      for (const child of children) {
        if (!authorized.has(child)) authorized.set(child, child);
        if (!visited.has(child)) queue.push(child);
      }
    }
    return authorized;
  }

  readSubagentTranscript(agent: ManualAgent, childConversationId: string): {
    messages: ManualMessage[];
    questions: ManualQuestion[];
    truncated: boolean;
    bound: boolean;
  } {
    const parentSessionId = this.session(agent);
    if (!parentSessionId) {
      throw Object.assign(new Error('Parent Antigravity session is not bound yet.'), { status: 404 });
    }
    const normalizedParentId = parentSessionId.toLowerCase();
    const authorizedChildren = this.collectAuthorizedSubagents(parentSessionId);

    const extMatch = EXT_CLI_ID_RE.exec(childConversationId);
    if (extMatch) {
      const allowedExternalSessions = new Map<string, string>([[normalizedParentId, normalizedParentId]]);
      for (const [key, value] of authorizedChildren) {
        allowedExternalSessions.set(key, value);
      }
      const trustedSourceSessionId = allowedExternalSessions.get(extMatch[1].toLowerCase());
      if (!trustedSourceSessionId) {
        throw Object.assign(new Error('External CLI subagent was not found in this agent.'), { status: 404 });
      }
      const stepIndex = Number(extMatch[2]);
      const callIndex = Number(extMatch[3]);
      const filename = this.resolveTranscriptFile(trustedSourceSessionId);
      if (!filename) {
        return { messages: [], questions: [], truncated: false, bound: false };
      }
      const { parsed } = readParsedTranscript(filename, trustedSourceSessionId);
      const step = parsed.steps.get(stepIndex);
      const call = Array.isArray(step?.tool_calls) ? step.tool_calls[callIndex] : undefined;
      if (!step || !call || String(call?.name || '').trim() !== 'run_command') {
        throw Object.assign(new Error('External CLI subagent step was not found.'), { status: 404 });
      }
      const rawArgs = call.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args : {};
      const args = unwrapAntigravityArgsRecord(rawArgs);
      const extCli = detectExternalCrossCliCommand(
        args.CommandLine ?? args.command,
        args.toolSummary ?? args.ToolSummary,
      );
      if (!extCli) {
        throw Object.assign(new Error('External CLI subagent invocation was not found.'), { status: 404 });
      }
      const resultStep = parsed.steps.get(stepIndex + 1 + callIndex);
      const rawOutput = resultStep?.type === 'GENERIC' && typeof resultStep.content === 'string'
        ? stripAntigravityResultHeaders(resultStep.content)
        : '';
      const safeOutput = sanitizePublicText(rawOutput, 16_000);
      const userPrompt = extCli.task || `${extCli.cliLabel} worker`;
      const status = resultStep?.status === 'ERROR'
        ? 'failed'
        : resultStep?.status === 'DONE'
          ? 'completed'
          : 'running';
      const assistantText = safeOutput
        || (status === 'running'
          ? 'External CLI worker is still running...'
          : status === 'failed'
            ? 'External CLI worker failed.'
            : 'External CLI worker completed.');
      return {
        messages: [
          { id: `${childConversationId}:user`, role: 'user', text: userPrompt },
          {
            id: `${childConversationId}:assistant`,
            role: 'assistant',
            text: assistantText,
            ...(extCli.modelDisplayName ? { model: extCli.modelDisplayName } : {}),
          },
        ],
        questions: [],
        truncated: false,
        bound: true,
      };
    }

    const targetId = childConversationId.toLowerCase();
    if (!UUID.test(targetId)) {
      throw Object.assign(new Error('Invalid subagent conversation ID.'), { status: 400 });
    }
    if (targetId === normalizedParentId) {
      throw Object.assign(new Error('Cannot inspect the parent conversation as a subagent.'), { status: 400 });
    }
    const trustedTargetId = authorizedChildren.get(targetId);
    if (!trustedTargetId) {
      throw Object.assign(new Error('Subagent conversation was not found in this agent.'), { status: 404 });
    }
    const filename = this.resolveTranscriptFile(trustedTargetId);
    if (!filename) {
      return { messages: [], questions: [], truncated: false, bound: false };
    }
    const { parsed, truncated } = readParsedTranscript(filename, trustedTargetId);
    return { messages: parsed.messages, questions: parsed.questions, truncated, bound: true };
  }

  private scanBackgroundTasks(sessionId: string): Array<{
    id: string;
    commandLine: string;
    command: string;
    summary?: string;
    startedAt?: string;
    isDaemon?: boolean;
    stepIndex: number;
    logName?: string;
    active: boolean;
  }> {
    const filename = this.resolveTranscriptFile(sessionId);
    if (!filename) return [];
    const { parsed } = readParsedTranscript(filename, sessionId);
    const sortedSteps = parsed.sortedSteps;
    const usedResults = new Set<number>();
    const candidateCallId = (candidate: any): string | undefined => {
      if (typeof candidate?.tool_call_id === 'string' && candidate.tool_call_id.trim()) return candidate.tool_call_id.trim();
      if (typeof candidate?.call_id === 'string' && candidate.call_id.trim()) return candidate.call_id.trim();
      if (typeof candidate?.id === 'string' && candidate.id.trim()) return candidate.id.trim();
      return undefined;
    };
    const findResultStep = (stepIdx: number, call: any, callIdx: number): any => {
      const callId = typeof call?.id === 'string' && call.id.trim()
        ? call.id.trim()
        : typeof call?.tool_call_id === 'string' && call.tool_call_id.trim()
          ? call.tool_call_id.trim()
          : undefined;
      const compatible = (candidate: any): boolean => {
        if (!callId) return true;
        const cid = candidateCallId(candidate);
        return !cid || cid === callId;
      };
      if (callId) {
        for (const [idx, candidate] of sortedSteps) {
          if (idx <= stepIdx || candidate?.type !== 'GENERIC' || usedResults.has(idx)) continue;
          if (candidateCallId(candidate) === callId) {
            usedResults.add(idx);
            return candidate;
          }
        }
      }
      for (const [idx, candidate] of sortedSteps) {
        if (idx <= stepIdx || candidate?.type !== 'GENERIC' || usedResults.has(idx)) continue;
        if (candidate.parent_step_index === stepIdx && compatible(candidate)) {
          usedResults.add(idx);
          return candidate;
        }
      }
      const direct = parsed.steps.get(stepIdx + 1 + callIdx);
      if (direct?.type === 'GENERIC' && !usedResults.has(stepIdx + 1 + callIdx) && compatible(direct)) {
        usedResults.add(stepIdx + 1 + callIdx);
        return direct;
      }
      for (const [idx, candidate] of sortedSteps) {
        if (idx <= stepIdx || usedResults.has(idx)) continue;
        if (candidate?.type === 'PLANNER_RESPONSE' || candidate?.type === 'USER_INPUT') break;
        if (candidate?.type === 'GENERIC' && compatible(candidate)) {
          usedResults.add(idx);
          return candidate;
        }
      }
      return undefined;
    };

    const tasks = new Map<string, {
      id: string;
      commandLine: string;
      command: string;
      summary?: string;
      startedAt?: string;
      isDaemon?: boolean;
      stepIndex: number;
      logName?: string;
      active: boolean;
    }>();

    for (const [stepIdx, step] of sortedSteps) {
      if (step?.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
        const content = step.content;
        if (/All your subagents and background tasks have been stopped due to server restart/i.test(content)) {
          for (const task of tasks.values()) {
            if (stepIdx > task.stepIndex) task.active = false;
          }
        }
        for (const match of content.matchAll(/Task id "([^"]+)" (?:finished|was cance(?:l|ll)ed)/gi)) {
          const idKey = match[1].trim().toLowerCase();
          const task = tasks.get(idKey);
          if (task && stepIdx > task.stepIndex) {
            task.active = false;
          }
        }
        continue;
      }

      if (step?.type !== 'PLANNER_RESPONSE' || step?.source !== 'MODEL' || !Array.isArray(step.tool_calls)) {
        continue;
      }

      step.tool_calls.forEach((call: any, callIdx: number) => {
        const toolName = typeof call?.name === 'string' ? call.name.trim() : '';
        const rawArgs = call?.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args : {};
        const args = unwrapAntigravityArgsRecord(rawArgs);
        const resultStep = findResultStep(stepIdx, call, callIdx);

        if (toolName === 'manage_task') {
          const action = typeof args.Action === 'string' ? args.Action.trim().toLowerCase() : '';
          const targetId = typeof args.TaskId === 'string' ? args.TaskId.trim().toLowerCase() : '';
          if (action === 'kill' && targetId && String(resultStep?.status || '').toUpperCase() === 'DONE') {
            const task = tasks.get(targetId);
            if (task && stepIdx > task.stepIndex) {
              task.active = false;
            }
          }
          return;
        }

        if (toolName !== 'run_command') return;
        const taskId = extractBackgroundTaskId(resultStep);
        if (!taskId) return;

        const rawCmd = typeof args.CommandLine === 'string'
          ? args.CommandLine
          : typeof args.command === 'string'
            ? args.command
            : '';
        const singleLineCmd = rawCmd.replace(/\s+/g, ' ').trim();
        const safeCommand = sanitizePublicText(singleLineCmd, 240) || singleLineCmd.slice(0, 240) || 'run_command';
        const rawSummary = typeof args.toolSummary === 'string'
          ? args.toolSummary.trim()
          : typeof args.ToolSummary === 'string'
            ? args.ToolSummary.trim()
            : '';
        const safeSummary = rawSummary ? sanitizePublicText(rawSummary, 160) : undefined;
        const rawStarted = resultStep?.created_at ?? resultStep?.timestamp ?? step?.created_at ?? step?.timestamp;
        const startedAt = typeof rawStarted === 'string' && rawStarted.trim() ? rawStarted.trim() : undefined;
        const isDaemon = typeof args.IsDaemon === 'boolean' ? args.IsDaemon : undefined;

        const resultContent = typeof resultStep?.content === 'string' ? resultStep.content : '';
        const logPathMatch = /Task logs are available at:\s*([^\r\n]+)/i.exec(resultContent);
        let logName: string | undefined;
        if (logPathMatch?.[1]) {
          const parsedBase = path.basename(logPathMatch[1].trim().replace(/\\/g, '/'));
          if (parsedBase && /^[a-zA-Z0-9._-]+$/.test(parsedBase)) {
            logName = parsedBase;
          }
        }
        if (!logName) {
          const taskPart = taskId.includes('/') ? taskId.slice(taskId.lastIndexOf('/') + 1) : taskId;
          if (taskPart && /^[a-zA-Z0-9._-]+$/.test(taskPart)) {
            logName = `${taskPart}.log`;
          }
        }

        tasks.set(taskId, {
          id: taskId,
          commandLine: rawCmd,
          command: safeCommand,
          ...(safeSummary ? { summary: safeSummary } : {}),
          ...(startedAt ? { startedAt } : {}),
          ...(isDaemon !== undefined ? { isDaemon } : {}),
          stepIndex: stepIdx,
          ...(logName ? { logName } : {}),
          active: true,
        });
      });
    }

    return [...tasks.values()];
  }

  private readBackgroundTaskLogTail(sessionId: string, logName: string): { urls?: string[]; logTail?: string } {
    if (!logName || !/^[a-zA-Z0-9._-]+$/.test(logName)) return {};
    const logFile = this.resolveBrainSubpath(sessionId, 'tasks', logName);
    if (!logFile) return {};
    let fd: number;
    try {
      fd = fs.openSync(logFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    } catch {
      return {};
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size === 0) return {};
      const maxBytes = Math.min(stat.size, 4096);
      const offset = stat.size - maxBytes;
      const buf = Buffer.allocUnsafe(maxBytes);
      const read = fs.readSync(fd, buf, 0, maxBytes, offset);
      const raw = buf.subarray(0, read).toString('utf8');
      const urlRe = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}(?:\/[^\s"'<>)\]]*)?/gi;
      const seenUrls = new Set<string>();
      const urls: string[] = [];
      for (const m of raw.matchAll(urlRe)) {
        const u = m[0];
        if (!seenUrls.has(u)) {
          seenUrls.add(u);
          urls.push(u);
          if (urls.length >= 4) break;
        }
      }
      const nonEmptyLines = raw.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
      const tailText = nonEmptyLines.slice(-6).join('\n');
      const logTail = tailText ? sanitizePublicText(tailText, 600) : undefined;
      return {
        ...(urls.length ? { urls } : {}),
        ...(logTail ? { logTail } : {}),
      };
    } catch {
      return {};
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  }

  readBackgroundTasks(agent: ManualAgent): ManualBackgroundTask[] {
    const sessionId = this.session(agent);
    if (!sessionId) return [];
    const scanned = this.scanBackgroundTasks(sessionId);
    const result: ManualBackgroundTask[] = [];
    for (const task of scanned) {
      if (!task.active) continue;
      const logInfo = task.logName ? this.readBackgroundTaskLogTail(sessionId, task.logName) : {};
      result.push({
        id: task.id,
        command: task.command,
        ...(task.summary ? { summary: task.summary } : {}),
        status: 'running',
        ...(task.startedAt ? { startedAt: task.startedAt } : {}),
        ...(task.isDaemon !== undefined ? { isDaemon: task.isDaemon } : {}),
        ...(logInfo.urls ? { urls: logInfo.urls } : {}),
        ...(logInfo.logTail ? { logTail: logInfo.logTail } : {}),
        source: 'antigravity',
      });
    }
    return result;
  }

  resolveBackgroundTaskCommand(
    agent: ManualAgent,
    taskId: string,
  ): { id: string; commandLine: string; summary?: string } | undefined {
    const sessionId = this.session(agent);
    if (!sessionId) return undefined;
    const target = taskId.trim().toLowerCase();
    if (!target) return undefined;
    const scanned = this.scanBackgroundTasks(sessionId);
    const found = scanned.find((task) => task.id.toLowerCase() === target);
    if (!found) return undefined;
    return {
      id: found.id,
      commandLine: found.commandLine,
      ...(found.summary ? { summary: found.summary } : {}),
    };
  }
}

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { redactSensitiveValue } from '@atris-agent-code/event-bus';
import type { ManualAgent, ManualMessage, ManualQuestion } from './manual-conversations';
import { ManualAntigravityBridge } from './manual-antigravity-bridge';
import { MANUAL_OPENCODE_TUI } from './manual-opencode-tui';
import { readCodexManualHistory } from './manual-codex-history';
import { codexPermissionArgs } from './manual-codex-permissions';
import { codexManualProfile } from './manual-codex-startup';
import { readOpenCodeSessionUsage } from './opencode-usage-reader';
export { parseCodexManualTranscript } from './manual-codex-history';

const MARKER = '// AtrisAgent managed manual session bridge v1';
const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
const HOOK_SOURCE = `${MARKER}\n` + String.raw`
'use strict';
const fs = require('node:fs');
const path = require('node:path');
let source = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { source += chunk; if (source.length > 1048576) process.exit(1); });
function extractPaths(value, out) {
  if (!value || typeof value !== 'object' || out.length >= 20) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item.trim() && item.length <= 2048) out.push(item.trim());
      else extractPaths(item, out);
    }
    return;
  }
  for (const key of ['file_path', 'path', 'target_file', 'TargetFile', 'Path', 'filePath', 'filename', 'paths']) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim() && candidate.length <= 2048) out.push(candidate.trim());
    else if (Array.isArray(candidate)) extractPaths(candidate, out);
  }
}
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(source);
    const sessionId = input.session_id || input.sessionId;
    const transcriptPath = input.transcript_path || input.transcriptPath;
    if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(sessionId.replace(/-/g, '_'))) return;
    if (typeof transcriptPath !== 'string' || !transcriptPath.endsWith('.jsonl')) return;
    const event = input.hook_event_name;
    if (!['SessionStart','UserPromptSubmit','Stop','PermissionRequest','PreToolUse','PostToolUse','PostToolUseFailure','StopFailure','SessionEnd'].includes(event)) return;
    const output = process.argv[2];
    if (!output) return;
    const at = new Date().toISOString();
    if (event !== 'PreToolUse') {
      const record = {sessionId, transcriptPath, event, at};
      fs.appendFileSync(output, JSON.stringify(record)+'\n', {mode: 0o600});
    }
    if (event === 'PreToolUse' || event === 'PostToolUse') {
      const paths = [];
      extractPaths(input.tool_input, paths);
      const unique = [...new Set(paths)];
      if (unique.length) {
        const toolLog = path.join(path.dirname(output), 'tool-events.jsonl');
        fs.appendFileSync(toolLog, JSON.stringify({sessionId, event, toolName: String(input.tool_name || ''), paths: unique, at})+'\n', {mode: 0o600});
      }
    }
  } catch { process.exitCode = 1; }
});
`;

/** OpenCode's plugin is scoped to one launched TUI process. It observes public message parts only. */
const OPENCODE_SOURCE = `${MARKER}\n` + String.raw`
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
export const AtrisManualSession = async ({client, directory}) => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const output = path.join(root, 'opencode-history.json');
  const pendingFile = path.join(root, 'opencode-questions.json');
  const replyFile = path.join(root, 'opencode-question-reply.json');
  const replyErrorFile = path.join(root, 'opencode-question-error.json');
  const routeFile = path.join(root, 'opencode-route.json');
  const activityFile = path.join(root, 'opencode-activity.json');
  const fileEventsFile = path.join(root, 'opencode-file-events.jsonl');
  const recordFileTouch = (tool, rawPaths) => {
    try {
      const paths = [...new Set((rawPaths || []).filter(p => typeof p === 'string' && p.trim() && p.length <= 2048).map(p => p.trim()))];
      if (!paths.length || !sessionId) return;
      fs.appendFileSync(fileEventsFile, JSON.stringify({ sessionID: sessionId, tool: String(tool || ''), paths, at: new Date().toISOString() }) + '\n', { mode: 0o600 });
    } catch {}
  };
  const pending = new Map();
  const savePending = () => {
    try { fs.writeFileSync(pendingFile+'.tmp', JSON.stringify([...pending.values()]), {mode: 0o600}); fs.renameSync(pendingFile+'.tmp', pendingFile); } catch {}
  };
  // A previous process's unanswered questions cannot be answered in a new CLI process.
  savePending();
  try { fs.rmSync(replyFile, {force:true}); } catch {}
  try { fs.rmSync(replyErrorFile, {force:true}); } catch {}
  let replyBusy = false;
  const replies = setInterval(async () => {
    if (replyBusy) return;
    let reply;
    try { reply = JSON.parse(fs.readFileSync(replyFile, 'utf8')); } catch { return; }
    if (!reply || !pending.has(reply.id) || pending.get(reply.id).sessionID !== reply.sessionID) return;
    replyBusy = true;
    try {
      // The plugin receives the v1 SDK client, which has no question namespace.
      // Use its configured transport so authentication and directory routing are preserved.
      const result = await client._client.post({url:'/question/{requestID}/reply',path:{requestID:reply.id},query:{directory},body:{answers:reply.answers},headers:{'Content-Type':'application/json'}});
      if (result.error || result.data !== true) throw new Error('OpenCode did not accept the answer.');
      pending.delete(reply.id); savePending(); activity('working'); fs.rmSync(replyFile, {force:true});
    } catch {
      try {
        fs.writeFileSync(replyErrorFile+'.tmp', JSON.stringify({id:reply.id,sessionID:reply.sessionID,error:'OpenCode did not accept the answer. Retry or answer in Code.'}), {mode:0o600});
        fs.renameSync(replyErrorFile+'.tmp', replyErrorFile);
        fs.rmSync(replyFile, {force:true});
      } catch { /* Keep the request for a later attempt if the error cannot be reported. */ }
    } finally { replyBusy = false; }
  }, 250);
  replies.unref?.();
  let saved = {sessionId: null, messages: [], roles: {}};
  try { saved = JSON.parse(fs.readFileSync(output, 'utf8')); } catch {}
  let sessionId = saved.sessionId;
  let activityState = '';
  const activity = (state) => {
    if (!sessionId || state === activityState) return;
    activityState = state;
    try {
      fs.writeFileSync(activityFile+'.tmp', JSON.stringify({sessionId, state, at:new Date().toISOString()}), {mode:0o600});
      fs.renameSync(activityFile+'.tmp', activityFile);
    } catch { /* Activity must never interrupt the CLI. */ }
  };
  activity('ready');
  const messages = new Map((saved.messages || []).map(m => [m.id, m]));
  const roles = new Map(Object.entries(saved.roles || {}));
  let timer;
  const flush = () => {
    while (messages.size > 2000) messages.delete(messages.keys().next().value);
    while (roles.size > 2000) roles.delete(roles.keys().next().value);
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        const record = {sessionId, messages: [...messages.values()].slice(-2000), roles: Object.fromEntries([...roles.entries()].slice(-2000))};
        const temp = output+'.tmp';
        fs.writeFileSync(temp, JSON.stringify(record), {mode: 0o600}); fs.renameSync(temp, output);
      } catch { /* A failed UI observer must not terminate the user's CLI. */ }
    }, 80);
  };
  return { "chat.message": async (input, output) => {
    // The hook's input.model may be absent when the TUI uses its current model.
    // The user message's model (including variant) is what OpenCode executes.
    if (sessionId !== input.sessionID) return;
    try {
      const route = JSON.parse(fs.readFileSync(routeFile, 'utf8'));
      const slash = route.model.indexOf('/');
      if (slash < 1 || slash === route.model.length - 1) return;
      output.message.model = {
        providerID:route.model.slice(0,slash), modelID:route.model.slice(slash+1),
        ...(route.reasoning ? {variant:route.reasoning} : {}),
      };
    } catch { /* Preserve the TUI route if the app's live route is unavailable. */ }
  }, "permission.ask": async (input, output) => {
    // The native TUI owns Auto; never change the provider's permission rules here.
    if (input.sessionID === sessionId && output.status === 'ask') activity('attention');
  }, event: async ({event}) => {
    const info = event.properties?.info;
    if (event.type === 'session.created' && info?.id && !info.parentID) { sessionId = info.id; activityState = ''; activity('ready'); flush(); }
    if (event.properties?.sessionID === sessionId) {
      if (event.type === 'session.idle' && !pending.size && (activityState === 'working' || activityState === 'attention')) activity('completed');
      if (event.type === 'session.error' && activityState === 'working') activity(pending.size ? 'attention' : 'completed');
      if (event.type === 'session.status' && event.properties?.status?.type === 'busy' && !pending.size) activity('working');
    }
    if (event.type === 'permission.asked' && event.properties?.sessionID === sessionId) activity('attention');
    if (event.type === 'permission.replied' && event.properties?.sessionID === sessionId && !pending.size && activityState === 'attention') activity('working');
    if (event.type === 'message.updated' && info?.sessionID === sessionId && ['user','assistant'].includes(info.role)) {
      roles.set(info.id, info.role); flush();
    }
    if (event.type === 'question.asked' && event.properties?.sessionID === sessionId && event.properties?.id) {
      const request = event.properties;
      activity('attention');
      pending.set(request.id, {id:request.id, sessionID:sessionId, questions:request.questions}); savePending(); return;
    }
    if (['question.replied','question.rejected'].includes(event.type) && event.properties?.requestID) {
      if (pending.delete(event.properties.requestID)) { savePending(); if (!pending.size) activity('working'); }
      try {
        const queued = JSON.parse(fs.readFileSync(replyFile, 'utf8'));
        if (queued.id === event.properties.requestID && queued.sessionID === sessionId) fs.rmSync(replyFile, {force:true});
      } catch {}
      try {
        const failed = JSON.parse(fs.readFileSync(replyErrorFile, 'utf8'));
        if (failed.id === event.properties.requestID) fs.rmSync(replyErrorFile, {force:true});
      } catch {}
      return;
    }
    if (event.type === 'file.edited' && event.properties?.file) {
      recordFileTouch('file.edited', [event.properties.file]);
      return;
    }
    if (event.type !== 'message.part.updated') return;
    const part = event.properties?.part;
    if (!part || part.sessionID !== sessionId || !part.id) return;
    const id = sessionId+':'+part.id;
    const role = roles.get(part.messageID);
    if (part.type === 'text' && role && !part.synthetic && typeof part.text === 'string') {
      messages.set(id, {id, role, text: part.text.slice(0,65536)});
    } else if (part.type === 'tool') {
      const inp = part.state?.input;
      if (inp && typeof inp === 'object') {
        const touched = [];
        for (const k of ['filePath', 'file_path', 'path', 'target_file', 'filename']) {
          if (typeof inp[k] === 'string') touched.push(inp[k]);
        }
        if (touched.length) recordFileTouch(part.tool || 'tool', touched);
      }
      messages.set(id, {id, role:'tool', toolName:part.tool || 'Tool', text: 'Tool '+(part.state?.status || 'requested')+'. Open Code for output and approvals.', failed:part.state?.status === 'error'});
    }
    flush();
  }};
};
`;

function writeManaged(filename: string, source: string): void {
  if (fs.existsSync(filename)) {
    if (fs.lstatSync(filename).isSymbolicLink()) throw new Error('Manual bridge path must not be a symbolic link.');
    const previous = fs.readFileSync(filename, 'utf8');
    if (previous === source) return;
    if (!previous.startsWith(MARKER) && !previous.startsWith('# AtrisAgent managed')) throw new Error('Manual bridge path is occupied by an unmanaged file.');
  }
  fs.writeFileSync(filename, source, {mode: 0o600});
}

export function readTail(filename: string, limit = MAX_HISTORY_BYTES): {source: string; truncated: boolean} {
  const file = fs.openSync(filename, 'r');
  try {
    const size = fs.fstatSync(file).size;
    const length = Math.min(size, limit);
    const truncated = size > length;
    const bytes = Buffer.alloc(length);
    const count = fs.readSync(file, bytes, 0, length, size - length);
    let buf = bytes.subarray(0, count);
    if (truncated) {
      const newline = buf.indexOf(10);
      if (newline >= 0) {
        buf = buf.subarray(newline + 1);
      }
    }
    return {source: buf.toString('utf8'), truncated};
  } finally { fs.closeSync(file); }
}

function codexIdentity(filename: string, id: string): boolean {
  const file = fs.openSync(filename, 'r');
  try {
    // Modern session_meta may include instructions larger than a single 64 KiB
    // read. Read the complete first record, with an explicit upper bound.
    const parts: Buffer[] = [];
    let offset = 0;
    while (offset < MAX_HISTORY_BYTES) {
      const buffer = Buffer.alloc(Math.min(65536, MAX_HISTORY_BYTES - offset));
      const read = fs.readSync(file, buffer, 0, buffer.length, offset);
      if (!read) break;
      const newline = buffer.subarray(0,read).indexOf(10);
      parts.push(buffer.subarray(0,newline >= 0 ? newline : read));
      offset += read;
      if (newline >= 0) break;
    }
    const first = JSON.parse(Buffer.concat(parts).toString('utf8').replace(/^\uFEFF/, ''));
    const source = first?.payload?.source;
    return first?.type === 'session_meta' && (first.payload?.id === id || first.payload?.session_id === id)
      && !(source && typeof source === 'object' && ('subagent' in source || source.type === 'subagent'));
  } catch { return false; } finally { fs.closeSync(file); }
}

export interface ManualAgentActivitySummary {
  state: 'ready' | 'working' | 'attention' | 'completed' | 'unknown';
  at?: string;
  attentionKind?: 'question' | 'approval' | 'error';
  attentionPreview?: string;
}

export interface ManualAgentUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  totalCostUsd: number | null;
  turnCount: number;
  durationMs: number;
  usageAvailable: boolean;
  lastRecordedAt: string | null;
}

const MAX_USAGE_CACHE_ENTRIES = 512;
const usageSummaryCache = new Map<string, { signature: string; summary: ManualAgentUsageSummary }>();

function setUsageCache(key: string, signature: string, summary: ManualAgentUsageSummary): void {
  if (usageSummaryCache.has(key)) usageSummaryCache.delete(key);
  usageSummaryCache.set(key, { signature, summary });
  while (usageSummaryCache.size > MAX_USAGE_CACHE_ENTRIES) {
    const oldest = usageSummaryCache.keys().next().value;
    if (oldest === undefined) break;
    usageSummaryCache.delete(oldest);
  }
}

function nonNegInt(value: unknown): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value > 1e9 ? value * 1000 : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function formatAttentionPreview(raw: unknown, fallback: string): string {
  const text = typeof raw === 'string' && raw.trim() ? raw : fallback;
  const cleaned = String(redactSensitiveValue(text)).replace(/\s+/g, ' ').trim();
  const resolved = cleaned || fallback;
  return resolved.length > 140 ? `${resolved.slice(0, 137)}...` : resolved;
}

function normalizeManualActivityState(value: unknown): ManualAgentActivitySummary['state'] {
  return value === 'ready' || value === 'working' || value === 'attention' || value === 'completed'
    ? value
    : 'unknown';
}

function findClaudeTranscriptFile(agent: ManualAgent): string | null {
  if (agent.runtimeType !== 'claude_code') return null;
  const root = agent.sharedProfile ? process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') : agent.configDir;
  const projects = path.join(root, 'projects');
  try {
    for (const entry of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const candidate = path.join(projects, entry.name, `${agent.providerSessionId}.jsonl`);
      if (fs.existsSync(candidate) && !fs.lstatSync(candidate).isSymbolicLink()) return candidate;
    }
  } catch (error: any) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return null;
}

function readJsonlBounded(filename: string, maxFullBytes = 16 * 1024 * 1024): string {
  const stat = fs.statSync(filename);
  if (stat.size <= maxFullBytes) return fs.readFileSync(filename, 'utf8');
  return readTail(filename, maxFullBytes).source;
}

export class ManualProviderBridge {
  constructor(private dataDir: string, private antigravityTranscriptRoot?: string) {}
  activity(agent: ManualAgent): { state: string; at?: string } {
    if (agent.runtimeType === 'opencode') {
      try {
        const filename = path.join(this.directory(agent), 'opencode-activity.json');
        if (fs.lstatSync(filename).isSymbolicLink() || fs.statSync(filename).size > 4096) return {state:'unknown'};
        const record = JSON.parse(fs.readFileSync(filename, 'utf8'));
        if (record.sessionId !== this.openCodeHistory(agent).sessionId || !['ready','working','attention','completed'].includes(record.state) || typeof record.at !== 'string' || !Number.isFinite(Date.parse(record.at))) return {state:'unknown'};
        return {state:record.state,at:record.at};
      } catch { return {state:'unknown'}; }
    }
    if (agent.runtimeType === 'antigravity') {
      return new ManualAntigravityBridge(this.dataDir, this.antigravityTranscriptRoot).activity(agent);
    }
    if (!['claude_code', 'codex'].includes(agent.runtimeType)) return { state: 'unknown' };
    const bindings = agent.runtimeType === 'claude_code' ? this.claudeBindings(agent) : this.codexBindings(agent, 'activity');
    const current = bindings.at(-1);
    if (!current) return { state: 'unknown' };
    const states: Record<string, string> = {
      SessionStart: 'ready',
      UserPromptSubmit: 'working',
      PostToolUse: 'working',
      PostToolUseFailure: 'working',
      PermissionRequest: 'attention',
      Stop: 'completed',
      StopFailure: 'completed',
      SessionEnd: 'ready',
    };
    const normalizePath = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
    const currentPath = normalizePath(current.transcriptPath);
    let latest: { state: string; at?: string } = { state: 'unknown' };
    for (const line of readTail(path.join(this.directory(agent), 'bindings.jsonl'), 128 * 1024).source.split('\n')) {
      try {
        const event = JSON.parse(line);
        if (event.sessionId !== current.sessionId || typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at)) || !states[event.event]) continue;
        if (normalizePath(fs.realpathSync(event.transcriptPath)) !== currentPath) continue;
        if (!latest.at || Date.parse(event.at) >= Date.parse(latest.at)) latest = { state: states[event.event], at: event.at };
      } catch { /* Ignore incomplete and foreign hook records. */ }
    }
    return latest;
  }
  recentFileTouches(agent: ManualAgent, sinceMs: number): Array<{ path: string; kind: 'read' | 'write'; at: number }> {
    if (agent.runtimeType === 'antigravity') {
      return new ManualAntigravityBridge(this.dataDir, this.antigravityTranscriptRoot).recentFileTouches(agent, sinceMs);
    }
    const touches: Array<{ path: string; kind: 'read' | 'write'; at: number }> = [];
    const readTools = new Set(['read', 'read_file', 'view_file', 'cat', 'glob', 'grep']);
    if (agent.runtimeType === 'opencode') {
      const filename = path.join(this.directory(agent), 'opencode-file-events.jsonl');
      if (!fs.existsSync(filename)) return [];
      try {
        if (fs.lstatSync(filename).isSymbolicLink()) return [];
        const sessionId = this.openCodeHistory(agent).sessionId;
        for (const line of readTail(filename, 128 * 1024).source.split('\n')) {
          if (!line.trim()) continue;
          try {
            const entry = JSON.parse(line);
            if (sessionId && entry.sessionID !== sessionId) continue;
            const at = Date.parse(entry.at);
            if (!Number.isFinite(at) || at < sinceMs) continue;
            const kind = readTools.has(String(entry.tool || '').toLowerCase()) ? 'read' : 'write';
            for (const p of Array.isArray(entry.paths) ? entry.paths : []) {
              if (typeof p === 'string' && p.trim()) touches.push({ path: p.trim(), kind, at });
            }
          } catch {}
        }
      } catch {}
      return touches;
    }
    if (agent.runtimeType === 'claude_code' || agent.runtimeType === 'codex') {
      const filename = path.join(this.directory(agent), 'tool-events.jsonl');
      if (!fs.existsSync(filename)) return [];
      try {
        if (fs.lstatSync(filename).isSymbolicLink()) return [];
        for (const line of readTail(filename, 128 * 1024).source.split('\n')) {
          if (!line.trim()) continue;
          try {
            const entry = JSON.parse(line);
            const at = Date.parse(entry.at);
            if (!Number.isFinite(at) || at < sinceMs) continue;
            const kind = readTools.has(String(entry.toolName || '').toLowerCase()) ? 'read' : 'write';
            for (const p of Array.isArray(entry.paths) ? entry.paths : []) {
              if (typeof p === 'string' && p.trim()) touches.push({ path: p.trim(), kind, at });
            }
          } catch {}
        }
      } catch {}
      return touches;
    }
    return [];
  }
  private directory(agent: ManualAgent): string { return path.join(this.dataDir, 'manual-sessions', agent.id); }
  private codexRoot(agent: ManualAgent): string { return agent.sharedProfile ? process.env.CODEX_HOME || path.join(os.homedir(), '.codex') : agent.configDir; }
  private hookCommand(agent: ManualAgent): {command: string; commandWindows: string} {
    const directory = this.directory(agent); fs.mkdirSync(directory, {recursive:true, mode:0o700});
    const script = path.join(directory, 'bind-session.cjs'); writeManaged(script, HOOK_SOURCE);
    const args = [process.execPath, script, path.join(directory, 'bindings.jsonl')];
    const command = args.map(value => "'"+value.replaceAll("'", "'\\''")+"'").join(' ');
    const windowsScript = '& '+args.map(value => "'"+value.replaceAll("'", "''")+"'").join(' ');
    return {command, commandWindows:'powershell.exe -NoLogo -NoProfile -EncodedCommand '+Buffer.from(windowsScript, 'utf16le').toString('base64')};
  }
  claudeBindings(agent: ManualAgent): {sessionId: string; transcriptPath: string}[] {
    const filename = path.join(this.directory(agent), 'bindings.jsonl');
    if (!fs.existsSync(filename)) return [];
    const configuredRoot = agent.sharedProfile ? process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') : agent.configDir;
    if (!fs.existsSync(path.join(configuredRoot, 'projects'))) return [];
    const root = fs.realpathSync(path.join(configuredRoot, 'projects'));
    const records = new Map<string, {sessionId: string; transcriptPath: string}>();
    for (const line of readTail(filename, 128 * 1024).source.split('\n')) {
      try {
        const binding = JSON.parse(line);
        if (typeof binding.sessionId !== 'string' || !/^[a-f0-9-]{36}$/i.test(binding.sessionId) || typeof binding.transcriptPath !== 'string') continue;
        const actual = fs.realpathSync(binding.transcriptPath);
        const relative = path.relative(root, actual);
        if (relative.startsWith('..') || path.isAbsolute(relative) || path.basename(actual) !== `${binding.sessionId}.jsonl` || relative.split(path.sep).includes('subagents')) continue;
        records.delete(binding.sessionId); records.set(binding.sessionId, {sessionId:binding.sessionId, transcriptPath:actual});
      } catch { /* Never guess a history path from a malformed hook. */ }
    }
    return [...records.values()];
  }
  prepareClaude(agent: ManualAgent, hasInitialTranscript: boolean): string[] {
    const command = this.hookCommand(agent);
    const hooks = Object.fromEntries(['SessionStart','UserPromptSubmit','Stop','PermissionRequest','PreToolUse','PostToolUse','PostToolUseFailure','StopFailure','SessionEnd'].map(event => [event, [{hooks:[{type:'command', command:process.platform === 'win32' ? command.commandWindows : command.command, timeout:12}]}]]));
    const bound = this.claudeBindings(agent).at(-1);
    // A file avoids Windows .cmd/PowerShell stripping embedded JSON quotation marks.
    // Content-addressed files are immutable; an existing unmanaged file is never overwritten.
    const settings = JSON.stringify({hooks});
    const settingsFile = path.join(this.directory(agent), `claude-settings-${createHash('sha256').update(settings).digest('hex').slice(0,16)}.json`);
    writeManaged(settingsFile, settings);
    return ['--model', agent.model, ...(bound || hasInitialTranscript ? ['--resume', bound?.sessionId || agent.providerSessionId] : ['--session-id', agent.providerSessionId]), '--settings', settingsFile, ...(agent.reasoning ? ['--effort', agent.reasoning] : [])];
  }
  private codexBindings(agent: ManualAgent, order: 'session' | 'activity' = 'session'): {sessionId: string; transcriptPath: string}[] {
    const filename = path.join(this.directory(agent), 'bindings.jsonl');
    if (!fs.existsSync(filename)) return [];
    const records = new Map<string, {sessionId: string; transcriptPath: string}>();
    let root: string;
    try {
      root = fs.realpathSync(this.codexRoot(agent));
    } catch (error: any) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    for (const line of readTail(filename, 128 * 1024).source.split('\n')) {
      try {
        const binding = JSON.parse(line);
        if (typeof binding.sessionId !== 'string' || typeof binding.transcriptPath !== 'string' || !binding.transcriptPath.endsWith('.jsonl')) continue;
        const actual = fs.realpathSync(binding.transcriptPath);
        const relative = path.relative(root, actual);
        if (relative.startsWith('..') || path.isAbsolute(relative) || !codexIdentity(actual, binding.sessionId)) continue;
        // Chat history keeps first-observed session order, but resume/activity
        // must follow the last valid binding when the user returns to an older thread.
        if (order === 'activity') records.delete(binding.sessionId);
        records.set(binding.sessionId, {sessionId: binding.sessionId, transcriptPath: actual});
      } catch { /* Partial/invalid/foreign bindings are never attributed. */ }
    }
    return [...records.values()];
  }
  prepareCodex(agent: ManualAgent, managed = false): string[] {
    const root = this.codexRoot(agent); fs.mkdirSync(root, {recursive:true, mode:0o700});
    const {command, commandWindows} = this.hookCommand(agent);
    const profile = `atris-manual-${agent.id}`;
    // Profile layers add hooks alongside existing hooks; neither user config nor credentials are copied.
    const profilePath = path.resolve(root, `${profile}.config.toml`);
    writeManaged(profilePath, codexManualProfile(profilePath, fs.realpathSync.native(agent.cwd), command, commandWindows));
    const bound = this.codexBindings(agent, 'activity').at(-1);
    // Remote resume rejects TUI-side permission flags. The owning server and
    // confirmed thread request supply the selected policy for managed sessions.
    return [...(bound ? ['resume', bound.sessionId] : []), '--profile', profile, '--model', agent.model, ...(agent.reasoning ? ['-c', `model_reasoning_effort=${JSON.stringify(agent.reasoning)}`] : []), ...(managed ? [] : codexPermissionArgs(agent.codexPermissionMode || 'ask-for-approval'))];
  }
  bindCodexRuntime(agent: ManualAgent, sessionId: string, transcriptPath: string): void {
    try {
      const actual = fs.realpathSync(transcriptPath);
      const relative = path.relative(fs.realpathSync(this.codexRoot(agent)), actual);
      if (relative.startsWith('..') || path.isAbsolute(relative) || !codexIdentity(actual, sessionId)) return;
      const latest = this.codexBindings(agent, 'activity').at(-1);
      const samePath = latest && (process.platform === 'win32'
        ? latest.transcriptPath.toLowerCase() === actual.toLowerCase()
        : latest.transcriptPath === actual);
      if (latest && latest.sessionId === sessionId && samePath) return;
      const directory = this.directory(agent); fs.mkdirSync(directory, {recursive:true, mode:0o700});
      fs.appendFileSync(path.join(directory, 'bindings.jsonl'), JSON.stringify({sessionId, transcriptPath:actual, event:'Bind', at:new Date().toISOString()})+'\n', {mode:0o600});
    } catch { /* The rollout may not exist until the first completed turn; retry on the next event. */ }
  }
  prepareOpenCode(agent: ManualAgent, version?: string): {args: string[]; env: Record<string,string>} {
    const major = Number(String(version || '').match(/(\d+)/)?.[1] || 1);
    const directory = this.directory(agent); fs.mkdirSync(directory, {recursive:true, mode:0o700});
    fs.rmSync(path.join(directory, 'opencode-activity.json'), {force:true});
    // A new TUI starts in normal mode. Never display a previous process's mode as active.
    fs.rmSync(path.join(directory, 'opencode-auto-mode.json'), {force:true});
    fs.rmSync(path.join(directory, 'opencode-auto-request.json'), {force:true});
    this.updateOpenCodeRoute(agent);
    const plugin = path.join(directory, `manual-plugin-${createHash('sha256').update(OPENCODE_SOURCE).digest('hex').slice(0,16)}.mjs`); writeManaged(plugin, OPENCODE_SOURCE);
    const tuiPlugin = path.join(directory, `manual-tui-${createHash('sha256').update(MANUAL_OPENCODE_TUI).digest('hex').slice(0,16)}.mjs`); writeManaged(tuiPlugin, MANUAL_OPENCODE_TUI);
    const tuiConfig = path.join(directory, 'tui.json');
    writeManaged(tuiConfig, '// AtrisAgent managed manual session bridge v1\n'+JSON.stringify({$schema:'https://opencode.ai/tui.json',plugin:[[pathToFileURL(tuiPlugin).href,{model:agent.model}]]}));
    const history = this.openCodeHistory(agent);
    // OpenCode v2 removed top-level `--model` on the TUI command; the TUI plugin applies `opencode-route.json`.
    const args = [...(history.sessionId ? ['--session', history.sessionId] : []), ...(major >= 2 ? [] : ['--model', agent.model])];
    // Merge inherited configuration inside the native launcher. Never send its possibly-secret contents to the UI.
    return {args, env: {ATRIS_MANUAL_OPENCODE_PLUGIN: pathToFileURL(plugin).href, ATRIS_MANUAL_OPENCODE_TUI_CONFIG:tuiConfig, XDG_STATE_HOME:path.join(directory,'state')}};
  }
  updateOpenCodeRoute(agent: ManualAgent): void {
    if (agent.runtimeType !== 'opencode' || !/^[^/]+\/.+$/.test(agent.model)) throw new Error('Invalid OpenCode model route.');
    const filename = path.join(this.directory(agent), 'opencode-route.json');
    fs.mkdirSync(path.dirname(filename), {recursive:true, mode:0o700});
    for (const target of [filename, filename+'.tmp']) {
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error('Manual route path must not be a symbolic link.');
    }
    fs.writeFileSync(filename+'.tmp', JSON.stringify({id:randomUUID(), model:agent.model, reasoning:agent.reasoning || null}), {mode:0o600});
    fs.renameSync(filename+'.tmp', filename);
  }
  autoApprove(agent: ManualAgent): {available: boolean; enabled: boolean; error?: string} {
    if (agent.runtimeType !== 'opencode') return {available:false, enabled:false};
    try {
      const filename = path.join(this.directory(agent), 'opencode-auto-mode.json');
      if (fs.statSync(filename).size > 4096) return {available:false, enabled:false};
      const record = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (record.version !== 4 || typeof record.enabled !== 'boolean' || typeof record.at !== 'number' || Date.now()-record.at > 10000) return {available:false, enabled:false};
      return {available:true, enabled:record.enabled, ...(typeof record.error === 'string' ? {error:record.error} : {})};
    } catch { return {available:false, enabled:false}; }
  }
  openCodeRouteStatus(agent: ManualAgent): {pending: boolean; error?: string} | undefined {
    if (agent.runtimeType !== 'opencode') return undefined;
    try {
      const root = this.directory(agent);
      const route = JSON.parse(fs.readFileSync(path.join(root,'opencode-route.json'),'utf8'));
      const state = JSON.parse(fs.readFileSync(path.join(root,'opencode-route-state.json'),'utf8'));
      if (state.id !== route.id) return {pending:true};
      return {pending:state.applied !== true,...(typeof state.error === 'string' ? {error:state.error} : {})};
    } catch { return {pending:true}; }
  }
  setAutoApprove(agent: ManualAgent, enabled: unknown): void {
    if (agent.runtimeType !== 'opencode' || typeof enabled !== 'boolean') throw Object.assign(new Error('Invalid OpenCode permission mode.'), {status:400});
    if (!this.autoApprove(agent).available) throw Object.assign(new Error('Open this OpenCode agent before changing permissions.'), {status:409});
    const nextEnabled = enabled === true;
    const filename = path.join(this.directory(agent), 'opencode-auto-request.json');
    try {
      fs.writeFileSync(filename, JSON.stringify({id:randomUUID(),enabled:nextEnabled,at:Date.now()}), {flag:'wx',mode:0o600});
    } catch (error: any) {
      if (error?.code === 'EEXIST') throw Object.assign(new Error('Permission mode is already changing.'), {status:409});
      throw error;
    }
  }
  private openCodeHistory(agent: ManualAgent): {sessionId: string | null; messages: ManualMessage[]} {
    const filename = path.join(this.directory(agent), 'opencode-history.json');
    if (!fs.existsSync(filename)) return {sessionId:null, messages:[]};
    if (fs.statSync(filename).size > 16 * 1024 * 1024) throw new Error('OpenCode history exceeded the supported size. Continue in Code.');
    const record = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (typeof record.sessionId !== 'string' || !/^ses_[a-zA-Z0-9_-]+$/.test(record.sessionId)) return {sessionId:null,messages:[]};
    return {sessionId: record.sessionId, messages: Array.isArray(record.messages) ? record.messages.filter((m: any) => typeof m.id === 'string' && typeof m.text === 'string' && ['user','assistant','tool'].includes(m.role)) : []};
  }
  pendingQuestions(agent: ManualAgent): ManualQuestion[] {
    if (agent.runtimeType === 'antigravity') {
      return new ManualAntigravityBridge(this.dataDir, this.antigravityTranscriptRoot).pendingQuestions(agent);
    }
    if (agent.runtimeType !== 'opencode') return [];
    const sessionId = this.openCodeHistory(agent).sessionId;
    if (!sessionId) return [];
    const filename = path.join(this.directory(agent), 'opencode-questions.json');
    try {
      if (fs.statSync(filename).size > 65536) return [];
      const records = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (!Array.isArray(records)) return [];
      let failure: any;
      try {
        const errorFile = path.join(this.directory(agent), 'opencode-question-error.json');
        const {source, truncated} = readTail(errorFile, 4096);
        if (!truncated) failure = JSON.parse(source);
      } catch {}
      return records.filter((record: any) => record.sessionID === sessionId && typeof record.id === 'string' && Array.isArray(record.questions))
        .map((record: any) => ({id:record.id, questions:record.questions.filter((question: any) => typeof question.question === 'string' && Array.isArray(question.options)).map((question: any) => ({header:String(question.header || ''), question:question.question, options:question.options.filter((option: any) => typeof option.label === 'string').map((option: any) => ({label:option.label, description:typeof option.description === 'string' ? option.description : undefined})), multiple:Boolean(question.multiple), custom:question.custom !== false})), ...(failure?.id === record.id && failure.sessionID === sessionId && typeof failure.error === 'string' ? {deliveryError:failure.error} : {})}));
    } catch { return []; }
  }
  replyQuestion(agent: ManualAgent, id: string, answers: string[][]): void {
    if (agent.runtimeType !== 'opencode') throw Object.assign(new Error('Answer this provider in Code.'), {status:400});
    const question = this.pendingQuestions(agent).find(record => record.id === id);
    if (!question) throw Object.assign(new Error('This question is no longer pending.'), {status:409});
    if (!Array.isArray(answers) || answers.length !== question.questions.length || answers.some((answer, index) => !Array.isArray(answer) || !answer.length || (!question.questions[index].multiple && answer.length !== 1) || answer.some(value => typeof value !== 'string' || !value.trim() || value.length > 2000 || (!question.questions[index].custom && !question.questions[index].options.some(option => option.label === value))))) throw Object.assign(new Error('Select an answer for each question.'), {status:400});
    const filename = path.join(this.directory(agent), 'opencode-question-reply.json');
    try {
      fs.writeFileSync(filename, JSON.stringify({id:question.id, sessionID:this.openCodeHistory(agent).sessionId, answers}), {flag:'wx', mode:0o600});
    } catch (error: any) {
      if (error?.code === 'EEXIST') throw Object.assign(new Error('An answer is already being delivered.'), {status:409});
      throw error;
    }
    fs.rmSync(path.join(this.directory(agent), 'opencode-question-error.json'), {force:true});
  }
  read(agent: ManualAgent): {messages: ManualMessage[]; truncated: boolean; bound: boolean; loading?: boolean} {
    if (agent.runtimeType === 'opencode') {
      const history = this.openCodeHistory(agent); return {messages:history.messages, truncated:history.messages.length >= 2000, bound:Boolean(history.sessionId)};
    }
    const bindings = this.codexBindings(agent);
    let truncated = bindings.length > 8;
    let loading = false;
    const messages = bindings.slice(-8).flatMap(binding => {
      const history = readCodexManualHistory(binding.transcriptPath, binding.sessionId, this.directory(agent));
      truncated ||= history.truncated; loading ||= Boolean(history.loading);
      return history.messages;
    });
    return {messages, truncated, bound:bindings.length > 0, loading};
  }

  agentActivitySummary(
    agent: ManualAgent,
    overrideActivity?: { state: string; at?: string },
  ): ManualAgentActivitySummary {
    const raw = overrideActivity ?? this.activity(agent);
    const state = normalizeManualActivityState(raw?.state);
    const at = typeof raw?.at === 'string' ? raw.at : undefined;
    if (state !== 'attention') {
      return { state, ...(at ? { at } : {}) };
    }

    if (agent.runtimeType === 'antigravity') {
      let questionText: string | undefined;
      try {
        const readResult = new ManualAntigravityBridge(this.dataDir, this.antigravityTranscriptRoot).read(agent);
        questionText = readResult.questions[0]?.questions?.[0]?.question;
      } catch {
        // Best effort preview extraction.
      }
      return {
        state,
        ...(at ? { at } : {}),
        attentionKind: 'question',
        attentionPreview: formatAttentionPreview(questionText, 'Waiting for your response'),
      };
    }

    if (agent.runtimeType === 'opencode') {
      const questions = this.pendingQuestions(agent);
      const questionText = questions[0]?.questions?.[0]?.question;
      if (questionText) {
        return {
          state,
          ...(at ? { at } : {}),
          attentionKind: 'question',
          attentionPreview: formatAttentionPreview(questionText, 'Waiting for your answer'),
        };
      }
      let toolName: string | undefined;
      try {
        const history = this.openCodeHistory(agent);
        const lastTool = [...history.messages].reverse().find((msg) => msg.role === 'tool' && msg.toolName);
        if (lastTool?.toolName) toolName = `Permission requested: ${lastTool.toolName}`;
      } catch {
        // Ignore history parse errors for preview.
      }
      return {
        state,
        ...(at ? { at } : {}),
        attentionKind: 'approval',
        attentionPreview: formatAttentionPreview(toolName, 'Permission requested in OpenCode'),
      };
    }

    if (agent.runtimeType === 'codex') {
      let preview: string | undefined;
      let attentionKind: 'question' | 'approval' = 'approval';
      try {
        const { messages } = this.read(agent);
        const recent = [...messages].reverse();
        const qMsg = recent.find((msg) => msg.question?.questions?.[0]?.question);
        if (qMsg?.question?.questions?.[0]?.question) {
          preview = qMsg.question.questions[0].question;
          attentionKind = 'question';
        } else {
          const toolMsg = recent.find((msg) => msg.role === 'tool' && msg.toolName);
          if (toolMsg?.toolName) {
            preview = `Approval requested: ${toolMsg.toolName}`;
          }
        }
      } catch {
        // Best effort preview extraction.
      }
      return {
        state,
        ...(at ? { at } : {}),
        attentionKind,
        attentionPreview: formatAttentionPreview(preview, 'Approval required in Codex'),
      };
    }

    if (agent.runtimeType === 'claude_code') {
      let preview: string | undefined;
      let attentionKind: 'question' | 'approval' = 'approval';
      try {
        const bindings = this.claudeBindings(agent);
        const target = bindings.at(-1) || (() => {
          const file = findClaudeTranscriptFile(agent);
          return file ? { sessionId: agent.providerSessionId, transcriptPath: file } : undefined;
        })();
        if (target && fs.existsSync(target.transcriptPath)) {
          const tail = readTail(target.transcriptPath, 128 * 1024).source;
          const lines = tail.split('\n').reverse();
          const completedToolUseIds = new Set<string>();
          for (const line of lines) {
            if (!line.trim()) continue;
            let item: any;
            try { item = JSON.parse(line); } catch { continue; }
            if (item.sessionId !== target.sessionId || item.isSidechain) continue;
            const content = item.message?.content;
            if (!Array.isArray(content)) continue;
            for (const block of [...content].reverse()) {
              if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id) {
                completedToolUseIds.add(block.tool_use_id);
                continue;
              }
              if (block?.type === 'tool_use') {
                if (typeof block.id === 'string' && completedToolUseIds.has(block.id)) continue;
                if (block.name === 'AskUserQuestion' && Array.isArray(block.input?.questions) && typeof block.input.questions[0]?.question === 'string') {
                  preview = block.input.questions[0].question;
                  attentionKind = 'question';
                } else if (typeof block.name === 'string' && block.name.trim()) {
                  preview = `Permission requested: ${block.name}`;
                  attentionKind = 'approval';
                }
                break;
              }
            }
            if (preview) break;
          }
        }
      } catch {
        // Best effort preview extraction.
      }
      return {
        state,
        ...(at ? { at } : {}),
        attentionKind,
        attentionPreview: formatAttentionPreview(preview, 'Permission requested in Claude Code'),
      };
    }

    return {
      state,
      ...(at ? { at } : {}),
      attentionKind: 'approval',
      attentionPreview: 'Needs attention',
    };
  }

  boundSessionIds(agent: ManualAgent): string[] {
    const ids = new Set<string>();
    if (agent.providerSessionId) ids.add(agent.providerSessionId);
    try {
      if (agent.runtimeType === 'codex') {
        for (const b of this.codexBindings(agent)) {
          if (b.sessionId) ids.add(b.sessionId);
        }
      } else if (agent.runtimeType === 'claude_code') {
        for (const b of this.claudeBindings(agent)) {
          if (b.sessionId) ids.add(b.sessionId);
        }
      } else if (agent.runtimeType === 'opencode') {
        const sid = this.openCodeHistory(agent).sessionId;
        if (sid) ids.add(sid);
      } else if (agent.runtimeType === 'antigravity') {
        const sid = new ManualAntigravityBridge(this.dataDir, this.antigravityTranscriptRoot).boundSessionId(agent);
        if (sid) ids.add(sid);
      }
    } catch {
      // Best-effort bound session ID discovery.
    }
    return [...ids];
  }

  agentUsageSummary(agent: ManualAgent): ManualAgentUsageSummary {
    const empty: ManualAgentUsageSummary = {
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      totalCostUsd: null,
      turnCount: 0,
      durationMs: 0,
      usageAvailable: false,
      lastRecordedAt: null,
    };

    try {
      if (agent.runtimeType === 'claude_code') {
        const bindings = this.claudeBindings(agent);
        const targets = bindings.length
          ? bindings
          : (() => {
              const file = findClaudeTranscriptFile(agent);
              return file ? [{ sessionId: agent.providerSessionId, transcriptPath: file }] : [];
            })();
        if (!targets.length) return empty;

        const fileSignatures: string[] = [];
        const filesToRead = new Map<string, { sessionIds: Set<string>; mtimeMs: number }>();
        for (const target of targets) {
          try {
            const stat = fs.statSync(target.transcriptPath);
            if (!stat.isFile()) continue;
            fileSignatures.push(`${target.transcriptPath}:${stat.mtimeMs}:${stat.size}:${target.sessionId}`);
            let entry = filesToRead.get(target.transcriptPath);
            if (!entry) {
              entry = { sessionIds: new Set(), mtimeMs: stat.mtimeMs };
              filesToRead.set(target.transcriptPath, entry);
            }
            entry.sessionIds.add(target.sessionId);
          } catch {
            // Skip missing transcript.
          }
        }
        if (!filesToRead.size) return empty;

        const cacheKey = `claude:${agent.id}`;
        const signature = fileSignatures.sort().join('|');
        const cached = usageSummaryCache.get(cacheKey);
        if (cached && cached.signature === signature) return cached.summary;

        let inputTokens = 0;
        let outputTokens = 0;
        let cachedTokens = 0;
        let costSum = 0;
        let hasCost = false;
        let hasUsage = false;
        let turnCount = 0;
        let minTs: number | null = null;
        let maxTs: number | null = null;
        let latestFileMtime = 0;

        for (const [transcriptPath, info] of filesToRead.entries()) {
          latestFileMtime = Math.max(latestFileMtime, info.mtimeMs);
          const source = readJsonlBounded(transcriptPath);
          const deduped = new Map<string, any>();
          let anonSeq = 0;
          for (const line of source.split('\n')) {
            if (!line.trim()) continue;
            let item: any;
            try { item = JSON.parse(line); } catch { continue; }
            if (!info.sessionIds.has(item.sessionId) || item.isSidechain) continue;
            const ts = parseTimestampMs(item.timestamp);
            if (ts !== null) {
              minTs = minTs === null ? ts : Math.min(minTs, ts);
              maxTs = maxTs === null ? ts : Math.max(maxTs, ts);
            }
            if (item.type !== 'assistant' && !item.message?.usage) continue;
            const dedupeId = String(item.message?.id || item.uuid || `anon:${++anonSeq}`);
            deduped.set(dedupeId, item);
          }
          for (const item of deduped.values()) {
            turnCount += 1;
            const usage = item.message?.usage || item.usage;
            if (usage && typeof usage === 'object') {
              inputTokens += nonNegInt(usage.input_tokens);
              cachedTokens += nonNegInt(usage.cache_read_input_tokens) + nonNegInt(usage.cache_creation_input_tokens);
              outputTokens += nonNegInt(usage.output_tokens);
              hasUsage = true;
            }
            if (typeof item.costUSD === 'number' && Number.isFinite(item.costUSD) && item.costUSD >= 0) {
              costSum += item.costUSD;
              hasCost = true;
            }
          }
        }

        const summary: ManualAgentUsageSummary = {
          inputTokens,
          outputTokens,
          cachedTokens,
          reasoningTokens: 0,
          totalCostUsd: hasCost ? costSum : null,
          turnCount,
          durationMs: minTs !== null && maxTs !== null ? Math.max(0, maxTs - minTs) : 0,
          usageAvailable: hasUsage && (inputTokens > 0 || outputTokens > 0 || cachedTokens > 0),
          lastRecordedAt: maxTs !== null
            ? new Date(maxTs).toISOString()
            : latestFileMtime > 0
              ? new Date(latestFileMtime).toISOString()
              : null,
        };
        setUsageCache(cacheKey, signature, summary);
        return summary;
      }

      if (agent.runtimeType === 'codex') {
        const bindings = this.codexBindings(agent);
        const uniqueFiles = new Map<string, fs.Stats>();
        const signatures: string[] = [];
        for (const binding of bindings) {
          if (uniqueFiles.has(binding.transcriptPath)) continue;
          try {
            const stat = fs.statSync(binding.transcriptPath);
            if (!stat.isFile()) continue;
            uniqueFiles.set(binding.transcriptPath, stat);
            signatures.push(`${binding.transcriptPath}:${stat.mtimeMs}:${stat.size}`);
          } catch {
            // Skip missing rollout.
          }
        }

        let sqliteThreadFallback: { tokensUsed: number; createdAt: number | null; updatedAt: number | null } | null = null;
        if (!uniqueFiles.size && agent.providerSessionId) {
          const codexRoots = [this.codexRoot(agent)];
          if (agent.sharedProfile) {
            const defaultCodex = path.join(os.homedir(), '.codex');
            if (!codexRoots.includes(defaultCodex)) codexRoots.push(defaultCodex);
          }
          for (const root of codexRoots) {
            const stateDbPath = path.join(root, 'state_5.sqlite');
            try {
              const dbStat = fs.lstatSync(stateDbPath);
              if (dbStat.isFile() && !dbStat.isSymbolicLink()) {
                let db: Database.Database | undefined;
                try {
                  db = new Database(stateDbPath, { readonly: true, fileMustExist: true });
                  const cols = new Set(
                    (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name?: string }>)
                      .map((c) => c.name)
                      .filter((n): n is string => Boolean(n)),
                  );
                  if (cols.has('id')) {
                    const selectCols = ['rollout_path', 'tokens_used', 'created_at', 'updated_at'].filter((c) => cols.has(c));
                    const row = db
                      .prepare(`SELECT ${selectCols.join(', ')} FROM threads WHERE id = ? LIMIT 1`)
                      .get(agent.providerSessionId) as Record<string, any> | undefined;
                    if (row) {
                      const rolloutPath = typeof row.rollout_path === 'string' && row.rollout_path.trim()
                        ? row.rollout_path.trim()
                        : undefined;
                      if (rolloutPath) {
                        try {
                          const rStat = fs.lstatSync(rolloutPath);
                          if (rStat.isFile() && !rStat.isSymbolicLink()) {
                            uniqueFiles.set(rolloutPath, rStat);
                            signatures.push(`${rolloutPath}:${rStat.mtimeMs}:${rStat.size}`);
                          }
                        } catch {
                          // Rollout path missing on disk; keep SQLite fallback.
                        }
                      }
                      if (!uniqueFiles.size) {
                        sqliteThreadFallback = {
                          tokensUsed: nonNegInt(row.tokens_used),
                          createdAt: parseTimestampMs(row.created_at),
                          updatedAt: parseTimestampMs(row.updated_at),
                        };
                      }
                      break;
                    }
                  }
                } catch {
                  // Ignore unreadable state_5.sqlite.
                } finally {
                  try { db?.close(); } catch {}
                }
              }
            } catch {
              // state_5.sqlite does not exist.
            }

            if (!uniqueFiles.size && !sqliteThreadFallback) {
              const sessionsDir = path.join(root, 'sessions');
              const foundRollout = findCodexRolloutBySessionId(sessionsDir, agent.providerSessionId);
              if (foundRollout) {
                try {
                  const rStat = fs.lstatSync(foundRollout);
                  if (rStat.isFile() && !rStat.isSymbolicLink()) {
                    uniqueFiles.set(foundRollout, rStat);
                    signatures.push(`${foundRollout}:${rStat.mtimeMs}:${rStat.size}`);
                  }
                } catch {
                  // Ignore missing file.
                }
              }
            }
            if (uniqueFiles.size || sqliteThreadFallback) break;
          }
        }

        if (!uniqueFiles.size) {
          if (sqliteThreadFallback && sqliteThreadFallback.tokensUsed > 0) {
            const { tokensUsed, createdAt, updatedAt } = sqliteThreadFallback;
            const durationMs = createdAt !== null && updatedAt !== null ? Math.max(0, updatedAt - createdAt) : 0;
            const lastTs = updatedAt ?? createdAt;
            return {
              inputTokens: tokensUsed,
              outputTokens: 0,
              cachedTokens: 0,
              reasoningTokens: 0,
              totalCostUsd: null,
              turnCount: 1,
              durationMs,
              usageAvailable: true,
              lastRecordedAt: lastTs !== null ? new Date(lastTs).toISOString() : null,
            };
          }
          return empty;
        }

        const cacheKey = `codex:${agent.id}`;
        const signature = signatures.sort().join('|');
        const cached = usageSummaryCache.get(cacheKey);
        if (cached && cached.signature === signature) return cached.summary;

        let inputTokens = 0;
        let outputTokens = 0;
        let cachedTokens = 0;
        let reasoningTokens = 0;
        let turnCount = 0;
        let hasTokenUsage = false;
        let minTs: number | null = null;
        let maxTs: number | null = null;
        let latestFileMtime = 0;

        for (const [rolloutPath, stat] of uniqueFiles.entries()) {
          latestFileMtime = Math.max(latestFileMtime, stat.mtimeMs);
          const source = readJsonlBounded(rolloutPath);
          let latestUsage: Record<string, unknown> | null = null;
          let taskCompletes = 0;
          let assistantMsgs = 0;
          for (const line of source.split('\n')) {
            if (!line.trim()) continue;
            let record: any;
            try { record = JSON.parse(line); } catch { continue; }
            const ts = parseTimestampMs(record.timestamp);
            if (ts !== null) {
              minTs = minTs === null ? ts : Math.min(minTs, ts);
              maxTs = maxTs === null ? ts : Math.max(maxTs, ts);
            }
            if (record.type === 'event_msg' && record.payload && typeof record.payload === 'object') {
              if (record.payload.type === 'token_count' && record.payload.info?.total_token_usage) {
                latestUsage = record.payload.info.total_token_usage as Record<string, unknown>;
              } else if (record.payload.type === 'task_complete') {
                taskCompletes += 1;
              } else if (
                record.payload.type === 'agent_message'
                || (record.payload.type === 'item_completed' && record.payload.item?.type === 'AgentMessage')
              ) {
                assistantMsgs += 1;
              }
            } else if (
              record.type === 'response_item'
              && record.payload?.type === 'message'
              && record.payload?.role === 'assistant'
            ) {
              assistantMsgs += 1;
            }
          }
          if (latestUsage) {
            hasTokenUsage = true;
            inputTokens += nonNegInt(latestUsage.input_tokens);
            cachedTokens += nonNegInt(latestUsage.cached_input_tokens);
            outputTokens += nonNegInt(latestUsage.output_tokens);
            reasoningTokens += nonNegInt(latestUsage.reasoning_output_tokens);
          }
          turnCount += taskCompletes > 0 ? taskCompletes : assistantMsgs > 0 ? assistantMsgs : latestUsage ? 1 : 0;
        }

        const summary: ManualAgentUsageSummary = {
          inputTokens,
          outputTokens,
          cachedTokens,
          reasoningTokens,
          totalCostUsd: null,
          turnCount,
          durationMs: minTs !== null && maxTs !== null ? Math.max(0, maxTs - minTs) : 0,
          usageAvailable: hasTokenUsage && (inputTokens > 0 || outputTokens > 0 || cachedTokens > 0 || reasoningTokens > 0),
          lastRecordedAt: maxTs !== null
            ? new Date(maxTs).toISOString()
            : latestFileMtime > 0
              ? new Date(latestFileMtime).toISOString()
              : null,
        };
        setUsageCache(cacheKey, signature, summary);
        return summary;
      }

      if (agent.runtimeType === 'opencode') {
        const history = this.openCodeHistory(agent);
        const sessionId = history.sessionId || agent.providerSessionId;
        if (!sessionId) return empty;

        const sqliteUsage = readOpenCodeSessionUsage(sessionId, {
          configDir: agent.configDir,
          sharedProfile: agent.sharedProfile,
        });
        if (sqliteUsage && (sqliteUsage.usageAvailable || sqliteUsage.turnCount > 0)) {
          return {
            inputTokens: sqliteUsage.inputTokens,
            outputTokens: sqliteUsage.outputTokens,
            cachedTokens: sqliteUsage.cachedTokens,
            reasoningTokens: sqliteUsage.reasoningTokens,
            totalCostUsd: sqliteUsage.totalCostUsd,
            turnCount: sqliteUsage.turnCount,
            durationMs: sqliteUsage.durationMs,
            usageAvailable: sqliteUsage.usageAvailable,
            lastRecordedAt: sqliteUsage.lastRecordedAt,
          };
        }

        const candidates = [
          ...(!agent.sharedProfile && agent.configDir
            ? [
                path.join(agent.configDir, 'data', 'opencode', 'storage', 'message', sessionId),
                path.join(agent.configDir, 'opencode', 'storage', 'message', sessionId),
              ]
            : []),
          path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode', 'storage', 'message', sessionId),
        ];
        const msgDir = candidates.find((candidate) => {
          try {
            const stat = fs.lstatSync(candidate);
            return stat.isDirectory() && !stat.isSymbolicLink();
          } catch {
            return false;
          }
        });

        if (msgDir) {
          const entries = fs.readdirSync(msgDir, { withFileTypes: true })
            .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.json'))
            .slice(0, 2000);
          const fileStats: Array<{ file: string; mtimeMs: number; size: number }> = [];
          for (const entry of entries) {
            const file = path.join(msgDir, entry.name);
            try {
              const stat = fs.statSync(file);
              fileStats.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
            } catch {
              // Ignore disappearing temp files.
            }
          }
          if (fileStats.length) {
            const cacheKey = `opencode:${agent.id}:${sessionId}`;
            const signature = fileStats.map((f) => `${f.file}:${f.mtimeMs}:${f.size}`).sort().join('|');
            const cached = usageSummaryCache.get(cacheKey);
            if (cached && cached.signature === signature) return cached.summary;

            let inputTokens = 0;
            let outputTokens = 0;
            let cachedTokens = 0;
            let reasoningTokens = 0;
            let costSum = 0;
            let hasCost = false;
            let hasTokens = false;
            let turnCount = 0;
            let minTs: number | null = null;
            let maxTs: number | null = null;
            let latestMtime = 0;

            for (const { file, mtimeMs } of fileStats) {
              latestMtime = Math.max(latestMtime, mtimeMs);
              let msg: any;
              try { msg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
              const created = parseTimestampMs(msg.time?.created ?? msg.createdAt);
              const completed = parseTimestampMs(msg.time?.completed ?? msg.completedAt);
              for (const ts of [created, completed]) {
                if (ts !== null) {
                  minTs = minTs === null ? ts : Math.min(minTs, ts);
                  maxTs = maxTs === null ? ts : Math.max(maxTs, ts);
                }
              }
              if (msg.role === 'assistant' || (msg.tokens && typeof msg.tokens === 'object')) {
                turnCount += 1;
                if (msg.tokens && typeof msg.tokens === 'object') {
                  inputTokens += nonNegInt(msg.tokens.input);
                  outputTokens += nonNegInt(msg.tokens.output);
                  reasoningTokens += nonNegInt(msg.tokens.reasoning);
                  cachedTokens += nonNegInt(msg.tokens.cache?.read) + nonNegInt(msg.tokens.cache?.write);
                  hasTokens = true;
                }
                if (typeof msg.cost === 'number' && Number.isFinite(msg.cost) && msg.cost >= 0) {
                  costSum += msg.cost;
                  hasCost = true;
                }
              }
            }

            const summary: ManualAgentUsageSummary = {
              inputTokens,
              outputTokens,
              cachedTokens,
              reasoningTokens,
              totalCostUsd: hasCost ? costSum : null,
              turnCount,
              durationMs: minTs !== null && maxTs !== null ? Math.max(0, maxTs - minTs) : 0,
              usageAvailable: hasTokens && (inputTokens > 0 || outputTokens > 0 || cachedTokens > 0 || reasoningTokens > 0),
              lastRecordedAt: maxTs !== null
                ? new Date(maxTs).toISOString()
                : latestMtime > 0
                  ? new Date(latestMtime).toISOString()
                  : null,
            };
            setUsageCache(cacheKey, signature, summary);
            return summary;
          }
        }

        const assistantTurns = history.messages.filter((msg) => msg.role === 'assistant').length;
        const act = this.activity(agent);
        let fallbackAt = act.at || null;
        if (!fallbackAt) {
          try {
            const histPath = path.join(this.directory(agent), 'opencode-history.json');
            fallbackAt = fs.statSync(histPath).mtime.toISOString();
          } catch {
            // No history file.
          }
        }
        return {
          ...empty,
          turnCount: assistantTurns,
          lastRecordedAt: fallbackAt,
        };
      }

      if (agent.runtimeType === 'antigravity') {
        const agBridge = new ManualAntigravityBridge(this.dataDir, this.antigravityTranscriptRoot);
        const agSummary = agBridge.usageSummary(agent);
        return {
          ...agSummary,
          totalCostUsd: null,
        };
      }

      return empty;
    } catch {
      return empty;
    }
  }
}

function findCodexRolloutBySessionId(sessionsDir: string, sessionId: string): string | undefined {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(sessionsDir);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }

  const candidates: Array<{ file: string; mtimeMs: number; nameMatch: boolean }> = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || candidates.length >= 200) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (candidates.length >= 200) break;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = fs.statSync(full);
          candidates.push({
            file: full,
            mtimeMs: stat.mtimeMs,
            nameMatch: entry.name.includes(sessionId),
          });
        } catch {
          // Ignore disappearing files.
        }
      }
    }
  };
  walk(sessionsDir, 0);
  candidates.sort((a, b) => {
    if (a.nameMatch !== b.nameMatch) return a.nameMatch ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });

  for (const candidate of candidates) {
    if (codexIdentity(candidate.file, sessionId)) return candidate.file;
  }
  return undefined;
}

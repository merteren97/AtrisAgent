import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'child_process';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import {
  isFullAccessConfirmationValid,
  type CodexPermissionMode,
  type FullAccessConfirmationScope,
} from '@atris-agent-code/domain';
import { isCodexPermissionMode } from './manual-codex-permissions';
import { redactSecrets } from './usage-limits-service';

type Json = Record<string, any>;
const unavailable = (message: string, status = 409) => Object.assign(new Error(message), {status});
const MAX_RPC_BYTES = 64 * 1024 * 1024;
const MAX_HELPER_THREADS = 2048;
const MAX_PENDING_USER_INPUTS = 32;
const MAX_PENDING_ASYNC_QUESTIONS = 16;
const MAX_LOCALLY_RESOLVED_RPC_KEYS = 64;
const MAX_QUESTIONS_PER_REQUEST = 20;
const MAX_OPTIONS_PER_QUESTION = 50;
const profileIds = {'ask-for-approval':':workspace', 'approve-for-me':':workspace', 'full-access':':danger-full-access', 'read-only':':read-only'};
const HELPER_SOURCE_NAMES = new Set([
  'thread_title', 'helper', 'subagent', 'background', 'title',
  'review', 'compact', 'memory_consolidation',
]);
const MUTATING_OTHER_THREAD_METHODS = new Set([
  'turn/start',
  'turn/steer',
  'thread/settings/update',
  'thread/shellCommand',
]);

export function isCodexHelperThread(thread?: Json): boolean {
  if (!thread || typeof thread !== 'object') return false;
  if (thread.ephemeral === true) return true;
  if (typeof thread.agentNickname === 'string' && thread.agentNickname.trim()) return true;
  if (typeof thread.agentRole === 'string' && thread.agentRole.trim()) return true;
  const source = thread.source;
  if (typeof source === 'string') {
    return HELPER_SOURCE_NAMES.has(source.toLowerCase());
  }
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const subAgent = source.subAgent ?? source.subagent ?? source.sub_agent;
    if (subAgent !== undefined && subAgent !== null && subAgent !== false) {
      return true;
    }
    if (typeof source.custom === 'string' && HELPER_SOURCE_NAMES.has(source.custom.toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function codexChildEnvironment(overrides: Record<string, string>): NodeJS.ProcessEnv {
  // Gateway credentials and lifecycle variables belong to the application, not
  // to Codex or the commands it runs. Preserve the user's provider environment.
  return Object.fromEntries(Object.entries({...process.env, ...overrides}).filter(([key]) => !key.toUpperCase().startsWith('ATRIS_') && key.toUpperCase() !== 'PORT'));
}

export function effectiveCodexMode(settings?: Json): CodexPermissionMode | undefined {
  if (!settings) return;
  const {approvalPolicy: approval, approvalsReviewer: reviewer, sandboxPolicy: sandbox} = settings;
  const rawType = typeof sandbox?.type === 'string' ? sandbox.type.toLowerCase().replace(/[-_]/g, '') : undefined;
  if (rawType === 'dangerfullaccess' && approval === 'never' && reviewer === 'user') return 'full-access';
  if (approval !== 'on-request') return;
  if (rawType === 'readonly' && reviewer === 'user') return 'read-only';
  if (rawType === 'workspacewrite') {
    if (reviewer === 'auto_review' || reviewer === 'guardian_subagent') return 'approve-for-me';
    if (reviewer === 'user') return 'ask-for-approval';
  }
}

export interface CodexLivePermissions {
  available: boolean; runtimeId?: string; threadId?: string; revision?: number;
  mode?: CodexPermissionMode; applying?: boolean; reason?: string;
  policy?: {sandbox: string; approval: string; reviewer: string; cwd: string};
}
export interface CodexPendingQuestionItem {
  id: string;
  header: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
  multiple?: boolean;
  custom?: boolean;
  secret?: boolean;
}
export interface CodexPendingQuestion {
  id: string;
  questions: Array<{
    header: string;
    question: string;
    options: Array<{ label: string; description?: string }>;
    multiple?: boolean;
    custom?: boolean;
    secret?: boolean;
  }>;
  nonBlocking?: boolean;
  source?: 'rpc' | 'async_followup';
}
interface StoredCodexRpcQuestion {
  id: string;
  rpcId: string | number;
  rpcKey: string;
  turnId?: string;
  isBlocking: boolean;
  questions: CodexPendingQuestionItem[];
}
interface StoredCodexAsyncQuestion {
  id: string;
  turnId?: string;
  questions: CodexPendingQuestionItem[];
}
interface Pending {resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>}
interface Options {
  executable: string; cwd: string; env: Record<string, string>; mode: CodexPermissionMode;
  model?: string; reasoning?: string;
  onThread: (threadId: string, transcriptPath: string) => void;
  coordination?: {endpoint:string; script:string; token:string; runtimeToken?:string};
  playwright?: {command:string; args:string[]};
  chromeDevTools?: {command:string; args:string[]};
  onClosed?: () => void;
}

/** One owning app-server and one authenticated TUI connection per native terminal.
 * Control RPCs use that very connection: no second resume, guessed thread, or PTY commands.
 * Retain metadata/settings only, never model/tool payloads or credentials in diagnostics.
 */
export class ManualCodexSession {
  readonly runtimeId = randomUUID();
  readonly token = randomBytes(32).toString('hex');
  readonly server: WebSocketServer;
  private child?: ChildProcessWithoutNullStreams;
  private client?: WebSocket;
  private connected = false;
  private initialized = false;
  private closed = false;
  private closing?: Promise<void>;
  private generation = 0;
  private threadId?: string;
  private threadClosed = false;
  private ambiguous = false;
  private settings?: Json;
  private revision = 0;
  private active = false;
  private activeTurnId?: string;
  private hasCompletedTurn = false;
  private activityAt = new Date().toISOString();
  private providerRetry = false;
  private startupFailure?: string;
  private diagnostics: string[] = [];
  private lastStderr?: string;
  private approvals = new Set<string>();
  private pendingUserInputs = new Map<string, StoredCodexRpcQuestion>();
  private pendingAsyncQuestions = new Map<string, StoredCodexAsyncQuestion>();
  private locallyResolvedRpcKeys = new Set<string>();
  private requests = new Map<string, {method: string; user: boolean; helper?: boolean}>();
  private helperThreads = new Set<string>();
  private pending = new Map<string, Pending>();
  private verification?: {threadId: string; mode: CodexPermissionMode; resolve: () => void; reject: (error: Error) => void};
  private applying = false;
  private expiry: ReturnType<typeof setTimeout>;
  private bindingPending = false;
  private bindDirty = false;
  private onClosed?: (reason: string) => void;

  constructor(private options: Options) {
    this.server = new WebSocketServer({host:'127.0.0.1', port:0, maxPayload:MAX_RPC_BYTES, perMessageDeflate:false,
      verifyClient: ({req}, done) => {
        const value = req.headers.authorization;
        const expected = Buffer.from(`Bearer ${this.token}`);
        const actual = Buffer.from(typeof value === 'string' ? value : '');
        done(!this.closed && !this.connected && !req.headers.origin && actual.length === expected.length && timingSafeEqual(actual, expected), 401);
      }});
    this.expiry = setTimeout(() => { void this.close('Codex did not connect before the two-minute startup deadline.'); }, 120_000);
    this.expiry.unref();
    this.server.on('connection', client => this.attach(client));
    this.server.on('error', () => { void this.close('The local Codex control listener failed.'); });
  }

  async start(onClosed: (reason: string) => void): Promise<{url: string; token: string}> {
    this.onClosed = onClosed;
    await new Promise<void>((resolve, reject) => {
      if (this.server.address()) return resolve();
      this.server.once('listening', resolve); this.server.once('error', reject);
    });
    try {
      // Session flags override defaults only for this process. Existing user/project
      // hooks, account and managed requirements continue to be loaded by Codex.
      const mode = this.options.mode;
      const sandbox = mode === 'full-access' ? 'danger-full-access' : mode === 'read-only' ? 'read-only' : 'workspace-write';
      const coordination = this.options.coordination;
      const coordinationEnv: Record<string,string> = coordination ? {
        ATRIS_CONTROL_PLANE_URL: coordination.endpoint,
        ATRIS_CONTROL_PLANE_TOKEN: coordination.token,
        ATRIS_MANUAL_COORDINATION: '1',
        ...(coordination.runtimeToken ? {ATRIS_RUNTIME_TOKEN:coordination.runtimeToken} : {}),
      } : {};
      this.child = spawn(this.options.executable, ['app-server', '--stdio',
        ...(coordination ? [
          '-c', `mcp_servers.atris_workspace.command=${JSON.stringify(process.execPath)}`,
          '-c', `mcp_servers.atris_workspace.args=${JSON.stringify([coordination.script])}`,
          '-c', `mcp_servers.atris_workspace.env_vars=${JSON.stringify(Object.keys(coordinationEnv))}`,
          '-c', 'mcp_servers.atris_workspace.startup_timeout_sec=10',
        ] : []),
        ...(this.options.playwright ? [
          '-c', `mcp_servers.atris_playwright.command=${JSON.stringify(this.options.playwright.command)}`,
          '-c', `mcp_servers.atris_playwright.args=${JSON.stringify(this.options.playwright.args)}`,
          '-c', 'mcp_servers.atris_playwright.startup_timeout_sec=30',
        ] : []),
        ...(this.options.chromeDevTools ? [
          '-c', `mcp_servers.atris_chrome_devtools.command=${JSON.stringify(this.options.chromeDevTools.command)}`,
          '-c', `mcp_servers.atris_chrome_devtools.args=${JSON.stringify(this.options.chromeDevTools.args)}`,
          '-c', 'mcp_servers.atris_chrome_devtools.startup_timeout_sec=30',
        ] : []),
        ...(this.options.model ? ['-c', `model=${JSON.stringify(this.options.model)}`] : []),
        ...(this.options.reasoning ? ['-c', `model_reasoning_effort=${JSON.stringify(this.options.reasoning)}`] : []),
        '-c', `projects.${JSON.stringify(this.options.cwd)}.trust_level="trusted"`,
        '-c', `sandbox_mode=${JSON.stringify(sandbox)}`,
        '-c', `approval_policy=${JSON.stringify(mode === 'full-access' ? 'never' : 'on-request')}`,
        '-c', `approvals_reviewer=${JSON.stringify(mode === 'approve-for-me' ? 'auto_review' : 'user')}`],
      {cwd:this.options.cwd, env:{...codexChildEnvironment(this.options.env), ...coordinationEnv}, windowsHide:true, stdio:'pipe'});
      let chunks: Buffer[] = [], buffered = 0;
      this.child.stdout.on('data', (data: Buffer) => {
        if (this.closed) return;
        let start = 0, end: number;
        while ((end = data.indexOf(10, start)) >= 0) {
          if (this.closed) return;
          chunks.push(data.subarray(start, end)); buffered += end - start;
          if (buffered > MAX_RPC_BYTES) { void this.close('Codex exceeded the protocol frame size limit.'); return; }
          const line = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
          chunks = []; buffered = 0; start = end + 1;
          const hasBom = line.length >= 3 && line[0] === 0xef && line[1] === 0xbb && line[2] === 0xbf;
          const hasCr = line.length > 0 && line[line.length - 1] === 0x0d;
          const text = line.toString('utf8').replace(/^\uFEFF/, '').replace(/\r$/, '');
          if (!text.trim()) continue;
          let parsed: unknown;
          try { parsed = JSON.parse(text); }
          catch { this.recordDiagnostic('stdout', `ignored non-json stdout line (len=${text.length})`); continue; }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            this.recordDiagnostic('stdout', `ignored non-object stdout frame (len=${text.length})`);
            continue;
          }
          this.receive(parsed as Json, hasBom || hasCr ? undefined : line);
        }
        if (this.closed) return;
        if (start < data.length) {chunks.push(data.subarray(start)); buffered += data.length - start;}
        if (buffered > MAX_RPC_BYTES) void this.close('Codex exceeded the protocol buffer size limit.');
      });
      // Capture a bounded, redacted tail of stderr for unexpected exit diagnostics.
      const stderrDecoder = new StringDecoder('utf8');
      let stderrBuf = '';
      let droppingOversizedStderr = false;
      this.child.stderr.on('data', (data: Buffer) => {
        if (this.closed) return;
        stderrBuf += stderrDecoder.write(data);
        let idx: number;
        while ((idx = stderrBuf.indexOf('\n')) >= 0) {
          const line = stderrBuf.slice(0, idx).replace(/\r$/, '');
          stderrBuf = stderrBuf.slice(idx + 1);
          if (droppingOversizedStderr) {
            droppingOversizedStderr = false;
            continue;
          }
          this.recordDiagnostic('stderr', line);
        }
        if (!droppingOversizedStderr && stderrBuf.length > 4096) {
          droppingOversizedStderr = true;
          stderrBuf = '';
        } else if (droppingOversizedStderr) {
          stderrBuf = '';
        }
      });
      this.child.once('error', () => { void this.close('Could not start the Codex app-server.'); });
      this.child.once('exit', code => {
        const trailing = stderrBuf + stderrDecoder.end();
        stderrBuf = '';
        if (!droppingOversizedStderr && trailing.trim()) { this.recordDiagnostic('stderr', trailing); }
        const detail = code !== 0 && this.lastStderr ? `: ${this.lastStderr}` : '.';
        void this.close(`Codex app-server exited (code ${code})${detail}`);
      });
      await new Promise<void>((resolve, reject) => { this.child!.once('spawn', resolve); this.child!.once('error', reject); });
      return {url:`ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`, token:this.token};
    } catch (error) { await this.close(); throw error; }
  }

  private attach(client: WebSocket): void {
    if (this.closed || this.connected) { client.close(); return; }
    this.connected = true; this.client = client; clearTimeout(this.expiry);
    client.on('error', () => { void this.close('The Codex terminal control socket failed.'); });
    client.on('close', code => { void this.close(this.startupFailure || `Codex terminal disconnected (code ${code}).`); });
    client.on('message', bytes => {
      try {
        const message = JSON.parse(bytes.toString());
        if (!message || typeof message !== 'object' || Array.isArray(message)) return;
        const method = message.method;
        const params = (message.params && typeof message.params === 'object' && !Array.isArray(message.params))
          ? message.params
          : {};
        if (!method && message.id !== undefined) {
          const rpcKey = JSON.stringify(message.id);
          if (this.locallyResolvedRpcKeys.delete(rpcKey)) {
            // Already answered from Chat UI; drop duplicate late response from the TUI.
            return;
          }
          const clearedApproval = this.approvals.delete(rpcKey);
          const clearedQuestion = this.deleteUserInputByRpcKey(rpcKey);
          if ((clearedApproval || clearedQuestion) && !this.approvals.size) {
            this.activityAt = new Date().toISOString();
          }
        }
        if (method === 'turn/steer' || method === 'turn/start') {
          this.pendingAsyncQuestions.clear();
        }
        const target = typeof params.threadId === 'string'
          ? params.threadId
          : typeof params.thread_id === 'string'
            ? params.thread_id
            : undefined;
        const isKnownHelper = Boolean(target && this.helperThreads.has(target));
        const isEphemeralStart = method === 'thread/start' && Boolean(params.ephemeral);
        if (
          this.threadId
          && !this.threadClosed
          && !isEphemeralStart
          && target
          && target !== this.threadId
          && !isKnownHelper
          && MUTATING_OTHER_THREAD_METHODS.has(method)
        ) {
          this.ambiguous = true;
        }
        const threadSource = String(params.threadSource ?? params.sessionStartSource ?? '').toLowerCase();
        const isExplicitHelperStart = method === 'thread/start' && (Boolean(params.ephemeral) || HELPER_SOURCE_NAMES.has(threadSource));
        const user = ((method === 'thread/resume' || method === 'thread/fork') && !isKnownHelper) ||
          (method === 'thread/start' && !isExplicitHelperStart && (
            threadSource === 'user' || !this.threadId || this.threadClosed
          ));
        if (this.applying && (user || target === this.threadId) && ['thread/start','thread/resume','thread/fork','turn/start','turn/steer','thread/settings/update'].includes(method)) {
          this.sendClient({id:message.id, error:{code:-32000, message:'Permissions are being updated. Retry this action after the update.'}}); return;
        }
        if (method === 'initialize') {
          message.params = params;
          params.capabilities = (params.capabilities && typeof params.capabilities === 'object' && !Array.isArray(params.capabilities))
            ? {...params.capabilities, experimentalApi:true}
            : {experimentalApi:true};
        }
        if (message.id !== undefined && method) {
          while (this.requests.size >= 512) {
            let evictKey: string | undefined;
            for (const [candidateKey, entry] of this.requests.entries()) {
              if (!entry.user) { evictKey = candidateKey; break; }
            }
            if (evictKey === undefined) evictKey = this.requests.keys().next().value;
            if (evictKey === undefined) break;
            this.requests.delete(evictKey);
          }
          this.requests.set(JSON.stringify(message.id), {method, user, helper: isExplicitHelperStart});
          const shouldInjectLaunchPolicy = user && (
            method === 'thread/start'
            || !this.threadId
            || this.threadClosed
            || !target
            || target === this.threadId
          );
          if (shouldInjectLaunchPolicy) {
            // Remote TUI may downgrade its local bootstrap config to read-only.
            // The selected launch mode is explicit; ask Codex to enforce and report it.
            const mode = this.options.mode;
            message.params = params;
            params.permissions = profileIds[mode];
            delete params.sandbox;
            params.approvalPolicy = mode === 'full-access' ? 'never' : 'on-request';
            params.approvalsReviewer = mode === 'approve-for-me' ? 'auto_review' : 'user';
            params.cwd = this.options.cwd;
            params.runtimeWorkspaceRoots = [this.options.cwd];
          }
        }
        this.write(message);
      } catch { void this.close('The Codex terminal sent an invalid protocol request.'); }
    });
  }

  private write(message: Json): void {
    if (this.closed || !this.child || this.child.stdin.destroyed) throw unavailable('Codex control connection is closed.');
    if (this.child.stdin.writableLength > MAX_RPC_BYTES) {void this.close(); throw unavailable('Codex control connection is overloaded.');}
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }
  private sendClient(message: Json, frame?: Buffer): void {
    if (this.client?.readyState === WebSocket.OPEN) {
      if (this.client.bufferedAmount > MAX_RPC_BYTES) { void this.close('The Codex terminal stopped consuming output.'); return; }
      if (frame) this.client.send(frame, {binary:false});
      else this.client.send(JSON.stringify(message));
    }
  }
  private receive(message: Json, frame?: Buffer): void {
    const own = typeof message.id === 'string' ? this.pending.get(message.id) : undefined;
    if (own) {
      this.pending.delete(message.id); clearTimeout(own.timer);
      if (message.error) own.reject(unavailable(`Codex rejected the request: ${String(message.error.message).slice(0, 500)}`));
      else own.resolve(message.result);
      return;
    }
    if (message.id !== undefined && !message.method) {
      const key = JSON.stringify(message.id), request = this.requests.get(key);
      this.requests.delete(key);
      if (request?.user && message.error && (!this.threadId || this.threadClosed)) {
        const text = String(message.error.message || '');
        const kind = /no rollout found/i.test(text) ? 'the saved conversation was not found' :
          /modelProviderMismatch|provider.*mismatch/i.test(text) ? 'the saved provider does not match' :
          /permissions|sandbox/i.test(text) ? 'the permission configuration was rejected' : `RPC ${message.error.code}`;
        this.startupFailure = `Codex could not open the conversation: ${kind}. Check Code for details.`;
      }
      if (request?.method === 'initialize' && !message.error) this.initialized = true;
      if (request?.method === 'thread/read' && message.result?.thread?.id && isCodexHelperThread(message.result.thread)) {
        this.rememberHelperThread(message.result.thread.id);
      } else if (request?.method === 'thread/list' && Array.isArray(message.result?.data)) {
        for (const item of message.result.data) {
          if (typeof item?.id === 'string' && isCodexHelperThread(item)) this.rememberHelperThread(item.id);
        }
      }
      if (request?.user && message.result?.thread?.id) {
        const thread = message.result.thread;
        const id = thread.id;
        if (isCodexHelperThread(thread) || this.helperThreads.has(id)) {
          // Subagents (e.g. native multi-agent `<- for agents`, Guardian auto-review,
          // compact/review helpers) must never replace the main conversation thread
          // or mark the live session ambiguous.
          this.rememberHelperThread(id);
        } else {
          if (this.threadId && this.threadId !== id && !this.threadClosed) {
            this.ambiguous = true;
          }
          this.threadClosed = false;
          this.threadId = id; this.generation++; this.revision++;
          this.activeTurnId = undefined;
          this.active = thread.status?.type === 'active';
          this.providerRetry = false;
          this.clearApprovals();
          this.activityAt = new Date().toISOString();
          const r = message.result;
          this.settings = {approvalPolicy:r.approvalPolicy, approvalsReviewer:r.approvalsReviewer, sandboxPolicy:r.sandbox, cwd:r.cwd};
          if (typeof thread.path === 'string') this.options.onThread(id, thread.path);
        }
      } else if (request?.method === 'thread/start' && message.result?.thread?.id) {
        const startedThread = message.result.thread;
        if (request.helper || isCodexHelperThread(startedThread)) {
          this.rememberHelperThread(startedThread.id);
        } else if (this.threadId && !this.threadClosed && this.threadId !== startedThread.id) {
          this.ambiguous = true;
        }
      }
    }
    const params = message.params;
    if (message.method === 'thread/started' && typeof params?.thread?.id === 'string') {
      if (isCodexHelperThread(params.thread)) {
        this.rememberHelperThread(params.thread.id);
      }
    }
    const eventThreadId = params?.threadId ?? params?.thread_id ?? params?.turn?.threadId;
    if (message.method === 'serverRequest/resolved' && (!eventThreadId || eventThreadId === this.threadId)) {
      const requestId = params?.requestId ?? params?.id;
      if (requestId !== undefined) {
        const rpcKey = JSON.stringify(requestId);
        const clearedApproval = this.approvals.delete(rpcKey);
        const clearedQuestion = this.deleteUserInputByRpcKey(rpcKey);
        if ((clearedApproval || clearedQuestion) && !this.approvals.size) {
          this.activityAt = new Date().toISOString();
        }
      }
    }
    if (this.threadId && eventThreadId === this.threadId) {
      if (message.method === 'thread/settings/updated') {
        this.settings = params.threadSettings; this.revision++;
        const verification = this.verification;
        if (verification && verification.threadId === this.threadId) {
          this.verification = undefined;
          if (effectiveCodexMode(this.settings) === verification.mode) verification.resolve();
          else verification.reject(unavailable('Codex reported a different effective policy. The preference was not changed.'));
        }
      }
      if (message.method === 'turn/started') {
        this.activeTurnId = params.turn?.id ?? params.turnId ?? params.turn_id;
        this.active = true;
        this.providerRetry = false;
        this.clearApprovals();
        this.pendingUserInputs.clear();
        this.pendingAsyncQuestions.clear();
        this.locallyResolvedRpcKeys.clear();
        this.activityAt = new Date().toISOString();
        this.bindHistory();
      }
      if (message.method === 'turn/completed') {
        const completedTurnId = params.turn?.id ?? params.turnId ?? params.turn_id;
        this.activeTurnId = undefined;
        this.active = false;
        this.hasCompletedTurn = true;
        this.providerRetry = false;
        this.clearApprovals();
        this.clearRpcQuestionsForTurn(completedTurnId);
        this.activityAt = new Date().toISOString();
        this.bindHistory();
      }
      if (message.method === 'item/completed' && params?.item && typeof params.item === 'object') {
        const item = params.item;
        if (item.type === 'userMessage') {
          this.pendingAsyncQuestions.clear();
        } else if (item.type === 'agentMessage' && Array.isArray(item.questions) && item.questions.length > 0) {
          this.recordAsyncFollowUpQuestions(item, params.turnId ?? params.turn_id);
        }
      }
      if (message.method === 'error') {
        if (params?.willRetry) {
          this.providerRetry = true;
        } else {
          this.active = false;
          this.activeTurnId = undefined;
          this.providerRetry = false;
          this.clearApprovals();
          this.pendingUserInputs.clear();
          this.pendingAsyncQuestions.clear();
          this.activityAt = new Date().toISOString();
        }
      }
      if (message.method === 'thread/status/changed') {
        const wasActive = this.active;
        this.active = params.status?.type === 'active';
        if (!this.active) {
          this.activeTurnId = undefined;
          this.providerRetry = false;
          this.clearApprovals();
          this.clearBlockingUserInputs();
        } else if (Array.isArray(params.status?.activeFlags) && !params.status.activeFlags.some((flag: unknown) => typeof flag === 'string' && flag.startsWith('waitingOn'))) {
          // Only clear blocking approvals/prompts when waitingOn* clears; non-blocking
          // mid-flow questions intentionally stay open while the turn continues.
          this.clearApprovals();
          this.clearBlockingUserInputs();
        }
        if (this.active !== wasActive) {
          this.activityAt = new Date().toISOString();
        }
      }
      if (message.method === 'thread/closed') {
        this.activeTurnId = undefined;
        this.settings = undefined;
        this.active = false;
        this.providerRetry = false;
        this.clearApprovals();
        this.pendingUserInputs.clear();
        this.pendingAsyncQuestions.clear();
        this.threadClosed = true;
        this.generation++;
      }
      if (message.id !== undefined && typeof message.method === 'string') {
        const rpcKey = JSON.stringify(message.id);
        if (message.method.includes('requestUserInput')) {
          const isBlocking = params?.isBlocking !== false;
          this.locallyResolvedRpcKeys.delete(rpcKey);
          if (isBlocking) {
            this.approvals.add(rpcKey);
          }
          this.recordRpcUserInput(message.id, rpcKey, params, isBlocking);
          this.activityAt = new Date().toISOString();
        } else if (message.method.includes('requestApproval') || message.method.includes('elicitation')) {
          this.locallyResolvedRpcKeys.delete(rpcKey);
          this.approvals.add(rpcKey);
          this.activityAt = new Date().toISOString();
        }
      }
    }
    this.sendClient(message, frame);
  }
  private redactDiagnostic(text: string): string {
    return redactSecrets(text)
      .replace(/(?:Bearer|Basic)\s+[A-Za-z0-9._\-+/=]+/gi, '[REDACTED]')
      .replace(/\b(?:sk|ghp|gho|ghs|ghu|github_pat|xox[baprs])-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
      .replace(/\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{12,}\b/g, '[REDACTED]')
      .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]')
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
      .replace(/:\/\/[^/\s:@]+:[^/\s@]+@/g, '://[REDACTED]@')
      .replace(/([?&](?:key|api_key|apikey|token|access_token|secret|password)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
      .replace(/(["']?(?:token|secret|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, '$1[REDACTED]')
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
  }
  private recordDiagnostic(source: 'stdout' | 'stderr', text: string): void {
    const redacted = this.redactDiagnostic(text);
    if (!redacted) return;
    this.diagnostics.push(`[${source}] ${redacted}`);
    if (this.diagnostics.length > 20) this.diagnostics.shift();
    if (source === 'stderr') this.lastStderr = redacted;
  }
  private rememberHelperThread(id: string): void {
    if (!id || id === this.threadId) return;
    if (this.helperThreads.size >= MAX_HELPER_THREADS && !this.helperThreads.has(id)) {
      const oldest = this.helperThreads.values().next().value;
      if (oldest !== undefined) this.helperThreads.delete(oldest);
    }
    this.helperThreads.add(id);
  }
  private clearApprovals(): void {
    if (!this.approvals.size) return;
    this.approvals.clear();
    this.activityAt = new Date().toISOString();
  }
  private deleteUserInputByRpcKey(rpcKey: string): boolean {
    let removed = false;
    for (const [id, entry] of this.pendingUserInputs.entries()) {
      if (entry.rpcKey === rpcKey) {
        this.pendingUserInputs.delete(id);
        removed = true;
      }
    }
    return removed;
  }
  private clearBlockingUserInputs(): void {
    for (const [id, entry] of this.pendingUserInputs.entries()) {
      if (entry.isBlocking) this.pendingUserInputs.delete(id);
    }
  }
  private clearRpcQuestionsForTurn(turnId?: string): void {
    for (const [id, entry] of this.pendingUserInputs.entries()) {
      if (!turnId || !entry.turnId || entry.turnId === turnId) {
        this.pendingUserInputs.delete(id);
      }
    }
  }
  private rememberLocallyResolvedRpcKey(rpcKey: string): void {
    if (this.locallyResolvedRpcKeys.size >= MAX_LOCALLY_RESOLVED_RPC_KEYS && !this.locallyResolvedRpcKeys.has(rpcKey)) {
      const oldest = this.locallyResolvedRpcKeys.values().next().value;
      if (oldest !== undefined) this.locallyResolvedRpcKeys.delete(oldest);
    }
    this.locallyResolvedRpcKeys.add(rpcKey);
  }
  private recordRpcUserInput(rpcId: unknown, rpcKey: string, params: Json | undefined, isBlocking: boolean): void {
    if ((typeof rpcId !== 'string' && typeof rpcId !== 'number') || !params || !Array.isArray(params.questions)) return;
    const questions: CodexPendingQuestionItem[] = [];
    for (let i = 0; i < params.questions.length && questions.length < MAX_QUESTIONS_PER_REQUEST; i += 1) {
      const raw = params.questions[i];
      if (!raw || typeof raw !== 'object' || typeof raw.question !== 'string' || !raw.question.trim()) continue;
      const qId = typeof raw.id === 'string' && raw.id.trim() ? raw.id : `q-${i + 1}`;
      const rawOptions = Array.isArray(raw.options) ? raw.options : [];
      const options = rawOptions
        .filter((opt: any) => opt && typeof opt === 'object' && typeof opt.label === 'string' && opt.label.trim().length > 0)
        .slice(0, MAX_OPTIONS_PER_QUESTION)
        .map((opt: any) => ({
          label: opt.label as string,
          ...(typeof opt.description === 'string' && opt.description.trim() ? { description: opt.description } : {}),
        }));
      const custom = raw.isOther !== false || options.length === 0;
      questions.push({
        id: qId,
        header: typeof raw.header === 'string' ? raw.header : '',
        question: raw.question,
        options,
        custom,
        secret: Boolean(raw.isSecret),
      });
    }
    if (!questions.length) return;
    const id = `codex-input:${typeof rpcId}:${String(rpcId)}`;
    this.locallyResolvedRpcKeys.delete(rpcKey);
    if (this.pendingUserInputs.size >= MAX_PENDING_USER_INPUTS && !this.pendingUserInputs.has(id)) {
      const oldest = this.pendingUserInputs.keys().next().value;
      if (oldest !== undefined) this.pendingUserInputs.delete(oldest);
    }
    this.pendingUserInputs.set(id, {
      id,
      rpcId,
      rpcKey,
      turnId: typeof params.turnId === 'string' ? params.turnId : typeof params.turn_id === 'string' ? params.turn_id : undefined,
      isBlocking,
      questions,
    });
  }
  private recordAsyncFollowUpQuestions(item: Json, turnId?: string): void {
    const rawList = Array.isArray(item.questions) ? item.questions : [];
    const questions: CodexPendingQuestionItem[] = [];
    for (let i = 0; i < rawList.length && questions.length < MAX_QUESTIONS_PER_REQUEST; i += 1) {
      const raw = rawList[i];
      if (!raw || typeof raw !== 'object' || typeof raw.title !== 'string' || !raw.title.trim()) continue;
      const options = Array.isArray(raw.options)
        ? raw.options
            .filter((opt: unknown): opt is string => typeof opt === 'string' && opt.trim().length > 0)
            .slice(0, MAX_OPTIONS_PER_QUESTION)
            .map((label: string) => ({ label }))
        : [];
      questions.push({
        id: `async-${i + 1}`,
        header: '',
        question: raw.title.trim(),
        options,
        custom: true,
        secret: false,
      });
    }
    if (!questions.length) return;
    // Skip duplicating if an identical live RPC requestUserInput is already open.
    const sig = questions.map(q => q.question).join('\0');
    for (const existing of this.pendingUserInputs.values()) {
      if (existing.questions.map(q => q.question).join('\0') === sig) return;
    }
    const id = `codex-async:${typeof item.id === 'string' && item.id.trim() ? item.id : randomUUID()}`;
    if (this.pendingAsyncQuestions.size >= MAX_PENDING_ASYNC_QUESTIONS && !this.pendingAsyncQuestions.has(id)) {
      const oldest = this.pendingAsyncQuestions.keys().next().value;
      if (oldest !== undefined) this.pendingAsyncQuestions.delete(oldest);
    }
    this.pendingAsyncQuestions.set(id, {
      id,
      turnId: typeof turnId === 'string' ? turnId : undefined,
      questions,
    });
    this.activityAt = new Date().toISOString();
  }
  pendingQuestions(): CodexPendingQuestion[] {
    const out: CodexPendingQuestion[] = [];
    for (const entry of this.pendingUserInputs.values()) {
      out.push({
        id: entry.id,
        nonBlocking: !entry.isBlocking,
        source: 'rpc',
        questions: entry.questions.map(q => ({
          header: q.header,
          question: q.question,
          options: q.options.map(o => ({ ...o })),
          ...(q.multiple !== undefined ? { multiple: q.multiple } : {}),
          custom: q.custom,
          ...(q.secret ? { secret: true } : {}),
        })),
      });
    }
    for (const entry of this.pendingAsyncQuestions.values()) {
      out.push({
        id: entry.id,
        nonBlocking: true,
        source: 'async_followup',
        questions: entry.questions.map(q => ({
          header: q.header,
          question: q.question,
          options: q.options.map(o => ({ ...o })),
          custom: true,
        })),
      });
    }
    return out;
  }
  private validateAnswers(questions: CodexPendingQuestionItem[], answers: unknown): string[][] {
    if (!Array.isArray(answers) || answers.length !== questions.length) {
      throw unavailable('Select an answer for each question.', 400);
    }
    return questions.map((q, idx) => {
      const group = answers[idx];
      if (!Array.isArray(group) || !group.length) {
        throw unavailable('Select an answer for each question.', 400);
      }
      if (!q.multiple && group.length !== 1) {
        throw unavailable('Select a single answer for this question.', 400);
      }
      const cleaned: string[] = [];
      for (const rawValue of group) {
        if (typeof rawValue !== 'string' || !rawValue.trim() || rawValue.length > 2000) {
          throw unavailable('Select an answer for each question.', 400);
        }
        const trimmed = rawValue.trim();
        if (q.custom === false && !q.options.some(opt => opt.label === trimmed)) {
          throw unavailable('Select one of the listed options.', 400);
        }
        cleaned.push(trimmed);
      }
      return cleaned;
    });
  }
  async replyQuestion(questionId: string, answers: unknown): Promise<void> {
    if (this.closed || !this.connected) {
      throw unavailable('Codex control connection is closed.', 409);
    }
    const rpcEntry = this.pendingUserInputs.get(questionId);
    if (rpcEntry) {
      const cleaned = this.validateAnswers(rpcEntry.questions, answers);
      const mapped: Record<string, { answers: string[] }> = Object.create(null);
      for (let i = 0; i < rpcEntry.questions.length; i += 1) {
        Object.defineProperty(mapped, rpcEntry.questions[i].id, {
          value: { answers: cleaned[i] },
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      this.write({ id: rpcEntry.rpcId, result: { answers: mapped } });
      this.pendingUserInputs.delete(questionId);
      this.approvals.delete(rpcEntry.rpcKey);
      this.rememberLocallyResolvedRpcKey(rpcEntry.rpcKey);
      this.activityAt = new Date().toISOString();
      return;
    }
    const asyncEntry = this.pendingAsyncQuestions.get(questionId);
    if (asyncEntry) {
      const cleaned = this.validateAnswers(asyncEntry.questions, answers);
      const formatted = asyncEntry.questions
        .map((q, idx) => `${idx + 1}. ${q.question}\n${cleaned[idx].join(', ')}`)
        .join('\n\n');
      // Remove optimistically before awaiting RPC so concurrent requests cannot double-send.
      this.pendingAsyncQuestions.delete(questionId);
      try {
        if (this.active && this.activeTurnId && !this.approvals.size && !this.ambiguous && !this.applying) {
          await this.steer(formatted, this.activeTurnId);
        } else if (this.threadId && !this.threadClosed && !this.ambiguous && !this.applying && !this.approvals.size) {
          await this.rpc('turn/start', {
            threadId: this.threadId,
            input: [{ type: 'text', text: formatted, text_elements: [] }],
          });
        } else {
          throw unavailable('Codex is not ready to receive follow-up answers right now. Check Code and retry.', 409);
        }
      } catch (error) {
        if (!this.closed && !this.pendingAsyncQuestions.has(questionId)) {
          this.pendingAsyncQuestions.set(questionId, asyncEntry);
        }
        throw error;
      }
      this.activityAt = new Date().toISOString();
      return;
    }
    throw unavailable('This question is no longer pending.', 409);
  }
  dismissQuestion(questionId: string): void {
    if (!this.pendingAsyncQuestions.delete(questionId)) {
      throw unavailable('This question cannot be dismissed or is no longer pending.', 409);
    }
    this.activityAt = new Date().toISOString();
  }
  private bindHistory(): void {
    if (!this.threadId || this.closed) return;
    if (this.bindingPending) { this.bindDirty = true; return; }
    const id = this.threadId;
    this.bindingPending = true;
    this.bindDirty = false;
    void this.rpc('thread/read', {threadId:id, includeTurns:false}).then(result => {
      if (result.thread?.id === id && typeof result.thread.path === 'string') this.options.onThread(id, result.thread.path);
    }).catch(() => {}).finally(() => {
      this.bindingPending = false;
      if (this.bindDirty && !this.closed && this.threadId) {
        this.bindDirty = false;
        this.bindHistory();
      }
    });
  }
  private rpc(method: string, params: Json): Promise<any> {
    const id = `atris-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {this.pending.delete(id); reject(unavailable(method === 'turn/steer' ? 'Codex did not confirm delivery. Check Code before retrying.' : 'Codex did not confirm the request before the timeout. Effective permissions are unknown.'));}, 8000);
      this.pending.set(id, {resolve, reject, timer});
      try {this.write({id, method, params});} catch (error) {clearTimeout(timer); this.pending.delete(id); reject(error);}
    });
  }
  status(): CodexLivePermissions {
    const reason = this.closed || !this.connected ? 'This terminal has no live Codex control connection. Reopen it once to enable live permissions.' :
      !this.initialized || !this.threadId || !this.settings ? 'Effective permissions are not verified. Finish setup or update permissions in Code.' :
      this.ambiguous ? 'Multiple conversations were opened in Code. Reopen this agent before changing permissions here.' :
      this.providerRetry && this.active ? 'Codex is retrying a provider request. Wait for the turn to finish.' :
      this.active || this.approvals.size ? 'Finish the active turn or pending approval before changing permissions.' : undefined;
    const transitioning = [...this.requests.values()].some(request => request.user || ['turn/start','turn/steer','thread/shellCommand'].includes(request.method));
    return {available:!reason && !transitioning, runtimeId:this.runtimeId, threadId:this.threadId, revision:this.revision,
      mode:this.ambiguous || this.closed || !this.connected ? undefined : effectiveCodexMode(this.settings), applying:this.applying, reason:reason || (transitioning ? 'Wait for the current Codex operation to settle.' : undefined),
      policy:this.settings ? {sandbox:this.settings.sandboxPolicy?.type, approval:this.settings.approvalPolicy, reviewer:this.settings.approvalsReviewer, cwd:this.settings.cwd} : undefined};
  }
  activity(): {state: string; at: string; steerTurnId?: string} {
    const ready = this.initialized && Boolean(this.threadId) && Boolean(this.settings) && !this.ambiguous;
    return {state:this.approvals.size ? 'attention' : this.active ? 'working' : this.hasCompletedTurn ? 'completed' : ready ? 'ready' : 'unknown', at:this.activityAt,
      ...(this.active && this.activeTurnId && !this.approvals.size && !this.ambiguous && !this.applying ? {steerTurnId:this.activeTurnId} : {})};
  }
  async steer(text: string, expectedTurnId: string): Promise<void> {
    if (!this.active || !this.threadId || !this.activeTurnId || this.activeTurnId !== expectedTurnId ||
        this.ambiguous || this.applying || this.approvals.size || this.closed || !this.connected) {
      throw unavailable('Codex is no longer accepting messages for this turn. Check Code and retry.');
    }
    const result = await this.rpc('turn/steer', {
      threadId: this.threadId, expectedTurnId,
      input: [{ type: 'text', text, text_elements: [] }],
    });
    if ((result?.turnId ?? result?.turn_id) !== expectedTurnId) throw unavailable('Codex did not confirm delivery. Check Code before retrying.');
  }
  async apply(input: {
    mode: unknown;
    runtimeId?: unknown;
    threadId?: unknown;
    revision?: unknown;
    fullAccessConfirmed?: unknown;
    fullAccessConfirmation?: Partial<FullAccessConfirmationScope>;
    userId?: string;
    workspaceId?: string;
    sessionId?: string;
    policyRevision?: number;
    scope?: FullAccessConfirmationScope['scope'];
  }): Promise<CodexLivePermissions> {
    if (!isCodexPermissionMode(input.mode)) throw unavailable('Invalid Codex permission mode.', 400);
    if (input.mode === 'full-access') {
      const hasValidScope = Boolean(
        input.fullAccessConfirmation
        && input.userId
        && input.workspaceId
        && input.sessionId
        && typeof input.policyRevision === 'number'
        && input.scope
        && isFullAccessConfirmationValid(input.fullAccessConfirmation, {
          userId: input.userId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          runtimeType: 'codex',
          policyRevision: input.policyRevision,
          scope: input.scope,
        }),
      );
      if (!hasValidScope) {
        throw unavailable('Scoped full_access confirmation is missing or invalid for this user, workspace, session, runtime, revision, and scope.', 400);
      }
    }
    const status = this.status();
    if (!status.available) throw unavailable(status.reason!);
    if (this.applying) throw unavailable('A permission change is already in progress.');
    if (input.runtimeId !== this.runtimeId || input.threadId !== this.threadId || input.revision !== this.revision) throw unavailable('The Codex session or settings changed. Refresh permissions and try again.');
    const mode = input.mode, threadId = this.threadId!, generation = this.generation, previousRevision = this.revision;
    this.applying = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const confirmed = new Promise<void>((resolve, reject) => {
      this.verification = {threadId, mode, resolve, reject};
      timer = setTimeout(() => { this.verification = undefined; reject(unavailable('Codex did not confirm the effective policy. Refresh permissions before retrying.')); }, 8000);
    });
    try {
      await Promise.all([this.rpc('thread/settings/update', {threadId, permissions:profileIds[mode],
        approvalPolicy:mode === 'full-access' ? 'never' : 'on-request', approvalsReviewer:mode === 'approve-for-me' ? 'auto_review' : 'user'}), confirmed]);
      if (this.closed || generation !== this.generation) throw unavailable('The Codex session changed during the update.');
      if (effectiveCodexMode(this.settings) !== mode) throw unavailable('The effective Codex policy changed before confirmation completed.');
      return {...this.status(), applying:false};
    } catch (error) {
      // A lost reply can mean the server changed state. Never restore an old UI claim.
      if (this.revision === previousRevision) {this.settings = undefined; this.revision++;}
      throw error;
    } finally {clearTimeout(timer); this.verification = undefined; this.applying = false;}
  }
  isClosed(): boolean { return this.closed; }
  close(reason = 'The Codex runtime closed.'): Promise<void> {
    if (!this.closing) this.closing = this.stop(reason);
    return this.closing;
  }
  private async stop(reason: string): Promise<void> {
    this.closed = true; clearTimeout(this.expiry); this.generation++; this.settings = undefined;
    this.active = false; this.providerRetry = false; this.approvals.clear();
    this.pendingUserInputs.clear(); this.pendingAsyncQuestions.clear(); this.locallyResolvedRpcKeys.clear();
    const error = unavailable('Codex disconnected. Effective permissions are unknown.');
    this.verification?.reject(error); this.verification = undefined;
    for (const p of this.pending.values()) {clearTimeout(p.timer); p.reject(error);} this.pending.clear();
    this.client?.terminate(); this.server.close();
    const child = this.child;
    if (child && child.exitCode === null && child.pid) {
      if (process.platform === 'win32') await new Promise<void>(resolve => execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {windowsHide:true, timeout:5000}, () => resolve()));
      child.kill();
      if (child.exitCode === null) await new Promise<void>(resolve => {
        const timer = setTimeout(done, 1000);
        function done() {clearTimeout(timer); child!.off('exit', done); resolve();}
        child.once('exit', done);
      });
    }
    this.options.onClosed?.();
    this.onClosed?.(reason);
  }
}

export class ManualCodexSessions {
  private sessions = new Map<string, ManualCodexSession>();
  private failures = new Map<string, string>();
  get(id: string): ManualCodexSession | undefined { return this.sessions.get(id); }
  failure(id: string): string | undefined { return this.failures.get(id); }
  async create(id: string, options: Options) {
    const previous = this.sessions.get(id);
    if (previous?.isClosed()) await previous.close();
    if (this.sessions.has(id)) throw unavailable('A Codex terminal is already open or starting for this agent.');
    this.failures.delete(id);
    const session = new ManualCodexSession(options); this.sessions.set(id, session);
    const endpoint = await session.start(reason => {if (this.sessions.get(id) === session) {this.sessions.delete(id); this.failures.set(id, reason); if(this.failures.size > 128)this.failures.delete(this.failures.keys().next().value!);}});
    return {...endpoint, runtimeId:session.runtimeId};
  }
  async closeAll(): Promise<void> { await Promise.all([...this.sessions.values()].map(session => session.close())); }
}

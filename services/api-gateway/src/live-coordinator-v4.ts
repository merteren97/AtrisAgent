import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type Database from 'better-sqlite3';
import {
  resolveEffectiveAccessMode,
  type AgentRole,
  type EffectiveAccessMode,
  type UnifiedPermissionMode,
} from '@atris-agent-code/domain';
import {
  redactSensitiveString,
  redactSensitiveValue,
  type LocalEventBus,
} from '@atris-agent-code/event-bus';
import type { ControlPlaneGrantRegistry } from './control-plane-grants';
import {
  dispatchControlPlaneTool,
  type ControlPlaneServices,
  type WorkspaceApplyRequestInput,
} from './control-plane-router';
import type {
  ContinuationBarrierRecord,
  ContinuationOperationRecord,
  ExecutionStore,
  ExecutionThreadRecord,
  RegisterContinuationBarrierResult,
  WorkerRunRecord,
} from './execution-store';

export const LIVE_COORDINATOR_ENGINE = 'v4_thread' as const;

const TERMINAL_WORKER_STATUSES = new Set([
  'completed',
  'failed',
  'stopped',
  'cancelled',
  'interrupted',
  'killed',
]);

const NON_COORDINATOR_WORKER_ROLES = new Set<AgentRole>(['builder', 'reviewer', 'researcher', 'qa']);
const DEFAULT_MAX_PROMPT_CHARS = 16_000;
const DEFAULT_MAX_CHILD_SUMMARY_CHARS = 2_000;
const DEFAULT_MAX_BOARD_ITEMS = 100;
const APP_SERVER_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_TURN_COMPLETION_TIMEOUT_MS = 300_000;
const MAX_APP_SERVER_FRAME_BYTES = 64 * 1024 * 1024;
export const MAX_TURN_OUTPUT_BYTES = 512 * 1024;

export function isLiveCoordinatorV4Enabled(options?: {
  engine?: unknown;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (options?.engine !== undefined) {
    return options.engine === LIVE_COORDINATOR_ENGINE;
  }
  const env = options?.env ?? process.env;
  return env.ATRIS_ORCHESTRATOR_ENGINE === LIVE_COORDINATOR_ENGINE;
}

export interface CoordinatorThreadStartInput {
  coordinatorThreadId: string;
  missionId: string;
  workspaceId: string;
  cwd: string;
  runtimeType: 'codex' | string;
  transport: 'persistent-rpc' | string;
  catalogId?: string;
  model?: string;
  reasoningLevel?: string;
  accessMode: 'read-only';
  permissionMode: 'read_only';
  controlPlaneUrl?: string;
  controlPlaneToken?: string;
  runtimeToken?: string;
  systemInstructions?: string;
  generation?: number;
  policyFingerprint?: string;
}

export interface CoordinatorSessionBinding {
  coordinatorThreadId: string;
  workspaceId: string;
  missionId: string;
  cwd: string;
  policyFingerprint: string;
  generation: number;
  grantTokenHash: string;
}

export interface CoordinatorThreadStartResult {
  providerThreadId: string;
  transport: 'persistent-rpc' | string;
  runtimeType: 'codex' | string;
}

export interface CoordinatorTurnSubmitInput {
  coordinatorThreadId: string;
  providerThreadId: string;
  missionId: string;
  generation: number;
  kind: 'user' | 'continuation';
  prompt: string;
  operationId?: string;
  barrierId?: string;
}

export interface CoordinatorTurnSubmitResult {
  providerTurnId: string;
  finalMessage?: string;
  status?: 'completed' | 'failed' | 'interrupted';
}

export interface CoordinatorTurnRunner {
  startThread(input: CoordinatorThreadStartInput): Promise<CoordinatorThreadStartResult>;
  submitTurn(input: CoordinatorTurnSubmitInput): Promise<CoordinatorTurnSubmitResult>;
  cancelThread?(input: {
    coordinatorThreadId: string;
    providerThreadId?: string | null;
    reason?: string;
  }): Promise<void>;
  closeThread?(input: {
    coordinatorThreadId: string;
    providerThreadId?: string | null;
  }): Promise<void>;
}

interface PendingRpc {
  resolve: (result: any) => void;
  reject: (error: Error) => void;
  onResult?: (result: any) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveTurnWaiter {
  providerThreadId: string;
  expectedTurnId?: string;
  startedTurnId?: string;
  quarantined?: boolean;
  resolve: (result: CoordinatorTurnSubmitResult) => void;
  reject: (error: Error) => void;
  finalMessage: string;
  outputBytes: number;
  outputTruncated: boolean;
  completionTimer?: ReturnType<typeof setTimeout>;
}

interface AppServerSession {
  coordinatorThreadId: string;
  providerThreadId: string;
  binding: CoordinatorSessionBinding;
  child: ChildProcess;
  rpcCounter: number;
  closed: boolean;
  quarantined: boolean;
  quarantineReason?: string;
  pendingRpc: Map<string, PendingRpc>;
  activeTurn: ActiveTurnWaiter | null;
}

const COORDINATOR_APPROVED_TOOLS = [
  'agent_get_context',
  'agent_list',
  'agent_list_models',
  'agent_spawn',
  'agent_send_message',
  'agent_steer',
  'agent_stop',
  'agent_read_messages',
  'agent_questions',
  'agent_answer',
  'agent_escalate',
  'agent_await',
  'artifact_list',
  'artifact_read',
  'task_get_changed_files',
  'task_get_diff',
  'register_continuation_barrier',
  'plan_board_update',
  'request_workspace_apply',
  'workspace_get_rules',
] as const;

function sanitizeAppServerChildEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('ATRIS_') || upper === 'PORT') continue;
    base[key] = value;
  }
  return { ...base, ...extraEnv, GIT_OPTIONAL_LOCKS: '0' };
}

function hashGrantToken(token?: string | null): string {
  if (!token || !token.trim()) return '';
  return createHash('sha256').update(token.trim()).digest('hex');
}

function buildSessionBinding(input: CoordinatorThreadStartInput): CoordinatorSessionBinding {
  return {
    coordinatorThreadId: input.coordinatorThreadId,
    workspaceId: input.workspaceId,
    missionId: input.missionId,
    cwd: input.cwd,
    policyFingerprint: input.policyFingerprint ?? '',
    generation: input.generation ?? 1,
    grantTokenHash: hashGrantToken(input.controlPlaneToken),
  };
}

function sessionBindingsMatch(a: CoordinatorSessionBinding, b: CoordinatorSessionBinding): boolean {
  return a.coordinatorThreadId === b.coordinatorThreadId
    && a.workspaceId === b.workspaceId
    && a.missionId === b.missionId
    && a.cwd === b.cwd
    && a.policyFingerprint === b.policyFingerprint
    && a.generation === b.generation
    && a.grantTokenHash === b.grantTokenHash;
}

function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  const buf = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  const decoder = new StringDecoder('utf8');
  return { text: decoder.write(buf), truncated: true };
}

async function terminateChildProcess(child: ChildProcess, waitMs = 1_500): Promise<void> {
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (exited()) return;

  if (process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    await new Promise<void>((resolve) => {
      execFile(
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 3_000, maxBuffer: 64 * 1024 },
        () => resolve(),
      );
    });
  }

  if (!exited()) {
    try {
      child.kill('SIGKILL');
    } catch {
      try {
        child.kill();
      } catch {
        // Ignore already-dead process errors.
      }
    }
  }

  if (exited()) return;
  await new Promise<void>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      child.off('exit', done);
      child.off('close', done);
      resolve();
    };
    const timer = setTimeout(() => {
      child.off('exit', done);
      child.off('close', done);
      if (exited()) {
        resolve();
      } else {
        reject(new Error(`Coordinator child process (pid=${child.pid ?? 'unknown'}) did not exit within ${waitMs}ms.`));
      }
    }, waitMs);
    timer.unref?.();
    child.once('exit', done);
    child.once('close', done);
  });
}

/**
 * Codex-first `app-server` (`persistent-rpc`) turn runner over stdio JSON-RPC.
 * Never injects PTY input and always pins coordinator threads to `read-only` sandbox.
 */
export class CodexAppServerTurnRunner implements CoordinatorTurnRunner {
  private readonly sessions = new Map<string, AppServerSession>();
  private bridgeScriptPath?: string;

  constructor(
    private readonly options: {
      executable?: string;
      bridgeScriptPath?: string;
      spawnImpl?: typeof spawn;
      rpcTimeoutMs?: number;
      turnCompletionTimeoutMs?: number;
      maxTurnOutputBytes?: number;
    } = {},
  ) {
    this.bridgeScriptPath = options.bridgeScriptPath;
  }

  setBridgeScriptPath(bridgeScriptPath?: string): void {
    this.bridgeScriptPath = bridgeScriptPath;
  }

  async startThread(input: CoordinatorThreadStartInput): Promise<CoordinatorThreadStartResult> {
    if (input.accessMode !== 'read-only') {
      throw Object.assign(
        new Error('Codex coordinator thread must run with read-only sandbox ceiling.'),
        { status: 403 },
      );
    }

    const expectedBinding = buildSessionBinding(input);
    const existing = this.sessions.get(input.coordinatorThreadId);
    if (existing) {
      if (
        !existing.closed
        && !existing.quarantined
        && existing.providerThreadId
        && sessionBindingsMatch(existing.binding, expectedBinding)
      ) {
        return {
          providerThreadId: existing.providerThreadId,
          transport: 'persistent-rpc',
          runtimeType: input.runtimeType || 'codex',
        };
      }
      // P0-03 / P1-04: Terminate and remove incompatible or quarantined session before spawning fresh.
      await this.closeThread({ coordinatorThreadId: input.coordinatorThreadId });
    }

    const args = ['app-server', '--stdio'];
    const childControlEnv: Record<string, string> = {};
    if (input.controlPlaneUrl && input.controlPlaneToken && this.bridgeScriptPath) {
      childControlEnv.ATRIS_CONTROL_PLANE_URL = input.controlPlaneUrl;
      childControlEnv.ATRIS_CONTROL_PLANE_TOKEN = input.controlPlaneToken;
      if (input.runtimeToken) childControlEnv.ATRIS_RUNTIME_TOKEN = input.runtimeToken;

      args.push(
        '-c', `mcp_servers.atris.command=${JSON.stringify(process.execPath)}`,
        '-c', `mcp_servers.atris.args=${JSON.stringify([this.bridgeScriptPath])}`,
        '-c', `mcp_servers.atris.env_vars=${JSON.stringify(Object.keys(childControlEnv))}`,
        '-c', 'mcp_servers.atris.startup_timeout_sec=30',
      );
      for (const tool of COORDINATOR_APPROVED_TOOLS) {
        args.push('-c', `mcp_servers.atris.tools.${tool}.approval_mode="approve"`);
      }
    }

    const spawnFn = this.options.spawnImpl ?? spawn;
    const child = spawnFn(this.options.executable || 'codex', args, {
      cwd: input.cwd,
      env: sanitizeAppServerChildEnv(childControlEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const session: AppServerSession = {
      coordinatorThreadId: input.coordinatorThreadId,
      providerThreadId: '',
      binding: expectedBinding,
      child,
      rpcCounter: 0,
      closed: false,
      quarantined: false,
      pendingRpc: new Map(),
      activeTurn: null,
    };

    // P1-09: Register ownership immediately upon spawn before async RPCs so cancel/close/error always cleans up.
    this.sessions.set(input.coordinatorThreadId, session);
    this.attachStreams(session);

    try {
      await this.sendRpc(session, 'initialize', {
        clientInfo: { name: 'AtrisAgent-LiveCoordinator-v4', version: '0.4.0' },
        capabilities: { experimentalApi: true },
      });
      if (session.closed || this.sessions.get(input.coordinatorThreadId) !== session) {
        throw new Error('Codex app-server session closed during initialization.');
      }
      this.writeMessage(session, { method: 'initialized', params: {} });

      const threadResult = await this.sendRpc(session, 'thread/start', {
        cwd: input.cwd,
        ...(input.model ? { model: input.model } : {}),
        approvalPolicy: 'on-request',
        sandbox: 'read-only',
      });
      if (session.closed || this.sessions.get(input.coordinatorThreadId) !== session) {
        throw new Error('Codex app-server session closed during thread/start.');
      }
      const providerThreadId = String(threadResult?.thread?.id || threadResult?.threadId || '').trim();
      if (!providerThreadId) {
        throw new Error('Codex app-server thread/start did not return a thread id.');
      }
      session.providerThreadId = providerThreadId;

      return {
        providerThreadId,
        transport: 'persistent-rpc',
        runtimeType: input.runtimeType || 'codex',
      };
    } catch (error) {
      await this.closeSessionInstance(session);
      throw error;
    }
  }

  async submitTurn(input: CoordinatorTurnSubmitInput): Promise<CoordinatorTurnSubmitResult> {
    const session = this.sessions.get(input.coordinatorThreadId);
    if (!session) {
      throw new Error(`Codex app-server session for thread ${input.coordinatorThreadId} is not active.`);
    }
    if (session.quarantined) {
      throw Object.assign(
        new Error(session.quarantineReason || `Codex app-server session for thread ${input.coordinatorThreadId} is quarantined and requires reconciliation.`),
        { status: 409, code: 'SESSION_QUARANTINED' },
      );
    }
    if (session.closed) {
      throw new Error(`Codex app-server session for thread ${input.coordinatorThreadId} is not active.`);
    }
    if (
      session.providerThreadId !== input.providerThreadId
      || session.binding.missionId !== input.missionId
      || session.binding.generation !== input.generation
    ) {
      throw Object.assign(
        new Error(`Codex app-server session binding mismatch for coordinator thread '${input.coordinatorThreadId}'.`),
        { status: 409, code: 'SESSION_BINDING_MISMATCH' },
      );
    }
    if (session.activeTurn) {
      throw new Error(`Codex app-server thread ${input.coordinatorThreadId} already has an active turn.`);
    }

    let resolveTurn!: (result: CoordinatorTurnSubmitResult) => void;
    let rejectTurn!: (error: Error) => void;
    const turnPromise = new Promise<CoordinatorTurnSubmitResult>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    const activeWaiter: ActiveTurnWaiter = {
      providerThreadId: session.providerThreadId,
      resolve: resolveTurn,
      reject: rejectTurn,
      finalMessage: '',
      outputBytes: 0,
      outputTruncated: false,
    };
    session.activeTurn = activeWaiter;

    try {
      const result = await this.sendRpc(
        session,
        'turn/start',
        {
          threadId: session.providerThreadId,
          input: [{ type: 'text', text: input.prompt }],
        },
        (ackResult) => {
          const ackThreadId = typeof ackResult?.thread?.id === 'string'
            ? ackResult.thread.id.trim()
            : typeof ackResult?.threadId === 'string'
              ? ackResult.threadId.trim()
              : '';
          if (ackThreadId && ackThreadId !== session.providerThreadId) {
            throw Object.assign(
              new Error(`Codex app-server turn/start returned mismatched threadId '${ackThreadId}'.`),
              { status: 409, code: 'PROVIDER_THREAD_MISMATCH' },
            );
          }

          const turnId = typeof ackResult?.turn?.id === 'string'
            ? ackResult.turn.id.trim()
            : typeof ackResult?.turnId === 'string'
              ? ackResult.turnId.trim()
              : '';
          if (!turnId) {
            throw Object.assign(
              new Error('Codex app-server turn/start did not return an authoritative providerTurnId.'),
              { status: 502, code: 'MISSING_PROVIDER_TURN_ID' },
            );
          }
          if (activeWaiter.startedTurnId && activeWaiter.startedTurnId !== turnId) {
            throw Object.assign(
              new Error(`Codex app-server turn/started '${activeWaiter.startedTurnId}' disagreed with turn/start '${turnId}'.`),
              { status: 409, code: 'PROVIDER_TURN_MISMATCH' },
            );
          }
          activeWaiter.expectedTurnId = turnId;
        },
      );

      const turnId = activeWaiter.expectedTurnId || String(result?.turn?.id || result?.turnId || '').trim();
      if (session.activeTurn === activeWaiter && !session.closed && !session.quarantined && turnId) {
        const completionTimeoutMs = this.options.turnCompletionTimeoutMs ?? DEFAULT_TURN_COMPLETION_TIMEOUT_MS;
        activeWaiter.completionTimer = setTimeout(() => {
          if (session.activeTurn !== activeWaiter) return;
          const timeoutError = Object.assign(
            new Error(`Codex app-server turn '${turnId}' exceeded completion deadline (${completionTimeoutMs}ms).`),
            { status: 504, code: 'TURN_COMPLETION_TIMEOUT' },
          );
          void this.quarantineSession(session, timeoutError);
        }, completionTimeoutMs);
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      await this.quarantineSession(session, err);
    }

    return turnPromise;
  }

  async cancelThread(input: {
    coordinatorThreadId: string;
    providerThreadId?: string | null;
    reason?: string;
  }): Promise<void> {
    const session = this.sessions.get(input.coordinatorThreadId);
    if (!session) return;
    if (!session.closed && !session.quarantined && session.activeTurn?.expectedTurnId) {
      await this.sendRpc(session, 'turn/interrupt', {
        threadId: session.providerThreadId,
        turnId: session.activeTurn.expectedTurnId,
      }).catch(() => undefined);
    }
    await this.closeThread({ coordinatorThreadId: input.coordinatorThreadId });
  }

  async closeThread(input: { coordinatorThreadId: string }): Promise<void> {
    const session = this.sessions.get(input.coordinatorThreadId);
    if (!session) return;
    await this.closeSessionInstance(session);
  }

  async closeAll(): Promise<void> {
    const all = [...this.sessions.values()];
    const results = await Promise.allSettled(all.map((session) => this.closeSessionInstance(session)));
    for (const res of results) {
      if (res.status === 'rejected') {
        // Leave surviving sessions tracked in this.sessions so retries cannot bypass them.
      }
    }
  }

  private async closeSessionInstance(session: AppServerSession): Promise<void> {
    session.closed = true;

    const closedError = new Error('Codex app-server session closed.');
    for (const pending of session.pendingRpc.values()) {
      clearTimeout(pending.timer);
      pending.reject(closedError);
    }
    session.pendingRpc.clear();

    if (session.activeTurn) {
      const waiter = session.activeTurn;
      session.activeTurn = null;
      if (waiter.completionTimer) clearTimeout(waiter.completionTimer);
      waiter.reject(closedError);
    }

    // P0-03: Confirm child process exit BEFORE removing the session from this.sessions.
    await terminateChildProcess(session.child);
    if (this.sessions.get(session.coordinatorThreadId) === session && !session.quarantined) {
      this.sessions.delete(session.coordinatorThreadId);
    }
  }

  private async quarantineSession(session: AppServerSession, reasonError: Error): Promise<void> {
    session.quarantined = true;
    session.quarantineReason = reasonError.message;
    session.closed = true;

    for (const pending of session.pendingRpc.values()) {
      clearTimeout(pending.timer);
      pending.reject(reasonError);
    }
    session.pendingRpc.clear();

    if (session.activeTurn) {
      const waiter = session.activeTurn;
      session.activeTurn = null;
      waiter.quarantined = true;
      if (waiter.completionTimer) clearTimeout(waiter.completionTimer);
      waiter.reject(reasonError);
    }

    await terminateChildProcess(session.child);
  }

  private writeMessage(session: AppServerSession, message: Record<string, unknown>): void {
    if (session.closed || !session.child.stdin || session.child.stdin.destroyed) {
      throw new Error('Codex app-server stdin is closed.');
    }
    session.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private sendRpc(
    session: AppServerSession,
    method: string,
    params: Record<string, unknown>,
    onResult?: (result: any) => void,
  ): Promise<any> {
    const id = `v4-rpc-${++session.rpcCounter}`;
    const timeoutMs = this.options.rpcTimeoutMs ?? APP_SERVER_RPC_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pendingRpc.delete(id);
        reject(new Error(`Codex app-server RPC '${method}' timed out.`));
      }, timeoutMs);
      timer.unref?.();
      session.pendingRpc.set(id, { resolve, reject, onResult, timer });
      try {
        this.writeMessage(session, { id, method, params });
      } catch (error) {
        clearTimeout(timer);
        session.pendingRpc.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private attachStreams(session: AppServerSession): void {
    let chunks: Buffer[] = [];
    let buffered = 0;
    const decoder = new StringDecoder('utf8');

    session.child.stdout?.on('data', (chunk: Buffer) => {
      let start = 0;
      while (start < chunk.length && !session.closed) {
        const newline = chunk.indexOf(10, start);
        const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
        buffered += part.length;
        if (buffered > MAX_APP_SERVER_FRAME_BYTES) {
          chunks = [];
          buffered = 0;
          void this.closeSessionInstance(session);
          return;
        }
        chunks.push(part);
        if (newline < 0) break;
        const line = (chunks.length === 1 ? part : Buffer.concat(chunks, buffered)).toString('utf8');
        chunks = [];
        buffered = 0;
        start = newline + 1;
        if (!line.trim()) continue;
        try {
          this.handleMessage(session, JSON.parse(line));
        } catch {
          // Ignore non-JSON diagnostic lines.
        }
      }
    });

    session.child.stderr?.on('data', (chunk: Buffer) => {
      decoder.write(chunk);
    });

    session.child.on('error', (error) => {
      for (const pending of session.pendingRpc.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      session.pendingRpc.clear();
      if (session.activeTurn) {
        const waiter = session.activeTurn;
        session.activeTurn = null;
        if (waiter.completionTimer) clearTimeout(waiter.completionTimer);
        waiter.reject(error);
      }
    });

    session.child.on('close', (code, signal) => {
      decoder.end();
      const exitError = new Error(
        signal
          ? `Codex app-server terminated by signal ${signal}`
          : `Codex app-server exited with code ${code}`,
      );
      session.closed = true;
      if (!session.quarantined && this.sessions.get(session.coordinatorThreadId) === session) {
        this.sessions.delete(session.coordinatorThreadId);
      }
      for (const pending of session.pendingRpc.values()) {
        clearTimeout(pending.timer);
        pending.reject(exitError);
      }
      session.pendingRpc.clear();
      if (session.activeTurn) {
        const waiter = session.activeTurn;
        session.activeTurn = null;
        if (waiter.completionTimer) clearTimeout(waiter.completionTimer);
        waiter.reject(exitError);
      }
    });
  }

  private handleMessage(session: AppServerSession, message: Record<string, any>): void {
    if (!message || typeof message !== 'object') return;

    if (message.id !== undefined && !message.method) {
      const pending = session.pendingRpc.get(String(message.id));
      if (!pending) return;
      session.pendingRpc.delete(String(message.id));
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new Error(String(message.error.message || 'Codex app-server RPC error')));
      } else {
        try {
          pending.onResult?.(message.result);
          pending.resolve(message.result);
        } catch (err) {
          pending.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
      return;
    }

    if (message.id !== undefined && typeof message.method === 'string') {
      // Fail-closed for any unexpected server-to-client approval/elicitation request on read-only coordinator.
      try {
        if (message.method.includes('elicitation')) {
          this.writeMessage(session, { id: message.id, result: { action: 'decline' } });
        } else if (message.method.includes('requestApproval')) {
          this.writeMessage(session, { id: message.id, result: { decision: 'decline' } });
        } else {
          this.writeMessage(session, {
            id: message.id,
            error: { code: -32601, message: `Unsupported request: ${message.method}` },
          });
        }
      } catch {
        // Ignore write failures when stdin is already closed.
      }
      return;
    }

    if (session.closed || session.quarantined || !session.activeTurn) return;

    const waiter = session.activeTurn;
    const method = String(message.method || '');
    const params = (message.params && typeof message.params === 'object' ? message.params : {}) as Record<string, any>;
    const notifThreadId = typeof params.threadId === 'string'
      ? params.threadId.trim()
      : typeof params.thread?.id === 'string'
        ? params.thread.id.trim()
        : '';
    const notifTurnId = typeof params.turn?.id === 'string'
      ? params.turn.id.trim()
      : typeof params.turnId === 'string'
        ? params.turnId.trim()
        : '';

    // P1-04: Correlate every notification strictly to the active providerThreadId.
    if (!notifThreadId || notifThreadId !== waiter.providerThreadId) {
      return;
    }

    if (method === 'turn/started') {
      if (!notifTurnId) return;
      if (waiter.expectedTurnId) {
        if (notifTurnId !== waiter.expectedTurnId) return;
      } else {
        waiter.startedTurnId = notifTurnId;
      }
      return;
    }

    if (method === 'item/agentMessage/delta' || method === 'agent_message_delta') {
      if (!waiter.expectedTurnId) return;
      if (!notifTurnId || notifTurnId !== waiter.expectedTurnId) return;
      const delta = typeof params.delta === 'string'
        ? params.delta
        : typeof params.text === 'string'
          ? params.text
          : '';
      if (!delta) return;

      // P2-01: Enforce bounded aggregate turn output buffer (MAX_TURN_OUTPUT_BYTES).
      const maxOutputBytes = this.options.maxTurnOutputBytes ?? MAX_TURN_OUTPUT_BYTES;
      if (waiter.outputBytes >= maxOutputBytes) {
        waiter.outputTruncated = true;
        return;
      }
      const deltaBytes = Buffer.byteLength(delta, 'utf8');
      if (waiter.outputBytes + deltaBytes <= maxOutputBytes) {
        waiter.finalMessage += delta;
        waiter.outputBytes += deltaBytes;
      } else {
        const remaining = maxOutputBytes - waiter.outputBytes;
        const sliced = truncateUtf8Bytes(delta, remaining);
        waiter.finalMessage += sliced.text;
        waiter.outputBytes += Buffer.byteLength(sliced.text, 'utf8');
        waiter.outputTruncated = true;
      }
      return;
    }

    if (method === 'turn/completed') {
      // P1-04: Require authoritative expectedTurnId from turn/start ack and exact match in turn/completed.
      if (!waiter.expectedTurnId || !notifTurnId || notifTurnId !== waiter.expectedTurnId) {
        return;
      }
      session.activeTurn = null;
      if (waiter.completionTimer) clearTimeout(waiter.completionTimer);
      const status = String(params.turn?.status || params.status || 'completed').toLowerCase();
      if (['failed', 'interrupted', 'cancelled', 'canceled'].includes(status)) {
        waiter.reject(new Error(String(params.turn?.error?.message || params.error?.message || `Codex turn ${status}`)));
      } else {
        const rawFinal = waiter.finalMessage
          || (typeof params.turn?.finalMessage === 'string' ? params.turn.finalMessage : '')
          || 'Codex turn completed';
        const redacted = redactSensitiveString(rawFinal);
        const maxOutputBytes = this.options.maxTurnOutputBytes ?? MAX_TURN_OUTPUT_BYTES;
        const bounded = truncateUtf8Bytes(redacted, maxOutputBytes);
        const finalMessage = (waiter.outputTruncated || bounded.truncated)
          ? `${bounded.text}\n...[TRUNCATED]`
          : bounded.text;
        waiter.resolve({
          providerTurnId: waiter.expectedTurnId,
          finalMessage,
          status: 'completed',
        });
      }
    }
  }
}

export interface StartCoordinatorThreadInput {
  threadId?: string;
  workspaceId: string;
  missionId: string;
  cwd: string;
  prompt: string;
  engine?: string;
  runtimeType?: string;
  catalogId?: string;
  model?: string;
  reasoningLevel?: string;
  requestedPermissionMode?: UnifiedPermissionMode | string;
  accessMode?: EffectiveAccessMode;
  systemInstructions?: string;
}

export interface StartCoordinatorThreadResult {
  thread: ExecutionThreadRecord;
  providerThreadId: string;
  initialTurn: CoordinatorTurnSubmitResult;
}

export interface DelegateTaskInput {
  role: AgentRole | string;
  name: string;
  instruction: string;
  taskId?: string;
  attemptId?: string;
  runtimeType?: string;
  modelId?: string;
  modelDisplayName?: string;
  accessMode?: EffectiveAccessMode;
  worktreePath?: string | null;
}

export interface DelegateTaskWorkerSpawnInput {
  coordinatorThreadId: string;
  missionId: string;
  workspaceId: string;
  role: AgentRole;
  name: string;
  instruction: string;
  taskId: string;
  attemptId: string;
  runtimeType: string;
  modelId?: string | null;
  modelDisplayName?: string | null;
  accessMode: EffectiveAccessMode;
  isolation: 'shared' | 'worktree';
}

export interface DelegateTaskWorkerSpawnResult {
  workerRunId?: string;
  taskId?: string;
  attemptId?: string;
  worktreePath?: string | null;
  status?: string;
}

export interface DelegateTaskResult {
  workerRun: WorkerRunRecord;
  attemptId: string;
  taskId: string;
  accessMode: EffectiveAccessMode;
  isolation: 'shared' | 'worktree';
}

export interface RegisterBarrierInput {
  barrierId?: string;
  childAttemptIds: string[];
  condition?: 'all-terminal' | 'any-terminal';
}

export interface PlanBoardItemInput {
  id?: string;
  title: string;
  status?: string;
  role?: string;
  taskId?: string;
  attemptId?: string;
  summary?: string;
}

export interface PlanBoardUpdateInput {
  items: PlanBoardItemInput[];
  summary?: string;
}

export interface PlanBoardState {
  missionId: string;
  coordinatorThreadId: string;
  items: Array<Record<string, unknown>>;
  summary?: string;
  updatedAt: string;
}

export interface ChildAttemptTerminalInput {
  workerRunId?: string;
  attemptId: string;
  coordinatorThreadId?: string;
  missionId?: string;
  status: 'completed' | 'failed' | 'stopped' | 'cancelled' | 'interrupted' | 'killed';
  outcome?: string;
  error?: string;
  resultSummary?: string;
  completedAt?: string;
}

export interface LiveCoordinatorRuntimeConfig {
  grants?: ControlPlaneGrantRegistry;
  controlPlaneEndpoint?: string;
  controlPlaneBridgeScriptPath?: string;
  controlPlaneServices?: ControlPlaneServices;
  runtimeToken?: string;
  spawnChildWorker?: (input: DelegateTaskWorkerSpawnInput) => Promise<DelegateTaskWorkerSpawnResult>;
  requestWorkspaceApply?: (input: WorkspaceApplyRequestInput) => Promise<Record<string, unknown>>;
}

export interface LiveCoordinatorV4Deps extends LiveCoordinatorRuntimeConfig {
  executionStore: ExecutionStore;
  eventBus: LocalEventBus;
  sqlite?: Database.Database;
  turnRunner?: CoordinatorTurnRunner;
  maxPromptChars?: number;
  maxChildSummaryChars?: number;
}

function cleanBoundedText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const redacted = redactSensitiveString(trimmed);
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars - 3)}...` : redacted;
}

function normalizeBoardItems(rawItems: PlanBoardItemInput[]): Array<Record<string, unknown>> {
  return rawItems.slice(0, DEFAULT_MAX_BOARD_ITEMS).map((item, idx) => {
    const redacted = redactSensitiveValue(item) as Record<string, unknown>;
    return {
      id: typeof redacted.id === 'string' && redacted.id.trim() ? redacted.id.trim() : `board-item-${idx + 1}`,
      title: cleanBoundedText(redacted.title ?? redacted.label ?? 'Untitled', 240) || `Item ${idx + 1}`,
      ...(typeof redacted.status === 'string' && redacted.status.trim() ? { status: redacted.status.trim() } : {}),
      ...(typeof redacted.role === 'string' && redacted.role.trim() ? { role: redacted.role.trim() } : {}),
      ...(typeof redacted.taskId === 'string' && redacted.taskId.trim() ? { taskId: redacted.taskId.trim() } : {}),
      ...(typeof redacted.attemptId === 'string' && redacted.attemptId.trim() ? { attemptId: redacted.attemptId.trim() } : {}),
      ...(typeof redacted.summary === 'string' && redacted.summary.trim()
        ? { summary: cleanBoundedText(redacted.summary, 1_000) }
        : {}),
    };
  });
}

interface ActiveCoordinatorBinding extends CoordinatorSessionBinding {
  providerThreadId: string;
}

/**
 * Codex-first Live Coordinator v4 (`engine: 'v4_thread'`).
 * Owns persistent-rpc coordinator threads, strict SEC-01 read-only ceilings,
 * per-thread serialized turn submission, and deterministic ContinuationBarrier pumping.
 */
export class LiveCoordinatorV4 {
  private readonly turnRunner: CoordinatorTurnRunner;
  private readonly maxPromptChars: number;
  private readonly maxChildSummaryChars: number;
  private readonly providerThreads = new Map<string, string>();
  private readonly activeBindings = new Map<string, ActiveCoordinatorBinding>();
  private readonly initializingThreads = new Set<string>();
  private readonly threadQueues = new Map<string, Promise<unknown>>();
  private closing = false;
  private readonly pendingPumpPromises = new Map<string, Set<Promise<unknown>>>();
  private readonly scheduledOperationIds = new Set<string>();
  private readonly terminalSummaries = new Map<string, string>();
  private readonly planBoards = new Map<string, PlanBoardState>();

  private grants?: ControlPlaneGrantRegistry;
  private controlPlaneEndpoint?: string;
  private controlPlaneBridgeScriptPath?: string;
  private controlPlaneServices?: ControlPlaneServices;
  private runtimeToken?: string;
  private spawnChildWorkerFn?: (input: DelegateTaskWorkerSpawnInput) => Promise<DelegateTaskWorkerSpawnResult>;
  private requestWorkspaceApplyFn?: (input: WorkspaceApplyRequestInput) => Promise<Record<string, unknown>>;

  constructor(private readonly deps: LiveCoordinatorV4Deps) {
    this.grants = deps.grants;
    this.controlPlaneEndpoint = deps.controlPlaneEndpoint;
    this.controlPlaneBridgeScriptPath = deps.controlPlaneBridgeScriptPath;
    this.controlPlaneServices = deps.controlPlaneServices;
    this.runtimeToken = deps.runtimeToken;
    this.spawnChildWorkerFn = deps.spawnChildWorker;
    this.requestWorkspaceApplyFn = deps.requestWorkspaceApply;

    this.turnRunner = deps.turnRunner ?? new CodexAppServerTurnRunner({
      bridgeScriptPath: deps.controlPlaneBridgeScriptPath,
    });
    this.maxPromptChars = deps.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS;
    this.maxChildSummaryChars = deps.maxChildSummaryChars ?? DEFAULT_MAX_CHILD_SUMMARY_CHARS;
  }

  /**
   * P1-02: Wires runtime control-plane grants, listening gateway origin, bridge script,
   * services, and worker spawn/apply callbacks after gateway server.listen().
   */
  configureProductionRuntime(config: LiveCoordinatorRuntimeConfig): void {
    if ('grants' in config) this.grants = config.grants;
    if ('controlPlaneEndpoint' in config) this.controlPlaneEndpoint = config.controlPlaneEndpoint;
    if ('controlPlaneBridgeScriptPath' in config) {
      this.controlPlaneBridgeScriptPath = config.controlPlaneBridgeScriptPath;
      if (this.turnRunner instanceof CodexAppServerTurnRunner) {
        this.turnRunner.setBridgeScriptPath(config.controlPlaneBridgeScriptPath);
      }
    }
    if ('controlPlaneServices' in config) this.controlPlaneServices = config.controlPlaneServices;
    if ('runtimeToken' in config) this.runtimeToken = config.runtimeToken;
    if ('spawnChildWorker' in config) this.spawnChildWorkerFn = config.spawnChildWorker;
    if ('requestWorkspaceApply' in config) this.requestWorkspaceApplyFn = config.requestWorkspaceApply;
  }

  /**
   * Public hook for control-plane barrier registration routes so immediate ready barriers
   * pump through the same coordinator scheduler.
   */
  scheduleBarrierContinuation(result: RegisterContinuationBarrierResult): void {
    if (result.operation && result.operation.status === 'queued') {
      this.scheduleContinuationOperation(result.barrier.coordinatorThreadId, result.operation.id);
    }
  }

  async startCoordinatorThread(input: StartCoordinatorThreadInput): Promise<StartCoordinatorThreadResult> {
    if (input.engine !== undefined && input.engine !== LIVE_COORDINATOR_ENGINE) {
      throw Object.assign(
        new Error(`Unsupported coordinator engine '${input.engine}'. Expected '${LIVE_COORDINATOR_ENGINE}'.`),
        { status: 400 },
      );
    }
    const workspaceId = input.workspaceId?.trim();
    const missionId = input.missionId?.trim();
    const cwd = input.cwd?.trim();
    const initialPrompt = input.prompt?.trim();
    if (!workspaceId || !missionId || !cwd) {
      throw Object.assign(new Error('workspaceId, missionId, and cwd are required.'), { status: 400 });
    }
    if (!initialPrompt) {
      throw Object.assign(new Error('prompt is required to start a coordinator thread.'), { status: 400 });
    }

    // SEC-01: Coordinator thread is strictly locked to read-only ceiling.
    const accessCheck = resolveEffectiveAccessMode({
      role: 'orchestrator',
      requestedAccessMode: input.accessMode ?? 'read-only',
      parentMaxAccessMode: 'read-only',
    });
    if (!accessCheck.allowed || accessCheck.accessMode !== 'read-only') {
      throw Object.assign(
        new Error(accessCheck.allowed ? 'Coordinator thread must remain read-only.' : accessCheck.reason),
        { status: 403 },
      );
    }

    const coordinatorThreadId = input.threadId?.trim() || `coord-v4-${randomUUID()}`;
    const runtimeType = (input.runtimeType?.trim() || 'codex') as 'codex' | string;
    const requestedMode = input.requestedPermissionMode ?? 'read_only';

    if (this.closing) {
      throw Object.assign(new Error('LiveCoordinatorV4 is shutting down.'), { status: 503 });
    }
    return this.enqueueThreadTask(coordinatorThreadId, async () => {
      if (this.closing) {
        throw Object.assign(new Error('LiveCoordinatorV4 is shutting down.'), { status: 503 });
      }
      const existing = this.deps.executionStore.getExecutionThread(coordinatorThreadId);
      if (existing) {
        if (
          existing.workspaceId !== workspaceId
          || existing.missionId !== missionId
          || existing.mode !== 'orchestrator'
        ) {
          throw Object.assign(
            new Error(`Coordinator thread '${coordinatorThreadId}' cannot be reused across incompatible workspace, mission, or mode.`),
            { status: 409 },
          );
        }
      }

      // P0-03: Revoke previous grant and confirm previous provider process termination BEFORE clearing bindings or bumping generation.
      const prevProviderThreadId = this.providerThreads.get(coordinatorThreadId);
      if (existing || prevProviderThreadId || this.activeBindings.has(coordinatorThreadId)) {
        this.grants?.revokeAgent(coordinatorThreadId);
        await this.turnRunner.closeThread?.({ coordinatorThreadId, providerThreadId: prevProviderThreadId });
        this.providerThreads.delete(coordinatorThreadId);
        this.activeBindings.delete(coordinatorThreadId);
        const sqlite = this.getSqlite();
        if (sqlite) {
          try {
            sqlite
              .prepare("UPDATE execution_sessions SET status = 'closed', ended_at = COALESCE(ended_at, ?) WHERE thread_id = ? AND status = 'active'")
              .run(new Date().toISOString(), coordinatorThreadId);
          } catch {
            // Optional when running against subset fixture.
          }
        }
      }

      const generation = existing ? existing.generation + 1 : 1;

      const thread = this.deps.executionStore.upsertExecutionThread({
        id: coordinatorThreadId,
        workspaceId,
        missionId,
        mode: 'orchestrator',
        transport: 'persistent-rpc',
        runtimeType,
        catalogId: input.catalogId ?? null,
        status: 'running',
        generation,
      });

      const policySnapshot = this.deps.executionStore.recordPolicySnapshot({
        threadId: coordinatorThreadId,
        missionId,
        requestedMode,
        effectiveMode: 'read_only',
        canonicalRole: 'orchestrator',
        policy: {
          requestedMode,
          effectiveMode: 'read_only',
          canonicalRole: 'orchestrator',
          filesystem: 'read-only',
          shell: 'restricted',
          network: 'restricted',
          approvalOwner: 'user',
          delegation: 'managed',
          isolation: 'shared',
          transport: 'persistent-rpc',
          enforcement: 'verified',
          revision: generation,
        },
        revision: generation,
      });

      const controlPlaneToken = this.grants?.issue({
        agentInstanceId: coordinatorThreadId,
        missionId,
        taskId: coordinatorThreadId,
        role: 'orchestrator',
      }).token;

      this.initializingThreads.add(coordinatorThreadId);
      let started: CoordinatorThreadStartResult;
      try {
        started = await this.turnRunner.startThread({
          coordinatorThreadId,
          missionId,
          workspaceId,
          cwd,
          runtimeType,
          transport: 'persistent-rpc',
          catalogId: input.catalogId,
          model: input.model,
          reasoningLevel: input.reasoningLevel,
          accessMode: 'read-only',
          permissionMode: 'read_only',
          controlPlaneUrl: this.controlPlaneEndpoint,
          controlPlaneToken,
          runtimeToken: this.runtimeToken,
          systemInstructions: input.systemInstructions,
          generation,
          policyFingerprint: policySnapshot.policyFingerprint,
        });
      } finally {
        this.initializingThreads.delete(coordinatorThreadId);
      }

      if (this.closing) {
        this.grants?.revokeAgent(coordinatorThreadId);
        await this.turnRunner.closeThread?.({ coordinatorThreadId, providerThreadId: started.providerThreadId }).catch(() => undefined);
        throw Object.assign(new Error('LiveCoordinatorV4 shut down during coordinator thread startup.'), { status: 503 });
      }

      this.providerThreads.set(coordinatorThreadId, started.providerThreadId);
      this.activeBindings.set(coordinatorThreadId, {
        coordinatorThreadId,
        workspaceId,
        missionId,
        cwd,
        policyFingerprint: policySnapshot.policyFingerprint,
        generation,
        grantTokenHash: hashGrantToken(controlPlaneToken),
        providerThreadId: started.providerThreadId,
      });

      if (this.deps.sqlite) {
        try {
          this.deps.sqlite
            .prepare(`INSERT INTO execution_sessions (
                id, thread_id, runtime_type, provider_session_id, transport, policy_fingerprint, generation, status, started_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`)
            .run(
              randomUUID(),
              coordinatorThreadId,
              runtimeType,
              started.providerThreadId,
              started.transport || 'persistent-rpc',
              policySnapshot.policyFingerprint,
              generation,
              new Date().toISOString(),
            );
        } catch {
          // Optional when running against a subset schema fixture.
        }
      }

      const initialTurn = await this.submitUserMessageUnlocked(coordinatorThreadId, initialPrompt);
      return {
        thread: this.deps.executionStore.getExecutionThread(coordinatorThreadId) ?? thread,
        providerThreadId: started.providerThreadId,
        initialTurn,
      };
    });
  }

  async submitUserMessage(coordinatorThreadId: string, content: string): Promise<CoordinatorTurnSubmitResult> {
    const trimmed = content.trim();
    if (!trimmed) {
      throw Object.assign(new Error('Message content must be non-empty.'), { status: 400 });
    }

    return this.enqueueThreadTask(coordinatorThreadId, async () => {
      return this.submitUserMessageUnlocked(coordinatorThreadId, trimmed);
    });
  }

  private async submitUserMessageUnlocked(
    coordinatorThreadId: string,
    trimmedPrompt: string,
  ): Promise<CoordinatorTurnSubmitResult> {
    const thread = this.requireActiveOrchestratorThread(coordinatorThreadId);
    const providerThreadId = this.providerThreads.get(coordinatorThreadId);
    const binding = this.activeBindings.get(coordinatorThreadId);
    if (
      !providerThreadId
      || !binding
      || binding.providerThreadId !== providerThreadId
      || binding.workspaceId !== thread.workspaceId
      || binding.missionId !== (thread.missionId ?? '')
      || binding.generation !== thread.generation
    ) {
      throw Object.assign(
        new Error(`No matching active provider session binding for coordinator '${coordinatorThreadId}'.`),
        { status: 409 },
      );
    }
    return this.turnRunner.submitTurn({
      coordinatorThreadId,
      providerThreadId,
      missionId: thread.missionId ?? '',
      generation: thread.generation,
      kind: 'user',
      prompt: trimmedPrompt,
    });
  }

  async delegateTask(coordinatorThreadId: string, args: DelegateTaskInput): Promise<DelegateTaskResult> {
    const thread = this.requireActiveOrchestratorThread(coordinatorThreadId);
    const normalizedRole = String(args.role || '').trim().toLowerCase() as AgentRole;
    if (!NON_COORDINATOR_WORKER_ROLES.has(normalizedRole)) {
      throw Object.assign(
        new Error(`Role '${String(args.role || '')}' cannot be delegated as a child worker.`),
        { status: 403 },
      );
    }

    const instruction = cleanBoundedText(args.instruction, 20_000);
    const name = cleanBoundedText(args.name, 160);
    if (!instruction || !name) {
      throw Object.assign(new Error('delegate_task requires non-empty name and instruction.'), { status: 400 });
    }

    // SEC-01: Only builder children may receive workspace-write; non-builders fail closed to read-only.
    const defaultChildAccess: EffectiveAccessMode = normalizedRole === 'builder' ? 'workspace-write' : 'read-only';
    const accessCheck = resolveEffectiveAccessMode({
      role: normalizedRole,
      requestedAccessMode: args.accessMode ?? defaultChildAccess,
    });
    if (!accessCheck.allowed) {
      throw Object.assign(new Error(accessCheck.reason), { status: accessCheck.status });
    }

    if (!this.spawnChildWorkerFn) {
      throw Object.assign(
        new Error('Live Coordinator v4 worker spawner is not configured.'),
        { status: 503 },
      );
    }

    const accessMode = accessCheck.accessMode;
    const isolation: 'shared' | 'worktree' = accessMode === 'workspace-write' ? 'worktree' : 'shared';
    const taskId = args.taskId?.trim() || `task-${randomUUID()}`;
    const attemptId = args.attemptId?.trim() || `att-${randomUUID()}`;
    const runtimeType = args.runtimeType?.trim() || thread.runtimeType || 'codex';
    let workerRunId = `wr-${randomUUID()}`;
    let worktreePath = args.worktreePath ?? null;
    let initialStatus = 'running';

    const spawned = await this.spawnChildWorkerFn({
      coordinatorThreadId,
      missionId: thread.missionId ?? '',
      workspaceId: thread.workspaceId,
      role: normalizedRole,
      name,
      instruction,
      taskId,
      attemptId,
      runtimeType,
      modelId: args.modelId ?? null,
      modelDisplayName: args.modelDisplayName ?? null,
      accessMode,
      isolation,
    });
    if (spawned.workerRunId) workerRunId = spawned.workerRunId;
    if (spawned.worktreePath !== undefined) worktreePath = spawned.worktreePath;
    if (spawned.status) initialStatus = spawned.status;

    const workerRun = this.deps.executionStore.recordWorkerRun({
      id: workerRunId,
      parentThreadId: coordinatorThreadId,
      missionId: thread.missionId,
      taskId,
      attemptId,
      name,
      canonicalRole: normalizedRole,
      runtimeType,
      modelId: args.modelId ?? null,
      modelDisplayName: args.modelDisplayName ?? null,
      origin: 'managed',
      authority: 'controlled',
      accessMode,
      isolation,
      worktreePath,
      status: initialStatus,
    });

    this.deps.executionStore.recordPolicySnapshot({
      threadId: coordinatorThreadId,
      workerRunId: workerRun.id,
      missionId: thread.missionId,
      requestedMode: accessMode === 'workspace-write' ? 'auto_safe' : 'read_only',
      effectiveMode: accessMode === 'workspace-write' ? 'auto_safe' : 'read_only',
      canonicalRole: normalizedRole,
      policy: {
        canonicalRole: normalizedRole,
        filesystem: accessMode,
        isolation,
        origin: 'managed',
        authority: 'controlled',
      },
      revision: thread.generation,
    });

    return {
      workerRun,
      attemptId: workerRun.attemptId,
      taskId: workerRun.taskId ?? taskId,
      accessMode,
      isolation,
    };
  }

  registerContinuationBarrier(
    coordinatorThreadId: string,
    args: RegisterBarrierInput,
  ): RegisterContinuationBarrierResult {
    const thread = this.requireActiveOrchestratorThread(coordinatorThreadId);
    const childAttemptIds = [...new Set((args.childAttemptIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (childAttemptIds.length === 0) {
      throw Object.assign(new Error('register_continuation_barrier requires at least one childAttemptId.'), { status: 400 });
    }
    const condition = args.condition ?? 'all-terminal';
    if (condition !== 'all-terminal' && condition !== 'any-terminal') {
      throw Object.assign(new Error(`Unsupported barrier condition '${String(condition)}'.`), { status: 400 });
    }

    // P1-03: Every childAttemptId must belong to this coordinator thread and mission.
    const ownedRuns = this.deps.executionStore.listWorkerRunsByParent(coordinatorThreadId);
    const ownedAttempts = new Set(
      ownedRuns
        .filter((run) => run.parentThreadId === coordinatorThreadId && run.missionId === thread.missionId)
        .map((run) => run.attemptId),
    );
    const sqlite = this.getSqlite();
    for (const attemptId of childAttemptIds) {
      if (ownedAttempts.has(attemptId)) continue;
      if (sqlite) {
        const foreignRow = sqlite
          .prepare('SELECT id FROM worker_runs WHERE attempt_id = ? LIMIT 1')
          .get(attemptId) as { id: string } | undefined;
        if (foreignRow) {
          throw Object.assign(
            new Error(`Child attempt '${attemptId}' does not belong to coordinator thread '${coordinatorThreadId}' and mission '${thread.missionId ?? ''}'.`),
            { status: 403 },
          );
        }
        throw Object.assign(
          new Error(`Unknown childAttemptId '${attemptId}' for coordinator thread '${coordinatorThreadId}'.`),
          { status: 400 },
        );
      }
      throw Object.assign(
        new Error(`Child attempt '${attemptId}' is not owned by coordinator thread '${coordinatorThreadId}'.`),
        { status: 403 },
      );
    }

    const registered = this.deps.executionStore.registerContinuationBarrier({
      id: args.barrierId,
      missionId: thread.missionId,
      coordinatorThreadId,
      generation: thread.generation,
      childAttemptIds,
      condition,
    });

    // Race protection: if all/any dependencies were already terminal before registration,
    // ExecutionStore created the queued operation synchronously — pump it immediately.
    this.scheduleBarrierContinuation(registered);

    return registered;
  }

  planBoardUpdate(coordinatorThreadId: string, input: PlanBoardUpdateInput): PlanBoardState {
    const thread = this.requireActiveOrchestratorThread(coordinatorThreadId);
    if (!Array.isArray(input.items)) {
      throw Object.assign(new Error('plan_board_update requires an items array.'), { status: 400 });
    }

    const missionId = thread.missionId || coordinatorThreadId;
    const redactedItems = normalizeBoardItems(input.items);
    const redactedSummary = cleanBoundedText(input.summary, 4_000) || undefined;
    const updatedAt = new Date().toISOString();

    const state: PlanBoardState = {
      missionId,
      coordinatorThreadId,
      items: redactedItems,
      ...(redactedSummary ? { summary: redactedSummary } : {}),
      updatedAt,
    };
    this.planBoards.set(missionId, state);

    this.deps.eventBus.emit(Object.assign({
      id: randomUUID(),
      type: 'plan_revised' as const,
      missionId,
      planId: 'live-plan-board',
      reason: redactedSummary || `Updated plan board (${redactedItems.length} item${redactedItems.length === 1 ? '' : 's'})`,
      changedTaskIds: redactedItems
        .map((item) => item.taskId)
        .filter((value): value is string => typeof value === 'string' && value.length > 0),
      timestamp: updatedAt,
    }, {
      coordinatorThreadId,
      boardItems: redactedItems,
      ...(redactedSummary ? { summary: redactedSummary } : {}),
    }));

    return state;
  }

  async requestWorkspaceApply(
    coordinatorThreadId: string,
    args: { candidateId: string; expectedRevision: string; summary?: string },
  ): Promise<Record<string, unknown>> {
    const thread = this.requireActiveOrchestratorThread(coordinatorThreadId);
    const missionId = thread.missionId;
    if (!missionId) {
      throw Object.assign(new Error('Coordinator thread is not bound to a mission.'), { status: 400 });
    }

    const safeSummary = cleanBoundedText(args.summary, 4_000) || undefined;

    if (this.controlPlaneServices) {
      return await dispatchControlPlaneTool(
        this.controlPlaneServices,
        {
          agentInstanceId: coordinatorThreadId,
          missionId,
          taskId: coordinatorThreadId,
          role: 'orchestrator',
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        'request_workspace_apply',
        {
          candidateId: args.candidateId,
          expectedRevision: args.expectedRevision,
          ...(safeSummary ? { summary: safeSummary } : {}),
        },
      ) as Record<string, unknown>;
    }

    if (this.requestWorkspaceApplyFn) {
      return await this.requestWorkspaceApplyFn({
        missionId,
        candidateId: args.candidateId,
        expectedRevision: args.expectedRevision,
        ...(safeSummary ? { summary: safeSummary } : {}),
        requestedByAgentId: coordinatorThreadId,
        requestedByTaskId: coordinatorThreadId,
      });
    }

    throw Object.assign(new Error('Workspace apply gate is not configured.'), { status: 503 });
  }

  notifyChildAttemptTerminal(input: ChildAttemptTerminalInput): {
    workerRun: WorkerRunRecord | null;
    triggeredOperations: ContinuationOperationRecord[];
    fenced: boolean;
  } {
    if (!TERMINAL_WORKER_STATUSES.has(input.status)) {
      throw Object.assign(new Error(`Invalid terminal worker status '${input.status}'.`), { status: 400 });
    }
    const attemptId = input.attemptId?.trim();
    if (!attemptId) {
      throw Object.assign(new Error('attemptId is required.'), { status: 400 });
    }

    const redactedError = input.error ? cleanBoundedText(input.error, this.maxChildSummaryChars) : undefined;
    const redactedSummary = input.resultSummary
      ? cleanBoundedText(input.resultSummary, this.maxChildSummaryChars)
      : '';

    const sqlite = this.getSqlite();
    let targetWorkerRun: WorkerRunRecord | null = null;

    if (input.workerRunId) {
      const before = this.deps.executionStore.getWorkerRun(input.workerRunId);
      if (!before) {
        throw Object.assign(new Error(`Worker run '${input.workerRunId}' was not found.`), { status: 404 });
      }
      if (before.attemptId !== attemptId) {
        throw Object.assign(
          new Error(`Worker run '${input.workerRunId}' does not match attemptId '${attemptId}'.`),
          { status: 403 },
        );
      }
      if (input.coordinatorThreadId && before.parentThreadId !== input.coordinatorThreadId) {
        throw Object.assign(
          new Error(`Worker run '${input.workerRunId}' does not belong to coordinator thread '${input.coordinatorThreadId}'.`),
          { status: 403 },
        );
      }
      if (input.missionId !== undefined && before.missionId !== input.missionId) {
        throw Object.assign(
          new Error(`Worker run '${input.workerRunId}' does not belong to mission '${input.missionId}'.`),
          { status: 403 },
        );
      }
      const ownerThread = this.deps.executionStore.getExecutionThread(before.parentThreadId);
      if (ownerThread && ownerThread.missionId !== before.missionId) {
        throw Object.assign(
          new Error(`Worker run '${input.workerRunId}' mission binding disagrees with coordinator thread '${before.parentThreadId}'.`),
          { status: 403 },
        );
      }
      targetWorkerRun = before;
    } else if (sqlite) {
      const clauses = ['attempt_id = ?'];
      const params: unknown[] = [attemptId];
      if (input.coordinatorThreadId) {
        clauses.push('parent_thread_id = ?');
        params.push(input.coordinatorThreadId);
      }
      if (input.missionId !== undefined) {
        clauses.push('mission_id = ?');
        params.push(input.missionId);
      }
      const rows = sqlite
        .prepare(`SELECT id, parent_thread_id, mission_id FROM worker_runs WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, rowid DESC`)
        .all(...params) as Array<{ id: string; parent_thread_id: string; mission_id: string | null }>;
      if (rows.length > 1) {
        const distinctOwners = new Set(rows.map((r) => `${r.mission_id ?? ''}:${r.parent_thread_id}`));
        if (distinctOwners.size > 1) {
          throw Object.assign(
            new Error(`Attempt '${attemptId}' matches multiple worker runs across different threads or missions; supply workerRunId.`),
            { status: 409 },
          );
        }
      }
      if (rows[0]) {
        targetWorkerRun = this.deps.executionStore.getWorkerRun(rows[0].id);
      }
    }

    let workerRun: WorkerRunRecord | null = null;
    let parentThreadId: string | undefined;
    let resolvedMissionId: string | null | undefined;
    let triggeredOperations: ContinuationOperationRecord[] = [];

    if (targetWorkerRun) {
      parentThreadId = targetWorkerRun.parentThreadId;
      resolvedMissionId = targetWorkerRun.missionId;
      if (redactedSummary) {
        this.terminalSummaries.set(
          this.terminalSummaryKey(resolvedMissionId, parentThreadId, attemptId),
          redactedSummary,
        );
      }
      workerRun = this.deps.executionStore.updateWorkerRunStatus(targetWorkerRun.id, {
        status: input.status,
        outcome: input.outcome ?? input.status,
        ...(redactedError !== undefined ? { error: redactedError } : {}),
        ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
      });
    } else {
      const result = this.deps.executionStore.recordChildAttemptTerminal(
        attemptId,
        input.outcome ?? input.status,
        input.completedAt,
      );
      triggeredOperations = result.triggeredOperations;
      parentThreadId = input.coordinatorThreadId ?? triggeredOperations[0]?.coordinatorThreadId;
      if (parentThreadId) {
        const ownerThread = this.deps.executionStore.getExecutionThread(parentThreadId);
        resolvedMissionId = input.missionId ?? ownerThread?.missionId;
        if (redactedSummary) {
          this.terminalSummaries.set(
            this.terminalSummaryKey(resolvedMissionId, parentThreadId, attemptId),
            redactedSummary,
          );
        }
      }
    }

    if (!parentThreadId && workerRun) {
      parentThreadId = workerRun.parentThreadId;
    }

    if (!parentThreadId) {
      return { workerRun, triggeredOperations, fenced: false };
    }

    const thread = this.deps.executionStore.getExecutionThread(parentThreadId);
    if (!thread || thread.status === 'cancelled' || thread.status === 'deleted') {
      // Cancel any newly created or waiting ops so stale/late completions never fire.
      this.deps.executionStore.cancelPendingContinuationsForThread(
        parentThreadId,
        'Late child completion fenced after coordinator thread cancellation',
      );
      return { workerRun, triggeredOperations: [], fenced: true };
    }

    const pendingOps = this.deps.executionStore
      .listContinuationOperationsByThread(parentThreadId)
      .filter((op) => op.status === 'queued' && op.generation === thread.generation);

    // Fence operations belonging to older generations.
    const allOps = this.deps.executionStore.listContinuationOperationsByThread(parentThreadId);
    const staleQueuedOps = allOps.filter((op) => op.status === 'queued' && op.generation !== thread.generation);
    if (staleQueuedOps.length > 0 && sqlite) {
      const now = new Date().toISOString();
      const stmt = sqlite.prepare(
        "UPDATE continuation_operations SET status = 'cancelled', error = 'Stale generation fenced', updated_at = ? WHERE id = ? AND status = 'queued'",
      );
      for (const stale of staleQueuedOps) {
        stmt.run(now, stale.id);
      }
    }

    for (const op of pendingOps) {
      this.scheduleContinuationOperation(parentThreadId, op.id);
    }

    return {
      workerRun,
      triggeredOperations: pendingOps,
      fenced: false,
    };
  }

  async cancelThread(coordinatorThreadId: string, reason = 'Coordinator thread cancelled'): Promise<{
    thread: ExecutionThreadRecord | null;
    cancelledBarriers: number;
    cancelledOperations: number;
  }> {
    const existing = this.deps.executionStore.getExecutionThread(coordinatorThreadId);
    let updatedThread: ExecutionThreadRecord | null = null;

    if (existing) {
      updatedThread = this.deps.executionStore.upsertExecutionThread({
        id: existing.id,
        workspaceId: existing.workspaceId,
        missionId: existing.missionId,
        manualConversationId: existing.manualConversationId,
        parentThreadId: existing.parentThreadId,
        mode: existing.mode,
        transport: existing.transport,
        runtimeType: existing.runtimeType,
        catalogId: existing.catalogId,
        status: 'cancelled',
        generation: existing.generation + 1,
      });
    }

    const cancelled = this.deps.executionStore.cancelPendingContinuationsForThread(coordinatorThreadId, reason);
    const providerThreadId = this.providerThreads.get(coordinatorThreadId);
    this.activeBindings.delete(coordinatorThreadId);
    this.grants?.revokeAgent(coordinatorThreadId);
    await this.turnRunner.cancelThread?.({ coordinatorThreadId, providerThreadId, reason }).catch(() => undefined);

    return {
      thread: updatedThread,
      ...cancelled,
    };
  }

  async deleteThread(coordinatorThreadId: string, reason = 'Coordinator thread deleted'): Promise<void> {
    await this.cancelThread(coordinatorThreadId, reason);
    const providerThreadId = this.providerThreads.get(coordinatorThreadId);
    this.providerThreads.delete(coordinatorThreadId);
    this.activeBindings.delete(coordinatorThreadId);
    await this.turnRunner.closeThread?.({ coordinatorThreadId, providerThreadId }).catch(() => undefined);
  }

  async drainThread(coordinatorThreadId: string): Promise<void> {
    while (true) {
      const queueTail = this.threadQueues.get(coordinatorThreadId);
      const pendingSet = this.pendingPumpPromises.get(coordinatorThreadId);
      const pending = pendingSet ? [...pendingSet] : [];
      if (!queueTail && pending.length === 0) return;
      if (queueTail) await queueTail.catch(() => undefined);
      if (pending.length > 0) await Promise.allSettled(pending);
      const nextQueue = this.threadQueues.get(coordinatorThreadId);
      const nextPending = this.pendingPumpPromises.get(coordinatorThreadId);
      if (!nextQueue && (!nextPending || nextPending.size === 0)) return;
    }
  }

  getPlanBoard(missionId: string): PlanBoardState | null {
    return this.planBoards.get(missionId) ?? null;
  }

  getThreadState(coordinatorThreadId: string): {
    thread: ExecutionThreadRecord | null;
    workerRuns: WorkerRunRecord[];
    operations: ContinuationOperationRecord[];
    barriers: ContinuationBarrierRecord[];
  } {
    const thread = this.deps.executionStore.getExecutionThread(coordinatorThreadId);
    const workerRuns = this.deps.executionStore.listWorkerRunsByParent(coordinatorThreadId);
    const operations = this.deps.executionStore.listContinuationOperationsByThread(coordinatorThreadId);
    let barriers: ContinuationBarrierRecord[] = [];
    const sqlite = this.getSqlite();
    if (sqlite) {
      const rows = sqlite
        .prepare('SELECT id FROM continuation_barriers WHERE coordinator_thread_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(coordinatorThreadId) as Array<{ id: string }>;
      barriers = rows
        .map((row) => this.deps.executionStore.getContinuationBarrier(row.id))
        .filter((b): b is ContinuationBarrierRecord => b !== null);
    }
    return { thread, workerRuns, operations, barriers };
  }

  async close(): Promise<void> {
    this.closing = true;
    // Drain any queued startup/turn tasks first so late startups observe this.closing and abort cleanly.
    const queued = [...this.threadQueues.values()];
    if (queued.length > 0) {
      await Promise.allSettled(queued);
    }
    const threadIds = new Set<string>([
      ...this.providerThreads.keys(),
      ...this.activeBindings.keys(),
      ...this.initializingThreads,
    ]);
    for (const threadId of threadIds) {
      const providerThreadId = this.providerThreads.get(threadId);
      this.grants?.revokeAgent(threadId);
      try {
        await this.turnRunner.closeThread?.({ coordinatorThreadId: threadId, providerThreadId });
        this.providerThreads.delete(threadId);
        this.activeBindings.delete(threadId);
        this.initializingThreads.delete(threadId);
      } catch {
        // Leave surviving session tracked if termination failed.
      }
    }
    await (this.turnRunner as { closeAll?: () => Promise<void> }).closeAll?.().catch(() => undefined);
  }

  private getSqlite(): Database.Database | undefined {
    return this.deps.sqlite ?? (this.deps.executionStore as unknown as { sqlite?: Database.Database }).sqlite;
  }

  private terminalSummaryKey(
    missionId: string | null | undefined,
    coordinatorThreadId: string,
    attemptId: string,
  ): string {
    return `${missionId ?? ''}:${coordinatorThreadId}:${attemptId}`;
  }

  private scheduleContinuationOperation(coordinatorThreadId: string, operationId: string): void {
    if (this.scheduledOperationIds.has(operationId)) return;
    this.scheduledOperationIds.add(operationId);

    const promise = this.enqueueThreadTask(coordinatorThreadId, async () => {
      await this.pumpContinuationOperation(coordinatorThreadId, operationId);
    });

    let set = this.pendingPumpPromises.get(coordinatorThreadId);
    if (!set) {
      set = new Set();
      this.pendingPumpPromises.set(coordinatorThreadId, set);
    }

    // P2-05: Attach explicit rejection handler so pre-dispatch or scheduler failures never emit unhandledRejection.
    const trackedPromise = promise
      .catch((error: unknown) => {
        const safeError = cleanBoundedText(error instanceof Error ? error.message : String(error), 1_000)
          || 'Continuation scheduler failed unexpectedly';
        try {
          const op = this.deps.executionStore.getContinuationOperation(operationId);
          if (op && (op.status === 'queued' || op.status === 'claimed' || op.status === 'dispatched')) {
            this.deps.executionStore.markContinuationReconcileRequired(operationId, safeError);
          }
        } catch {
          // Best effort state transition.
        }
        console.error('[LiveCoordinatorV4] Continuation pump error:', safeError);
      })
      .finally(() => {
        this.scheduledOperationIds.delete(operationId);
        set?.delete(trackedPromise);
        if (set && set.size === 0) {
          this.pendingPumpPromises.delete(coordinatorThreadId);
        }
      });

    set.add(trackedPromise);
  }

  private async pumpContinuationOperation(coordinatorThreadId: string, operationId: string): Promise<void> {
    const preCheckThread = this.deps.executionStore.getExecutionThread(coordinatorThreadId);
    if (!preCheckThread || preCheckThread.status === 'cancelled' || preCheckThread.status === 'deleted') {
      this.deps.executionStore.cancelPendingContinuationsForThread(
        coordinatorThreadId,
        'Continuation fenced because thread is cancelled',
      );
      return;
    }

    const claimed = this.deps.executionStore.claimContinuationOperation(operationId);
    if (!claimed) return;

    const latestThread = this.deps.executionStore.getExecutionThread(coordinatorThreadId);
    const sqlite = this.getSqlite();

    try {
      // Re-check generation and cancellation after claiming, strictly before dispatch.
      if (
        !latestThread
        || latestThread.status === 'cancelled'
        || latestThread.status === 'deleted'
        || latestThread.generation !== claimed.generation
      ) {
        if (sqlite) {
          sqlite
            .prepare("UPDATE continuation_operations SET status = 'cancelled', error = 'Stale generation or cancelled thread', updated_at = ? WHERE id = ? AND status = 'claimed'")
            .run(new Date().toISOString(), claimed.id);
        } else {
          this.deps.executionStore.cancelPendingContinuationsForThread(
            coordinatorThreadId,
            'Stale generation or cancelled thread',
          );
        }
        return;
      }

      const providerThreadId = this.providerThreads.get(coordinatorThreadId);
      const binding = this.activeBindings.get(coordinatorThreadId);
      if (
        !providerThreadId
        || !binding
        || binding.providerThreadId !== providerThreadId
        || binding.workspaceId !== latestThread.workspaceId
        || binding.missionId !== (latestThread.missionId ?? '')
        || binding.generation !== latestThread.generation
      ) {
        this.deps.executionStore.markContinuationReconcileRequired(
          claimed.id,
          `No matching active provider thread binding for coordinator '${coordinatorThreadId}'.`,
        );
        return;
      }

      const prompt = this.buildRedactedContinuationPrompt(latestThread, claimed);

      // Mark dispatched right before submitting across the provider RPC boundary so
      // any subsequent ambiguous drop transitions to `reconcile_required`.
      const dispatched = this.deps.executionStore.markContinuationDispatched(claimed.id);
      if (!dispatched) return;

      const turnResult = await this.turnRunner.submitTurn({
        coordinatorThreadId,
        providerThreadId,
        missionId: latestThread.missionId ?? '',
        generation: claimed.generation,
        kind: 'continuation',
        prompt,
        operationId: claimed.id,
        barrierId: claimed.barrierId,
      });

      if (sqlite && turnResult.providerTurnId) {
        try {
          sqlite
            .prepare('UPDATE continuation_operations SET provider_turn_id = COALESCE(provider_turn_id, ?) WHERE id = ?')
            .run(turnResult.providerTurnId, claimed.id);
        } catch {
          // Optional metadata enrichment.
        }
      }

      const storeWithCompat = this.deps.executionStore as ExecutionStore & {
        markContinuationCompleted?: (id: string) => ContinuationOperationRecord | null;
      };
      if (typeof storeWithCompat.markContinuationDelivered === 'function') {
        storeWithCompat.markContinuationDelivered(claimed.id);
      } else if (typeof storeWithCompat.markContinuationCompleted === 'function') {
        storeWithCompat.markContinuationCompleted(claimed.id);
      }
    } catch (error: any) {
      const safeError = cleanBoundedText(error?.message || String(error), 1_000)
        || 'Ambiguous continuation turn failure';
      this.deps.executionStore.markContinuationReconcileRequired(claimed.id, safeError);

      if (latestThread?.missionId) {
        this.deps.eventBus.emit({
          id: randomUUID(),
          type: 'agent_error',
          missionId: latestThread.missionId,
          taskId: coordinatorThreadId,
          agentInstanceId: coordinatorThreadId,
          error: safeError,
          timestamp: new Date().toISOString(),
        });
      }
    }
  }

  private buildRedactedContinuationPrompt(
    thread: ExecutionThreadRecord,
    operation: ContinuationOperationRecord,
  ): string {
    const workerRuns = this.deps.executionStore.listWorkerRunsByParent(thread.id);
    const sqlite = this.getSqlite();
    if (!sqlite) {
      throw Object.assign(
        new Error(`Continuation dependency lookup unavailable for barrier '${operation.barrierId}'.`),
        { status: 503 },
      );
    }

    let dependencyAttemptIds: string[] = [];
    try {
      const depRows = sqlite
        .prepare('SELECT child_attempt_id FROM continuation_dependencies WHERE barrier_id = ? ORDER BY rowid ASC')
        .all(operation.barrierId) as Array<{ child_attempt_id: string }>;
      dependencyAttemptIds = depRows.map((row) => row.child_attempt_id);
    } catch (error) {
      throw new Error(
        `Continuation dependency lookup failed for barrier '${operation.barrierId}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // P1-03: Never broaden continuation context to all terminal workers on empty/missing dependency rows.
    if (dependencyAttemptIds.length === 0) {
      throw new Error(`No continuation dependency rows found for barrier '${operation.barrierId}'.`);
    }

    const ownedByAttempt = new Map<string, WorkerRunRecord>();
    for (const run of workerRuns) {
      if (run.parentThreadId === thread.id && run.missionId === thread.missionId) {
        ownedByAttempt.set(run.attemptId, run);
      }
    }

    const relevantWorkers: WorkerRunRecord[] = [];
    for (const attemptId of dependencyAttemptIds) {
      const matched = ownedByAttempt.get(attemptId);
      if (!matched) {
        throw new Error(
          `Continuation dependency '${attemptId}' is missing or not owned by thread '${thread.id}' / mission '${thread.missionId ?? ''}'.`,
        );
      }
      relevantWorkers.push(matched);
    }

    const lines: string[] = [
      `[CONTINUATION BARRIER SATISFIED]`,
      `Coordinator Thread: ${thread.id} (generation ${operation.generation})`,
      `Barrier ID: ${operation.barrierId}`,
      'Child worker results (redacted & bounded):',
    ];

    for (const run of relevantWorkers) {
      const safeName = cleanBoundedText(run.name, 120) || run.id;
      const safeRole = cleanBoundedText(run.canonicalRole, 40) || 'worker';
      const safeOutcome = cleanBoundedText(run.outcome || run.status, 64) || run.status;
      const rawSummary = this.terminalSummaries.get(
        this.terminalSummaryKey(thread.missionId, thread.id, run.attemptId),
      );
      const safeSummary = rawSummary ? cleanBoundedText(rawSummary, this.maxChildSummaryChars) : '';
      const safeError = run.error ? cleanBoundedText(run.error, this.maxChildSummaryChars) : '';

      const parts = [
        `- ${safeName} (${safeRole}, attempt=${run.attemptId}): status=${safeOutcome}`,
        ...(safeSummary ? [`summary=${JSON.stringify(safeSummary)}`] : []),
        ...(safeError ? [`error=${JSON.stringify(safeError)}`] : []),
      ];
      lines.push(parts.join(' | '));
    }

    lines.push('Proceed with the next orchestration step using your MCP tools.');

    const redacted = redactSensitiveString(lines.join('\n'));
    return redacted.length > this.maxPromptChars
      ? `${redacted.slice(0, this.maxPromptChars - 16)}\n...[TRUNCATED]`
      : redacted;
  }

  private requireActiveOrchestratorThread(coordinatorThreadId: string): ExecutionThreadRecord {
    const thread = this.deps.executionStore.getExecutionThread(coordinatorThreadId);
    if (!thread) {
      throw Object.assign(new Error(`Coordinator thread '${coordinatorThreadId}' was not found.`), { status: 404 });
    }
    if (thread.mode !== 'orchestrator') {
      throw Object.assign(new Error(`Execution thread '${coordinatorThreadId}' is not an orchestrator thread.`), { status: 403 });
    }
    if (thread.status === 'cancelled' || thread.status === 'deleted') {
      throw Object.assign(new Error(`Coordinator thread '${coordinatorThreadId}' is ${thread.status}.`), { status: 409 });
    }
    return thread;
  }

  private enqueueThreadTask<T>(coordinatorThreadId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.threadQueues.get(coordinatorThreadId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    const tail = next.then(() => undefined, () => undefined);
    this.threadQueues.set(coordinatorThreadId, tail);
    void tail.finally(() => {
      if (this.threadQueues.get(coordinatorThreadId) === tail) {
        this.threadQueues.delete(coordinatorThreadId);
      }
    });
    return next;
  }
}

import type { ChildProcess } from 'child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { parseAntigravityStreamLine, type AntigravityParsedEvent } from './antigravity-stream';
import {
  redactSecrets,
  sanitizedChildEnv,
  spawnHiddenChecked,
  terminateProcessTree,
} from '../runtime-utils';

export const MAX_STREAM_BUFFER_CHARS = 2 * 1024 * 1024;
export const MAX_TURN_OUTPUT_CHARS = 512 * 1024;
export const MAX_QUEUED_TURNS = 16;
const MAX_STDERR_CHARS = 8_000;
const STDERR_CARRYOVER_HOLD_CHARS = 256;
const REDACT_BOUNDARY_WINDOW_CHARS = 256;
const PROCESS_EXIT_STREAM_DRAIN_MS = 150;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;

export interface AntigravityStreamContext {
  profileId: string;
  canonicalCwd: string;
  policyFingerprint: string;
  model: string;
  role: string;
  missionId: string;
  controlPlaneKey: string;
}

function isNonEmptyContextField(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function hasCompleteAntigravityContext(
  context: Partial<AntigravityStreamContext> | undefined,
): context is AntigravityStreamContext {
  return Boolean(
    context
    && isNonEmptyContextField(context.profileId)
    && isNonEmptyContextField(context.canonicalCwd)
    && isNonEmptyContextField(context.policyFingerprint)
    && isNonEmptyContextField(context.model)
    && isNonEmptyContextField(context.role)
    && isNonEmptyContextField(context.missionId)
    && isNonEmptyContextField(context.controlPlaneKey),
  );
}

function appendBoundedTurnOutput(current: string, addition: string, isDelta: boolean): string {
  if (!addition) return current;
  if (isDelta) {
    if (current.length >= MAX_TURN_OUTPUT_CHARS) return current;
    const prefixEnd = Math.max(0, current.length - REDACT_BOUNDARY_WINDOW_CHARS);
    const prefix = current.slice(0, prefixEnd);
    const redactedTail = redactSecrets(current.slice(prefixEnd) + addition);
    const combined = prefix + redactedTail;
    return combined.length <= MAX_TURN_OUTPUT_CHARS ? combined : combined.slice(0, MAX_TURN_OUTPUT_CHARS);
  }
  if (!current || addition.startsWith(current)) {
    const redacted = redactSecrets(addition);
    return redacted.length <= MAX_TURN_OUTPUT_CHARS ? redacted : redacted.slice(0, MAX_TURN_OUTPUT_CHARS);
  }
  if (current.endsWith(addition)) {
    return current;
  }
  if (current.length >= MAX_TURN_OUTPUT_CHARS) return current;
  const prefixEnd = Math.max(0, current.length - REDACT_BOUNDARY_WINDOW_CHARS);
  const prefix = current.slice(0, prefixEnd);
  const redactedTail = redactSecrets(current.slice(prefixEnd) + addition);
  const combined = prefix + redactedTail;
  return combined.length <= MAX_TURN_OUTPUT_CHARS ? combined : combined.slice(0, MAX_TURN_OUTPUT_CHARS);
}

export type AntigravityTurnQueuePolicy = 'queue' | 'reject';
export type AntigravityTransportState = 'idle' | 'starting' | 'ready' | 'running_turn' | 'closing' | 'closed';

export type AntigravityTransportTerminalOutcome =
  | { kind: 'completed'; result: string; providerSessionId?: string }
  | { kind: 'cancelled'; reason: string; providerSessionId?: string }
  | { kind: 'failed'; error: string; exitCode?: number | null; providerSessionId?: string };

export interface AntigravityTurnResult {
  content: string;
  providerSessionId?: string;
  resultEvent?: Extract<AntigravityParsedEvent, { kind: 'result' }>;
}

export interface AntigravityTurnOptions {
  profileId?: string;
  cwd?: string;
  policyFingerprint?: string;
  model?: string;
  role?: string;
  missionId?: string;
  controlPlaneKey?: string;
  onLine?: (line: string, parsed: AntigravityParsedEvent) => void;
  onEvent?: (parsed: AntigravityParsedEvent) => void;
}

export interface AntigravityStreamTransportOptions {
  executable: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  profileId: string;
  policyFingerprint: string;
  canonicalCwd?: string;
  model?: string;
  role?: string;
  missionId?: string;
  controlPlaneKey?: string;
  queuePolicy?: AntigravityTurnQueuePolicy;
  handshakeTimeoutMs?: number;
  spawnProcess?: typeof spawnHiddenChecked;
  terminateProcess?: typeof terminateProcessTree;
  onLine?: (line: string, parsed: AntigravityParsedEvent) => void;
  onEvent?: (parsed: AntigravityParsedEvent) => void;
  onHandshake?: (providerSessionId?: string) => void;
  onStderr?: (chunk: string) => void;
  onWarning?: (message: string) => void;
  onTerminal?: (outcome: AntigravityTransportTerminalOutcome) => void;
}

interface PendingTurn {
  prompt: string;
  options?: AntigravityTurnOptions;
  accumulatedContent: string;
  settled: boolean;
  resolve: (result: AntigravityTurnResult) => void;
  reject: (error: Error) => void;
}

/** Normalizes workspace directories via native realpath so symlinks and relative segments match consistently. */
export function canonicalizeAntigravityCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    let current = resolved;
    const tail: string[] = [];
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        try {
          return fs.realpathSync(resolved);
        } catch {
          return resolved;
        }
      }
      tail.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync.native(current), ...tail);
      } catch {
        // Walk up until an existing ancestor can be canonicalized.
      }
    }
  }
}

/** Enforces the invariant that Antigravity CLI invocations never receive `--effort`. */
export function assertNoAntigravityEffortFlag(args: readonly string[]): void {
  for (const arg of args) {
    if (arg === '--effort' || arg.startsWith('--effort=')) {
      throw new Error('Antigravity CLI does not accept `--effort`; encode reasoning in `--model` instead.');
    }
  }
}

/** Builds persistent `--input-format stream-json --output-format stream-json` CLI args while rejecting `--effort`. */
export function buildAntigravityStreamArgs(extraArgs: readonly string[] = []): string[] {
  assertNoAntigravityEffortFlag(extraArgs);
  const filtered: string[] = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i];
    if (arg === '--input-format' || arg === '--output-format' || arg === '--print' || arg === '-p') {
      if (i + 1 < extraArgs.length && !extraArgs[i + 1].startsWith('-')) {
        i += 1;
      }
      continue;
    }
    if (
      arg.startsWith('--input-format=')
      || arg.startsWith('--output-format=')
      || arg.startsWith('--print=')
    ) {
      continue;
    }
    filtered.push(arg);
  }
  return ['--input-format', 'stream-json', '--output-format', 'stream-json', ...filtered];
}

function extractSessionEventId(parsed: AntigravityParsedEvent): string | undefined {
  if (parsed.kind === 'init') {
    return parsed.conversationId;
  }
  if (parsed.kind === 'result') {
    return parsed.conversationId;
  }
  if (parsed.kind === 'unknown' && (parsed.eventName === 'session' || parsed.raw?.type === 'session' || parsed.raw?.event === 'session')) {
    const sessionObj = parsed.raw.session && typeof parsed.raw.session === 'object' ? parsed.raw.session : undefined;
    const candidate = parsed.raw.conversation_id
      ?? parsed.raw.session_id
      ?? sessionObj?.conversation_id
      ?? sessionObj?.session_id
      ?? sessionObj?.id;
    return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
  }
  return undefined;
}

function isHandshakeEvent(parsed: AntigravityParsedEvent): boolean {
  if (parsed.kind === 'init') return true;
  return parsed.kind === 'unknown'
    && (parsed.eventName === 'session' || parsed.raw?.type === 'session' || parsed.raw?.event === 'session');
}

/**
 * Single-owner persistent NDJSON transport for `antigravity --input-format stream-json --output-format stream-json`.
 * Manages spawn preconditions, UTF-8 chunked line framing, handshake/session tracking,
 * serialized turn execution, and deterministic process-tree cancellation.
 */
export class AntigravityStreamTransport {
  readonly profileId: string;
  readonly canonicalCwd: string;
  readonly policyFingerprint: string;
  readonly model: string;
  readonly role: string;
  readonly missionId: string;
  readonly controlPlaneKey: string;
  readonly queuePolicy: AntigravityTurnQueuePolicy;

  private readonly executable: string;
  private readonly baseArgs: string[];
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly handshakeTimeoutMs: number;
  private readonly spawnProcess: typeof spawnHiddenChecked;
  private readonly terminateProcess: typeof terminateProcessTree;

  private child?: ChildProcess;
  private state: AntigravityTransportState = 'idle';
  private providerSessionId?: string;
  private handshakeReceived = false;
  private handshakeWaiters: Array<{ resolve: (id?: string) => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }> = [];

  private startPromise?: Promise<void>;
  private cancelPromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private cancelled = false;
  private terminalEmitted = false;

  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');
  private lineBuffer = '';
  private droppingOversizedLine = false;
  private stderrBuffer = '';
  private stderrCarryover = '';
  private stderrInPemBlock = false;
  private exitDrainTimer?: ReturnType<typeof setTimeout>;

  private activeTurn: PendingTurn | null = null;
  private turnQueue: PendingTurn[] = [];

  constructor(private readonly options: AntigravityStreamTransportOptions) {
    assertNoAntigravityEffortFlag(options.args ?? []);
    this.executable = options.executable;
    this.baseArgs = [...(options.args ?? [])];
    this.cwd = options.cwd;
    this.canonicalCwd = options.canonicalCwd?.trim()
      ? options.canonicalCwd.trim()
      : (options.cwd?.trim() ? canonicalizeAntigravityCwd(options.cwd) : '');
    this.profileId = options.profileId?.trim() || '';
    this.policyFingerprint = options.policyFingerprint?.trim() || '';
    this.model = options.model?.trim() || '';
    this.role = options.role?.trim() || '';
    this.missionId = options.missionId?.trim() || '';
    this.controlPlaneKey = options.controlPlaneKey?.trim() || '';
    this.env = {
      ...sanitizedChildEnv(process.env),
      GIT_OPTIONAL_LOCKS: '0',
      ...options.env,
    };
    this.queuePolicy = options.queuePolicy ?? 'queue';
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.spawnProcess = options.spawnProcess ?? spawnHiddenChecked;
    this.terminateProcess = options.terminateProcess ?? terminateProcessTree;
  }

  get transportState(): AntigravityTransportState {
    return this.state;
  }

  get sessionId(): string | undefined {
    return this.providerSessionId;
  }

  get isReady(): boolean {
    return this.isAlive && (this.state === 'ready' || this.state === 'running_turn');
  }

  get hasHandshake(): boolean {
    return this.handshakeReceived;
  }

  get isTurnActive(): boolean {
    return this.activeTurn !== null;
  }

  get queuedTurnCount(): number {
    return this.turnQueue.length;
  }

  get isAlive(): boolean {
    return Boolean(
      this.child
      && !this.cancelled
      && this.state !== 'closing'
      && this.state !== 'closed'
      && this.child.exitCode === null
      && this.child.signalCode === null
      && !this.child.killed
      && this.child.stdin
      && !this.child.stdin.destroyed
      && !this.child.stdin.writableEnded,
    );
  }

  get processPid(): number | undefined {
    return this.child?.pid;
  }

  matchesContext(context: Partial<AntigravityStreamContext>): boolean {
    if (!this.isAlive) return false;
    const own: Partial<AntigravityStreamContext> = {
      profileId: this.profileId,
      canonicalCwd: this.canonicalCwd,
      policyFingerprint: this.policyFingerprint,
      model: this.model,
      role: this.role,
      missionId: this.missionId,
      controlPlaneKey: this.controlPlaneKey,
    };
    if (!hasCompleteAntigravityContext(own) || !hasCompleteAntigravityContext(context)) {
      return false;
    }
    return (
      own.profileId === context.profileId
      && own.canonicalCwd === context.canonicalCwd
      && own.policyFingerprint === context.policyFingerprint
      && own.model === context.model
      && own.role === context.role
      && own.missionId === context.missionId
      && own.controlPlaneKey === context.controlPlaneKey
    );
  }

  private isClosingOrClosed(): boolean {
    return this.cancelled || this.state === 'closing' || this.state === 'closed';
  }

  /** Spawns the persistent `agy` process and optionally waits for the initial handshake event. */
  async start(startOptions: { waitForHandshake?: boolean; handshakeTimeoutMs?: number } = {}): Promise<void> {
    if (this.isClosingOrClosed()) {
      throw new Error('Antigravity stream transport is closed.');
    }
    if (this.startPromise) {
      await this.startPromise;
      if (this.isClosingOrClosed()) {
        throw new Error('Antigravity stream transport is closed.');
      }
      if (startOptions.waitForHandshake && !this.handshakeReceived) {
        await this.waitForHandshake(startOptions.handshakeTimeoutMs ?? this.handshakeTimeoutMs);
      }
      return;
    }

    this.state = 'starting';
    this.startPromise = this.spawnAndAttach();
    try {
      await this.startPromise;
      if (this.isClosingOrClosed()) {
        throw new Error('Antigravity stream transport is closed.');
      }
      if (startOptions.waitForHandshake && !this.handshakeReceived) {
        await this.waitForHandshake(startOptions.handshakeTimeoutMs ?? this.handshakeTimeoutMs);
      }
    } catch (error) {
      await this.cleanupOwnedResources({ graceful: false });
      throw error;
    }
  }

  /** Waits until an `init` or `session` handshake event is received from stdout. */
  async waitForHandshake(timeoutMs = this.handshakeTimeoutMs): Promise<string | undefined> {
    if (this.handshakeReceived) return this.providerSessionId;
    if (this.cancelled || this.state === 'closing' || this.state === 'closed') {
      throw new Error('Antigravity stream transport closed before handshake completed.');
    }
    return new Promise<string | undefined>((resolve, reject) => {
      const entry: { resolve: (id?: string) => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> } = {
        resolve: (id?: string) => {
          if (entry.timer) clearTimeout(entry.timer);
          resolve(id);
        },
        reject: (err: Error) => {
          if (entry.timer) clearTimeout(entry.timer);
          reject(err);
        },
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const idx = this.handshakeWaiters.indexOf(entry);
          if (idx >= 0) this.handshakeWaiters.splice(idx, 1);
          reject(new Error(`Antigravity stream handshake timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.handshakeWaiters.push(entry);
    });
  }

  /** Sends a turn prompt over live NDJSON stdin, serializing or rejecting concurrent turns per `queuePolicy`. */
  async sendTurn(prompt: string, turnOptions?: AntigravityTurnOptions): Promise<AntigravityTurnResult> {
    if (typeof prompt !== 'string' || !prompt.length) {
      throw new Error('Antigravity turn prompt must be a non-empty string.');
    }
    if (this.cancelled || this.state === 'closing' || this.state === 'closed') {
      throw new Error('Antigravity stream transport is closed.');
    }
    if (turnOptions) {
      if (
        (turnOptions.profileId !== undefined && (!turnOptions.profileId.trim() || turnOptions.profileId.trim() !== this.profileId))
        || (turnOptions.cwd !== undefined && (!turnOptions.cwd.trim() || canonicalizeAntigravityCwd(turnOptions.cwd) !== this.canonicalCwd))
        || (turnOptions.policyFingerprint !== undefined && (!turnOptions.policyFingerprint.trim() || turnOptions.policyFingerprint.trim() !== this.policyFingerprint))
        || (turnOptions.model !== undefined && (!turnOptions.model.trim() || turnOptions.model.trim() !== this.model))
        || (turnOptions.role !== undefined && (!turnOptions.role.trim() || turnOptions.role.trim() !== this.role))
        || (turnOptions.missionId !== undefined && (!turnOptions.missionId.trim() || turnOptions.missionId.trim() !== this.missionId))
        || (turnOptions.controlPlaneKey !== undefined && (!turnOptions.controlPlaneKey.trim() || turnOptions.controlPlaneKey.trim() !== this.controlPlaneKey))
      ) {
        throw new Error('Antigravity stream transport context mismatch; refusing cross-context continuation.');
      }
    }

    if (this.state === 'idle' || this.state === 'starting') {
      await this.start();
    }
    if (!this.isAlive) {
      throw new Error('Antigravity stream transport is no longer alive.');
    }

    if (this.activeTurn && this.queuePolicy === 'reject') {
      throw new Error('Antigravity stream transport already has an active turn.');
    }
    if (this.activeTurn && this.turnQueue.length >= MAX_QUEUED_TURNS) {
      throw new Error(`Antigravity stream transport turn queue limit (${MAX_QUEUED_TURNS}) exceeded.`);
    }

    return new Promise<AntigravityTurnResult>((resolve, reject) => {
      const turn: PendingTurn = {
        prompt,
        options: turnOptions,
        accumulatedContent: '',
        settled: false,
        resolve,
        reject,
      };
      if (this.activeTurn) {
        this.turnQueue.push(turn);
        return;
      }
      this.dispatchTurn(turn);
    });
  }

  /** Cancels any active/queued turns and terminates the owned child process tree idempotently. */
  async cancel(reason = 'Antigravity stream transport cancelled'): Promise<void> {
    if (this.cancelPromise) return this.cancelPromise;
    this.cancelled = true;
    this.state = 'closing';

    this.cancelPromise = (async () => {
      const cancelError = new Error(reason);
      this.rejectHandshakeWaiters(cancelError);
      this.failPendingTurns(cancelError);
      this.emitTerminalOnce({
        kind: 'cancelled',
        reason,
        ...(this.providerSessionId ? { providerSessionId: this.providerSessionId } : {}),
      });
      if (this.startPromise) {
        await this.startPromise.catch(() => undefined);
      }
      await this.cleanupOwnedResources({ graceful: false });
    })();

    return this.cancelPromise;
  }

  /** Gracefully closes the transport when idle, falling back to tree termination if it does not exit promptly. */
  async close(): Promise<void> {
    if (this.state === 'closed') return;
    if (this.activeTurn || this.turnQueue.length > 0) {
      await this.cancel('Antigravity stream transport closed while turns were pending');
      return;
    }
    if (this.closePromise) return this.closePromise;
    this.state = 'closing';
    this.closePromise = (async () => {
      if (this.startPromise) {
        await this.startPromise.catch(() => undefined);
      }
      await this.cleanupOwnedResources({ graceful: true });
    })();
    return this.closePromise;
  }

  private async cleanupOwnedResources(options: { graceful: boolean }): Promise<void> {
    if (this.exitDrainTimer) {
      clearTimeout(this.exitDrainTimer);
      this.exitDrainTimer = undefined;
    }
    const child = this.child;
    if (child) {
      await this.terminateAndCleanupChild(child, options);
    }
    this.state = 'closed';
  }

  private async terminateAndCleanupChild(child: ChildProcess, options: { graceful: boolean }): Promise<void> {
    try {
      if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    } catch {
      // Ignore already-closed stdin.
    }
    if (options.graceful && !this.cancelled && child.exitCode === null && child.signalCode === null) {
      const exited = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          child.off('close', onClose);
          resolve(false);
        }, 750);
        timer.unref?.();
        const onClose = () => {
          clearTimeout(timer);
          resolve(true);
        };
        child.once('close', onClose);
      });
      if (exited) {
        this.cleanupChildStreams(child);
        return;
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        await this.terminateProcess(child);
      } catch {
        await this.terminateProcess(child, true).catch(() => undefined);
      }
    }
    this.cleanupChildStreams(child);
  }

  private async spawnAndAttach(): Promise<void> {
    const spawnArgs = buildAntigravityStreamArgs(this.baseArgs);
    const child = await this.spawnProcess(this.executable, spawnArgs, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (this.isClosingOrClosed()) {
      await this.terminateAndCleanupChild(child, { graceful: false });
      throw new Error('Antigravity stream transport cancelled during startup.');
    }
    this.child = child;
    child.stdin?.on('error', () => undefined);

    child.stdout?.on('data', (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      this.handleStderrText(this.stderrDecoder.write(chunk), false);
    });
    child.on('error', (error) => {
      this.handleChildFailure(redactSecrets(error.message), child.exitCode);
    });
    child.on('exit', (code, signal) => {
      if (this.exitDrainTimer) clearTimeout(this.exitDrainTimer);
      this.exitDrainTimer = setTimeout(() => {
        this.finalizeOnProcessExit(code, signal);
      }, PROCESS_EXIT_STREAM_DRAIN_MS);
      this.exitDrainTimer.unref?.();
    });
    child.on('close', (code, signal) => {
      this.finalizeOnProcessExit(code, signal);
    });

    // Yield one microtask so immediate child exit/error events surface before reporting ready.
    await Promise.resolve();
    if (this.isClosingOrClosed() || child.exitCode !== null || child.signalCode !== null) {
      this.handleStderrText(this.stderrDecoder.end(), true);
      const detail = this.stderrBuffer.trim();
      await this.terminateAndCleanupChild(child, { graceful: false });
      throw new Error(detail ? `Antigravity stream process exited during startup: ${detail}` : 'Antigravity stream process exited during startup.');
    }
    this.state = 'ready';
  }

  private redactStderrLines(text: string): string {
    const lines = text.split(/(?<=\n)/);
    let out = '';
    for (const line of lines) {
      if (this.stderrInPemBlock) {
        const endMatch = /-----END [A-Z0-9 ]*PRIVATE KEY-----/i.exec(line);
        if (endMatch) {
          this.stderrInPemBlock = false;
          const afterEnd = line.slice(endMatch.index + endMatch[0].length);
          out += redactSecrets(afterEnd);
        }
        continue;
      }
      const beginMatch = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----/i.exec(line);
      if (beginMatch) {
        const before = line.slice(0, beginMatch.index);
        const afterBegin = line.slice(beginMatch.index + beginMatch[0].length);
        const endMatch = /-----END [A-Z0-9 ]*PRIVATE KEY-----/i.exec(afterBegin);
        if (endMatch) {
          const afterEnd = afterBegin.slice(endMatch.index + endMatch[0].length);
          out += `${redactSecrets(before)}[REDACTED_PEM_KEY]${redactSecrets(afterEnd)}`;
        } else {
          this.stderrInPemBlock = true;
          out += `${redactSecrets(before)}[REDACTED_PEM_KEY]\n`;
        }
        continue;
      }
      out += redactSecrets(line);
    }
    return out;
  }

  private handleStderrText(decoded: string, flush = false): void {
    const combined = this.stderrCarryover + decoded;
    if (!combined) return;
    this.stderrCarryover = '';

    if (flush) {
      const redacted = this.redactStderrLines(combined);
      if (redacted) {
        this.stderrBuffer = `${this.stderrBuffer}${redacted}`.slice(-MAX_STDERR_CHARS);
        this.options.onStderr?.(redacted);
      }
      return;
    }

    const lastNewline = combined.lastIndexOf('\n');
    if (lastNewline >= 0) {
      const complete = combined.slice(0, lastNewline + 1);
      this.stderrCarryover = combined.slice(lastNewline + 1);
      const redacted = this.redactStderrLines(complete);
      if (redacted) {
        this.stderrBuffer = `${this.stderrBuffer}${redacted}`.slice(-MAX_STDERR_CHARS);
        this.options.onStderr?.(redacted);
      }
      if (this.stderrCarryover.length > MAX_STDERR_CHARS) {
        const overflow = this.stderrCarryover;
        this.stderrCarryover = '';
        this.flushOversizedStderrPartial(overflow);
      }
      return;
    }

    if (combined.length > MAX_STDERR_CHARS) {
      this.flushOversizedStderrPartial(combined);
    } else {
      this.stderrCarryover = combined;
    }
  }

  private flushOversizedStderrPartial(text: string): void {
    const redacted = this.redactStderrLines(text);
    const holdLen = Math.min(STDERR_CARRYOVER_HOLD_CHARS, Math.floor(MAX_STDERR_CHARS / 4));
    if (redacted.length <= holdLen) {
      this.stderrCarryover = redacted;
      return;
    }
    const splitLimit = redacted.length - holdLen;
    const lastWs = redacted.lastIndexOf(' ', splitLimit);
    const cutIdx = lastWs > 0 ? lastWs + 1 : splitLimit;
    const emitPart = redacted.slice(0, cutIdx);
    this.stderrCarryover = redacted.slice(cutIdx).slice(-MAX_STDERR_CHARS);
    if (emitPart) {
      this.stderrBuffer = `${this.stderrBuffer}${emitPart}`.slice(-MAX_STDERR_CHARS);
      this.options.onStderr?.(emitPart);
    }
  }

  private handleStdoutChunk(chunk: Buffer): void {
    if (this.cancelled || this.state === 'closing' || this.state === 'closed') return;
    const decoded = this.stdoutDecoder.write(chunk);
    if (!decoded) return;
    let combined = this.lineBuffer + decoded;
    this.lineBuffer = '';

    while (combined.length > 0) {
      const newlineIdx = combined.indexOf('\n');
      if (newlineIdx === -1) {
        if (this.droppingOversizedLine) {
          return;
        }
        if (combined.length > MAX_STREAM_BUFFER_CHARS) {
          this.droppingOversizedLine = true;
          this.lineBuffer = '';
          this.options.onWarning?.(`Dropped oversized Antigravity NDJSON line exceeding ${MAX_STREAM_BUFFER_CHARS} chars.`);
          return;
        }
        this.lineBuffer = combined;
        return;
      }

      let rawLine = combined.slice(0, newlineIdx);
      combined = combined.slice(newlineIdx + 1);
      if (rawLine.endsWith('\r')) rawLine = rawLine.slice(0, -1);

      if (this.droppingOversizedLine) {
        this.droppingOversizedLine = false;
        continue;
      }
      if (rawLine.length > MAX_STREAM_BUFFER_CHARS) {
        this.options.onWarning?.(`Dropped oversized Antigravity NDJSON line exceeding ${MAX_STREAM_BUFFER_CHARS} chars.`);
        continue;
      }
      this.processStdoutLine(rawLine);
    }
  }

  private flushStdoutTail(): void {
    const tail = this.stdoutDecoder.end();
    if (tail && !this.droppingOversizedLine) {
      if (this.lineBuffer.length + tail.length <= MAX_STREAM_BUFFER_CHARS) {
        this.lineBuffer += tail;
      } else {
        this.droppingOversizedLine = true;
        this.lineBuffer = '';
      }
    }
    this.handleStderrText(this.stderrDecoder.end(), true);
    if (!this.droppingOversizedLine && this.lineBuffer.trim()) {
      const finalLine = this.lineBuffer.replace(/\r$/, '');
      this.lineBuffer = '';
      this.processStdoutLine(finalLine);
    } else {
      this.lineBuffer = '';
      this.droppingOversizedLine = false;
    }
  }

  private processStdoutLine(line: string): void {
    if (!line.trim() || this.cancelled) return;
    const parsed = parseAntigravityStreamLine(line);
    const extractedId = extractSessionEventId(parsed);
    if (extractedId) {
      this.providerSessionId = extractedId;
    }
    if (isHandshakeEvent(parsed)) {
      this.handshakeReceived = true;
      this.resolveHandshakeWaiters(this.providerSessionId);
      this.options.onHandshake?.(this.providerSessionId);
    }

    const active = this.activeTurn;
    const isResult = parsed.kind === 'result';
    if (isResult && active) {
      this.activeTurn = null;
      this.state = this.isAlive ? 'ready' : 'closed';
    }
    active?.options?.onLine?.(line, parsed);
    active?.options?.onEvent?.(parsed);
    this.options.onLine?.(line, parsed);
    this.options.onEvent?.(parsed);

    if (!active) return;

    if (parsed.kind === 'step' && parsed.content && !/^(?:thought|reason|plan|thinking)$/i.test(parsed.stepType)) {
      active.accumulatedContent = appendBoundedTurnOutput(
        active.accumulatedContent,
        parsed.content,
        Boolean(parsed.contentIsDelta),
      );
    }

    if (parsed.kind === 'result') {
      if (parsed.success) {
        const redactedResultContent = parsed.content
          ? redactSecrets(parsed.content).slice(0, MAX_TURN_OUTPUT_CHARS)
          : '';
        const finalContent = redactedResultContent && redactedResultContent.length >= active.accumulatedContent.length
          ? redactedResultContent
          : (active.accumulatedContent || redactedResultContent || '');
        this.settleTurnResolve(active, {
          content: finalContent,
          ...(this.providerSessionId ? { providerSessionId: this.providerSessionId } : {}),
          resultEvent: parsed,
        });
      } else {
        const errText = redactSecrets(parsed.error || `Antigravity turn failed${parsed.status ? ` (${parsed.status})` : ''}`);
        this.settleTurnReject(active, new Error(errText));
      }
      this.pumpTurnQueue();
    }
  }

  private dispatchTurn(turn: PendingTurn): void {
    if (!this.isAlive || !this.child?.stdin) {
      this.settleTurnReject(turn, new Error('Antigravity stream transport is not writable.'));
      return;
    }
    this.activeTurn = turn;
    this.state = 'running_turn';
    const payload = `${JSON.stringify({ event: 'user', message: { role: 'user', content: turn.prompt } })}\n`;
    try {
      this.child.stdin.write(payload, 'utf8', (err) => {
        if (err && this.activeTurn === turn && !turn.settled) {
          this.activeTurn = null;
          this.settleTurnReject(turn, new Error(`Failed to write turn to Antigravity stream: ${redactSecrets(err.message)}`));
          this.pumpTurnQueue();
        }
      });
    } catch (error) {
      this.activeTurn = null;
      const message = error instanceof Error ? error.message : String(error);
      this.settleTurnReject(turn, new Error(`Failed to write turn to Antigravity stream: ${redactSecrets(message)}`));
      this.pumpTurnQueue();
    }
  }

  private pumpTurnQueue(): void {
    if (this.activeTurn || !this.turnQueue.length || this.cancelled || !this.isAlive) return;
    const next = this.turnQueue.shift()!;
    this.dispatchTurn(next);
  }

  private handleChildFailure(message: string, exitCode?: number | null): void {
    if (this.cancelled) return;
    this.state = 'closed';
    const err = new Error(message || 'Antigravity stream process error.');
    this.rejectHandshakeWaiters(err);
    this.failPendingTurns(err);
    this.emitTerminalOnce({
      kind: 'failed',
      error: message || 'Antigravity stream process error.',
      exitCode,
      ...(this.providerSessionId ? { providerSessionId: this.providerSessionId } : {}),
    });
  }

  private finalizeOnProcessExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitDrainTimer) {
      clearTimeout(this.exitDrainTimer);
      this.exitDrainTimer = undefined;
    }
    if (this.state === 'closed') return;

    this.flushStdoutTail();
    const wasClosing = this.state === 'closing' || this.cancelled;
    this.state = 'closed';
    if (this.child) {
      this.cleanupChildStreams(this.child);
    }

    if (wasClosing) {
      return;
    }

    const stderr = this.stderrBuffer.trim();
    const detail = stderr ? `\n${stderr}` : '';
    const hadActiveTurn = this.activeTurn !== null || this.turnQueue.length > 0;
    if (hadActiveTurn || (code !== 0 && code !== null) || signal !== null) {
      const reason = redactSecrets(
        signal
          ? `Antigravity stream terminated by signal ${signal}.${detail}`
          : `Antigravity stream exited with code ${code ?? 1}.${detail}`,
      );
      const err = new Error(reason);
      this.rejectHandshakeWaiters(err);
      this.failPendingTurns(err);
      this.emitTerminalOnce({
        kind: 'failed',
        error: reason,
        exitCode: code,
        ...(this.providerSessionId ? { providerSessionId: this.providerSessionId } : {}),
      });
      return;
    }

    this.rejectHandshakeWaiters(new Error('Antigravity stream closed before handshake.'));
  }

  private resolveHandshakeWaiters(id?: string): void {
    const waiters = this.handshakeWaiters.splice(0, this.handshakeWaiters.length);
    for (const waiter of waiters) waiter.resolve(id);
  }

  private rejectHandshakeWaiters(error: Error): void {
    const waiters = this.handshakeWaiters.splice(0, this.handshakeWaiters.length);
    for (const waiter of waiters) waiter.reject(error);
  }

  private settleTurnResolve(turn: PendingTurn, result: AntigravityTurnResult): void {
    if (turn.settled) return;
    turn.settled = true;
    turn.resolve(result);
  }

  private settleTurnReject(turn: PendingTurn, error: Error): void {
    if (turn.settled) return;
    turn.settled = true;
    turn.reject(error);
  }

  private failPendingTurns(error: Error): void {
    if (this.activeTurn) {
      const turn = this.activeTurn;
      this.activeTurn = null;
      this.settleTurnReject(turn, error);
    }
    const queued = this.turnQueue.splice(0, this.turnQueue.length);
    for (const turn of queued) {
      this.settleTurnReject(turn, error);
    }
  }

  private emitTerminalOnce(outcome: AntigravityTransportTerminalOutcome): void {
    if (this.terminalEmitted) return;
    this.terminalEmitted = true;
    this.options.onTerminal?.(outcome);
  }

  private cleanupChildStreams(child: ChildProcess): void {
    child.stdout?.removeAllListeners('data');
    child.stderr?.removeAllListeners('data');
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
}

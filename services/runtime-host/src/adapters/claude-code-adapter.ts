import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'child_process';
import { StringDecoder } from 'node:string_decoder';
import type { LocalEventBus } from '@atris-agent-code/event-bus';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import type {
  RuntimeType,
  AgentSession,
  CapabilitySnapshot,
  StartSessionRequest,
  AgentInput,
  ApprovalDecision,
  UsageSnapshot,
  ModelDescriptor,
  AccountProfile,
  AccountProfileStatus,
  InstallationStatus,
  AuthMethodDescriptor,
  AuthInitiationResult,
  AuthPollResult,
  CanonicalReasoning,
  RuntimeAdapterCapabilities,
} from '@atris-agent-code/domain';
import {
  appendStagedAttachmentsToPrompt,
  BaseRuntimeAdapter,
  stageWorkspaceAttachments,
  type SessionContinuityCapabilities,
  type SpawnAgentOptions,
} from './base-adapter';
import { translatePermissionForRuntime } from '../permission-translator';
import {
  appendControlPlaneInstructions,
  claudeAllowedMcpTools,
  controlPlaneEnv,
  createClaudeMcpConfig,
  prepareControlPlaneSession,
  revokeControlPlaneAgent,
  type PreparedControlPlaneSession,
} from '../control-plane';
import { findExecutable, getHelpText, redactSecrets, runCommand, runtimeProfileEnv, sanitizedChildEnv, spawnHidden, terminateProcessTree } from '../runtime-utils';

const MAX_AUTH_OUTPUT_CHARS = 32_768;
const MAX_TURN_OUTPUT_CHARS = 512 * 1024;
const MAX_STREAM_BUFFER_CHARS = 2 * 1024 * 1024;

interface PendingAuth {
  process?: ChildProcess;
  profileId?: string;
  output: string;
  error?: string;
}

export type ClaudeSpawnOptions = SpawnAgentOptions & {
  requireVerifiedResume?: boolean;
};

export function isValidClaudeProviderSessionId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.startsWith('-')) return false;
  if (/[\s\x00-\x1f\x7f]/.test(value)) return false;
  return true;
}

export function canonicalizeClaudeCwd(cwd: string): string {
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

function buildClaudeControlPlaneKey(
  options: Pick<SpawnAgentOptions, 'missionId' | 'taskId' | 'role' | 'enableCoordinationMcp' | 'planningScope'>,
  controlPlane: PreparedControlPlaneSession | undefined,
  agentInstanceId: string,
): string {
  if (!controlPlane) {
    if (!options.planningScope && options.enableCoordinationMcp === false) {
      return 'none';
    }
    const digest = createHash('sha256')
      .update(JSON.stringify({
        missionId: options.missionId,
        taskId: options.taskId,
        agentInstanceId,
        role: String(options.role || 'builder'),
        planningScope: options.planningScope ?? null,
      }))
      .digest('hex')
      .slice(0, 24);
    return options.planningScope ? `plan:${digest}` : `unconfigured:${digest}`;
  }
  const digest = createHash('sha256')
    .update(JSON.stringify({
      missionId: options.missionId,
      taskId: options.taskId,
      agentInstanceId,
      role: String(options.role || 'builder'),
      endpoint: controlPlane.endpoint,
      serverName: controlPlane.serverName,
      planningScope: controlPlane.planningScope ?? null,
      token: controlPlane.token,
      runtimeToken: controlPlane.runtimeToken ?? null,
    }))
    .digest('hex')
    .slice(0, 24);
  return `grant:${digest}`;
}

export class ClaudeCodeAdapter extends BaseRuntimeAdapter {
  readonly id = 'claude_code';
  readonly name = 'Claude Code';
  readonly runtimeType: RuntimeType = 'claude_code';

  private authFlows = new Map<string, PendingAuth>();
  private sessionContext = new Map<string, {
    missionId: string;
    taskId: string;
    profileId: string;
    canonicalCwd: string;
    role: string;
    policyFingerprint: string;
    controlPlaneKey: string;
  }>();
  private ownedProviderSessions = new Map<string, {
    profileId: string;
    canonicalCwd: string;
    role: string;
    policyFingerprint: string;
    controlPlaneKey: string;
  }>();
  private toolNamesBySession = new Map<string, Map<string, string>>();
  private accumulatedTextBySession = new Map<string, string>();
  private terminalSessions = new Set<string>();
  private supportsAutoModeByProfile = new Map<string, boolean>();

  constructor(
    eventBus?: LocalEventBus,
    private readonly spawnProcess: typeof spawnHidden = spawnHidden,
  ) {
    super(eventBus);
  }

  private env(profileId?: string): NodeJS.ProcessEnv {
    return { ...runtimeProfileEnv(this.runtimeType, profileId) };
  }

  async discoverInstallation(): Promise<InstallationStatus> {
    const executable = await findExecutable('claude');
    if (!executable) {
      return {
        installed: false,
        error: process.platform === 'win32'
          ? 'Claude Code was not found. Install the native binary or configure Git Bash/WSL as documented by Anthropic.'
          : 'Claude Code executable was not found in PATH.',
      };
    }
    try {
      const version = (await runCommand(executable, ['--version'], { timeoutMs: 8_000 })).stdout.trim();
      return { installed: true, path: executable, version: version || undefined };
    } catch (error: any) {
      return { installed: true, path: executable, error: error?.message || 'Could not read Claude Code version.' };
    }
  }

  override getSessionContinuityCapabilities(): SessionContinuityCapabilities {
    return { reuseWhileAlive: false, resumeAfterRestart: true };
  }

  override getAdapterCapabilities(): RuntimeAdapterCapabilities {
    return {
      liveSteer: false,
      interactiveApproval: false,
      sessionResume: true,
      reuseWhileAlive: false,
      nativeAttachments: false,
    };
  }

  getSessionTransport(sessionId: string): 'resumable-process' | undefined {
    if (this.activeSessions.has(sessionId) || this.activeProcesses.has(sessionId)) {
      return 'resumable-process';
    }
    return undefined;
  }

  override async probeProviderSession(
    providerSessionId: string,
    context?: {
      profileId?: string;
      accountProfileId?: string;
      cwd?: string;
      policyFingerprint?: string;
      role?: string;
      controlPlaneKey?: string;
      controlPlaneEnabled?: boolean;
    },
  ): Promise<boolean> {
    if (!isValidClaudeProviderSessionId(providerSessionId)) {
      return false;
    }
    const owned = this.ownedProviderSessions.get(providerSessionId);
    if (!owned) {
      return false;
    }
    if (context) {
      const hasProfile = typeof context.profileId === 'string';
      const hasAccount = typeof context.accountProfileId === 'string';
      const profileFromOption = hasProfile ? context.profileId!.trim() : '';
      const accountFromOption = hasAccount ? context.accountProfileId!.trim() : '';
      if ((hasProfile && !profileFromOption) || (hasAccount && !accountFromOption)) {
        return false;
      }
      if (profileFromOption && accountFromOption && profileFromOption !== accountFromOption) {
        return false;
      }
      if (typeof context.cwd === 'string' && !context.cwd.trim()) {
        return false;
      }
      if (typeof context.policyFingerprint === 'string' && !context.policyFingerprint.trim()) {
        return false;
      }
      if (typeof context.role === 'string' && !context.role.trim()) {
        return false;
      }
      if (typeof context.controlPlaneKey === 'string' && !context.controlPlaneKey.trim()) {
        return false;
      }
      const expectedProfile = accountFromOption || profileFromOption;
      if (expectedProfile && owned.profileId !== expectedProfile) {
        return false;
      }
      if (typeof context.cwd === 'string' && owned.canonicalCwd !== canonicalizeClaudeCwd(context.cwd)) {
        return false;
      }
      if (typeof context.policyFingerprint === 'string' && owned.policyFingerprint !== context.policyFingerprint) {
        return false;
      }
      if (typeof context.role === 'string' && owned.role !== context.role.trim()) {
        return false;
      }
      const rawControlPlaneKey = typeof context.controlPlaneKey === 'string' ? context.controlPlaneKey.trim() : '';
      if (rawControlPlaneKey) {
        if (context.controlPlaneEnabled === false && rawControlPlaneKey !== 'none') {
          return false;
        }
        if (context.controlPlaneEnabled === true && rawControlPlaneKey === 'none') {
          return false;
        }
        if (owned.controlPlaneKey !== rawControlPlaneKey) {
          return false;
        }
      } else if (context.controlPlaneEnabled === false) {
        if (owned.controlPlaneKey !== 'none') {
          return false;
        }
      } else if (context.controlPlaneEnabled === true) {
        return false;
      }
    }
    return true;
  }

  async probeCapabilities(profileId?: string): Promise<CapabilitySnapshot> {
    const install = await this.discoverInstallation();
    if (!install.installed) return this.emptyCapabilities();
    const help = (await getHelpText('claude', this.env(profileId))).toLowerCase();
    this.supportsAutoModeByProfile.set(
      profileId || 'default',
      /(?:--permission-mode[^\r\n]*\bauto\b|choices:[^\r\n]*\bauto\b|\bdontask\b[^\r\n]*\bauto\b|\bacceptedits\b[^\r\n]*\bauto\b)/i.test(help),
    );
    return {
      structuredEventStreaming: /stream-json/.test(help),
      sessionResume: /--resume/.test(help) || /--continue/.test(help),
      modelSelection: /--model/.test(help),
      reasoningControl: /--effort/.test(help),
      toolCallEvents: /stream-json/.test(help),
      // Help text alone is not enough: this adapter has no callback transport
      // for interactive permission decisions yet.
      interactiveApproval: false,
      usageInfo: /output-format/.test(help),
      cancellation: true,
      worktreeAwareness: /--worktree/.test(help),
      headlessAuth: /setup-token|auth login/.test(help),
      nativeSubAgent: /--agents/.test(help) || /agent/.test(help),
    };
  }

  private emptyCapabilities(): CapabilitySnapshot {
    return {
      structuredEventStreaming: false, sessionResume: false, modelSelection: false,
      reasoningControl: false, toolCallEvents: false, interactiveApproval: false,
      usageInfo: false, cancellation: false, worktreeAwareness: false,
      headlessAuth: false, nativeSubAgent: false,
    };
  }

  async getAuthMethods(): Promise<AuthMethodDescriptor[]> {
    return [
      { id: 'claude_subscription', name: 'Claude subscription / team account', type: 'browser', description: 'Runs the official `claude auth login` browser flow.' },
      { id: 'console', name: 'Anthropic Console', type: 'browser', description: 'Runs `claude auth login --console` for API usage billing.' },
      { id: 'sso', name: 'Organization SSO', type: 'browser', description: 'Runs `claude auth login --sso`.' },
      { id: 'setup_token', name: 'Long-lived OAuth token', type: 'command', description: 'Use the official `claude setup-token` flow for automation. The token must be stored in an OS secret store, not SQLite.' },
      { id: 'cloud_provider', name: 'Bedrock / Vertex / Foundry environment', type: 'command', description: 'Uses provider environment credentials configured outside AtrisAgent.' },
    ];
  }

  async beginAuthentication(method = 'claude_subscription', options: Record<string, unknown> = {}): Promise<AuthInitiationResult> {
    const authId = crypto.randomUUID();
    const install = await this.discoverInstallation();
    if (!install.installed) return { authId, method, status: 'failed', instructions: install.error };
    const profileId = typeof options.profileId === 'string' ? options.profileId : undefined;

    if (method === 'cloud_provider') {
      const status = await this.verifyAuthentication(profileId);
      return {
        authId, method, status: status === 'connected' ? 'completed' : 'failed',
        instructions: status === 'connected'
          ? 'Claude Code detected active cloud-provider credentials.'
          : 'Configure the official Bedrock, Vertex AI, or Foundry environment variables, then verify again.',
      };
    }

    const args = method === 'setup_token' ? ['setup-token'] : ['auth', 'login'];
    if (method === 'console') args.push('--console');
    if (method === 'sso') args.push('--sso');
    if (typeof options.email === 'string' && method !== 'setup_token') args.push('--email', options.email);

    const child = spawnHidden('claude', args, {
      env: { ...sanitizedChildEnv(process.env), ...this.env(profileId) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const flow: PendingAuth = { process: child, profileId, output: '' };
    this.authFlows.set(authId, flow);
    const appendAuthOutput = (chunk: Buffer | string) => {
      flow.output += redactSecrets(chunk.toString());
      if (flow.output.length > MAX_AUTH_OUTPUT_CHARS) {
        flow.output = flow.output.slice(-MAX_AUTH_OUTPUT_CHARS);
      }
    };
    child.stdout?.on('data', appendAuthOutput);
    child.stderr?.on('data', appendAuthOutput);
    child.on('error', (error) => { flow.error = error.message; });
    child.on('close', (code) => {
      if (code !== 0 && !flow.error) flow.error = `Claude authentication exited with code ${code}`;
    });

    return {
      authId,
      method,
      status: 'pending',
      instructions: method === 'setup_token'
        ? 'Complete the official setup-token flow in Developer Console. AtrisAgent will not capture or persist the generated token.'
        : 'Complete the browser sign-in opened by Claude Code. If a callback code is shown, paste it into the official CLI process.',
    };
  }

  async pollAuthentication(authId: string): Promise<AuthPollResult> {
    const flow = this.authFlows.get(authId);
    if (!flow) return { authId, status: 'error', message: 'Authentication flow not found.' };
    const status = await this.verifyAuthentication(flow.profileId);
    if (status === 'connected') {
      if (flow.process) await terminateProcessTree(flow.process).catch(() => undefined);
      this.authFlows.delete(authId);
      return { authId, status, message: 'Claude Code authentication is connected.' };
    }
    return {
      authId,
      status: flow.error ? 'error' : 'awaiting_browser',
      message: flow.error || flow.output.trim().slice(-1_500) || 'Waiting for Claude Code authentication.',
    };
  }

  override async shutdown(): Promise<void> {
    const flows = [...this.authFlows.values()];
    this.authFlows.clear();
    await Promise.all(flows.map((flow) => (flow.process ? terminateProcessTree(flow.process).catch(() => undefined) : Promise.resolve())));
    await super.shutdown();
  }

  async verifyAuthentication(profileId?: string): Promise<AccountProfileStatus> {
    const install = await this.discoverInstallation();
    if (!install.installed) return 'not_installed';
    try {
      const result = await runCommand('claude', ['auth', 'status'], { env: this.env(profileId), timeoutMs: 10_000 });
      const text = result.stdout.trim();
      if (!text) return 'login_required';
      try {
        const status = JSON.parse(text);
        if (!status || typeof status !== 'object' || Array.isArray(status)) return 'login_required';
        if (typeof status.loggedIn === 'boolean') return status.loggedIn ? 'connected' : 'login_required';
        if (typeof status.authenticated === 'boolean') return status.authenticated ? 'connected' : 'login_required';
        if (typeof status.status === 'string') return status.status === 'logged_in' ? 'connected' : 'login_required';
        return 'login_required';
      } catch {
        return 'login_required';
      }
    } catch {
      return 'login_required';
    }
  }

  async logout(profileId?: string): Promise<void> {
    await runCommand('claude', ['auth', 'logout'], { env: this.env(profileId), timeoutMs: 15_000 }).catch(() => undefined);
  }

  async discoverModels(profileId?: string): Promise<ModelDescriptor[]> {
    if ((await this.verifyAuthentication(profileId)) !== 'connected') return [];
    const capabilities = await this.probeCapabilities(profileId);
    const reasoning: CanonicalReasoning[] = capabilities.reasoningControl
      ? ['low', 'medium', 'high', 'xhigh']
      : [];

    // Claude Code does not expose a stable account-scoped model-list API in the CLI.
    // Use official aliases and let Claude resolve them for the connected account.
    return [
      { id: 'default', name: 'Claude default (account policy)' },
      { id: 'sonnet', name: 'Claude Sonnet (CLI alias)' },
      { id: 'opus', name: 'Claude Opus (CLI alias)' },
      { id: 'haiku', name: 'Claude Haiku (CLI alias)' },
    ].map(({ id, name }, index) => ({
      catalogId: `${this.id}:${profileId || 'default'}:${id}`,
      runtimeId: this.runtimeType,
      accountProfileId: profileId || 'default',
      providerId: 'anthropic',
      runtimeModelId: id,
      displayName: name,
      description: 'Official Claude Code model alias. Exact backing model and entitlement are resolved by the connected account at run time.',
      supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
      supportedReasoning: reasoning,
      defaultReasoning: capabilities.reasoningControl ? 'high' : undefined,
      inputModalities: ['text', 'image'],
      availability: 'available',
      source: 'documented',
      routeLabel: 'Claude Code CLI',
      isDefault: index === 0,
      discoveredAt: new Date().toISOString(),
    }));
  }

  async discoverAccounts(): Promise<AccountProfile[]> {
    return [];
  }

  async discoverUsage(): Promise<UsageSnapshot | null> {
    return null;
  }

  async startSession(request: StartSessionRequest): Promise<AgentSession> {
    const session: AgentSession = {
      id: crypto.randomUUID(), agentInstanceId: request.model,
      runtimeSessionId: '', startedAt: new Date().toISOString(), endedAt: null,
    };
    this.activeSessions.set(session.id, session);
    return session;
  }

  async sendInput(sessionId: string, input: AgentInput): Promise<void> {
    const child = this.activeProcesses.get(sessionId);
    if (!child?.stdin || child.killed) throw new Error(`Claude session ${sessionId} is not interactive.`);
    child.stdin.write(`${input.content}\n`);
  }

  async *streamEvents(sessionId: string): AsyncIterable<AgentEvent> {
    if (!this.eventBus) return;
    const queue: AgentEvent[] = [];
    let wake: (() => void) | undefined;
    const unsubscribe = this.eventBus.on('*', (event) => {
      if ((event as any).agentInstanceId !== sessionId) return;
      queue.push(event);
      wake?.(); wake = undefined;
    });
    try {
      while (this.activeSessions.has(sessionId) || queue.length) {
        if (queue.length) yield queue.shift()!;
        else await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally { unsubscribe(); }
  }

  async respondToApproval(): Promise<void> {
    throw new Error('Interactive Claude approval callbacks require a configured permission-prompt tool and are not enabled in this CLI adapter yet.');
  }

  async spawnAgent(options: ClaudeSpawnOptions): Promise<AgentSession> {
    if (options.providerSessionId !== undefined && options.providerSessionId !== '' && !isValidClaudeProviderSessionId(options.providerSessionId)) {
      throw new Error('Invalid Claude Code providerSessionId.');
    }
    const capabilities = await this.probeCapabilities(options.profileId);
    if (!capabilities.structuredEventStreaming) {
      throw new Error('Installed Claude Code does not support `--output-format stream-json`. Update Claude Code before using background agents.');
    }
    const sessionId = options.sessionId || crypto.randomUUID();
    const cwd = options.worktreePath || options.cwd || process.cwd();
    const controlPlane = prepareControlPlaneSession(options, sessionId);
    const mcpConfig = createClaudeMcpConfig(controlPlane);
    const supportsClaudeAutoMode = this.supportsAutoModeByProfile.get(options.profileId || 'default') ?? false;
    const translated = translatePermissionForRuntime({
      runtimeType: 'claude_code',
      transport: 'resumable-process',
      role: options.role,
      permissionMode: options.permissionMode,
      accessMode: options.accessMode,
      explicitWriteGrant: Boolean(
        options.explicitWriteGrant
        || options.planningScope?.mode === 'planning_only'
        || controlPlane?.planningScope?.mode === 'planning_only',
      ),
      planningScope: options.planningScope,
      planningControls: options.planningControls,
      trustProfile: options.trustProfile,
      fullAccessConfirmation: options.fullAccessConfirmation,
      expectedFullAccessScope: options.expectedFullAccessScope,
      sessionId,
      policyRevision: options.policyRevision,
      isolated: options.isolated,
      worktreePath: options.worktreePath,
      cwd,
      capabilities: {
        reasoningControl: capabilities.reasoningControl,
        supportsClaudeAutoMode,
        nativeSubAgent: capabilities.nativeSubAgent,
      },
      profileCapabilities: options.profileCapabilities,
      enableCoordinationMcp: options.enableCoordinationMcp,
      isChildWorker: options.isChildWorker,
    });
    const readOnly = translated.effectivePolicy.effectiveMode === 'read_only';
    const profileId = options.profileId || 'default';
    const canonicalCwd = canonicalizeClaudeCwd(cwd);
    const role = String(options.role || 'builder');
    const policyFingerprint = translated.policyFingerprint;
    const controlPlaneKey = buildClaudeControlPlaneKey(options, controlPlane, sessionId);
    let effectiveProviderSessionId = options.providerSessionId;
    if (effectiveProviderSessionId) {
      const owned = this.ownedProviderSessions.get(effectiveProviderSessionId);
      const matchesOwned = Boolean(
        owned
        && owned.profileId === profileId
        && owned.canonicalCwd === canonicalCwd
        && owned.role === role
        && owned.policyFingerprint === policyFingerprint
        && owned.controlPlaneKey === controlPlaneKey,
      );
      if (!owned || !matchesOwned) {
        if (options.requireVerifiedResume) {
          mcpConfig.cleanup();
          revokeControlPlaneAgent(sessionId);
          throw new Error(
            owned
              ? 'Claude Code providerSessionId ownership mismatch; refusing cross-context resume.'
              : 'Claude Code providerSessionId ownership could not be verified; refusing unverified resume.',
          );
        }
        effectiveProviderSessionId = undefined;
      }
    }
    const stagedAttachments = stageWorkspaceAttachments(cwd, options.attachments, {
      readOnly,
      sessionId,
    });
    const prompt = appendStagedAttachmentsToPrompt(
      appendControlPlaneInstructions(options.prompt, controlPlane, cwd),
      stagedAttachments.staged,
    );
    const extraReadableRoots = readOnly && stagedAttachments.stageDir ? [stagedAttachments.stageDir] : [];
    const args = buildClaudeSpawnArgs(
      { ...options, providerSessionId: effectiveProviderSessionId, sessionId, cwd },
      prompt,
      { ...capabilities, supportsClaudeAutoMode },
      mcpConfig.path,
      controlPlane,
      extraReadableRoots,
    );

    const session: AgentSession = {
      id: sessionId, agentInstanceId: sessionId, runtimeSessionId: effectiveProviderSessionId || '',
      startedAt: new Date().toISOString(), endedAt: null,
    };

    let child: ChildProcess;
    try {
      child = this.spawnProcess('claude', args, {
        cwd,
        env: {
          ...sanitizedChildEnv(process.env),
          ...this.env(options.profileId),
          GIT_OPTIONAL_LOCKS: '0',
          ...options.env,
          ...controlPlaneEnv(controlPlane),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      stagedAttachments.cleanup();
      mcpConfig.cleanup();
      revokeControlPlaneAgent(sessionId);
      throw error;
    }

    this.activeSessions.set(sessionId, session);
    this.sessionContext.set(sessionId, {
      missionId: options.missionId,
      taskId: options.taskId,
      profileId,
      canonicalCwd,
      role,
      policyFingerprint,
      controlPlaneKey,
    });
    this.toolNamesBySession.set(sessionId, new Map());
    this.accumulatedTextBySession.delete(sessionId);
    this.terminalSessions.delete(sessionId);
    this.registerProcess(sessionId, child);
    this.emitEvent({ id: crypto.randomUUID(), type: 'agent_started', missionId: options.missionId, agentInstanceId: sessionId, role: String(options.role || 'builder'), model: options.model || 'Claude default', timestamp: new Date().toISOString() });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let buffer = '';
    let droppingOversizedLine = false;
    let finalized = false;
    const finalizeSession = (exitCode: number | null, spawnError?: string) => {
      if (finalized) return;
      finalized = true;
      const tail = stdoutDecoder.end();
      if (tail && !droppingOversizedLine) {
        if (buffer.length + tail.length <= MAX_STREAM_BUFFER_CHARS) {
          buffer += tail;
        } else {
          droppingOversizedLine = true;
          buffer = '';
          this.emitAgentError(sessionId, `Claude Code stdout line exceeded ${MAX_STREAM_BUFFER_CHARS} chars and was dropped.`);
        }
      }
      if (!droppingOversizedLine && buffer.trim()) this.handleStreamLine(sessionId, buffer.replace(/\r$/, ''));
      const stderrTail = stderrDecoder.end();
      if (stderrTail.trim() && !this.isSessionCancelled(sessionId)) {
        this.emitAgentError(sessionId, redactSecrets(stderrTail));
      }
      this.unregisterProcess(sessionId);
      session.endedAt = new Date().toISOString();
      this.activeSessions.delete(sessionId);
      stagedAttachments.cleanup();
      mcpConfig.cleanup();
      revokeControlPlaneAgent(sessionId);
      this.toolNamesBySession.delete(sessionId);
      if (!this.terminalSessions.has(sessionId) && !this.isSessionCancelled(sessionId)) {
        if (spawnError) {
          this.terminalSessions.add(sessionId);
          this.emitFailure(sessionId, spawnError, exitCode);
        } else if (exitCode !== 0) {
          this.terminalSessions.add(sessionId);
          this.emitFailure(sessionId, `Claude Code exited with code ${exitCode}`, exitCode);
        } else {
          this.terminalSessions.add(sessionId);
          const streamed = this.accumulatedTextBySession.get(sessionId);
          const context = this.sessionContext.get(sessionId);
          if (streamed && context) {
            this.emitEvent({
              id: crypto.randomUUID(),
              type: 'task_completed',
              missionId: context.missionId,
              taskId: context.taskId,
              agentInstanceId: sessionId,
              result: redactSecrets(streamed),
              timestamp: new Date().toISOString(),
            });
          } else {
            this.emitFailure(sessionId, 'Claude Code exited without emitting a result event.', exitCode);
          }
        }
      }
      this.accumulatedTextBySession.delete(sessionId);
      this.terminalSessions.delete(sessionId);
      this.clearSessionCancellation(sessionId);
      this.sessionContext.delete(sessionId);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.isSessionCancelled(sessionId)) return;
      let combined = buffer + stdoutDecoder.write(chunk);
      buffer = '';
      while (combined.length > 0) {
        const newlineIdx = combined.indexOf('\n');
        if (newlineIdx === -1) {
          if (droppingOversizedLine) return;
          if (combined.length > MAX_STREAM_BUFFER_CHARS) {
            droppingOversizedLine = true;
            this.emitAgentError(sessionId, `Claude Code stdout line exceeded ${MAX_STREAM_BUFFER_CHARS} chars and was dropped.`);
            return;
          }
          buffer = combined;
          return;
        }
        let rawLine = combined.slice(0, newlineIdx);
        combined = combined.slice(newlineIdx + 1);
        if (rawLine.endsWith('\r')) rawLine = rawLine.slice(0, -1);
        if (droppingOversizedLine) {
          droppingOversizedLine = false;
          continue;
        }
        if (rawLine.length > MAX_STREAM_BUFFER_CHARS) {
          this.emitAgentError(sessionId, `Claude Code stdout line exceeded ${MAX_STREAM_BUFFER_CHARS} chars and was dropped.`);
          continue;
        }
        this.handleStreamLine(sessionId, rawLine);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (this.isSessionCancelled(sessionId)) return;
      const error = redactSecrets(stderrDecoder.write(chunk));
      if (error.trim()) this.emitAgentError(sessionId, error);
    });
    child.on('error', (error) => {
      if (!this.isSessionCancelled(sessionId)) {
        this.emitAgentError(sessionId, error.message);
      }
      finalizeSession(null, error.message);
    });
    child.on('close', (code) => {
      finalizeSession(code);
    });
    return session;
  }

  private handleStreamLine(sessionId: string, line: string): void {
    const context = this.sessionContext.get(sessionId);
    if (!context || !line.trim()) return;
    let message: any;
    try { message = JSON.parse(line); } catch { return; }
    const timestamp = new Date().toISOString();
    if (typeof message.session_id === 'string' && isValidClaudeProviderSessionId(message.session_id)) {
      const session = this.activeSessions.get(sessionId);
      if (session) session.runtimeSessionId = message.session_id;
      this.ownedProviderSessions.set(message.session_id, {
        profileId: context.profileId,
        canonicalCwd: context.canonicalCwd,
        role: context.role,
        policyFingerprint: context.policyFingerprint,
        controlPlaneKey: context.controlPlaneKey,
      });
    }
    if (message.type === 'assistant') {
      const rawContent = message.message?.content ?? message.content;
      const blocks = typeof rawContent === 'string'
        ? (rawContent ? [{ type: 'text', text: rawContent }] : [])
        : (Array.isArray(rawContent) ? rawContent : []);
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && block.text) {
          const prev = this.accumulatedTextBySession.get(sessionId) || '';
          if (prev.length < MAX_TURN_OUTPUT_CHARS) {
            const next = prev + block.text;
            this.accumulatedTextBySession.set(
              sessionId,
              next.length <= MAX_TURN_OUTPUT_CHARS ? next : next.slice(0, MAX_TURN_OUTPUT_CHARS),
            );
          }
          this.emitEvent({ id: crypto.randomUUID(), type: 'text_delta', missionId: context.missionId, agentInstanceId: sessionId, content: block.text, timestamp });
        }
        const thoughtText = block.thinking ?? block.reasoning ?? block.text;
        if ((block.type === 'thinking' || block.type === 'reasoning') && thoughtText) {
          this.emitEvent({ id: crypto.randomUUID(), type: 'agent_thought', missionId: context.missionId, taskId: context.taskId, agentInstanceId: sessionId, thought: thoughtText, timestamp });
        }
        if (block.type === 'tool_use') {
          const toolCallId = identifierValue(block.id);
          const toolName = stringValue(block.name) || 'tool';
          if (toolCallId) {
            const toolNames = this.toolNamesBySession.get(sessionId) || new Map<string, string>();
            toolNames.set(toolCallId, toolName);
            this.toolNamesBySession.set(sessionId, toolNames);
          }
          this.emitEvent({
            id: crypto.randomUUID(),
            type: 'tool_call_started',
            missionId: context.missionId,
            agentInstanceId: sessionId,
            toolName,
            args: block.input || {},
            ...(toolCallId ? { toolCallId } : {}),
            ...correlationFields(message),
            timestamp,
          });
        }
      }
    } else if (message.type === 'user') {
      const userContent = message.message?.content;
      for (const block of Array.isArray(userContent) ? userContent : []) {
        if (block && typeof block === 'object' && block.type === 'tool_result') {
          const toolCallId = identifierValue(block.tool_use_id);
          const toolName = (toolCallId ? this.toolNamesBySession.get(sessionId)?.get(toolCallId) : undefined)
            || stringValue(block.name, block.tool_name)
            || 'tool';
          this.emitEvent({
            id: crypto.randomUUID(),
            type: 'tool_call_completed',
            missionId: context.missionId,
            agentInstanceId: sessionId,
            toolName,
            result: redactSecrets(typeof block.content === 'string' ? block.content : JSON.stringify(block.content || '')),
            success: !block.is_error,
            ...(toolCallId ? { toolCallId } : {}),
            ...correlationFields(message),
            timestamp,
          });
        }
      }
    } else if (message.type === 'result') {
      if (this.terminalSessions.has(sessionId) || this.isSessionCancelled(sessionId)) return;
      this.terminalSessions.add(sessionId);
      this.recordProviderUsage(sessionId, message);
      const isFailure = Boolean(message.is_error)
        || (typeof message.subtype === 'string' && message.subtype.startsWith('error'))
        || Boolean(message.error);
      if (isFailure) {
        const rawErr = message.result ?? message.error;
        const errText = typeof rawErr === 'string'
          ? rawErr
          : (rawErr && typeof rawErr === 'object' && typeof rawErr.message === 'string'
            ? rawErr.message
            : (rawErr !== undefined ? JSON.stringify(rawErr) : 'Claude run failed'));
        this.emitFailure(sessionId, errText || 'Claude run failed');
      } else {
        const streamed = this.accumulatedTextBySession.get(sessionId) || '';
        const finalResult = (typeof message.result === 'string' && message.result)
          ? redactSecrets(message.result)
          : redactSecrets(streamed);
        this.emitEvent({ id: crypto.randomUUID(), type: 'task_completed', missionId: context.missionId, taskId: context.taskId, agentInstanceId: sessionId, result: finalResult, timestamp });
      }
    }
  }

  private emitAgentError(sessionId: string, error: string): void {
    const context = this.sessionContext.get(sessionId);
    if (!context) return;
    this.emitEvent({ id: crypto.randomUUID(), type: 'agent_error', missionId: context.missionId, taskId: context.taskId, agentInstanceId: sessionId, error: redactSecrets(error), timestamp: new Date().toISOString() });
  }

  private emitFailure(sessionId: string, error: string, exitCode?: number | null): void {
    const context = this.sessionContext.get(sessionId);
    if (!context) return;
    this.emitEvent({ id: crypto.randomUUID(), type: 'task_failed', missionId: context.missionId, taskId: context.taskId, agentInstanceId: sessionId, error: redactSecrets(error), exitCode, timestamp: new Date().toISOString() });
  }
}

function stringValue(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function identifierValue(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function correlationFields(message: Record<string, any>): { runId?: string; attemptId?: string } {
  const runId = identifierValue(message.run_id, message.runId);
  const attemptId = identifierValue(message.attempt_id, message.attemptId);
  return {
    ...(runId ? { runId } : {}),
    ...(attemptId ? { attemptId } : {}),
  };
}

export function buildClaudeSpawnArgs(
  options: Pick<SpawnAgentOptions, 'model' | 'reasoningLevel' | 'role' | 'accessMode' | 'planningScope' | 'explicitWriteGrant' | 'providerSessionId' | 'profileCapabilities' | 'readableRoots' | 'permissionMode' | 'fullAccessConfirmation' | 'expectedFullAccessScope' | 'policyRevision' | 'isolated' | 'worktreePath' | 'cwd' | 'trustProfile' | 'sessionId' | 'enableCoordinationMcp' | 'planningControls' | 'isChildWorker'>,
  prompt: string,
  capabilities: Pick<CapabilitySnapshot, 'reasoningControl'> & { supportsClaudeAutoMode?: boolean },
  mcpConfigPath?: string,
  controlPlane?: Pick<PreparedControlPlaneSession, 'serverName' | 'planningScope'>,
  extraReadableRoots: string[] = [],
): string[] {
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
  if (options.providerSessionId !== undefined && options.providerSessionId !== '') {
    if (!isValidClaudeProviderSessionId(options.providerSessionId)) {
      throw new Error('Invalid Claude Code providerSessionId.');
    }
    args.push('--resume', options.providerSessionId);
  }
  if (options.model) args.push('--model', options.model);
  if (options.reasoningLevel && capabilities.reasoningControl) args.push('--effort', options.reasoningLevel);

  const explicitWriteGrant = Boolean(
    options.explicitWriteGrant
    || options.planningScope?.mode === 'planning_only'
    || controlPlane?.planningScope?.mode === 'planning_only',
  );
  const translated = translatePermissionForRuntime({
    runtimeType: 'claude_code',
    transport: 'resumable-process',
    role: options.role,
    permissionMode: options.permissionMode,
    accessMode: options.accessMode,
    explicitWriteGrant,
    planningScope: options.planningScope || (controlPlane?.planningScope as SpawnAgentOptions['planningScope']),
    planningControls: options.planningControls,
    trustProfile: options.trustProfile,
    fullAccessConfirmation: options.fullAccessConfirmation,
    expectedFullAccessScope: options.expectedFullAccessScope,
    sessionId: options.sessionId,
    policyRevision: options.policyRevision,
    isolated: options.isolated,
    worktreePath: options.worktreePath,
    cwd: options.cwd,
    capabilities: {
      reasoningControl: capabilities.reasoningControl,
      supportsClaudeAutoMode: capabilities.supportsClaudeAutoMode,
    },
    profileCapabilities: options.profileCapabilities,
    enableCoordinationMcp: options.enableCoordinationMcp,
    isChildWorker: options.isChildWorker,
  });
  args.push('--permission-mode', translated.claudeCode!.permissionMode);

  const addDirs = [...new Set([...(options.readableRoots || []), ...extraReadableRoots].filter(Boolean))];
  for (const dir of addDirs) {
    args.push('--add-dir', dir);
  }

  const allowedTools = [...translated.claudeCode!.allowedTools];

  if (mcpConfigPath) {
    args.push('--mcp-config', mcpConfigPath);
    allowedTools.push(...claudeAllowedMcpTools(controlPlane));
  }

  if (allowedTools.length) {
    args.push('--allowedTools', ...[...new Set(allowedTools)]);
  }
  return args;
}

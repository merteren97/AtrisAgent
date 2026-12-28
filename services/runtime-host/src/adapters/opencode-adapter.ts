import { hasOpenCodeConnections, isOpenCodeV2, v2FormAnswer, v2ModelRef, v2Models, v2Questions, v2Reasoning, type V2Field } from './opencode-v2';
import { normalizeV2Event } from './opencode-v2-events';
import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import type { ChildProcess } from 'child_process';
import type { LocalEventBus } from '@atris-agent-code/event-bus';
import type { AgentEvent, QuestionAsked, QuestionInfo } from '@atris-agent-code/event-schema';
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
  Provider,
} from '@atris-agent-code/domain';
import { BaseRuntimeAdapter, validateLocalAttachments, type SessionContinuityCapabilities, type SpawnAgentOptions } from './base-adapter';
import { translatePermissionForRuntime, type OpenCodePermissionRuleMap } from '../permission-translator';
import {
  appendControlPlaneInstructions,
  controlPlaneEnv,
  opencodeControlPlaneConfig,
  prepareControlPlaneSession,
  revokeControlPlaneAgent,
  type PreparedControlPlaneSession,
} from '../control-plane';
import {
  basicAuthHeader,
  findExecutable,
  getFreePort,
  getRuntimeProfileDir,
  redactSecrets,
  runCommand,
  runtimeProfileEnv,
  sanitizedChildEnv,
  spawnHidden,
  terminateProcessTree,
  waitForHttp,
} from '../runtime-utils';

export const MAX_TURN_OUTPUT_CHARS = 512 * 1024;
const MAX_STREAM_EVENT_QUEUE = 4_096;
const REDACT_BOUNDARY_WINDOW_CHARS = 256;
const DEFAULT_V2_SSE_HANDSHAKE_TIMEOUT_MS = 5_000;

interface OpenCodeExecutionContext {
  policyFingerprint: string;
  accountProfileId: string;
  canonicalCwd: string;
  controlPlaneKey: string;
}

interface ReusableOpenCodeSession {
  serverKey: string;
  profileId: string;
  accountProfileId: string;
  cwd: string;
  canonicalCwd: string;
  policyFingerprint: string;
  controlPlaneKey: string;
  controlPlaneSessionId?: string;
}

interface ServerInstance {
  key: string;
  profileId: string;
  accountProfileId: string;
  cwd: string;
  canonicalCwd: string;
  policyFingerprint: string;
  controlPlaneKey: string;
  url: string;
  username: string;
  password: string;
  process: ChildProcess;
  version?: string;
  dedicated?: boolean;
  diagnostics: string;
}

export function canonicalizeOpenCodeCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    let current = resolved;
    const tail: string[] = [];
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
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

export function buildOpenCodeControlPlaneKey(controlPlane?: PreparedControlPlaneSession): string {
  if (!controlPlane) return 'none';
  const digest = createHash('sha256')
    .update(JSON.stringify({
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

function hasCompleteOpenCodeContext(
  ctx: Partial<OpenCodeExecutionContext> | undefined,
): ctx is OpenCodeExecutionContext {
  return Boolean(
    ctx
    && typeof ctx.policyFingerprint === 'string' && ctx.policyFingerprint.trim().length > 0
    && typeof ctx.accountProfileId === 'string' && ctx.accountProfileId.trim().length > 0
    && typeof ctx.canonicalCwd === 'string' && ctx.canonicalCwd.trim().length > 0
    && typeof ctx.controlPlaneKey === 'string' && ctx.controlPlaneKey.trim().length > 0,
  );
}

function openCodeContextsMatch(
  candidate: Partial<OpenCodeExecutionContext> | undefined,
  expected: OpenCodeExecutionContext,
): boolean {
  if (!hasCompleteOpenCodeContext(candidate) || !hasCompleteOpenCodeContext(expected)) {
    return false;
  }
  return (
    candidate.policyFingerprint === expected.policyFingerprint
    && candidate.accountProfileId === expected.accountProfileId
    && candidate.canonicalCwd === expected.canonicalCwd
    && candidate.controlPlaneKey === expected.controlPlaneKey
  );
}

export function buildOpenCodeServerKey(input: {
  profileId: string;
  cwd: string;
  policyFingerprint: string;
  controlPlaneKey?: string;
  sessionKey?: string;
}): string {
  const canonicalCwd = canonicalizeOpenCodeCwd(input.cwd);
  const cpSuffix = input.controlPlaneKey && input.controlPlaneKey !== 'none'
    ? `::cp:${input.controlPlaneKey}`
    : '';
  const base = `${input.profileId}::${canonicalCwd}::policy:${input.policyFingerprint}${cpSuffix}`;
  return input.sessionKey ? `${base}::agent:${input.sessionKey}` : base;
}

export function mergeOpenCodeConfigContent(
  controlPlaneConfigJson: string | undefined,
  permissionConfig?: OpenCodePermissionRuleMap,
): string | undefined {
  if (!controlPlaneConfigJson && !permissionConfig) return undefined;
  let parsed: Record<string, any> = {};
  if (controlPlaneConfigJson) {
    try {
      const candidate = JSON.parse(controlPlaneConfigJson);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, any>;
      }
    } catch {
      return controlPlaneConfigJson;
    }
  }
  const mergedPermission: Record<string, unknown> = {};
  const controlPlanePermission = parsed.permission && typeof parsed.permission === 'object' && !Array.isArray(parsed.permission)
    ? parsed.permission as Record<string, unknown>
    : undefined;
  if (controlPlanePermission) {
    for (const [k, v] of Object.entries(controlPlanePermission)) {
      mergedPermission[k] = v;
    }
  }
  if (permissionConfig) {
    for (const [k, v] of Object.entries(permissionConfig)) {
      mergedPermission[k] = v;
    }
  }
  return JSON.stringify({
    ...parsed,
    permission: mergedPermission,
  });
}

interface OpenCodeProvider {
  id?: string;
  name?: string;
  models?: Record<string, any> | any[];
}

function extractVariants(model: any): CanonicalReasoning[] {
  const keys = Array.isArray(model.variants) ? model.variants : Object.keys(model.variants || {});
  const normalized = keys
    .map((value: string) => value.toLowerCase().replace('extra-high', 'xhigh'))
    .filter((value: string) => ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value)) as CanonicalReasoning[];
  return [...new Set(normalized)];
}

export function enrichOpenCodeModelVariants(models: ModelDescriptor[], providers: OpenCodeProvider[]): void {
  for (const provider of providers) {
    const entries = Array.isArray(provider.models)
      ? provider.models.map((model: any) => [model.id || model.name, model] as const)
      : Object.entries(provider.models || {});
    for (const [modelId, model] of entries) {
      const descriptor = models.find(item => item.runtimeModelId === `${provider.id}/${modelId}`);
      if (!descriptor) continue;
      const variants = extractVariants(model);
      descriptor.supportedReasoning = variants;
      descriptor.defaultReasoning = variants.includes('medium') ? 'medium' : variants[0];
    }
  }
}

export function openCodePromptRoute(model?: string, reasoningLevel?: string): { model?: { providerID: string; modelID: string }; variant?: string } {
  const route = model?.split('#')[0];
  const slash = route?.indexOf('/') ?? -1;
  return {
    ...(route && slash > 0 && slash < route.length - 1 ? { model: { providerID: route.slice(0, slash), modelID: route.slice(slash + 1) } } : {}),
    ...(reasoningLevel ? { variant: reasoningLevel } : {}),
  };
}

export class OpenCodeAdapter extends BaseRuntimeAdapter {
  readonly id = 'opencode';
  readonly name = 'OpenCode';
  readonly runtimeType: RuntimeType = 'opencode';

  private servers = new Map<string, ServerInstance>();
  private authResults = new Map<string, AuthInitiationResult & { profileId: string; integrationId?: string; attemptId?: string }>();
  private v2Forms = new Map<string, V2Field[]>();
  private v2ToolNames = new Map<string, Map<string, string>>();
  private abortControllers = new Map<string, AbortController>();
  private sseReadyPromises = new Map<string, Promise<void>>();
  private sessionContext = new Map<string, { missionId: string; taskId: string; attemptId?: string; runId?: string; serverKey: string; runtimeSessionId: string; preserveProviderSession?: boolean }>();
  private accumulatedTextBySession = new Map<string, { text: string; lastPartId?: string; lastSnapshot?: string }>();
  private pendingQuestions = new Map<string, QuestionAsked>();
  private questionDeliveries = new Set<string>();
  private profileModes = new Map<string, 'isolated' | 'shared_cli'>();
  private sseHandshakeTimeoutMs = DEFAULT_V2_SSE_HANDSHAKE_TIMEOUT_MS;
  private reusableSessions = new Map<string, ReusableOpenCodeSession>();
  private v2SessionAgents = new Map<string, 'build' | 'plan'>();
  private reasoningBuffers = new Map<string, {
    buffer: string;
    lastPartId?: string;
    lastSnapshot?: string;
    timer?: ReturnType<typeof setTimeout>;
  }>();

  override isSessionAlive(sessionId: string): boolean {
    const context = this.sessionContext.get(sessionId);
    const server = context ? this.servers.get(context.serverKey) : undefined;
    return Boolean(server && server.process.exitCode === null && !server.process.killed && this.activeSessions.has(sessionId));
  }

  getSessionTransport(sessionId: string): string | undefined {
    const context = this.sessionContext.get(sessionId);
    if (!context) return undefined;
    const server = this.servers.get(context.serverKey);
    if (!server || server.process.killed) return undefined;
    return 'http-session';
  }

  override async probeSessionResponsiveness(sessionId: string): Promise<boolean> {
    const context = this.sessionContext.get(sessionId);
    const server = context ? this.servers.get(context.serverKey) : undefined;
    if (!server || server.process.exitCode !== null || server.process.killed || !this.activeSessions.has(sessionId)) return false;
    try {
      await this.checkServerHealth(server, 1_000);
      return true;
    } catch {
      return false;
    }
  }

  override getSessionContinuityCapabilities(): SessionContinuityCapabilities {
    return { reuseWhileAlive: true, resumeAfterRestart: true };
  }

  override getAdapterCapabilities() {
    return {
      liveSteer: true,
      interactiveApproval: true,
      sessionResume: true,
      reuseWhileAlive: true,
      nativeAttachments: true,
    };
  }

  private apiPath(server: ServerInstance, pathname: string): string {
    return isOpenCodeV2(server.version) ? `/api${pathname}` : pathname;
  }

  private async checkServerHealth(server: ServerInstance, timeoutMs = 1_000): Promise<{ version?: string }> {
    const pathname = isOpenCodeV2(server.version) ? '/api/info' : '/global/health';
    const response = await this.fetchServer(server, pathname, {}, timeoutMs);
    if (!response.ok) throw new Error(`OpenCode health check failed (${response.status}).`);
    const contentType = response.headers.get('content-type') || '';
    if (contentType && !contentType.toLowerCase().includes('json')) {
      throw new Error(`OpenCode health endpoint returned unexpected content-type (${contentType}).`);
    }
    return (await response.json()) as { version?: string };
  }

  private async probeServerSession(server: ServerInstance, providerSessionId: string): Promise<boolean> {
    if (!server || server.process.killed || server.process.exitCode !== null) return false;
    const response = await this.fetchServer(
      server,
      this.apiPath(server, `/session/${encodeURIComponent(providerSessionId)}`),
      {},
      1_000,
    );
    if (!response.ok) return false;
    const sessionInfo = await response.json() as any;
    return (isOpenCodeV2(server.version) ? sessionInfo.data?.id : sessionInfo.id) === providerSessionId;
  }

  private canReuseRememberedSession(
    providerSessionId: string | undefined,
    expectedContext: OpenCodeExecutionContext,
    desiredAgent?: 'build' | 'plan',
  ): { remembered: ReusableOpenCodeSession; server: ServerInstance } | undefined {
    if (typeof providerSessionId !== 'string' || !providerSessionId.trim()) {
      return undefined;
    }
    if (!hasCompleteOpenCodeContext(expectedContext)) {
      return undefined;
    }
    const remembered = this.reusableSessions.get(providerSessionId);
    if (!remembered || !openCodeContextsMatch(remembered, expectedContext)) {
      return undefined;
    }
    const server = this.servers.get(remembered.serverKey);
    if (!server || server.process.killed || server.process.exitCode !== null || !openCodeContextsMatch(server, expectedContext)) {
      return undefined;
    }
    if (desiredAgent && isOpenCodeV2(server.version)) {
      const existingAgent = this.v2SessionAgents.get(providerSessionId);
      if ((desiredAgent === 'plan' && existingAgent !== 'plan') || (existingAgent && existingAgent !== desiredAgent)) {
        return undefined;
      }
    }
    return { remembered, server };
  }

  override async probeProviderSession(
    providerSessionId: string,
    options: {
      profileId?: string;
      accountProfileId?: string;
      cwd?: string;
      policyFingerprint?: string;
      controlPlaneKey?: string;
      controlPlaneEnabled?: boolean;
    } = {},
  ): Promise<boolean> {
    try {
      if (typeof providerSessionId !== 'string' || !providerSessionId.trim()) {
        return false;
      }
      const profileFromOption = typeof options.profileId === 'string' ? options.profileId.trim() : '';
      const accountFromOption = typeof options.accountProfileId === 'string' ? options.accountProfileId.trim() : '';
      if (profileFromOption && accountFromOption && profileFromOption !== accountFromOption) {
        return false;
      }
      const accountProfileId = accountFromOption || profileFromOption;
      if (!accountProfileId) {
        return false;
      }
      if (typeof options.cwd !== 'string' || !options.cwd.trim()) {
        return false;
      }
      if (typeof options.policyFingerprint !== 'string' || !options.policyFingerprint.trim()) {
        return false;
      }

      const rawControlPlaneKey = typeof options.controlPlaneKey === 'string' ? options.controlPlaneKey.trim() : '';
      let controlPlaneKey: string;
      if (rawControlPlaneKey) {
        if (options.controlPlaneEnabled === false && rawControlPlaneKey !== 'none') {
          return false;
        }
        if (options.controlPlaneEnabled === true && rawControlPlaneKey === 'none') {
          return false;
        }
        controlPlaneKey = rawControlPlaneKey;
      } else if (options.controlPlaneEnabled === false) {
        controlPlaneKey = 'none';
      } else {
        return false;
      }

      const canonicalCwd = canonicalizeOpenCodeCwd(options.cwd);
      const expectedContext: OpenCodeExecutionContext = {
        policyFingerprint: options.policyFingerprint,
        accountProfileId,
        canonicalCwd,
        controlPlaneKey,
      };
      const authorized = this.canReuseRememberedSession(providerSessionId, expectedContext);
      if (!authorized) {
        return false;
      }
      const { remembered, server } = authorized;
      if (!(await this.probeServerSession(server, providerSessionId))) return false;
      this.reusableSessions.set(providerSessionId, {
        serverKey: server.key,
        profileId: server.profileId,
        accountProfileId: server.accountProfileId,
        cwd: server.cwd,
        canonicalCwd: server.canonicalCwd,
        policyFingerprint: server.policyFingerprint,
        controlPlaneKey: server.controlPlaneKey,
        ...(remembered.controlPlaneSessionId ? { controlPlaneSessionId: remembered.controlPlaneSessionId } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  override async releaseProviderSession(providerSessionId: string): Promise<void> {
    const remembered = this.reusableSessions.get(providerSessionId);
    this.reusableSessions.delete(providerSessionId);
    this.v2SessionAgents.delete(providerSessionId);
    if (!remembered) return;
    const server = this.servers.get(remembered.serverKey);
    if (server) {
      await this.fetchServer(server, this.apiPath(server, `/session/${encodeURIComponent(providerSessionId)}`), { method: 'DELETE' }, 2_000).catch(() => undefined);
      if (server.dedicated) {
        const stillInUse = [...this.sessionContext.values()].some((ctx) => ctx.serverKey === server.key);
        if (!stillInUse) {
          void terminateProcessTree(server.process).catch(() => undefined);
          this.servers.delete(server.key);
          if (remembered.controlPlaneSessionId) {
            revokeControlPlaneAgent(remembered.controlPlaneSessionId);
          }
        }
      }
    }
  }

  constructor(eventBus?: LocalEventBus) {
    super(eventBus);
  }

  override configureProfile(profile: AccountProfile): void {
    if (profile.runtimeType !== this.runtimeType) return;
    this.profileModes.set(profile.id, profile.profileMode || (['existing_cli', 'existing_store'].includes(profile.authMethod || '') ? 'shared_cli' : 'isolated'));
  }

  private profileEnv(profileId: string): NodeJS.ProcessEnv {
    return this.profileModes.get(profileId) === 'shared_cli'
      ? {}
      : runtimeProfileEnv(this.runtimeType, profileId);
  }

  async discoverInstallation(): Promise<InstallationStatus> {
    const executable = await findExecutable('opencode');
    if (!executable) return { installed: false, error: 'OpenCode executable was not found in PATH.' };
    try {
      const version = (await runCommand(executable, ['--version'], { timeoutMs: 8_000 })).stdout.trim();
      return { installed: true, path: executable, version: version || undefined };
    } catch (error: any) {
      return { installed: true, path: executable, error: error?.message || 'Could not read OpenCode version.' };
    }
  }

  async probeCapabilities(): Promise<CapabilitySnapshot> {
    const install = await this.discoverInstallation();
    if (!install.installed) return {
      structuredEventStreaming: false, sessionResume: false, modelSelection: false,
      reasoningControl: false, toolCallEvents: false, interactiveApproval: false,
      usageInfo: false, cancellation: false, worktreeAwareness: false,
      headlessAuth: false, nativeSubAgent: false,
    };
    return {
      structuredEventStreaming: true,
      sessionResume: true,
      modelSelection: true,
      reasoningControl: true,
      toolCallEvents: true,
      interactiveApproval: true,
      interactiveQuestions: true,
      usageInfo: true,
      cancellation: true,
      worktreeAwareness: true,
      headlessAuth: true,
      nativeSubAgent: true,
    };
  }

  async getAuthMethods(): Promise<AuthMethodDescriptor[]> {
    return [
      { id: 'existing_cli', name: 'Attach existing OpenCode CLI', type: 'command', description: 'Uses the providers and models already configured by your normal OpenCode CLI. No OpenCode account is copied into AtrisAgent.' },
      { id: 'provider_oauth', name: 'Provider OAuth (isolated profile)', type: 'oauth', description: 'Uses the provider methods returned by OpenCode `/provider/auth` in an AtrisAgent-managed isolated profile.' },
      { id: 'provider_secret', name: 'Provider API key / token (isolated profile)', type: 'api_key', description: 'Sends credentials to the official OpenCode `/auth/:id` endpoint. AtrisAgent never writes the secret to its database.' },
    ];
  }

  async beginAuthentication(method = 'existing_cli', options: Record<string, unknown> = {}): Promise<AuthInitiationResult> {
    const authId = crypto.randomUUID();
    const profileId = typeof options.profileId === 'string' ? options.profileId : 'default';
    if (method === 'existing_cli' || method === 'existing_store') {
      const connected = await this.verifyAuthentication(profileId);
      const result = {
        authId,
        method,
        status: connected === 'connected' ? 'completed' as const : 'failed' as const,
        instructions: connected === 'connected'
          ? 'The existing OpenCode CLI configuration contains at least one connected provider.'
          : 'No provider is connected in the selected OpenCode CLI configuration. Open OpenCode and run /connect, then verify again.',
        profileId,
      };
      this.authResults.set(authId, result);
      return result;
    }

    const server = await this.ensureServer(profileId);
    const v2 = isOpenCodeV2(server.version);
    const providerId = typeof options.providerId === 'string' ? options.providerId : '';
    if (!providerId) return { authId, method, status: 'failed', instructions: 'providerId is required.' };
    if (method === 'provider_secret') {
      const secret = typeof options.secret === 'string' ? options.secret : '';
      if (!secret) return { authId, method, status: 'failed', instructions: 'A provider secret is required.' };
      const schema = typeof options.authPayload === 'object' && options.authPayload ? options.authPayload as Record<string, unknown> : { key: secret };
      const response = v2
        ? await this.fetchServer(server, `/api/integration/${encodeURIComponent(providerId)}/connect/key`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(schema),
        })
        : await this.fetchServer(server, `/auth/${encodeURIComponent(providerId)}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(schema),
        });
      const result = {
        authId, method, status: response.ok ? 'completed' as const : 'failed' as const,
        instructions: response.ok ? 'Credentials were handed to OpenCode and were not persisted by AtrisAgent.' : `OpenCode rejected credentials (${response.status}).`,
        profileId,
      };
      this.authResults.set(authId, result);
      return result;
    }

    const authIndex = Number(options.authIndex ?? 0);
    const methodID = typeof options.methodId === 'string' && options.methodId ? options.methodId : String(options.authIndex ?? 'oauth');
    const response = v2
      ? await this.fetchServer(server, `/api/integration/${encodeURIComponent(providerId)}/connect/oauth`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ methodID }),
      })
      : await this.fetchServer(server, `/provider/${encodeURIComponent(providerId)}/oauth/authorize`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method: authIndex }),
      });
    if (!response.ok) return { authId, method, status: 'failed', instructions: `OAuth authorization failed (${response.status}).` };
    const rawAuthorization = await response.json() as any;
    const authorization = v2 && rawAuthorization?.data ? rawAuthorization.data : rawAuthorization;
    const result = {
      authId,
      method,
      status: 'pending' as const,
      url: authorization.url,
      instructions: authorization.instructions || authorization.message || 'Complete the provider OAuth flow, then return to AtrisAgent.',
      profileId,
      ...(v2 ? { integrationId: providerId, attemptId: typeof authorization.attemptID === 'string' ? authorization.attemptID : undefined } : {}),
    };
    this.authResults.set(authId, result);
    return result;
  }

  async pollAuthentication(authId: string): Promise<AuthPollResult> {
    const flow = this.authResults.get(authId);
    if (!flow) return { authId, status: 'error', message: 'Authentication flow not found.' };
    if (flow.integrationId && flow.attemptId) {
      try {
        const server = await this.ensureServer(flow.profileId);
        if (isOpenCodeV2(server.version)) {
          const response = await this.fetchServer(
            server,
            `/api/integration/${encodeURIComponent(flow.integrationId)}/connect/oauth/${encodeURIComponent(flow.attemptId)}`,
          );
          if (response.ok) {
            const payload = await response.json() as any;
            const statusValue = payload?.data?.status || payload?.status;
            if (statusValue === 'failed' || statusValue === 'cancelled') {
              return { authId, status: 'error', message: payload?.data?.error || 'OpenCode OAuth flow failed.' };
            }
          }
        }
      } catch { /* Fall back to verifyAuthentication below. */ }
    }
    const status = await this.verifyAuthentication(flow.profileId);
    return {
      authId,
      status,
      message: status === 'connected' ? 'At least one OpenCode provider is connected.' : flow.instructions,
    };
  }

  async verifyAuthentication(profileId = 'default'): Promise<AccountProfileStatus> {
    const install = await this.discoverInstallation();
    if (!install.installed || !install.path) return 'not_installed';
    try {
      if (this.profileModes.get(profileId) === 'shared_cli') {
        const v2 = isOpenCodeV2(install.version);
        const result = await runCommand(install.path, v2 ? ['auth', 'list', '--format', 'json'] : ['auth', 'list'], {
          env: this.profileEnv(profileId),
          timeoutMs: 12_000,
        });
        if (v2) return hasOpenCodeConnections(JSON.parse(result.stdout)) ? 'connected' : 'login_required';
        const output = `${result.stdout}\n${result.stderr}`.trim().toLowerCase();
        return !output || /no\s+(?:auth|credential|provider)|not\s+connected/.test(output)
          ? 'login_required'
          : 'connected';
      }

      const server = await this.ensureServer(profileId);
      const v2 = isOpenCodeV2(server.version);
      if (v2) {
        let rows: unknown[] = [];
        for (let attempt = 0; attempt < 5; attempt++) {
          const response = await this.fetchServer(server, '/api/integration');
          if (!response.ok) return 'error';
          const data = await response.json() as any;
          if (!Array.isArray(data?.data)) return 'error';
          rows = data.data;
          if (rows.length > 0) break;
          if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 300));
        }
        return hasOpenCodeConnections(rows) ? 'connected' : 'login_required';
      }
      const response = await this.fetchServer(server, '/provider');
      if (!response.ok) return 'error';
      const data = await response.json() as any;
      return Array.isArray(data.connected) && data.connected.length > 0 ? 'connected' : 'login_required';
    } catch {
      return 'error';
    }
  }

  async logout(profileId = 'default'): Promise<void> {
    for (const [key, server] of this.servers.entries()) {
      if (server.profileId !== profileId) continue;
      await terminateProcessTree(server.process);
      this.servers.delete(key);
    }
    if (this.profileModes.get(profileId) === 'shared_cli') {
      // Detaching a shared CLI must never delete the user's normal OpenCode auth/config files.
      this.profileModes.delete(profileId);
      return;
    }
    const profileRoot = getRuntimeProfileDir(this.runtimeType, profileId);
    // OpenCode stores provider credentials under its profile-scoped data directory.
    // Explicit logout removes only this AtrisAgent-managed isolated profile.
    fs.rmSync(profileRoot, { recursive: true, force: true });
    this.profileModes.delete(profileId);
  }

  async discoverModels(profileId = 'default'): Promise<ModelDescriptor[]> {
    if (this.profileModes.get(profileId) === 'shared_cli') {
      return this.discoverModelsFromCli(profileId);
    }

    const server = await this.ensureServer(profileId);
    if (isOpenCodeV2(server.version)) return this.v2Descriptors(server, profileId);
    const response = await this.fetchServer(server, '/config/providers');
    if (!response.ok) throw new Error(`OpenCode catalog request failed (${response.status}).`);
    const data = await response.json() as any;
    const providers: OpenCodeProvider[] = Array.isArray(data.providers) ? data.providers : [];
    const descriptors: ModelDescriptor[] = [];
    for (const provider of providers) {
      const providerId = provider.id || 'unknown';
      const models = Array.isArray(provider.models)
        ? provider.models.map((model: any) => [model.id || model.name, model] as const)
        : Object.entries(provider.models || {});
      for (const [modelId, modelValue] of models) {
        if (!modelId) continue;
        const model = modelValue as any;
        const variants = extractVariants(model);
        descriptors.push({
          catalogId: `${this.id}:${profileId}:${providerId}/${modelId}`,
          runtimeId: this.runtimeType,
          accountProfileId: profileId,
          providerId: this.mapProvider(providerId),
          runtimeModelId: `${providerId}/${modelId}`,
          displayName: model.name || model.displayName || modelId,
          description: model.description,
          supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
          supportedReasoning: variants,
          defaultReasoning: variants.includes('medium') ? 'medium' : variants[0],
          inputModalities: model.modalities?.input || model.input || ['text'],
          outputModalities: model.modalities?.output || model.output,
          contextWindow: model.limit?.context || model.contextWindow,
          maxOutputTokens: model.limit?.output || model.maxOutputTokens,
          availability: 'available',
          source: 'discovered',
          routeLabel: `OpenCode · ${provider.name || providerId}`,
          discoveredAt: new Date().toISOString(),
          isDefault: data.default?.[providerId] === modelId,
        });
      }
    }
    return descriptors;
  }

  private async v2Descriptors(server: ServerInstance, profileId: string): Promise<ModelDescriptor[]> {
    let payload: any;
    for (let attempt = 0; attempt < 6; attempt++) {
      const response = await this.fetchServer(server, '/api/model');
      if (!response.ok) throw new Error(`OpenCode catalog request failed (${response.status}).`);
      payload = await response.json();
      if (Array.isArray(payload?.data) && payload.data.length > 0) break;
      if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 350));
    }
    return v2Models(payload).map(model => {
      const runtimeModelId = `${model.providerID}/${model.id}`;
      const variants = v2Reasoning(model);
      return {
        catalogId: `${this.id}:${profileId}:${runtimeModelId}`, runtimeId: this.runtimeType, accountProfileId: profileId,
        providerId: this.mapProvider(model.providerID), runtimeModelId, displayName: model.name || model.id,
        supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
        supportedReasoning: variants, defaultReasoning: variants.includes('medium') ? 'medium' : variants[0],
        inputModalities: model.capabilities?.input || ['text'], outputModalities: model.capabilities?.output,
        contextWindow: model.limit?.context, maxOutputTokens: model.limit?.output,
        source: 'discovered', availability: 'available', discoveredAt: new Date().toISOString(),
        routeLabel: `OpenCode · ${model.providerID}`,
      };
    });
  }

  private async discoverModelsFromCli(profileId: string): Promise<ModelDescriptor[]> {
    const install = await this.discoverInstallation();
    if (!install.installed || !install.path) return [];
    const result = await runCommand(install.path, isOpenCodeV2(install.version) ? ['models'] : ['models', '--refresh'], {
      env: this.profileEnv(profileId),
      timeoutMs: 45_000,
    });
    const seen = new Set<string>();
    const models: ModelDescriptor[] = [];
    for (const rawLine of result.stdout.split(/\r?\n/)) {
      const line = rawLine.replace(/\u001b\[[0-9;]*m/g, '').trim();
      const match = line.match(/^([A-Za-z0-9_.-]+)\/([^\s]+)(?:\s|$)/);
      if (!match) continue;
      const providerId = match[1];
      const modelId = match[2];
      const runtimeModelId = `${providerId}/${modelId}`;
      if (seen.has(runtimeModelId)) continue;
      seen.add(runtimeModelId);
      models.push({
        catalogId: `${this.id}:${profileId}:${runtimeModelId}`,
        runtimeId: this.runtimeType,
        accountProfileId: profileId,
        providerId: this.mapProvider(providerId),
        runtimeModelId,
        displayName: modelId.split(/[._-]+/).filter(Boolean).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' '),
        description: `Model reported by the attached OpenCode CLI provider ${providerId}.`,
        supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'],
        supportedReasoning: [],
        inputModalities: ['text'],
        availability: 'available',
        source: 'discovered',
        routeLabel: `OpenCode CLI · ${providerId}`,
        entitlement: 'Available through the attached OpenCode CLI configuration',
        discoveredAt: new Date().toISOString(),
      });
    }
    // `opencode models` lists IDs but not model variants. The TUI's reasoning
    // levels are variants; enrich only the CLI-verified models from the same
    // profile's provider catalog, without treating catalog entries as available.
    if (models.length) {
      try {
        const server = await this.ensureServer(profileId);
        if (isOpenCodeV2(server.version)) {
          const enriched = new Map((await this.v2Descriptors(server, profileId)).map(m => [m.runtimeModelId, m]));
          return models.map(model => enriched.get(model.runtimeModelId) || model);
        }
        const response = await this.fetchServer(server, '/config/providers');
        if (response.ok) {
          const data = await response.json() as {providers?: OpenCodeProvider[]};
          enrichOpenCodeModelVariants(models, data.providers || []);
        }
      } catch { /* A catalog probe must not hide models already verified by the CLI. */ }
    }
    return models;
  }

  private mapProvider(providerId: string): Provider {
    const id = providerId.toLowerCase();
    if (id.includes('openai')) return 'openai';
    if (id.includes('anthropic') || id.includes('claude')) return 'anthropic';
    if (id.includes('google') || id.includes('gemini')) return 'google';
    if (id.includes('local') || id.includes('ollama') || id.includes('lmstudio')) return 'local';
    return 'opencode';
  }

  async discoverAccounts(): Promise<AccountProfile[]> {
    return [];
  }

  async discoverUsage(sessionId?: string): Promise<UsageSnapshot | null> {
    if (!sessionId) return null;
    const context = this.sessionContext.get(sessionId);
    const server = context ? this.servers.get(context.serverKey) : undefined;
    if (!context || !server) return null;
    try {
      const response = await this.fetchServer(
        server,
        this.apiPath(server, `/session/${encodeURIComponent(context.runtimeSessionId)}/message`),
        {},
        3_000,
      );
      if (!response.ok) return null;
      const data = (await response.json()) as unknown;
      const list = Array.isArray(data)
        ? data
        : isOpenCodeV2(server.version) && Array.isArray((data as any)?.data) ? (data as any).data
          : data && typeof data === 'object' && Array.isArray((data as any).messages)
          ? (data as any).messages
          : [];
      if (!list.length) return null;

      const seen = new Set<string>();
      let inputTokens = 0;
      let outputTokens = 0;
      let cachedTokens = 0;
      let reasoningTokens = 0;
      let totalCost = 0;
      let hasCost = false;
      let hasTokens = false;

      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const info = (item as any).info && typeof (item as any).info === 'object' ? (item as any).info : item;
        const id = typeof info.id === 'string' ? info.id : undefined;
        if (id) {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        const tokens = info.tokens || info.usage;
        if (tokens && typeof tokens === 'object') {
          const input = Number(tokens.input ?? tokens.input_tokens ?? 0);
          const output = Number(tokens.output ?? tokens.output_tokens ?? 0);
          const reasoning = Number(tokens.reasoning ?? tokens.reasoning_output_tokens ?? 0);
          const cacheRead = Number(tokens.cache?.read ?? tokens.cache_read_input_tokens ?? 0);
          const cacheWrite = Number(tokens.cache?.write ?? tokens.cache_creation_input_tokens ?? 0);
          if ([input, output, reasoning, cacheRead, cacheWrite].some((n) => Number.isFinite(n) && n > 0)) {
            hasTokens = true;
          }
          if (Number.isFinite(input) && input > 0) inputTokens += input;
          if (Number.isFinite(output) && output > 0) outputTokens += output;
          if (Number.isFinite(reasoning) && reasoning > 0) reasoningTokens += reasoning;
          if (Number.isFinite(cacheRead) && cacheRead > 0) cachedTokens += cacheRead;
          if (Number.isFinite(cacheWrite) && cacheWrite > 0) cachedTokens += cacheWrite;
        }
        if (typeof info.cost === 'number' && Number.isFinite(info.cost) && info.cost >= 0) {
          totalCost += info.cost;
          hasCost = true;
        }
      }

      if (!hasTokens && !hasCost) return null;
      return {
        inputTokens: Math.max(0, Math.round(inputTokens)),
        outputTokens: Math.max(0, Math.round(outputTokens)),
        cachedTokens: Math.max(0, Math.round(cachedTokens)),
        reasoningTokens: Math.max(0, Math.round(reasoningTokens)),
        totalCost: hasCost ? totalCost : null,
        currency: hasCost ? 'USD' : '',
        timestamp: new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  async startSession(request: StartSessionRequest): Promise<AgentSession> {
    const profileId = 'default';
    const workspaceCwd = request.worktreePath || request.workspacePath || undefined;
    const server = await this.ensureServer(profileId, workspaceCwd);
    const v2 = isOpenCodeV2(server.version);
    const createBody: Record<string, unknown> = { title: `AtrisAgent · ${request.model}` };
    if (v2 && request.model) {
      try {
        const ref = v2ModelRef(request.model);
        if (ref) createBody.model = ref;
      } catch { /* Non-provider/model route falls back to OpenCode default. */ }
    }
    const response = await this.fetchServer(server, this.apiPath(server, '/session'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(createBody),
    });
    if (!response.ok) throw new Error(`OpenCode failed to create a session (${response.status}).`);
    const created = await response.json() as any;
    const id = (v2 ? created?.data?.id : created?.id || created?.sessionID) || crypto.randomUUID();
    const session: AgentSession = { id, agentInstanceId: id, runtimeSessionId: id, startedAt: new Date().toISOString(), endedAt: null };
    this.activeSessions.set(id, session);
    this.sessionContext.set(id, {
      missionId: id,
      taskId: id,
      serverKey: server.key,
      runtimeSessionId: id,
    });
    return session;
  }

  async sendInput(sessionId: string, input: AgentInput): Promise<void> {
    const context = this.sessionContext.get(sessionId);
    if (!context) {
      throw new Error(`OpenCode session ${sessionId} is not initialized.`);
    }
    const server = this.getServer(context.serverKey);
    const runtimeSessionId = context.runtimeSessionId || sessionId;
    if (!this.abortControllers.has(sessionId)) {
      await this.ensureEventStreamReady(sessionId, server);
    } else {
      await this.sseReadyPromises.get(sessionId);
    }
    const model = input.metadata?.model;
    if (isOpenCodeV2(server.version)) {
      if (model) {
        const modelRef = typeof model === 'string'
          ? v2ModelRef(model)
          : typeof model === 'object' && typeof (model as any).providerID === 'string' && (typeof (model as any).id === 'string' || typeof (model as any).modelID === 'string')
            ? { providerID: (model as any).providerID, id: (model as any).id || (model as any).modelID, ...((model as any).variant ? { variant: (model as any).variant } : {}) }
            : undefined;
        if (modelRef) {
          const switchRes = await this.fetchServer(server, `/api/session/${encodeURIComponent(runtimeSessionId)}/model`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: modelRef }),
          });
          if (!switchRes.ok) throw new Error(`OpenCode model switch failed (${switchRes.status}).`);
        }
      }
      const response = await this.fetchServer(server, `/api/session/${encodeURIComponent(runtimeSessionId)}/prompt`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: input.content }),
      });
      if (!response.ok) throw new Error(`OpenCode message failed (${response.status}).`);
      return;
    }
    const body: Record<string, unknown> = {
      parts: [{ type: 'text', text: input.content }],
      noReply: false,
    };
    if (model && typeof model === 'object') body.model = model;
    const response = await this.fetchServer(server, `/session/${encodeURIComponent(runtimeSessionId)}/prompt_async`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`OpenCode message failed (${response.status}).`);
  }

  async *streamEvents(sessionId: string): AsyncIterable<AgentEvent> {
    if (!this.eventBus) return;
    const queue: AgentEvent[] = [];
    let wake: (() => void) | undefined;
    const unsubscribe = this.eventBus.on('*', (event) => {
      if ((event as any).agentInstanceId !== sessionId) return;
      if (queue.length >= MAX_STREAM_EVENT_QUEUE) {
        queue.shift();
      }
      queue.push(event); wake?.(); wake = undefined;
    });
    try {
      while (this.activeSessions.has(sessionId) || queue.length) {
        if (queue.length) yield queue.shift()!;
        else await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally { unsubscribe(); }
  }

  async respondToApproval(requestId: string, decision: ApprovalDecision): Promise<void> {
    const colonIdx = requestId.indexOf(':');
    const sessionId = colonIdx > 0 ? requestId.slice(0, colonIdx) : '';
    const permissionId = colonIdx > 0 ? requestId.slice(colonIdx + 1) : '';
    const context = this.sessionContext.get(sessionId);
    if (!context || !permissionId) throw new Error('OpenCode approval request must be `<sessionId>:<permissionId>`.');
    const server = this.getServer(context.serverKey);
    const v2 = isOpenCodeV2(server.version);
    const response = v2
      ? await this.fetchServer(server, `/api/session/${encodeURIComponent(context.runtimeSessionId)}/permission/${encodeURIComponent(permissionId)}/reply`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: decision === 'approved' ? 'once' : 'reject' }),
      })
      : await this.fetchServer(server, `/session/${encodeURIComponent(context.runtimeSessionId)}/permissions/${encodeURIComponent(permissionId)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ response: decision === 'approved' ? 'once' : 'reject', remember: false }),
      });
    if (!response.ok) throw new Error(`OpenCode permission response failed (${response.status}).`);
  }

  override getPendingQuestion(sessionId: string, requestId: string): QuestionAsked | undefined {
    return this.pendingQuestions.get(JSON.stringify([sessionId, requestId]));
  }

  override isAwaitingUser(sessionId: string): boolean {
    return [...this.pendingQuestions.values()].some(question => question.agentInstanceId === sessionId);
  }

  override async respondToQuestion(sessionId: string, requestId: string, answers: string[][]): Promise<void> {
    await this.deliverQuestion(sessionId, requestId, 'reply', answers);
  }

  override async rejectQuestion(sessionId: string, requestId: string): Promise<void> {
    await this.deliverQuestion(sessionId, requestId, 'reject');
  }

  private async deliverQuestion(sessionId: string, requestId: string, action: 'reply' | 'reject', answers?: string[][]): Promise<void> {
    const key = JSON.stringify([sessionId, requestId]);
    const question = this.pendingQuestions.get(key);
    const context = this.sessionContext.get(sessionId);
    if (!question || !context || question.runtimeSessionId !== context.runtimeSessionId || !this.activeSessions.has(sessionId)) {
      throw new Error('This OpenCode question is no longer pending in the originating session. Reload or retry the task.');
    }
    if (this.questionDeliveries.has(key)) throw new Error('An answer is already being delivered for this question.');
    this.questionDeliveries.add(key);
    try {
      const server = this.getServer(context.serverKey);
      if (isOpenCodeV2(server.version)) {
        let response: Response;
        if (action === 'reply') {
          const fields = this.v2Forms.get(key);
          if (!fields) throw new Error('OpenCode form schema is no longer available for this question.');
          const answer = v2FormAnswer(fields, answers!);
          response = await this.fetchServer(
            server,
            `/api/session/${encodeURIComponent(context.runtimeSessionId)}/form/${encodeURIComponent(requestId)}/reply`,
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer }) },
          );
        } else {
          response = await this.fetchServer(
            server,
            `/api/session/${encodeURIComponent(context.runtimeSessionId)}/form/${encodeURIComponent(requestId)}`,
            { method: 'DELETE' },
          );
        }
        if (!response.ok) throw new Error(`OpenCode form ${action} failed (${response.status}).`);
        this.v2Forms.delete(key);
        if (this.pendingQuestions.get(key) === question) {
          this.pendingQuestions.delete(key);
          this.emitEvent(action === 'reply'
            ? { ...question, id: crypto.randomUUID(), type: 'question_replied', answers: answers!, timestamp: new Date().toISOString() }
            : { ...question, id: crypto.randomUUID(), type: 'question_rejected', reason: 'Question cancelled by user', outcome: 'rejected', timestamp: new Date().toISOString() });
        }
        return;
      }
      // Use this session's authenticated server AND directory; never a new unauthenticated client.
      const response = await this.fetchServer(server, `/question/${encodeURIComponent(requestId)}/${action}?directory=${encodeURIComponent(server.cwd)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        ...(action === 'reply' ? { body: JSON.stringify({ answers }) } : {}),
      });
      if (!response.ok) throw new Error(`OpenCode question ${action} failed (${response.status}).`);
      const confirmed = await response.json().catch(() => null);
      if (confirmed !== true) throw new Error('OpenCode did not confirm acceptance of the question response. Reload before retrying.');
      // A true result is authoritative provider acceptance, even if SSE arrives later or is lost.
      if (this.pendingQuestions.get(key) === question) {
        this.pendingQuestions.delete(key);
        this.emitEvent(action === 'reply'
          ? { ...question, id: crypto.randomUUID(), type: 'question_replied', answers: answers!, timestamp: new Date().toISOString() }
          : { ...question, id: crypto.randomUUID(), type: 'question_rejected', reason: 'Question cancelled by user', outcome: 'rejected', timestamp: new Date().toISOString() });
      }
    } finally { this.questionDeliveries.delete(key); }
  }

  override async cancel(sessionId: string): Promise<void> {
    this.markSessionCancelled(sessionId);
    try {
      const context = this.sessionContext.get(sessionId);
      if (context) {
        const server = this.servers.get(context.serverKey);
        if (server && server.process.exitCode === null && !server.process.killed) {
          const cancelPath = isOpenCodeV2(server.version)
            ? `/api/session/${encodeURIComponent(context.runtimeSessionId)}/interrupt`
            : `/session/${encodeURIComponent(context.runtimeSessionId)}/abort`;
          const aborted = await this.fetchServer(server, cancelPath, { method: 'POST' }, 2_000)
            .then((response) => response.ok, () => false);
          if (server.dedicated) await terminateProcessTree(server.process);
          else if (!aborted) throw new Error('OpenCode did not confirm session cancellation; retry before cleaning its worktree.');
        }
      }
    } finally {
      this.cleanupSession(sessionId);
    }
  }

  override async shutdown(): Promise<void> {
    for (const sessionId of [...this.activeSessions.keys()]) {
      try {
        await this.cancel(sessionId);
      } catch {
        this.cleanupSession(sessionId);
      }
    }
    await Promise.all([...this.servers.values()].map((server) => terminateProcessTree(server.process).catch(() => undefined)));
    for (const remembered of this.reusableSessions.values()) {
      if (remembered.controlPlaneSessionId) revokeControlPlaneAgent(remembered.controlPlaneSessionId);
    }
    this.servers.clear();
    this.reusableSessions.clear();
    this.v2SessionAgents.clear();
    await super.shutdown();
  }

  async spawnAgent(options: SpawnAgentOptions): Promise<AgentSession> {
    const profileId = options.profileId || 'default';
    const accountProfileId = profileId;
    const workspaceCwd = path.resolve(options.worktreePath || options.cwd || process.cwd());
    const canonicalCwd = canonicalizeOpenCodeCwd(workspaceCwd);
    const agentInstanceId = options.sessionId || crypto.randomUUID();
    const controlPlane = prepareControlPlaneSession(options, agentInstanceId);
    const controlPlaneKey = buildOpenCodeControlPlaneKey(controlPlane);
    const translated = translatePermissionForRuntime({
      runtimeType: 'opencode',
      transport: 'http-session',
      role: options.role,
      permissionMode: options.permissionMode,
      accessMode: options.accessMode,
      explicitWriteGrant: options.explicitWriteGrant,
      planningScope: options.planningScope,
      planningControls: options.planningControls,
      trustProfile: options.trustProfile,
      fullAccessConfirmation: options.fullAccessConfirmation,
      expectedFullAccessScope: options.expectedFullAccessScope,
      sessionId: agentInstanceId,
      policyRevision: options.policyRevision,
      isolated: options.isolated,
      worktreePath: options.worktreePath,
      cwd: workspaceCwd,
      enableCoordinationMcp: options.enableCoordinationMcp,
      isChildWorker: options.isChildWorker,
    });
    const policyFingerprint = translated.policyFingerprint;
    const permissionConfig = translated.openCode?.configPermission;
    const desiredAgent = translated.openCode!.agent;
    const expectedContext: OpenCodeExecutionContext = {
      policyFingerprint,
      accountProfileId,
      canonicalCwd,
      controlPlaneKey,
    };

    let createdServer: ServerInstance | undefined;
    let createdSessionId: string | undefined;
    try {
      const authorizedReuse = this.canReuseRememberedSession(
        options.providerSessionId,
        expectedContext,
        desiredAgent,
      );
      let runtimeSessionId = authorizedReuse ? options.providerSessionId : undefined;
      const server = authorizedReuse
        ? authorizedReuse.server
        : await this.ensureServer(profileId, workspaceCwd, controlPlane, agentInstanceId, policyFingerprint, permissionConfig);
      if (!authorizedReuse) {
        createdServer = server;
      }
      const v2 = isOpenCodeV2(server.version);
      if (runtimeSessionId && !(await this.probeServerSession(server, runtimeSessionId))) {
        throw new Error('OpenCode provider session is unavailable or failed health validation.');
      }
      if (!runtimeSessionId) {
        const createBody: Record<string, unknown> = { title: `${options.role || 'agent'} · ${options.taskId}` };
        if (v2) {
          createBody.agent = desiredAgent;
          if (options.model) {
            const ref = v2ModelRef(options.model, options.reasoningLevel);
            if (ref) createBody.model = ref;
          }
        }
        const createResponse = await this.fetchServer(server, this.apiPath(server, '/session'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(createBody),
        });
        if (!createResponse.ok) throw new Error(`OpenCode failed to create a session (${createResponse.status}).`);
        const created = await createResponse.json() as any;
        runtimeSessionId = v2 ? created?.data?.id : created?.id || created?.sessionID;
        if (!runtimeSessionId) throw new Error('OpenCode session response did not contain an id.');
        createdSessionId = runtimeSessionId;
        if (v2) {
          this.v2SessionAgents.set(runtimeSessionId, desiredAgent);
        }
      } else if (v2 && options.model) {
        const ref = v2ModelRef(options.model, options.reasoningLevel);
        if (ref) {
          await this.fetchServer(server, `/api/session/${encodeURIComponent(runtimeSessionId)}/model`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: ref }),
          }).catch(() => undefined);
        }
      }

      const session: AgentSession = {
        id: agentInstanceId,
        agentInstanceId,
        runtimeSessionId,
        startedAt: new Date().toISOString(),
        endedAt: null,
      };
      this.activeSessions.set(agentInstanceId, session);
      this.accumulatedTextBySession.delete(agentInstanceId);
      this.sessionContext.set(agentInstanceId, {
        missionId: options.missionId,
        taskId: options.taskId,
        attemptId: options.attemptId,
        runId: options.runId,
        serverKey: server.key,
        runtimeSessionId,
        preserveProviderSession: Boolean(options.preserveProviderSession),
      });
      this.emitEvent({ id: crypto.randomUUID(), type: 'agent_started', missionId: options.missionId, agentInstanceId, role: String(options.role || 'builder'), model: options.model || 'OpenCode default', timestamp: new Date().toISOString() });

      // Establish SSE subscription (and await v2 server.connected / headers) before submitting any prompt.
      await this.ensureEventStreamReady(agentInstanceId, server);
      if (options.preserveProviderSession) {
        const existingReusable = this.reusableSessions.get(runtimeSessionId);
        this.reusableSessions.set(runtimeSessionId, {
          serverKey: server.key,
          profileId,
          accountProfileId,
          cwd: workspaceCwd,
          canonicalCwd,
          policyFingerprint,
          controlPlaneKey,
          controlPlaneSessionId: existingReusable?.controlPlaneSessionId || (controlPlane ? agentInstanceId : undefined),
        });
      }
      const prompt = appendControlPlaneInstructions(options.prompt, controlPlane, workspaceCwd);
      const validAttachments = validateLocalAttachments(options.attachments);
      const fileParts = validAttachments.map((att) => ({
        type: 'file',
        mime: att.mimeType || 'application/octet-stream',
        url: pathToFileURL(att.providerPath).href,
        filename: att.name,
      }));
      const response = v2
        ? await this.fetchServer(server, `/api/session/${encodeURIComponent(runtimeSessionId)}/prompt`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: prompt,
            ...(fileParts.length ? { parts: fileParts } : {}),
          }),
        })
        : await this.fetchServer(server, `/session/${encodeURIComponent(runtimeSessionId)}/prompt_async`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...openCodePromptRoute(options.model, options.reasoningLevel),
            agent: desiredAgent,
            parts: [{ type: 'text', text: prompt }, ...fileParts],
          }),
        });
      if (!response.ok) {
        await this.cancel(agentInstanceId);
        throw new Error(`OpenCode prompt submission failed (${response.status}).`);
      }
      return session;
    } catch (error) {
      if (createdSessionId) {
        this.reusableSessions.delete(createdSessionId);
        this.v2SessionAgents.delete(createdSessionId);
      }
      this.cleanupSession(agentInstanceId);
      if (createdServer?.dedicated) {
        const stillInUse = [...this.sessionContext.values()].some((ctx) => ctx.serverKey === createdServer!.key);
        if (!stillInUse && this.servers.get(createdServer.key) === createdServer) {
          void terminateProcessTree(createdServer.process).catch(() => undefined);
          this.servers.delete(createdServer.key);
        }
      }
      revokeControlPlaneAgent(agentInstanceId);
      throw error;
    }
  }

  private mapAgentMode(
    options: Pick<SpawnAgentOptions, 'role' | 'accessMode' | 'planningScope' | 'explicitWriteGrant' | 'permissionMode' | 'planningControls' | 'trustProfile' | 'fullAccessConfirmation' | 'expectedFullAccessScope' | 'policyRevision' | 'sessionId'>,
  ): 'build' | 'plan' {
    return translatePermissionForRuntime({
      runtimeType: 'opencode',
      transport: 'http-session',
      role: options.role,
      permissionMode: options.permissionMode,
      accessMode: options.accessMode,
      explicitWriteGrant: options.explicitWriteGrant,
      planningScope: options.planningScope,
      planningControls: options.planningControls,
      trustProfile: options.trustProfile,
      fullAccessConfirmation: options.fullAccessConfirmation,
      expectedFullAccessScope: options.expectedFullAccessScope,
      sessionId: options.sessionId,
      policyRevision: options.policyRevision,
    }).openCode!.agent;
  }

  getServerKey(
    profileId: string,
    cwd: string,
    policyFingerprint: string,
    controlPlane?: PreparedControlPlaneSession,
    sessionKey?: string,
  ): string {
    const controlPlaneKey = buildOpenCodeControlPlaneKey(controlPlane);
    return buildOpenCodeServerKey({
      profileId,
      cwd,
      policyFingerprint,
      controlPlaneKey,
      sessionKey: controlPlane && sessionKey ? sessionKey : undefined,
    });
  }

  private async ensureServer(
    profileId = 'default',
    requestedCwd?: string,
    controlPlane?: PreparedControlPlaneSession,
    sessionKey?: string,
    policyFingerprint?: string,
    permissionConfig?: OpenCodePermissionRuleMap,
  ): Promise<ServerInstance> {
    const profileDir = getRuntimeProfileDir(this.runtimeType, profileId);
    const cwd = path.resolve(requestedCwd || profileDir);
    const accountProfileId = profileId;
    const canonicalCwd = canonicalizeOpenCodeCwd(cwd);
    const controlPlaneKey = buildOpenCodeControlPlaneKey(controlPlane);
    const defaultTranslation = !policyFingerprint
      ? translatePermissionForRuntime({ runtimeType: 'opencode', transport: 'http-session', role: 'researcher', permissionMode: 'read_only' })
      : undefined;
    const effectiveFingerprint = policyFingerprint || defaultTranslation!.policyFingerprint;
    const effectivePermissionConfig = permissionConfig || defaultTranslation?.openCode?.configPermission;
    const expectedContext: OpenCodeExecutionContext = {
      policyFingerprint: effectiveFingerprint,
      accountProfileId,
      canonicalCwd,
      controlPlaneKey,
    };
    const key = this.getServerKey(profileId, cwd, effectiveFingerprint, controlPlane, sessionKey);
    const existing = this.servers.get(key);
    if (existing && !existing.process.killed && openCodeContextsMatch(existing, expectedContext)) {
      try {
        await this.checkServerHealth(existing, 1_000);
        return existing;
      } catch {
        await terminateProcessTree(existing.process).catch(() => undefined);
        this.servers.delete(key);
      }
    }
    if (policyFingerprint && !effectivePermissionConfig) {
      throw new Error('Cannot spawn an OpenCode server with an explicit policyFingerprint unless its permissionConfig is supplied.');
    }
    const install = await this.discoverInstallation();
    if (!install.installed) throw new Error(install.error || 'OpenCode is not installed.');
    fs.mkdirSync(cwd, { recursive: true });
    const port = await getFreePort();
    const username = 'opencode';
    const password = randomBytes(24).toString('base64url');
    const executable = install.path || 'opencode';
    const inlineControlPlaneConfig = opencodeControlPlaneConfig(controlPlane, install.version);
    const mergedConfigContent = mergeOpenCodeConfigContent(inlineControlPlaneConfig, effectivePermissionConfig);
    const child = spawnHidden(executable, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd,
      env: {
        ...processEnv(this.profileEnv(profileId)),
        GIT_OPTIONAL_LOCKS: '0',
        ...controlPlaneEnv(controlPlane),
        ...(mergedConfigContent ? { OPENCODE_CONFIG_CONTENT: mergedConfigContent } : {}),
        OPENCODE_SERVER_USERNAME: username,
        OPENCODE_SERVER_PASSWORD: password,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const instance: ServerInstance = {
      key,
      profileId,
      accountProfileId,
      cwd,
      canonicalCwd,
      policyFingerprint: effectiveFingerprint,
      controlPlaneKey,
      url: `http://127.0.0.1:${port}`,
      username,
      password,
      process: child,
      dedicated: Boolean(controlPlane),
      diagnostics: '',
    };
    const appendDiagnostic = (stream: string, chunk: Buffer) => {
      instance.diagnostics = redactSecrets(`${instance.diagnostics}${stream}: ${chunk.toString()}`).slice(-16_384);
    };
    child.stdout?.on('data', (chunk: Buffer) => appendDiagnostic('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => appendDiagnostic('stderr', chunk));
    child.on('close', () => {
      if (this.servers.get(key)?.process === child) this.servers.delete(key);
      for (const [sessionId, context] of this.sessionContext.entries()) {
        if (context.serverKey !== key) continue;
        this.emitFailure(sessionId, 'OpenCode server exited before the session reported a terminal result.');
        this.cleanupSession(sessionId);
      }
    });
    this.servers.set(key, instance);
    const startupController = new AbortController();
    const exited = new Promise<never>((_, reject) => {
      child.once('error', (error) => reject(new Error(`OpenCode server could not start: ${error.message}`)));
      child.once('close', (code) => reject(new Error(`OpenCode server exited with code ${code}. ${instance.diagnostics.trim()}`.trim())));
    });
    let health: Response;
    const healthPath = isOpenCodeV2(install.version) ? '/api/info' : '/global/health';
    try {
      health = await Promise.race([
        waitForHttp(`${instance.url}${healthPath}`, { headers: { Authorization: basicAuthHeader(username, password) }, signal: startupController.signal }, 15_000),
        exited,
      ]);
      const contentType = health.headers.get('content-type') || '';
      if (contentType && !contentType.toLowerCase().includes('json')) {
        throw new Error(`OpenCode health endpoint ${healthPath} returned non-JSON (${contentType}).`);
      }
    } catch (error) {
      if (this.servers.get(key)?.process === child) this.servers.delete(key);
      await terminateProcessTree(child).catch(() => undefined);
      throw error;
    } finally {
      startupController.abort();
    }
    const data = await health.json() as any;
    instance.version = data.version || install.version;
    return instance;
  }

  private getServer(serverKey: string): ServerInstance {
    const server = this.servers.get(serverKey);
    if (!server || server.process.killed) throw new Error('The OpenCode server for this session is no longer running. Retry the task to create a new session.');
    return server;
  }

  private async fetchServer(
    server: ServerInstance,
    pathname: string,
    init: RequestInit = {},
    timeoutMs = 15_000,
    keepSignalAlive = false,
  ): Promise<Response> {
    const headers = new Headers(init.headers || {});
    headers.set('Authorization', basicAuthHeader(server.username, server.password));
    const controller = new AbortController();
    const abort = () => controller.abort(init.signal?.reason);
    init.signal?.addEventListener('abort', abort, { once: true });
    if (init.signal?.aborted) abort();
    const timer = setTimeout(() => controller.abort(new Error(`OpenCode request timed out after ${timeoutMs}ms`)), timeoutMs);
    let succeeded = false;
    try {
      const response = await fetch(`${server.url}${pathname}`, { ...init, headers, signal: controller.signal });
      succeeded = true;
      return response;
    } catch (error) {
      const cause = error instanceof Error ? (error as Error & { cause?: { code?: string; message?: string } }).cause : undefined;
      const detail = controller.signal.aborted
        ? String(controller.signal.reason || 'Request aborted')
        : [error instanceof Error ? error.message : String(error), cause?.code, cause?.message].filter(Boolean).join(': ');
      throw new Error(redactSecrets(`OpenCode ${init.method || 'GET'} ${pathname.split('?')[0]} failed: ${detail}`), { cause: error });
    } finally {
      clearTimeout(timer);
      if (!keepSignalAlive || !succeeded) {
        init.signal?.removeEventListener('abort', abort);
      }
    }
  }

  private async ensureEventStreamReady(sessionId: string, server: ServerInstance): Promise<void> {
    const existing = this.sseReadyPromises.get(sessionId);
    if (existing && this.abortControllers.has(sessionId)) {
      return existing;
    }
    const readyPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      void this.startEventStream(sessionId, server, settleResolve, settleReject).catch((error) => {
        this.sseReadyPromises.delete(sessionId);
        const err = error instanceof Error ? error : new Error(String(error));
        settleReject(err);
        this.emitFailure(sessionId, err.message);
        this.cleanupSession(sessionId);
      });
    });
    this.sseReadyPromises.set(sessionId, readyPromise);
    return readyPromise;
  }

  private async startEventStream(
    sessionId: string,
    server: ServerInstance,
    ready?: () => void,
    rejectReady?: (error: Error) => void,
  ): Promise<void> {
    const controller = new AbortController();
    this.abortControllers.set(sessionId, controller);
    const v2 = isOpenCodeV2(server.version);
    const response = await this.fetchServer(
      server,
      this.apiPath(server, '/event'),
      { signal: controller.signal, headers: { Accept: 'text/event-stream' } },
      15_000,
      true,
    );
    if (!response.ok || !response.body) throw new Error(`OpenCode event stream failed (${response.status}).`);
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.includes('text/event-stream')) {
      throw new Error(`OpenCode event stream returned unexpected content-type (${contentType}).`);
    }
    let readyFired = false;
    const markReady = () => {
      if (readyFired) return;
      readyFired = true;
      ready?.();
    };
    markReady();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024;
    let buffer = '';
    let droppingOversizedFrame = false;
    const processFrame = (frame: string) => {
      const data = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data) return;
      try {
        const parsed = JSON.parse(data);
        this.handleServerEvent(sessionId, parsed, v2);
      } catch { /* ignore malformed SSE */ }
    };
    const readChunkWithAbort = async (): Promise<{ done: boolean; value?: Uint8Array }> => {
      if (controller.signal.aborted) {
        return { done: true, value: undefined };
      }
      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<{ done: boolean; value?: Uint8Array }>((resolve) => {
        onAbort = () => {
          void reader.cancel().catch(() => undefined);
          resolve({ done: true, value: undefined });
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        return await Promise.race([reader.read(), abortPromise]);
      } finally {
        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      }
    };
    try {
      while (!controller.signal.aborted) {
        const { value, done } = await readChunkWithAbort();
        if (done) break;
        const chunkText = decoder.decode(value, { stream: true });
        if (!chunkText) continue;
        let combined = buffer + chunkText;
        buffer = '';
        while (combined.length > 0) {
          const boundaryMatch = /\r?\n\r?\n/.exec(combined);
          if (!boundaryMatch) {
            if (droppingOversizedFrame) break;
            if (combined.length > MAX_SSE_BUFFER_CHARS) {
              droppingOversizedFrame = true;
              const context = this.sessionContext.get(sessionId);
              if (context) {
                this.emitEvent({
                  id: crypto.randomUUID(),
                  type: 'agent_error',
                  missionId: context.missionId,
                  taskId: context.taskId,
                  agentInstanceId: sessionId,
                  error: `OpenCode SSE frame exceeded ${MAX_SSE_BUFFER_CHARS} chars and was dropped.`,
                  timestamp: new Date().toISOString(),
                });
              }
              break;
            }
            buffer = combined;
            break;
          }
          const frame = combined.slice(0, boundaryMatch.index);
          combined = combined.slice(boundaryMatch.index + boundaryMatch[0].length);
          if (droppingOversizedFrame) {
            droppingOversizedFrame = false;
            continue;
          }
          if (frame.length > MAX_SSE_BUFFER_CHARS) {
            const context = this.sessionContext.get(sessionId);
            if (context) {
              this.emitEvent({
                id: crypto.randomUUID(),
                type: 'agent_error',
                missionId: context.missionId,
                taskId: context.taskId,
                agentInstanceId: sessionId,
                error: `OpenCode SSE frame exceeded ${MAX_SSE_BUFFER_CHARS} chars and was dropped.`,
                timestamp: new Date().toISOString(),
              });
            }
            continue;
          }
          processFrame(frame);
        }
      }
      const tail = decoder.decode();
      if (!droppingOversizedFrame) {
        const remaining = buffer + tail;
        if (remaining.trim()) {
          processFrame(remaining);
        }
      }
    } catch (error) {
      if (controller.signal.aborted && readyFired) return;
      throw error;
    } finally {
      try { await reader.cancel(); } catch { /* ignore already-closed stream */ }
    }
    if (!readyFired) {
      throw new Error('OpenCode event stream closed before connecting.');
    }
    if (!controller.signal.aborted && this.activeSessions.has(sessionId)) {
      throw new Error('OpenCode event stream ended before the session reported a terminal result.');
    }
  }

  private handleServerEvent(sessionId: string, envelope: any, isV2 = false): void {
    const context = this.sessionContext.get(sessionId);
    if (!context) return;
    let effectiveEnvelope = envelope;
    if (isV2) {
      const rawData = envelope?.data;
      const rawSessionId = typeof rawData?.sessionID === 'string' && rawData.sessionID
        ? rawData.sessionID
        : (typeof rawData?.sessionId === 'string' && rawData.sessionId ? rawData.sessionId : undefined);
      let toolNames = this.v2ToolNames.get(sessionId);
      if (rawSessionId === context.runtimeSessionId && envelope?.type === 'session.tool.called' && typeof rawData?.id === 'string') {
        const name = (typeof rawData.tool === 'string' && rawData.tool) || (typeof rawData.name === 'string' && rawData.name) || 'tool';
        if (!toolNames) { toolNames = new Map(); this.v2ToolNames.set(sessionId, toolNames); }
        toolNames.set(rawData.id, name);
        if (toolNames.size > 1_000) {
          const oldest = toolNames.keys().next().value;
          if (oldest !== undefined) toolNames.delete(oldest);
        }
      }
      const knownToolName = typeof rawData?.id === 'string' ? toolNames?.get(rawData.id) : undefined;
      const normalized = normalizeV2Event(envelope, knownToolName);
      if (!normalized) return;
      if (normalized.type === 'form.created') {
        const props = normalized.properties as { sessionID: string; id: string; title?: string; fields: V2Field[] };
        if (props.sessionID !== context.runtimeSessionId || typeof props.id !== 'string') return;
        const converted = v2Questions(props.fields, props.title || 'Question');
        const questions = converted ? normalizeOpenCodeQuestions(converted) : undefined;
        if (!questions) {
          this.emitEvent({
            id: crypto.randomUUID(),
            type: 'agent_error',
            missionId: context.missionId,
            taskId: context.taskId,
            agentInstanceId: sessionId,
            error: 'OpenCode form payload is unsupported or exceeds question limits.',
            timestamp: new Date().toISOString(),
          });
          return;
        }
        const key = JSON.stringify([sessionId, props.id]);
        if (this.pendingQuestions.has(key)) return;
        if ([...this.pendingQuestions.values()].filter(q => q.agentInstanceId === sessionId).length >= 32) {
          this.emitFailure(sessionId, 'OpenCode exceeded the limit of 32 pending question requests per session.');
          this.cleanupSession(sessionId);
          return;
        }
        const question: QuestionAsked = {
          id: crypto.randomUUID(), type: 'question_asked', missionId: context.missionId,
          taskId: context.taskId, attemptId: context.attemptId, runId: context.runId,
          agentInstanceId: sessionId, runtimeSessionId: context.runtimeSessionId, adapterId: this.id,
          requestId: props.id, questionId: `${sessionId}:${props.id}`, questions, timestamp: new Date().toISOString(),
        };
        this.v2Forms.set(key, props.fields);
        this.pendingQuestions.set(key, question);
        this.emitEvent(question);
        return;
      }
      effectiveEnvelope = normalized;
    }
    const event = effectiveEnvelope.payload || effectiveEnvelope;
    const properties = event.properties || event;
    const relatedSessionId = properties.sessionID
      || properties.sessionId
      || properties.info?.sessionID
      || properties.info?.sessionId
      || properties.part?.sessionID
      || properties.part?.sessionId;
    if (relatedSessionId && relatedSessionId !== context.runtimeSessionId) return;
    const type = event.type || effectiveEnvelope.type;
    const timestamp = new Date().toISOString();
    if (type === 'question.asked') {
      this.flushReasoningBuffer(sessionId);
      // Global streams may contain other sessions; questions require an explicit session match.
      if (relatedSessionId !== context.runtimeSessionId || typeof properties.id !== 'string') return;
      const questions = normalizeOpenCodeQuestions(properties.questions);
      if (!questions) {
        this.emitFailure(sessionId, 'OpenCode question payload is malformed or exceeds supported question limits.');
        this.cleanupSession(sessionId);
        return;
      }
      const key = JSON.stringify([sessionId, properties.id]);
      if (this.pendingQuestions.has(key)) return;
      if ([...this.pendingQuestions.values()].filter(question => question.agentInstanceId === sessionId).length >= 32) {
        this.emitFailure(sessionId, 'OpenCode exceeded the limit of 32 pending question requests per session.');
        this.cleanupSession(sessionId);
        return;
      }
      const question: QuestionAsked = {
        id: crypto.randomUUID(), type: 'question_asked', missionId: context.missionId,
        taskId: context.taskId, attemptId: context.attemptId, runId: context.runId,
        agentInstanceId: sessionId, runtimeSessionId: context.runtimeSessionId, adapterId: this.id,
        requestId: properties.id, questionId: `${sessionId}:${properties.id}`, questions, timestamp,
      };
      this.pendingQuestions.set(key, question);
      this.emitEvent(question);
    } else if (type === 'question.replied' || type === 'question.rejected') {
      if (relatedSessionId !== context.runtimeSessionId) return;
      const requestId = properties.requestID || properties.requestId || properties.id;
      const key = JSON.stringify([sessionId, requestId]);
      const question = this.pendingQuestions.get(key);
      if (!question) return;
      this.pendingQuestions.delete(key);
      this.emitEvent(type === 'question.replied'
        ? { ...question, id: crypto.randomUUID(), type: 'question_replied', answers: properties.answers || [], timestamp }
        : { ...question, id: crypto.randomUUID(), type: 'question_rejected', reason: 'OpenCode rejected the question', outcome: 'rejected', timestamp });
    } else if (type === 'message.part.updated') {
      if (relatedSessionId !== context.runtimeSessionId) return;
      const part = properties.part || {};
      const text = properties.delta || part.text;
      if (part.type === 'text' && text) {
        this.flushReasoningBuffer(sessionId);
        const emittedDelta = this.appendTextDelta(sessionId, part, typeof properties.delta === 'string' ? properties.delta : undefined);
        if (emittedDelta) {
          this.emitEvent({ id: crypto.randomUUID(), type: 'text_delta', missionId: context.missionId, agentInstanceId: sessionId, content: emittedDelta, timestamp });
        }
      }
      if (part.type === 'reasoning') {
        this.appendReasoningDelta(sessionId, part, typeof properties.delta === 'string' ? properties.delta : undefined);
      }
      if (part.type === 'tool') {
        this.flushReasoningBuffer(sessionId);
        const correlation = openCodeCorrelationFields(part, properties);
        if (part.state?.status === 'running') this.emitEvent({ id: crypto.randomUUID(), type: 'tool_call_started', missionId: context.missionId, agentInstanceId: sessionId, toolName: part.tool || 'tool', args: part.state?.input || {}, ...correlation, timestamp });
        if (['completed', 'error'].includes(part.state?.status)) this.emitEvent({ id: crypto.randomUUID(), type: 'tool_call_completed', missionId: context.missionId, agentInstanceId: sessionId, toolName: part.tool || 'tool', result: JSON.stringify(part.state?.output ?? part.state?.error ?? ''), success: part.state?.status === 'completed', ...correlation, timestamp });
      }
    } else if (type === 'message.updated') {
      if (relatedSessionId !== context.runtimeSessionId) return;
      const info = properties.info || properties.message || properties;
      const messageId = typeof info?.id === 'string' && info.id.trim() ? info.id.trim() : undefined;
      this.recordProviderUsage(sessionId, info, { accumulate: true, messageId });
    } else if (type === 'permission.updated' || type === 'permission.asked') {
      if (relatedSessionId !== context.runtimeSessionId) return;
      this.flushReasoningBuffer(sessionId);
      const permission = properties.permission || properties;
      const input = permission.input || permission.metadata || {};
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'approval_requested',
        missionId: context.missionId,
        taskId: context.taskId,
        agentInstanceId: sessionId,
        approvalId: `${sessionId}:${permission.id}`,
        approvalType: permission.type || 'tool',
        toolName: permission.tool || permission.name || permission.type || 'tool',
        path: typeof input.path === 'string' ? input.path : typeof permission.path === 'string' ? permission.path : undefined,
        command: typeof input.command === 'string' ? input.command : typeof permission.command === 'string' ? permission.command : undefined,
        description: permission.title || permission.description || 'OpenCode permission required',
        timestamp,
      });
    } else if (type === 'session.idle') {
      if (relatedSessionId !== context.runtimeSessionId) return;
      this.flushReasoningBuffer(sessionId);
      if (this.isAwaitingUser(sessionId)) return;
      this.recordProviderUsage(sessionId, properties);
      const accumulatedText = this.accumulatedTextBySession.get(sessionId)?.text.trim();
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'task_completed',
        missionId: context.missionId,
        taskId: context.taskId,
        agentInstanceId: sessionId,
        result: accumulatedText || 'OpenCode session completed',
        timestamp,
      });
      const session = this.activeSessions.get(sessionId);
      if (session) session.endedAt = timestamp;
      this.cleanupSession(sessionId, { preserveServer: Boolean(context.preserveProviderSession) });
    } else if (type === 'session.error') {
      if (relatedSessionId !== context.runtimeSessionId) return;
      this.flushReasoningBuffer(sessionId);
      this.emitFailure(sessionId, properties.error?.message || properties.error || 'OpenCode session failed');
      this.cleanupSession(sessionId);
    }
  }

  private appendTextDelta(sessionId: string, part: Record<string, any>, delta?: string): string {
    let entry = this.accumulatedTextBySession.get(sessionId);
    if (!entry) {
      entry = { text: '' };
      this.accumulatedTextBySession.set(sessionId, entry);
    }
    const partId = typeof part.id === 'string' ? part.id : undefined;
    const partText = typeof part.text === 'string' ? part.text : '';
    let increment = '';

    if (delta) {
      increment = delta;
      if (partText) {
        entry.lastPartId = partId;
        entry.lastSnapshot = partText;
      }
    } else if (partText) {
      if (partId && entry.lastPartId && partId !== entry.lastPartId) {
        entry.lastSnapshot = '';
      }
      entry.lastPartId = partId;
      const prev = entry.lastSnapshot || '';
      if (prev && partText.startsWith(prev)) {
        increment = partText.slice(prev.length);
      } else if (partText !== prev) {
        increment = partText;
      }
      entry.lastSnapshot = partText;
    }

    let emittedDelta = '';
    if (increment && entry.text.length < MAX_TURN_OUTPUT_CHARS) {
      const prefixEnd = Math.max(0, entry.text.length - REDACT_BOUNDARY_WINDOW_CHARS);
      const tailBefore = entry.text.slice(prefixEnd);
      const redactedTail = redactSecrets(tailBefore + increment);
      const combined = entry.text.slice(0, prefixEnd) + redactedTail;
      const bounded = combined.length <= MAX_TURN_OUTPUT_CHARS ? combined : combined.slice(0, MAX_TURN_OUTPUT_CHARS);
      if (bounded.startsWith(entry.text)) {
        emittedDelta = bounded.slice(entry.text.length);
      } else {
        const redactedIncrement = redactSecrets(increment);
        const matchIdx = redactedIncrement ? redactedTail.lastIndexOf(redactedIncrement) : -1;
        if (matchIdx >= 0) {
          emittedDelta = redactedTail.slice(matchIdx);
        } else {
          const marker = '[REDACTED]';
          const markerIdx = redactedTail.lastIndexOf(marker);
          emittedDelta = markerIdx >= 0 ? redactedTail.slice(markerIdx + marker.length) : '';
        }
        const remainingBudget = Math.max(0, MAX_TURN_OUTPUT_CHARS - entry.text.length);
        if (emittedDelta.length > remainingBudget) {
          emittedDelta = emittedDelta.slice(0, remainingBudget);
        }
      }
      entry.text = bounded;
    }
    if (entry.lastSnapshot && entry.lastSnapshot.length > MAX_TURN_OUTPUT_CHARS) {
      entry.lastSnapshot = entry.lastSnapshot.slice(0, MAX_TURN_OUTPUT_CHARS);
    }
    return emittedDelta;
  }

  private appendReasoningDelta(sessionId: string, part: Record<string, any>, delta?: string): void {
    let entry = this.reasoningBuffers.get(sessionId);
    if (!entry) {
      entry = { buffer: '' };
      this.reasoningBuffers.set(sessionId, entry);
    }

    const partId = typeof part.id === 'string' ? part.id : undefined;
    const partText = typeof part.text === 'string' ? part.text : '';
    let increment = '';

    if (delta) {
      increment = delta;
      if (partText) {
        entry.lastPartId = partId;
        entry.lastSnapshot = partText.length <= MAX_TURN_OUTPUT_CHARS ? partText : partText.slice(0, MAX_TURN_OUTPUT_CHARS);
      }
    } else if (partText) {
      if (partId && entry.lastPartId && partId !== entry.lastPartId) {
        entry.lastSnapshot = '';
      }
      entry.lastPartId = partId;
      const prev = entry.lastSnapshot || '';
      if (prev && partText.startsWith(prev)) {
        increment = partText.slice(prev.length);
      } else if (partText !== prev) {
        increment = partText;
      }
      entry.lastSnapshot = partText.length <= MAX_TURN_OUTPUT_CHARS ? partText : partText.slice(0, MAX_TURN_OUTPUT_CHARS);
    }

    if (!increment) return;
    const prefixEnd = Math.max(0, entry.buffer.length - REDACT_BOUNDARY_WINDOW_CHARS);
    const combinedReasoning = entry.buffer.slice(0, prefixEnd) + redactSecrets(entry.buffer.slice(prefixEnd) + increment);
    entry.buffer = combinedReasoning.length <= MAX_TURN_OUTPUT_CHARS
      ? combinedReasoning
      : combinedReasoning.slice(0, MAX_TURN_OUTPUT_CHARS);

    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }

    if (entry.buffer.includes('\n\n')) {
      this.flushReasoningBuffer(sessionId);
      return;
    }

    if (entry.buffer.length >= 300) {
      const boundaryMatch = entry.buffer.match(/^([\s\S]{200,}?(?:[.!?]\s|\s))([\s\S]*)$/);
      if (boundaryMatch) {
        const prefix = boundaryMatch[1];
        const remainder = boundaryMatch[2];
        entry.buffer = prefix;
        this.flushReasoningBuffer(sessionId);
        entry.buffer = remainder;
      } else if (entry.buffer.length >= 500) {
        this.flushReasoningBuffer(sessionId);
        return;
      }
    }

    if (entry.buffer) {
      entry.timer = setTimeout(() => {
        this.flushReasoningBuffer(sessionId);
      }, 300);
      entry.timer.unref?.();
    }
  }

  private flushReasoningBuffer(sessionId: string): void {
    const entry = this.reasoningBuffers.get(sessionId);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    const thought = entry.buffer;
    entry.buffer = '';
    if (!thought.trim() || this.isSessionCancelled(sessionId)) return;
    const context = this.sessionContext.get(sessionId);
    if (!context) return;
    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'agent_thought',
      missionId: context.missionId,
      taskId: context.taskId,
      agentInstanceId: sessionId,
      thought,
      timestamp: new Date().toISOString(),
    });
  }

  private clearReasoningBuffer(sessionId: string): void {
    const entry = this.reasoningBuffers.get(sessionId);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    this.reasoningBuffers.delete(sessionId);
  }

  private cleanupSession(sessionId: string, options: { preserveServer?: boolean } = {}): void {
    this.clearReasoningBuffer(sessionId);
    this.accumulatedTextBySession.delete(sessionId);
    const context = this.sessionContext.get(sessionId);
    for (const [key, question] of this.pendingQuestions) {
      if (question.agentInstanceId !== sessionId) continue;
      this.pendingQuestions.delete(key);
      this.v2Forms.delete(key);
      this.emitEvent({ ...question, id: crypto.randomUUID(), type: 'question_rejected', reason: 'Originating runtime session ended', outcome: 'cancelled', timestamp: new Date().toISOString() });
    }
    for (const key of [...this.v2Forms.keys()]) {
      if (key.startsWith(`["${sessionId}",`)) this.v2Forms.delete(key);
    }
    this.v2ToolNames.delete(sessionId);
    this.abortControllers.get(sessionId)?.abort();
    this.abortControllers.delete(sessionId);
    this.sseReadyPromises.delete(sessionId);
    this.activeSessions.delete(sessionId);
    if (!options.preserveServer) {
      revokeControlPlaneAgent(sessionId);
    }
    if (context) {
      const server = this.servers.get(context.serverKey);
      if (server?.dedicated && !options.preserveServer) {
        void terminateProcessTree(server.process).catch(() => undefined);
        this.servers.delete(context.serverKey);
      }
      this.sessionContext.delete(sessionId);
    }
  }

  private emitFailure(sessionId: string, error: string): void {
    const context = this.sessionContext.get(sessionId);
    if (!context) return;
    this.emitEvent({ id: crypto.randomUUID(), type: 'task_failed', missionId: context.missionId, taskId: context.taskId, agentInstanceId: sessionId, error, timestamp: new Date().toISOString() });
  }
}

function processEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...sanitizedChildEnv(process.env), ...extra };
}

export function normalizeOpenCodeQuestions(value: unknown): QuestionInfo[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 20) return undefined;
  const result: QuestionInfo[] = [];
  for (const item of value) {
    if (!item || typeof item.question !== 'string' || !item.question.trim() || item.question.length > 16_000
      || (typeof item.header === 'string' && item.header.length > 256) || !Array.isArray(item.options) || item.options.length > 100) return undefined;
    if (!item.options.every((option: any) => option && typeof option.label === 'string' && option.label.length > 0
      && option.label.length <= 1000 && (typeof option.description !== 'string' || option.description.length <= 4000))) return undefined;
    if (new Set(item.options.map((option: any) => option.label)).size !== item.options.length) return undefined;
    result.push({ header: typeof item.header === 'string' ? item.header : 'Question', question: item.question,
      options: item.options.map((option: any) => ({ label: option.label, description: typeof option.description === 'string' ? option.description : '' })),
      multiple: item.multiple === true, custom: item.custom !== false });
  }
  return result;
}

function identifierValue(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function openCodeCorrelationFields(
  part: Record<string, any>,
  properties: Record<string, any>,
): { toolCallId?: string; runId?: string; attemptId?: string } {
  const toolCallId = identifierValue(part.id, part.callID, part.callId, part.toolCallId);
  const runId = identifierValue(
    part.run_id,
    part.runId,
    properties.run_id,
    properties.runId,
  );
  const attemptId = identifierValue(
    part.attempt_id,
    part.attemptId,
    properties.attempt_id,
    properties.attemptId,
  );
  return {
    ...(toolCallId ? { toolCallId } : {}),
    ...(runId ? { runId } : {}),
    ...(attemptId ? { attemptId } : {}),
  };
}

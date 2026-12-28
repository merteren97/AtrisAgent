import os from 'os';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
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
  Provider,
  AgentRole,
  RuntimeAdapterCapabilities,
} from '@atris-agent-code/domain';
import { appendStagedAttachmentsToPrompt, BaseRuntimeAdapter, resolveAdapterAccessMode, stageWorkspaceAttachments, type SessionContinuityCapabilities, type SpawnAgentOptions } from './base-adapter';
import { translatePermissionForRuntime } from '../permission-translator';
import {
  extractAntigravityStderrDiagnostics,
  formatAntigravityErrorDiagnostics,
  isUnityMcpToolName,
  parseAntigravityStreamLine,
} from './antigravity-stream';
import {
  AntigravityStreamTransport,
  MAX_TURN_OUTPUT_CHARS,
  canonicalizeAntigravityCwd,
  hasCompleteAntigravityContext,
} from './antigravity-stream-transport';
import { resolveAntigravityPrintTimeout } from '../antigravity-run-policy';

/** The Windows installer may update PATH after the desktop/sidecar has started. */
export async function findAntigravityExecutable(options: {
  platform?: string;
  localAppData?: string;
  lookup?: typeof findExecutable;
  isFile?: (candidate: string) => Promise<boolean>;
} = {}): Promise<string | undefined> {
  const fromPath = await (options.lookup || findExecutable)('agy');
  if (fromPath) return fromPath;
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
  if ((options.platform || process.platform) !== 'win32' || !localAppData || !path.win32.isAbsolute(localAppData)) return undefined;
  const candidate = path.win32.join(localAppData, 'agy', 'bin', 'agy.exe');
  const isFile = options.isFile || (async (file: string) => (await fs.stat(file)).isFile());
  try { return await isFile(candidate) ? candidate : undefined; } catch { return undefined; }
}
import {
  parseAntigravityModelsOutput,
  resolveAntigravityCliRoute,
  type AntigravityCliRoute,
  type AntigravityCliModelFamily,
} from '../antigravity-model-catalog';
import {
  appendControlPlaneInstructions,
  controlPlaneEnv,
  createAntigravityMcpOverlay,
  prepareControlPlaneSession,
  revokeControlPlaneAgent,
  type PreparedControlPlaneSession,
} from '../control-plane';
import {
  findExecutable,
  getHelpText,
  redactSecrets,
  runCommand,
  sanitizedChildEnv,
  spawnHidden,
  spawnHiddenChecked,
  terminateProcessTree,
} from '../runtime-utils';

interface PendingAuth {
  launchedAt: string;
  output: string;
  error?: string;
}

interface DocumentedModel {
  slug: string;
  name: string;
  provider: Provider;
  efforts: CanonicalReasoning[];
  entitlement?: string;
}

type PendingTerminalOutcome =
  | { kind: 'completed'; result: string }
  | { kind: 'failed'; error: string; exitCode?: number | null };

interface AntigravityCliOptions {
  supportsSandbox: boolean;
  supportsMode: boolean;
  supportsPrintTimeout: boolean;
  supportsAutoMode: boolean;
  supportsDangerouslySkipPermissions: boolean;
  supportsInputStreamJson: boolean;
  supportsSettings: boolean;
}

export type AntigravitySpawnOptions = SpawnAgentOptions & {
  preferPersistentTransport?: boolean;
};

interface PersistentSessionEntry {
  transport: AntigravityStreamTransport;
  controlPlaneSessionId?: string;
  controlPlaneKey: string;
  modelRoute: string;
  role: string;
  missionId: string;
  preserveProviderSession: boolean;
  overlayCleanup?: () => void;
  attachmentCleanup?: () => void;
  setActiveTurnSession: (sessionId: string | undefined) => void;
}

interface ReusablePersistentEntry {
  transport: AntigravityStreamTransport;
  controlPlaneSessionId?: string;
  controlPlaneKey: string;
  modelRoute: string;
  role: string;
  missionId: string;
  overlayCleanup?: () => void;
  setActiveTurnSession: (sessionId: string | undefined) => void;
}

function buildAntigravityControlPlaneKey(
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

const ALL_ROLES: AgentRole[] = ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'];
const MAX_STDERR_CHARS = 8_000;
const MAX_STREAM_EVENT_QUEUE = 4_096;
const REDACT_BOUNDARY_WINDOW_CHARS = 256;
const MAX_STREAM_LINE_CHARS = 2 * 1024 * 1024;
const TERMINAL_EXIT_GRACE_MS = 750;
const TERMINAL_FORCE_KILL_MS = 3_000;
const PROCESS_EXIT_STREAM_DRAIN_MS = 150;
const FINAL_RESPONSE_QUIET_GRACE_MS = 8_000;
const TERMINAL_RELEASE_GRACE_MS = TERMINAL_EXIT_GRACE_MS + TERMINAL_FORCE_KILL_MS + 500;
const ANTIGRAVITY_AUTH_PROBE_MARKER = 'ATRIS_AUTH_OK';
const AGY_VERSION_TIMEOUT_MS = 8_000;
const AGY_USAGE_AUTH_TIMEOUT_MS = 18_000;
const AGY_AUTH_PROBE_TIMEOUT_MS = 75_000;
const AGY_AUTH_CACHE_TTL_MS = 10 * 60_000;
const AGY_MODEL_DISCOVERY_TIMEOUT_MS = 12_000;
const AGY_PROBE_OUTPUT_LIMIT_BYTES = 64 * 1024;
const MAX_COMMAND_DIAGNOSTIC_CHARS = 1_500;

function normalizeStreamComparisonText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isContentRepresentedInAccumulated(accumulated: string, content: string): boolean {
  if (!accumulated || !content) return false;
  if (content === accumulated || accumulated.endsWith(content)) return true;

  const normAcc = normalizeStreamComparisonText(accumulated);
  const normContent = normalizeStreamComparisonText(content);
  if (!normContent) return true;
  if (normAcc === normContent || normAcc.endsWith(normContent)) return true;
  if (normContent.length >= 24 && normAcc.includes(normContent)) return true;

  const planBlockRe = /```atris-plan-update\b[\s\S]*?```/gi;
  const planBlocks = content.match(planBlockRe);
  if (planBlocks && planBlocks.length > 0) {
    const allBlocksRepresented = planBlocks.every((block) => normAcc.includes(normalizeStreamComparisonText(block)));
    if (allBlocksRepresented) {
      const outsideText = normalizeStreamComparisonText(content.replace(planBlockRe, ''));
      if (
        !outsideText
        || normAcc.endsWith(outsideText)
        || (outsideText.length >= 24 && normAcc.includes(outsideText))
      ) {
        return true;
      }
    }
  }

  return false;
}

function hasBalancedJsonOutsideStrings(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth < 0) return false;
      }
    }
    return !inString && depth === 0;
  }
}

function hasPendingPlanUpdateOutput(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trimEnd();
  if (/atris-plan-update[^\n]*:\s*$/i.test(trimmed) || /güncelleme bloklarını[^\n]*:\s*$/i.test(trimmed)) {
    return true;
  }
  const openMatches = [...text.matchAll(/(`{3,})atris-plan-update\b[^\n]*(?:\r?\n|$)/gi)];
  if (openMatches.length === 0) return false;
  const lastMatch = openMatches[openMatches.length - 1];
  const lastOpenIdx = lastMatch.index ?? -1;
  if (lastOpenIdx < 0) return false;
  const openTicks = lastMatch[1].length;
  const afterOpen = text.slice(lastOpenIdx + lastMatch[0].length);
  const closeFenceRe = new RegExp(`(?:^|\\r?\\n)(\`{${openTicks},})[ \\t]*(?=\\r?\\n|$)`, 'g');
  for (const closeMatch of afterOpen.matchAll(closeFenceRe)) {
    const closeIdx = closeMatch.index ?? -1;
    if (closeIdx < 0) continue;
    const body = afterOpen.slice(0, closeIdx);
    if (hasBalancedJsonOutsideStrings(body)) {
      return false;
    }
  }
  return true;
}

function commandDiagnostic(error: unknown, fallback: string): string {
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const parts = [
    typeof record.message === 'string' ? record.message : undefined,
    typeof record.stderr === 'string' ? record.stderr : undefined,
    typeof record.stdout === 'string' ? record.stdout : undefined,
    typeof error === 'string' ? error : undefined,
  ].filter(Boolean).join('\n').trim();
  return redactSecrets(parts || fallback).slice(-MAX_COMMAND_DIAGNOSTIC_CHARS);
}

export function resolveAntigravityExecutionMode(accessMode?: SpawnAgentOptions['accessMode']): 'accept-edits' | 'plan' {
  return accessMode === 'workspace-write' ? 'accept-edits' : 'plan';
}

function classifyAntigravityAuthStatus(output: string): AccountProfileStatus {
  const authBooleans: boolean[] = [];
  const authStatuses: string[] = [];
  const visit = (value: unknown, depth = 0): void => {
    if (!value || depth > 5) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const normalizedKey = key.toLowerCase().replace(/[^a-z]/g, '');
      if (['authenticated', 'connected', 'loggedin', 'signedin'].includes(normalizedKey) && typeof nested === 'boolean') {
        authBooleans.push(nested);
      }
      if (['status', 'authstatus', 'authenticationstatus', 'connectionstatus', 'sessionstatus'].includes(normalizedKey) && typeof nested === 'string') {
        authStatuses.push(nested.toLowerCase());
      }
      visit(nested, depth + 1);
    }
  };
  for (const line of [output, ...output.split(/\r?\n/)]) {
    try { visit(JSON.parse(line)); } catch { /* Status commands may return plain text. */ }
  }

  const text = output.toLowerCase();
  const structuredNegative = authBooleans.includes(false)
    || authStatuses.some((status) => /^(?:false|disconnected|expired|invalid|revoked|unauthenticated|unauthorized|logged[_ -]?out|signed[_ -]?out|login[_ -]?required)$/.test(status));
  const explicitNegative = /\b(?:authenticated|connected|logged[_ -]?in|signed[_ -]?in)\s*[=:]\s*false\b|not\s+(?:authenticated|connected|logged\s+in|signed\s+in)|unauthenticated|unauthorized|disconnected|logged\s+out|signed\s+out|(?:login|sign\s+in|authentication)\s+required|credential[^\r\n]*missing|(?:session|token|credential|authentication)\s+(?:(?:is|has|was)\s+)?(?:expired|invalid|revoked|no\s+longer\s+valid)|(?:expired|invalid|revoked)\s+(?:session|token|credential)/.test(text);
  if (structuredNegative || explicitNegative) {
    return 'login_required';
  }
  const structuredPositive = authBooleans.includes(true)
    || authStatuses.some((status) => /^(?:true|connected|authenticated|valid|active|logged[_ -]?in|signed[_ -]?in)$/.test(status));
  if (structuredPositive || /^(?:\s*(?:authenticated|connected|logged\s+in|signed\s+in)\s*[.!]?\s*)$/i.test(output)) return 'connected';
  return 'error';
}

// Last-resort fallback only. `agy models` is authoritative when the installed CLI exposes it.
const DOCUMENTED_MODELS: DocumentedModel[] = [
  { slug: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', provider: 'google', efforts: ['low', 'medium', 'high', 'xhigh'], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'gemini-4-carbon', name: 'Gemini 4 Carbon', provider: 'google', efforts: ['low', 'medium', 'high'], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'gemini-4-argon', name: 'Gemini 4 Argon', provider: 'google', efforts: ['low', 'medium', 'high'], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'gemini-pro-orchestrator', name: 'Gemini Pro Orchestrator', provider: 'google', efforts: [], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'gemini-pro-orchestrator-argon', name: 'Gemini Pro Orchestrator (Argon)', provider: 'google', efforts: [], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', provider: 'google', efforts: ['low', 'medium', 'high'], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash', provider: 'google', efforts: ['low', 'medium', 'high'], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash', provider: 'google', efforts: ['low', 'medium', 'high'], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash', provider: 'google', efforts: ['low', 'medium', 'high'], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', provider: 'google', efforts: ['low', 'high'], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', provider: 'anthropic', efforts: ['high'], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6', provider: 'anthropic', efforts: ['high'], entitlement: 'Availability is verified by the installed Antigravity CLI' },
  { slug: 'gpt-oss-120b', name: 'GPT-OSS 120B', provider: 'local', efforts: ['medium'], entitlement: 'Availability is verified by the installed Antigravity CLI' },
];

export class AntigravityAdapter extends BaseRuntimeAdapter {
  readonly id = 'antigravity';
  readonly name = 'Antigravity CLI';
  readonly runtimeType: RuntimeType = 'antigravity';

  private authFlows = new Map<string, PendingAuth>();
  private sessionContext = new Map<string, { missionId: string; taskId: string }>();
  private terminalSessions = new Set<string>();
  private publishedTerminalSessions = new Set<string>();
  private pendingTerminalBySession = new Map<string, PendingTerminalOutcome>();
  private lastOutputBySession = new Map<string, string>();
  private accumulatedOutputBySession = new Map<string, string>();
  private activeToolCallsBySession = new Map<string, Set<string>>();
  private activeSubagentsBySession = new Map<string, Set<string>>();
  private softTerminalTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private softTerminalResultsBySession = new Map<string, string>();
  private terminalReleaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sessionOverlays = new Map<string, () => void>();
  private sessionReleaseHandlers = new Map<string, () => void>();
  private liveModelFamilies: AntigravityCliModelFamily[] = [];
  private cliOptionsByProfile = new Map<string, AntigravityCliOptions>();
  private persistentSessionTransports = new Map<string, PersistentSessionEntry>();
  private reusablePersistentTransports = new Map<string, ReusablePersistentEntry>();
  private cliOptions: AntigravityCliOptions = {
    supportsSandbox: false,
    supportsMode: false,
    supportsPrintTimeout: false,
    supportsAutoMode: false,
    supportsDangerouslySkipPermissions: false,
    supportsInputStreamJson: false,
    supportsSettings: false,
  };
  private lastVerification?: { status: AccountProfileStatus; checkedAt: number; activeModel?: string; message?: string };

  constructor(
    eventBus?: LocalEventBus,
    private readonly passiveAuthCommands: {
      getHelpText: typeof getHelpText;
      runCommand: typeof runCommand;
    } = { getHelpText, runCommand },
    private readonly spawnProcess: typeof spawnHiddenChecked = spawnHiddenChecked,
  ) {
    super(eventBus);
  }

  getSessionTransport(sessionId: string): 'persistent-jsonl' | 'print' | undefined {
    if (this.persistentSessionTransports.has(sessionId)) return 'persistent-jsonl';
    if (this.activeSessions.has(sessionId)) return 'print';
    return undefined;
  }

  hasPersistentStreamJsonSupport(profileId = 'default'): boolean {
    return (this.cliOptionsByProfile.get(profileId) || this.cliOptions).supportsInputStreamJson;
  }

  override isSessionAlive(sessionId: string): boolean {
    const persistent = this.persistentSessionTransports.get(sessionId);
    if (persistent) {
      return persistent.transport.isAlive && this.activeSessions.has(sessionId);
    }
    return super.isSessionAlive(sessionId);
  }

  override async probeProviderSession(
    providerSessionId: string,
    context?: {
      profileId?: string;
      accountProfileId?: string;
      cwd?: string;
      policyFingerprint?: string;
      model?: string;
      role?: string;
      missionId?: string;
      controlPlaneKey?: string;
      controlPlaneEnabled?: boolean;
    },
  ): Promise<boolean> {
    if (typeof providerSessionId !== 'string' || !providerSessionId.trim()) return false;
    const key = providerSessionId.trim();
    const entry = this.reusablePersistentTransports.get(key);
    if (!entry || !entry.transport.isAlive) {
      if (entry) this.reusablePersistentTransports.delete(key);
      return false;
    }
    if (!hasCompleteAntigravityContext({
      profileId: entry.transport.profileId,
      canonicalCwd: entry.transport.canonicalCwd,
      policyFingerprint: entry.transport.policyFingerprint,
      model: entry.transport.model,
      role: entry.transport.role,
      missionId: entry.transport.missionId,
      controlPlaneKey: entry.transport.controlPlaneKey,
    })) {
      return false;
    }
    if (!context) return false;

    const profileFromOption = typeof context.profileId === 'string' ? context.profileId.trim() : '';
    const accountFromOption = typeof context.accountProfileId === 'string' ? context.accountProfileId.trim() : '';
    if (profileFromOption && accountFromOption && profileFromOption !== accountFromOption) {
      return false;
    }
    const expectedProfile = accountFromOption || profileFromOption;
    if (!expectedProfile) return false;
    if (typeof context.cwd !== 'string' || !context.cwd.trim()) return false;
    if (typeof context.policyFingerprint !== 'string' || !context.policyFingerprint.trim()) return false;

    const rawControlPlaneKey = typeof context.controlPlaneKey === 'string' ? context.controlPlaneKey.trim() : '';
    let expectedControlPlaneKey: string;
    if (rawControlPlaneKey) {
      if (context.controlPlaneEnabled === false && rawControlPlaneKey !== 'none') return false;
      if (context.controlPlaneEnabled === true && rawControlPlaneKey === 'none') return false;
      expectedControlPlaneKey = rawControlPlaneKey;
    } else if (context.controlPlaneEnabled === false) {
      expectedControlPlaneKey = 'none';
    } else {
      return false;
    }

    if (
      entry.transport.profileId !== expectedProfile
      || entry.transport.canonicalCwd !== canonicalizeAntigravityCwd(context.cwd)
      || entry.transport.policyFingerprint !== context.policyFingerprint
      || entry.controlPlaneKey !== expectedControlPlaneKey
      || entry.transport.controlPlaneKey !== expectedControlPlaneKey
    ) {
      return false;
    }
    if (context.model !== undefined) {
      const model = typeof context.model === 'string' ? context.model.trim() : '';
      if (!model || entry.modelRoute !== model || entry.transport.model !== model) return false;
    }
    if (context.role !== undefined) {
      const role = typeof context.role === 'string' ? context.role.trim() : '';
      if (!role || entry.role !== role || entry.transport.role !== role) return false;
    }
    if (context.missionId !== undefined) {
      const missionId = typeof context.missionId === 'string' ? context.missionId.trim() : '';
      if (!missionId || entry.missionId !== missionId || entry.transport.missionId !== missionId) return false;
    }
    return true;
  }

  override async releaseProviderSession(providerSessionId: string): Promise<void> {
    const key = typeof providerSessionId === 'string' ? providerSessionId.trim() : '';
    if (!key) return;
    const entry = this.reusablePersistentTransports.get(key);
    this.reusablePersistentTransports.delete(key);
    if (!entry) return;
    await entry.transport.close().catch(() => entry.transport.cancel().catch(() => undefined));
    entry.overlayCleanup?.();
    if (entry.controlPlaneSessionId) {
      revokeControlPlaneAgent(entry.controlPlaneSessionId);
    }
  }

  override async cancel(sessionId: string): Promise<void> {
    this.markSessionCancelled(sessionId);
    const persistent = this.persistentSessionTransports.get(sessionId);
    if (persistent) {
      this.persistentSessionTransports.delete(sessionId);
      persistent.setActiveTurnSession(undefined);
      for (const [providerId, reusable] of this.reusablePersistentTransports.entries()) {
        if (reusable.transport === persistent.transport) {
          this.reusablePersistentTransports.delete(providerId);
        }
      }
      await persistent.transport.cancel('Antigravity session cancelled').catch(() => undefined);
      persistent.attachmentCleanup?.();
      persistent.overlayCleanup?.();
      if (persistent.controlPlaneSessionId) {
        revokeControlPlaneAgent(persistent.controlPlaneSessionId);
      }
      this.cleanupSessionState(sessionId);
      return;
    }
    await super.cancel(sessionId);
    this.cleanupSessionState(sessionId);
  }

  override async shutdown(): Promise<void> {
    const persistentEntries = [
      ...this.persistentSessionTransports.values(),
      ...this.reusablePersistentTransports.values(),
    ];
    this.persistentSessionTransports.clear();
    this.reusablePersistentTransports.clear();
    const seenTransports = new Set<AntigravityStreamTransport>();
    await Promise.all(
      persistentEntries.map(async (entry) => {
        if (!seenTransports.has(entry.transport)) {
          seenTransports.add(entry.transport);
          await entry.transport.cancel('Antigravity adapter shutting down').catch(() => undefined);
        }
        if ('attachmentCleanup' in entry && typeof entry.attachmentCleanup === 'function') entry.attachmentCleanup();
        entry.overlayCleanup?.();
        if (entry.controlPlaneSessionId) revokeControlPlaneAgent(entry.controlPlaneSessionId);
      }),
    );
    await super.shutdown();
    this.cleanupAllSessionState();
  }

  async discoverInstallation(): Promise<InstallationStatus> {
    const executable = await findAntigravityExecutable();
    if (!executable) return { installed: false, error: 'Antigravity CLI (`agy`) was not found in PATH or its standard per-user installation directory.' };
    try {
      const version = (await runCommand(executable, ['--version'], {
        timeoutMs: AGY_VERSION_TIMEOUT_MS,
        maxOutputBytes: 4_096,
      })).stdout.trim();
      return { installed: true, path: executable, version: version || undefined };
    } catch (error: any) {
      return {
        installed: true,
        path: executable,
        error: `Antigravity version probe failed: ${commandDiagnostic(error, 'Could not read Antigravity version.')}`,
      };
    }
  }

  override getSessionContinuityCapabilities(): SessionContinuityCapabilities {
    return {
      reuseWhileAlive: this.cliOptions.supportsInputStreamJson,
      resumeAfterRestart: false,
    };
  }

  override getAdapterCapabilities(): RuntimeAdapterCapabilities {
    return {
      liveSteer: false,
      interactiveApproval: false,
      sessionResume: false,
      reuseWhileAlive: this.cliOptions.supportsInputStreamJson,
      nativeAttachments: false,
    };
  }

  supportsSettingsFlag(profileId = 'default'): boolean {
    return (this.cliOptionsByProfile.get(profileId || 'default') ?? this.cliOptions).supportsSettings;
  }

  async probeCapabilities(profileId = 'default'): Promise<CapabilitySnapshot> {
    const install = await this.discoverInstallation();
    if (!install.installed) return this.emptyCapabilities();
    let help = '';
    try {
      help = (await this.passiveAuthCommands.getHelpText(install.path || 'agy')).slice(-AGY_PROBE_OUTPUT_LIMIT_BYTES).toLowerCase();
    } catch (error) {
      console.warn(`[AntigravityAdapter] Capability probe failed: ${commandDiagnostic(error, 'could not read CLI help.')}`);
    }
    this.cliOptions = {
      supportsSandbox: /(?:^|\s)--sandbox(?:\s|=|,|$)/.test(help),
      supportsMode: /(?:^|\s)--mode(?:\s|=|,|$)/.test(help),
      supportsPrintTimeout: /(?:^|\s)--print-timeout(?:\s|=|,|$)/.test(help),
      supportsAutoMode: /(?:--mode[^\r\n]*\bauto\b|choices:[^\r\n]*\bauto\b|accept-edits[^\r\n]*\bauto\b|\bauto\b[^\r\n]*accept-edits)/i.test(help),
      supportsDangerouslySkipPermissions: /(?:^|\s)--dangerously-skip-permissions(?:\s|=|,|$)/.test(help),
      supportsInputStreamJson: /(?:^|\r?\n)[^\r\n]*--input-format(?:\s|=|,|$)[^\r\n]*stream-json/i.test(help),
      supportsSettings: /(?:^|\s)--settings(?:\s|=|,|$)/.test(help),
    };
    this.cliOptionsByProfile.set(profileId || 'default', this.cliOptions);
    return {
      structuredEventStreaming: /stream-json/.test(help) && (/--print|-p\b/.test(help) || this.cliOptions.supportsInputStreamJson),
      sessionResume: /--continue|-c\b|--conversation/.test(help),
      modelSelection: /--model\b/.test(help),
      reasoningControl: /--effort\b/.test(help),
      toolCallEvents: /stream-json/.test(help),
      // Antigravity exposes sandbox flags but no in-process approval callback.
      interactiveApproval: false,
      usageInfo: /usage|quota/.test(help),
      cancellation: true,
      worktreeAwareness: true,
      headlessAuth: false,
      nativeSubAgent: true,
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
      {
        id: 'native_keyring',
        name: 'Use existing Antigravity session',
        type: 'os_keyring',
        description: 'Verifies your existing official CLI session in the background. No terminal window is opened and credentials remain in the operating-system keyring.',
      },
    ];
  }

  async beginAuthentication(method = 'native_keyring'): Promise<AuthInitiationResult> {
    const authId = crypto.randomUUID();
    const install = await this.discoverInstallation();
    if (!install.installed || !install.path) return { authId, method, status: 'failed', instructions: install.error };

    try {
      this.authFlows.set(authId, { launchedAt: new Date().toISOString(), output: '' });
      this.lastVerification = undefined;
      return {
        authId,
        method,
        status: 'pending',
        instructions: [
          'Your existing Antigravity session will be verified in the background.',
          'Press “Check connection” to run a sandboxed connection check. No terminal window will open.',
          'If the session has expired, sign in through the official CLI, then check again.',
          'Credentials remain in the operating-system keyring; AtrisAgent never reads or copies the token.',
        ].join('\n'),
      };
    } catch (error: any) {
      return { authId, method, status: 'failed', instructions: error?.message || 'Could not prepare the Antigravity connection check.' };
    }
  }

  async pollAuthentication(authId: string): Promise<AuthPollResult> {
    const flow = this.authFlows.get(authId);
    if (!flow) return { authId, status: 'error', message: 'Authentication flow not found. Start the Antigravity sign-in flow again.' };

    const status = await this.verifyAuthentication(true);
    const verification = this.lastVerification;
    if (status === 'connected') {
      this.authFlows.delete(authId);
      return {
        authId,
        status,
        message: verification?.activeModel
          ? `Antigravity is connected. Active model detected: ${verification.activeModel}.`
          : 'Antigravity authentication is connected.',
      };
    }
    if (status === 'rate_limited') {
      return { authId, status, message: verification?.message || 'Authentication is valid, but the selected Antigravity model is currently rate limited.' };
    }
    return {
      authId,
      status: status === 'login_required' ? 'awaiting_browser' : status,
      message: verification?.message || flow.error || 'Waiting for Google Sign-In to complete in the Antigravity terminal.',
    };
  }

  private parseZeroTokenUsageAuth(rawStdout: string, rawStderr: string, exitCode: number): AccountProfileStatus | null {
    const raw = `${rawStdout}\n${rawStderr}`;
    const trimmed = rawStdout.trim();
    let parsed: Record<string, any> | null = null;
    if (trimmed) {
      try {
        parsed = JSON.parse(trimmed) as Record<string, any>;
      } catch {
        const start = trimmed.indexOf('{');
        const end = trimmed.lastIndexOf('}');
        if (start >= 0 && end > start) {
          try { parsed = JSON.parse(trimmed.slice(start, end + 1)) as Record<string, any>; } catch { parsed = null; }
        }
      }
    }
    if (parsed) {
      const errText =
        (typeof parsed.error === 'string' ? parsed.error : parsed.error?.message)
        || (typeof parsed.command?.error === 'string' ? parsed.command.error : parsed.command?.error?.message)
        || '';
      if (errText) {
        if (/rate.?limit|too many requests|quota exceeded|resource exhausted/i.test(errText)) return 'rate_limited';
        if (classifyAntigravityAuthStatus(errText) === 'login_required') return 'login_required';
        return 'error';
      }
      if (
        exitCode === 0
        && (String(parsed.status || '').toUpperCase() === 'SUCCESS' || Array.isArray(parsed.command?.data?.groups))
      ) {
        return 'connected';
      }
    }
    const lower = raw.toLowerCase();
    if (/unknown (?:command|subcommand|flag)|unrecognized (?:command|subcommand|flag)|flag provided but not defined/.test(lower)) {
      return null;
    }
    if (classifyAntigravityAuthStatus(raw) === 'login_required') return 'login_required';
    if (/rate.?limit|too many requests|resource exhausted/.test(lower)) return 'rate_limited';
    return exitCode === 0 && /weekly limit|five hour limit|5-hour limit/i.test(rawStdout) ? 'connected' : 'error';
  }

  async verifyAuthentication(profileIdOrForce?: string | boolean, force = false): Promise<AccountProfileStatus> {
    const shouldForce = typeof profileIdOrForce === 'boolean' ? profileIdOrForce : force;
    if (!shouldForce && this.lastVerification && Date.now() - this.lastVerification.checkedAt < AGY_AUTH_CACHE_TTL_MS && this.lastVerification.status === 'connected') {
      return this.lastVerification.status;
    }

    const install = await this.discoverInstallation();
    if (!install.installed || !install.path) return 'not_installed';
    const help = await this.passiveAuthCommands.getHelpText(install.path);
    if (!/--print(?:\s|,)|(?:^|\s)-p(?:\s|,)/i.test(help) || !/--output-format/i.test(help)) {
      this.lastVerification = {
        status: 'error',
        checkedAt: Date.now(),
        message: 'Antigravity print mode with structured output is unavailable. Update Antigravity CLI to 1.1.8 or newer.',
      };
      return 'error';
    }
    const supportsSandbox = /(?:^|\s)--sandbox(?:\s|=|,|$)/i.test(help);
    if (!supportsSandbox) {
      this.lastVerification = {
        status: 'error',
        checkedAt: Date.now(),
        message: 'Antigravity structured authentication probe requires the CLI sandbox option. Update the installed CLI before connecting it.',
      };
      return 'error';
    }

    // Prefer the zero-token `agy usage --json` subcommand when advertised by the CLI.
    // Unlike `--print`, it verifies the live Google/Antigravity session with 0 LLM tokens
    // and creates no orphan conversation on disk.
    const supportsUsageSubcommand = /(?:^|\r?\n)\s+usage\s+\S/i.test(help);
    if (supportsUsageSubcommand) {
      try {
        const usageResult = await this.passiveAuthCommands.runCommand(install.path, ['usage', '--json'], {
          timeoutMs: AGY_USAGE_AUTH_TIMEOUT_MS,
          cwd: os.homedir(),
          maxOutputBytes: AGY_PROBE_OUTPUT_LIMIT_BYTES,
        });
        const usageStatus = this.parseZeroTokenUsageAuth(usageResult.stdout, usageResult.stderr, usageResult.exitCode);
        if (usageStatus !== null) {
          this.lastVerification = {
            status: usageStatus,
            checkedAt: Date.now(),
            message: usageStatus === 'login_required'
              ? 'Antigravity requires sign-in through the official CLI. Complete that setup, then retry the background connection check.'
              : usageStatus === 'error'
                ? 'The background connection check was inconclusive. Confirm the official CLI session is ready, then retry verification.'
                : undefined,
          };
          return usageStatus;
        }
      } catch (error: any) {
        const raw = `${error?.stdout || ''}\n${error?.stderr || ''}\n${error?.message || ''}`;
        if (!/unknown (?:command|subcommand|flag)|unrecognized (?:command|subcommand|flag)|flag provided but not defined/i.test(raw)) {
          const message = redactSecrets(raw).trim().slice(-1_500);
          const classified = classifyAntigravityAuthStatus(raw);
          const status: AccountProfileStatus = /rate.?limit|too many requests|resource exhausted/i.test(raw)
            ? 'rate_limited'
            : classified === 'login_required' ? 'login_required' : 'error';
          this.lastVerification = {
            status,
            checkedAt: Date.now(),
            message: status === 'login_required'
              ? 'Antigravity requires sign-in through the official CLI. Complete that setup, then retry the background connection check.'
              : message || 'Antigravity authentication status could not be determined from the CLI.',
          };
          return status;
        }
      }
    }

    try {
      const probeArgs = [
        '--print',
        'Reply with exactly ATRIS_AUTH_OK. Do not use tools and do not modify files.',
        '--output-format',
        'json',
        '--sandbox',
      ];
      // `--print-timeout` is optional across CLI versions. Only pass it when
      // the installed help text advertises the flag; runCommand still bounds
      // the probe if an older CLI uses its own default timeout.
      if (/(?:^|\s)--print-timeout(?:\s|=|,|$)/i.test(help)) probeArgs.push('--print-timeout', `${AGY_AUTH_PROBE_TIMEOUT_MS / 1000}s`);
      const result = await this.passiveAuthCommands.runCommand(install.path, probeArgs, {
        timeoutMs: AGY_AUTH_PROBE_TIMEOUT_MS,
        cwd: os.homedir(),
        maxOutputBytes: AGY_PROBE_OUTPUT_LIMIT_BYTES,
      });
      const raw = `${result.stdout}\n${result.stderr}`;
      const commandFailed = result.exitCode !== 0;
      const classified = classifyAntigravityAuthStatus(raw);
      const text = raw.toLowerCase();
      const finalStatus: AccountProfileStatus = commandFailed
        ? /rate.?limit|quota|resource exhausted|too many requests/.test(text)
          ? 'rate_limited'
          : classified === 'login_required' ? 'login_required' : 'error'
        : /rate.?limit|quota|resource exhausted|too many requests/.test(text)
          ? 'rate_limited'
          : classified === 'login_required'
            ? 'login_required'
            : result.stdout.includes(ANTIGRAVITY_AUTH_PROBE_MARKER) ? 'connected' : 'error';
      this.lastVerification = {
        status: finalStatus,
        checkedAt: Date.now(),
        activeModel: finalStatus === 'connected' ? this.extractModelId(result.stdout) : undefined,
        message: finalStatus === 'error'
          ? 'The background connection check was inconclusive. Confirm the official CLI session is ready, then retry verification.'
          : undefined,
      };
      return finalStatus;
    } catch (error: any) {
      const raw = `${error?.stdout || ''}\n${error?.stderr || ''}\n${error?.message || ''}`;
      const message = redactSecrets(raw).trim().slice(-1_500);
      const classified = classifyAntigravityAuthStatus(raw);
      const text = raw.toLowerCase();
      const status: AccountProfileStatus = /rate.?limit|quota|resource exhausted|too many requests/.test(text)
        ? 'rate_limited'
        : classified === 'login_required' ? 'login_required' : 'error';
      this.lastVerification = {
        status,
        checkedAt: Date.now(),
        message: status === 'login_required'
          ? 'Antigravity requires sign-in through the official CLI. Complete that setup, then retry the background connection check.'
          : message || 'Antigravity authentication status could not be determined from the CLI probe.',
      };
      return status;
    }
  }

  private extractModelId(stdout: string): string | undefined {
    const candidates: unknown[] = [];
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
      try { candidates.push(JSON.parse(line)); } catch { /* Text output is allowed. */ }
    }
    const visit = (value: unknown, depth = 0): string | undefined => {
      if (!value || depth > 5) return undefined;
      if (Array.isArray(value)) {
        for (const item of value) { const found = visit(item, depth + 1); if (found) return found; }
        return undefined;
      }
      if (typeof value !== 'object') return undefined;
      const record = value as Record<string, unknown>;
      for (const key of ['model_id', 'modelId', 'model', 'reasoning_model']) {
        if (typeof record[key] === 'string' && record[key]) return record[key] as string;
      }
      for (const nested of Object.values(record)) { const found = visit(nested, depth + 1); if (found) return found; }
      return undefined;
    };
    for (const candidate of candidates) { const found = visit(candidate); if (found) return found; }
    return undefined;
  }

  async logout(): Promise<void> {
    const install = await this.discoverInstallation();
    if (!install.installed || !install.path) return;
    const child = spawnHidden(install.path, [], { stdio: ['pipe', 'ignore', 'ignore'] });
    await new Promise((resolve) => setTimeout(resolve, 800));
    child.stdin?.write('/logout\n');
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await terminateProcessTree(child);
    this.lastVerification = undefined;
    this.liveModelFamilies = [];
  }

  private async discoverLiveModelFamilies(executable: string): Promise<AntigravityCliModelFamily[]> {
    // Never reuse a prior live snapshot after a failed or empty refresh.
    this.liveModelFamilies = [];
    try {
      const result = await this.passiveAuthCommands.runCommand(executable, ['models'], {
        timeoutMs: AGY_MODEL_DISCOVERY_TIMEOUT_MS,
        cwd: os.homedir(),
        maxOutputBytes: AGY_PROBE_OUTPUT_LIMIT_BYTES,
      });
      const families = parseAntigravityModelsOutput(result.stdout);
      this.liveModelFamilies = families;
      if (!families.length) {
        console.warn('[AntigravityAdapter] Live `agy models` returned no parseable model routes.');
      }
      return families;
    } catch (error) {
      console.warn(`[AntigravityAdapter] Live \`agy models\` discovery failed; using fallback catalog: ${commandDiagnostic(error, 'model discovery failed.')}`);
      return [];
    }
  }

  private activeFamily(families: AntigravityCliModelFamily[], activeModel?: string): AntigravityCliModelFamily | undefined {
    if (!activeModel) return undefined;
    const target = this.normalizeModelId(activeModel);
    return families.find((family) => [family.id, family.displayName, family.defaultRoute, ...Object.values(family.routes)]
      .filter((value): value is string => Boolean(value))
      .some((value) => this.normalizeModelId(value) === target));
  }

  async discoverModels(profileId = 'default'): Promise<ModelDescriptor[]> {
    if ((await this.verifyAuthentication()) !== 'connected') return [];
    const install = await this.discoverInstallation();
    if (!install.installed || !install.path) return [];
    const capabilities = await this.probeCapabilities();
    const activeModel = this.lastVerification?.activeModel;
    const liveFamilies = await this.discoverLiveModelFamilies(install.path);
    const activeFamily = this.activeFamily(liveFamilies, activeModel);

    if (liveFamilies.length) {
      const models = liveFamilies.map<ModelDescriptor>((family) => ({
        catalogId: `${this.id}:${profileId}:${family.id}`,
        runtimeId: this.runtimeType,
        accountProfileId: profileId,
        providerId: family.provider,
        runtimeModelId: family.id,
        displayName: family.displayName,
        description: 'Live model family reported by the installed `agy models` command.',
        supportedRoles: ALL_ROLES,
        supportedReasoning: capabilities.modelSelection ? family.efforts : [],
        defaultReasoning: capabilities.modelSelection ? family.defaultReasoning : undefined,
        inputModalities: ['text', 'image'],
        availability: 'available',
        source: 'discovered',
        routeLabel: 'Antigravity CLI · live catalog',
        isDefault: activeFamily?.id === family.id,
        entitlement: 'Available to the connected Antigravity account',
        discoveredAt: new Date().toISOString(),
      }));

      if (!activeFamily) {
        models.unshift({
          catalogId: `${this.id}:${profileId}:antigravity-active-route`,
          runtimeId: this.runtimeType,
          accountProfileId: profileId,
          providerId: activeModel ? this.providerFor(activeModel) : 'google',
          runtimeModelId: 'antigravity-active-route',
          displayName: activeModel ? this.displayName(activeModel) : 'Antigravity Active Model',
          description: 'Uses the sticky model currently selected inside Antigravity when the CLI does not expose its active route in result metadata.',
          supportedRoles: ALL_ROLES,
          supportedReasoning: [],
          inputModalities: ['text', 'image'],
          availability: 'available',
          source: 'discovered',
          routeLabel: 'Antigravity CLI · active route',
          isDefault: true,
          warning: activeModel ? undefined : 'The exact active model was not reported by print mode; choose a live catalog model for a deterministic route.',
          discoveredAt: new Date().toISOString(),
        });
      }
      return models;
    }

    const models: ModelDescriptor[] = [];
    const activeRouteId = 'antigravity-active-route';
    models.push({
      catalogId: `${this.id}:${profileId}:${activeRouteId}`,
      runtimeId: this.runtimeType,
      accountProfileId: profileId,
      providerId: activeModel ? this.providerFor(activeModel) : 'google',
      runtimeModelId: 'antigravity-active-route',
      displayName: activeModel ? this.displayName(activeModel) : 'Antigravity Active Model',
      description: 'The sticky model currently selected inside Antigravity. Live model discovery was unavailable.',
      supportedRoles: ALL_ROLES,
      supportedReasoning: [],
      inputModalities: ['text', 'image'],
      availability: 'unknown',
      source: 'cached',
      routeLabel: 'Antigravity CLI · active route',
      isDefault: true,
      warning: 'Live `agy models` discovery failed. Refresh routes after confirming the CLI is reachable.',
      discoveredAt: new Date().toISOString(),
    });

    for (const model of DOCUMENTED_MODELS) {
      if (activeModel && this.normalizeModelId(activeModel) === this.normalizeModelId(model.slug)) continue;
      models.push({
        catalogId: `${this.id}:${profileId}:${model.slug}`,
        runtimeId: this.runtimeType,
        accountProfileId: profileId,
        providerId: model.provider,
        runtimeModelId: model.slug,
        displayName: model.name,
        description: 'Fallback Antigravity model metadata. Refresh routes to replace this with the installed CLI catalog.',
        supportedRoles: ALL_ROLES,
        supportedReasoning: capabilities.modelSelection ? model.efforts : [],
        defaultReasoning: capabilities.modelSelection
          ? (model.efforts.includes('high') ? 'high' : model.efforts.includes('medium') ? 'medium' : model.efforts[0])
          : undefined,
        inputModalities: ['text', 'image'],
        availability: capabilities.modelSelection ? 'unknown' : 'unavailable',
        source: 'documented',
        routeLabel: 'Antigravity CLI · fallback',
        entitlement: model.entitlement,
        warning: 'This entry is a fallback because live `agy models` discovery did not return a catalog.',
        discoveredAt: new Date().toISOString(),
      });
    }
    return models;
  }

  private normalizeModelId(value: string): string { return value.toLowerCase().replace(/[^a-z0-9]+/g, ''); }
  private displayName(value: string): string { return value.split(/[-_]/).map((part) => part ? part[0].toUpperCase() + part.slice(1) : '').join(' '); }
  private providerFor(slug: string): Provider {
    const id = String(slug).toLowerCase();
    if (id.includes('claude')) return 'anthropic';
    if (id.includes('gemini')) return 'google';
    return 'local';
  }

  async discoverAccounts(): Promise<AccountProfile[]> { return []; }
  async discoverUsage(): Promise<UsageSnapshot | null> { return null; }

  async startSession(request: StartSessionRequest): Promise<AgentSession> {
    const session: AgentSession = { id: crypto.randomUUID(), agentInstanceId: request.model, runtimeSessionId: '', startedAt: new Date().toISOString(), endedAt: null };
    this.activeSessions.set(session.id, session);
    return session;
  }

  async sendInput(sessionId: string, input: AgentInput): Promise<void> {
    const persistent = this.persistentSessionTransports.get(sessionId);
    if (persistent) {
      if (!persistent.transport.isAlive) {
        throw new Error(`Antigravity session ${sessionId} is not interactive.`);
      }
      await persistent.transport.sendTurn(input.content, {
        profileId: persistent.transport.profileId,
        policyFingerprint: persistent.transport.policyFingerprint,
        model: persistent.transport.model,
        role: persistent.transport.role,
        missionId: persistent.transport.missionId,
        controlPlaneKey: persistent.transport.controlPlaneKey,
        onLine: (line) => this.handleStreamLine(sessionId, line),
      });
      return;
    }
    const child = this.activeProcesses.get(sessionId);
    if (!child?.stdin || child.killed || child.stdin.destroyed || child.stdin.writableEnded) throw new Error(`Antigravity session ${sessionId} is not interactive.`);
    child.stdin.write(`${input.content}\n`);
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

  async respondToApproval(_requestId: string, _decision: ApprovalDecision): Promise<void> {
    throw new Error('Antigravity print-mode permission decisions are controlled by its persisted permissions policy; interactive approval bridging is not available yet.');
  }

  /** Shared launch preparation for interactive callers and background agents. Does not start a provider session. */
  async resolveModelCliRoute(model: string, reasoning?: string): Promise<AntigravityCliRoute> {
    if (model === 'antigravity-active-route') return resolveAntigravityCliRoute([], model, reasoning);
    const install = await this.discoverInstallation();
    if (!install.installed || !install.path) throw new Error(install.error || 'Antigravity CLI was not found.');
    return this.resolveRequestedModelRoute(install.path, model, reasoning);
  }

  private async resolveRequestedModelRoute(executable: string, model: string, reasoning?: string): Promise<AntigravityCliRoute> {
    if (model === 'antigravity-active-route') return resolveAntigravityCliRoute([], model, reasoning);
    let families = this.liveModelFamilies;
    const hasRequestedRoute = families.some((family) =>
      family.id === model || family.defaultRoute === model || Object.values(family.routes).includes(model),
    );
    if (!hasRequestedRoute) {
      families = await this.discoverLiveModelFamilies(executable);
    }
    if (!families.length) {
      throw new Error(`Antigravity model route '${model}' could not be verified because the live model catalog is unavailable. Refresh the catalog or choose the active route.`);
    }
    return resolveAntigravityCliRoute(families, model, reasoning);
  }

  async spawnAgent(options: AntigravitySpawnOptions): Promise<AgentSession> {
    const capabilities = await this.probeCapabilities(options.profileId);
    if (!capabilities.structuredEventStreaming) {
      throw new Error('Antigravity 1.1.8 or newer with print-mode `stream-json` is required for background agents.');
    }
    if (!this.cliOptions.supportsSandbox || !this.cliOptions.supportsMode) {
      throw new Error('Antigravity background agents require CLI support for `--sandbox` and `--mode`; update the installed CLI before starting a run.');
    }
    const install = await this.discoverInstallation();
    if (!install.installed || !install.path) throw new Error(install.error || 'Antigravity CLI was not found.');

    const model = options.model || 'antigravity-active-route';
    if (model !== 'antigravity-active-route' && !capabilities.modelSelection) {
      throw new Error('The installed Antigravity CLI does not support model selection.');
    }
    // Validate before allocating control-plane resources or starting a process.
    const selection = await this.resolveRequestedModelRoute(install.path, model, options.reasoningLevel);
    const requestedProfileId = options.profileId || 'default';
    const cliOpts = this.cliOptionsByProfile.get(requestedProfileId) || this.cliOptions;
    const wantsPersistent = Boolean(
      options.preferPersistentTransport
      || (cliOpts.supportsInputStreamJson && options.preserveProviderSession),
    );
    if (wantsPersistent && cliOpts.supportsInputStreamJson) {
      try {
        return await this.spawnPersistentAgent(install.path, options, selection, capabilities, cliOpts);
      } catch (error) {
        if (!(error as { persistentStartupFailed?: boolean })?.persistentStartupFailed) {
          throw error;
        }
      }
    }
    const sessionId = options.sessionId || crypto.randomUUID();
    const workspaceCwd = options.worktreePath || options.cwd || process.cwd();
    const controlPlane = prepareControlPlaneSession(options, sessionId);
    const overlay = createAntigravityMcpOverlay(controlPlane, sessionId, workspaceCwd);
    const cwd = overlay?.cwd || workspaceCwd;
    const translated = translatePermissionForRuntime({
      runtimeType: 'antigravity',
      transport: 'print',
      role: options.role,
      permissionMode: options.permissionMode,
      accessMode: options.accessMode,
      explicitWriteGrant: options.explicitWriteGrant,
      planningScope: options.planningScope,
      planningControls: options.planningControls,
      trustProfile: options.trustProfile,
      fullAccessConfirmation: options.fullAccessConfirmation,
      expectedFullAccessScope: options.expectedFullAccessScope,
      sessionId,
      policyRevision: options.policyRevision,
      isolated: options.isolated,
      worktreePath: options.worktreePath,
      cwd: workspaceCwd,
      capabilities: {
        supportsAutoMode: this.cliOptions.supportsAutoMode,
        supportsDangerouslySkipPermissions: this.cliOptions.supportsDangerouslySkipPermissions,
        nativeSubAgent: capabilities.nativeSubAgent,
      },
      enableCoordinationMcp: options.enableCoordinationMcp,
      isChildWorker: options.isChildWorker,
    });
    const isReadOnly = translated.effectivePolicy.effectiveMode === 'read_only';
    const stagedAttachments = stageWorkspaceAttachments(workspaceCwd, options.attachments, {
      readOnly: isReadOnly,
      sessionId,
    });
    const overlayGuidance = overlay
      ? `IMPORTANT: Your process starts in a temporary MCP overlay directory (${overlay.cwd}), not the repository. Always read, edit, search, and run commands inside your assigned workspace/worktree directory: ${workspaceCwd}`
      : undefined;
    const basePrompt = overlayGuidance ? `${options.prompt}\n\n${overlayGuidance}` : options.prompt;
    const prompt = appendStagedAttachmentsToPrompt(
      appendControlPlaneInstructions(basePrompt, controlPlane, workspaceCwd),
      stagedAttachments.staged,
    );
    const printTimeout = resolveAntigravityPrintTimeout(options.env?.ATRIS_ANTIGRAVITY_PRINT_TIMEOUT);
    const args = [
      '--print',
      prompt,
      '--output-format',
      'stream-json',
      ...translated.antigravity!.cliArgs,
    ];
    if (this.cliOptions.supportsPrintTimeout) args.push('--print-timeout', printTimeout);
    const activeCliOpts = this.cliOptionsByProfile.get(options.profileId || 'default') ?? this.cliOptions;
    if (activeCliOpts.supportsSettings) {
      const trustedWorkspaces = [...new Set([
        ...(overlay?.cwd ? [path.resolve(overlay.cwd)] : []),
        ...(options.trustedDirs || []).filter(Boolean).map((dir) => path.resolve(dir)),
      ])];
      if (trustedWorkspaces.length > 0) {
        args.push('--settings', JSON.stringify({ trustedWorkspaces }));
      }
    }
    const addedDirs = new Set<string>();
    if (overlay) {
      args.push(...overlay.extraArgs);
      addedDirs.add(path.resolve(workspaceCwd));
    }
    const extraReadableRoots = [
      ...(options.readableRoots || []),
      ...(isReadOnly && stagedAttachments.stageDir ? [stagedAttachments.stageDir] : []),
    ];
    for (const root of extraReadableRoots) {
      if (!root) continue;
      const resolvedRoot = path.resolve(root);
      if (addedDirs.has(resolvedRoot) || (!overlay && resolvedRoot === path.resolve(workspaceCwd))) continue;
      addedDirs.add(resolvedRoot);
      args.push('--add-dir', root);
    }
    args.push(...selection.args);

    const session: AgentSession = { id: sessionId, agentInstanceId: sessionId, runtimeSessionId: '', startedAt: new Date().toISOString(), endedAt: null };
    let child;
    try {
      child = await this.spawnProcess(install.path, args, {
        cwd,
        env: {
          ...sanitizedChildEnv(process.env),
          GIT_OPTIONAL_LOCKS: '0',
          ...options.env,
          ...controlPlaneEnv(controlPlane),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      stagedAttachments.cleanup();
      overlay?.cleanup();
      revokeControlPlaneAgent(sessionId);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Antigravity process launch failed: ${message}`, { cause: error });
    }

    this.activeSessions.set(sessionId, session);
    this.sessionContext.set(sessionId, { missionId: options.missionId, taskId: options.taskId });
    this.terminalSessions.delete(sessionId);
    this.publishedTerminalSessions.delete(sessionId);
    this.pendingTerminalBySession.delete(sessionId);
    this.clearSoftTerminalCandidate(sessionId);
    this.clearTerminalRelease(sessionId);
    this.lastOutputBySession.delete(sessionId);
    this.accumulatedOutputBySession.delete(sessionId);
    this.activeToolCallsBySession.delete(sessionId);
    this.activeSubagentsBySession.delete(sessionId);
    this.stderrBuffers.delete(sessionId);
    this.registerProcess(sessionId, child);
    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'agent_started',
      missionId: options.missionId,
      agentInstanceId: sessionId,
      role: String(options.role || 'builder'),
      model: selection.modelRoute || 'Antigravity active model',
      taskId: options.taskId,
      workspaceMode: options.isolated ? 'isolated_worktree' : options.role === 'orchestrator' ? 'shared' : 'read_only',
      timestamp: new Date().toISOString(),
    });

    this.sessionOverlays.set(sessionId, () => {
      stagedAttachments.cleanup();
      overlay?.cleanup();
    });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let buffer = '';
    let droppingOversizedLine = false;
    let finalized = false;
    let exitFinalizeTimer: ReturnType<typeof setTimeout> | undefined;

    const appendStderrChunk = (text: string) => {
      if (!text) return;
      const previous = this.stderrBuffers.get(sessionId) || '';
      const redacted = redactSecrets(`${previous}${text}`);
      this.stderrBuffers.set(sessionId, redacted.slice(-MAX_STDERR_CHARS));
    };

    const emitOversizedLineWarning = () => {
      const ctx = this.sessionContext.get(sessionId);
      if (!ctx || this.isSessionCancelled(sessionId)) return;
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'agent_error',
        missionId: ctx.missionId,
        taskId: ctx.taskId,
        agentInstanceId: sessionId,
        error: `Antigravity stdout line exceeded ${MAX_STREAM_LINE_CHARS} chars and was dropped.`,
        timestamp: new Date().toISOString(),
      });
    };

    const flushBufferedOutput = () => {
      const tail = stdoutDecoder.end();
      if (tail && !droppingOversizedLine) {
        if (buffer.length + tail.length <= MAX_STREAM_LINE_CHARS) {
          buffer += tail;
        } else {
          droppingOversizedLine = true;
          buffer = '';
          emitOversizedLineWarning();
        }
      }
      appendStderrChunk(stderrDecoder.end());
      if (droppingOversizedLine || !buffer.trim()) {
        buffer = '';
        droppingOversizedLine = false;
        return;
      }
      this.handleStreamLine(sessionId, buffer.replace(/\r$/, ''));
      buffer = '';
    };

    const finalizeNativeSession = (code: number | null, signal: NodeJS.Signals | null = null) => {
      if (finalized) return;
      finalized = true;
      if (exitFinalizeTimer) clearTimeout(exitFinalizeTimer);
      flushBufferedOutput();
      this.clearSoftTerminalCandidate(sessionId);
      this.clearTerminalRelease(sessionId);
      this.recordProcessTerminationOutcome(sessionId, code, signal);

      const context = this.sessionContext.get(sessionId);
      const outcome = this.pendingTerminalBySession.get(sessionId);

      this.unregisterProcess(sessionId);
      session.endedAt = new Date().toISOString();
      this.activeSessions.delete(sessionId);
      this.sessionOverlays.delete(sessionId);
      this.sessionReleaseHandlers.delete(sessionId);
      stagedAttachments.cleanup();
      overlay?.cleanup();
      revokeControlPlaneAgent(sessionId);
      this.sessionContext.delete(sessionId);
      this.stderrBuffers.delete(sessionId);
      this.lastOutputBySession.delete(sessionId);
      this.accumulatedOutputBySession.delete(sessionId);
      this.activeToolCallsBySession.delete(sessionId);
      this.activeSubagentsBySession.delete(sessionId);
      this.pendingTerminalBySession.delete(sessionId);
      this.terminalSessions.delete(sessionId);

      child.stdout?.removeAllListeners('data');
      child.stderr?.removeAllListeners('data');
      child.stdout?.destroy();
      child.stderr?.destroy();

      if (context && outcome) this.emitTerminalOutcome(sessionId, context, outcome);
      this.clearSessionCancellation(sessionId);
      this.publishedTerminalSessions.delete(sessionId);
    };
    this.sessionReleaseHandlers.set(sessionId, () => finalizeNativeSession(0, null));

    child.stdout?.on('data', (chunk: Buffer) => {
      let combined = buffer + stdoutDecoder.write(chunk);
      buffer = '';
      while (combined.length > 0) {
        const newlineIdx = combined.indexOf('\n');
        if (newlineIdx === -1) {
          if (droppingOversizedLine) return;
          if (combined.length > MAX_STREAM_LINE_CHARS) {
            droppingOversizedLine = true;
            emitOversizedLineWarning();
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
        if (rawLine.length > MAX_STREAM_LINE_CHARS) {
          emitOversizedLineWarning();
          continue;
        }
        this.handleStreamLine(sessionId, rawLine);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      appendStderrChunk(stderrDecoder.write(chunk));
    });
    child.on('error', (error) => {
      this.recordTerminalOutcome(sessionId, {
        kind: 'failed',
        error: redactSecrets(error.message),
      });
    });
    child.on('exit', (code, signal) => {
      exitFinalizeTimer = setTimeout(() => finalizeNativeSession(code, signal), PROCESS_EXIT_STREAM_DRAIN_MS);
      exitFinalizeTimer.unref?.();
    });
    child.on('close', (code, signal) => {
      finalizeNativeSession(code, signal);
    });
    return session;
  }

  private async spawnPersistentAgent(
    executable: string,
    options: AntigravitySpawnOptions,
    selection: AntigravityCliRoute,
    capabilities: CapabilitySnapshot,
    cliOpts: AntigravityCliOptions,
  ): Promise<AgentSession> {
    const sessionId = options.sessionId || crypto.randomUUID();
    const profileId = (options.profileId || 'default').trim();
    const workspaceCwd = options.worktreePath || options.cwd || process.cwd();
    const canonicalCwd = canonicalizeAntigravityCwd(workspaceCwd);
    const role = String(options.role || 'builder').trim();
    const missionId = typeof options.missionId === 'string' ? options.missionId.trim() : '';
    const modelRoute = (selection.modelRoute || 'antigravity-active-route').trim();

    const translated = translatePermissionForRuntime({
      runtimeType: 'antigravity',
      transport: 'persistent-jsonl',
      role: options.role,
      permissionMode: options.permissionMode,
      accessMode: options.accessMode,
      explicitWriteGrant: options.explicitWriteGrant,
      planningScope: options.planningScope,
      planningControls: options.planningControls,
      trustProfile: options.trustProfile,
      fullAccessConfirmation: options.fullAccessConfirmation,
      expectedFullAccessScope: options.expectedFullAccessScope,
      sessionId,
      policyRevision: options.policyRevision,
      isolated: options.isolated,
      worktreePath: options.worktreePath,
      cwd: workspaceCwd,
      capabilities: {
        supportsAutoMode: cliOpts.supportsAutoMode,
        supportsDangerouslySkipPermissions: cliOpts.supportsDangerouslySkipPermissions,
        nativeSubAgent: capabilities.nativeSubAgent,
      },
      enableCoordinationMcp: options.enableCoordinationMcp,
      isChildWorker: options.isChildWorker,
    });
    const isReadOnly = translated.effectivePolicy.effectiveMode === 'read_only';
    const stagedAttachments = stageWorkspaceAttachments(workspaceCwd, options.attachments, {
      readOnly: isReadOnly,
      sessionId,
    });

    const requestedControlPlane = prepareControlPlaneSession(options, sessionId);
    const controlPlaneKey = buildAntigravityControlPlaneKey(options, requestedControlPlane, sessionId);

    const providerKey = options.providerSessionId?.trim();
    const reusableCandidate = providerKey
      ? this.reusablePersistentTransports.get(providerKey)
      : undefined;
    const canReuse = Boolean(
      reusableCandidate
      && reusableCandidate.transport.matchesContext({
        profileId,
        canonicalCwd,
        policyFingerprint: translated.policyFingerprint,
        model: modelRoute,
        role,
        missionId,
        controlPlaneKey,
      })
      && reusableCandidate.controlPlaneKey === controlPlaneKey
      && reusableCandidate.modelRoute === modelRoute
      && reusableCandidate.role === role
      && reusableCandidate.missionId === missionId,
    );

    if (reusableCandidate && !canReuse) {
      this.reusablePersistentTransports.delete(providerKey!);
      await reusableCandidate.transport.close().catch(() => reusableCandidate.transport.cancel().catch(() => undefined));
      reusableCandidate.overlayCleanup?.();
      if (reusableCandidate.controlPlaneSessionId) {
        revokeControlPlaneAgent(reusableCandidate.controlPlaneSessionId);
      }
    }

    let transport: AntigravityStreamTransport;
    let controlPlane: ReturnType<typeof prepareControlPlaneSession>;
    let controlPlaneSessionId: string | undefined;
    let overlayCleanup: (() => void) | undefined;
    let overlayCwd: string | undefined;
    let setActiveTurnSession: (activeId: string | undefined) => void;

    if (canReuse && reusableCandidate) {
      this.reusablePersistentTransports.delete(providerKey!);
      if (requestedControlPlane) {
        revokeControlPlaneAgent(sessionId);
      }
      transport = reusableCandidate.transport;
      controlPlaneSessionId = reusableCandidate.controlPlaneSessionId;
      overlayCleanup = reusableCandidate.overlayCleanup;
      setActiveTurnSession = reusableCandidate.setActiveTurnSession;
    } else {
      controlPlane = requestedControlPlane;
      const overlay = createAntigravityMcpOverlay(controlPlane, sessionId, workspaceCwd);
      controlPlaneSessionId = controlPlane ? sessionId : undefined;
      overlayCleanup = overlay?.cleanup;
      overlayCwd = overlay?.cwd;

      const args = [...translated.antigravity!.cliArgs];
      if (cliOpts.supportsSettings) {
        const trustedWorkspaces = [...new Set([
          ...(overlay?.cwd ? [path.resolve(overlay.cwd)] : []),
          ...(options.trustedDirs || []).filter(Boolean).map((dir) => path.resolve(dir)),
        ])];
        if (trustedWorkspaces.length > 0) {
          args.push('--settings', JSON.stringify({ trustedWorkspaces }));
        }
      }
      const addedDirs = new Set<string>();
      if (overlay) {
        args.push(...overlay.extraArgs);
        addedDirs.add(path.resolve(workspaceCwd));
      }
      const extraReadableRoots = [
        ...(options.readableRoots || []),
        ...(isReadOnly && stagedAttachments.stageDir ? [stagedAttachments.stageDir] : []),
      ];
      for (const root of extraReadableRoots) {
        if (!root) continue;
        const resolvedRoot = path.resolve(root);
        if (addedDirs.has(resolvedRoot) || (!overlay && resolvedRoot === path.resolve(workspaceCwd))) continue;
        addedDirs.add(resolvedRoot);
        args.push('--add-dir', root);
      }
      args.push(...selection.args);

      let activeTurnSessionId: string | undefined;
      setActiveTurnSession = (nextSessionId: string | undefined) => {
        activeTurnSessionId = nextSessionId;
      };

      transport = new AntigravityStreamTransport({
        executable,
        args,
        cwd: overlay?.cwd || workspaceCwd,
        canonicalCwd,
        profileId,
        policyFingerprint: translated.policyFingerprint,
        model: modelRoute,
        role,
        missionId,
        controlPlaneKey,
        env: {
          ...sanitizedChildEnv(process.env),
          GIT_OPTIONAL_LOCKS: '0',
          ...options.env,
          ...controlPlaneEnv(controlPlane),
        },
        spawnProcess: this.spawnProcess,
        onStderr: (chunk) => {
          if (!activeTurnSessionId || !chunk) return;
          const previous = this.stderrBuffers.get(activeTurnSessionId) || '';
          this.stderrBuffers.set(activeTurnSessionId, `${previous}${redactSecrets(chunk)}`.slice(-MAX_STDERR_CHARS));
        },
        onWarning: (warning) => {
          if (!activeTurnSessionId || !warning) return;
          const ctx = this.sessionContext.get(activeTurnSessionId);
          if (!ctx || this.isSessionCancelled(activeTurnSessionId)) return;
          this.emitEvent({
            id: crypto.randomUUID(),
            type: 'agent_error',
            missionId: ctx.missionId,
            taskId: ctx.taskId,
            agentInstanceId: activeTurnSessionId,
            error: redactSecrets(warning),
            timestamp: new Date().toISOString(),
          });
        },
        onTerminal: (outcome) => {
          for (const [providerId, entry] of this.reusablePersistentTransports.entries()) {
            if (entry.transport === transport) {
              this.reusablePersistentTransports.delete(providerId);
              entry.overlayCleanup?.();
              if (entry.controlPlaneSessionId) revokeControlPlaneAgent(entry.controlPlaneSessionId);
            }
          }
          if (!activeTurnSessionId) return;
          const targetSessionId = activeTurnSessionId;
          if (outcome.kind === 'failed' && this.persistentSessionTransports.has(targetSessionId)) {
            this.finalizePersistentTurn(targetSessionId, {
              kind: 'failed',
              error: outcome.error,
              exitCode: outcome.exitCode,
            });
          }
        },
      });

      try {
        await transport.start();
      } catch (error) {
        stagedAttachments.cleanup();
        overlayCleanup?.();
        if (controlPlaneSessionId) revokeControlPlaneAgent(controlPlaneSessionId);
        throw Object.assign(
          error instanceof Error ? error : new Error(String(error)),
          { persistentStartupFailed: true },
        );
      }
    }

    const overlayGuidance = overlayCwd
      ? `IMPORTANT: Your process starts in a temporary MCP overlay directory (${overlayCwd}), not the repository. Always read, edit, search, and run commands inside your assigned workspace/worktree directory: ${workspaceCwd}`
      : undefined;
    const basePrompt = overlayGuidance ? `${options.prompt}\n\n${overlayGuidance}` : options.prompt;
    const prompt = appendStagedAttachmentsToPrompt(
      canReuse ? basePrompt : appendControlPlaneInstructions(basePrompt, controlPlane, workspaceCwd),
      stagedAttachments.staged,
    );

    const session: AgentSession = {
      id: sessionId,
      agentInstanceId: sessionId,
      runtimeSessionId: transport.sessionId || (canReuse ? options.providerSessionId || '' : ''),
      startedAt: new Date().toISOString(),
      endedAt: null,
    };

    setActiveTurnSession(sessionId);
    this.activeSessions.set(sessionId, session);
    this.sessionContext.set(sessionId, { missionId: options.missionId, taskId: options.taskId });
    this.terminalSessions.delete(sessionId);
    this.publishedTerminalSessions.delete(sessionId);
    this.pendingTerminalBySession.delete(sessionId);
    this.clearSoftTerminalCandidate(sessionId);
    this.clearTerminalRelease(sessionId);
    this.lastOutputBySession.delete(sessionId);
    this.accumulatedOutputBySession.delete(sessionId);
    this.activeToolCallsBySession.delete(sessionId);
    this.activeSubagentsBySession.delete(sessionId);
    this.stderrBuffers.delete(sessionId);
    this.persistentSessionTransports.set(sessionId, {
      transport,
      controlPlaneSessionId,
      controlPlaneKey,
      modelRoute,
      role,
      missionId,
      preserveProviderSession: Boolean(options.preserveProviderSession),
      overlayCleanup,
      attachmentCleanup: stagedAttachments.cleanup,
      setActiveTurnSession,
    });

    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'agent_started',
      missionId: options.missionId,
      agentInstanceId: sessionId,
      role: String(options.role || 'builder'),
      model: selection.modelRoute || 'Antigravity active model',
      taskId: options.taskId,
      workspaceMode: options.isolated ? 'isolated_worktree' : options.role === 'orchestrator' ? 'shared' : 'read_only',
      timestamp: new Date().toISOString(),
    });

    void transport.sendTurn(prompt, {
      profileId,
      cwd: workspaceCwd,
      policyFingerprint: translated.policyFingerprint,
      model: modelRoute,
      role,
      missionId,
      controlPlaneKey,
      onLine: (line) => this.handleStreamLine(sessionId, line),
    }).catch((error) => {
      if (this.persistentSessionTransports.has(sessionId) && !this.isSessionCancelled(sessionId)) {
        const message = error instanceof Error ? error.message : String(error);
        this.finalizePersistentTurn(sessionId, { kind: 'failed', error: redactSecrets(message) });
      }
    });

    return session;
  }

  private finalizePersistentTurn(sessionId: string, outcome: PendingTerminalOutcome): void {
    const entry = this.persistentSessionTransports.get(sessionId);
    if (!entry) return;
    if (outcome.kind === 'completed' && (entry.transport.isTurnActive || entry.transport.queuedTurnCount > 0)) {
      return;
    }
    this.persistentSessionTransports.delete(sessionId);
    entry.setActiveTurnSession(undefined);

    const context = this.sessionContext.get(sessionId);
    const session = this.activeSessions.get(sessionId);
    if (session) session.endedAt = new Date().toISOString();

    entry.attachmentCleanup?.();

    this.clearSoftTerminalCandidate(sessionId);
    this.clearTerminalRelease(sessionId);
    this.activeSessions.delete(sessionId);
    this.sessionContext.delete(sessionId);
    this.stderrBuffers.delete(sessionId);
    this.lastOutputBySession.delete(sessionId);
    this.accumulatedOutputBySession.delete(sessionId);
    this.activeToolCallsBySession.delete(sessionId);
    this.activeSubagentsBySession.delete(sessionId);
    this.pendingTerminalBySession.delete(sessionId);
    this.terminalSessions.delete(sessionId);

    if (
      outcome.kind === 'completed'
      && entry.preserveProviderSession
      && entry.transport.isAlive
      && entry.transport.sessionId
      && !this.isSessionCancelled(sessionId)
    ) {
      const providerId = entry.transport.sessionId;
      this.reusablePersistentTransports.set(providerId, {
        transport: entry.transport,
        controlPlaneSessionId: entry.controlPlaneSessionId,
        controlPlaneKey: entry.controlPlaneKey,
        modelRoute: entry.modelRoute,
        role: entry.role,
        missionId: entry.missionId,
        overlayCleanup: entry.overlayCleanup,
        setActiveTurnSession: entry.setActiveTurnSession,
      });
    } else {
      for (const [providerId, reusable] of this.reusablePersistentTransports.entries()) {
        if (reusable.transport === entry.transport) {
          this.reusablePersistentTransports.delete(providerId);
        }
      }
      void entry.transport.close().catch(() => entry.transport.cancel().catch(() => undefined));
      entry.overlayCleanup?.();
      if (entry.controlPlaneSessionId) {
        revokeControlPlaneAgent(entry.controlPlaneSessionId);
      }
    }

    if (context) {
      this.emitTerminalOutcome(sessionId, context, outcome);
    }
    this.clearSessionCancellation(sessionId);
    this.publishedTerminalSessions.delete(sessionId);
  }

  private handleStreamLine(sessionId: string, line: string): void {
    const context = this.sessionContext.get(sessionId);
    if (!context || this.isSessionCancelled(sessionId) || !line.trim()) return;
    const parsed = parseAntigravityStreamLine(line);
    if (parsed.kind === 'malformed') {
      return;
    }
    const softTerminalResult = this.softTerminalResultsBySession.get(sessionId);
    this.clearSoftTerminalCandidate(sessionId);
    const timestamp = new Date().toISOString();

    if (parsed.kind === 'unknown') {
      if (softTerminalResult !== undefined) this.scheduleSoftTerminalCandidate(sessionId, softTerminalResult);
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'agent_progressed',
        missionId: context.missionId,
        taskId: context.taskId,
        agentInstanceId: sessionId,
        progress: `Antigravity event: ${parsed.eventName || 'unknown'}`,
        timestamp,
      });
      return;
    }
    if (parsed.kind === 'init') {
      const session = this.activeSessions.get(sessionId);
      if (session && parsed.conversationId) session.runtimeSessionId = parsed.conversationId;
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'agent_progressed',
        missionId: context.missionId,
        taskId: context.taskId,
        agentInstanceId: sessionId,
        progress: 'Antigravity session initialized',
        timestamp,
      });
      return;
    }
    if (parsed.kind === 'step') {
      const stepType = parsed.stepType.toLowerCase();
      const isFinalResponseCandidate = /(?:^|[_-])(?:agent|final)[_-]?response(?:$|[_-])/.test(stepType)
        && /^(?:done|completed|success|succeeded)$/i.test(parsed.state || '');
      const isPureThoughtStep = /^(?:thought|reason|plan|thinking)$/i.test(stepType);
      const isToolStep = Boolean(parsed.toolName) || /tool|command|shell|subagent|swarm|ask_question|workflow|mcp|resource|board/i.test(stepType);
      let emitted = false;

      if (parsed.thinking) {
        this.emitEvent({ id: crypto.randomUUID(), type: 'agent_thought', missionId: context.missionId, taskId: context.taskId, agentInstanceId: sessionId, thought: parsed.thinking, timestamp });
        emitted = true;
      } else if (isPureThoughtStep && parsed.content) {
        this.emitEvent({ id: crypto.randomUUID(), type: 'agent_thought', missionId: context.missionId, taskId: context.taskId, agentInstanceId: sessionId, thought: parsed.content, timestamp });
        emitted = true;
      }

      if (isToolStep) {
        const correlation = antigravityCorrelationFields(parsed.raw);
        const toolName = parsed.toolName || parsed.stepType;
        const callKey = correlation.toolCallId || (parsed.stepIndex !== undefined ? String(parsed.stepIndex) : toolName);
        const stepState = (parsed.state || '').trim();
        const isToolError = /^(?:error|failed|failure|cancelled|canceled)$/i.test(stepState) || Boolean(parsed.error);
        const isToolDone = isToolError || /^(?:done|completed|success|succeeded)$/i.test(stepState) || Boolean(parsed.output);
        const isToolRunning = /^(?:running|pending|waiting|in[_-]?progress|started)$/i.test(stepState);

        let pendingTools = this.activeToolCallsBySession.get(sessionId);
        if (!pendingTools) {
          pendingTools = new Set();
          this.activeToolCallsBySession.set(sessionId, pendingTools);
        }
        if (isToolDone) pendingTools.delete(callKey);
        else if (isToolRunning) pendingTools.add(callKey);

        const isSwarmAdd = toolName === 'swarm' && String(parsed.args?.action || '').trim().toLowerCase() === 'add';
        const isSwarmKill = toolName === 'swarm' && String(parsed.args?.action || '').trim().toLowerCase() === 'kill';
        if (toolName === 'invoke_subagent' || isSwarmAdd || parsed.subagent) {
          let activeSubs = this.activeSubagentsBySession.get(sessionId);
          if (!activeSubs) {
            activeSubs = new Set();
            this.activeSubagentsBySession.set(sessionId, activeSubs);
          }
          const subKey = parsed.subagent?.conversationId || parsed.subagent?.role || callKey;
          const subState = (parsed.subagent?.state || '').trim();
          const subTerminal = isToolError || /^(?:done|completed|stopped|killed|failed|error|cancelled|canceled)$/i.test(subState);
          if (subTerminal) activeSubs.delete(subKey);
          else activeSubs.add(subKey);
        } else if (isSwarmKill && typeof parsed.args?.name === 'string' && !isToolError) {
          this.activeSubagentsBySession.get(sessionId)?.delete(parsed.args.name.trim());
        }

        this.emitEvent({ id: crypto.randomUUID(), type: 'agent_tool_call', missionId: context.missionId, taskId: context.taskId, agentInstanceId: sessionId, toolName, args: parsed.args || {}, ...correlation, timestamp });
        if (isToolDone) {
          let toolResult = parsed.error || parsed.output || '';
          if (isToolError && isUnityMcpToolName(toolName) && !toolResult.includes('[Unity MCP tool error')) {
            toolResult = toolResult
              ? `[Unity MCP tool error: ${toolName}] ${redactSecrets(toolResult)}`
              : `[Unity MCP tool error: ${toolName}] Tool execution failed.`;
          } else if (isToolError && toolResult) {
            toolResult = redactSecrets(toolResult);
          }
          this.emitEvent({
            id: crypto.randomUUID(),
            type: 'tool_call_completed',
            missionId: context.missionId,
            agentInstanceId: sessionId,
            toolName,
            result: toolResult,
            success: !isToolError,
            ...correlation,
            timestamp,
          });
        }
        emitted = true;
      }

      if (parsed.content && !isPureThoughtStep && !isToolStep) {
        this.recordSessionOutput(sessionId, parsed.content, Boolean(parsed.contentIsDelta));
        this.emitEvent({ id: crypto.randomUUID(), type: 'text_delta', missionId: context.missionId, agentInstanceId: sessionId, content: parsed.content, timestamp });
        emitted = true;
      }

      if (!emitted && parsed.state) {
        this.emitEvent({ id: crypto.randomUUID(), type: 'agent_progressed', missionId: context.missionId, taskId: context.taskId, agentInstanceId: sessionId, progress: `${parsed.stepType}: ${parsed.state}`, timestamp });
      }

      if (isFinalResponseCandidate) {
        const hasPendingTools = (this.activeToolCallsBySession.get(sessionId)?.size ?? 0) > 0;
        const hasActiveSubagents = (this.activeSubagentsBySession.get(sessionId)?.size ?? 0) > 0;
        const candidateText = this.accumulatedOutputBySession.get(sessionId) || parsed.content || this.lastOutputBySession.get(sessionId) || '';
        if (!hasPendingTools && !hasActiveSubagents && !hasPendingPlanUpdateOutput(candidateText)) {
          this.scheduleSoftTerminalCandidate(sessionId, candidateText || 'Antigravity task completed');
        }
      }
      return;
    }
    if (parsed.kind === 'result') {
      const session = this.activeSessions.get(sessionId);
      if (session && parsed.conversationId && !session.runtimeSessionId) {
        session.runtimeSessionId = parsed.conversationId;
      }
      this.recordProviderUsage(sessionId, parsed.raw);
      if (this.terminalSessions.has(sessionId)) return;
      if (!parsed.success) {
        let errorMessage = parsed.error || `Antigravity task failed${parsed.status ? ` (${parsed.status})` : ''}`;
        const hasStructuredStreamDetails = Boolean(
          parsed.errorDiagnostics
          && parsed.errorDiagnostics.fieldViolations.length > 0,
        );
        if (!hasStructuredStreamDetails) {
          const stderr = this.stderrBuffers.get(sessionId)?.trim();
          const stderrDiag = stderr ? extractAntigravityStderrDiagnostics(stderr) : undefined;
          // A tool-level Unity failure in stderr must not replace the terminal model error.
          if (stderrDiag && !stderrDiag.isUnityMcpToolError && (stderrDiag.isInvalidArgument || stderrDiag.fieldViolations.length > 0)) {
            const formattedStderr = formatAntigravityErrorDiagnostics(stderrDiag);
            if (formattedStderr && !errorMessage.includes(formattedStderr)) {
              const streamAlreadyHasCode = Boolean(
                parsed.errorCode !== undefined
                || parsed.errorStatus
                || /\b(?:INVALID_ARGUMENT|400)\b/i.test(errorMessage),
              );
              errorMessage = streamAlreadyHasCode
                ? `${errorMessage} | ${formattedStderr}`
                : formattedStderr;
            }
          }
        }
        this.recordTerminalOutcome(sessionId, {
          kind: 'failed',
          error: redactSecrets(errorMessage),
        });
        return;
      }
      const accumulated = this.accumulatedOutputBySession.get(sessionId) || '';
      if (parsed.content) {
        if (accumulated && parsed.content.startsWith(accumulated)) {
          const delta = parsed.content.slice(accumulated.length);
          this.recordSessionOutput(sessionId, parsed.content, false);
          if (delta) {
            this.emitEvent({ id: crypto.randomUUID(), type: 'text_delta', missionId: context.missionId, agentInstanceId: sessionId, content: delta, timestamp });
          }
        } else if (!isContentRepresentedInAccumulated(accumulated, parsed.content)) {
          this.recordSessionOutput(sessionId, parsed.content, false);
          this.emitEvent({ id: crypto.randomUUID(), type: 'text_delta', missionId: context.missionId, agentInstanceId: sessionId, content: parsed.content, timestamp });
        }
      }
      const finalAccumulated = this.accumulatedOutputBySession.get(sessionId) || '';
      const redactedResult = parsed.content
        ? redactSecrets(parsed.content).slice(0, MAX_TURN_OUTPUT_CHARS)
        : '';
      const finalResult = (redactedResult && redactedResult.length >= finalAccumulated.length
        ? redactedResult
        : finalAccumulated) || this.lastOutputBySession.get(sessionId) || '';
      this.recordTerminalOutcome(sessionId, {
        kind: 'completed',
        result: finalResult,
      });
    }
  }

  private recordSessionOutput(sessionId: string, content: string, isDelta: boolean): void {
    const prev = this.accumulatedOutputBySession.get(sessionId) || '';
    let next: string;
    if (isDelta) {
      if (prev.length >= MAX_TURN_OUTPUT_CHARS) {
        next = prev;
      } else {
        const prefixEnd = Math.max(0, prev.length - REDACT_BOUNDARY_WINDOW_CHARS);
        const combined = prev.slice(0, prefixEnd) + redactSecrets(prev.slice(prefixEnd) + content);
        next = combined.length <= MAX_TURN_OUTPUT_CHARS ? combined : combined.slice(0, MAX_TURN_OUTPUT_CHARS);
      }
    } else if (!prev || content.startsWith(prev)) {
      const redacted = redactSecrets(content);
      next = redacted.length <= MAX_TURN_OUTPUT_CHARS ? redacted : redacted.slice(0, MAX_TURN_OUTPUT_CHARS);
    } else if (prev.endsWith(content)) {
      next = prev;
    } else if (prev.length >= MAX_TURN_OUTPUT_CHARS) {
      next = prev;
    } else {
      const prefixEnd = Math.max(0, prev.length - REDACT_BOUNDARY_WINDOW_CHARS);
      const combined = prev.slice(0, prefixEnd) + redactSecrets(prev.slice(prefixEnd) + content);
      next = combined.length <= MAX_TURN_OUTPUT_CHARS ? combined : combined.slice(0, MAX_TURN_OUTPUT_CHARS);
    }
    this.accumulatedOutputBySession.set(sessionId, next);
    const boundedLast = redactSecrets(content);
    this.lastOutputBySession.set(
      sessionId,
      boundedLast.length <= MAX_TURN_OUTPUT_CHARS ? boundedLast : boundedLast.slice(-MAX_TURN_OUTPUT_CHARS),
    );
  }

  private clearSoftTerminalCandidate(sessionId: string): void {
    const timer = this.softTerminalTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.softTerminalTimers.delete(sessionId);
    this.softTerminalResultsBySession.delete(sessionId);
  }

  private clearTerminalRelease(sessionId: string): void {
    const timer = this.terminalReleaseTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.terminalReleaseTimers.delete(sessionId);
  }

  private cleanupSessionState(sessionId: string): void {
    this.clearSoftTerminalCandidate(sessionId);
    this.clearTerminalRelease(sessionId);
    this.activeProcesses.delete(sessionId);
    this.activeSessions.delete(sessionId);
    this.sessionContext.delete(sessionId);
    this.terminalSessions.delete(sessionId);
    this.publishedTerminalSessions.delete(sessionId);
    this.pendingTerminalBySession.delete(sessionId);
    this.lastOutputBySession.delete(sessionId);
    this.accumulatedOutputBySession.delete(sessionId);
    this.activeToolCallsBySession.delete(sessionId);
    this.activeSubagentsBySession.delete(sessionId);
    this.stdoutBuffers.delete(sessionId);
    this.stderrBuffers.delete(sessionId);
    const overlayCleanup = this.sessionOverlays.get(sessionId);
    this.sessionOverlays.delete(sessionId);
    this.sessionReleaseHandlers.delete(sessionId);
    overlayCleanup?.();
    revokeControlPlaneAgent(sessionId);
  }

  private cleanupAllSessionState(): void {
    for (const timer of this.softTerminalTimers.values()) clearTimeout(timer);
    for (const timer of this.terminalReleaseTimers.values()) clearTimeout(timer);
    for (const overlayCleanup of this.sessionOverlays.values()) overlayCleanup();
    for (const sessionId of this.sessionContext.keys()) revokeControlPlaneAgent(sessionId);
    this.sessionContext.clear();
    this.terminalSessions.clear();
    this.publishedTerminalSessions.clear();
    this.pendingTerminalBySession.clear();
    this.lastOutputBySession.clear();
    this.accumulatedOutputBySession.clear();
    this.activeToolCallsBySession.clear();
    this.activeSubagentsBySession.clear();
    this.softTerminalTimers.clear();
    this.softTerminalResultsBySession.clear();
    this.terminalReleaseTimers.clear();
    this.sessionOverlays.clear();
    this.sessionReleaseHandlers.clear();
    this.stdoutBuffers.clear();
    this.stderrBuffers.clear();
  }

  private scheduleSoftTerminalCandidate(sessionId: string, result: string): void {
    if (this.persistentSessionTransports.has(sessionId)) return;
    this.clearSoftTerminalCandidate(sessionId);
    const effectiveText = this.accumulatedOutputBySession.get(sessionId) || result;
    if (hasPendingPlanUpdateOutput(effectiveText)) return;
    this.softTerminalResultsBySession.set(sessionId, result);
    const timer = setTimeout(() => {
      this.promoteSoftTerminalCandidate(sessionId, result);
    }, FINAL_RESPONSE_QUIET_GRACE_MS);
    timer.unref?.();
    this.softTerminalTimers.set(sessionId, timer);
  }

  private promoteSoftTerminalCandidate(sessionId: string, result: string): void {
    this.clearSoftTerminalCandidate(sessionId);
    if (this.terminalSessions.has(sessionId) || !this.sessionContext.has(sessionId)) return;
    const child = this.activeProcesses.get(sessionId);
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const effectiveText = this.accumulatedOutputBySession.get(sessionId) || result;
    if (hasPendingPlanUpdateOutput(effectiveText)) return;

    this.recordTerminalOutcome(sessionId, {
      kind: 'completed',
      result: this.accumulatedOutputBySession.get(sessionId)?.trim() || result.trim() || this.lastOutputBySession.get(sessionId)?.trim() || 'Antigravity task completed',
    });
  }

  private recordProcessTerminationOutcome(
    sessionId: string,
    code: number | null,
    signal: NodeJS.Signals | null = null,
  ): void {
    if (this.terminalSessions.has(sessionId) || this.isSessionCancelled(sessionId)) return;

    const stderr = this.stderrBuffers.get(sessionId)?.trim();
    const stderrDiag = stderr ? extractAntigravityStderrDiagnostics(stderr) : undefined;
    const detail = stderrDiag
      ? `\n${formatAntigravityErrorDiagnostics(stderrDiag)}`
      : (stderr ? `\n${stderr}` : '');
    if (code === 0) {
      const result = this.accumulatedOutputBySession.get(sessionId)?.trim() || this.lastOutputBySession.get(sessionId)?.trim() || 'Antigravity task completed';
      this.recordTerminalOutcome(sessionId, { kind: 'completed', result }, false);
      return;
    }

    const reason = signal
      ? `Antigravity terminated by signal ${signal}.${detail}`
      : `Antigravity exited with code ${code}.${detail}`;
    this.recordTerminalOutcome(sessionId, {
      kind: 'failed',
      error: redactSecrets(reason),
      exitCode: code,
    }, false);
  }

  private recordTerminalOutcome(
    sessionId: string,
    outcome: PendingTerminalOutcome,
    requestShutdown = true,
  ): void {
    if (this.terminalSessions.has(sessionId) || this.isSessionCancelled(sessionId)) return;
    this.clearSoftTerminalCandidate(sessionId);
    this.terminalSessions.add(sessionId);
    this.pendingTerminalBySession.set(sessionId, outcome);
    if (this.persistentSessionTransports.has(sessionId)) {
      this.finalizePersistentTurn(sessionId, outcome);
      return;
    }
    if (requestShutdown) {
      this.requestTerminalProcessShutdown(sessionId);
      this.scheduleTerminalRelease(sessionId);
    }
  }

  private scheduleTerminalRelease(sessionId: string): void {
    this.clearTerminalRelease(sessionId);
    const timer = setTimeout(() => {
      this.terminalReleaseTimers.delete(sessionId);
      const releaseHandler = this.sessionReleaseHandlers.get(sessionId);
      if (releaseHandler) {
        releaseHandler();
        return;
      }
      const context = this.sessionContext.get(sessionId);
      const outcome = this.pendingTerminalBySession.get(sessionId);
      if (context && outcome) this.emitTerminalOutcome(sessionId, context, outcome);
      this.cleanupSessionState(sessionId);
    }, TERMINAL_RELEASE_GRACE_MS);
    timer.unref?.();
    this.terminalReleaseTimers.set(sessionId, timer);
  }

  private requestTerminalProcessShutdown(sessionId: string): void {
    const child = this.activeProcesses.get(sessionId);
    if (!child || child.exitCode !== null || child.signalCode !== null) return;

    if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();

    const terminate = setTimeout(() => {
      const active = this.activeProcesses.get(sessionId);
      if (!active || active.exitCode !== null || active.signalCode !== null) return;
      void terminateProcessTree(active).catch((error: Error) => console.warn('[Antigravity] Process cleanup remains pending:', error.message));

      const forceKill = setTimeout(() => {
        const stillActive = this.activeProcesses.get(sessionId);
        if (!stillActive || stillActive.exitCode !== null || stillActive.signalCode !== null) return;
        void terminateProcessTree(stillActive, true).catch((error: Error) => console.warn('[Antigravity] Process cleanup remains pending:', error.message));
      }, TERMINAL_FORCE_KILL_MS);
      forceKill.unref?.();
    }, TERMINAL_EXIT_GRACE_MS);
    terminate.unref?.();
  }

  private emitTerminalOutcome(
    sessionId: string,
    context: { missionId: string; taskId: string },
    outcome: PendingTerminalOutcome,
  ): void {
    if (this.publishedTerminalSessions.has(sessionId) || this.isSessionCancelled(sessionId)) return;
    this.publishedTerminalSessions.add(sessionId);
    const timestamp = new Date().toISOString();
    if (outcome.kind === 'completed') {
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'task_completed',
        missionId: context.missionId,
        taskId: context.taskId,
        agentInstanceId: sessionId,
        result: outcome.result,
        timestamp,
      });
      return;
    }

    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'task_failed',
      missionId: context.missionId,
      taskId: context.taskId,
      agentInstanceId: sessionId,
      error: outcome.error,
      exitCode: outcome.exitCode,
      timestamp,
    });
  }
}

function identifierValue(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function recordValue(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

function antigravityCorrelationFields(
  raw: Record<string, any>,
): { toolCallId?: string; runId?: string; attemptId?: string } {
  const stepUpdate = recordValue(raw.step_update);
  const step = Object.keys(stepUpdate).length ? stepUpdate : raw;
  const nestedStep = recordValue(step.step);
  const toolCallId = identifierValue(
    raw.step_id,
    raw.stepId,
    step.step_id,
    step.stepId,
    step.id,
    nestedStep.step_id,
    nestedStep.stepId,
    nestedStep.id,
    step.step_index,
    nestedStep.step_index,
  );
  const runId = identifierValue(
    raw.run_id,
    raw.runId,
    step.run_id,
    step.runId,
    nestedStep.run_id,
    nestedStep.runId,
  );
  const attemptId = identifierValue(
    raw.attempt_id,
    raw.attemptId,
    step.attempt_id,
    step.attemptId,
    nestedStep.attempt_id,
    nestedStep.attemptId,
  );
  return {
    ...(toolCallId ? { toolCallId } : {}),
    ...(runId ? { runId } : {}),
    ...(attemptId ? { attemptId } : {}),
  };
}

import os from 'os';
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
import { appendStagedAttachmentsToPrompt, BaseRuntimeAdapter, isReadOnlyAgentRole, stageWorkspaceAttachments, type SpawnAgentOptions } from './base-adapter';
import { parseAntigravityStreamLine } from './antigravity-stream';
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
}

const ALL_ROLES: AgentRole[] = ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'];
const MAX_STDERR_CHARS = 8_000;
const MAX_STREAM_LINE_CHARS = 2 * 1024 * 1024;
const TERMINAL_EXIT_GRACE_MS = 750;
const TERMINAL_FORCE_KILL_MS = 3_000;
const PROCESS_EXIT_STREAM_DRAIN_MS = 150;
const FINAL_RESPONSE_QUIET_GRACE_MS = 8_000;
const TERMINAL_RELEASE_GRACE_MS = TERMINAL_EXIT_GRACE_MS + TERMINAL_FORCE_KILL_MS + 500;
const ANTIGRAVITY_AUTH_PROBE_MARKER = 'ATRIS_AUTH_OK';
const AGY_VERSION_TIMEOUT_MS = 8_000;
const AGY_AUTH_PROBE_TIMEOUT_MS = 75_000;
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
  private cliOptions: AntigravityCliOptions = {
    supportsSandbox: false,
    supportsMode: false,
    supportsPrintTimeout: false,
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

  override async cancel(sessionId: string): Promise<void> {
    await super.cancel(sessionId);
    this.cleanupSessionState(sessionId);
  }

  override async shutdown(): Promise<void> {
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

  override getAdapterCapabilities(): RuntimeAdapterCapabilities {
    return {
      liveSteer: false,
      interactiveApproval: false,
      sessionResume: false,
      reuseWhileAlive: false,
      nativeAttachments: false,
    };
  }

  async probeCapabilities(): Promise<CapabilitySnapshot> {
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
    };
    return {
      structuredEventStreaming: /stream-json/.test(help) && /--print|-p\b/.test(help),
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

  async verifyAuthentication(profileIdOrForce?: string | boolean, force = false): Promise<AccountProfileStatus> {
    const shouldForce = typeof profileIdOrForce === 'boolean' ? profileIdOrForce : force;
    if (!shouldForce && this.lastVerification && Date.now() - this.lastVerification.checkedAt < 120_000 && this.lastVerification.status === 'connected') {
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

  async spawnAgent(options: SpawnAgentOptions): Promise<AgentSession> {
    const capabilities = await this.probeCapabilities();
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
    const sessionId = options.sessionId || crypto.randomUUID();
    const workspaceCwd = options.worktreePath || options.cwd || process.cwd();
    const controlPlane = prepareControlPlaneSession(options, sessionId);
    const overlay = createAntigravityMcpOverlay(controlPlane, sessionId, workspaceCwd);
    const cwd = overlay?.cwd || workspaceCwd;
    const isReadOnly = isReadOnlyAgentRole(options.role) && options.accessMode !== 'workspace-write';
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
      '--sandbox',
      '--mode',
      resolveAntigravityExecutionMode(options.accessMode),
    ];
    if (this.cliOptions.supportsPrintTimeout) args.push('--print-timeout', printTimeout);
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
    let finalized = false;
    let exitFinalizeTimer: ReturnType<typeof setTimeout> | undefined;

    const appendStderrChunk = (text: string) => {
      if (!text) return;
      const previous = this.stderrBuffers.get(sessionId) || '';
      const next = `${previous}${redactSecrets(text)}`;
      this.stderrBuffers.set(sessionId, next.slice(-MAX_STDERR_CHARS));
    };

    const flushBufferedOutput = () => {
      buffer += stdoutDecoder.end();
      appendStderrChunk(stderrDecoder.end());
      if (!buffer.trim()) {
        buffer = '';
        return;
      }
      this.handleStreamLine(sessionId, buffer);
      buffer = '';
    };

    const finalizeNativeSession = (code: number | null, signal: NodeJS.Signals | null = null) => {
      if (finalized) return;
      finalized = true;
      if (exitFinalizeTimer) clearTimeout(exitFinalizeTimer);
      this.clearSoftTerminalCandidate(sessionId);
      this.clearTerminalRelease(sessionId);
      flushBufferedOutput();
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
      buffer += stdoutDecoder.write(chunk);
      if (buffer.length > MAX_STREAM_LINE_CHARS && !buffer.includes('\n')) {
        buffer = buffer.slice(-MAX_STREAM_LINE_CHARS);
        return;
      }
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      if (buffer.length > MAX_STREAM_LINE_CHARS) {
        buffer = buffer.slice(-MAX_STREAM_LINE_CHARS);
      }
      for (const line of lines) this.handleStreamLine(sessionId, line);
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

  private handleStreamLine(sessionId: string, line: string): void {
    const context = this.sessionContext.get(sessionId);
    if (!context || this.isSessionCancelled(sessionId) || !line.trim()) return;
    const parsed = parseAntigravityStreamLine(line);
    const softTerminalResult = this.softTerminalResultsBySession.get(sessionId);
    this.clearSoftTerminalCandidate(sessionId);
    const timestamp = new Date().toISOString();

    if (parsed.kind === 'malformed') {
      if (softTerminalResult !== undefined) this.scheduleSoftTerminalCandidate(sessionId, softTerminalResult);
      return;
    }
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
          this.emitEvent({
            id: crypto.randomUUID(),
            type: 'tool_call_completed',
            missionId: context.missionId,
            agentInstanceId: sessionId,
            toolName,
            result: parsed.error || parsed.output || '',
            success: !isToolError,
            ...correlation,
            timestamp,
          });
        }
        emitted = true;
      }

      if (parsed.content && !isPureThoughtStep) {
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
      this.recordProviderUsage(sessionId, parsed.raw);
      if (this.terminalSessions.has(sessionId)) return;
      if (!parsed.success) {
        this.recordTerminalOutcome(sessionId, {
          kind: 'failed',
          error: redactSecrets(parsed.error || `Antigravity task failed${parsed.status ? ` (${parsed.status})` : ''}`),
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
      const finalResult = (parsed.content && parsed.content.length >= finalAccumulated.length
        ? parsed.content
        : finalAccumulated) || this.lastOutputBySession.get(sessionId) || 'Antigravity task completed';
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
      next = prev + content;
    } else if (!prev || content.startsWith(prev)) {
      next = content;
    } else if (prev.endsWith(content)) {
      next = prev;
    } else {
      next = prev + content;
    }
    this.accumulatedOutputBySession.set(sessionId, next);
    this.lastOutputBySession.set(sessionId, content);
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
    const detail = stderr ? `\n${stderr}` : '';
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

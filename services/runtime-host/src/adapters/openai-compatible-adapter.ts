import fs from 'fs';
import path from 'path';
import type { AgentEvent } from '@atris-agent-code/event-schema';
import type {
  AccountProfile,
  AccountProfileStatus,
  AgentInput,
  AgentRole,
  AgentSession,
  ApprovalDecision,
  AuthInitiationResult,
  AuthMethodDescriptor,
  AuthPollResult,
  CanonicalReasoning,
  CapabilitySnapshot,
  InstallationStatus,
  ModelDescriptor,
  OpenAICompatiblePreset,
  RuntimeType,
  StartSessionRequest,
  UsageSnapshot,
} from '@atris-agent-code/domain';
import {
  BaseRuntimeAdapter,
  appendStagedAttachmentsToPrompt,
  stageWorkspaceAttachments,
  type SessionContinuityCapabilities,
  type SpawnAgentOptions,
} from './base-adapter';
import { getRuntimeProfileDir, redactSecrets } from '../runtime-utils';

export interface OpenAICompatiblePresetSpec {
  id: OpenAICompatiblePreset;
  name: string;
  defaultBaseUrl: string;
  isLocal: boolean;
  requiresApiKey: boolean;
}

export const OPENAI_COMPATIBLE_PRESETS: Record<OpenAICompatiblePreset, OpenAICompatiblePresetSpec> = {
  ollama: {
    id: 'ollama',
    name: 'Ollama (Local)',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    isLocal: true,
    requiresApiKey: false,
  },
  lmstudio: {
    id: 'lmstudio',
    name: 'LM Studio (Local)',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    isLocal: true,
    requiresApiKey: false,
  },
  vllm: {
    id: 'vllm',
    name: 'vLLM (Local)',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    isLocal: true,
    requiresApiKey: false,
  },
  sglang: {
    id: 'sglang',
    name: 'SGLang (Local)',
    defaultBaseUrl: 'http://127.0.0.1:8014/v1',
    isLocal: true,
    requiresApiKey: false,
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    isLocal: false,
    requiresApiKey: true,
  },
  openai: {
    id: 'openai',
    name: 'OpenAI API',
    defaultBaseUrl: 'https://api.openai.com/v1',
    isLocal: false,
    requiresApiKey: true,
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek API',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    isLocal: false,
    requiresApiKey: true,
  },
  groq: {
    id: 'groq',
    name: 'Groq API',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    isLocal: false,
    requiresApiKey: true,
  },
  custom: {
    id: 'custom',
    name: 'Custom OpenAI-Compatible API',
    defaultBaseUrl: '',
    isLocal: false,
    requiresApiKey: false,
  },
};

const READ_ONLY_ROLES: AgentRole[] = ['orchestrator', 'researcher', 'reviewer', 'qa'];
const MAX_TOOL_ROUNDS = 8;
const MAX_READ_BYTES = 32_768;
const MAX_SEARCH_HITS = 40;
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'target', 'out', '.next', '.turbo']);

interface StoredEndpointConfig {
  endpointUrl: string;
  apiPreset?: OpenAICompatiblePreset;
}

interface StoredSecretConfig {
  apiKey?: string;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

interface ActiveTurnState {
  controller: AbortController;
  messages: ChatMessage[];
  model: string;
  endpointUrl: string;
  apiKey?: string;
  cwd?: string;
  missionId: string;
  taskId: string;
  role: string;
  reasoningLevel?: string;
  toolsEnabled: boolean;
}

export function normalizeOpenAIBaseUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw new Error('Endpoint URL is required.');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid endpoint URL. Expected an http:// or https:// base URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported endpoint protocol '${parsed.protocol}'. Use http:// or https://.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Endpoint URL must not embed credentials. Provide API keys separately.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function isLocalLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0';
  } catch {
    return false;
  }
}

function resolveContainedPath(workspaceRoot: string, rawTarget: string): string {
  const rootReal = fs.realpathSync.native(path.resolve(workspaceRoot));
  const candidate = path.resolve(rootReal, String(rawTarget || '.'));
  const rel = path.relative(rootReal, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path escapes workspace boundary.');
  }
  const targetReal = fs.realpathSync.native(candidate);
  const realRel = path.relative(rootReal, targetReal);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error('Resolved symlink escapes workspace boundary.');
  }
  return targetReal;
}

const READ_ONLY_WORKSPACE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: 'List files and subdirectories inside the workspace (read-only).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside workspace (default ".")' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file inside the workspace (read-only, bounded line range).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside workspace' },
          start_line: { type: 'integer', description: '1-based start line (default 1)' },
          end_line: { type: 'integer', description: '1-based inclusive end line (default 200)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search for a literal text query across workspace files (read-only).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Case-insensitive substring to find' },
          path: { type: 'string', description: 'Optional relative directory to scope search' },
        },
        required: ['query'],
      },
    },
  },
];

function executeReadOnlyTool(workspaceRoot: string, toolName: string, rawArgs: string): { ok: boolean; output: string } {
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs ? JSON.parse(rawArgs) : {};
  } catch {
    return { ok: false, output: 'Invalid JSON tool arguments.' };
  }

  try {
    if (toolName === 'list_directory') {
      const dirPath = resolveContainedPath(workspaceRoot, typeof args.path === 'string' ? args.path : '.');
      const entries = fs.readdirSync(dirPath, { withFileTypes: true })
        .filter((entry) => !IGNORED_DIRS.has(entry.name))
        .slice(0, 120)
        .map((entry) => `${entry.isDirectory() ? '[dir]' : '[file]'} ${entry.name}`);
      return { ok: true, output: entries.join('\n') || '(empty directory)' };
    }

    if (toolName === 'read_file') {
      if (typeof args.path !== 'string' || !args.path.trim()) {
        return { ok: false, output: 'read_file requires a non-empty path.' };
      }
      const filePath = resolveContainedPath(workspaceRoot, args.path);
      const fd = fs.openSync(filePath, 'r');
      let raw: string;
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) return { ok: false, output: 'Target is not a regular file.' };
        raw = fs.readFileSync(fd, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      const lines = raw.split(/\r?\n/);
      const start = Math.max(1, Number.isFinite(Number(args.start_line)) ? Number(args.start_line) : 1);
      const end = Math.min(lines.length, Math.max(start, Number.isFinite(Number(args.end_line)) ? Number(args.end_line) : start + 199));
      const slice = lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join('\n');
      return {
        ok: true,
        output: slice.length > MAX_READ_BYTES ? `${slice.slice(0, MAX_READ_BYTES)}\n[truncated]` : slice,
      };
    }

    if (toolName === 'search_files') {
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      if (!query) return { ok: false, output: 'search_files requires a non-empty query.' };
      const rootDir = resolveContainedPath(workspaceRoot, typeof args.path === 'string' ? args.path : '.');
      const rootReal = fs.realpathSync.native(path.resolve(workspaceRoot));
      const hits: string[] = [];
      const stack = [rootDir];
      let scannedFiles = 0;

      while (stack.length > 0 && hits.length < MAX_SEARCH_HITS && scannedFiles < 400) {
        const current = stack.pop()!;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) {
            stack.push(full);
          } else if (entry.isFile()) {
            scannedFiles += 1;
            try {
              const fd = fs.openSync(full, 'r');
              let text: string;
              try {
                const stat = fs.fstatSync(fd);
                if (!stat.isFile() || stat.size > 256 * 1024) continue;
                text = fs.readFileSync(fd, 'utf8');
              } finally {
                fs.closeSync(fd);
              }
              if (text.includes('\0')) continue;
              const lines = text.split(/\r?\n/);
              const relPath = path.relative(rootReal, full).replace(/\\/g, '/');
              for (let i = 0; i < lines.length && hits.length < MAX_SEARCH_HITS; i += 1) {
                if (lines[i].toLowerCase().includes(query)) {
                  hits.push(`${relPath}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
                }
              }
            } catch {
              // Skip unreadable files.
            }
          }
        }
      }
      return { ok: true, output: hits.join('\n') || 'No matches found.' };
    }

    return { ok: false, output: `Unknown read-only tool '${toolName}'.` };
  } catch (error: any) {
    return { ok: false, output: redactSecrets(error?.message || String(error)) };
  }
}

function formatOpenAICompatibleError(error: unknown): string {
  const err = error as { message?: string; cause?: { code?: string; message?: string } } | undefined;
  const parts = [err?.message || String(error), err?.cause?.code, err?.cause?.message].filter(
    (part): part is string => typeof part === 'string' && Boolean(part.trim()),
  );
  const uniqueParts = [...new Set(parts)];
  return redactSecrets(uniqueParts.join(': ') || 'Unknown OpenAI-compatible runtime error.');
}

export class OpenAICompatibleAdapter extends BaseRuntimeAdapter {
  readonly id = 'openai_compatible';
  readonly name = 'Local LLM & Custom API';
  readonly runtimeType: RuntimeType = 'openai_compatible';

  private profiles = new Map<string, AccountProfile>();
  private authResults = new Map<string, AuthInitiationResult>();
  private activeTurns = new Map<string, ActiveTurnState>();
  private lastErrorByProfile = new Map<string, string>();

  getLastProfileError(profileId: string): string | undefined {
    return this.lastErrorByProfile.get(profileId);
  }

  override configureProfile(profile: AccountProfile): void {
    this.profiles.set(profile.id, profile);
  }

  override getSessionContinuityCapabilities(): SessionContinuityCapabilities {
    return { reuseWhileAlive: true, resumeAfterRestart: false };
  }

  override getAdapterCapabilities() {
    return {
      liveSteer: false,
      interactiveApproval: false,
      sessionResume: false,
      reuseWhileAlive: true,
      nativeAttachments: false,
    };
  }

  override isSessionAlive(sessionId: string): boolean {
    return this.activeTurns.has(sessionId) || this.activeSessions.has(sessionId);
  }

  private profileDir(profileId: string): string {
    const profile = this.profiles.get(profileId);
    const dir = profile?.configDir?.trim() || getRuntimeProfileDir(this.runtimeType, profileId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  saveProfileConnection(
    profileId: string,
    input: { endpointUrl?: string; apiPreset?: OpenAICompatiblePreset; apiKey?: string },
  ): StoredEndpointConfig {
    const profile = this.profiles.get(profileId);
    const preset = input.apiPreset && OPENAI_COMPATIBLE_PRESETS[input.apiPreset] ? input.apiPreset : 'custom';
    const profileFallbackUrl = !input.apiPreset || profile?.apiPreset === preset ? profile?.endpointUrl?.trim() : '';
    const rawUrl = input.endpointUrl?.trim() || profileFallbackUrl || OPENAI_COMPATIBLE_PRESETS[preset].defaultBaseUrl;
    const endpointUrl = normalizeOpenAIBaseUrl(rawUrl);
    const dir = this.profileDir(profileId);
    const endpointConfig: StoredEndpointConfig = { endpointUrl, apiPreset: preset };
    fs.writeFileSync(path.join(dir, 'endpoint.json'), JSON.stringify(endpointConfig, null, 2), { encoding: 'utf8', mode: 0o600 });
    if (typeof input.apiKey === 'string') {
      const trimmedKey = input.apiKey.trim();
      const secretPath = path.join(dir, 'secret.json');
      if (trimmedKey) {
        fs.writeFileSync(secretPath, JSON.stringify({ apiKey: trimmedKey }, null, 2), { encoding: 'utf8', mode: 0o600 });
      } else if (fs.existsSync(secretPath)) {
        fs.rmSync(secretPath, { force: true });
      }
    }
    return endpointConfig;
  }

  private resolveConnection(profileId?: string): { endpointUrl: string; apiPreset: OpenAICompatiblePreset; apiKey?: string } {
    const profile = profileId ? this.profiles.get(profileId) : undefined;
    let endpointUrl = profile?.endpointUrl?.trim() || '';
    let apiPreset: OpenAICompatiblePreset = profile?.apiPreset || 'custom';
    let apiKey: string | undefined;

    if (profileId) {
      const dir = profile?.configDir?.trim() || getRuntimeProfileDir(this.runtimeType, profileId);
      try {
        const endpointPath = path.join(dir, 'endpoint.json');
        if (fs.existsSync(endpointPath)) {
          const parsed = JSON.parse(fs.readFileSync(endpointPath, 'utf8')) as StoredEndpointConfig;
          if (!endpointUrl && parsed.endpointUrl) endpointUrl = parsed.endpointUrl;
          if (!profile?.apiPreset && parsed.apiPreset && OPENAI_COMPATIBLE_PRESETS[parsed.apiPreset]) apiPreset = parsed.apiPreset;
        }
      } catch {
        // Ignore corrupt endpoint file and fall back to profile metadata.
      }
      try {
        const secretPath = path.join(dir, 'secret.json');
        if (fs.existsSync(secretPath)) {
          const parsed = JSON.parse(fs.readFileSync(secretPath, 'utf8')) as StoredSecretConfig;
          if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) apiKey = parsed.apiKey.trim();
        }
      } catch {
        // Ignore unreadable secret file.
      }
    }

    if (!endpointUrl && apiPreset && OPENAI_COMPATIBLE_PRESETS[apiPreset]?.defaultBaseUrl) {
      endpointUrl = OPENAI_COMPATIBLE_PRESETS[apiPreset].defaultBaseUrl;
    }
    if (!endpointUrl) {
      throw new Error('OpenAI-compatible endpoint URL is not configured for this profile.');
    }
    return { endpointUrl: normalizeOpenAIBaseUrl(endpointUrl), apiPreset, apiKey };
  }

  private buildHeaders(apiKey?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return headers;
  }

  async discoverInstallation(_profileId?: string): Promise<InstallationStatus> {
    return {
      installed: true,
      path: 'builtin:openai-compatible-http',
      version: '1.0.0',
    };
  }

  async probeCapabilities(_profileId?: string): Promise<CapabilitySnapshot> {
    return {
      structuredEventStreaming: true,
      sessionResume: false,
      modelSelection: true,
      reasoningControl: true,
      toolCallEvents: true,
      interactiveApproval: false,
      usageInfo: true,
      cancellation: true,
      worktreeAwareness: false,
      headlessAuth: true,
      nativeSubAgent: false,
      readOnlyInspection: true,
      localEndpoint: true,
    };
  }

  async getAuthMethods(): Promise<AuthMethodDescriptor[]> {
    return [
      {
        id: 'local_endpoint',
        name: 'Local LLM Server (Ollama / LM Studio / vLLM / SGLang)',
        type: 'command',
        description: 'Connect to a local OpenAI-compatible inference server with zero cloud token cost.',
      },
      {
        id: 'api_key',
        name: 'Custom API Endpoint & Key',
        type: 'api_key',
        description: 'Connect any OpenAI-compatible API (OpenRouter, OpenAI, DeepSeek, Groq, or custom URL) using an API key.',
      },
    ];
  }

  async beginAuthentication(method = 'local_endpoint', options: Record<string, unknown> = {}): Promise<AuthInitiationResult> {
    const authId = crypto.randomUUID();
    const profileId = typeof options.profileId === 'string' && options.profileId.trim() ? options.profileId.trim() : authId;
    const apiPreset = (typeof options.apiPreset === 'string' && options.apiPreset in OPENAI_COMPATIBLE_PRESETS
      ? options.apiPreset
      : method === 'local_endpoint' ? 'ollama' : 'custom') as OpenAICompatiblePreset;
    const endpointUrl = typeof options.endpointUrl === 'string' ? options.endpointUrl : undefined;
    const rawSecret = options.apiKey ?? options.secret;
    const apiKey = typeof rawSecret === 'string' ? rawSecret : undefined;

    try {
      this.saveProfileConnection(profileId, { endpointUrl, apiPreset, apiKey });
      const models = await this.discoverModels(profileId);
      this.lastErrorByProfile.delete(profileId);
      const instructions = models.length === 0
        ? 'Connected to endpoint, but no models were returned by /models. Ensure a model is loaded.'
        : `Connected and discovered ${models.length} model${models.length === 1 ? '' : 's'}. Endpoint verified and ready.`;
      const result: AuthInitiationResult = {
        authId,
        method,
        status: 'completed',
        instructions,
      };
      this.authResults.set(authId, result);
      return result;
    } catch (error: unknown) {
      const message = formatOpenAICompatibleError(error);
      this.lastErrorByProfile.set(profileId, message);
      const result: AuthInitiationResult = {
        authId,
        method,
        status: 'failed',
        instructions: message,
      };
      this.authResults.set(authId, result);
      return result;
    }
  }

  async pollAuthentication(authId: string): Promise<AuthPollResult> {
    const stored = this.authResults.get(authId);
    if (!stored) return { authId, status: 'error', message: 'Unknown authentication attempt.' };
    const mappedStatus: AccountProfileStatus = stored.status === 'completed'
      ? 'connected'
      : stored.status === 'pending'
        ? 'login_required'
        : 'error';
    return { authId, status: mappedStatus, message: stored.instructions };
  }

  async verifyAuthentication(profileId?: string): Promise<AccountProfileStatus> {
    if (!profileId) return 'login_required';
    try {
      await this.discoverModels(profileId);
      this.lastErrorByProfile.delete(profileId);
      return 'connected';
    } catch (error: unknown) {
      this.lastErrorByProfile.set(profileId, formatOpenAICompatibleError(error));
      return 'error';
    }
  }

  async logout(profileId?: string): Promise<void> {
    if (!profileId) return;
    const dir = this.profiles.get(profileId)?.configDir?.trim() || getRuntimeProfileDir(this.runtimeType, profileId);
    const secretPath = path.join(dir, 'secret.json');
    if (fs.existsSync(secretPath)) fs.rmSync(secretPath, { force: true });
  }

  async discoverModels(profileId?: string): Promise<ModelDescriptor[]> {
    const { endpointUrl, apiPreset, apiKey } = this.resolveConnection(profileId);
    const isLocal = isLocalLoopbackUrl(endpointUrl);
    const headers = this.buildHeaders(apiKey);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);

    try {
      let rawModels: Array<{ id: string; context_length?: number; max_model_len?: number }> = [];
      const res = await fetch(`${endpointUrl}/models`, { method: 'GET', headers, signal: controller.signal });
      if (res.ok) {
        const body = await res.json() as any;
        const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
        rawModels = list
          .map((item: any) => ({
            id: typeof item?.id === 'string' ? item.id : typeof item?.name === 'string' ? item.name : '',
            context_length: typeof item?.context_length === 'number' ? item.context_length : undefined,
            max_model_len: typeof item?.max_model_len === 'number' ? item.max_model_len : undefined,
          }))
          .filter((item: { id: string }) => Boolean(item.id));
      } else if (apiPreset === 'ollama' || endpointUrl.includes(':11434')) {
        const origin = new URL(endpointUrl).origin;
        const ollamaRes = await fetch(`${origin}/api/tags`, { method: 'GET', signal: controller.signal });
        if (!ollamaRes.ok) throw new Error(`HTTP ${res.status} from ${endpointUrl}/models`);
        const ollamaBody = await ollamaRes.json() as any;
        const tags = Array.isArray(ollamaBody?.models) ? ollamaBody.models : [];
        rawModels = tags
          .map((item: any) => ({ id: typeof item?.name === 'string' ? item.name : typeof item?.model === 'string' ? item.model : '' }))
          .filter((item: { id: string }) => Boolean(item.id));
      } else {
        throw new Error(`HTTP ${res.status} from ${endpointUrl}/models`);
      }

      const profile = profileId ? this.profiles.get(profileId) : undefined;
      const resolvedProfileId = profileId || 'default';
      const now = new Date().toISOString();

      return rawModels.map((entry, index): ModelDescriptor => {
        const lower = entry.id.toLowerCase();
        const isReasoningModel = /(?:reason|think|r1|o1|o3|o4|qwen3|qwen4|qwq|deepseek-r)/i.test(lower);
        const supportedReasoning: CanonicalReasoning[] = isReasoningModel ? ['low', 'medium', 'high'] : ['none'];
        const hasVision = /(?:vl\b|vision|llava|pixtral|gpt-4o|gemini|claude|multimodal)/i.test(lower);
        return {
          catalogId: `${this.runtimeType}:${resolvedProfileId}:${entry.id}`,
          runtimeId: this.runtimeType,
          accountProfileId: resolvedProfileId,
          providerId: isLocal ? 'local' : 'openai',
          runtimeModelId: entry.id,
          displayName: entry.id,
          description: isLocal ? `Local endpoint (${OPENAI_COMPATIBLE_PRESETS[apiPreset].name})` : OPENAI_COMPATIBLE_PRESETS[apiPreset].name,
          supportedRoles: [...READ_ONLY_ROLES],
          supportedReasoning,
          defaultReasoning: isReasoningModel ? 'low' : 'none',
          inputModalities: hasVision ? ['text', 'image'] : ['text'],
          contextWindow: entry.context_length || entry.max_model_len,
          availability: 'available',
          source: 'discovered',
          routeLabel: `${OPENAI_COMPATIBLE_PRESETS[apiPreset].name}${profile?.profileName ? ` · ${profile.profileName}` : ''}`,
          isDefault: index === 0,
          discoveredAt: now,
          costTier: isLocal ? 'free_local' : 'cheap_api',
          supportsToolCalling: true,
        };
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  async discoverAccounts(): Promise<AccountProfile[]> {
    const candidates: Array<{ preset: OpenAICompatiblePreset; probeUrl: string; endpointUrl: string; label: string }> = [
      { preset: 'ollama', probeUrl: 'http://127.0.0.1:11434/api/tags', endpointUrl: 'http://127.0.0.1:11434/v1', label: 'Ollama (Local)' },
      { preset: 'lmstudio', probeUrl: 'http://127.0.0.1:1234/v1/models', endpointUrl: 'http://127.0.0.1:1234/v1', label: 'LM Studio (Local)' },
    ];
    const discovered: AccountProfile[] = [];
    const now = new Date().toISOString();

    await Promise.allSettled(
      candidates.map(async (candidate) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 600);
        try {
          const res = await fetch(candidate.probeUrl, { method: 'GET', signal: controller.signal });
          if (!res.ok) return;
          const id = `local-${candidate.preset}`;
          discovered.push({
            id,
            provider: 'local',
            runtimeType: this.runtimeType,
            profileName: candidate.label,
            authStatus: 'connected',
            configDir: getRuntimeProfileDir(this.runtimeType, id),
            supportedModels: [],
            usageScope: 'local',
            createdAt: now,
            updatedAt: now,
            allowedRoles: [...READ_ONLY_ROLES],
            schedulerAuto: true,
            endpointUrl: candidate.endpointUrl,
            apiPreset: candidate.preset,
            authMethod: 'local_endpoint',
            capabilitySnapshot: { streaming: true, toolCalling: true, readOnlyInspection: true, localEndpoint: true },
          });
        } catch {
          // Local server not running on this port.
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    return discovered;
  }

  async discoverUsage(_sessionId?: string): Promise<UsageSnapshot | null> {
    return null;
  }

  async startSession(request: StartSessionRequest): Promise<AgentSession> {
    return this.spawnAgent({
      taskId: crypto.randomUUID(),
      missionId: crypto.randomUUID(),
      prompt: request.systemPrompt || '',
      role: 'researcher',
      model: request.model,
      reasoningLevel: request.reasoningLevel,
      cwd: request.worktreePath || request.workspacePath,
      accessMode: 'read-only',
    });
  }

  async sendInput(sessionId: string, input: AgentInput): Promise<void> {
    const turn = this.activeTurns.get(sessionId);
    if (!turn) throw new Error(`Session ${sessionId} is not active.`);
    turn.messages.push({ role: 'user', content: input.content });
    await this.runCompletionLoop(sessionId, turn);
  }

  async *streamEvents(_sessionId: string): AsyncIterable<AgentEvent> {
    // Events are streamed through LocalEventBus.
  }

  async respondToApproval(_requestId: string, _decision: ApprovalDecision): Promise<void> {
    // Read-only adapter executes only contained read-only tools.
  }

  override async cancel(sessionId: string): Promise<void> {
    const turn = this.activeTurns.get(sessionId);
    if (turn) {
      turn.controller.abort();
      this.activeTurns.delete(sessionId);
    }
    await super.cancel(sessionId);
  }

  override async shutdown(): Promise<void> {
    for (const turn of this.activeTurns.values()) {
      turn.controller.abort();
    }
    this.activeTurns.clear();
    await super.shutdown();
  }

  async spawnAgent(options: SpawnAgentOptions): Promise<AgentSession> {
    const sessionId = options.sessionId || crypto.randomUUID();
    const { endpointUrl, apiKey } = this.resolveConnection(options.profileId);
    const model = (options.model || '').trim();
    if (!model) {
      throw new Error('Model ID is required for OpenAI-compatible runtime execution.');
    }

    const cwd = options.worktreePath || options.cwd;
    const staged = cwd && options.attachments?.length ? stageWorkspaceAttachments(cwd, options.attachments) : null;
    const effectivePrompt = staged ? appendStagedAttachmentsToPrompt(options.prompt, staged.staged) : options.prompt;

    const now = new Date().toISOString();
    const session: AgentSession = {
      id: sessionId,
      agentInstanceId: sessionId,
      runtimeSessionId: sessionId,
      startedAt: now,
      endedAt: null,
    };
    this.activeSessions.set(sessionId, session);
    this.clearSessionCancellation(sessionId);

    const systemParts = [
      'You are an AtrisAgent worker running over an OpenAI-compatible inference endpoint.',
      options.profileInstructions ? options.profileInstructions.trim() : '',
      cwd ? 'You have read-only workspace inspection tools (list_directory, read_file, search_files). Use them when you need real codebase evidence; never invent file contents.' : '',
    ].filter(Boolean);

    const messages: ChatMessage[] = [];
    if (systemParts.length) messages.push({ role: 'system', content: systemParts.join('\n\n') });
    messages.push({ role: 'user', content: effectivePrompt });

    const turn: ActiveTurnState = {
      controller: new AbortController(),
      messages,
      model,
      endpointUrl,
      apiKey,
      cwd,
      missionId: options.missionId,
      taskId: options.taskId,
      role: String(options.role || 'researcher'),
      reasoningLevel: options.reasoningLevel,
      toolsEnabled: Boolean(cwd && options.role !== 'orchestrator'),
    };
    this.activeTurns.set(sessionId, turn);

    this.emitEvent({
      id: crypto.randomUUID(),
      type: 'agent_started',
      missionId: options.missionId,
      agentInstanceId: sessionId,
      role: turn.role,
      model,
      timestamp: now,
    });

    void this.runCompletionLoop(sessionId, turn).finally(() => {
      staged?.cleanup();
      this.activeTurns.delete(sessionId);
      const active = this.activeSessions.get(sessionId);
      if (active && !active.endedAt) {
        active.endedAt = new Date().toISOString();
      }
      this.activeSessions.delete(sessionId);
    });

    return session;
  }

  private async runCompletionLoop(sessionId: string, turn: ActiveTurnState): Promise<void> {
    let finalText = '';

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        if (this.isSessionCancelled(sessionId)) return;

        const roundResult = await this.executeChatRequest(sessionId, turn);
        if (roundResult.text) finalText = roundResult.text;

        if (!roundResult.toolCalls.length || !turn.toolsEnabled || !turn.cwd) {
          this.emitEvent({
            id: crypto.randomUUID(),
            type: 'task_completed',
            missionId: turn.missionId,
            taskId: turn.taskId,
            agentInstanceId: sessionId,
            result: finalText.trim() || 'Completed.',
            timestamp: new Date().toISOString(),
          });
          return;
        }

        turn.messages.push({
          role: 'assistant',
          content: roundResult.text || null,
          tool_calls: roundResult.toolCalls,
        });

        for (const call of roundResult.toolCalls) {
          const startedAt = new Date().toISOString();
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = call.function.arguments ? JSON.parse(call.function.arguments) : {};
          } catch {
            parsedArgs = { raw: call.function.arguments };
          }
          this.emitEvent({
            id: crypto.randomUUID(),
            type: 'tool_call_started',
            missionId: turn.missionId,
            agentInstanceId: sessionId,
            toolName: call.function.name,
            args: parsedArgs,
            timestamp: startedAt,
          });
          const outcome = executeReadOnlyTool(turn.cwd, call.function.name, call.function.arguments);
          this.emitEvent({
            id: crypto.randomUUID(),
            type: 'tool_call_completed',
            missionId: turn.missionId,
            agentInstanceId: sessionId,
            toolName: call.function.name,
            result: outcome.output.slice(0, 4_000),
            success: outcome.ok,
            timestamp: new Date().toISOString(),
          });
          turn.messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: outcome.output,
          });
        }
      }

      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'task_completed',
        missionId: turn.missionId,
        taskId: turn.taskId,
        agentInstanceId: sessionId,
        result: finalText.trim() || 'Reached read-only inspection round cap.',
        timestamp: new Date().toISOString(),
      });
    } catch (error: any) {
      if (this.isSessionCancelled(sessionId) || error?.name === 'AbortError') return;
      const safeError = redactSecrets(error?.message || String(error));
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'task_failed',
        missionId: turn.missionId,
        taskId: turn.taskId,
        agentInstanceId: sessionId,
        error: safeError,
        timestamp: new Date().toISOString(),
      });
    }
  }

  private async executeChatRequest(
    sessionId: string,
    turn: ActiveTurnState,
  ): Promise<{
    text: string;
    toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  }> {
    const payload: Record<string, unknown> = {
      model: turn.model,
      messages: turn.messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (turn.toolsEnabled) {
      payload.tools = READ_ONLY_WORKSPACE_TOOLS;
      payload.tool_choice = 'auto';
    }
    if (turn.reasoningLevel && !['none', 'minimal'].includes(turn.reasoningLevel)) {
      payload.reasoning_effort = turn.reasoningLevel;
    }

    const res = await fetch(`${turn.endpointUrl}/chat/completions`, {
      method: 'POST',
      headers: this.buildHeaders(turn.apiKey),
      body: JSON.stringify(payload),
      signal: turn.controller.signal,
    });

    if (!res.ok) {
      const errorText = await res.text().catch(() => '');
      throw new Error(`OpenAI-compatible endpoint returned HTTP ${res.status}: ${redactSecrets(errorText.slice(0, 400))}`);
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      const json = await res.json() as any;
      this.recordProviderUsage(sessionId, json, { accumulate: true, messageId: json?.id });
      const msg = json?.choices?.[0]?.message || {};
      const text = typeof msg.content === 'string' ? msg.content : '';
      const reasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : typeof msg.reasoning === 'string' ? msg.reasoning : '';
      if (reasoning) {
        this.emitEvent({
          id: crypto.randomUUID(),
          type: 'agent_thought',
          missionId: turn.missionId,
          taskId: turn.taskId,
          agentInstanceId: sessionId,
          thought: reasoning,
          timestamp: new Date().toISOString(),
        });
      }
      if (text) {
        this.emitEvent({
          id: crypto.randomUUID(),
          type: 'text_delta',
          missionId: turn.missionId,
          agentInstanceId: sessionId,
          content: text,
          timestamp: new Date().toISOString(),
        });
      }
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      return { text, toolCalls };
    }

    const reader = res.body?.getReader();
    if (!reader) throw new Error('Streaming response body unavailable.');

    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';
    let thoughtBuffer = '';
    const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();

    const flushThought = () => {
      if (!thoughtBuffer) return;
      const thought = thoughtBuffer;
      thoughtBuffer = '';
      if (!thought.trim()) return;
      this.emitEvent({
        id: crypto.randomUUID(),
        type: 'agent_thought',
        missionId: turn.missionId,
        taskId: turn.taskId,
        agentInstanceId: sessionId,
        thought,
        timestamp: new Date().toISOString(),
      });
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf('\n');

          if (!line || !line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') {
            flushThought();
            continue;
          }

          let chunk: any;
          try {
            chunk = JSON.parse(data);
          } catch {
            continue;
          }

          if (chunk.usage) {
            this.recordProviderUsage(sessionId, chunk, { accumulate: true, messageId: chunk.id });
          }

          const delta = chunk.choices?.[0]?.delta;
          if (!delta) continue;

          const reasoningDelta = typeof delta.reasoning_content === 'string'
            ? delta.reasoning_content
            : typeof delta.reasoning === 'string'
              ? delta.reasoning
              : '';
          if (reasoningDelta) {
            thoughtBuffer += reasoningDelta;
            if (thoughtBuffer.length >= 240 || thoughtBuffer.includes('\n\n')) {
              flushThought();
            }
          }

          if (typeof delta.content === 'string' && delta.content) {
            flushThought();
            fullText += delta.content;
            this.emitEvent({
              id: crypto.randomUUID(),
              type: 'text_delta',
              missionId: turn.missionId,
              agentInstanceId: sessionId,
              content: delta.content,
              timestamp: new Date().toISOString(),
            });
          }

          if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
            flushThought();
            for (const tc of delta.tool_calls) {
              const idx = typeof tc.index === 'number' ? tc.index : 0;
              const current = toolCallMap.get(idx) || { id: tc.id || `call_${idx}`, name: '', arguments: '' };
              if (tc.id) current.id = tc.id;
              if (tc.function?.name) current.name += tc.function.name;
              if (tc.function?.arguments) current.arguments += tc.function.arguments;
              toolCallMap.set(idx, current);
            }
          }
        }
      }
    } finally {
      flushThought();
    }

    const toolCalls = [...toolCallMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => ({
        id: entry.id,
        type: 'function' as const,
        function: { name: entry.name, arguments: entry.arguments },
      }))
      .filter((tc) => Boolean(tc.function.name));

    return { text: fullText, toolCalls };
  }
}

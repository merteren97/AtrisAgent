import type { Application, Request, Response } from 'express';
import {
  isFullAccessConfirmationValid,
  isUnifiedPermissionMode,
  type FullAccessConfirmationScope,
  type RuntimeAdapterCapabilities,
  type RuntimeType,
  type UnifiedPermissionMode,
} from '@atris-agent-code/domain';
import { translatePermissionForRuntime, type PermissionTranslationCapabilities } from '@atris-agent-code/runtime-host';
import type { AuthenticatedRequest } from './auth';
import {
  scopedPermissionPreferenceKey,
  type ExecutionStore,
  type PermissionPreferenceRecord,
  type PermissionPreferenceScopeType,
} from './execution-store';
import { manualCoordination } from './manual-coordination';

const VALID_SCOPE_TYPES = new Set<PermissionPreferenceScopeType>([
  'workspace',
  'manual_agent',
  'mission',
  'thread',
]);

const VALID_RUNTIMES = new Set<RuntimeType>([
  'codex',
  'claude_code',
  'antigravity',
  'opencode',
  'openai_compatible',
]);

const VALID_CONFIRMATION_SCOPES = new Set<FullAccessConfirmationScope['scope']>([
  'manual',
  'orchestrator',
  'planning',
]);

export interface ResolvedPermissionScopeBinding {
  workspaceId?: string | null;
  sessionId?: string | null;
  runtimeType?: RuntimeType | null;
}

export interface PermissionRoutesDeps {
  executionStore: ExecutionStore;
  getRuntimeCapabilities?: () => Record<string, RuntimeAdapterCapabilities>;
  resolveScopeBinding?: (
    scopeType: PermissionPreferenceScopeType,
    scopeKey: string,
  ) => ResolvedPermissionScopeBinding | null;
  platform?: NodeJS.Platform;
}

function parseScopeKeyEntityId(
  scopeType: PermissionPreferenceScopeType,
  scopeKey: string,
): { workspaceId?: string; sessionId?: string } {
  const idx = scopeKey.indexOf(':');
  const rawId = idx >= 0 ? scopeKey.slice(idx + 1).trim() : '';
  if (!rawId) return {};
  if (scopeType === 'workspace') return { workspaceId: rawId };
  if (scopeType === 'manual_agent' || scopeType === 'mission' || scopeType === 'thread') {
    return { sessionId: rawId };
  }
  return {};
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function isRuntimeType(value: unknown): value is RuntimeType {
  return typeof value === 'string' && VALID_RUNTIMES.has(value as RuntimeType);
}

function isScopeType(value: unknown): value is PermissionPreferenceScopeType {
  return typeof value === 'string' && VALID_SCOPE_TYPES.has(value as PermissionPreferenceScopeType);
}

function isConfirmationScope(value: unknown): value is FullAccessConfirmationScope['scope'] {
  return typeof value === 'string' && VALID_CONFIRMATION_SCOPES.has(value as FullAccessConfirmationScope['scope']);
}

function inferScopeType(scopeKey: string, rawScopeType?: unknown): PermissionPreferenceScopeType {
  if (isScopeType(rawScopeType)) return rawScopeType;
  if (scopeKey.startsWith('mission:') || scopeKey.startsWith('orchestrator:')) return 'mission';
  if (scopeKey.startsWith('thread:')) return 'thread';
  if (scopeKey.startsWith('workspace:')) return 'workspace';
  return 'manual_agent';
}

function inferConfirmationScope(
  scopeType: PermissionPreferenceScopeType,
  rawScope?: unknown,
): FullAccessConfirmationScope['scope'] {
  if (isConfirmationScope(rawScope)) return rawScope;
  return scopeType === 'mission' ? 'orchestrator' : 'manual';
}

function resolveAuthenticatedUserId(req: Request): string | null {
  const authReq = req as AuthenticatedRequest & { atrisUser?: { id?: unknown } };
  const sessionUserId = optionalString(authReq.atrisAuth?.session?.user?.id);
  if (sessionUserId) return sessionUserId;
  const atrisUserId = optionalString(authReq.atrisUser?.id);
  if (atrisUserId) return atrisUserId;
  return null;
}

function toTranslationCapabilities(
  caps?: RuntimeAdapterCapabilities,
): PermissionTranslationCapabilities | undefined {
  if (!caps) return undefined;
  const extended = caps as RuntimeAdapterCapabilities & Partial<PermissionTranslationCapabilities>;
  return {
    interactiveApproval: caps.interactiveApproval,
    ...(typeof extended.reasoningControl === 'boolean' ? { reasoningControl: extended.reasoningControl } : {}),
    ...(typeof extended.nativeSubAgent === 'boolean' ? { nativeSubAgent: extended.nativeSubAgent } : {}),
    ...(typeof extended.supportsAutoMode === 'boolean' ? { supportsAutoMode: extended.supportsAutoMode } : {}),
    ...(typeof extended.supportsDangerouslySkipPermissions === 'boolean'
      ? { supportsDangerouslySkipPermissions: extended.supportsDangerouslySkipPermissions }
      : {}),
    ...(typeof extended.supportsApproveForMe === 'boolean' ? { supportsApproveForMe: extended.supportsApproveForMe } : {}),
    ...(typeof extended.supportsClaudeAutoMode === 'boolean'
      ? { supportsClaudeAutoMode: extended.supportsClaudeAutoMode }
      : {}),
  };
}

function parseBooleanQuery(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return undefined;
}

export function installPermissionRoutes(app: Application, deps: PermissionRoutesDeps): void {
  const { executionStore, getRuntimeCapabilities, resolveScopeBinding, platform } = deps;

  app.get('/api/permissions/preference', (req: Request, res: Response) => {
    const userId = resolveAuthenticatedUserId(req);
    if (!userId) {
      res.status(401).json({ error: 'Authentication is required to read permission preferences.' });
      return;
    }

    const scopeKey = optionalString(req.query.scopeKey);
    if (!scopeKey) {
      res.status(400).json({ error: 'scopeKey query parameter is required.' });
      return;
    }

    const workspaceId = scopeKey.startsWith('workspace:') ? scopeKey.slice('workspace:'.length) : undefined;
    if (workspaceId) {
      const preference = executionStore.getPermissionPreference('workspace-default:' + workspaceId, userId);
      if (preference?.workspaceId === workspaceId && preference.requestedMode !== 'full_access') {
        res.json({...preference, scopeKey, fullAccessConfirmation:null});
        return;
      }
    }
    const existing = executionStore.getPermissionPreference(scopeKey, userId);
    if (existing) {
      res.json({ ...existing, scopeKey });
      return;
    }

    const scopeType = inferScopeType(scopeKey, req.query.scopeType);
    const fallback: PermissionPreferenceRecord = {
      scopeKey,
      scopeType,
      workspaceId: optionalString(req.query.workspaceId) ?? null,
      sessionId: optionalString(req.query.sessionId) ?? null,
      runtimeType: optionalString(req.query.runtimeType) ?? null,
      requestedMode: 'supervised',
      fullAccessConfirmation: null,
      revision: 0,
      updatedAt: '',
    };
    res.json(fallback);
  });

  app.put('/api/permissions/preference', (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
      ? (req.body as Record<string, unknown>)
      : null;
    if (!body) {
      res.status(400).json({ error: 'Request body must be a JSON object.' });
      return;
    }

    const scopeKey = optionalString(body.scopeKey);
    if (scopeKey?.startsWith('workspace-default:')) {
      res.status(400).json({error:'Use a bound permission scope.'});
      return;
    }
    if (!scopeKey) {
      res.status(400).json({ error: 'scopeKey is required.' });
      return;
    }

    if (!isScopeType(body.scopeType)) {
      res.status(400).json({ error: 'scopeType must be one of workspace, manual_agent, mission, or thread.' });
      return;
    }

    if (!isUnifiedPermissionMode(body.requestedMode)) {
      res.status(400).json({ error: 'requestedMode must be read_only, supervised, auto_safe, or full_access.' });
      return;
    }

    if (body.runtimeType !== undefined && body.runtimeType !== null && !isRuntimeType(body.runtimeType)) {
      res.status(400).json({ error: 'Invalid runtimeType.' });
      return;
    }

    if (body.scope !== undefined && body.scope !== null && !isConfirmationScope(body.scope)) {
      res.status(400).json({ error: 'scope must be manual, orchestrator, or planning.' });
      return;
    }

    const scopeType = body.scopeType;
    const requestedMode: UnifiedPermissionMode = body.requestedMode;
    const userId = resolveAuthenticatedUserId(req);
    if (!userId && requestedMode !== 'full_access') {
      res.status(401).json({ error: 'Authentication is required to update permission preferences.' });
      return;
    }
    const existing = userId ? executionStore.getPermissionPreference(scopeKey, userId) : null;
    const nextRevision = (existing?.revision ?? 0) + 1;

    // P1-10: Derive authoritative workspaceId, sessionId, and runtimeType server-side from
    // the scope binding / scopeKey / persisted record instead of trusting matching client values.
    const serverBinding = resolveScopeBinding ? resolveScopeBinding(scopeType, scopeKey) : undefined;
    if (resolveScopeBinding && serverBinding === null) {
      res.status(404).json({ error: `Permission scope '${scopeKey}' could not be resolved on the server.` });
      return;
    }
    const keyEntity = parseScopeKeyEntityId(scopeType, scopeKey);

    const clientWorkspaceId = optionalString(body.workspaceId) ?? null;
    const clientSessionId = optionalString(body.sessionId) ?? null;
    const clientRuntime = isRuntimeType(body.runtimeType) ? body.runtimeType : null;

    const boundWorkspaceId = optionalString(serverBinding?.workspaceId)
      ?? keyEntity.workspaceId
      ?? existing?.workspaceId
      ?? null;
    const boundSessionId = optionalString(serverBinding?.sessionId)
      ?? keyEntity.sessionId
      ?? existing?.sessionId
      ?? null;
    const boundRuntime = (serverBinding?.runtimeType && isRuntimeType(serverBinding.runtimeType))
      ? serverBinding.runtimeType
      : (isRuntimeType(existing?.runtimeType) ? existing.runtimeType : null);

    if (boundWorkspaceId && clientWorkspaceId && clientWorkspaceId !== boundWorkspaceId) {
      res.status(400).json({ error: 'workspaceId does not match the server-resolved scope binding.' });
      return;
    }
    if (boundSessionId && clientSessionId && clientSessionId !== boundSessionId) {
      res.status(400).json({ error: 'sessionId does not match the server-resolved scope binding.' });
      return;
    }
    if (boundRuntime && clientRuntime && clientRuntime !== boundRuntime) {
      res.status(400).json({ error: 'runtimeType does not match the server-resolved scope binding.' });
      return;
    }

    const workspaceId = boundWorkspaceId ?? (resolveScopeBinding ? null : clientWorkspaceId);
    const sessionId = boundSessionId ?? (resolveScopeBinding ? null : clientSessionId);
    const rawRuntime = boundRuntime ?? (resolveScopeBinding && requestedMode === 'full_access' ? null : clientRuntime);
    const confirmationScope = inferConfirmationScope(scopeType, body.scope);

    let persistedConfirmation: FullAccessConfirmationScope | null = null;
    if (requestedMode === 'full_access') {
      if (!userId || !workspaceId || !sessionId || !rawRuntime) {
        res.status(400).json({
          error: 'full_access requires authenticated user identity, server-bound workspaceId, sessionId, runtimeType, and scoped confirmation.',
        });
        return;
      }

      const candidate = (body.fullAccessConfirmation && typeof body.fullAccessConfirmation === 'object'
        ? body.fullAccessConfirmation
        : null) as Partial<FullAccessConfirmationScope> | null;

      if (
        !isFullAccessConfirmationValid(candidate, {
          userId,
          workspaceId,
          sessionId,
          runtimeType: rawRuntime,
          policyRevision: nextRevision,
          scope: confirmationScope,
        })
      ) {
        res.status(400).json({
          error: 'Scoped full_access confirmation is missing or invalid for this user, workspace, session, runtime, revision, and scope.',
        });
        return;
      }
      persistedConfirmation = candidate;
    }

    const preference = executionStore.upsertPermissionPreference({
      scopeKey: scopedPermissionPreferenceKey(scopeKey, userId),
      userId,
      scopeType,
      workspaceId,
      sessionId,
      runtimeType: rawRuntime,
      requestedMode,
      fullAccessConfirmation: persistedConfirmation,
    });

    if (boundWorkspaceId && userId) executionStore.saveWorkspacePermission(boundWorkspaceId, userId, requestedMode);
    if (scopeType === 'manual_agent' && sessionId) {
      manualCoordination.updateAgentPolicyContext(sessionId, {
        ...(boundWorkspaceId ? { workspaceId: boundWorkspaceId } : {}),
        maxAccessMode: requestedMode === 'read_only' ? 'read-only' : 'workspace-write',
        permissionMode: requestedMode,
      });
    }
    const translationRuntime: RuntimeType = rawRuntime ?? 'openai_compatible';
    const capabilities = getRuntimeCapabilities?.()?.[translationRuntime];
    const accessMode = body.accessMode === 'read-only' || body.accessMode === 'workspace-write'
      ? body.accessMode
      : undefined;

    const translated = translatePermissionForRuntime({
      runtimeType: translationRuntime,
      transport: optionalString(body.transport),
      role: optionalString(body.role) ?? (scopeType === 'manual_agent' ? 'builder' : undefined),
      permissionMode: preference.requestedMode,
      accessMode,
      isolated: typeof body.isolated === 'boolean' ? body.isolated : undefined,
      userId: userId ?? undefined,
      workspaceId: preference.workspaceId ?? undefined,
      sessionId: preference.sessionId ?? undefined,
      policyRevision: preference.revision,
      scope: confirmationScope,
      fullAccessConfirmation: persistedConfirmation,
      platform,
      capabilities: toTranslationCapabilities(capabilities),
    });

    res.json({
      preference: { ...preference, scopeKey },
      effectivePolicy: translated.effectivePolicy,
      policyFingerprint: translated.policyFingerprint,
    });
  });

  app.get('/api/permissions/effective', (req: Request, res: Response) => {
    const rawRuntime = req.query.runtimeType;
    if (!isRuntimeType(rawRuntime)) {
      res.status(400).json({ error: 'Valid runtimeType query parameter is required.' });
      return;
    }

    const rawRequestedMode = req.query.requestedMode;
    if (rawRequestedMode !== undefined && !isUnifiedPermissionMode(rawRequestedMode)) {
      res.status(400).json({ error: 'Invalid requestedMode query parameter.' });
      return;
    }

    if (req.query.scope !== undefined && !isConfirmationScope(req.query.scope)) {
      res.status(400).json({ error: 'Invalid scope query parameter.' });
      return;
    }

    // Never trust client-supplied userId; always derive from authenticated session.
    const authenticatedUserId = resolveAuthenticatedUserId(req);
    const scopeKey = optionalString(req.query.scopeKey);
    const persisted = scopeKey && authenticatedUserId
      ? executionStore.getPermissionPreference(scopeKey, authenticatedUserId)
      : null;
    const workspaceId = optionalString(req.query.workspaceId) ?? persisted?.workspaceId ?? undefined;
    const sessionId = optionalString(req.query.sessionId) ?? persisted?.sessionId ?? undefined;
    const scope = isConfirmationScope(req.query.scope)
      ? req.query.scope
      : persisted
        ? inferConfirmationScope(persisted.scopeType)
        : undefined;
    const requestedMode: UnifiedPermissionMode = isUnifiedPermissionMode(rawRequestedMode)
      ? rawRequestedMode
      : persisted?.requestedMode ?? 'supervised';

    const capabilities = getRuntimeCapabilities?.()?.[rawRuntime];
    const accessMode = req.query.accessMode === 'read-only' || req.query.accessMode === 'workspace-write'
      ? req.query.accessMode
      : undefined;

    const translated = translatePermissionForRuntime({
      runtimeType: rawRuntime,
      transport: optionalString(req.query.transport),
      role: optionalString(req.query.role),
      permissionMode: requestedMode,
      accessMode,
      isolated: parseBooleanQuery(req.query.isolated),
      userId: authenticatedUserId ?? undefined,
      workspaceId,
      sessionId,
      policyRevision: persisted?.revision || 1,
      scope,
      fullAccessConfirmation: (persisted?.fullAccessConfirmation as FullAccessConfirmationScope | null | undefined) ?? undefined,
      platform,
      capabilities: toTranslationCapabilities(capabilities),
    });

    res.json({
      effectivePolicy: translated.effectivePolicy,
      policyFingerprint: translated.policyFingerprint,
    });
  });
}

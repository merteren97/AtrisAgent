import { AGENT_ROLES, type AgentRole } from './agent';

export type EffectiveAccessMode = 'read-only' | 'workspace-write';

function normalizeRoleString(role: unknown): string | undefined {
  if (typeof role !== 'string') return undefined;
  const normalized = role.trim().toLowerCase();
  return normalized || undefined;
}

/** Returns true only when `role` matches one of the fixed core security roles. */
export function isKnownAgentRole(role: unknown): role is AgentRole {
  const normalized = normalizeRoleString(role);
  return normalized !== undefined && (AGENT_ROLES as readonly string[]).includes(normalized);
}

/** Explicit positive grant: only `builder` allows workspace writes by default. */
export function roleAllowsWorkspaceWrite(role: unknown): boolean {
  return normalizeRoleString(role) === 'builder';
}

/** Unknown, missing, and non-builder roles fail closed to strict read-only mode. */
export function isStrictReadOnlyRole(role: unknown): boolean {
  return !roleAllowsWorkspaceWrite(role);
}

export type ResolveEffectiveAccessModeResult =
  | { allowed: true; accessMode: EffectiveAccessMode }
  | { allowed: false; reason: string; status: 403 };

/**
 * Enforces positive-grant role & parent ceiling rules for execution access mode.
 * `explicitWriteGrant` is reserved strictly for server-authorized exceptions
 * (such as `planning_only` document writing) and must never come from model args.
 */
export function resolveEffectiveAccessMode(input: {
  role: unknown;
  requestedAccessMode?: EffectiveAccessMode;
  parentMaxAccessMode?: EffectiveAccessMode;
  explicitWriteGrant?: boolean;
}): ResolveEffectiveAccessModeResult {
  const requested = input.requestedAccessMode;
  if (input.parentMaxAccessMode === 'read-only') {
    if (requested === 'workspace-write') {
      return {
        allowed: false,
        status: 403,
        reason: 'Cannot spawn a workspace-write subagent from a read-only parent session.',
      };
    }
    return { allowed: true, accessMode: 'read-only' };
  }

  const roleWriteCapable = roleAllowsWorkspaceWrite(input.role);
  const serverWriteGrant = input.explicitWriteGrant === true;
  if (!roleWriteCapable && !serverWriteGrant) {
    if (requested === 'workspace-write') {
      const roleLabel = normalizeRoleString(input.role) || 'unknown';
      return {
        allowed: false,
        status: 403,
        reason: `Role '${roleLabel}' is read-only and cannot be granted workspace-write access.`,
      };
    }
    return { allowed: true, accessMode: 'read-only' };
  }

  if (requested === 'read-only') {
    return { allowed: true, accessMode: 'read-only' };
  }
  return { allowed: true, accessMode: 'workspace-write' };
}

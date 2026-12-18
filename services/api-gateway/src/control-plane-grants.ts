import type { WorkerExchange } from './worker-exchange';
import { createHash, randomBytes } from 'crypto';
import type { AgentRole } from '@atris-agent-code/domain';

export interface PlanningScope {
  workspaceId: string;
  planId: string;
  mode: 'planning_only' | 'workspace_planning';
}

export interface ControlPlaneGrantContext {
  agentInstanceId: string;
  missionId: string;
  taskId: string;
  role: AgentRole | string;
  planningScope?: PlanningScope;
}

export interface ControlPlaneGrant extends ControlPlaneGrantContext {
  issuedAt: string;
  expiresAt: string;
}

export interface IssuedControlPlaneGrant {
  token: string;
  expiresAt: string;
}

interface StoredGrant extends ControlPlaneGrant {
  requestWindowStartedAt: number;
  requestsInWindow: number;
}

const DEFAULT_TTL_MS = 8 * 60 * 60 * 1000;
const REQUEST_WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 240;

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Ephemeral, session-scoped capability tokens for native CLI agents.
 *
 * Raw bearer tokens are never persisted and are never kept in this registry. The
 * server stores only their SHA-256 digest plus the identity that the token is
 * allowed to represent. Every control-plane call therefore gets its mission,
 * task, role and agent identity from the server-side grant rather than trusting
 * model-provided arguments.
 */
export class ControlPlaneGrantRegistry {
  private readonly grants = new Map<string, StoredGrant>();

  private readonly authorized = new WeakMap<ControlPlaneGrant,string>();
  private readonly channels = new Map<string,string>();
  constructor(private readonly exchange?: WorkerExchange) {}

  async ask(grant:ControlPlaneGrant,tool:string,args:Record<string,unknown>) {
    const key=this.authorized.get(grant);
    const stored=key && this.grants.get(key);
    if(!key || !stored || stored.planningScope || !this.exchange || Date.parse(stored.expiresAt)<=Date.now())
      throw Error('Worker session unavailable.');
    let channel=this.channels.get(key);
    if(!channel) {
      channel=this.exchange.open(stored.missionId,stored.agentInstanceId,String(stored.role),()=>{},stored.taskId,Date.parse(stored.expiresAt));
      this.channels.set(key,channel);
    }
    return this.exchange.call(channel,tool,args);
  }

  private discard(key:string) {
    const channel=this.channels.get(key);
    if(channel) this.exchange?.close(channel);
    this.channels.delete(key);
    this.grants.delete(key);
  }

  issue(context: ControlPlaneGrantContext, ttlMs = DEFAULT_TTL_MS): IssuedControlPlaneGrant {
    this.pruneExpired();
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const expiresAtMs = now + Math.max(60_000, ttlMs);
    this.grants.set(digest(token), {
      ...context,
      ...(context.planningScope ? { planningScope: { ...context.planningScope } } : {}),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      requestWindowStartedAt: now,
      requestsInWindow: 0,
    });
    return { token, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  authorize(authorizationHeader?: string): ControlPlaneGrant | null {
    if (typeof authorizationHeader !== 'string') return null;
    const trimmed = authorizationHeader.trim();
    if (trimmed.length <= 7 || trimmed.slice(0, 6).toLowerCase() !== 'bearer' || !/\s/.test(trimmed[6])) {
      return null;
    }
    const rawToken = trimmed.slice(7).trim();
    if (!rawToken) return null;

    const key = digest(rawToken);
    const grant = this.grants.get(key);
    if (!grant) return null;

    const now = Date.now();
    if (Date.parse(grant.expiresAt) <= now) {
      this.discard(key);
      return null;
    }

    if (now - grant.requestWindowStartedAt >= REQUEST_WINDOW_MS) {
      grant.requestWindowStartedAt = now;
      grant.requestsInWindow = 0;
    }
    grant.requestsInWindow += 1;
    if (grant.requestsInWindow > MAX_REQUESTS_PER_WINDOW) {
      throw new Error('Control-plane rate limit exceeded for this agent session.');
    }

    const identity:ControlPlaneGrant = {
      agentInstanceId: grant.agentInstanceId,
      missionId: grant.missionId,
      taskId: grant.taskId,
      role: grant.role,
      ...(grant.planningScope ? { planningScope: { ...grant.planningScope } } : {}),
      issuedAt: grant.issuedAt,
      expiresAt: grant.expiresAt,
    };
    this.authorized.set(identity,key);
    return identity;
  }

  revokeAgent(agentInstanceId: string): void {
    for (const [key, grant] of this.grants.entries()) {
      if (grant.agentInstanceId === agentInstanceId) this.discard(key);
    }
  }

  revokeMission(missionId: string): void {
    for (const [key, grant] of this.grants.entries()) {
      if (grant.missionId === missionId) this.discard(key);
    }
  }

  clear(): void {
    for(const key of this.grants.keys()) this.discard(key);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [key, grant] of this.grants.entries()) {
      if (Date.parse(grant.expiresAt) <= now) this.discard(key);
    }
  }
}

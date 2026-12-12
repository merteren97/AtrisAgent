import { randomUUID } from 'node:crypto';
import type { AgentProfileRoutePolicy, AgentRole, AgentSession } from '@atris-agent-code/domain';
import type { LocalEventBus } from '@atris-agent-code/event-bus';
import { redactSensitiveString } from '@atris-agent-code/event-bus';
import type { TaskCompleted, TaskFailed } from '@atris-agent-code/event-schema';

export interface ExternalWorkerRequest {
  linkId: string;
  workspaceId: string;
  missionId: string;
  taskId: string;
  agentInstanceId: string;
  attemptId: string;
  runId?: string;
  profileId: string;
  role: AgentRole;
  title: string;
  description: string;
  prompt: string;
  cwd: string;
  signal: AbortSignal;
}
export type ExternalWorkerDispatch = (request: ExternalWorkerRequest) => Promise<string>;

export function externalWorkerLink(
  bindings: Record<string, string> | undefined,
  role: AgentRole,
  profileId: string,
  policy?: AgentProfileRoutePolicy,
): string | undefined {
  if (!bindings || !['builder', 'reviewer', 'researcher', 'qa'].includes(role)) return undefined;
  const key = Object.hasOwn(bindings, 'profile:' + profileId) ? 'profile:' + profileId : role;
  if (!Object.hasOwn(bindings, key)) return undefined;
  const id = bindings[key];
  if (typeof id !== 'string' || !id.trim() || id.length > 128) throw new Error('Invalid external MCP worker binding.');
  // External connections do not identify an installed CLI, a model or a local account.
  if (policy?.allowedRuntimeTypes || policy?.allowedAccountProfileIds || policy?.allowedCatalogIds || policy?.allowedModelCatalogIds) {
    throw new Error('This profile restricts dispatch to specific runtimes, accounts or models. External MCP is unavailable.');
  }
  return id;
}

// One adapter per attempt. Never install this in the provider catalog or auto scheduler.
export class ExternalWorker {
  readonly id = 'external_mcp';
  readonly name = 'External MCP';
  private readonly controller = new AbortController();
  private readonly sessionId: string;

  constructor(private dispatch: ExternalWorkerDispatch, private events: LocalEventBus, agentInstanceId?: string) {
    this.sessionId = agentInstanceId || randomUUID();
  }

  async probeCapabilities(_profileId?: string) {
    return { interactiveApproval: true, worktreeAwareness: true, structuredEventStreaming: true, cancellation: true };
  }
  getAdapterCapabilities() { return { interactiveApproval: true }; }
  async spawnAgent(): Promise<AgentSession> {
    return {
      id: this.sessionId, agentInstanceId: this.sessionId, runtimeSessionId: this.sessionId,
      startedAt: new Date().toISOString(), endedAt: null,
    };
  }
  async cancel(_sessionId: string) { this.controller.abort(); }
  // Called only after the attempt is marked running and the host owns its slot.
  async run(input: Omit<ExternalWorkerRequest, 'signal'>) {
    const { signal } = this.controller;
    if (signal.aborted) return;
    let outcome: {result: string} | {error: string};
    try {
      const result = await this.dispatch({ ...input, signal });
      if (typeof result !== 'string' || !result.trim() || result.length > 128_000) throw new Error('Invalid external worker result.');
      outcome = { result: redactSensitiveString(result) };
    } catch (error) {
      outcome = { error: redactSensitiveString(error instanceof Error ? error.message : 'External MCP worker failed.').slice(0, 2000) };
    }
    if (!signal.aborted) this.finish(input, outcome);
  }

  private finish(input: Omit<ExternalWorkerRequest,'signal'>, outcome: {result:string} | {error:string}) {
    const common = {
      id: randomUUID(), missionId: input.missionId, taskId: input.taskId, attemptId: input.attemptId,
      agentInstanceId: input.agentInstanceId, agentProfileId: input.profileId, runId: input.runId,
      timestamp: new Date().toISOString(),
    };
    const terminal: TaskCompleted | TaskFailed = 'result' in outcome
      ? { ...common, type: 'task_completed', result: outcome.result }
      : { ...common, type: 'task_failed', error: outcome.error };
    this.events.emit(terminal);
  }
}

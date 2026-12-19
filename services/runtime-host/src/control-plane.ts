import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AgentRole } from '@atris-agent-code/domain';
import type { SpawnAgentOptions } from './adapters/base-adapter';

export const ATRIS_MCP_SERVER_NAME = 'atris';
export const ATRIS_PLANNING_MCP_SERVER_NAME = 'atris_workspace';
export const ATRIS_MCP_ALLOWED_TOOLS = [
  'agent_get_context',
  'agent_list',
  'agent_spawn',
  'agent_send_message',
  'agent_read_messages',
  'agent_ask','agent_clarify','agent_report_blocker','agent_request_input','agent_escalate','agent_wait_answer',
  'agent_questions',
  'agent_answer',
  'agent_await',
  'agent_request_review',
  'agent_handoff',
  'agent_report_progress',
  'agent_attach_context',
  'workspace_get_rules',
  'agent_list_models',
  'agent_steer',
  'agent_stop',
  'task_revise',
  'plan_mutate',
  'artifact_list',
  'artifact_read',
  'task_get_changed_files',
  'task_get_diff',
] as const;
export const ATRIS_PLANNING_MCP_ALLOWED_TOOLS = [
  'plan_read',
  'plan_patch',
  'board_read',
  'board_edit',
  'plan_history_list',
  'plan_repair',
  'workspace_get_rules',
] as const;

export interface RuntimePlanningScope {
  workspaceId: string;
  planId: string;
  mode: 'planning_only' | 'workspace_planning';
}

export interface RuntimeControlPlaneGrantContext {
  agentInstanceId: string;
  missionId: string;
  taskId: string;
  role: AgentRole | string;
  planningScope?: RuntimePlanningScope;
}

export interface RuntimeControlPlaneBridgeConfig {
  endpoint: string;
  bridgeScriptPath: string;
  /** Optional local sidecar token; delivered only to the bridge child environment. */
  runtimeToken?: string;
  issueGrant: (context: RuntimeControlPlaneGrantContext) => { token: string; expiresAt: string };
  revokeAgent?: (agentInstanceId: string) => void;
}

export interface PreparedControlPlaneSession {
  endpoint: string;
  bridgeScriptPath: string;
  token: string;
  expiresAt: string;
  workerOnly?: boolean;
  planningCoordinator?: boolean;
  serverName: typeof ATRIS_MCP_SERVER_NAME | typeof ATRIS_PLANNING_MCP_SERVER_NAME;
  planningScope?: RuntimePlanningScope;
  runtimeToken?: string;
}

let bridgeConfig: RuntimeControlPlaneBridgeConfig | undefined;

const TEMP_DIRECTORY_RETRY_LIMIT = 8;
const TEMP_DIRECTORY_RETRY_DELAY_MS = 50;

type RemoveDirectory = (directory: string) => void;

function isRetryableRemoveError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'ENOTEMPTY' || code === 'EMFILE' || code === 'ENFILE';
}

/**
 * Windows can keep a CLI working directory or MCP config open briefly after
 * the child process emits `close`. Cleanup must not turn that normal teardown
 * race into an uncaught exception that takes down the gateway.
 */
export function removeTemporaryDirectory(
  directory: string,
  removeDirectory: RemoveDirectory = (target) => {
    fs.rmSync(target, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: TEMP_DIRECTORY_RETRY_DELAY_MS,
    });
  },
): void {
  let retries = 0;
  const attempt = () => {
    try {
      removeDirectory(directory);
      return;
    } catch (error) {
      if (!isRetryableRemoveError(error) || retries >= TEMP_DIRECTORY_RETRY_LIMIT) {
        console.warn(`[RuntimeHost] Temporary directory cleanup deferred or abandoned for ${directory}: ${String(error)}`);
        return;
      }
      const delay = Math.min(1000, TEMP_DIRECTORY_RETRY_DELAY_MS * 2 ** retries);
      retries += 1;
      const timer = setTimeout(attempt, delay);
      timer.unref?.();
    }
  };

  // The first attempt is synchronous so callers that clean up before spawning
  // observe the usual semantics; only a Windows lock is deferred.
  attempt();
}

export function configureRuntimeControlPlaneBridge(config?: RuntimeControlPlaneBridgeConfig): void {
  bridgeConfig = config;
}

export function prepareControlPlaneSession(options: SpawnAgentOptions, agentInstanceId: string): PreparedControlPlaneSession | undefined {
  if (options.planningCoordinator && options.planningScope && bridgeConfig) {
    return {
      planningCoordinator: true, planningScope: options.planningScope,
      endpoint: bridgeConfig.endpoint, bridgeScriptPath: bridgeConfig.bridgeScriptPath,
      token: options.planningCoordinator(), runtimeToken: bridgeConfig.runtimeToken,
      serverName: ATRIS_PLANNING_MCP_SERVER_NAME, expiresAt: new Date(Date.now()+8*3600000).toISOString(),
    };
  }
  if (options.workerChannel) {
    if (!bridgeConfig) return undefined;
    return {
      workerOnly:true, endpoint:bridgeConfig.endpoint, bridgeScriptPath:bridgeConfig.bridgeScriptPath,
      token:options.workerChannel(), runtimeToken:bridgeConfig.runtimeToken,
      serverName:ATRIS_MCP_SERVER_NAME, expiresAt:new Date(Date.now()+3600000).toISOString(),
    };
  }
  // Supervisor decision/synthesis turns deliberately run outside the mission task
  // control plane unless an explicit planningScope is attached. This prevents a
  // synthetic Orchestrator decision session from receiving worker-spawn tools.
  if (!options.planningScope && options.enableCoordinationMcp === false) return undefined;
  if (!bridgeConfig) return undefined;
  const planningScope = options.planningScope ? { ...options.planningScope } : undefined;
  const grant = bridgeConfig.issueGrant({
    agentInstanceId,
    missionId: options.missionId,
    taskId: options.taskId,
    role: options.role || 'builder',
    ...(planningScope ? { planningScope } : {}),
  });
  return {
    endpoint: bridgeConfig.endpoint,
    bridgeScriptPath: bridgeConfig.bridgeScriptPath,
    token: grant.token,
    expiresAt: grant.expiresAt,
    serverName: planningScope ? ATRIS_PLANNING_MCP_SERVER_NAME : ATRIS_MCP_SERVER_NAME,
    ...(planningScope ? { planningScope } : {}),
    runtimeToken: bridgeConfig.runtimeToken,
  };
}

export function revokeControlPlaneAgent(agentInstanceId: string): void {
  bridgeConfig?.revokeAgent?.(agentInstanceId);
}

export function controlPlaneEnv(session?: PreparedControlPlaneSession): NodeJS.ProcessEnv {
  if (!session) return {};
  const environment: NodeJS.ProcessEnv = {
    ...(session.planningCoordinator ? { ATRIS_MANUAL_COORDINATION: '1' } : {}),
    ATRIS_CONTROL_PLANE_URL: session.endpoint,
    ATRIS_CONTROL_PLANE_TOKEN: session.token,
  };
  if (session.runtimeToken) environment.ATRIS_RUNTIME_TOKEN = session.runtimeToken;
  return environment;
}

export function appendControlPlaneInstructions(
  prompt: string,
  session: PreparedControlPlaneSession | undefined,
  workspacePath: string,
): string {
  if (!session) return prompt;
  prompt += '\nUse at most two concurrent reads. Prefer narrow line ranges, reuse unchanged results and avoid rereading the task file. On recovery verify prior writes, Git operations, commands and worker launches before proceeding. Do not repeat operations with unknown outcomes.';
  if (session.workerOnly) return prompt + '\nUse agent_ask for clarification, agent_request_input for coordinator decisions, and agent_wait_answer until resolved. Do not finish a blocked task while waiting. Use agent_send_message to coordinator or an active teammate for updates. Answers do not grant permissions.';
  if (session.planningScope) {
    return [
      prompt,
      `AtrisAgent planning control plane is available through the MCP server named \`${session.serverName}\`.`,
      'Use `plan_read`, `plan_patch`, `board_read`, `board_edit`, `plan_history_list`, and `plan_repair` for atomic plan/board updates instead of emitting large `atris-plan-update` fenced JSON blocks or writing `board.json` directly.',
      ...(session.planningCoordinator ? [
        'You coordinate a persistent planning team. Check agent_list and agent_questions before reporting status. Prefer managed agent_spawn with agent_list_models for visible workers. Use agent_await, agent_result and agent_read_messages to verify results. Resolve worker questions with agent_answer and only use agent_escalate when the user must decide.',
      ] : []),
      'Atris binds your workspace, plan, and role server-side. Never attempt to override or impersonate those fields.',
      `Your assigned workspace is: ${workspacePath}`,
    ].join('\n\n');
  }
  return [
    prompt,
    `AtrisAgent coordination control plane is available through the MCP server named \`${session.serverName}\`.`,
    'Use Atris MCP tools for delegation and agent-to-agent coordination instead of simulating sub-agents in prose or shell processes.',
    'Call agent_get_context before non-trivial delegation. Use agent_spawn only when a bounded specialist would materially help; avoid unnecessary fan-out.',
    'As coordinator check agent_questions and resolve questions with agent_answer. Use agent_escalate only if the user must decide. Use agent_send_message/agent_handoff for coordination and agent_await for short synchronization. Use agent_request_review when independent review is valuable.',
    'Atris binds your mission, task, role, and agent identity server-side. Never attempt to override or impersonate those fields.',
    `Your assigned task workspace is: ${workspacePath}`,
  ].join('\n\n');
}

const planningTeamTools = [
  ...ATRIS_PLANNING_MCP_ALLOWED_TOOLS,
  'workspace_tree','workspace_read_files','workspace_list_files','workspace_search','workspace_read_file',
  'workspace_read_range','workspace_file_info','workspace_write_file','workspace_apply_patch',
  'workspace_git_diff','workspace_git','workspace_run_command',
  'asset_list','asset_read','asset_import','plan_validate','plan_list','plan_create',
  'planning_handoff','mission_start','mission_status',
  'agent_list_models','agent_list','agent_status','agent_result','agent_questions','agent_answer','agent_escalate','agent_await','agent_read_messages','agent_stop','agent_send_message','agent_spawn','workspace_get_state','workspace_read_messages','workspace_join','workspace_claim_paths','workspace_release_paths','workspace_send_message'];
const workerTools=['agent_ask','agent_clarify','agent_request_input','agent_report_blocker','agent_wait_answer','agent_list','agent_send_message','agent_read_messages'];

/** Codex accepts MCP servers through normal `-c key=value` config overrides. */
export function codexControlPlaneArgs(session?: PreparedControlPlaneSession): string[] {
  if (!session) return [];
  const serverName = session.serverName || ATRIS_MCP_SERVER_NAME;
  const approvedTools: readonly string[] = session.workerOnly ? workerTools : session.planningCoordinator ? planningTeamTools : session.planningScope
    ? ATRIS_PLANNING_MCP_ALLOWED_TOOLS
    : ATRIS_MCP_ALLOWED_TOOLS;
  const toolApprovalArgs = approvedTools.flatMap((tool) => [
    '-c',
    `mcp_servers.${serverName}.tools.${tool}.approval_mode="approve"`,
  ]);
  return [
    '-c', `mcp_servers.${serverName}.command=${JSON.stringify(process.execPath)}`,
    '-c', `mcp_servers.${serverName}.args=${JSON.stringify([session.bridgeScriptPath])}`,
    // Codex filters the MCP child's environment independently of its own.
    // Forward names only: bearer tokens must never appear in argv/config.
    '-c', `mcp_servers.${serverName}.env_vars=${JSON.stringify(Object.keys(controlPlaneEnv(session)))}`,
    '-c', `mcp_servers.${serverName}.startup_timeout_sec=30`,
    ...toolApprovalArgs,
  ];
}

export function createClaudeMcpConfig(session?: PreparedControlPlaneSession): { path?: string; cleanup: () => void } {
  if (!session) return { cleanup: () => undefined };
  const serverName = session.serverName || ATRIS_MCP_SERVER_NAME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-claude-mcp-'));
  const configPath = path.join(dir, 'mcp.json');
  fs.writeFileSync(configPath, JSON.stringify({
    mcpServers: {
      [serverName]: {
        command: process.execPath,
        args: [session.bridgeScriptPath],
      },
    },
  }, null, 2), 'utf8');
  let cleaned = false;
  return {
    path: configPath,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      removeTemporaryDirectory(dir);
    },
  };
}

export function claudeAllowedMcpTools(session?: Pick<PreparedControlPlaneSession, 'serverName' | 'planningScope' | 'workerOnly' | 'planningCoordinator'>): string[] {
  if (session?.workerOnly) return workerTools.map(tool=>'mcp__'+session.serverName+'__'+tool);
  if (session?.planningScope) {
    const serverName = session.serverName || ATRIS_PLANNING_MCP_SERVER_NAME;
    return (session.planningCoordinator ? planningTeamTools : ATRIS_PLANNING_MCP_ALLOWED_TOOLS).map((tool) => `mcp__${serverName}__${tool}`);
  }
  const serverName = session?.serverName || ATRIS_MCP_SERVER_NAME;
  const readOnlyGithub = ['get_me','get_file_contents','search_repositories','search_code','search_issues','search_pull_requests','list_issues','issue_read','list_pull_requests','pull_request_read','list_branches','list_commits','get_commit','get_label','list_tags','get_tag','list_releases','get_latest_release','get_release_by_tag'];
  return [...ATRIS_MCP_ALLOWED_TOOLS.map((tool) => `mcp__${serverName}__${tool}`), ...readOnlyGithub.map(tool => `mcp__${serverName}__github__${tool}`)];
}

export function opencodeControlPlaneConfig(session: PreparedControlPlaneSession | undefined, version?: string): string | undefined {
  if (!session) return undefined;
  const serverName = session.serverName || ATRIS_MCP_SERVER_NAME;
  const command = [process.execPath, session.bridgeScriptPath];
  const permission: Record<string, string> = {
    'atris_*': 'allow',
    [`${serverName}_*`]: 'allow',
  };
  const major = Number(String(version || '').match(/(\d+)/)?.[1] || 1);
  if (major >= 2) {
    return JSON.stringify({
      mcp: {
        servers: {
          [serverName]: {
            type: 'local',
            command,
            disabled: false,
            codemode: false,
          },
        },
      },
      permission,
    });
  }
  return JSON.stringify({
    mcp: {
      [serverName]: {
        type: 'local',
        command,
        enabled: true,
      },
    },
    permission,
  });
}

export function createAntigravityMcpOverlay(
  session: PreparedControlPlaneSession | undefined,
  agentInstanceId: string,
  workspacePath: string,
): { cwd: string; extraArgs: string[]; cleanup: () => void } | undefined {
  if (!session) return undefined;
  const serverName = session.serverName || ATRIS_MCP_SERVER_NAME;
  const uniqueOverlayId = `${agentInstanceId}-${crypto.randomUUID().slice(0, 8)}`;
  const root = path.join(os.tmpdir(), 'AtrisAgent', 'antigravity-control-plane', uniqueOverlayId);
  const agentsDir = path.join(root, '.agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      [serverName]: {
        command: process.execPath,
        args: [session.bridgeScriptPath],
      },
    },
  }, null, 2), 'utf8');
  let cleaned = false;
  return {
    cwd: root,
    extraArgs: ['--add-dir', workspacePath],
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      removeTemporaryDirectory(root);
    },
  };
}

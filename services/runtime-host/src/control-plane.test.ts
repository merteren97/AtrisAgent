import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { fileURLToPath } from 'node:url';
import {
  ATRIS_MCP_ALLOWED_TOOLS,
  appendControlPlaneInstructions,
  claudeAllowedMcpTools,
  codexControlPlaneArgs,
  configureRuntimeControlPlaneBridge,
  controlPlaneEnv,
  createAntigravityMcpOverlay,
  createClaudeMcpConfig,
  opencodeControlPlaneConfig,
  prepareControlPlaneSession,
  removeTemporaryDirectory,
} from './control-plane';

async function runTests() {
  console.log('--- Starting Runtime Control Plane Injection Tests ---');
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`[PASS] ${message}`);
      passed += 1;
    } else {
      console.error(`[FAIL] ${message}`);
      failed += 1;
    }
  }

  const secretToken = 'super-secret-session-token';
  const runtimeToken = 'runtime-sidecar-secret';
  configureRuntimeControlPlaneBridge({
    endpoint: 'http://127.0.0.1:3001',
    bridgeScriptPath: path.join(process.cwd(), 'services', 'coordination-mcp', 'src', 'control-plane-bridge.mjs'),
    runtimeToken,
    issueGrant: () => ({ token: secretToken, expiresAt: new Date(Date.now() + 60_000).toISOString() }),
  });

  const options: any = {
    sessionId: 'agent-123',
    taskId: 'task-123',
    missionId: 'mission-123',
    prompt: 'Implement the bounded task.',
    role: 'orchestrator',
    cwd: process.cwd(),
  };
  const session = prepareControlPlaneSession(options, options.sessionId)!;
  assert(session.token === secretToken && session.serverName === 'atris' && session.runtimeToken === runtimeToken, 'Runtime grant and sidecar token are attached to the exact Atris agent session');

  const codexArgs = codexControlPlaneArgs(session);
  assert(ATRIS_MCP_ALLOWED_TOOLS.length === 28 && ATRIS_MCP_ALLOWED_TOOLS.includes('agent_questions') && ATRIS_MCP_ALLOWED_TOOLS.includes('agent_answer'), 'Full control plane includes question tools');
  const restricted=prepareControlPlaneSession({...options,enableCoordinationMcp:false,workerChannel:()=> 'aw.fixture'},'worker')!;
  const workerArgs=codexControlPlaneArgs(restricted).join(' ');
  assert(restricted.workerOnly===true && workerArgs.includes('agent_ask') && !workerArgs.includes('agent_spawn') && !workerArgs.includes('aw.fixture'),'Worker channel is restricted and not exposed on argv');
  assert(
    ['agent_list_models', 'agent_steer', 'agent_stop', 'task_revise', 'plan_mutate', 'artifact_list', 'artifact_read', 'task_get_changed_files', 'task_get_diff']
      .every((tool) => (ATRIS_MCP_ALLOWED_TOOLS as readonly string[]).includes(tool)),
    'ATRIS_MCP_ALLOWED_TOOLS includes the Phase 1 control-plane inspection and steering tools',
  );
  assert(codexArgs.some((value) => value.includes('mcp_servers.atris.command')), 'Codex receives an Atris MCP server through normal config overrides');
  assert(
    codexArgs.includes('mcp_servers.atris.tools.task_get_diff.approval_mode="approve"')
      && codexArgs.includes('mcp_servers.atris.tools.agent_spawn.approval_mode="approve"'),
    'Codex config pre-approves Atris control-plane MCP tools under approval_policy="never"',
  );
  assert(!codexArgs.join(' ').includes(secretToken), 'Codex command-line arguments never contain the control-plane token');
  assert(!codexArgs.join(' ').includes(runtimeToken), 'Codex arguments never contain the runtime token');
  assert(codexArgs.includes('mcp_servers.atris.env_vars=["ATRIS_CONTROL_PLANE_URL","ATRIS_CONTROL_PLANE_TOKEN","ATRIS_RUNTIME_TOKEN"]'), 'Codex explicitly forwards required environment names to the filtered MCP child');
  assert(codexControlPlaneArgs({ ...session, runtimeToken: undefined }).includes('mcp_servers.atris.env_vars=["ATRIS_CONTROL_PLANE_URL","ATRIS_CONTROL_PLANE_TOKEN"]'), 'Optional runtime token is not forwarded when absent');
  assert(controlPlaneEnv(session).ATRIS_CONTROL_PLANE_TOKEN === secretToken, 'Control-plane token is delivered through process environment only');
  assert(controlPlaneEnv(session).ATRIS_RUNTIME_TOKEN === runtimeToken, 'Sidecar runtime token is delivered through process environment only');
  assert(
    Object.keys(controlPlaneEnv(session)).sort().join(',') === 'ATRIS_CONTROL_PLANE_TOKEN,ATRIS_CONTROL_PLANE_URL,ATRIS_RUNTIME_TOKEN',
    'Parent environment contains only the required control-plane and runtime token keys',
  );

  // Exercise the real bridge with the environment names configured for Codex,
  // not the unrestricted parent environment. Initialization needs no server.
  const forwardedNames = JSON.parse(codexArgs.find((arg) => arg.startsWith('mcp_servers.atris.env_vars='))!.split('=')[1]) as string[];
  const environment = controlPlaneEnv(session);
  const bridge = spawn(process.execPath, [fileURLToPath(new URL('../../coordination-mcp/src/control-plane-bridge.mjs', import.meta.url))], {
    env: Object.fromEntries(forwardedNames.map((name) => [name, environment[name]])),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    const initialized = await new Promise<boolean>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('MCP initialize timed out')), 25_000);
      let buffer = '';
      (bridge as ChildProcess).on('error', (error: Error) => { clearTimeout(timeout); reject(error); });
      (bridge as ChildProcess).on('exit', (code: number | null) => { clearTimeout(timeout); reject(new Error(`MCP bridge exited before initialize: ${code}`)); });
      bridge.stdout.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          try {
            const response = JSON.parse(line);
            if (response.id === 1) { clearTimeout(timeout); resolve(Boolean(response.result?.serverInfo?.name === 'atris-control-plane')); }
          } catch { /* await complete protocol response */ }
        }
      });
      bridge.stderr.resume();
      bridge.stdin.on('error', (error) => { clearTimeout(timeout); reject(error); });
      bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'runtime-regression', version: '1' } } })}\n`);
    });
    assert(initialized, 'Real Atris MCP bridge initializes with the explicitly forwarded Codex environment');
  } finally {
    bridge.stdin?.destroy();
    bridge.stdout?.destroy();
    bridge.stderr?.destroy();
    bridge.kill();
  }

  const claudeConfig = createClaudeMcpConfig(session);
  try {
    const text = fs.readFileSync(claudeConfig.path!, 'utf8');
    assert(text.includes('mcpServers') && text.includes('control-plane-bridge.mjs'), 'Claude gets a session-local MCP config file');
    assert(!text.includes(secretToken), 'Claude MCP config does not persist the session bearer token');
    assert(claudeAllowedMcpTools().includes('mcp__atris__agent_spawn'), 'Claude explicitly allowlists Atris delegation tools');
    assert(claudeAllowedMcpTools().includes('mcp__atris__github__list_issues'), 'Claude can invoke the read-only GitHub tools');
    assert(!claudeAllowedMcpTools().includes('mcp__atris__github__delete_repository'), 'Claude does not bypass policy for GitHub write tools');
  } finally {
    claudeConfig.cleanup();
  }

  const openCodeV1 = JSON.parse(opencodeControlPlaneConfig(session, '1.2.3')!);
  const openCodeV2 = JSON.parse(opencodeControlPlaneConfig(session, '2.0.0')!);
  assert(Boolean(openCodeV1.mcp?.atris?.command), 'OpenCode stable config receives a local Atris MCP server');
  assert(Boolean(openCodeV2.mcp?.servers?.atris?.command), 'OpenCode v2 config receives the v2 local MCP server shape');
  assert(openCodeV1.permission?.['atris_*'] === 'allow' && openCodeV2.permission?.['atris_*'] === 'allow', 'OpenCode configs auto-allow atris_* MCP tools');
  assert(!JSON.stringify(openCodeV1).includes(secretToken) && !JSON.stringify(openCodeV2).includes(secretToken), 'OpenCode inline config never contains the bearer token');

  const overlay = createAntigravityMcpOverlay(session, options.sessionId, process.cwd())!;
  try {
    const text = fs.readFileSync(path.join(overlay.cwd, '.agents', 'mcp_config.json'), 'utf8');
    assert(text.includes('mcpServers') && text.includes('control-plane-bridge.mjs'), 'Antigravity receives Atris MCP through an isolated .agents overlay');
    assert(!text.includes(secretToken), 'Antigravity overlay does not persist the session bearer token');
    assert(overlay.extraArgs[0] === '--add-dir' && overlay.extraArgs[1] === process.cwd(), 'Antigravity overlay exposes only the real assigned task workspace');
  } finally {
    overlay.cleanup();
    overlay.cleanup();
  }
  assert(!fs.existsSync(overlay.cwd), 'Antigravity overlay cleanup is idempotent');

  {
    let attempts = 0;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('temporary-directory retry test timed out')), 5_000);
      removeTemporaryDirectory(path.join(os.tmpdir(), 'atris-ebusy-regression'), () => {
        attempts += 1;
        if (attempts < 3) {
          const error = Object.assign(new Error('directory is still in use'), { code: 'EBUSY' });
          throw error;
        }
        clearTimeout(timeout);
        resolve();
      });
    });
    assert(attempts === 3, 'Windows EBUSY cleanup retries without escaping the teardown callback');
  }

  const prompt = appendControlPlaneInstructions(options.prompt, session, process.cwd());
  assert(prompt.includes('agent_spawn') && prompt.includes('Never attempt to override or impersonate'), 'Native agents receive explicit control-plane usage and identity-boundary guidance');

  {
    let issuedPlanningScope: unknown;
    configureRuntimeControlPlaneBridge({
      endpoint: 'http://127.0.0.1:3001',
      bridgeScriptPath: path.join(process.cwd(), 'services', 'coordination-mcp', 'src', 'control-plane-bridge.mjs'),
      runtimeToken,
      issueGrant: (ctx) => {
        issuedPlanningScope = ctx.planningScope;
        return { token: secretToken, expiresAt: new Date(Date.now() + 60_000).toISOString() };
      },
    });
    const planningSession = prepareControlPlaneSession({
      ...options,
      enableCoordinationMcp: false,
      planningScope: { workspaceId: 'ws-1', planId: 'plan-1', mode: 'planning_only' },
    }, 'planning-agent-1')!;
    assert(Boolean(planningSession) && planningSession.serverName === 'atris_workspace', 'Planning scope prepares an atris_workspace MCP session even when enableCoordinationMcp is false');
    assert((issuedPlanningScope as any)?.planId === 'plan-1' && (issuedPlanningScope as any)?.mode === 'planning_only', 'Planning scope is forwarded to the server-side grant issuer');
    const team = prepareControlPlaneSession({...options,planningScope:planningSession.planningScope,planningCoordinator:()=>secretToken},'team')!;
    assert(controlPlaneEnv(team).ATRIS_MANUAL_COORDINATION==='1' && controlPlaneEnv(team).ATRIS_CONTROL_PLANE_TOKEN===secretToken,'Managed Planning uses the shared coordination bridge');
    assert(claudeAllowedMcpTools(team).includes('mcp__atris_workspace__agent_spawn') && codexControlPlaneArgs(team).some(a=>a.includes('agent_spawn')),'Planning coordinator discovers delegation tools');
    const codexPlanningArgs = codexControlPlaneArgs(planningSession);
    assert(codexPlanningArgs.some((arg) => arg.includes('mcp_servers.atris_workspace.command')), 'Codex uses atris_workspace server name for planning sessions');
    assert(codexPlanningArgs.includes('mcp_servers.atris_workspace.tools.plan_patch.approval_mode="approve"'), 'Codex pre-approves planning MCP tools under atris_workspace');
    const planningClaude = createClaudeMcpConfig(planningSession);
    try {
      const text = fs.readFileSync(planningClaude.path!, 'utf8');
      assert(text.includes('"atris_workspace"'), 'Claude MCP config uses atris_workspace server name for planning sessions');
    } finally {
      planningClaude.cleanup();
    }
    const allowed = claudeAllowedMcpTools(planningSession);
    assert(allowed.includes('mcp__atris_workspace__plan_patch') && allowed.includes('mcp__atris_workspace__board_edit'), 'Claude allowlists planning MCP tools under atris_workspace');
    assert(!allowed.some((t) => t.includes('agent_spawn')), 'Claude planning allowlist excludes agent_spawn');
    const ocPlanning = JSON.parse(opencodeControlPlaneConfig(planningSession, '2.0.0')!);
    assert(Boolean(ocPlanning.mcp?.servers?.atris_workspace?.command), 'OpenCode v2 config uses atris_workspace for planning sessions');
    assert(ocPlanning.permission?.['atris_workspace_*'] === 'allow' && ocPlanning.permission?.['atris_*'] === 'allow', 'OpenCode planning config auto-allows atris_workspace_* MCP tools');
    const agOverlay = createAntigravityMcpOverlay(planningSession, 'planning-agent-1', process.cwd())!;
    try {
      const text = fs.readFileSync(path.join(agOverlay.cwd, '.agents', 'mcp_config.json'), 'utf8');
      assert(text.includes('"atris_workspace"'), 'Antigravity overlay uses atris_workspace for planning sessions');
    } finally {
      agOverlay.cleanup();
    }
    const planningPrompt = appendControlPlaneInstructions('Plan this feature.', planningSession, process.cwd());
    assert(planningPrompt.includes('atris_workspace') && planningPrompt.includes('plan_patch') && !planningPrompt.includes('agent_spawn'), 'Planning instructions reference atris_workspace tools instead of agent_spawn');
  }

  configureRuntimeControlPlaneBridge(undefined);

  console.log(`\nRuntime Control Plane Test Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests().catch((error) => {
  console.error('Runtime control plane test execution error:', error);
  process.exit(1);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '@atris-agent-code/database';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import { OrchestratorV2 } from '@atris-agent-code/orchestration-core';
import { CoordinationMCP } from './coordination';
import { resolveControlPlaneBridgeScriptPath } from './index';
import { ResourceLeaseManager } from './resource-lease-manager';

async function runTests() {
  console.log('--- Starting Coordination MCP & Resource Lease Tests ---');
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`[PASS] ${message}`);
      passed++;
    } else {
      console.error(`[FAIL] ${message}`);
      failed++;
    }
  }

  const configuredBridgePath = path.join(os.tmpdir(), 'atris-runtime', 'control-plane-bridge.mjs');
  assert(
    resolveControlPlaneBridgeScriptPath({ ATRIS_CONTROL_PLANE_BRIDGE_PATH: configuredBridgePath }) === path.resolve(configuredBridgePath),
    'packaged control-plane bridge path is taken from ATRIS_CONTROL_PLANE_BRIDGE_PATH',
  );
  assert(
    resolveControlPlaneBridgeScriptPath({}, import.meta.url).endsWith(path.join('services', 'coordination-mcp', 'src', 'control-plane-bridge.mjs')),
    'control-plane bridge path falls back to the source resource when no packaged override is set',
  );
  const bridgeSource = fs.readFileSync(path.join(process.cwd(), 'src', 'control-plane-bridge.mjs'), 'utf8');
  assert(bridgeSource.includes("'X-Atris-Runtime-Token'"), 'control-plane bridge forwards the runtime token through an HTTP header');
  assert(!bridgeSource.includes('ATRIS_RUNTIME_TOKEN`'), 'control-plane bridge never appends the runtime token to a URL');
  assert(bridgeSource.includes("hostname !== '127.0.0.1'"), 'control-plane bridge rejects DNS aliases and accepts only the packaged literal loopback origin');

  // Test 1: ResourceLeaseManager Locking & Conflict Prevention
  {
    const leaseManager = new ResourceLeaseManager();
    const resA = await leaseManager.reserveLease('db_migration', 'agent-builder-1', 'main_db', 60);
    assert(typeof resA.leaseId === 'string', 'Agent A successfully reserves db_migration lease');

    let conflictCaught = false;
    try {
      await leaseManager.reserveLease('db_migration', 'agent-builder-2', 'main_db', 60);
    } catch (err: any) {
      conflictCaught = err.message.includes('locked by agent "agent-builder-1"');
    }
    assert(conflictCaught, 'Agent B blocked from locking db_migration while Agent A holds lease');

    const hbRes = await leaseManager.heartbeatLease(resA.leaseId, 120);
    assert(typeof hbRes.expiresAt === 'string', 'Agent A extends lease TTL via heartbeat');
    await leaseManager.releaseLease(resA.leaseId);

    const resB = await leaseManager.reserveLease('db_migration', 'agent-builder-2', 'main_db', 60);
    assert(typeof resB.leaseId === 'string', 'Agent B can reserve db_migration lease after Agent A releases');
  }

  // Test 1b: SQLite is the authority shared by separate manager instances.
  {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE missions (id TEXT PRIMARY KEY);
      CREATE TABLE resource_leases (
        id TEXT PRIMARY KEY, resource_type TEXT NOT NULL, resource_id TEXT NOT NULL,
        held_by_agent_id TEXT NOT NULL, expires_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL,
        status TEXT DEFAULT 'active', metadata TEXT
      );
      CREATE UNIQUE INDEX idx_resource_leases_active_resource
        ON resource_leases(resource_type, resource_id) WHERE status = 'active';
      CREATE TABLE agent_instances (
        id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, role TEXT NOT NULL,
        profile_id TEXT,
        agent_profile_id TEXT,
        model_profile_id TEXT DEFAULT '', model_catalog_id TEXT, reasoning_level TEXT, provider_session_id TEXT, access_mode TEXT,
        account_profile_id TEXT DEFAULT '', runtime_adapter_id TEXT DEFAULT '',
        session_id TEXT, status TEXT DEFAULT 'idle', task_id TEXT, parent_agent_id TEXT,
        display_name TEXT, specialty TEXT, spawn_reason TEXT, status_message TEXT, progress INTEGER,
        workspace_mode TEXT, started_at TEXT, completed_at TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE agent_messages (
        id TEXT PRIMARY KEY, mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        from_agent_id TEXT NOT NULL, to_agent_id TEXT NOT NULL, content TEXT NOT NULL,
        created_at TEXT NOT NULL, read_at TEXT, kind TEXT NOT NULL DEFAULT 'message', reply_to_message_id TEXT,
        task_id TEXT, delivery_mode TEXT, status TEXT NOT NULL DEFAULT 'delivered'
      );
    `);
    sqlite.prepare('INSERT INTO missions (id) VALUES (?)').run('durable-mission');
    const db = drizzle(sqlite, { schema }) as any;
    const managerA = new ResourceLeaseManager();
    const managerB = new ResourceLeaseManager();
    const sharedLease = await managerA.reserveLease('workspace', 'agent-a', 'main', 60, undefined, db);
    assert(typeof sharedLease.leaseId === 'string', 'SQLite-backed manager persists the lease claim');

    let crossProcessConflict = false;
    try {
      await managerB.reserveLease('workspace', 'agent-b', 'main', 60, undefined, db);
    } catch (error: any) {
      crossProcessConflict = String(error?.message).includes('locked by agent "agent-a"');
    }
    assert(crossProcessConflict, 'a separate manager cannot claim an active SQLite lease');

    const resumed = await managerB.heartbeatLease(sharedLease.leaseId, 120, db);
    assert(resumed.expiresAt > new Date().toISOString(), 'heartbeat resolves the lease from SQLite after a manager restart');

    sqlite.prepare("UPDATE resource_leases SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(sharedLease.leaseId);
    const replacement = await managerB.reserveLease('workspace', 'agent-b', 'main', 60, undefined, db);
    assert(replacement.leaseId !== sharedLease.leaseId, 'expired SQLite leases are reclaimed without invalidating live leases');

    const durableBus = new LocalEventBus();
    const firstCoordination = new CoordinationMCP({ db, eventBus: durableBus, workspacePath: os.tmpdir() });
    durableBus.emit({
      id: crypto.randomUUID(), type: 'agent_spawned', missionId: 'durable-mission',
      agentInstanceId: 'durable-agent', parentAgentId: null, role: 'researcher',
      agentProfileId: 'durable-researcher',
      displayName: 'Durable Researcher', specialty: 'Recovery', spawnReason: 'Verify restart state',
      taskId: null, model: 'research-model', workspaceMode: 'read_only', timestamp: new Date().toISOString(),
    } as any);
    await firstCoordination.sendAgentMessage({
      missionId: 'durable-mission', fromAgentId: 'durable-agent', toAgentId: 'durable-agent',
      content: 'Persist this handoff.', kind: 'handoff', taskId: 'durable-task', deliveryMode: 'live_steer',
    });
    const restartedCoordination = new CoordinationMCP({ db, workspacePath: os.tmpdir() });
    assert(restartedCoordination.listAgents('durable-mission')[0]?.displayName === 'Durable Researcher'
      && restartedCoordination.listAgents('durable-mission')[0]?.agentProfileId === 'durable-researcher'
      && restartedCoordination.listAgents('durable-mission')[0]?.profileId === 'durable-researcher', 'agent registry and named profile survive a CoordinationMCP restart');
    const persistedAgent = sqlite.prepare('SELECT profile_id, agent_profile_id FROM agent_instances WHERE id = ?').get('durable-agent') as { profile_id: string; agent_profile_id: string };
    assert(persistedAgent.profile_id === 'durable-researcher' && persistedAgent.agent_profile_id === 'durable-researcher', 'CoordinationMCP persists both canonical and compatibility profile identity columns');
    const restartedMsg = restartedCoordination.readAgentMessages('durable-agent', true, false)[0];
    assert(restartedMsg?.kind === 'handoff' && restartedMsg?.taskId === 'durable-task' && restartedMsg?.deliveryMode === 'live_steer', 'agent mailbox and v30 delivery metadata survive a CoordinationMCP restart');
    sqlite.close();
  }

  // Test 2: CoordinationMCP current task contract + Runtime V2 agent operations
  {
    const tasks: any[] = [{
      id: 't-100',
      missionId: 'm-100',
      title: 'Implement production hardening',
      description: 'Harden the production runtime',
      status: 'ready',
      assignedAgentId: null,
      assignedRole: 'builder',
      worktreeId: '/virtual/worktree/t-100',
      priority: 'high',
      requiredCapabilities: [],
      dependsOn: [],
    }];

    const workspaceManager: any = {
      async getTask(taskId: string) { return tasks.find((task) => task.id === taskId) || null; },
      async updateTask(taskId: string, updates: Record<string, unknown>) {
        const task = tasks.find((item) => item.id === taskId);
        if (!task) throw new Error('Task not found');
        Object.assign(task, updates);
        return task;
      },
      async createTask(input: Record<string, any>) {
        const task = {
          id: input.id || `t-${tasks.length + 100}`,
          missionId: input.missionId,
          planId: input.planId || '',
          title: input.title,
          description: input.description || '',
          status: input.status || 'planned',
          assignedAgentId: input.assignedAgentId || null,
          assignedRole: input.assignedRole || null,
          worktreeId: input.worktreeId || null,
          priority: input.priority || 'medium',
          requiredCapabilities: input.requiredCapabilities || [],
          dependsOn: input.dependsOn || [],
          parentTaskId: input.parentTaskId ?? null,
          accessMode: input.accessMode ?? null,
          taskBriefJson: input.taskBriefJson ?? null,
          revisionOfTaskId: input.revisionOfTaskId ?? null,
        };
        tasks.push(task);
        return task;
      },
      async listTasks(missionId: string) { return tasks.filter((task) => task.missionId === missionId); },
      async reserveAgentCapacity() {},
      async getMission(missionId: string) {
        return missionId === 'm-100'
          ? { id: missionId, workspaceId: 'w-100', planId: 'plan-m100', title: 'Production hardening', status: 'running', executionMode: 'balanced' }
          : null;
      },
      async getWorkspace(workspaceId: string) {
        return workspaceId === 'w-100'
          ? { id: workspaceId, path: path.join(os.tmpdir(), 'atris-registered-workspace') }
          : null;
      },
      getWorktreeManager() {
        return {
          async getChangedFiles(worktreePath: string) {
            return worktreePath === '/virtual/worktree/t-100'
              ? [
                  { path: 'src/index.ts', status: 'modified' },
                  { path: 'src/recovery.ts', status: 'added' },
                ]
              : [];
          },
        };
      },
    };

    const eventBus = new LocalEventBus();
    const terminalEvents: any[] = [];
    const spawnedEvents: any[] = [];
    const createdEvents: any[] = [];
    eventBus.on('task_completed', (event) => { terminalEvents.push(event); });
    eventBus.on('task_failed', (event) => { terminalEvents.push(event); });
    eventBus.on('agent_spawned', (event) => { spawnedEvents.push(event); });
    eventBus.on('task_created', (event) => { createdEvents.push(event); });
    const coordination = new CoordinationMCP({ workspacePath: path.join(os.tmpdir(), 'atris-packaged-runtime-data'), workspaceManager, eventBus });

    const ctx = await coordination.getWorkspaceContext(undefined, 'm-100');
    assert(ctx.workspacePath === path.join(os.tmpdir(), 'atris-registered-workspace'), 'getWorkspaceContext resolves the persisted mission workspace instead of the packaged runtime cwd');
    const taskContext = await coordination.getWorkspaceContext(undefined, 'm-100', 't-100');
    assert(taskContext.workspacePath === '/virtual/worktree/t-100', 'agent task context resolves the mission task worktree when one is registered');

    const claimRes = await coordination.claimTask('t-100', 'builder-agent-1', 'builder');
    assert(claimRes.success === true && claimRes.taskId === 't-100', 'claimTask marks task active');
    assert(tasks[0].assignedAgentId === 'builder-agent-1' && tasks[0].status === 'running', 'claimTask persists assignee and running state');

    await coordination.reportProgress('t-100', 'Compiling TypeScript bundle', 50);

    await coordination.submitResult('t-100', 'Implementation complete');
    assert(tasks[0].status === 'running', 'submitResult leaves successful terminal-state persistence to the orchestrator');
    assert(terminalEvents[0]?.type === 'task_completed' && terminalEvents[0]?.result === 'Implementation complete', 'submitResult publishes the successful result for orchestration');

    await coordination.submitResult('t-100', 'Build failed', undefined, undefined, 'failed');
    assert(tasks[0].status === 'running', 'submitResult leaves failed terminal-state persistence to the orchestrator');
    assert(terminalEvents[1]?.type === 'task_failed' && terminalEvents[1]?.error === 'Build failed', 'submitResult publishes failed results without pre-rejecting the task');

    const changed = await coordination.getChangedFiles('t-100');
    assert(changed.worktreePath === '/virtual/worktree/t-100', 'getChangedFiles stays scoped to the task worktree');
    assert(changed.files.length === 2 && changed.files[1].path === 'src/recovery.ts', 'getChangedFiles returns WorktreeManager results');

    const spawned = await coordination.spawnAgent({
      missionId: 'm-100',
      parentAgentId: 'builder-agent-1',
      role: 'researcher',
      agentProfileId: 'research-specialist',
      instruction: 'Inspect authentication boundaries and summarize relevant files.',
      displayName: 'Auth Scout',
      specialty: 'Authentication research',
      spawnReason: 'The builder needs isolated read-only evidence before changing auth code.',
      workspaceMode: 'read_only',
      dependsOn: ['t-100'],
      parentTaskId: 't-100',
      accessMode: 'read-only',
      modelCatalogId: 'codex:acc-1:gpt-5.2-codex',
      reasoningLevel: 'medium',
      taskBrief: {
        objective: 'Inspect authentication boundaries',
        role: 'researcher',
        deliverables: ['Boundary report'],
      },
    });
    assert(spawned.status === 'scheduled' && Boolean(spawned.agentInstanceId), 'spawnAgent creates a scheduled durable child agent');
    const createdSpawnTask = tasks.find((t) => t.id === spawned.taskId);
    assert(
      createdSpawnTask?.planId === 'plan-m100'
        && Array.isArray(createdSpawnTask?.dependsOn) && createdSpawnTask.dependsOn[0] === 't-100'
        && createdSpawnTask?.parentTaskId === 't-100'
        && createdSpawnTask?.accessMode === 'read-only'
        && createdSpawnTask?.taskBriefJson?.objective === 'Inspect authentication boundaries',
      'spawnAgent propagates mission planId, dependsOn, parentTaskId, accessMode, and taskBriefJson onto created task',
    );
    assert(
      spawnedEvents.at(-1)?.runtimeType === 'codex'
        && spawnedEvents.at(-1)?.modelCatalogId === 'codex:acc-1:gpt-5.2-codex'
        && spawnedEvents.at(-1)?.reasoningLevel === 'medium'
        && spawnedEvents.at(-1)?.accessMode === 'read-only'
        && createdEvents.at(-1)?.planId === 'plan-m100'
        && createdEvents.at(-1)?.dependsOn?.[0] === 't-100'
        && createdEvents.at(-1)?.parentTaskId === 't-100'
        && createdEvents.at(-1)?.accessMode === 'read-only',
      'spawnAgent emits planId/dependsOn/parentTaskId/accessMode on task_created and runtime/model metadata on agent_spawned',
    );
    assert(coordination.listAgents('m-100').some((agent) => agent.id === spawned.agentInstanceId && agent.parentAgentId === 'builder-agent-1' && agent.agentProfileId === 'research-specialist'), 'spawnAgent preserves parent/child lineage and named profile');
    assert(spawnedEvents.at(-1)?.agentProfileId === 'research-specialist' && createdEvents.at(-1)?.agentProfileId === 'research-specialist', 'spawnAgent carries canonical named profile identity through lifecycle events');

    // Active child limit counts ONLY active children (not completed/cancelled) and allows 6 active for orchestrator
    eventBus.emit({
      id: crypto.randomUUID(),
      type: 'agent_started',
      missionId: 'm-100',
      agentInstanceId: 'orch-parent-1',
      role: 'orchestrator',
      model: 'orch-model',
      timestamp: new Date().toISOString(),
    });
    const orchChildren: string[] = [];
    for (let i = 0; i < 6; i++) {
      const child = await coordination.spawnAgent({
        missionId: 'm-100',
        parentAgentId: 'orch-parent-1',
        role: 'researcher',
        instruction: `Active orchestrator child ${i}`,
        spawnReason: 'Parallel research wave',
      });
      orchChildren.push(child.agentInstanceId);
    }
    let seventhBlocked = false;
    try {
      await coordination.spawnAgent({
        missionId: 'm-100',
        parentAgentId: 'orch-parent-1',
        role: 'researcher',
        instruction: 'Seventh active child should be blocked',
        spawnReason: 'Over active limit',
      });
    } catch (error: any) {
      seventhBlocked = /active child limit reached \(6\)/i.test(error?.message || '');
    }
    assert(seventhBlocked, 'orchestrator parent enforces 6 active child limit');
    eventBus.emit({
      id: crypto.randomUUID(),
      type: 'agent_completed',
      missionId: 'm-100',
      agentInstanceId: orchChildren[0],
      summary: 'Wave 1 done',
      timestamp: new Date().toISOString(),
    });
    const replacementChild = await coordination.spawnAgent({
      missionId: 'm-100',
      parentAgentId: 'orch-parent-1',
      role: 'researcher',
      instruction: 'Follow-up child after first completed',
      spawnReason: 'Completed children should not count against active cap',
    });
    assert(Boolean(replacementChild.agentInstanceId), 'completed children release active child capacity for subsequent spawns');

    const message = await coordination.sendAgentMessage({
      missionId: 'm-100',
      fromAgentId: 'builder-agent-1',
      toAgentId: spawned.agentInstanceId,
      content: 'Focus on session refresh and middleware ownership.',
      kind: 'handoff',
    });
    assert(message.kind === 'handoff', 'sendAgentMessage preserves message kind');
    const unread = coordination.readAgentMessages(spawned.agentInstanceId, true, false);
    assert(unread.length === 1 && unread[0].content.includes('session refresh'), 'agent mailbox exposes unread provider-independent messages');
    const read = coordination.readAgentMessages(spawned.agentInstanceId, true, true);
    assert(Boolean(read[0].readAt), 'agent mailbox can mark messages read');
    assert(coordination.readAgentMessages(spawned.agentInstanceId, true, false).length === 0, 'read messages no longer appear in unread mailbox');

    const apprId = await coordination.requestApproval('m-100', 'command_execution', 'Execute database migration script');
    assert(typeof apprId === 'string' && apprId.length > 20, 'requestApproval generates a durable-compatible unique ID');

    const artRes = await coordination.publishArtifact('m-100', 'review_pack.json', 'review_pack', '{"summary":"ok"}');
    assert(typeof artRes.artifactId === 'string' && artRes.artifactId.length > 20, 'publishArtifact generates a unique artifact ID');

    const rules = await coordination.getWorkspaceRules();
    assert(Array.isArray(rules.commandPrefixAllowlist), 'getWorkspaceRules returns command allowlist');
    assert((rules.agentLimits as any)?.maxDepth === 2, 'getWorkspaceRules exposes sub-agent safety limits');
  }

  // task_submit_result publishes the transition intent; V2 owns the terminal
  // write so its completion handler can release DAG dependents exactly once.
  {
    const now = new Date().toISOString();
    const mission: any = {
      id: 'mission-submit-result', workspaceId: 'workspace-submit-result', planId: 'plan-submit-result',
      title: 'Submit result', description: '', status: 'running', executionMode: 'balanced',
      teamTemplateId: null, automationPolicy: null, activeRunId: null, createdAt: now, updatedAt: now, completedAt: null,
    };
    const tasks = new Map<string, any>([
      ['research', {
        id: 'research', missionId: mission.id, planId: mission.planId, title: 'Research', description: '', status: 'running',
        priority: 'medium', assignedAgentId: 'agent-research', assignedRole: 'researcher', requiredCapabilities: [],
        dependsOn: [], worktreeId: null, createdAt: now, updatedAt: now, completedAt: null,
      }],
      ['builder', {
        id: 'builder', missionId: mission.id, planId: mission.planId, title: 'Build', description: '', status: 'planned',
        priority: 'medium', assignedAgentId: null, assignedRole: 'builder', requiredCapabilities: [],
        dependsOn: ['research'], worktreeId: null, createdAt: now, updatedAt: now, completedAt: null,
      }],
    ]);
    const manager: any = {
      async getMission(id: string) { return id === mission.id ? mission : null; },
      async updateMission(_id: string, updates: Record<string, unknown>) { Object.assign(mission, updates); return mission; },
      async getTask(id: string) { return tasks.get(id) || null; },
      async listTasks(id: string) { return [...tasks.values()].filter((task) => task.missionId === id); },
      async updateTask(id: string, updates: Record<string, unknown>) {
        const current = tasks.get(id);
        if (!current) throw new Error('Task not found');
        Object.assign(current, updates);
        return current;
      },
    };
    const eventBus = new LocalEventBus();
    const completions: any[] = [];
    const spawnedTaskIds: string[] = [];
    eventBus.on('task_completed', (event) => { completions.push(event); });
    eventBus.on('task_created', (event) => { spawnedTaskIds.push(event.taskId); });
    const coordination = new CoordinationMCP({ workspacePath: 'test', workspaceManager: manager, eventBus });
    const orchestrator = new OrchestratorV2({ workspacePath: 'test', workspaceManager: manager }, eventBus, undefined, manager);

    await coordination.submitResult('research', 'Research complete');
    assert(tasks.get('research').status === 'running', 'Researcher submitResult does not pre-mark the task done');
    await orchestrator.handleTaskCompleted(completions[0]);
    await orchestrator.handleTaskCompleted({ ...completions[0], id: crypto.randomUUID() });

    assert(tasks.get('research').status === 'done' && tasks.get('builder').status === 'running',
      'Researcher submitResult completion releases the dependent Builder');
    assert(spawnedTaskIds.filter((id) => id === 'builder').length === 1,
      'Duplicate completion is fenced and dispatches the Builder exactly once');
  }

  // control-plane-bridge.mjs: replaceBaseTools mode for planning_only vs array append mode
  {
    const http = await import('node:http');
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');

    let mode: 'replace' | 'append' = 'replace';
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (mode === 'replace') {
          res.end(JSON.stringify({
            ok: true,
            result: {
              replaceBaseTools: true,
              tools: [
                { name: 'plan_read', description: 'Read plan doc', inputSchema: { type: 'object', properties: {} } },
                { name: 'plan_patch', description: 'Patch plan doc', inputSchema: { type: 'object', properties: {} } },
              ],
            },
          }));
        } else {
          res.end(JSON.stringify({
            ok: true,
            result: [
              { name: 'github__list_issues', description: 'List issues', inputSchema: { type: 'object', properties: {} } },
            ],
          }));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as { port: number };
    const bridgePath = fileURLToPath(new URL('./control-plane-bridge.mjs', import.meta.url));

    const queryTools = async (): Promise<string[]> => {
      const child = spawn(process.execPath, [bridgePath], {
        env: {
          ...process.env,
          ATRIS_CONTROL_PLANE_URL: `http://127.0.0.1:${address.port}`,
          ATRIS_CONTROL_PLANE_TOKEN: 'test-token',
          ATRIS_MANUAL_COORDINATION: '0',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      try {
        return await new Promise<string[]>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('bridge tools/list timed out')), 10_000);
          let buf = '';
          child.on('error', (err) => { clearTimeout(timeout); reject(err); });
          child.stdout.on('data', (chunk) => {
            buf += chunk.toString();
            const lines = buf.split('\n');
            buf = lines.pop() || '';
            for (const line of lines) {
              try {
                const msg = JSON.parse(line);
                if (msg.id === 2 && Array.isArray(msg.result?.tools)) {
                  clearTimeout(timeout);
                  resolve(msg.result.tools.map((t: any) => t.name));
                }
              } catch { /* wait for complete line */ }
            }
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })}\n`);
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
        });
      } finally {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.kill();
      }
    };

    try {
      const replaced = await queryTools();
      assert(replaced.length === 2 && replaced.includes('plan_read') && replaced.includes('plan_patch') && !replaced.includes('agent_spawn'),
        'control-plane-bridge replaces base tools when integration_list returns replaceBaseTools: true');

      mode = 'append';
      const appended = await queryTools();
      assert(appended.includes('agent_spawn') && appended.includes('github__list_issues'),
        'control-plane-bridge preserves base tools and appends array results for backwards compatibility');
      const expectedNewTools = [
        'agent_list_models', 'agent_steer', 'agent_stop', 'task_revise', 'plan_mutate',
        'artifact_list', 'artifact_read', 'task_get_changed_files', 'task_get_diff',
      ];
      assert(expectedNewTools.every((name) => appended.includes(name)),
        'control-plane-bridge exposes all 9 new mission control-plane tools');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  console.log(`\nTest Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Test execution error:', err);
  process.exit(1);
});

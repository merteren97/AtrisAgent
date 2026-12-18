import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import express from 'express';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrateDatabase, type AtrisDatabase } from '@atris-agent-code/database';
import * as schema from '@atris-agent-code/database';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import { CoordinationMCP } from '@atris-agent-code/coordination-mcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WorkerExchange } from './worker-exchange';
import { ControlPlaneGrantRegistry } from './control-plane-grants';
import {
  dispatchControlPlaneTool,
  installControlPlaneRoutes,
  resolveCandidateRevision,
  type ControlPlaneServices,
  type PlanBoardUpdateRecord,
} from './control-plane-router';
import { ExecutionStore } from './execution-store';

async function runTests() {
  console.log('--- Starting Native CLI Control Plane Tests ---');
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

  const missionId = 'control-plane-mission';
  const otherMissionId = 'other-mission';
  const parentAgentId = 'orchestrator-agent';
  const parentTaskId = 'orchestrator-task';

  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE missions (id TEXT PRIMARY KEY);
    CREATE TABLE agent_instances (
      id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, role TEXT NOT NULL,
      profile_id TEXT, agent_profile_id TEXT, model_profile_id TEXT DEFAULT '',
      model_catalog_id TEXT, reasoning_level TEXT, provider_session_id TEXT, access_mode TEXT,
      account_profile_id TEXT DEFAULT '', runtime_adapter_id TEXT DEFAULT '',
      session_id TEXT, status TEXT DEFAULT 'idle', task_id TEXT, parent_agent_id TEXT,
      display_name TEXT, specialty TEXT, spawn_reason TEXT, status_message TEXT, progress INTEGER,
      workspace_mode TEXT, started_at TEXT, completed_at TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE agent_messages (
      id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, from_agent_id TEXT NOT NULL, to_agent_id TEXT NOT NULL,
      content TEXT NOT NULL, created_at TEXT NOT NULL, read_at TEXT, kind TEXT NOT NULL DEFAULT 'message',
      reply_to_message_id TEXT, task_id TEXT, delivery_mode TEXT, status TEXT NOT NULL DEFAULT 'delivered'
    );
    CREATE TABLE turn_directives (
      id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, turn_id TEXT, target_agent_id TEXT,
      delivery TEXT NOT NULL DEFAULT 'steer', content TEXT NOT NULL, attachment_ids_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, applied_at TEXT
    );
    CREATE TABLE artifacts (
      id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, task_id TEXT, run_id TEXT, agent_instance_id TEXT,
      type TEXT NOT NULL, name TEXT NOT NULL, path TEXT, content TEXT, content_hash TEXT,
      metadata_json TEXT, size_bytes INTEGER, created_at TEXT NOT NULL
    );
    CREATE TABLE mission_events (
      id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, task_id TEXT, agent_instance_id TEXT,
      type TEXT NOT NULL, payload TEXT NOT NULL, sequence INTEGER, schema_version INTEGER, created_at TEXT NOT NULL
    );
  `);
  sqlite.prepare('INSERT INTO missions (id) VALUES (?), (?)').run(missionId, otherMissionId);
  const db = drizzle(sqlite, { schema }) as unknown as AtrisDatabase;

  const tasks = new Map<string, any>([
    [parentTaskId, {
      id: parentTaskId,
      missionId,
      planId: 'plan-1',
      title: 'Coordinate implementation',
      description: 'Coordinate the mission and delegate specialists.',
      status: 'running',
      priority: 'high',
      assignedAgentId: parentAgentId,
      assignedRole: 'orchestrator',
      requiredCapabilities: [],
      dependsOn: [],
      worktreeId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    }],
  ]);
  const taskAttemptsByTask = new Map<string, any[]>();
  const artifactRows = new Map<string, any>();

  const now = new Date().toISOString();
  artifactRows.set('art-1', {
    id: 'art-1',
    missionId,
    taskId: 'builder-task-diff',
    agentInstanceId: 'builder-agent-diff',
    type: 'review_pack',
    name: 'review.md',
    path: null,
    content: 'A'.repeat(1200),
    contentHash: 'hash-art-1',
    metadataJson: { round: 1 },
    sizeBytes: 1200,
    createdAt: now,
  });
  artifactRows.set('art-other-mission', {
    id: 'art-other-mission',
    missionId: otherMissionId,
    taskId: 'other-task',
    agentInstanceId: 'other-agent',
    type: 'report',
    name: 'secret.md',
    path: null,
    content: 'Secret from another mission',
    contentHash: 'hash-other',
    metadataJson: null,
    sizeBytes: 27,
    createdAt: now,
  });

  const liveSteerCalls: Array<{ agentId: string; content: string }> = [];
  const stoppedSessions: string[] = [];
  const revisionCalls: Array<{ taskId: string; reason: string }> = [];

  const mockCatalog = [
    {
      catalogId: 'codex:acc-codex:gpt-5.2-codex',
      accountProfileId: 'acc-codex',
      runtimeId: 'codex' as const,
      runtimeModelId: 'gpt-5.2-codex',
      displayName: 'GPT 5.2 Codex',
      availability: 'available' as const,
      supportedReasoning: ['low', 'medium', 'high'] as const,
      defaultReasoning: 'medium' as const,
      supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'] as const,
    },
    {
      catalogId: 'claude_code:acc-claude:claude-opus-4-6',
      accountProfileId: 'acc-claude',
      runtimeId: 'claude_code' as const,
      runtimeModelId: 'claude-opus-4-6',
      displayName: 'Claude Opus 4.6',
      availability: 'available' as const,
      supportedReasoning: ['medium', 'high', 'max'] as const,
      defaultReasoning: 'high' as const,
      supportedRoles: ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'] as const,
    },
  ];

  const runtimeHost: any = {
    getAccountProfileManager: () => ({
      getProfiles: async () => [
        { id: 'acc-codex', runtimeType: 'codex', authStatus: 'connected' },
        { id: 'acc-claude', runtimeType: 'claude_code', authStatus: 'connected' },
      ],
    }),
    getModelCatalogService: () => ({
      getCachedCatalog: () => mockCatalog,
      discoverLiveModels: async () => mockCatalog,
    }),
    sendInput: async (agentId: string, input: { content: string }) => {
      liveSteerCalls.push({ agentId, content: input.content });
    },
    stopSession: async (sessionId: string) => {
      stoppedSessions.push(sessionId);
    },
  };

  const orchestrator: any = {
    requestRevision: async (taskId: string, reason: string) => {
      revisionCalls.push({ taskId, reason });
      const current = tasks.get(taskId);
      if (current) {
        tasks.set(taskId, {
          ...current,
          status: 'revision_requested',
          description: `${current.description}\n\n[Revision]: ${reason}`,
        });
      }
    },
  };

  const workspaceManager: any = {
    async reserveAgentCapacity() {},
    async getMission(id: string) {
      return id === missionId ? { id, planId: 'plan-1', title: 'Control plane test', status: 'running', executionMode: 'balanced' } : null;
    },
    async listTasks(id: string) {
      return id === missionId ? [...tasks.values()] : [];
    },
    async getTask(id: string) {
      return tasks.get(id) || null;
    },
    async listTaskAttempts(taskId: string) {
      return taskAttemptsByTask.get(taskId) || [];
    },
    async listArtifacts(mId: string, opts: { taskId?: string; type?: string } = {}) {
      return [...artifactRows.values()].filter((row) =>
        row.missionId === mId
        && (!opts.taskId || row.taskId === opts.taskId)
        && (!opts.type || row.type === opts.type),
      );
    },
    async getArtifact(id: string, mId?: string) {
      const row = artifactRows.get(id) || null;
      if (!row) return null;
      if (mId && row.missionId !== mId) return null;
      return row;
    },
    async buildTaskReviewPack(taskId: string) {
      const task = tasks.get(taskId);
      if (!task?.worktreeId) {
        return {
          taskId,
          worktreePath: null,
          changedFiles: [],
          diffStat: { filesChanged: 0, added: 0, modified: 0, deleted: 0, renamed: 0, insertions: 0, deletions: 0, summary: '0 files changed' },
          unifiedDiff: '',
          contentHash: 'empty',
        };
      }
      return {
        taskId,
        worktreePath: task.worktreeId,
        changedFiles: [
          { path: 'src/auth.ts', status: 'modified' },
          { path: 'src/guard.test.ts', status: 'added' },
        ],
        diffStat: { filesChanged: 2, added: 1, modified: 1, deleted: 0, renamed: 0, insertions: 12, deletions: 2, summary: '2 files changed, +12, -2' },
        unifiedDiff: 'diff --git a/src/auth.ts b/src/auth.ts\n+export const guarded = true;\n' + 'x'.repeat(1000),
        contentHash: 'pack-sha256-test',
      };
    },
    getWorktreeManager() {
      return {
        async getReviewFilePreview(_wt: string, relPath: string) {
          return { diff: `diff --git a/${relPath} b/${relPath}\n+const onlyThisFile = true;\n` };
        },
      };
    },
    async createTask(input: Record<string, any>) {
      const id = String(input.id || crypto.randomUUID());
      const ts = new Date().toISOString();
      const task = {
        id,
        missionId: input.missionId,
        planId: input.planId || 'dynamic-plan',
        title: input.title,
        description: input.description || '',
        status: input.status || 'planned',
        priority: input.priority || 'medium',
        assignedAgentId: input.assignedAgentId || null,
        assignedRole: input.assignedRole || null,
        requiredCapabilities: input.requiredCapabilities || [],
        dependsOn: input.dependsOn || [],
        parentTaskId: input.parentTaskId ?? null,
        accessMode: input.accessMode ?? null,
        taskBriefJson: input.taskBriefJson ?? null,
        revisionOfTaskId: input.revisionOfTaskId ?? null,
        worktreeId: input.worktreeId || null,
        createdAt: ts,
        updatedAt: ts,
        completedAt: null,
      };
      tasks.set(id, task);
      return task;
    },
    async updateTask(id: string, patch: Record<string, any>) {
      const current = tasks.get(id);
      if (!current) throw new Error(`Task ${id} not found`);
      const updated = { ...current, ...patch, updatedAt: new Date().toISOString() };
      tasks.set(id, updated);
      return updated;
    },
  };

  const eventBus = new LocalEventBus();
  const coordination = new CoordinationMCP({ workspaceManager, eventBus, db, workspacePath: process.cwd() });
  const exchange = new WorkerExchange();
  const grants = new ControlPlaneGrantRegistry(exchange);
  const services: ControlPlaneServices = {
    coordination,
    eventBus,
    workspaceManager,
    grants,
    runtimeHost,
    orchestrator,
    db,
  };

  eventBus.emit({
    id: crypto.randomUUID(),
    type: 'agent_started',
    missionId,
    agentInstanceId: parentAgentId,
    role: 'orchestrator',
    model: 'test-orchestrator',
    taskId: parentTaskId,
    timestamp: new Date().toISOString(),
  });

  const issued = grants.issue({ agentInstanceId: parentAgentId, missionId, taskId: parentTaskId, role: 'orchestrator' });
  const parentGrant = grants.authorize(`Bearer ${issued.token}`);
  assert(Boolean(parentGrant && parentGrant.agentInstanceId === parentAgentId), 'Session grant resolves to its server-bound agent identity');
  assert(grants.authorize('Bearer definitely-not-valid') === null, 'Unknown bearer token is rejected');

  // 1. agent_list_models
  const allModels = await dispatchControlPlaneTool(services, parentGrant!, 'agent_list_models', {}) as any;
  assert(
    allModels.connectedClis.includes('codex')
      && allModels.connectedClis.includes('claude_code')
      && allModels.models.length === 2,
    'agent_list_models lists all connected CLIs and available models',
  );
  const codexOnly = await dispatchControlPlaneTool(services, parentGrant!, 'agent_list_models', { cli: 'codex' }) as any;
  assert(
    codexOnly.models.length === 1 && codexOnly.models[0].catalogId === 'codex:acc-codex:gpt-5.2-codex',
    'agent_list_models supports optional cli filtering',
  );

  // 2. Orchestrator agent_spawn with natural model/cli + structured task brief + dependsOn
  const spawn = await dispatchControlPlaneTool(services, parentGrant!, 'agent_spawn', {
    role: 'researcher',
    instruction: 'Inspect authentication boundaries and report evidence only.',
    specialty: 'Auth Scout',
    spawnReason: 'Authentication uncertainty requires a bounded read-only specialist.',
    model: 'GPT 5.2 medium',
    cli: 'codex',
    dependsOn: [parentTaskId],
    deliverables: ['Auth boundary report'],
    acceptanceCriteria: ['Cite exact files'],
    scope: { allowedPaths: ['src/auth.ts'], nonGoals: ['Do not edit code'] },
  }) as any;
  assert(typeof spawn.agentInstanceId === 'string' && tasks.has(spawn.taskId), 'Orchestrator can schedule a bounded child agent through the control plane');
  const spawnedTask = tasks.get(spawn.taskId);
  assert(
    spawnedTask?.assignedAgentId === spawn.agentInstanceId
      && spawnedTask?.assignedRole === 'researcher'
      && spawnedTask?.planId === 'plan-1'
      && spawnedTask?.dependsOn?.[0] === parentTaskId
      && spawnedTask?.taskBriefJson?.deliverables?.[0] === 'Auth boundary report',
    'Spawned child task inherits mission planId, dependsOn, and structured taskBriefJson',
  );

  await dispatchControlPlaneTool(services, parentGrant!, 'agent_send_message', {
    fromAgentId: 'spoofed-agent',
    toAgentId: spawn.agentInstanceId,
    content: 'Use only repository evidence and report uncertainties.',
    kind: 'message',
  });
  const inbox = coordination.readAgentMessages(spawn.agentInstanceId, false, false);
  assert(inbox.length === 1 && inbox[0].fromAgentId === parentAgentId, 'Model-supplied sender identity cannot override the server-bound grant identity');

  // 3. CRITICAL AuthZ: Non-orchestrator natural model/cli and role escalation rejection
  const researcherToken = grants.issue({
    agentInstanceId: spawn.agentInstanceId,
    missionId,
    taskId: spawn.taskId,
    role: 'researcher',
  });
  const researcherGrant = grants.authorize(`Bearer ${researcherToken.token}`)!;
  services.missionQuestions=exchange;
  const asked=await dispatchControlPlaneTool(services,researcherGrant,'agent_ask',{question:'Target?'}) as {questionId:string};
  await dispatchControlPlaneTool(services,parentGrant!,'agent_answer',{questionId:asked.questionId,answers:[['desktop']]});
  const received=await dispatchControlPlaneTool(services,researcherGrant,'agent_wait_answer',{questionId:asked.questionId}) as {answers:string[][]};
  assert(received.answers[0][0]==='desktop','CLI worker gets its correlated answer');
  const webToken=services.missionQuestions.open(missionId,'web','Reviewer',()=>{});
  await services.missionQuestions.call(webToken,'agent_ask',{question:'Which branch?'});
  const [prompt]=await dispatchControlPlaneTool(services,parentGrant!,'agent_questions',{}) as any[];
  const response={questionId:prompt.questionId,answers:[['main']]};
  let deniedReply=false;
  try { await dispatchControlPlaneTool(services,researcherGrant,'agent_answer',response); } catch { deniedReply=true; }
  assert(deniedReply,'Worker cannot impersonate the mission coordinator');
  await dispatchControlPlaneTool(services,parentGrant!,'agent_answer',response);
  assert(!services.missionQuestions.questions(missionId).length,'Coordinator resolves worker questions');
  const decision=await dispatchControlPlaneTool(services,researcherGrant,'agent_request_input',{question:'Which platform?'}) as any;
  const ref={questionId:decision.questionId};
  let refused=false;
  try { await dispatchControlPlaneTool(services,researcherGrant,'agent_escalate',ref); } catch { refused=true; }
  assert(refused && !services.missionQuestions.questions(missionId,true).length,'Worker cannot bypass coordinator');
  await dispatchControlPlaneTool(services,parentGrant!,'agent_escalate',ref);
  await services.missionQuestions.answer(missionId,ref.questionId,[['desktop']],true);
  let escalationBlocked = false;
  try {
    await dispatchControlPlaneTool(services, researcherGrant, 'agent_spawn', {
      role: 'builder',
      instruction: 'Modify production source files.',
    });
  } catch (error: any) {
    escalationBlocked = /not allowed/.test(error?.message || '');
  }
  assert(escalationBlocked, 'Read-only Researcher cannot self-escalate into a Builder child');

  let modelOverrideStatus = 0;
  try {
    await dispatchControlPlaneTool(services, researcherGrant, 'agent_spawn', {
      role: 'researcher',
      instruction: 'Spawn another scout on Opus.',
      model: 'claude-opus-4-6',
    });
  } catch (error: any) {
    modelOverrideStatus = error?.status || 0;
  }
  assert(modelOverrideStatus === 403, 'Non-orchestrator natural model hint override is rejected with 403');

  let cliOverrideStatus = 0;
  try {
    await dispatchControlPlaneTool(services, researcherGrant, 'agent_spawn', {
      role: 'researcher',
      instruction: 'Spawn another scout on Codex.',
      cli: 'codex',
    });
  } catch (error: any) {
    cliOverrideStatus = error?.status || 0;
  }
  assert(cliOverrideStatus === 403, 'Non-orchestrator natural cli hint override is rejected with 403');

  let writeAccessEscalation = 0;
  try {
    await dispatchControlPlaneTool(services, parentGrant!, 'agent_spawn', {
      role: 'researcher',
      instruction: 'Try to make researcher writable.',
      accessMode: 'workspace-write',
    });
  } catch (error: any) {
    writeAccessEscalation = error?.status || 0;
  }
  assert(writeAccessEscalation === 403, 'Read-only roles cannot be elevated to workspace-write accessMode');

  // 4. Context attachment
  let contextEventSeen = false;
  const unsubscribe = eventBus.on('agent_context_attached', (event) => {
    if (event.agentInstanceId === parentAgentId && event.label === 'Architecture decision') contextEventSeen = true;
  });
  await dispatchControlPlaneTool(services, parentGrant!, 'agent_attach_context', {
    label: 'Architecture decision',
    sourceType: 'decision',
    sourceId: 'decision-42',
    tokenEstimate: 800,
  });
  unsubscribe();
  assert(contextEventSeen, 'Context attachment is emitted into the durable mission event stream');

  // 5. Event-driven agent_await wakeup returning resultSummary & artifactIds
  const awaitChild = await dispatchControlPlaneTool(services, parentGrant!, 'agent_spawn', {
    role: 'researcher',
    instruction: 'Fast event-driven await test.',
    spawnReason: 'Verify eventBus wakeup',
  }) as any;
  artifactRows.set('art-await-child', {
    id: 'art-await-child',
    missionId,
    taskId: awaitChild.taskId,
    agentInstanceId: awaitChild.agentInstanceId,
    type: 'research',
    name: 'findings.md',
    path: null,
    content: 'Detailed findings',
    contentHash: 'hash-await',
    metadataJson: null,
    sizeBytes: 17,
    createdAt: new Date().toISOString(),
  });
  const awaitStartedAt = Date.now();
  setTimeout(() => {
    tasks.set(awaitChild.taskId, { ...tasks.get(awaitChild.taskId), status: 'done' });
    eventBus.emit({
      id: crypto.randomUUID(),
      type: 'task_completed',
      missionId,
      taskId: awaitChild.taskId,
      agentInstanceId: awaitChild.agentInstanceId,
      result: 'Verified auth routes and middleware.',
      timestamp: new Date().toISOString(),
    });
  }, 40);
  const awaitedEventDriven = await dispatchControlPlaneTool(services, parentGrant!, 'agent_await', {
    agentId: awaitChild.agentInstanceId,
    timeoutMs: 5_000,
  }) as any;
  const awaitElapsedMs = Date.now() - awaitStartedAt;
  assert(
    awaitedEventDriven.completed === true
      && awaitedEventDriven.timedOut === false
      && awaitElapsedMs < 1_000
      && awaitedEventDriven.states?.[0]?.status === 'completed'
      && awaitedEventDriven.states?.[0]?.resultSummary === 'Verified auth routes and middleware.'
      && awaitedEventDriven.states?.[0]?.artifactIds?.includes('art-await-child'),
    'agent_await wakes immediately via eventBus and returns resultSummary and artifactIds',
  );

  // Also test task-truth completion + task_attempts resultSummary fallback
  tasks.set(spawn.taskId, { ...tasks.get(spawn.taskId), status: 'done' });
  taskAttemptsByTask.set(spawn.taskId, [{ attemptNumber: 1, resultSummary: 'Persisted attempt summary', error: null }]);
  const awaited = await dispatchControlPlaneTool(services, parentGrant!, 'agent_await', {
    agentId: spawn.agentInstanceId,
    timeoutMs: 100,
  }) as any;
  assert(
    awaited.completed === true
      && awaited.states?.[0]?.status === 'completed'
      && awaited.states?.[0]?.resultSummary === 'Persisted attempt summary',
    'agent_await resolves completed child state and resultSummary from task/attempt truth even if runtime registry lags',
  );

  // 6. agent_steer (live_steer when running, queued_follow_up + turn_directives when idle)
  const steerTarget = await dispatchControlPlaneTool(services, parentGrant!, 'agent_spawn', {
    role: 'builder',
    instruction: 'Build auth guard.',
    spawnReason: 'Steer test',
  }) as any;
  // Idle -> queued_follow_up + turn_directives persisted
  const queuedSteer = await dispatchControlPlaneTool(services, parentGrant!, 'agent_steer', {
    toAgentId: steerTarget.agentInstanceId,
    content: 'Also add unit tests for 403 status.',
    urgent: true,
  }) as any;
  const persistedDirectives = sqlite.prepare('SELECT * FROM turn_directives WHERE target_agent_id = ?').all(steerTarget.agentInstanceId) as any[];
  assert(
    queuedSteer.deliveredLive === false
      && queuedSteer.deliveryMode === 'queued_follow_up'
      && persistedDirectives.length === 1
      && persistedDirectives[0].delivery === 'steer',
    'agent_steer queues a durable turn_directive and mailbox message when target is not running',
  );
  // Running -> live_steer via runtimeHost.sendInput
  tasks.set(steerTarget.taskId, { ...tasks.get(steerTarget.taskId), status: 'running' });
  const liveSteer = await dispatchControlPlaneTool(services, parentGrant!, 'agent_steer', {
    toAgentId: steerTarget.agentInstanceId,
    content: 'Prioritize control-plane-router.ts first.',
  }) as any;
  assert(
    liveSteer.deliveredLive === true
      && liveSteer.deliveryMode === 'live_steer'
      && liveSteerCalls.length === 1
      && liveSteerCalls[0].agentId === steerTarget.agentInstanceId,
    'agent_steer delivers live mid-turn input via runtimeHost.sendInput when running',
  );

  // 7. agent_stop (AuthZ + stopSession + cancelled task + agent_cancelled event)
  let unauthorizedStopStatus = 0;
  try {
    await dispatchControlPlaneTool(services, researcherGrant, 'agent_stop', {
      agentId: steerTarget.agentInstanceId,
      reason: 'Unauthorized sibling stop',
    });
  } catch (error: any) {
    unauthorizedStopStatus = error?.status || 0;
  }
  assert(unauthorizedStopStatus === 403, 'Non-parent sibling cannot call agent_stop on another agent');

  let cancelEventSeen = false;
  const unsubCancel = eventBus.on('agent_cancelled', (evt) => {
    if (evt.agentInstanceId === steerTarget.agentInstanceId && evt.taskId === steerTarget.taskId) cancelEventSeen = true;
  });
  const stopRes = await dispatchControlPlaneTool(services, parentGrant!, 'agent_stop', {
    agentId: steerTarget.agentInstanceId,
    reason: 'Scope superseded',
  }) as any;
  unsubCancel();
  assert(
    stopRes.stopped === true
      && stoppedSessions.includes(steerTarget.agentInstanceId)
      && tasks.get(steerTarget.taskId)?.status === 'cancelled'
      && cancelEventSeen,
    'agent_stop stops runtime session, marks task cancelled, and emits agent_cancelled',
  );

  // 8. task_revise & plan_mutate
  const builderTaskId = 'builder-task-diff';
  tasks.set(builderTaskId, {
    id: builderTaskId,
    missionId,
    planId: 'plan-1',
    title: 'Implement auth guard',
    description: 'Initial implementation',
    status: 'done',
    priority: 'high',
    assignedAgentId: 'builder-agent-diff',
    assignedRole: 'builder',
    requiredCapabilities: [],
    dependsOn: [],
    worktreeId: '/virtual/worktree/builder-diff',
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });

  let nonOrchReviseStatus = 0;
  try {
    await dispatchControlPlaneTool(services, researcherGrant, 'task_revise', {
      taskId: builderTaskId,
      instruction: 'Unauthorized revise',
    });
  } catch (error: any) {
    nonOrchReviseStatus = error?.status || 0;
  }
  assert(nonOrchReviseStatus === 403, 'task_revise rejects non-orchestrator callers with 403');

  let revisionEventSeen = false;
  const unsubRevision = eventBus.on('revision_requested', (evt) => {
    if (evt.taskId === builderTaskId) revisionEventSeen = true;
  });
  const reviseRes = await dispatchControlPlaneTool(services, parentGrant!, 'task_revise', {
    taskId: builderTaskId,
    instruction: 'Fix missing AuthZ check on natural cli hint.',
    findings: ['Line 160 allows researcher to set cli=codex'],
  }) as any;
  unsubRevision();
  assert(
    reviseRes.revised === true
      && reviseRes.findingCount === 1
      && revisionCalls.length === 1
      && revisionEventSeen,
    'task_revise delegates structured revision findings and emits revision_requested',
  );

  const addedPlanTask = await dispatchControlPlaneTool(services, parentGrant!, 'plan_mutate', {
    action: 'add_task',
    title: 'Run QA regression checks',
    role: 'qa',
    dependsOn: [builderTaskId],
  }) as any;
  assert(
    addedPlanTask.action === 'add_task'
      && addedPlanTask.task?.planId === 'plan-1'
      && addedPlanTask.task?.dependsOn?.[0] === builderTaskId,
    'plan_mutate add_task adds a task under active mission planId with dependsOn',
  );

  let cycleRejected = false;
  try {
    await dispatchControlPlaneTool(services, parentGrant!, 'plan_mutate', {
      action: 'add_dependency',
      taskId: builderTaskId,
      dependsOnTaskId: addedPlanTask.task.id,
    });
  } catch (error: any) {
    cycleRejected = /cycle/i.test(error?.message || '');
  }
  assert(cycleRejected, 'plan_mutate add_dependency rejects dependency cycles');

  // 9. task_get_changed_files & task_get_diff (auto-resolving upstream Builder for Reviewer!)
  const reviewerTaskId = 'reviewer-task-upstream';
  tasks.set(reviewerTaskId, {
    id: reviewerTaskId,
    missionId,
    planId: 'plan-1',
    title: 'Review auth guard',
    description: 'Review upstream builder diff',
    status: 'running',
    priority: 'medium',
    assignedAgentId: 'reviewer-agent-upstream',
    assignedRole: 'reviewer',
    requiredCapabilities: [],
    dependsOn: [builderTaskId],
    worktreeId: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });
  const reviewerToken = grants.issue({
    agentInstanceId: 'reviewer-agent-upstream',
    missionId,
    taskId: reviewerTaskId,
    role: 'reviewer',
  });
  const reviewerGrant = grants.authorize(`Bearer ${reviewerToken.token}`)!;

  const changedFiles = await dispatchControlPlaneTool(services, reviewerGrant, 'task_get_changed_files', {}) as any;
  assert(
    changedFiles.taskId === builderTaskId
      && changedFiles.files?.length === 2
      && changedFiles.contentHash === 'pack-sha256-test',
    'task_get_changed_files auto-resolves upstream Builder task worktree when taskId is omitted',
  );

  const boundedDiff = await dispatchControlPlaneTool(services, reviewerGrant, 'task_get_diff', { maxChars: 300 }) as any;
  assert(
    boundedDiff.taskId === builderTaskId
      && boundedDiff.truncated === true
      && boundedDiff.diff.length === 300
      && boundedDiff.diff.includes('export const guarded = true;'),
    'task_get_diff returns bounded unified diff from upstream Builder worktree',
  );

  const fileDiff = await dispatchControlPlaneTool(services, reviewerGrant, 'task_get_diff', { path: 'src/auth.ts' }) as any;
  assert(
    fileDiff.path === 'src/auth.ts' && fileDiff.diff.includes('onlyThisFile'),
    'task_get_diff supports relative file path filtering',
  );

  // 10. artifact_list & artifact_read (mission scoping + truncation)
  const listedArtifacts = await dispatchControlPlaneTool(services, reviewerGrant, 'artifact_list', { type: 'review_pack' }) as any;
  assert(
    listedArtifacts.artifacts.length === 1 && listedArtifacts.artifacts[0].id === 'art-1',
    'artifact_list returns only mission-scoped matching artifacts',
  );

  const readArtifact = await dispatchControlPlaneTool(services, reviewerGrant, 'artifact_read', {
    artifactId: 'art-1',
    maxChars: 300,
  }) as any;
  assert(
    readArtifact.id === 'art-1'
      && readArtifact.truncated === true
      && readArtifact.content.length === 300
      && readArtifact.totalChars === 1200,
    'artifact_read returns mission-scoped artifact with bounded maxChars truncation',
  );

  let crossMissionArtifactStatus = 0;
  try {
    await dispatchControlPlaneTool(services, reviewerGrant, 'artifact_read', {
      artifactId: 'art-other-mission',
    });
  } catch (error: any) {
    crossMissionArtifactStatus = error?.status || 0;
  }
  assert(crossMissionArtifactStatus === 403, 'artifact_read rejects cross-mission artifact access with 403');

  // 11. request_workspace_apply (SEC-04: orchestrator-only, revision verification, quality gate verification, deterministic apply callback)
  const applyCandidateId = 'builder-task-apply';
  const applyReviewerId = 'reviewer-task-apply';
  const applyQaId = 'qa-task-apply';
  const otherMissionCandidateId = 'other-mission-candidate';
  const currentRevisionSha = 'abc1234567890def1234567890abc1234567890de';

  tasks.set(otherMissionCandidateId, {
    id: otherMissionCandidateId,
    missionId: otherMissionId,
    planId: 'other-plan',
    title: 'Foreign candidate',
    status: 'done',
    assignedRole: 'builder',
    revision: currentRevisionSha,
  });

  tasks.set(applyCandidateId, {
    id: applyCandidateId,
    missionId,
    planId: 'plan-apply',
    title: 'Implement verified guard',
    description: 'Verified candidate',
    status: 'done',
    priority: 'high',
    assignedAgentId: 'builder-agent-apply',
    assignedRole: 'builder',
    requiredCapabilities: [],
    dependsOn: [],
    worktreeId: '/virtual/worktree/apply',
    revision: currentRevisionSha,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });

  // Non-orchestrator cannot invoke request_workspace_apply (403)
  let nonOrchApplyStatus = 0;
  try {
    await dispatchControlPlaneTool(services, reviewerGrant, 'request_workspace_apply', {
      candidateId: applyCandidateId,
      expectedRevision: currentRevisionSha,
      summary: 'Attempt apply from reviewer',
    });
  } catch (error: any) {
    nonOrchApplyStatus = error?.status || 0;
  }
  assert(nonOrchApplyStatus === 403, 'request_workspace_apply rejects non-orchestrator callers with 403');

  // Cross-mission candidate rejected (403)
  let crossMissionApplyStatus = 0;
  try {
    await dispatchControlPlaneTool(services, parentGrant!, 'request_workspace_apply', {
      candidateId: otherMissionCandidateId,
      expectedRevision: currentRevisionSha,
    });
  } catch (error: any) {
    crossMissionApplyStatus = error?.status || 0;
  }
  assert(crossMissionApplyStatus === 403, 'request_workspace_apply rejects cross-mission candidate with 403');

  // Stale expectedRevision rejected (409 STALE_CANDIDATE_REVISION)
  let staleRevError: any = null;
  try {
    await dispatchControlPlaneTool(services, parentGrant!, 'request_workspace_apply', {
      candidateId: applyCandidateId,
      expectedRevision: 'deadbeef00000000000000000000000000000000',
    });
  } catch (error: any) {
    staleRevError = error;
  }
  assert(
    staleRevError?.status === 409 && staleRevError?.code === 'STALE_CANDIDATE_REVISION',
    'request_workspace_apply rejects stale expectedRevision with 409 STALE_CANDIDATE_REVISION',
  );

  // Missing reviewer / incomplete QA gate rejected (409 QUALITY_GATE_INCOMPLETE)
  let missingGateError: any = null;
  try {
    await dispatchControlPlaneTool(services, parentGrant!, 'request_workspace_apply', {
      candidateId: applyCandidateId,
      expectedRevision: currentRevisionSha,
    });
  } catch (error: any) {
    missingGateError = error;
  }
  assert(
    missingGateError?.status === 409 && missingGateError?.code === 'QUALITY_GATE_INCOMPLETE',
    'request_workspace_apply rejects missing reviewer gate with 409 QUALITY_GATE_INCOMPLETE',
  );

  // Add done reviewer for an OLDER revision + running QA -> still rejected with 409 QUALITY_GATE_INCOMPLETE
  tasks.set(applyReviewerId, {
    id: applyReviewerId,
    missionId,
    planId: 'plan-apply',
    title: 'Review verified guard',
    status: 'done',
    assignedRole: 'reviewer',
    dependsOn: [applyCandidateId],
    reviewedRevision: 'oldrev0000000000000000000000000000000000',
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  tasks.set(applyQaId, {
    id: applyQaId,
    missionId,
    planId: 'plan-apply',
    title: 'QA verified guard',
    status: 'running',
    assignedRole: 'qa',
    dependsOn: [applyReviewerId],
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  let staleReviewGateError: any = null;
  try {
    await dispatchControlPlaneTool(services, parentGrant!, 'request_workspace_apply', {
      candidateId: applyCandidateId,
      expectedRevision: currentRevisionSha,
    });
  } catch (error: any) {
    staleReviewGateError = error;
  }
  assert(
    staleReviewGateError?.status === 409 && staleReviewGateError?.code === 'QUALITY_GATE_INCOMPLETE',
    'request_workspace_apply rejects reviewer/QA bound to older revision or incomplete status with 409 QUALITY_GATE_INCOMPLETE',
  );

  // Update reviewer to matching revision and QA to done against currentRevisionSha -> passes to deterministic apply callback
  tasks.set(applyReviewerId, {
    ...tasks.get(applyReviewerId),
    reviewedRevision: currentRevisionSha,
  });
  tasks.set(applyQaId, {
    ...tasks.get(applyQaId),
    status: 'done',
    reviewedRevision: currentRevisionSha,
    completedAt: now,
  });

  const applyCallbackCalls: any[] = [];
  const applyServices: ControlPlaneServices = {
    ...services,
    requestWorkspaceApply: async (input) => {
      applyCallbackCalls.push(input);
      return { status: 'queued_for_approval', approvalId: 'apply-approval-1' };
    },
  };
  const applyRes = await dispatchControlPlaneTool(applyServices, parentGrant!, 'request_workspace_apply', {
    candidateId: applyCandidateId,
    expectedRevision: currentRevisionSha,
    summary: 'All tests and review passed',
  }) as any;
  assert(
    applyRes.requested === true
      && applyRes.approvalId === 'apply-approval-1'
      && applyCallbackCalls.length === 1
      && applyCallbackCalls[0].missionId === missionId
      && applyCallbackCalls[0].candidateId === applyCandidateId
      && applyCallbackCalls[0].expectedRevision === currentRevisionSha
      && applyCallbackCalls[0].summary === 'All tests and review passed',
    'request_workspace_apply forwards verified candidate + revision to deterministic requestWorkspaceApply callback',
  );

  // Without injected callback, emits approval_requested instead of merging directly
  let applyApprovalEvent: any = null;
  const unsubApplyEvt = eventBus.on('approval_requested', (evt) => {
    if (evt.approvalType === 'apply') applyApprovalEvent = evt;
  });
  const fallbackApplyRes = await dispatchControlPlaneTool(services, parentGrant!, 'request_workspace_apply', {
    candidateId: applyCandidateId,
    expectedRevision: currentRevisionSha,
    summary: 'Emit apply approval request',
  }) as any;
  unsubApplyEvt();
  assert(
    fallbackApplyRes.requested === true
      && fallbackApplyRes.status === 'pending_approval'
      && applyApprovalEvent?.taskId === applyCandidateId
      && applyApprovalEvent?.args?.expectedRevision === currentRevisionSha
      && applyApprovalEvent?.candidateBinding?.candidateId === applyCandidateId
      && applyApprovalEvent?.candidateBinding?.expectedRevision === currentRevisionSha
      && applyApprovalEvent?.candidateBinding?.planId === 'plan-apply',
    'request_workspace_apply emits apply approval_requested event with immutable candidateBinding when no custom callback is supplied',
  );

  // P1-03: Empty QA collection -> 409 QUALITY_GATE_INCOMPLETE
  const missingQaCandidateId = 'builder-missing-qa';
  const missingQaReviewerId = 'reviewer-missing-qa';
  tasks.set(missingQaCandidateId, {
    id: missingQaCandidateId,
    missionId,
    planId: 'plan-missing-qa',
    title: 'Candidate without QA',
    status: 'done',
    assignedRole: 'builder',
    worktreeId: '/virtual/worktree/missing-qa',
    revision: currentRevisionSha,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  tasks.set(missingQaReviewerId, {
    id: missingQaReviewerId,
    missionId,
    planId: 'plan-missing-qa',
    title: 'Reviewer without QA',
    status: 'done',
    assignedRole: 'reviewer',
    dependsOn: [missingQaCandidateId],
    reviewedRevision: currentRevisionSha,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  let emptyQaError: any = null;
  try {
    await dispatchControlPlaneTool(services, parentGrant!, 'request_workspace_apply', {
      candidateId: missingQaCandidateId,
      expectedRevision: currentRevisionSha,
    });
  } catch (error: any) {
    emptyQaError = error;
  }
  assert(
    emptyQaError?.status === 409 && emptyQaError?.code === 'QUALITY_GATE_INCOMPLETE',
    'request_workspace_apply rejects candidate with missing QA gate (409 QUALITY_GATE_INCOMPLETE)',
  );

  // P1-03: Unrelated plan-wide Reviewer/QA tasks cannot substitute for candidate-linked gates
  const unlinkedCandidateId = 'builder-unlinked-gates';
  const otherBuilderId = 'builder-other-lane';
  const otherReviewerId = 'reviewer-other-lane';
  const otherQaId = 'qa-other-lane';
  tasks.set(unlinkedCandidateId, {
    id: unlinkedCandidateId,
    missionId,
    planId: 'plan-unlinked',
    title: 'Candidate without linked gates',
    status: 'done',
    assignedRole: 'builder',
    worktreeId: '/virtual/worktree/unlinked',
    revision: currentRevisionSha,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  tasks.set(otherBuilderId, {
    id: otherBuilderId,
    missionId,
    planId: 'plan-unlinked',
    title: 'Other candidate in same plan',
    status: 'done',
    assignedRole: 'builder',
    worktreeId: '/virtual/worktree/other-lane',
    revision: currentRevisionSha,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  tasks.set(otherReviewerId, {
    id: otherReviewerId,
    missionId,
    planId: 'plan-unlinked',
    title: 'Unrelated Reviewer',
    status: 'done',
    assignedRole: 'reviewer',
    dependsOn: [otherBuilderId],
    reviewedRevision: currentRevisionSha,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  tasks.set(otherQaId, {
    id: otherQaId,
    missionId,
    planId: 'plan-unlinked',
    title: 'Unrelated QA',
    status: 'done',
    assignedRole: 'qa',
    dependsOn: [otherReviewerId],
    reviewedRevision: currentRevisionSha,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  let unlinkedGateError: any = null;
  try {
    await dispatchControlPlaneTool(services, parentGrant!, 'request_workspace_apply', {
      candidateId: unlinkedCandidateId,
      expectedRevision: currentRevisionSha,
    });
  } catch (error: any) {
    unlinkedGateError = error;
  }
  assert(
    unlinkedGateError?.status === 409 && unlinkedGateError?.code === 'QUALITY_GATE_INCOMPLETE',
    'request_workspace_apply rejects unrelated plan-wide Reviewer/QA tasks with 409 QUALITY_GATE_INCOMPLETE',
  );

  // P1-03: Candidate-linked Reviewer/QA with missing revision evidence (even with later completedAt) -> 409 QUALITY_GATE_INCOMPLETE
  const missingRevCandidateId = 'builder-missing-gate-rev';
  const missingRevReviewerId = 'reviewer-missing-gate-rev';
  const missingRevQaId = 'qa-missing-gate-rev';
  const laterIso = new Date(Date.now() + 60_000).toISOString();
  tasks.set(missingRevCandidateId, {
    id: missingRevCandidateId,
    missionId,
    planId: 'plan-missing-rev',
    title: 'Candidate with un-evidenced gates',
    status: 'done',
    assignedRole: 'builder',
    worktreeId: '/virtual/worktree/missing-rev',
    revision: currentRevisionSha,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  tasks.set(missingRevReviewerId, {
    id: missingRevReviewerId,
    missionId,
    planId: 'plan-missing-rev',
    title: 'Reviewer without revision evidence',
    status: 'done',
    assignedRole: 'reviewer',
    dependsOn: [missingRevCandidateId],
    createdAt: now,
    updatedAt: laterIso,
    completedAt: laterIso,
  });
  tasks.set(missingRevQaId, {
    id: missingRevQaId,
    missionId,
    planId: 'plan-missing-rev',
    title: 'QA without revision evidence',
    status: 'done',
    assignedRole: 'qa',
    dependsOn: [missingRevReviewerId],
    createdAt: now,
    updatedAt: laterIso,
    completedAt: laterIso,
  });
  let missingGateRevError: any = null;
  try {
    await dispatchControlPlaneTool(services, parentGrant!, 'request_workspace_apply', {
      candidateId: missingRevCandidateId,
      expectedRevision: currentRevisionSha,
    });
  } catch (error: any) {
    missingGateRevError = error;
  }
  assert(
    missingGateRevError?.status === 409 && missingGateRevError?.code === 'QUALITY_GATE_INCOMPLETE',
    'request_workspace_apply rejects Reviewer/QA without explicit revision evidence despite later timestamps',
  );

  // P1-04 & P0-02: Real Git worktree dirty check + immutable binding metadata
  const execFileAsync = promisify(execFile);
  const gitWorktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-cp-git-'));
  try {
    await execFileAsync('git', ['init'], { cwd: gitWorktreeDir, windowsHide: true });
    await execFileAsync('git', ['config', 'user.email', 'test@atris.local'], { cwd: gitWorktreeDir, windowsHide: true });
    await execFileAsync('git', ['config', 'user.name', 'Atris Test'], { cwd: gitWorktreeDir, windowsHide: true });
    fs.writeFileSync(path.join(gitWorktreeDir, 'feature.ts'), 'export const v = 1;\n');
    await execFileAsync('git', ['add', 'feature.ts'], { cwd: gitWorktreeDir, windowsHide: true });
    await execFileAsync('git', ['commit', '-m', 'rev1'], { cwd: gitWorktreeDir, windowsHide: true });
    const rev1 = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: gitWorktreeDir, windowsHide: true })).stdout.trim();

    const gitCandidateId = 'builder-git-dirty';
    const gitReviewerId = 'reviewer-git-dirty';
    const gitQaId = 'qa-git-dirty';
    tasks.set(gitCandidateId, {
      id: gitCandidateId,
      missionId,
      planId: 'plan-git-apply',
      title: 'Real Git candidate',
      status: 'done',
      assignedRole: 'builder',
      worktreeId: gitWorktreeDir,
      revision: rev1, // Stale metadata must not mask dirty or newer commits on disk
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });
    tasks.set(gitReviewerId, {
      id: gitReviewerId,
      missionId,
      planId: 'plan-git-apply',
      title: 'Git Reviewer',
      status: 'done',
      assignedRole: 'reviewer',
      dependsOn: [gitCandidateId],
      reviewedRevision: rev1,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });
    tasks.set(gitQaId, {
      id: gitQaId,
      missionId,
      planId: 'plan-git-apply',
      title: 'Git QA',
      status: 'done',
      assignedRole: 'qa',
      dependsOn: [gitReviewerId],
      reviewedRevision: rev1,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });

    // Make uncommitted edit in gitWorktreeDir
    fs.writeFileSync(path.join(gitWorktreeDir, 'feature.ts'), 'export const v = 2; // dirty\n');
    let dirtyErr: any = null;
    try {
      await dispatchControlPlaneTool(services, parentGrant!, 'request_workspace_apply', {
        candidateId: gitCandidateId,
        expectedRevision: rev1,
      });
    } catch (error: any) {
      dirtyErr = error;
    }
    assert(
      dirtyErr?.status === 409 && dirtyErr?.code === 'DIRTY_CANDIDATE_WORKTREE',
      'request_workspace_apply rejects dirty Git candidate worktree with 409 DIRTY_CANDIDATE_WORKTREE',
    );

    // Commit change -> rev2; stale rev1 must be rejected even though task.revision still says rev1
    await execFileAsync('git', ['add', 'feature.ts'], { cwd: gitWorktreeDir, windowsHide: true });
    await execFileAsync('git', ['commit', '-m', 'rev2'], { cwd: gitWorktreeDir, windowsHide: true });
    const rev2 = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: gitWorktreeDir, windowsHide: true })).stdout.trim();

    let staleAfterCommitErr: any = null;
    try {
      await dispatchControlPlaneTool(services, parentGrant!, 'request_workspace_apply', {
        candidateId: gitCandidateId,
        expectedRevision: rev1,
      });
    } catch (error: any) {
      staleAfterCommitErr = error;
    }
    assert(
      staleAfterCommitErr?.status === 409 && staleAfterCommitErr?.code === 'STALE_CANDIDATE_REVISION',
      'request_workspace_apply inspects live Git HEAD rather than stale task.revision metadata',
    );

    // Update Reviewer and QA to rev2 -> clean apply succeeds with immutable binding
    tasks.set(gitReviewerId, { ...tasks.get(gitReviewerId), reviewedRevision: rev2 });
    tasks.set(gitQaId, { ...tasks.get(gitQaId), reviewedRevision: rev2 });
    const gitServices: ControlPlaneServices = {
      ...services,
      workspaceManager: {
        ...workspaceManager,
        async getMission(id: string) {
          return id === missionId
            ? { id, planId: 'plan-git-apply', activeRunId: 'run-git-apply', title: 'Control plane test', status: 'running', executionMode: 'balanced' }
            : null;
        },
      },
    };
    let gitApplyEvt: any = null;
    const unsubGitEvt = eventBus.on('approval_requested', (evt) => {
      if (evt.approvalType === 'apply') gitApplyEvt = evt;
    });
    const gitApplyRes = await dispatchControlPlaneTool(gitServices, parentGrant!, 'request_workspace_apply', {
      candidateId: gitCandidateId,
      expectedRevision: rev2,
      summary: 'Clean committed candidate',
    }) as any;
    unsubGitEvt();
    assert(
      gitApplyRes.requested === true
        && gitApplyRes.planId === 'plan-git-apply'
        && gitApplyRes.runId === 'run-git-apply'
        && gitApplyEvt?.candidateBinding?.candidateId === gitCandidateId
        && gitApplyEvt?.candidateBinding?.expectedRevision === rev2
        && gitApplyEvt?.candidateBinding?.planId === 'plan-git-apply'
        && gitApplyEvt?.candidateBinding?.runId === 'run-git-apply',
      'request_workspace_apply binds { candidateId, expectedRevision, planId, runId } onto emitted apply approval',
    );
  } finally {
    fs.rmSync(gitWorktreeDir, { recursive: true, force: true });
  }

  // P1-03: Reject prose-only revision claims in resultSummary/output/result/arbitrary artifact content
  {
    const proseCandidateId = 'builder-prose-gate';
    const proseReviewerId = 'reviewer-prose-gate';
    const proseQaId = 'qa-prose-gate';
    tasks.set(proseCandidateId, {
      id: proseCandidateId,
      missionId,
      planId: 'plan-prose-gate',
      title: 'Prose gate test candidate',
      status: 'done',
      assignedRole: 'builder',
      worktreeId: '/virtual/worktree/prose-gate',
      revision: currentRevisionSha,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });
    tasks.set(proseReviewerId, {
      id: proseReviewerId,
      missionId,
      planId: 'plan-prose-gate',
      title: 'Prose-only Reviewer',
      status: 'done',
      assignedRole: 'reviewer',
      dependsOn: [proseCandidateId],
      resultSummary: JSON.stringify({ reviewedRevision: currentRevisionSha }),
      output: `{"reviewedRevision":"${currentRevisionSha}"}`,
      result: `{"targetRevision":"${currentRevisionSha}"}`,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });
    tasks.set(proseQaId, {
      id: proseQaId,
      missionId,
      planId: 'plan-prose-gate',
      title: 'Prose-only QA',
      status: 'done',
      assignedRole: 'qa',
      dependsOn: [proseReviewerId],
      resultSummary: `All checks passed for {"candidateRevision":"${currentRevisionSha}"}`,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });
    const proseServices: ControlPlaneServices = {
      ...services,
      workspaceManager: {
        ...workspaceManager,
        async listTaskAttempts(taskId: string) {
          return [{
            id: `att-${taskId}`,
            taskId,
            attemptNumber: 1,
            status: 'completed',
            resultSummary: JSON.stringify({ reviewedRevision: currentRevisionSha }),
          }];
        },
        async listArtifacts(_mId: string, opts?: { taskId?: string }) {
          return [{
            id: `art-${opts?.taskId}`,
            missionId,
            taskId: opts?.taskId,
            type: 'log',
            name: 'Model output',
            content: JSON.stringify({ reviewedRevision: currentRevisionSha }),
            metadataJson: { reviewedRevision: currentRevisionSha },
          }];
        },
      } as any,
    };

    let proseErr: any = null;
    try {
      await dispatchControlPlaneTool(proseServices, parentGrant!, 'request_workspace_apply', {
        candidateId: proseCandidateId,
        expectedRevision: currentRevisionSha,
      });
    } catch (error: any) {
      proseErr = error;
    }
    assert(
      proseErr?.status === 409 && proseErr?.code === 'QUALITY_GATE_INCOMPLETE',
      'P1-03: request_workspace_apply rejects model prose and non-review-pack artifacts as gate revision evidence',
    );

    // Server-recorded attempt/review-pack metadata is accepted
    const serverServices: ControlPlaneServices = {
      ...services,
      workspaceManager: {
        ...workspaceManager,
        async listTaskAttempts(taskId: string) {
          if (taskId === proseReviewerId) {
            return [{
              id: `att-${taskId}`,
              taskId,
              attemptNumber: 1,
              status: 'completed',
              reviewPack: { headCommitSha: currentRevisionSha },
            }];
          }
          return [];
        },
        async listArtifacts(_mId: string, opts?: { taskId?: string }) {
          if (opts?.taskId === proseQaId) {
            return [{
              id: `art-${opts?.taskId}`,
              missionId,
              taskId: opts?.taskId,
              type: 'review_pack',
              name: 'Server Review Pack',
              metadataJson: { kind: 'review_pack', reviewedRevision: currentRevisionSha },
            }];
          }
          return [];
        },
      } as any,
    };
    const serverRes = await dispatchControlPlaneTool(serverServices, parentGrant!, 'request_workspace_apply', {
      candidateId: proseCandidateId,
      expectedRevision: currentRevisionSha,
    }) as any;
    assert(
      serverRes?.requested === true && serverRes?.candidateId === proseCandidateId,
      'P1-03: request_workspace_apply accepts authoritative server attempt reviewPack and review_pack artifact metadata',
    );
  }

  // P1-04: Non-Git candidate revision digest covers canonical paths + modes + exact raw bytes (never lossy line-membership diff)
  {
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-cp-nongit-'));
    try {
      fs.mkdirSync(path.join(nonGitDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(nonGitDir, 'src', 'order.txt'), 'line-1\nline-2\n');
      const nonGitCandidateId = 'builder-nongit';
      const nonGitReviewerId = 'reviewer-nongit';
      const nonGitQaId = 'qa-nongit';
      tasks.set(nonGitCandidateId, {
        id: nonGitCandidateId,
        missionId,
        planId: 'plan-nongit',
        title: 'Non-Git candidate',
        status: 'done',
        assignedRole: 'builder',
        worktreeId: nonGitDir,
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      });
      const nonGitServices: ControlPlaneServices = {
        ...services,
        workspaceManager: {
          ...workspaceManager,
          // Simulate a stale/lossy buildTaskReviewPack contentHash; resolveCandidateRevision MUST ignore it on disk
          async buildTaskReviewPack() {
            return { contentHash: 'stale-lossy-pack-hash' };
          },
        } as any,
      };

      const revBeforeReorder = await resolveCandidateRevision(nonGitServices, missionId, tasks.get(nonGitCandidateId));
      assert(
        Boolean(revBeforeReorder) && revBeforeReorder !== 'stale-lossy-pack-hash',
        'P1-04: non-Git candidate revision ignores lossy buildTaskReviewPack hash on disk',
      );

      // Reorder identical lines -> line-membership diff would not see a change, but byte digest MUST change
      fs.writeFileSync(path.join(nonGitDir, 'src', 'order.txt'), 'line-2\nline-1\n');
      const revAfterReorder = await resolveCandidateRevision(nonGitServices, missionId, tasks.get(nonGitCandidateId));
      assert(
        Boolean(revAfterReorder) && revAfterReorder !== revBeforeReorder,
        'P1-04: non-Git candidate digest changes when identical lines are reordered',
      );

      tasks.set(nonGitReviewerId, {
        id: nonGitReviewerId,
        missionId,
        planId: 'plan-nongit',
        title: 'Non-Git Reviewer',
        status: 'done',
        assignedRole: 'reviewer',
        dependsOn: [nonGitCandidateId],
        reviewedRevision: revBeforeReorder,
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      });
      tasks.set(nonGitQaId, {
        id: nonGitQaId,
        missionId,
        planId: 'plan-nongit',
        title: 'Non-Git QA',
        status: 'done',
        assignedRole: 'qa',
        dependsOn: [nonGitReviewerId],
        reviewedRevision: revBeforeReorder,
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      });

      let reorderStaleErr: any = null;
      try {
        await dispatchControlPlaneTool(nonGitServices, parentGrant!, 'request_workspace_apply', {
          candidateId: nonGitCandidateId,
          expectedRevision: revBeforeReorder,
        });
      } catch (error: any) {
        reorderStaleErr = error;
      }
      assert(
        reorderStaleErr?.status === 409 && reorderStaleErr?.code === 'STALE_CANDIDATE_REVISION',
        'P1-04: request_workspace_apply rejects stale non-Git revision after line reordering with 409 STALE_CANDIDATE_REVISION',
      );
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  }

  // P4: Continuation barrier & plan board control-plane routes + MCP bridge
  {
    const execSqlite = new Database(':memory:');
    execSqlite.pragma('foreign_keys = ON');
    migrateDatabase(execSqlite as any);
    const executionStore = new ExecutionStore(execSqlite);
    executionStore.upsertExecutionThread({
      id: parentAgentId,
      workspaceId: 'ws-cp',
      missionId,
      mode: 'orchestrator',
      transport: 'persistent-rpc',
      runtimeType: 'codex',
      status: 'running',
      generation: 1,
    });
    executionStore.upsertExecutionThread({
      id: 'coord-other-mission-thread',
      workspaceId: 'ws-cp',
      missionId: otherMissionId,
      mode: 'orchestrator',
      transport: 'persistent-rpc',
      runtimeType: 'codex',
      status: 'running',
      generation: 1,
    });
    executionStore.upsertExecutionThread({
      id: 'coord-sibling-same-mission',
      workspaceId: 'ws-cp',
      missionId,
      mode: 'orchestrator',
      transport: 'persistent-rpc',
      runtimeType: 'codex',
      status: 'running',
      generation: 1,
    });

    executionStore.recordWorkerRun({
      id: 'wr-mcp-1',
      parentThreadId: parentAgentId,
      missionId,
      attemptId: 'att-mcp-1',
      name: 'MCP Worker 1',
      canonicalRole: 'builder',
      runtimeType: 'codex',
      status: 'running',
    });
    executionStore.recordWorkerRun({
      id: 'wr-mcp-2',
      parentThreadId: parentAgentId,
      missionId,
      attemptId: 'att-mcp-2',
      name: 'MCP Worker 2',
      canonicalRole: 'researcher',
      runtimeType: 'codex',
      status: 'running',
    });
    executionStore.recordWorkerRun({
      id: 'wr-foreign-mission',
      parentThreadId: 'coord-other-mission-thread',
      missionId: otherMissionId,
      attemptId: 'att-other-mission',
      name: 'Foreign Mission Worker',
      canonicalRole: 'builder',
      runtimeType: 'codex',
      status: 'running',
    });
    executionStore.recordWorkerRun({
      id: 'wr-sibling-thread',
      parentThreadId: 'coord-sibling-same-mission',
      missionId,
      attemptId: 'att-sibling-thread',
      name: 'Sibling Thread Worker',
      canonicalRole: 'builder',
      runtimeType: 'codex',
      status: 'running',
    });

    const boardUpdates: PlanBoardUpdateRecord[] = [];
    const barrierCallbackResults: any[] = [];
    const emittedBoardEvents: any[] = [];
    const unsubBoard = eventBus.on('plan_revised', (event) => {
      emittedBoardEvents.push(event);
    });

    const cpApp = express();
    cpApp.use(express.json());
    installControlPlaneRoutes(cpApp, {
      ...services,
      executionStore,
      onContinuationBarrierRegistered: (result) => {
        barrierCallbackResults.push(result);
      },
      onPlanBoardUpdate: (update) => {
        boardUpdates.push(update);
      },
    });
    const cpServer = cpApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => cpServer.once('listening', resolve));
    const cpAddr = cpServer.address();
    if (!cpAddr || typeof cpAddr === 'string') throw new Error('Control-plane test HTTP server failed to bind.');
    const cpOrigin = `http://127.0.0.1:${cpAddr.port}`;
    const mcpClient = new Client({ name: 'cp-v4-test', version: '1.0.0' });

    try {
      // Non-orchestrator rejected with 403 on both routes
      const resBarrierNonOrch = await fetch(`${cpOrigin}/internal/control-plane/continuation-barrier`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${researcherToken.token}` },
        body: JSON.stringify({
          coordinatorThreadId: parentAgentId,
          childAttemptIds: ['att-1'],
          condition: 'all-terminal',
        }),
      });
      assert(resBarrierNonOrch.status === 403, 'POST /internal/control-plane/continuation-barrier rejects non-orchestrator with 403');

      const resBoardNonOrch = await fetch(`${cpOrigin}/internal/control-plane/plan-board`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${researcherToken.token}` },
        body: JSON.stringify({ items: [{ title: 'Should fail' }], summary: 'nope' }),
      });
      assert(resBoardNonOrch.status === 403, 'POST /internal/control-plane/plan-board rejects non-orchestrator with 403');

      // Cross-mission coordinatorThreadId rejected with 403
      const resBarrierCrossMission = await fetch(`${cpOrigin}/internal/control-plane/continuation-barrier`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${issued.token}` },
        body: JSON.stringify({
          coordinatorThreadId: 'coord-other-mission-thread',
          childAttemptIds: ['att-1'],
          condition: 'all-terminal',
        }),
      });
      assert(resBarrierCrossMission.status === 403, 'POST /internal/control-plane/continuation-barrier rejects cross-mission thread ID with 403');

      // Unknown coordinatorThreadId rejected with 403
      const resBarrierUnknownThread = await fetch(`${cpOrigin}/internal/control-plane/continuation-barrier`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${issued.token}` },
        body: JSON.stringify({
          coordinatorThreadId: 'coord-missing',
          childAttemptIds: ['att-1'],
        }),
      });
      assert(resBarrierUnknownThread.status === 403, 'POST /internal/control-plane/continuation-barrier rejects unowned/missing thread ID with 403');

      // P1-03: Cross-mission childAttemptId rejected with 403
      const resBarrierForeignAttempt = await fetch(`${cpOrigin}/internal/control-plane/continuation-barrier`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${issued.token}` },
        body: JSON.stringify({
          coordinatorThreadId: parentAgentId,
          childAttemptIds: ['att-other-mission'],
        }),
      });
      assert(resBarrierForeignAttempt.status === 403, 'POST /internal/control-plane/continuation-barrier rejects cross-mission childAttemptId with 403');

      // P1-03: Sibling-thread (same mission, different parentThreadId) childAttemptId rejected with 403
      const resBarrierSiblingAttempt = await fetch(`${cpOrigin}/internal/control-plane/continuation-barrier`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${issued.token}` },
        body: JSON.stringify({
          coordinatorThreadId: parentAgentId,
          childAttemptIds: ['att-sibling-thread'],
        }),
      });
      assert(resBarrierSiblingAttempt.status === 403, 'POST /internal/control-plane/continuation-barrier rejects foreign-thread childAttemptId with 403');

      // P1-03: Unknown childAttemptId rejected with 400
      const resBarrierMissingAttempt = await fetch(`${cpOrigin}/internal/control-plane/continuation-barrier`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${issued.token}` },
        body: JSON.stringify({
          coordinatorThreadId: parentAgentId,
          childAttemptIds: ['att-does-not-exist'],
        }),
      });
      assert(resBarrierMissingAttempt.status === 400, 'POST /internal/control-plane/continuation-barrier rejects unknown childAttemptId with 400');

      // End-to-end via control-plane-bridge.mjs MCP client
      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const bridgeScript = path.resolve(currentDir, '../../coordination-mcp/src/control-plane-bridge.mjs');
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bridgeScript],
        env: {
          ...(process.env as Record<string, string>),
          ATRIS_CONTROL_PLANE_URL: cpOrigin,
          ATRIS_CONTROL_PLANE_TOKEN: issued.token,
          ATRIS_MANUAL_COORDINATION: '0',
          ATRIS_RUNTIME_TOKEN: '',
        },
      });
      await mcpClient.connect(transport);
      const mcpTools = (await mcpClient.listTools()).tools.map((t) => t.name);
      assert(
        mcpTools.includes('register_continuation_barrier') && mcpTools.includes('plan_board_update'),
        'control-plane-bridge.mjs exposes register_continuation_barrier and plan_board_update',
      );

      const barrierCall = await mcpClient.callTool({
        name: 'register_continuation_barrier',
        arguments: {
          coordinatorThreadId: parentAgentId,
          childAttemptIds: ['att-mcp-1', 'att-mcp-2'],
          condition: 'all-terminal',
        },
      });
      assert(barrierCall.isError !== true, 'MCP register_continuation_barrier succeeds for orchestrator-owned thread');
      const barrierResult = JSON.parse((barrierCall.content as any)[0].text);
      assert(
        barrierResult?.barrier?.coordinatorThreadId === parentAgentId
          && barrierResult?.barrier?.status === 'waiting'
          && barrierResult?.dependencies?.length === 2,
        'register_continuation_barrier persists waiting barrier and dependencies in ExecutionStore',
      );

      const boardCall = await mcpClient.callTool({
        name: 'plan_board_update',
        arguments: {
          items: [
            {
              id: 'item-1',
              title: 'Inspect Bearer leaked-item-token-abc123',
              status: 'in_progress',
              summary: 'Use sk-secret-item-999999999999',
            },
          ],
          summary: 'Summary with Authorization: Bearer leaked-summary-token-xyz789',
        },
      });
      assert(boardCall.isError !== true, 'MCP plan_board_update succeeds for orchestrator');
      const boardText = (boardCall.content as any)[0].text as string;
      assert(
        !boardText.includes('leaked-item-token-abc123')
          && !boardText.includes('sk-secret-item-999999999999')
          && !boardText.includes('leaked-summary-token-xyz789'),
        'plan_board_update redacts secrets in returned result',
      );
      assert(boardUpdates.length === 1, 'plan_board_update invokes persistence callback');
      const persistedBoardJson = JSON.stringify(boardUpdates[0]);
      assert(
        !persistedBoardJson.includes('leaked-item-token-abc123')
          && !persistedBoardJson.includes('sk-secret-item-999999999999')
          && !persistedBoardJson.includes('leaked-summary-token-xyz789'),
        'plan_board_update redacts item text and summary before persisting',
      );
      const emittedBoardJson = JSON.stringify(emittedBoardEvents);
      assert(
        emittedBoardEvents.length >= 1
          && !emittedBoardJson.includes('leaked-item-token-abc123')
          && !emittedBoardJson.includes('leaked-summary-token-xyz789'),
        'plan_board_update redacts item text and summary before emitting on eventBus',
      );
      assert(
        barrierCallbackResults.length === 1
          && barrierCallbackResults[0]?.barrier?.coordinatorThreadId === parentAgentId,
        'P1-03: /internal/control-plane/continuation-barrier invokes onContinuationBarrierRegistered',
      );

      // P1-08: Redact BEFORE truncating across 4,000-char summary and item title/detail/owner boundaries
      const boundaryPadding = 'X'.repeat(3_980);
      const boundarySecretSummary = `${boundaryPadding}-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretkeymaterial\n-----END RSA PRIVATE KEY-----`;
      const boundaryBoardRes = await fetch(`${cpOrigin}/internal/control-plane/plan-board`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${issued.token}` },
        body: JSON.stringify({
          items: [
            {
              id: 'item-boundary',
              title: `${'T'.repeat(228)}sk-proj-titleboundarysecret12345`,
              detail: `${'D'.repeat(990)}Authorization: Bearer detailboundarysecret999`,
              owner: `${'O'.repeat(118)}ghp_ownerboundarysecret123456`,
            },
          ],
          summary: boundarySecretSummary,
        }),
      });
      assert(boundaryBoardRes.status === 200, 'P1-08: /internal/control-plane/plan-board accepts oversized input with boundary secrets');
      const boundaryBoardJson = await boundaryBoardRes.json() as any;
      const boundarySummary = String(boundaryBoardJson?.result?.summary || '');
      const boundaryItem = boundaryBoardJson?.result?.items?.[0] || {};
      assert(
        !boundarySummary.includes('BEGIN RSA PRIVATE KEY')
          && !boundarySummary.includes('secretkeymaterial')
          && boundarySummary.includes('[REDACTED_SECRET]')
          && boundarySummary.length <= 4_000,
        'P1-08: plan-board summary redacts PEM key spanning 4000-char boundary BEFORE truncating',
      );
      assert(
        !String(boundaryItem.title || '').includes('titleboundarysecret12345')
          && !String(boundaryItem.detail || '').includes('detailboundarysecret999')
          && !String(boundaryItem.owner || '').includes('ownerboundarysecret123456'),
        'P1-08: plan-board item title, detail, and owner redact secrets BEFORE truncating',
      );
    } finally {
      unsubBoard();
      await mcpClient.close().catch(() => undefined);
      await new Promise<void>((resolve) => cpServer.close(() => resolve()));
      execSqlite.close();
    }
  }

  grants.revokeAgent(parentAgentId);
  assert(grants.authorize(`Bearer ${issued.token}`) === null, 'Agent grant is revoked when its runtime session ends');

  coordination.close();
  sqlite.close();

  console.log(`\nControl Plane Test Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests().catch((error) => {
  console.error('Control plane test execution error:', error);
  process.exit(1);
});

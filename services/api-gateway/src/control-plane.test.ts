import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '@atris-agent-code/database';
import type { AtrisDatabase } from '@atris-agent-code/database';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import { CoordinationMCP } from '@atris-agent-code/coordination-mcp';
import { ControlPlaneGrantRegistry } from './control-plane-grants';
import { dispatchControlPlaneTool, type ControlPlaneServices } from './control-plane-router';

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
  const grants = new ControlPlaneGrantRegistry();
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

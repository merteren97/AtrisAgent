import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { DATABASE_SCHEMA_VERSION, migrateDatabase } from './migrations';

const sqlite = new Database(':memory:');
sqlite.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE workspaces (id TEXT PRIMARY KEY);
  CREATE TABLE missions (id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id));
  CREATE TABLE mission_events (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
    task_id TEXT, agent_instance_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
    task_id TEXT, run_id TEXT, type TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    status TEXT DEFAULT 'pending', decided_by TEXT, created_at TEXT NOT NULL, decided_at TEXT);
  CREATE TABLE resource_leases (
    id TEXT PRIMARY KEY, resource_type TEXT NOT NULL, resource_id TEXT NOT NULL,
    held_by_agent_id TEXT NOT NULL, expires_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL,
    status TEXT DEFAULT 'active', metadata TEXT);
  CREATE TABLE agent_instances (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL REFERENCES missions(id), role TEXT NOT NULL,
    model_profile_id TEXT DEFAULT '', account_profile_id TEXT DEFAULT '', runtime_adapter_id TEXT DEFAULT '',
    session_id TEXT, status TEXT DEFAULT 'idle', created_at TEXT NOT NULL);
  CREATE TABLE team_templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', is_default INTEGER DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE tasks (id TEXT PRIMARY KEY, mission_id TEXT NOT NULL REFERENCES missions(id), title TEXT NOT NULL);
  CREATE TABLE worktrees (id TEXT PRIMARY KEY, mission_id TEXT NOT NULL REFERENCES missions(id), task_id TEXT NOT NULL, branch_name TEXT NOT NULL, path TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
  INSERT INTO workspaces (id) VALUES ('workspace-1');
  INSERT INTO missions (id, workspace_id) VALUES ('mission-1', 'workspace-1');
  INSERT INTO mission_events (id, mission_id, type, payload, created_at) VALUES
    ('event-2', 'mission-1', 'agent_started', '{"id":"event-2"}', '2026-01-01T00:00:01.000Z'),
    ('event-1', 'mission-1', 'mission_started', '{"id":"event-1"}', '2026-01-01T00:00:00.000Z');
  INSERT INTO approvals (id, mission_id, type, status, created_at)
    VALUES ('approval-1', 'mission-1', 'apply', 'processing', '2026-01-01T00:00:00.000Z');
`);

migrateDatabase(sqlite as any);
migrateDatabase(sqlite as any);

assert.equal(sqlite.pragma('user_version', { simple: true }), DATABASE_SCHEMA_VERSION);
assert.deepEqual(sqlite.prepare('SELECT id, sequence, schema_version FROM mission_events ORDER BY sequence').all(), [
  { id: 'event-1', sequence: 1, schema_version: 1 },
  { id: 'event-2', sequence: 2, schema_version: 1 },
]);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('conversation_turns', 'mission_runs', 'mission_commands', 'approval_operations', 'mission_completions', 'runtime_telemetry', 'task_attempts')").get() as { count: number }).count, 7);
assert.equal((sqlite.prepare('SELECT COUNT(*) AS count FROM mission_events').get() as { count: number }).count, 2);
assert.ok((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('mission_commands') WHERE name IN ('claimed_at', 'attempt_count', 'request_hash')").get() as { count: number }).count === 3);
assert.ok((sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'idx_mission_runs_one_active'").get() as { count: number }).count === 1);
assert.equal((sqlite.prepare("SELECT status FROM approvals WHERE id = 'approval-1'").get() as { status: string }).status, 'reconcile_required');
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'idx_runtime_telemetry_mission_recorded'").get() as { count: number }).count, 1);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('approval_operations') WHERE name IN ('operation_type', 'resource_id', 'idempotency_key', 'result', 'reconciled_at', 'reconcile_attempts')").get() as { count: number }).count, 6);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('mission_completions') WHERE name IN ('run_id', 'turn_id')").get() as { count: number }).count, 2);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('approvals') WHERE name IN ('requested_decision', 'claimed_at', 'attempt_count', 'execution_error')").get() as { count: number }).count, 4);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'idx_resource_leases_active_resource'").get() as { count: number }).count, 1);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'agent_messages'").get() as { count: number }).count, 1);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('agent_instances') WHERE name IN ('task_id', 'parent_agent_id', 'display_name', 'specialty', 'spawn_reason', 'status_message', 'progress', 'workspace_mode', 'started_at', 'completed_at')").get() as { count: number }).count, 10);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('agent_instances') WHERE name = 'profile_id'").get() as { count: number }).count, 1);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('agent_instances') WHERE name = 'agent_profile_id'").get() as { count: number }).count, 1);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('tasks') WHERE name = 'agent_profile_id'").get() as { count: number }).count, 1);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('tasks') WHERE name IN ('specialty', 'route_preference')").get() as { count: number }).count, 2);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('task_attempts') WHERE name = 'agent_profile_id'").get() as { count: number }).count, 1);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('agent_profiles', 'agent_profile_bindings')").get() as { count: number }).count, 2);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('agent_profiles') WHERE name IN ('id', 'name', 'role', 'instructions', 'capabilities', 'specialty', 'description', 'route_policy', 'allowed_route_policy', 'is_default', 'archived_at', 'created_at', 'updated_at')").get() as { count: number }).count, 13);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('agent_profile_bindings') WHERE name IN ('id', 'scope_type', 'scope_id', 'role', 'profile_id', 'override', 'is_default', 'created_at', 'updated_at')").get() as { count: number }).count, 9);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name IN ('idx_agent_profiles_role_default', 'idx_agent_profile_bindings_scope_role_profile', 'idx_agent_profile_bindings_scope_role_default')").get() as { count: number }).count, 3);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('task_attempts') WHERE name IN ('runtime_session_id', 'heartbeat_at', 'lease_expires_at', 'retryable', 'claimed_at')").get() as { count: number }).count, 5);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('task_attempts') WHERE name IN ('route_adapter_id', 'route_provider', 'route_account_profile_id', 'route_model_catalog_id', 'route_runtime_model_id', 'route_reasoning_level', 'route_source', 'route_selection_mode', 'provider_session_id')").get() as { count: number }).count, 9);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('team_templates') WHERE name IN ('max_parallel_agents', 'worker_pools')").get() as { count: number }).count, 2);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name IN ('idx_task_attempts_task_number', 'idx_task_attempts_active_lease')").get() as { count: number }).count, 2);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'deletion_operations'").get() as { count: number }).count, 1);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('deletion_operations') WHERE name IN ('target_type', 'target_id', 'remove_memory', 'phase', 'manifest', 'progress', 'error', 'owner_token', 'lease_expires_at', 'created_at', 'updated_at', 'completed_at')").get() as { count: number }).count, 12);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('tasks') WHERE name = 'target_descriptor'").get() as { count: number }).count, 1);
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('worktrees') WHERE name IN ('isolation_kind', 'canonical_container', 'target_name', 'target_path', 'applied_operation_key', 'target_descriptor')").get() as { count: number }).count, 6);
sqlite.prepare(`INSERT INTO resource_leases
  (id, resource_type, resource_id, held_by_agent_id, expires_at, heartbeat_at, status)
  VALUES ('lease-1', 'workspace', 'main', 'agent-1', '2099-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'active')`).run();
assert.throws(() => sqlite.prepare(`INSERT INTO resource_leases
  (id, resource_type, resource_id, held_by_agent_id, expires_at, heartbeat_at, status)
  VALUES ('lease-2', 'workspace', 'main', 'agent-2', '2099-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'active')`).run());
sqlite.prepare("UPDATE approvals SET status = 'processing' WHERE id = 'approval-1'").run();
sqlite.prepare("INSERT INTO approval_operations (approval_id, decision, status, started_at) VALUES ('approval-1', 'approved', 'applying', 'now')").run();
sqlite.pragma('user_version = 3');
migrateDatabase(sqlite as any);
assert.equal((sqlite.prepare("SELECT status FROM approval_operations WHERE approval_id = 'approval-1'").get() as { status: string }).status, 'reconcile_required');
assert.equal((sqlite.prepare("SELECT status FROM approvals WHERE id = 'approval-1'").get() as { status: string }).status, 'reconcile_required');
assert.throws(() => sqlite.prepare(`INSERT INTO mission_events
  (id, mission_id, type, payload, sequence, schema_version, created_at) VALUES ('duplicate-sequence', 'mission-1', 'x', '{}', 1, 1, 'now')`).run());

sqlite.prepare(`INSERT INTO agent_profiles
  (id, name, role, instructions, capabilities, is_default, created_at, updated_at)
  VALUES ('global-builder', 'Global Builder', 'builder', '', '[]', 1, 'now', 'now')`).run();
assert.throws(() => sqlite.prepare(`INSERT INTO agent_profiles
  (id, name, role, instructions, capabilities, is_default, created_at, updated_at)
  VALUES ('second-builder', 'Second Builder', 'builder', '', '[]', 1, 'now', 'now')`).run());
sqlite.prepare(`INSERT INTO agent_profile_bindings
  (id, scope_type, scope_id, role, profile_id, is_default, created_at, updated_at)
  VALUES ('workspace-builder', 'workspace', 'workspace-1', 'builder', 'global-builder', 1, 'now', 'now')`).run();
assert.throws(() => sqlite.prepare(`INSERT INTO agent_profile_bindings
  (id, scope_type, scope_id, role, profile_id, is_default, created_at, updated_at)
  VALUES ('workspace-builder-2', 'workspace', 'workspace-1', 'builder', 'global-builder', 1, 'now', 'now')`).run());
assert.throws(() => sqlite.prepare(`INSERT INTO agent_profile_bindings
  (id, scope_type, scope_id, role, profile_id, is_default, created_at, updated_at)
  VALUES ('wrong-role-binding', 'workspace', 'workspace-1', 'reviewer', 'global-builder', 0, 'now', 'now')`).run());
assert.throws(() => sqlite.prepare("UPDATE agent_profiles SET role = 'reviewer' WHERE id = 'global-builder'").run());
sqlite.prepare("DELETE FROM missions WHERE id = 'mission-1'").run();
sqlite.prepare("DELETE FROM workspaces WHERE id = 'workspace-1'").run();
assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM agent_profiles WHERE id = 'global-builder'").get() as { count: number }).count, 1);

sqlite.close();

const sqliteWithoutApprovals = new Database(':memory:');
sqliteWithoutApprovals.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE workspaces (id TEXT PRIMARY KEY);
  CREATE TABLE missions (id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id));
  CREATE TABLE mission_events (
    id TEXT PRIMARY KEY, mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
    task_id TEXT, agent_instance_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
`);
assert.doesNotThrow(() => migrateDatabase(sqliteWithoutApprovals as any));
assert.equal(sqliteWithoutApprovals.pragma('user_version', { simple: true }), DATABASE_SCHEMA_VERSION);
assert.equal((sqliteWithoutApprovals.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('agent_profiles', 'agent_profile_bindings', 'turn_directives', 'orchestrator_settings')").get() as { count: number }).count, 4);
sqliteWithoutApprovals.close();

// Single-DDL parity: migrating a completely empty database creates all base + migrated tables.
const emptyDb = new Database(':memory:');
assert.doesNotThrow(() => migrateDatabase(emptyDb as any));
assert.equal((emptyDb.prepare("SELECT count(*) AS count FROM pragma_table_info('planning_share_outbox')").get() as { count: number }).count, 6);
assert.equal((emptyDb.prepare("SELECT count(*) AS count FROM pragma_table_info('planning_workspace_links') WHERE name = 'local_plan_id'").get() as { count: number }).count, 1);
assert.equal((emptyDb.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'idx_planning_workspace_links_local_plan'").get() as { count: number }).count, 1);
emptyDb.exec('DROP TABLE planning_share_outbox; PRAGMA user_version = 25');
assert.doesNotThrow(() => migrateDatabase(emptyDb as any));
assert.equal(emptyDb.pragma('user_version', { simple: true }), DATABASE_SCHEMA_VERSION);
emptyDb.exec('DROP TABLE planning_workspace_links; PRAGMA user_version = 26');
migrateDatabase(emptyDb as any);
assert.equal(emptyDb.pragma('user_version', { simple: true }), DATABASE_SCHEMA_VERSION);
assert.equal((emptyDb.prepare("SELECT count(*) AS count FROM pragma_table_info('planning_workspace_links') WHERE pk > 0").get() as { count: number }).count, 3);
assert.equal((emptyDb.prepare("SELECT count(*) AS count FROM pragma_table_info('planning_share_outbox') WHERE pk > 0").get() as { count: number }).count, 2);
assert.equal(emptyDb.pragma('user_version', { simple: true }), DATABASE_SCHEMA_VERSION);

// v27 -> v28 upgrade path: adds local_plan_id, partial unique index, and dispatched column.
const v27Db = new Database(':memory:');
migrateDatabase(v27Db as any);
v27Db.exec(`
  DROP TABLE planning_workspace_links;
  DROP TABLE planning_share_outbox;
  CREATE TABLE planning_workspace_links (
    user_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    shared_plan_id TEXT NOT NULL,
    PRIMARY KEY (user_id, workspace_id, shared_plan_id)
  );
  CREATE TABLE planning_share_outbox (
    user_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    base_revision INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (user_id, plan_id)
  );
  INSERT INTO workspaces (id, name, path, git_initialized, created_at, updated_at) VALUES ('ws-27', 'WS', '/tmp/ws', 0, 'now', 'now');
  INSERT INTO planning_workspace_links (user_id, workspace_id, shared_plan_id) VALUES ('u1', 'ws-27', 'shared-1');
  INSERT INTO planning_share_outbox (user_id, plan_id, operation_id, base_revision, payload) VALUES ('u1', 'shared-1', 'op-1', 1, '{}');
  PRAGMA user_version = 27;
`);
migrateDatabase(v27Db as any);
assert.equal(v27Db.pragma('user_version', { simple: true }), DATABASE_SCHEMA_VERSION);
assert.equal((v27Db.prepare("SELECT count(*) AS count FROM pragma_table_info('planning_workspace_links') WHERE name = 'local_plan_id'").get() as { count: number }).count, 1);
assert.equal((v27Db.prepare("SELECT count(*) AS count FROM pragma_table_info('planning_share_outbox') WHERE name = 'dispatched'").get() as { count: number }).count, 1);
assert.equal((v27Db.prepare("SELECT dispatched FROM planning_share_outbox WHERE user_id = 'u1' AND plan_id = 'shared-1'").get() as { dispatched: number }).dispatched, 0);
assert.equal((v27Db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'idx_planning_workspace_links_local_plan'").get() as { count: number }).count, 1);
v27Db.prepare("INSERT INTO planning_workspace_links (user_id, workspace_id, shared_plan_id, local_plan_id) VALUES ('u1', 'ws-27', 'shared-2', 'local-1')").run();
assert.throws(() => v27Db.prepare("INSERT INTO planning_workspace_links (user_id, workspace_id, shared_plan_id, local_plan_id) VALUES ('u1', 'ws-27', 'shared-3', 'local-1')").run());
v27Db.close();
const expectedTables = [
  'workspaces', 'missions', 'tasks', 'account_profiles', 'team_templates', 'team_roles',
  'execution_policies', 'approvals', 'approval_operations', 'mission_completions',
  'mission_events', 'task_dependencies', 'task_attempts', 'model_profiles',
  'agent_instances', 'resource_leases', 'artifacts', 'usage_snapshots',
  'worktrees', 'checkpoints', 'conversation_turns', 'mission_runs', 'mission_commands',
  'turn_directives', 'orchestrator_settings',
  'execution_threads', 'execution_sessions', 'worker_runs',
  'continuation_barriers', 'continuation_dependencies', 'continuation_operations',
  'permission_preferences', 'execution_policy_snapshots',
];
const createdCount = (emptyDb.prepare(
  `SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN (${expectedTables.map(() => '?').join(', ')})`,
).get(...expectedTables) as { count: number }).count;
assert.equal(createdCount, expectedTables.length, 'empty DB migration creates all base and versioned tables');
assert.equal((emptyDb.prepare(
  "SELECT COUNT(*) AS count FROM pragma_table_info('turn_directives') WHERE name IN ('id', 'mission_id', 'turn_id', 'target_agent_id', 'delivery', 'content', 'attachment_ids_json', 'status', 'created_at', 'applied_at')",
).get() as { count: number }).count, 10);
assert.equal((emptyDb.prepare(
  "SELECT COUNT(*) AS count FROM pragma_table_info('orchestrator_settings') WHERE name IN ('key', 'value_json', 'updated_at')",
).get() as { count: number }).count, 3);
const expectedPerfIndexes = [
  'idx_missions_workspace_updated',
  'idx_mission_events_mission_type_sequence',
  'idx_conversation_turns_mission_created',
  'idx_mission_runs_mission_started',
  'idx_task_attempts_mission',
  'idx_usage_snapshots_mission',
  'idx_team_roles_template_role',
  'idx_worker_runs_parent',
  'idx_worker_runs_status',
  'idx_worker_runs_attempt',
  'idx_worker_runs_legacy_source_key',
  'idx_continuation_barriers_thread',
  'idx_continuation_ops_status',
  'idx_continuation_ops_barrier',
  'idx_permission_prefs_workspace',
  'idx_execution_sessions_thread',
  'idx_execution_policy_snapshots_thread',
  'idx_execution_policy_snapshots_worker',
];
assert.equal((emptyDb.prepare(
  `SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name IN (${expectedPerfIndexes.map(() => '?').join(', ')})`,
).get(...expectedPerfIndexes) as { count: number }).count, expectedPerfIndexes.length);
emptyDb.close();

// v30 -> v31 upgrade path: creates all 8 durable execution/policy tables without losing existing data, and is idempotent.
{
  const v30Db = new Database(':memory:');
  migrateDatabase(v30Db as any);
  v30Db.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO workspaces (id, name, path, git_initialized, created_at, updated_at)
      VALUES ('ws-30', 'WS 30', '/tmp/ws-30', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO missions (id, workspace_id, title, created_at, updated_at)
      VALUES ('mission-30', 'ws-30', 'Existing v30 mission', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    DROP TABLE execution_policy_snapshots;
    DROP TABLE permission_preferences;
    DROP TABLE continuation_operations;
    DROP TABLE continuation_dependencies;
    DROP TABLE continuation_barriers;
    DROP TABLE worker_runs;
    DROP TABLE execution_sessions;
    DROP TABLE execution_threads;
    PRAGMA user_version = 30;
  `);

  migrateDatabase(v30Db as any);
  migrateDatabase(v30Db as any);
  assert.equal(v30Db.pragma('user_version', { simple: true }), 31);
  assert.equal(
    (v30Db.prepare("SELECT title FROM missions WHERE id = 'mission-30'").get() as { title: string }).title,
    'Existing v30 mission',
    'v30 -> v31 migration preserves existing mission data',
  );

  const v31Tables = [
    'execution_threads', 'execution_sessions', 'worker_runs',
    'continuation_barriers', 'continuation_dependencies', 'continuation_operations',
    'permission_preferences', 'execution_policy_snapshots',
  ];
  assert.equal(
    (v30Db.prepare(
      `SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN (${v31Tables.map(() => '?').join(', ')})`,
    ).get(...v31Tables) as { count: number }).count,
    v31Tables.length,
  );

  // Verify foreign-key cascades & unique invariants on v31 tables.
  v30Db.prepare(`INSERT INTO execution_threads
    (id, workspace_id, runtime_type, created_at, updated_at)
    VALUES ('thread-1', 'ws-30', 'codex', 'now', 'now')`).run();
  v30Db.prepare(`INSERT INTO execution_sessions
    (id, thread_id, runtime_type, transport, started_at)
    VALUES ('sess-1', 'thread-1', 'codex', 'persistent-rpc', 'now')`).run();
  v30Db.prepare(`INSERT INTO worker_runs
    (id, parent_thread_id, attempt_id, name, canonical_role, runtime_type, created_at, updated_at)
    VALUES ('wr-1', 'thread-1', 'att-1', 'Worker 1', 'researcher', 'codex', 'now', 'now'),
           ('wr-2', 'thread-1', 'att-2', 'Worker 2', 'reviewer', 'claude_code', 'now', 'now')`).run();
  v30Db.prepare(`INSERT INTO worker_runs
    (id, parent_thread_id, attempt_id, name, canonical_role, runtime_type, legacy_source_key, created_at, updated_at)
    VALUES ('wr-3', 'thread-1', 'att-3', 'Legacy 1', 'researcher', 'codex', 'legacy:1', 'now', 'now')`).run();
  assert.throws(() => v30Db.prepare(`INSERT INTO worker_runs
    (id, parent_thread_id, attempt_id, name, canonical_role, runtime_type, legacy_source_key, created_at, updated_at)
    VALUES ('wr-4', 'thread-1', 'att-4', 'Legacy Dup', 'researcher', 'codex', 'legacy:1', 'now', 'now')`).run());

  v30Db.prepare(`INSERT INTO continuation_barriers
    (id, coordinator_thread_id, created_at, updated_at)
    VALUES ('bar-1', 'thread-1', 'now', 'now')`).run();
  v30Db.prepare(`INSERT INTO continuation_dependencies
    (barrier_id, child_attempt_id) VALUES ('bar-1', 'att-1')`).run();
  v30Db.prepare(`INSERT INTO continuation_operations
    (id, barrier_id, coordinator_thread_id, generation, created_at, updated_at)
    VALUES ('op-1', 'bar-1', 'thread-1', 1, 'now', 'now')`).run();
  assert.throws(() => v30Db.prepare(`INSERT INTO continuation_operations
    (id, barrier_id, coordinator_thread_id, generation, created_at, updated_at)
    VALUES ('op-2', 'bar-1', 'thread-1', 1, 'now', 'now')`).run());

  v30Db.prepare("DELETE FROM execution_threads WHERE id = 'thread-1'").run();
  assert.equal((v30Db.prepare("SELECT COUNT(*) AS count FROM execution_sessions WHERE thread_id = 'thread-1'").get() as { count: number }).count, 0);
  v30Db.prepare("DELETE FROM continuation_barriers WHERE id = 'bar-1'").run();
  assert.equal((v30Db.prepare("SELECT COUNT(*) AS count FROM continuation_dependencies WHERE barrier_id = 'bar-1'").get() as { count: number }).count, 0);
  assert.equal((v30Db.prepare("SELECT COUNT(*) AS count FROM continuation_operations WHERE barrier_id = 'bar-1'").get() as { count: number }).count, 0);

  v30Db.close();
}

console.log('[PASS] migrations preserve data, backfill stable sequences, enforce uniqueness, and are idempotent');

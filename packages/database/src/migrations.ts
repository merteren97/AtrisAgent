export interface SQLiteMigrationDatabase {
  exec(sql: string): unknown;
  pragma(source: string, options?: { simple?: boolean }): unknown;
  prepare(sql: string): { all(...params: unknown[]): unknown[]; run(...params: unknown[]): unknown };
  transaction<T extends (...args: any[]) => any>(fn: T): T;
}

export const DATABASE_SCHEMA_VERSION = 31;

const createPlanningWorkspaceLinks = `
  CREATE TABLE IF NOT EXISTS planning_workspace_links (
    user_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    shared_plan_id TEXT NOT NULL,
    local_plan_id TEXT,
    PRIMARY KEY (user_id, workspace_id, shared_plan_id)
  );
`;

const createPlanningShareOutbox = `
  CREATE TABLE IF NOT EXISTS planning_share_outbox (
    user_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    base_revision INTEGER NOT NULL,
    payload TEXT NOT NULL,
    dispatched INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, plan_id)
  );
`;

const createExecutionAndPolicySchema = `
  CREATE TABLE IF NOT EXISTS execution_threads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mission_id TEXT,
    manual_conversation_id TEXT,
    parent_thread_id TEXT,
    mode TEXT NOT NULL DEFAULT 'direct' CHECK (mode IN ('direct', 'orchestrator')),
    transport TEXT NOT NULL DEFAULT 'interactive-pty',
    runtime_type TEXT NOT NULL,
    catalog_id TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    generation INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS execution_sessions (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES execution_threads(id) ON DELETE CASCADE,
    runtime_type TEXT NOT NULL,
    provider_session_id TEXT,
    transport TEXT NOT NULL,
    policy_fingerprint TEXT,
    generation INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active',
    started_at TEXT NOT NULL,
    ended_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_execution_sessions_thread
    ON execution_sessions(thread_id);

  CREATE TABLE IF NOT EXISTS worker_runs (
    id TEXT PRIMARY KEY,
    parent_thread_id TEXT NOT NULL,
    mission_id TEXT,
    task_id TEXT,
    attempt_id TEXT NOT NULL,
    name TEXT NOT NULL,
    canonical_role TEXT NOT NULL,
    runtime_type TEXT NOT NULL,
    model_id TEXT,
    model_display_name TEXT,
    origin TEXT NOT NULL DEFAULT 'managed',
    authority TEXT NOT NULL DEFAULT 'controlled',
    access_mode TEXT NOT NULL DEFAULT 'read-only',
    isolation TEXT NOT NULL DEFAULT 'shared',
    worktree_path TEXT,
    status TEXT NOT NULL DEFAULT 'starting',
    outcome TEXT,
    error TEXT,
    legacy_source_key TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_worker_runs_parent
    ON worker_runs(parent_thread_id);
  CREATE INDEX IF NOT EXISTS idx_worker_runs_status
    ON worker_runs(status);
  CREATE INDEX IF NOT EXISTS idx_worker_runs_attempt
    ON worker_runs(attempt_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_runs_legacy_source_key
    ON worker_runs(legacy_source_key) WHERE legacy_source_key IS NOT NULL;

  CREATE TABLE IF NOT EXISTS continuation_barriers (
    id TEXT PRIMARY KEY,
    mission_id TEXT,
    coordinator_thread_id TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 1,
    condition TEXT NOT NULL DEFAULT 'all-terminal',
    status TEXT NOT NULL DEFAULT 'waiting',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_continuation_barriers_thread
    ON continuation_barriers(coordinator_thread_id);

  CREATE TABLE IF NOT EXISTS continuation_dependencies (
    barrier_id TEXT NOT NULL REFERENCES continuation_barriers(id) ON DELETE CASCADE,
    child_attempt_id TEXT NOT NULL,
    terminal_status TEXT,
    completed_at TEXT,
    PRIMARY KEY (barrier_id, child_attempt_id)
  );

  CREATE TABLE IF NOT EXISTS continuation_operations (
    id TEXT PRIMARY KEY,
    barrier_id TEXT NOT NULL REFERENCES continuation_barriers(id) ON DELETE CASCADE,
    coordinator_thread_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'claimed', 'dispatched', 'delivered', 'reconcile_required', 'cancelled', 'failed')),
    provider_turn_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_continuation_ops_status
    ON continuation_operations(status);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_continuation_ops_barrier
    ON continuation_operations(barrier_id);

  CREATE TABLE IF NOT EXISTS permission_preferences (
    scope_key TEXT PRIMARY KEY,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('workspace', 'manual_agent', 'mission', 'thread')),
    workspace_id TEXT,
    session_id TEXT,
    runtime_type TEXT,
    requested_mode TEXT NOT NULL DEFAULT 'supervised',
    full_access_confirmed_json TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_permission_prefs_workspace
    ON permission_preferences(workspace_id);

  CREATE TABLE IF NOT EXISTS execution_policy_snapshots (
    id TEXT PRIMARY KEY,
    thread_id TEXT,
    worker_run_id TEXT,
    mission_id TEXT,
    requested_mode TEXT NOT NULL,
    effective_mode TEXT NOT NULL,
    canonical_role TEXT NOT NULL,
    policy_json TEXT NOT NULL,
    policy_fingerprint TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_execution_policy_snapshots_thread
    ON execution_policy_snapshots(thread_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_execution_policy_snapshots_worker
    ON execution_policy_snapshots(worker_run_id, created_at);
`;

function hasColumn(sqlite: SQLiteMigrationDatabase, table: string, column: string): boolean {
  return sqlite.prepare(`PRAGMA table_info(${table})`).all()
    .some((row) => (row as { name?: string }).name === column);
}

function hasTable(sqlite: SQLiteMigrationDatabase, table: string): boolean {
  return sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").all(table).length > 0;
}

function ensurePerformanceIndexes(sqlite: SQLiteMigrationDatabase): void {
  if (hasTable(sqlite, 'missions') && hasColumn(sqlite, 'missions', 'workspace_id') && hasColumn(sqlite, 'missions', 'updated_at')) {
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_missions_workspace_updated ON missions(workspace_id, updated_at)');
  }
  if (hasTable(sqlite, 'mission_events') && hasColumn(sqlite, 'mission_events', 'mission_id') && hasColumn(sqlite, 'mission_events', 'type') && hasColumn(sqlite, 'mission_events', 'sequence')) {
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_mission_events_mission_type_sequence ON mission_events(mission_id, type, sequence)');
  }
  if (hasTable(sqlite, 'manual_conversations') && hasColumn(sqlite, 'manual_conversations', 'workspace_id') && hasColumn(sqlite, 'manual_conversations', 'created_at')) {
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_manual_conversations_workspace_created ON manual_conversations(workspace_id, created_at)');
  }
  if (hasTable(sqlite, 'conversation_turns') && hasColumn(sqlite, 'conversation_turns', 'mission_id') && hasColumn(sqlite, 'conversation_turns', 'created_at')) {
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_conversation_turns_mission_created ON conversation_turns(mission_id, created_at)');
  }
  if (hasTable(sqlite, 'mission_runs') && hasColumn(sqlite, 'mission_runs', 'mission_id') && hasColumn(sqlite, 'mission_runs', 'started_at')) {
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_mission_runs_mission_started ON mission_runs(mission_id, started_at)');
  }
  if (hasTable(sqlite, 'task_attempts') && hasColumn(sqlite, 'task_attempts', 'mission_id')) {
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_task_attempts_mission ON task_attempts(mission_id)');
  }
  if (hasTable(sqlite, 'usage_snapshots') && hasColumn(sqlite, 'usage_snapshots', 'mission_id')) {
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_usage_snapshots_mission ON usage_snapshots(mission_id)');
  }
  if (hasTable(sqlite, 'team_roles') && hasColumn(sqlite, 'team_roles', 'template_id') && hasColumn(sqlite, 'team_roles', 'role')) {
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_team_roles_template_role ON team_roles(template_id, role)');
  }
}

/**
 * Single schema authority: ensures all base tables exist before incremental
 * versioned migrations run. Safe and idempotent on both fresh and legacy DBs.
 */
function ensureBaseSchema(sqlite: SQLiteMigrationDatabase): void {
  sqlite.exec(createPlanningShareOutbox);
  sqlite.exec(createPlanningWorkspaceLinks);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      path TEXT NOT NULL DEFAULT '',
      git_initialized INTEGER NOT NULL DEFAULT 0,
      last_opened_at TEXT,
      last_team_template_id TEXT,
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS missions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      team_template_id TEXT NOT NULL DEFAULT '',
      plan_id TEXT,
      execution_mode TEXT NOT NULL DEFAULT 'balanced',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      plan_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'planned',
      priority TEXT NOT NULL DEFAULT 'medium',
      assigned_agent_id TEXT,
      assigned_role TEXT,
      required_capabilities TEXT NOT NULL DEFAULT '[]',
      depends_on TEXT NOT NULL DEFAULT '[]',
      worktree_id TEXT,
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS account_profiles (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      runtime_type TEXT NOT NULL,
      profile_name TEXT NOT NULL,
      auth_status TEXT NOT NULL DEFAULT 'not_installed',
      config_dir TEXT NOT NULL DEFAULT '',
      supported_models TEXT NOT NULL DEFAULT '[]',
      usage_scope TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS team_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      max_parallel_agents INTEGER,
      worker_pools TEXT,
      is_default INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS team_roles (
      id TEXT PRIMARY KEY,
      template_id TEXT NOT NULL REFERENCES team_templates(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      model_profile_id TEXT DEFAULT '',
      account_profile_id TEXT DEFAULT '',
      default_capabilities TEXT NOT NULL DEFAULT '[]',
      access_level TEXT NOT NULL DEFAULT 'read'
    );

    CREATE TABLE IF NOT EXISTS execution_policies (
      id TEXT PRIMARY KEY,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      role TEXT NOT NULL,
      model_catalog_id TEXT,
      account_profile_id TEXT,
      reasoning_level TEXT,
      fallback_catalog_ids TEXT NOT NULL DEFAULT '[]',
      selection_mode TEXT NOT NULL DEFAULT 'auto',
      source TEXT NOT NULL DEFAULT 'team_template',
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_execution_policies_scope_role
      ON execution_policies(scope_type, scope_id, role);

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      task_id TEXT,
      run_id TEXT,
      type TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT DEFAULT 'pending',
      decided_by TEXT,
      requested_decision TEXT,
      claimed_at TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      execution_error TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT
    );

    CREATE TABLE IF NOT EXISTS approval_operations (
      approval_id TEXT PRIMARY KEY REFERENCES approvals(id) ON DELETE CASCADE,
      decision TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      error TEXT
    );

    CREATE TABLE IF NOT EXISTS mission_completions (
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      plan_id TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT,
      tasks_completed INTEGER NOT NULL,
      total_tasks INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY (mission_id, plan_id)
    );

    CREATE TABLE IF NOT EXISTS mission_events (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      task_id TEXT,
      agent_instance_id TEXT,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mission_events_mission_created ON mission_events(mission_id, created_at);

    CREATE TABLE IF NOT EXISTS task_dependencies (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS task_attempts (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      agent_instance_id TEXT NOT NULL,
      attempt_number INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'running',
      worktree_path TEXT,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      error TEXT,
      result_summary TEXT,
      review_pack TEXT
    );

    CREATE TABLE IF NOT EXISTS model_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      runtime_type TEXT NOT NULL,
      account_profile_id TEXT,
      suitable_roles TEXT NOT NULL DEFAULT '[]',
      available INTEGER DEFAULT 1,
      supports_reasoning INTEGER DEFAULT 0,
      reasoning_levels TEXT NOT NULL DEFAULT '[]',
      context_class TEXT DEFAULT 'medium',
      speed_class TEXT DEFAULT 'standard',
      is_subscription INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS agent_instances (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      model_profile_id TEXT DEFAULT '',
      account_profile_id TEXT DEFAULT '',
      runtime_adapter_id TEXT DEFAULT '',
      session_id TEXT,
      status TEXT DEFAULT 'idle',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS resource_leases (
      id TEXT PRIMARY KEY,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      held_by_agent_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL,
      status TEXT DEFAULT 'active',
      metadata TEXT
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      task_id TEXT,
      run_id TEXT,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      path TEXT,
      content TEXT,
      size_bytes INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS usage_snapshots (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      agent_instance_id TEXT,
      account_profile_id TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost INTEGER,
      currency TEXT DEFAULT 'USD',
      recorded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS worktrees (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL,
      branch_name TEXT NOT NULL,
      path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL,
      label TEXT NOT NULL,
      git_ref TEXT,
      snapshot_path TEXT,
      created_at TEXT NOT NULL,
      is_rollback_target INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS orchestrator_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  sqlite.exec(createExecutionAndPolicySchema);
  ensurePerformanceIndexes(sqlite);
}

export function migrateDatabase(sqlite: SQLiteMigrationDatabase): void {
  ensureBaseSchema(sqlite);
  let current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 1) sqlite.transaction(() => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS conversation_turns (
        id TEXT PRIMARY KEY, mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        content TEXT NOT NULL, delivery TEXT NOT NULL, options TEXT, status TEXT NOT NULL DEFAULT 'queued',
        idempotency_key TEXT, created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_turns_mission_idempotency
        ON conversation_turns(mission_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_conversation_turns_mission_status ON conversation_turns(mission_id, status, created_at);
      CREATE TABLE IF NOT EXISTS mission_runs (
        id TEXT PRIMARY KEY, mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        turn_id TEXT REFERENCES conversation_turns(id) ON DELETE SET NULL, status TEXT NOT NULL DEFAULT 'starting',
        started_at TEXT NOT NULL, completed_at TEXT, error TEXT);
      CREATE INDEX IF NOT EXISTS idx_mission_runs_mission_status ON mission_runs(mission_id, status);
      CREATE TABLE IF NOT EXISTS mission_commands (
        id TEXT PRIMARY KEY, mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE, type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', priority INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, processed_at TEXT, error TEXT);
      CREATE INDEX IF NOT EXISTS idx_mission_commands_pending
        ON mission_commands(mission_id, status, priority DESC, created_at);
    `);
    if (!hasColumn(sqlite, 'mission_events', 'sequence')) sqlite.exec('ALTER TABLE mission_events ADD COLUMN sequence INTEGER');
    if (!hasColumn(sqlite, 'mission_events', 'schema_version')) sqlite.exec('ALTER TABLE mission_events ADD COLUMN schema_version INTEGER');
    const rows = sqlite.prepare(`SELECT rowid, mission_id FROM mission_events
      WHERE sequence IS NULL ORDER BY mission_id, created_at, rowid`).all() as Array<{ rowid: number; mission_id: string }>;
    const maxima = sqlite.prepare(`SELECT mission_id, COALESCE(MAX(sequence), 0) AS max_sequence
      FROM mission_events GROUP BY mission_id`).all() as Array<{ mission_id: string; max_sequence: number }>;
    const next = new Map(maxima.map((row) => [row.mission_id, Number(row.max_sequence) + 1]));
    const update = sqlite.prepare('UPDATE mission_events SET sequence = ?, schema_version = COALESCE(schema_version, 1) WHERE rowid = ?');
    for (const row of rows) {
      const sequence = next.get(row.mission_id) || 1;
      update.run(sequence, row.rowid);
      next.set(row.mission_id, sequence + 1);
    }
    sqlite.exec(`UPDATE mission_events SET schema_version = 1 WHERE schema_version IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_events_mission_sequence ON mission_events(mission_id, sequence);
      PRAGMA user_version = 1;`);
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 2) sqlite.transaction(() => {
    if (!hasColumn(sqlite, 'missions', 'automation_policy')) sqlite.exec('ALTER TABLE missions ADD COLUMN automation_policy TEXT');
    if (!hasColumn(sqlite, 'missions', 'active_run_id')) sqlite.exec('ALTER TABLE missions ADD COLUMN active_run_id TEXT');
    if (!hasColumn(sqlite, 'conversation_turns', 'request_hash')) sqlite.exec('ALTER TABLE conversation_turns ADD COLUMN request_hash TEXT');
    if (!hasColumn(sqlite, 'conversation_turns', 'command_id')) sqlite.exec('ALTER TABLE conversation_turns ADD COLUMN command_id TEXT');
    if (!hasColumn(sqlite, 'mission_runs', 'command_id')) sqlite.exec('ALTER TABLE mission_runs ADD COLUMN command_id TEXT');
    if (!hasColumn(sqlite, 'mission_runs', 'plan_id')) sqlite.exec('ALTER TABLE mission_runs ADD COLUMN plan_id TEXT');
    if (!hasColumn(sqlite, 'mission_runs', 'heartbeat_at')) sqlite.exec('ALTER TABLE mission_runs ADD COLUMN heartbeat_at TEXT');
    if (!hasColumn(sqlite, 'mission_commands', 'claimed_at')) sqlite.exec('ALTER TABLE mission_commands ADD COLUMN claimed_at TEXT');
    if (!hasColumn(sqlite, 'mission_commands', 'attempt_count')) sqlite.exec('ALTER TABLE mission_commands ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0');
    if (!hasColumn(sqlite, 'mission_commands', 'request_hash')) sqlite.exec('ALTER TABLE mission_commands ADD COLUMN request_hash TEXT');
    if (hasColumn(sqlite, 'missions', 'status') && hasColumn(sqlite, 'missions', 'completed_at')) {
      sqlite.exec(`UPDATE missions SET status = 'failed', completed_at = COALESCE(completed_at, datetime('now'))
        WHERE id IN (SELECT mission_id FROM mission_runs WHERE status IN ('starting', 'running', 'stopping'))`);
    }
    sqlite.exec(`
      UPDATE mission_commands SET status = 'failed', processed_at = COALESCE(processed_at, datetime('now')),
        error = COALESCE(error, 'Gateway restarted while command was starting') WHERE status = 'processing';
      UPDATE mission_runs SET status = 'failed', completed_at = COALESCE(completed_at, datetime('now')),
        error = COALESCE(error, 'Gateway restarted before run completion could be confirmed')
        WHERE status IN ('starting', 'running', 'stopping');
      UPDATE conversation_turns SET status = 'failed', completed_at = COALESCE(completed_at, datetime('now'))
        WHERE status IN ('starting', 'running');
      UPDATE missions SET active_run_id = NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_runs_one_active ON mission_runs(mission_id)
        WHERE status IN ('starting', 'running', 'stopping');
      PRAGMA user_version = 2;
    `);
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 3) sqlite.transaction(() => {
    if (hasTable(sqlite, 'approvals')) {
      if (!hasColumn(sqlite, 'approvals', 'requested_decision')) sqlite.exec('ALTER TABLE approvals ADD COLUMN requested_decision TEXT');
      if (!hasColumn(sqlite, 'approvals', 'claimed_at')) sqlite.exec('ALTER TABLE approvals ADD COLUMN claimed_at TEXT');
      if (!hasColumn(sqlite, 'approvals', 'attempt_count')) sqlite.exec('ALTER TABLE approvals ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0');
      if (!hasColumn(sqlite, 'approvals', 'execution_error')) sqlite.exec('ALTER TABLE approvals ADD COLUMN execution_error TEXT');
       sqlite.exec(`UPDATE approvals SET status = 'reconcile_required', execution_error = COALESCE(execution_error, 'Gateway restarted while approval execution was in progress')
         WHERE status = 'processing'`);
    }
    sqlite.exec('PRAGMA user_version = 3');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 4) sqlite.transaction(() => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS approval_operations (
        approval_id TEXT PRIMARY KEY REFERENCES approvals(id) ON DELETE CASCADE,
        decision TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL,
        completed_at TEXT, error TEXT);
       CREATE TABLE IF NOT EXISTS mission_completions (
         mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
         plan_id TEXT NOT NULL, status TEXT NOT NULL, summary TEXT,
         tasks_completed INTEGER NOT NULL, total_tasks INTEGER NOT NULL,
         created_at TEXT NOT NULL, completed_at TEXT,
         PRIMARY KEY (mission_id, plan_id));
       UPDATE approval_operations SET status = 'reconcile_required',
         error = COALESCE(error, 'Gateway restarted before approval side effect could be confirmed')
         WHERE status = 'applying';
       PRAGMA user_version = 4;
     `);
     if (hasTable(sqlite, 'approvals')) sqlite.exec(`UPDATE approvals SET status = 'reconcile_required',
       execution_error = COALESCE(execution_error, 'Approval outcome requires reconciliation after restart')
       WHERE id IN (SELECT approval_id FROM approval_operations WHERE status = 'reconcile_required')`);
   })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 5) sqlite.transaction(() => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS runtime_telemetry (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        agent_instance_id TEXT NOT NULL,
        adapter_id TEXT NOT NULL,
        account_profile_id TEXT,
        outcome TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost REAL,
        currency TEXT NOT NULL DEFAULT 'USD',
        queue_wait_ms INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 1,
        worker_utilization REAL NOT NULL DEFAULT 0,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_runtime_telemetry_mission_recorded
        ON runtime_telemetry(mission_id, recorded_at);
      PRAGMA user_version = 5;
    `);
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 6) sqlite.transaction(() => {
    if (hasTable(sqlite, 'approval_operations')) {
      if (!hasColumn(sqlite, 'approval_operations', 'operation_type')) sqlite.exec("ALTER TABLE approval_operations ADD COLUMN operation_type TEXT NOT NULL DEFAULT 'approval'");
      if (!hasColumn(sqlite, 'approval_operations', 'resource_id')) sqlite.exec('ALTER TABLE approval_operations ADD COLUMN resource_id TEXT');
      if (!hasColumn(sqlite, 'approval_operations', 'idempotency_key')) sqlite.exec('ALTER TABLE approval_operations ADD COLUMN idempotency_key TEXT');
      if (!hasColumn(sqlite, 'approval_operations', 'result')) sqlite.exec('ALTER TABLE approval_operations ADD COLUMN result TEXT');
      if (!hasColumn(sqlite, 'approval_operations', 'reconciled_at')) sqlite.exec('ALTER TABLE approval_operations ADD COLUMN reconciled_at TEXT');
      if (!hasColumn(sqlite, 'approval_operations', 'reconcile_attempts')) sqlite.exec('ALTER TABLE approval_operations ADD COLUMN reconcile_attempts INTEGER NOT NULL DEFAULT 0');
      sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_operations_idempotency ON approval_operations(idempotency_key) WHERE idempotency_key IS NOT NULL');
    }
    sqlite.exec('PRAGMA user_version = 6');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 7) sqlite.transaction(() => {
    if (hasTable(sqlite, 'mission_completions')) {
      if (!hasColumn(sqlite, 'mission_completions', 'run_id')) sqlite.exec('ALTER TABLE mission_completions ADD COLUMN run_id TEXT');
      if (!hasColumn(sqlite, 'mission_completions', 'turn_id')) sqlite.exec('ALTER TABLE mission_completions ADD COLUMN turn_id TEXT');
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_mission_completions_pending ON mission_completions(status, mission_id)');
    }
    sqlite.exec('PRAGMA user_version = 7');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 8) sqlite.transaction(() => {
    // Older migrations used `failed` for an interrupted approval. Preserve the
    // audit trail while making the unresolved external side effect explicit.
    if (hasTable(sqlite, 'approvals')) {
      sqlite.exec(`UPDATE approvals SET status = 'reconcile_required'
        WHERE status = 'failed' AND execution_error IN (
          'Gateway restarted while approval execution was in progress',
          'Approval outcome requires reconciliation after restart'
        )`);
    }
    sqlite.exec('PRAGMA user_version = 8');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 9) sqlite.transaction(() => {
    if (hasTable(sqlite, 'resource_leases')) {
      // Keep one active owner for legacy databases before adding the
      // cross-process uniqueness fence.
      sqlite.exec(`UPDATE resource_leases SET status = 'expired'
        WHERE status = 'active' AND rowid NOT IN (
          SELECT MAX(rowid) FROM resource_leases WHERE status = 'active'
          GROUP BY resource_type, resource_id
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_resource_leases_active_resource
          ON resource_leases(resource_type, resource_id) WHERE status = 'active';`);
    }
    sqlite.exec('PRAGMA user_version = 9');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 10) sqlite.transaction(() => {
    if (hasTable(sqlite, 'agent_instances')) {
      const columns: Array<[string, string]> = [
        ['task_id', 'TEXT'],
        ['parent_agent_id', 'TEXT'],
        ['display_name', 'TEXT'],
        ['specialty', 'TEXT'],
        ['spawn_reason', 'TEXT'],
        ['status_message', 'TEXT'],
        ['progress', 'INTEGER'],
        ['workspace_mode', 'TEXT'],
        ['started_at', 'TEXT'],
        ['completed_at', 'TEXT'],
      ];
      for (const [name, definition] of columns) {
        if (!hasColumn(sqlite, 'agent_instances', name)) {
          sqlite.exec(`ALTER TABLE agent_instances ADD COLUMN ${name} ${definition}`);
        }
      }
    }
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS agent_messages (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        from_agent_id TEXT NOT NULL,
        to_agent_id TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        read_at TEXT,
        kind TEXT NOT NULL DEFAULT 'message',
        reply_to_message_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_agent_messages_mailbox
        ON agent_messages(mission_id, to_agent_id, read_at, created_at, id);
      PRAGMA user_version = 10;
    `);
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 11) sqlite.transaction(() => {
    if (!hasTable(sqlite, 'task_attempts')) {
      sqlite.exec(`CREATE TABLE task_attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        agent_instance_id TEXT NOT NULL,
        attempt_number INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'claimed',
        worktree_path TEXT,
        runtime_session_id TEXT,
        heartbeat_at TEXT,
        lease_expires_at TEXT,
        retryable INTEGER NOT NULL DEFAULT 0,
        claimed_at TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        error TEXT,
        result_summary TEXT,
        review_pack TEXT
      )`);
    } else {
      const columns: Array<[string, string]> = [
        ['runtime_session_id', 'TEXT'],
        ['heartbeat_at', 'TEXT'],
        ['lease_expires_at', 'TEXT'],
        ['retryable', 'INTEGER NOT NULL DEFAULT 0'],
        ['claimed_at', 'TEXT'],
      ];
      for (const [name, definition] of columns) {
        if (!hasColumn(sqlite, 'task_attempts', name)) sqlite.exec(`ALTER TABLE task_attempts ADD COLUMN ${name} ${definition}`);
      }
      sqlite.exec(`UPDATE task_attempts SET claimed_at = COALESCE(claimed_at, started_at)`);
    }
    sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_task_attempts_task_number
      ON task_attempts(task_id, attempt_number);
      CREATE INDEX IF NOT EXISTS idx_task_attempts_active_lease
      ON task_attempts(status, lease_expires_at);
      PRAGMA user_version = 11;`);
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 12) sqlite.transaction(() => {
    if (hasTable(sqlite, 'task_attempts')) {
      const columns: Array<[string, string]> = [
        ['route_adapter_id', 'TEXT'],
        ['route_provider', 'TEXT'],
        ['route_account_profile_id', 'TEXT'],
        ['route_model_catalog_id', 'TEXT'],
        ['route_runtime_model_id', 'TEXT'],
        ['route_reasoning_level', 'TEXT'],
        ['route_source', 'TEXT'],
        ['route_selection_mode', 'TEXT'],
        ['provider_session_id', 'TEXT'],
      ];
      for (const [name, definition] of columns) {
        if (!hasColumn(sqlite, 'task_attempts', name)) sqlite.exec(`ALTER TABLE task_attempts ADD COLUMN ${name} ${definition}`);
      }
    }
    sqlite.exec('PRAGMA user_version = 12');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 13) sqlite.transaction(() => {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS apply_verification_operations (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      plan_id TEXT NOT NULL,
      run_id TEXT,
      idempotency_key TEXT NOT NULL,
      apply_phase TEXT NOT NULL DEFAULT 'pending',
      verification_phase TEXT NOT NULL DEFAULT 'pending',
      builder_task_ids TEXT NOT NULL,
      applied_task_ids TEXT NOT NULL DEFAULT '[]',
      verification_passed INTEGER,
      summary TEXT,
      evidence TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_apply_verification_mission_plan
      ON apply_verification_operations(mission_id, plan_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_apply_verification_idempotency
      ON apply_verification_operations(idempotency_key);
    UPDATE apply_verification_operations SET apply_phase = 'blocked',
      error = COALESCE(error, 'Gateway restarted during apply; external state requires reconciliation')
      WHERE apply_phase = 'in_progress';
    UPDATE apply_verification_operations SET verification_phase = 'blocked',
      error = COALESCE(error, 'Gateway restarted during verification; retry is safe')
      WHERE verification_phase = 'running';
    PRAGMA user_version = 13;`);
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 14) sqlite.transaction(() => {
    if (hasTable(sqlite, 'team_templates')) {
      if (!hasColumn(sqlite, 'team_templates', 'max_parallel_agents')) sqlite.exec('ALTER TABLE team_templates ADD COLUMN max_parallel_agents INTEGER');
      if (!hasColumn(sqlite, 'team_templates', 'worker_pools')) sqlite.exec('ALTER TABLE team_templates ADD COLUMN worker_pools TEXT');
    }
    sqlite.exec('PRAGMA user_version = 14');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 15) sqlite.transaction(() => {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS deletion_operations (
      id TEXT PRIMARY KEY,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      remove_memory INTEGER NOT NULL DEFAULT 0,
      phase TEXT NOT NULL DEFAULT 'stop',
      status TEXT NOT NULL DEFAULT 'pending',
      manifest TEXT NOT NULL DEFAULT '[]',
      progress TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      owner_token TEXT,
      lease_expires_at TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_deletion_operations_target
      ON deletion_operations(target_type, target_id);
    CREATE INDEX IF NOT EXISTS idx_deletion_operations_incomplete
      ON deletion_operations(status, updated_at) WHERE status <> 'completed';
    UPDATE deletion_operations SET status = 'retryable', owner_token = NULL,
      lease_expires_at = NULL, error = COALESCE(error, 'Gateway restarted during deletion; retry is safe')
      WHERE status = 'running';
    PRAGMA user_version = 15;`);
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 16) sqlite.transaction(() => {
    if (hasTable(sqlite, 'runtime_telemetry')) {
      if (!hasColumn(sqlite, 'runtime_telemetry', 'attempt_id')) sqlite.exec('ALTER TABLE runtime_telemetry ADD COLUMN attempt_id TEXT');
      if (!hasColumn(sqlite, 'runtime_telemetry', 'usage_available')) sqlite.exec('ALTER TABLE runtime_telemetry ADD COLUMN usage_available INTEGER NOT NULL DEFAULT 0');
      if (!hasColumn(sqlite, 'runtime_telemetry', 'usage_source')) sqlite.exec("ALTER TABLE runtime_telemetry ADD COLUMN usage_source TEXT NOT NULL DEFAULT 'unavailable'");
      sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_telemetry_attempt ON runtime_telemetry(attempt_id) WHERE attempt_id IS NOT NULL');
    }
    sqlite.exec('PRAGMA user_version = 16');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 17) sqlite.transaction(() => {
    if (hasTable(sqlite, 'tasks') && !hasColumn(sqlite, 'tasks', 'target_descriptor')) {
      sqlite.exec('ALTER TABLE tasks ADD COLUMN target_descriptor TEXT');
    }
    if (hasTable(sqlite, 'worktrees')) {
      const columns: Array<[string, string]> = [
        ['isolation_kind', 'TEXT'],
        ['canonical_container', 'TEXT'],
        ['target_name', 'TEXT'],
        ['target_path', 'TEXT'],
        ['applied_operation_key', 'TEXT'],
        ['target_descriptor', 'TEXT'],
      ];
      for (const [name, definition] of columns) {
        if (!hasColumn(sqlite, 'worktrees', name)) sqlite.exec(`ALTER TABLE worktrees ADD COLUMN ${name} ${definition}`);
      }
    }
    sqlite.exec('PRAGMA user_version = 17');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 18) sqlite.transaction(() => {
    if (hasTable(sqlite, 'agent_instances') && !hasColumn(sqlite, 'agent_instances', 'profile_id')) {
      sqlite.exec('ALTER TABLE agent_instances ADD COLUMN profile_id TEXT');
    }
    sqlite.exec('PRAGMA user_version = 18');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 19) sqlite.transaction(() => {
    if (hasTable(sqlite, 'agent_instances') && !hasColumn(sqlite, 'agent_instances', 'agent_profile_id')) {
      sqlite.exec('ALTER TABLE agent_instances ADD COLUMN agent_profile_id TEXT');
    }
    if (hasTable(sqlite, 'tasks') && !hasColumn(sqlite, 'tasks', 'agent_profile_id')) {
      sqlite.exec('ALTER TABLE tasks ADD COLUMN agent_profile_id TEXT');
    }
    if (hasTable(sqlite, 'task_attempts') && !hasColumn(sqlite, 'task_attempts', 'agent_profile_id')) {
      sqlite.exec('ALTER TABLE task_attempts ADD COLUMN agent_profile_id TEXT');
    }
    sqlite.exec('PRAGMA user_version = 19');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 20) sqlite.transaction(() => {
    // Agent Profiles are global catalog records. Scope is held by the binding
    // table below rather than by a workspace/team foreign key, so catalog
    // records survive deletion of either scope.
    if (!hasTable(sqlite, 'agent_profiles')) {
      sqlite.exec(`CREATE TABLE agent_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('orchestrator', 'builder', 'reviewer', 'researcher', 'qa')),
        instructions TEXT NOT NULL DEFAULT '',
        capabilities TEXT NOT NULL DEFAULT '[]',
        specialty TEXT,
        description TEXT,
        route_policy TEXT,
        allowed_route_policy TEXT,
        is_default INTEGER NOT NULL DEFAULT 0,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
    } else {
      const columns: Array<[string, string]> = [
        ['name', "TEXT NOT NULL DEFAULT ''"],
        ['role', "TEXT NOT NULL DEFAULT 'builder'"],
        ['instructions', "TEXT NOT NULL DEFAULT ''"],
        ['capabilities', "TEXT NOT NULL DEFAULT '[]'"],
        ['specialty', 'TEXT'],
        ['description', 'TEXT'],
        ['route_policy', 'TEXT'],
        ['allowed_route_policy', 'TEXT'],
        ['is_default', 'INTEGER NOT NULL DEFAULT 0'],
        ['archived_at', 'TEXT'],
        ['created_at', "TEXT NOT NULL DEFAULT ''"],
        ['updated_at', "TEXT NOT NULL DEFAULT ''"],
      ];
      for (const [name, definition] of columns) {
        if (!hasColumn(sqlite, 'agent_profiles', name)) sqlite.exec(`ALTER TABLE agent_profiles ADD COLUMN ${name} ${definition}`);
      }
    }
    sqlite.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_profiles_role_default
        ON agent_profiles(role) WHERE is_default = 1 AND archived_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_agent_profiles_role_active
        ON agent_profiles(role, archived_at, created_at);
      CREATE TRIGGER IF NOT EXISTS trg_agent_profiles_role_immutable
        BEFORE UPDATE OF role ON agent_profiles
        WHEN OLD.role <> NEW.role
        BEGIN SELECT RAISE(ABORT, 'Agent profile role is immutable'); END;
    `);

    // Binding scope IDs intentionally have no FK to workspace/team tables:
    // deployments can migrate with either table absent, and stale bindings
    // must never make a global profile disappear. A profile FK still prevents
    // hard deletion of a referenced profile; WorkspaceManager archives it.
    if (!hasTable(sqlite, 'agent_profile_bindings')) {
      sqlite.exec(`CREATE TABLE agent_profile_bindings (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL CHECK (scope_type IN ('global', 'workspace', 'team_template')),
        scope_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('orchestrator', 'builder', 'reviewer', 'researcher', 'qa')),
        profile_id TEXT NOT NULL REFERENCES agent_profiles(id) ON DELETE RESTRICT,
        override TEXT,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
    } else {
      const columns: Array<[string, string]> = [
        ['scope_type', "TEXT NOT NULL DEFAULT 'workspace'"],
        ['scope_id', "TEXT NOT NULL DEFAULT ''"],
        ['role', "TEXT NOT NULL DEFAULT 'builder'"],
        ['profile_id', "TEXT NOT NULL DEFAULT ''"],
        ['override', 'TEXT'],
        ['is_default', 'INTEGER NOT NULL DEFAULT 0'],
        ['created_at', "TEXT NOT NULL DEFAULT ''"],
        ['updated_at', "TEXT NOT NULL DEFAULT ''"],
      ];
      for (const [name, definition] of columns) {
        if (!hasColumn(sqlite, 'agent_profile_bindings', name)) sqlite.exec(`ALTER TABLE agent_profile_bindings ADD COLUMN ${name} ${definition}`);
      }
    }
    sqlite.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_profile_bindings_scope_role_profile
        ON agent_profile_bindings(scope_type, scope_id, role, profile_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_profile_bindings_scope_role_default
        ON agent_profile_bindings(scope_type, scope_id, role) WHERE is_default = 1;
      CREATE INDEX IF NOT EXISTS idx_agent_profile_bindings_profile
        ON agent_profile_bindings(profile_id);
      CREATE INDEX IF NOT EXISTS idx_agent_profile_bindings_scope_role
        ON agent_profile_bindings(scope_type, scope_id, role, is_default);
      CREATE TRIGGER IF NOT EXISTS trg_agent_profile_bindings_role_immutable
        BEFORE UPDATE OF role ON agent_profile_bindings
        WHEN OLD.role <> NEW.role
        BEGIN SELECT RAISE(ABORT, 'Agent profile binding role is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS trg_agent_profile_bindings_profile_role
        BEFORE INSERT ON agent_profile_bindings
        WHEN (SELECT role FROM agent_profiles WHERE id = NEW.profile_id) IS NULL
          OR (SELECT role FROM agent_profiles WHERE id = NEW.profile_id) <> NEW.role
        BEGIN SELECT RAISE(ABORT, 'Agent profile binding role must match profile role'); END;
      CREATE TRIGGER IF NOT EXISTS trg_agent_profile_bindings_profile_role_update
        BEFORE UPDATE OF profile_id, role ON agent_profile_bindings
        WHEN (SELECT role FROM agent_profiles WHERE id = NEW.profile_id) IS NULL
          OR (SELECT role FROM agent_profiles WHERE id = NEW.profile_id) <> NEW.role
        BEGIN SELECT RAISE(ABORT, 'Agent profile binding role must match profile role'); END;
      PRAGMA user_version = 20;
    `);
    // Scope rows may be removed independently of this generic binding table.
    // Clean those bindings while leaving global catalog records intact.
    if (hasTable(sqlite, 'workspaces')) {
      sqlite.exec(`CREATE TRIGGER IF NOT EXISTS trg_agent_profile_bindings_workspace_delete
        AFTER DELETE ON workspaces
        BEGIN DELETE FROM agent_profile_bindings WHERE scope_type = 'workspace' AND scope_id = OLD.id; END;`);
    }
    if (hasTable(sqlite, 'team_templates')) {
      sqlite.exec(`CREATE TRIGGER IF NOT EXISTS trg_agent_profile_bindings_team_template_delete
        AFTER DELETE ON team_templates
        BEGIN DELETE FROM agent_profile_bindings WHERE scope_type = 'team_template' AND scope_id = OLD.id; END;`);
    }
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 21) sqlite.transaction(() => {
    if (hasTable(sqlite, 'tasks')) {
      if (!hasColumn(sqlite, 'tasks', 'specialty')) sqlite.exec('ALTER TABLE tasks ADD COLUMN specialty TEXT');
      if (!hasColumn(sqlite, 'tasks', 'route_preference')) sqlite.exec('ALTER TABLE tasks ADD COLUMN route_preference TEXT');
    }
    sqlite.exec('PRAGMA user_version = 21');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 22) sqlite.transaction(() => {
    if (hasTable(sqlite, 'tasks')) {
      if (hasColumn(sqlite, 'tasks', 'mission_id') && hasColumn(sqlite, 'tasks', 'status')) {
        sqlite.exec('CREATE INDEX IF NOT EXISTS idx_tasks_mission_status ON tasks(mission_id, status)');
      }
      if (hasColumn(sqlite, 'tasks', 'plan_id')) {
        sqlite.exec('CREATE INDEX IF NOT EXISTS idx_tasks_plan ON tasks(plan_id)');
      }
    }
    if (hasTable(sqlite, 'task_dependencies')) {
      if (hasColumn(sqlite, 'task_dependencies', 'task_id')) {
        sqlite.exec('CREATE INDEX IF NOT EXISTS idx_task_dependencies_task ON task_dependencies(task_id)');
      }
      if (hasColumn(sqlite, 'task_dependencies', 'depends_on_task_id')) {
        sqlite.exec('CREATE INDEX IF NOT EXISTS idx_task_dependencies_depends_on ON task_dependencies(depends_on_task_id)');
      }
    }
    if (hasTable(sqlite, 'agent_instances') && hasColumn(sqlite, 'agent_instances', 'mission_id') && hasColumn(sqlite, 'agent_instances', 'status')) {
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_agent_instances_mission_status ON agent_instances(mission_id, status)');
    }
    if (hasTable(sqlite, 'approvals') && hasColumn(sqlite, 'approvals', 'mission_id') && hasColumn(sqlite, 'approvals', 'status')) {
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_approvals_mission_status ON approvals(mission_id, status)');
    }
    if (hasTable(sqlite, 'worktrees')) {
      if (hasColumn(sqlite, 'worktrees', 'mission_id')) {
        sqlite.exec('CREATE INDEX IF NOT EXISTS idx_worktrees_mission ON worktrees(mission_id)');
      }
      if (hasColumn(sqlite, 'worktrees', 'task_id')) {
        sqlite.exec('CREATE INDEX IF NOT EXISTS idx_worktrees_task ON worktrees(task_id)');
      }
    }
    if (hasTable(sqlite, 'checkpoints') && hasColumn(sqlite, 'checkpoints', 'workspace_id') && hasColumn(sqlite, 'checkpoints', 'mission_id')) {
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_checkpoints_workspace_mission ON checkpoints(workspace_id, mission_id)');
    }
    if (hasTable(sqlite, 'artifacts') && hasColumn(sqlite, 'artifacts', 'mission_id') && hasColumn(sqlite, 'artifacts', 'type')) {
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_artifacts_mission_type ON artifacts(mission_id, type)');
    }
    sqlite.exec('PRAGMA user_version = 22');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 23) sqlite.transaction(() => {
    if (hasTable(sqlite, 'runtime_telemetry')) {
      if (!hasColumn(sqlite, 'runtime_telemetry', 'cached_tokens')) {
        sqlite.exec('ALTER TABLE runtime_telemetry ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0');
      }
      if (!hasColumn(sqlite, 'runtime_telemetry', 'reasoning_tokens')) {
        sqlite.exec('ALTER TABLE runtime_telemetry ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0');
      }
    }
    sqlite.exec('PRAGMA user_version = 23');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 24) sqlite.transaction(() => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS turn_directives (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        turn_id TEXT REFERENCES conversation_turns(id) ON DELETE SET NULL,
        target_agent_id TEXT,
        delivery TEXT NOT NULL DEFAULT 'steer',
        content TEXT NOT NULL,
        attachment_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        applied_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_turn_directives_mission_status
        ON turn_directives(mission_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_turn_directives_agent_status
        ON turn_directives(mission_id, target_agent_id, status, created_at);
      PRAGMA user_version = 24;
    `);
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 25) sqlite.transaction(() => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      PRAGMA user_version = 25;
    `);
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 26) sqlite.transaction(() => {
    sqlite.exec(createPlanningShareOutbox);
    sqlite.exec('PRAGMA user_version = 26');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 27) sqlite.transaction(() => {
    sqlite.exec(createPlanningWorkspaceLinks);
    sqlite.exec('PRAGMA user_version = 27');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 28) sqlite.transaction(() => {
    if (hasTable(sqlite, 'planning_workspace_links')) {
      if (!hasColumn(sqlite, 'planning_workspace_links', 'local_plan_id')) {
        sqlite.exec('ALTER TABLE planning_workspace_links ADD COLUMN local_plan_id TEXT');
      }
      sqlite.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_planning_workspace_links_local_plan
          ON planning_workspace_links(user_id, workspace_id, local_plan_id)
          WHERE local_plan_id IS NOT NULL
      `);
    }
    if (hasTable(sqlite, 'planning_share_outbox')) {
      if (!hasColumn(sqlite, 'planning_share_outbox', 'dispatched')) {
        sqlite.exec('ALTER TABLE planning_share_outbox ADD COLUMN dispatched INTEGER NOT NULL DEFAULT 0');
      }
    }
    sqlite.exec('PRAGMA user_version = 28');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 29) sqlite.transaction(() => {
    ensurePerformanceIndexes(sqlite);
    sqlite.exec('PRAGMA user_version = 29');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 30) sqlite.transaction(() => {
    if (hasTable(sqlite, 'tasks')) {
      if (!hasColumn(sqlite, 'tasks', 'parent_task_id')) sqlite.exec('ALTER TABLE tasks ADD COLUMN parent_task_id TEXT');
      if (!hasColumn(sqlite, 'tasks', 'access_mode')) sqlite.exec('ALTER TABLE tasks ADD COLUMN access_mode TEXT');
      if (!hasColumn(sqlite, 'tasks', 'task_brief_json')) sqlite.exec('ALTER TABLE tasks ADD COLUMN task_brief_json TEXT');
      if (!hasColumn(sqlite, 'tasks', 'revision_of_task_id')) sqlite.exec('ALTER TABLE tasks ADD COLUMN revision_of_task_id TEXT');
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_tasks_parent_task ON tasks(parent_task_id)');
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_tasks_revision_of ON tasks(revision_of_task_id)');
    }
    if (hasTable(sqlite, 'agent_instances')) {
      if (!hasColumn(sqlite, 'agent_instances', 'model_catalog_id')) sqlite.exec('ALTER TABLE agent_instances ADD COLUMN model_catalog_id TEXT');
      if (!hasColumn(sqlite, 'agent_instances', 'reasoning_level')) sqlite.exec('ALTER TABLE agent_instances ADD COLUMN reasoning_level TEXT');
      if (!hasColumn(sqlite, 'agent_instances', 'provider_session_id')) sqlite.exec('ALTER TABLE agent_instances ADD COLUMN provider_session_id TEXT');
      if (!hasColumn(sqlite, 'agent_instances', 'access_mode')) sqlite.exec('ALTER TABLE agent_instances ADD COLUMN access_mode TEXT');
    }
    if (hasTable(sqlite, 'agent_messages')) {
      if (!hasColumn(sqlite, 'agent_messages', 'task_id')) sqlite.exec('ALTER TABLE agent_messages ADD COLUMN task_id TEXT');
      if (!hasColumn(sqlite, 'agent_messages', 'delivery_mode')) sqlite.exec('ALTER TABLE agent_messages ADD COLUMN delivery_mode TEXT');
      if (!hasColumn(sqlite, 'agent_messages', 'status')) sqlite.exec("ALTER TABLE agent_messages ADD COLUMN status TEXT NOT NULL DEFAULT 'delivered'");
    }
    if (hasTable(sqlite, 'artifacts')) {
      if (!hasColumn(sqlite, 'artifacts', 'agent_instance_id')) sqlite.exec('ALTER TABLE artifacts ADD COLUMN agent_instance_id TEXT');
      if (!hasColumn(sqlite, 'artifacts', 'content_hash')) sqlite.exec('ALTER TABLE artifacts ADD COLUMN content_hash TEXT');
      if (!hasColumn(sqlite, 'artifacts', 'metadata_json')) sqlite.exec('ALTER TABLE artifacts ADD COLUMN metadata_json TEXT');
    }
    sqlite.exec('PRAGMA user_version = 30');
  })();
  current = Number(sqlite.pragma('user_version', { simple: true }) || 0);
  if (current < 31) sqlite.transaction(() => {
    sqlite.exec(createExecutionAndPolicySchema);
    sqlite.exec('PRAGMA user_version = 31');
  })();
}

import { sqliteTable, text, integer, real, primaryKey, uniqueIndex, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import type {
  MissionStatus,
  ExecutionMode,
  TaskStatus,
  TaskPriority,
  AgentRole,
  Provider,
  RuntimeType,
  AccountProfileStatus,
  ApprovalType,
  ApprovalStatus,
  ArtifactType,
  CanonicalReasoning,
  AgentProfileRoutePolicy,
  AgentProfileBindingOverride,
  AgentProfileScopeType,
  TaskRoutePreference,
} from '@atris-agent-code/domain';

export const workspaces = sqliteTable('workspaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  path: text('path').notNull(),
  gitInitialized: integer('git_initialized', { mode: 'boolean' }).notNull().default(false),
  lastOpenedAt: text('last_opened_at'),
  lastTeamTemplateId: text('last_team_template_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const missions = sqliteTable('missions', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  status: text('status').$type<MissionStatus>().notNull().default('draft'),
  teamTemplateId: text('team_template_id').notNull().default(''),
  planId: text('plan_id'),
  executionMode: text('execution_mode').$type<ExecutionMode>().notNull().default('balanced'),
  automationPolicy: text('automation_policy', { mode: 'json' }).$type<import('@atris-agent-code/domain').MissionAutomationPolicy>(),
  activeRunId: text('active_run_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  completedAt: text('completed_at'),
}, (table) => ({
  workspaceUpdated: index('idx_missions_workspace_updated').on(table.workspaceId, table.updatedAt),
}));

export const missionEvents = sqliteTable('mission_events', {
  id: text('id').primaryKey(),
  missionId: text('mission_id')
    .notNull()
    .references(() => missions.id, { onDelete: 'cascade' }),
  taskId: text('task_id'),
  agentInstanceId: text('agent_instance_id'),
  type: text('type').notNull(),
  payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  sequence: integer('sequence'),
  schemaVersion: integer('schema_version'),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  missionSequence: uniqueIndex('idx_mission_events_mission_sequence').on(table.missionId, table.sequence),
  missionTypeSequence: index('idx_mission_events_mission_type_sequence').on(table.missionId, table.type, table.sequence),
}));

export const events = missionEvents;

export const conversationTurns = sqliteTable('conversation_turns', {
  id: text('id').primaryKey(),
  missionId: text('mission_id').notNull().references(() => missions.id, { onDelete: 'cascade' }),
  content: text('content').notNull(),
  delivery: text('delivery').$type<'steer' | 'queue' | 'stop_and_replan'>().notNull(),
  options: text('options', { mode: 'json' }).$type<Record<string, unknown>>(),
  status: text('status').$type<'queued' | 'pending_priority' | 'starting' | 'running' | 'completed' | 'failed' | 'cancelled'>().notNull().default('queued'),
  idempotencyKey: text('idempotency_key'),
  requestHash: text('request_hash'),
  commandId: text('command_id'),
  createdAt: text('created_at').notNull(),
  startedAt: text('started_at'),
  completedAt: text('completed_at'),
}, (table) => ({
  missionCreated: index('idx_conversation_turns_mission_created').on(table.missionId, table.createdAt),
}));

export const missionRuns = sqliteTable('mission_runs', {
  id: text('id').primaryKey(),
  missionId: text('mission_id').notNull().references(() => missions.id, { onDelete: 'cascade' }),
  turnId: text('turn_id').references(() => conversationTurns.id, { onDelete: 'set null' }),
  commandId: text('command_id'),
  status: text('status').$type<'starting' | 'running' | 'stopping' | 'completed' | 'failed' | 'cancelled'>().notNull().default('starting'),
  planId: text('plan_id'),
  startedAt: text('started_at').notNull(),
  completedAt: text('completed_at'),
  error: text('error'),
  heartbeatAt: text('heartbeat_at'),
}, (table) => ({
  missionStarted: index('idx_mission_runs_mission_started').on(table.missionId, table.startedAt),
}));

export const missionCommands = sqliteTable('mission_commands', {
  id: text('id').primaryKey(),
  missionId: text('mission_id').notNull().references(() => missions.id, { onDelete: 'cascade' }),
  turnId: text('turn_id').notNull().references(() => conversationTurns.id, { onDelete: 'cascade' }),
  type: text('type').$type<'steer' | 'queue' | 'stop_and_replan'>().notNull(),
  status: text('status').$type<'pending' | 'processing' | 'completed' | 'failed' | 'cancelled'>().notNull().default('pending'),
  priority: integer('priority').notNull().default(0),
  createdAt: text('created_at').notNull(),
  processedAt: text('processed_at'),
  claimedAt: text('claimed_at'),
  attemptCount: integer('attempt_count').notNull().default(0),
  requestHash: text('request_hash'),
  error: text('error'),
});

export const turnDirectives = sqliteTable('turn_directives', {
  id: text('id').primaryKey(),
  missionId: text('mission_id').notNull().references(() => missions.id, { onDelete: 'cascade' }),
  turnId: text('turn_id').references(() => conversationTurns.id, { onDelete: 'set null' }),
  targetAgentId: text('target_agent_id'),
  delivery: text('delivery').$type<'steer' | 'queue' | 'stop_and_replan' | 'agent_message'>().notNull().default('steer'),
  content: text('content').notNull(),
  attachmentIdsJson: text('attachment_ids_json').notNull().default('[]'),
  status: text('status').$type<'pending' | 'applied' | 'expired' | 'cancelled'>().notNull().default('pending'),
  createdAt: text('created_at').notNull(),
  appliedAt: text('applied_at'),
});

export const tasks = sqliteTable('tasks', {
  id: text('id').primaryKey(),
  missionId: text('mission_id')
    .notNull()
    .references(() => missions.id, { onDelete: 'cascade' }),
  planId: text('plan_id').notNull().default(''),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  status: text('status').$type<TaskStatus>().notNull().default('planned'),
  priority: text('priority').$type<TaskPriority>().notNull().default('medium'),
  assignedAgentId: text('assigned_agent_id'),
  assignedRole: text('assigned_role').$type<AgentRole>(),
  /** Canonical named profile identity; assignedRole remains authoritative. */
  agentProfileId: text('agent_profile_id'),
  specialty: text('specialty'),
  routePreference: text('route_preference', { mode: 'json' }).$type<TaskRoutePreference>(),
  requiredCapabilities: text('required_capabilities', { mode: 'json' }).$type<string[]>().notNull(),
  dependsOn: text('depends_on', { mode: 'json' }).$type<string[]>().notNull(),
  worktreeId: text('worktree_id'),
  targetDescriptor: text('target_descriptor', { mode: 'json' }).$type<import('@atris-agent-code/domain').BuilderTargetDescriptor>(),
  parentTaskId: text('parent_task_id'),
  accessMode: text('access_mode').$type<'read-only' | 'workspace-write'>(),
  taskBriefJson: text('task_brief_json', { mode: 'json' }).$type<import('@atris-agent-code/domain').TaskBrief>(),
  revisionOfTaskId: text('revision_of_task_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  completedAt: text('completed_at'),
});

export const taskDependencies = sqliteTable('task_dependencies', {
  id: text('id').primaryKey(),
  taskId: text('task_id')
    .notNull()
    .references(() => tasks.id, { onDelete: 'cascade' }),
  dependsOnTaskId: text('depends_on_task_id')
    .notNull()
    .references(() => tasks.id, { onDelete: 'cascade' }),
});

export const taskAttempts = sqliteTable('task_attempts', {
  id: text('id').primaryKey(),
  taskId: text('task_id')
    .notNull()
    .references(() => tasks.id, { onDelete: 'cascade' }),
  missionId: text('mission_id')
    .notNull()
    .references(() => missions.id, { onDelete: 'cascade' }),
  agentInstanceId: text('agent_instance_id').notNull(),
  /** Snapshot of the named profile used for this attempt. */
  agentProfileId: text('agent_profile_id'),
  attemptNumber: integer('attempt_number').notNull().default(1),
  status: text('status').$type<import('@atris-agent-code/domain').TaskAttempt['status']>().notNull().default('running'),
  worktreePath: text('worktree_path'),
  runtimeSessionId: text('runtime_session_id'),
  routeAdapterId: text('route_adapter_id'),
  routeProvider: text('route_provider'),
  routeAccountProfileId: text('route_account_profile_id'),
  routeModelCatalogId: text('route_model_catalog_id'),
  routeRuntimeModelId: text('route_runtime_model_id'),
  routeReasoningLevel: text('route_reasoning_level').$type<CanonicalReasoning>(),
  routeSource: text('route_source').$type<import('@atris-agent-code/domain').RoutingPreferenceSource>(),
  routeSelectionMode: text('route_selection_mode').$type<import('@atris-agent-code/domain').RouteSelectionMode>(),
  providerSessionId: text('provider_session_id'),
  heartbeatAt: text('heartbeat_at'),
  leaseExpiresAt: text('lease_expires_at'),
  retryable: integer('retryable', { mode: 'boolean' }).notNull().default(false),
  claimedAt: text('claimed_at').notNull(),
  startedAt: text('started_at').notNull(),
  completedAt: text('completed_at'),
  error: text('error'),
  resultSummary: text('result_summary'),
  reviewPack: text('review_pack', { mode: 'json' }).$type<Record<string, unknown>>(),
}, (table) => ({
  taskAttemptNumber: uniqueIndex('idx_task_attempts_task_number').on(table.taskId, table.attemptNumber),
  mission: index('idx_task_attempts_mission').on(table.missionId),
}));

export const accountProfiles = sqliteTable('account_profiles', {
  id: text('id').primaryKey(),
  provider: text('provider').$type<Provider>().notNull(),
  runtimeType: text('runtime_type').$type<RuntimeType>().notNull(),
  profileName: text('profile_name').notNull(),
  authStatus: text('auth_status').$type<AccountProfileStatus>().notNull().default('not_installed'),
  configDir: text('config_dir').notNull().default(''),
  supportedModels: text('supported_models', { mode: 'json' }).$type<string[]>().notNull(),
  usageScope: text('usage_scope'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const modelProfiles = sqliteTable('model_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  provider: text('provider').$type<Provider>().notNull(),
  runtimeType: text('runtime_type').$type<RuntimeType>().notNull(),
  accountProfileId: text('account_profile_id').references(() => accountProfiles.id),
  suitableRoles: text('suitable_roles', { mode: 'json' }).$type<AgentRole[]>().notNull(),
  available: integer('available', { mode: 'boolean' }).default(true),
  supportsReasoning: integer('supports_reasoning', { mode: 'boolean' }).default(false),
  reasoningLevels: text('reasoning_levels', { mode: 'json' }).$type<CanonicalReasoning[]>().notNull(),
  contextClass: text('context_class').default('medium'),
  speedClass: text('speed_class').default('standard'),
  isSubscription: integer('is_subscription', { mode: 'boolean' }).default(false),
});

/**
 * Global, reusable Agent Profile catalog. Scope is represented by
 * agentProfileBindings below so deleting a workspace or team template never
 * deletes the profile itself.
 */
export const agentProfiles = sqliteTable('agent_profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  role: text('role').$type<AgentRole>().notNull(),
  instructions: text('instructions').notNull().default(''),
  capabilities: text('capabilities', { mode: 'json' }).$type<string[]>().notNull().default([]),
  specialty: text('specialty'),
  description: text('description'),
  routePolicy: text('route_policy', { mode: 'json' }).$type<AgentProfileRoutePolicy>(),
  allowedRoutePolicy: text('allowed_route_policy', { mode: 'json' }).$type<AgentProfileRoutePolicy>(),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  archivedAt: text('archived_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  /** At most one active global default may exist for each fixed role. */
  roleDefaultUnique: uniqueIndex('idx_agent_profiles_role_default')
    .on(table.role)
    .where(sql`${table.isDefault} = 1 AND ${table.archivedAt} IS NULL`),
}));

export const agentInstances = sqliteTable('agent_instances', {
  id: text('id').primaryKey(),
  missionId: text('mission_id')
    .notNull()
    .references(() => missions.id, { onDelete: 'cascade' }),
  role: text('role').$type<AgentRole>().notNull(),
  /** Named profile identity; role remains the fixed security boundary. */
  profileId: text('profile_id'),
  /** Canonical named profile identity; profileId is retained for legacy rows. */
  agentProfileId: text('agent_profile_id'),
  modelProfileId: text('model_profile_id').default(''),
  modelCatalogId: text('model_catalog_id'),
  reasoningLevel: text('reasoning_level'),
  providerSessionId: text('provider_session_id'),
  accessMode: text('access_mode').$type<'read-only' | 'workspace-write'>(),
  accountProfileId: text('account_profile_id').default(''),
  runtimeAdapterId: text('runtime_adapter_id').default(''),
  sessionId: text('session_id'),
  status: text('status').default('idle'),
  taskId: text('task_id'),
  parentAgentId: text('parent_agent_id'),
  displayName: text('display_name'),
  specialty: text('specialty'),
  spawnReason: text('spawn_reason'),
  statusMessage: text('status_message'),
  progress: integer('progress'),
  workspaceMode: text('workspace_mode'),
  startedAt: text('started_at'),
  completedAt: text('completed_at'),
  createdAt: text('created_at').notNull(),
});

export const agentMessages = sqliteTable('agent_messages', {
  id: text('id').primaryKey(),
  missionId: text('mission_id')
    .notNull()
    .references(() => missions.id, { onDelete: 'cascade' }),
  fromAgentId: text('from_agent_id').notNull(),
  toAgentId: text('to_agent_id').notNull(),
  content: text('content').notNull(),
  createdAt: text('created_at').notNull(),
  readAt: text('read_at'),
  kind: text('kind').$type<'message' | 'handoff' | 'review_request' | 'summary' | 'status' | 'error'>().notNull().default('message'),
  replyToMessageId: text('reply_to_message_id'),
  taskId: text('task_id'),
  deliveryMode: text('delivery_mode').$type<'mailbox' | 'live_steer' | 'queued_follow_up'>(),
  status: text('status').$type<'pending' | 'delivered' | 'read' | 'failed'>().notNull().default('delivered'),
});

export const teamTemplates = sqliteTable('team_templates', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  maxParallelAgents: integer('max_parallel_agents'),
  workerPools: text('worker_pools', { mode: 'json' }).$type<import('@atris-agent-code/domain').WorkerPoolPolicy[]>(),
  isDefault: integer('is_default', { mode: 'boolean' }).default(false),
  createdAt: text('created_at').notNull(),
});

export const teamRoles = sqliteTable('team_roles', {
  id: text('id').primaryKey(),
  templateId: text('template_id')
    .notNull()
    .references(() => teamTemplates.id, { onDelete: 'cascade' }),
  role: text('role').$type<AgentRole>().notNull(),
  modelProfileId: text('model_profile_id').default(''),
  accountProfileId: text('account_profile_id').default(''),
  defaultCapabilities: text('default_capabilities', { mode: 'json' }).$type<string[]>().notNull(),
  accessLevel: text('access_level').notNull().default('read'),
}, (table) => ({
  templateRole: index('idx_team_roles_template_role').on(table.templateId, table.role),
}));

/**
 * Reusable profile bindings for global, workspace and team-template scopes. The
 * scopeId is deliberately not a foreign key: old databases may not have one
 * of the scope tables yet, and orphaned bindings are harmless while the
 * global catalog remains durable. WorkspaceManager resolves only live scopes.
 */
export const agentProfileBindings = sqliteTable('agent_profile_bindings', {
  id: text('id').primaryKey(),
  scopeType: text('scope_type').$type<AgentProfileScopeType>().notNull(),
  scopeId: text('scope_id').notNull(),
  role: text('role').$type<AgentRole>().notNull(),
  profileId: text('profile_id')
    .notNull()
    .references(() => agentProfiles.id, { onDelete: 'restrict' }),
  override: text('override', { mode: 'json' }).$type<AgentProfileBindingOverride>(),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  /** A profile is bound at most once for a role in a given scope. */
  scopeRoleProfileUnique: uniqueIndex('idx_agent_profile_bindings_scope_role_profile')
    .on(table.scopeType, table.scopeId, table.role, table.profileId),
  /** At most one active default may exist per fixed role and scope. */
  scopeRoleDefaultUnique: uniqueIndex('idx_agent_profile_bindings_scope_role_default')
    .on(table.scopeType, table.scopeId, table.role)
    .where(sql`${table.isDefault} = 1`),
}));

export const resourceLeases = sqliteTable('resource_leases', {
  id: text('id').primaryKey(),
  resourceType: text('resource_type').notNull(),
  resourceId: text('resource_id').notNull(),
  heldByAgentId: text('held_by_agent_id').notNull(),
  expiresAt: text('expires_at').notNull(),
  heartbeatAt: text('heartbeat_at').notNull(),
  status: text('status').default('active'),
  metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown>>(),
}, (table) => ({
  activeResource: uniqueIndex('idx_resource_leases_active_resource')
    .on(table.resourceType, table.resourceId)
    .where(sql`${table.status} = 'active'`),
}));

export const approvals = sqliteTable('approvals', {
  id: text('id').primaryKey(),
  missionId: text('mission_id')
    .notNull()
    .references(() => missions.id, { onDelete: 'cascade' }),
  taskId: text('task_id'),
  runId: text('run_id'),
  type: text('type').$type<ApprovalType>().notNull(),
  description: text('description').notNull().default(''),
  status: text('status').$type<ApprovalStatus>().default('pending'),
  decidedBy: text('decided_by'),
  requestedDecision: text('requested_decision').$type<'approved' | 'rejected'>(),
  claimedAt: text('claimed_at'),
  attemptCount: integer('attempt_count').notNull().default(0),
  executionError: text('execution_error'),
  createdAt: text('created_at').notNull(),
  decidedAt: text('decided_at'),
});

export const approvalOperations = sqliteTable('approval_operations', {
  approvalId: text('approval_id').primaryKey().references(() => approvals.id, { onDelete: 'cascade' }),
  decision: text('decision').$type<'approved' | 'rejected'>().notNull(),
  status: text('status').$type<'applying' | 'completed' | 'reconcile_required'>().notNull(),
  operationType: text('operation_type').notNull().default('approval'),
  resourceId: text('resource_id'),
  idempotencyKey: text('idempotency_key'),
  result: text('result', { mode: 'json' }).$type<Record<string, unknown>>(),
  startedAt: text('started_at').notNull(),
  completedAt: text('completed_at'),
  reconciledAt: text('reconciled_at'),
  reconcileAttempts: integer('reconcile_attempts').notNull().default(0),
  error: text('error'),
});

export const missionCompletions = sqliteTable('mission_completions', {
  missionId: text('mission_id').notNull().references(() => missions.id, { onDelete: 'cascade' }),
  planId: text('plan_id').notNull(),
  runId: text('run_id'),
  turnId: text('turn_id'),
  status: text('status').$type<'synthesis_pending' | 'event_pending' | 'completed'>().notNull(),
  summary: text('summary'),
  tasksCompleted: integer('tasks_completed').notNull(),
  totalTasks: integer('total_tasks').notNull(),
  createdAt: text('created_at').notNull(),
  completedAt: text('completed_at'),
}, (table) => [primaryKey({ columns: [table.missionId, table.planId] })]);

export const artifacts = sqliteTable('artifacts', {
  id: text('id').primaryKey(),
  missionId: text('mission_id')
    .notNull()
    .references(() => missions.id, { onDelete: 'cascade' }),
  taskId: text('task_id'),
  runId: text('run_id'),
  agentInstanceId: text('agent_instance_id'),
  type: text('type').$type<ArtifactType>().notNull(),
  name: text('name').notNull(),
  path: text('path'),
  content: text('content'),
  contentHash: text('content_hash'),
  metadataJson: text('metadata_json', { mode: 'json' }).$type<Record<string, unknown>>(),
  sizeBytes: integer('size_bytes'),
  createdAt: text('created_at').notNull(),
});

export const usageSnapshots = sqliteTable('usage_snapshots', {
  id: text('id').primaryKey(),
  missionId: text('mission_id')
    .notNull()
    .references(() => missions.id, { onDelete: 'cascade' }),
  agentInstanceId: text('agent_instance_id'),
  accountProfileId: text('account_profile_id'),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cost: integer('cost'),
  currency: text('currency').default('USD'),
  recordedAt: text('recorded_at').notNull(),
}, (table) => ({
  mission: index('idx_usage_snapshots_mission').on(table.missionId),
}));

export const runtimeTelemetry = sqliteTable('runtime_telemetry', {
  id: text('id').primaryKey(),
  missionId: text('mission_id').notNull().references(() => missions.id, { onDelete: 'cascade' }),
  taskId: text('task_id').notNull(),
  agentInstanceId: text('agent_instance_id').notNull(),
  adapterId: text('adapter_id').notNull(),
  accountProfileId: text('account_profile_id'),
  attemptId: text('attempt_id'),
  outcome: text('outcome').$type<'completed' | 'failed'>().notNull(),
  usageAvailable: integer('usage_available', { mode: 'boolean' }).notNull().default(false),
  usageSource: text('usage_source').$type<'provider_reported' | 'unavailable'>().notNull().default('unavailable'),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cachedTokens: integer('cached_tokens').notNull().default(0),
  reasoningTokens: integer('reasoning_tokens').notNull().default(0),
  cost: real('cost'),
  currency: text('currency'),
  queueWaitMs: integer('queue_wait_ms').notNull().default(0),
  durationMs: integer('duration_ms').notNull().default(0),
  retryCount: integer('retry_count').notNull().default(1),
  workerUtilization: real('worker_utilization').notNull().default(0),
  recordedAt: text('recorded_at').notNull(),
});

export const applyVerificationOperations = sqliteTable('apply_verification_operations', {
  id: text('id').primaryKey(),
  missionId: text('mission_id').notNull().references(() => missions.id, { onDelete: 'cascade' }),
  planId: text('plan_id').notNull(),
  runId: text('run_id'),
  idempotencyKey: text('idempotency_key').notNull(),
  applyPhase: text('apply_phase').$type<'pending' | 'in_progress' | 'applied' | 'blocked'>().notNull().default('pending'),
  verificationPhase: text('verification_phase').$type<'pending' | 'running' | 'blocked' | 'completed'>().notNull().default('pending'),
  builderTaskIds: text('builder_task_ids', { mode: 'json' }).$type<string[]>().notNull(),
  appliedTaskIds: text('applied_task_ids', { mode: 'json' }).$type<string[]>().notNull(),
  verificationPassed: integer('verification_passed', { mode: 'boolean' }),
  summary: text('summary'),
  evidence: text('evidence', { mode: 'json' }).$type<string[]>(),
  error: text('error'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  completedAt: text('completed_at'),
}, (table) => ({
  missionPlan: uniqueIndex('idx_apply_verification_mission_plan').on(table.missionId, table.planId),
  idempotency: uniqueIndex('idx_apply_verification_idempotency').on(table.idempotencyKey),
}));

export const deletionOperations = sqliteTable('deletion_operations', {
  id: text('id').primaryKey(),
  targetType: text('target_type').$type<'mission' | 'workspace'>().notNull(),
  targetId: text('target_id').notNull(),
  removeMemory: integer('remove_memory', { mode: 'boolean' }).notNull().default(false),
  phase: text('phase').notNull().default('stop'),
  status: text('status').$type<'pending' | 'running' | 'retryable' | 'completed'>().notNull().default('pending'),
  manifest: text('manifest', { mode: 'json' }).$type<string[]>().notNull(),
  progress: text('progress', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  error: text('error'),
  ownerToken: text('owner_token'),
  leaseExpiresAt: text('lease_expires_at'),
  attemptCount: integer('attempt_count').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  completedAt: text('completed_at'),
}, (table) => ({
  target: uniqueIndex('idx_deletion_operations_target').on(table.targetType, table.targetId),
}));

export const worktrees = sqliteTable('worktrees', {
  id: text('id').primaryKey(),
  missionId: text('mission_id')
    .notNull()
    .references(() => missions.id, { onDelete: 'cascade' }),
  taskId: text('task_id').notNull(),
  branchName: text('branch_name').notNull(),
  path: text('path').notNull(),
  status: text('status').notNull().default('active'),
  isolationKind: text('isolation_kind').$type<'workspace-git' | 'nested-git' | 'mirror' | 'new-sibling'>(),
  canonicalContainer: text('canonical_container'),
  targetName: text('target_name'),
  targetPath: text('target_path'),
  appliedOperationKey: text('applied_operation_key'),
  targetDescriptor: text('target_descriptor', { mode: 'json' }).$type<import('@atris-agent-code/domain').BuilderTargetDescriptor>(),
  createdAt: text('created_at').notNull(),
});

export const checkpoints = sqliteTable('checkpoints', {
  id: text('id').primaryKey(),
  missionId: text('mission_id')
    .notNull()
    .references(() => missions.id, { onDelete: 'cascade' }),
  workspaceId: text('workspace_id').notNull(),
  label: text('label').notNull(),
  gitRef: text('git_ref'),
  snapshotPath: text('snapshot_path'),
  createdAt: text('created_at').notNull(),
  isRollbackTarget: integer('is_rollback_target', { mode: 'boolean' }).notNull().default(false),
});

export const planningWorkspaceLinks = sqliteTable('planning_workspace_links', {
  userId: text('user_id').notNull(),
  workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  sharedPlanId: text('shared_plan_id').notNull(),
  localPlanId: text('local_plan_id'),
}, (table) => [
  primaryKey({ columns: [table.userId, table.workspaceId, table.sharedPlanId] }),
  uniqueIndex('idx_planning_workspace_links_local_plan')
    .on(table.userId, table.workspaceId, table.localPlanId)
    .where(sql`${table.localPlanId} IS NOT NULL`),
]);

export const planningShareOutbox = sqliteTable('planning_share_outbox', {
  userId: text('user_id').notNull(),
  planId: text('plan_id').notNull(),
  operationId: text('operation_id').notNull(),
  baseRevision: integer('base_revision').notNull(),
  payload: text('payload').notNull(),
  dispatched: integer('dispatched').notNull().default(0),
}, (table) => [primaryKey({ columns: [table.userId, table.planId] })]);

export const orchestratorSettings = sqliteTable('orchestrator_settings', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export type ExecutionThreadMode = 'direct' | 'orchestrator';
export type ContinuationOperationStatus =
  | 'queued'
  | 'claimed'
  | 'dispatched'
  | 'delivered'
  | 'reconcile_required'
  | 'cancelled'
  | 'failed';
export type PermissionPreferenceScopeType = 'workspace' | 'manual_agent' | 'mission' | 'thread';

export const executionThreads = sqliteTable('execution_threads', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  missionId: text('mission_id'),
  manualConversationId: text('manual_conversation_id'),
  parentThreadId: text('parent_thread_id'),
  mode: text('mode').$type<ExecutionThreadMode>().notNull().default('direct'),
  transport: text('transport').notNull().default('interactive-pty'),
  runtimeType: text('runtime_type').notNull(),
  catalogId: text('catalog_id'),
  status: text('status').notNull().default('idle'),
  generation: integer('generation').notNull().default(1),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const executionSessions = sqliteTable('execution_sessions', {
  id: text('id').primaryKey(),
  threadId: text('thread_id')
    .notNull()
    .references(() => executionThreads.id, { onDelete: 'cascade' }),
  runtimeType: text('runtime_type').notNull(),
  providerSessionId: text('provider_session_id'),
  transport: text('transport').notNull(),
  policyFingerprint: text('policy_fingerprint'),
  generation: integer('generation').notNull().default(1),
  status: text('status').notNull().default('active'),
  startedAt: text('started_at').notNull(),
  endedAt: text('ended_at'),
}, (table) => ({
  thread: index('idx_execution_sessions_thread').on(table.threadId),
}));

export const workerRuns = sqliteTable('worker_runs', {
  id: text('id').primaryKey(),
  parentThreadId: text('parent_thread_id').notNull(),
  missionId: text('mission_id'),
  taskId: text('task_id'),
  attemptId: text('attempt_id').notNull(),
  name: text('name').notNull(),
  canonicalRole: text('canonical_role').notNull(),
  runtimeType: text('runtime_type').notNull(),
  modelId: text('model_id'),
  modelDisplayName: text('model_display_name'),
  origin: text('origin').notNull().default('managed'),
  authority: text('authority').notNull().default('controlled'),
  accessMode: text('access_mode').notNull().default('read-only'),
  isolation: text('isolation').notNull().default('shared'),
  worktreePath: text('worktree_path'),
  status: text('status').notNull().default('starting'),
  outcome: text('outcome'),
  error: text('error'),
  legacySourceKey: text('legacy_source_key'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  completedAt: text('completed_at'),
}, (table) => ({
  parent: index('idx_worker_runs_parent').on(table.parentThreadId),
  status: index('idx_worker_runs_status').on(table.status),
  attempt: index('idx_worker_runs_attempt').on(table.attemptId),
  legacySourceKey: uniqueIndex('idx_worker_runs_legacy_source_key')
    .on(table.legacySourceKey)
    .where(sql`${table.legacySourceKey} IS NOT NULL`),
}));

export const continuationBarriers = sqliteTable('continuation_barriers', {
  id: text('id').primaryKey(),
  missionId: text('mission_id'),
  coordinatorThreadId: text('coordinator_thread_id').notNull(),
  generation: integer('generation').notNull().default(1),
  condition: text('condition').notNull().default('all-terminal'),
  status: text('status').notNull().default('waiting'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  thread: index('idx_continuation_barriers_thread').on(table.coordinatorThreadId),
}));

export const continuationDependencies = sqliteTable('continuation_dependencies', {
  barrierId: text('barrier_id')
    .notNull()
    .references(() => continuationBarriers.id, { onDelete: 'cascade' }),
  childAttemptId: text('child_attempt_id').notNull(),
  terminalStatus: text('terminal_status'),
  completedAt: text('completed_at'),
}, (table) => [primaryKey({ columns: [table.barrierId, table.childAttemptId] })]);

export const continuationOperations = sqliteTable('continuation_operations', {
  id: text('id').primaryKey(),
  barrierId: text('barrier_id')
    .notNull()
    .references(() => continuationBarriers.id, { onDelete: 'cascade' }),
  coordinatorThreadId: text('coordinator_thread_id').notNull(),
  generation: integer('generation').notNull(),
  status: text('status').$type<ContinuationOperationStatus>().notNull().default('queued'),
  providerTurnId: text('provider_turn_id'),
  error: text('error'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  status: index('idx_continuation_ops_status').on(table.status),
  barrierUnique: uniqueIndex('idx_continuation_ops_barrier').on(table.barrierId),
}));

export const permissionPreferences = sqliteTable('permission_preferences', {
  scopeKey: text('scope_key').primaryKey(),
  scopeType: text('scope_type').$type<PermissionPreferenceScopeType>().notNull(),
  workspaceId: text('workspace_id'),
  sessionId: text('session_id'),
  runtimeType: text('runtime_type'),
  requestedMode: text('requested_mode').notNull().default('supervised'),
  fullAccessConfirmedJson: text('full_access_confirmed_json'),
  revision: integer('revision').notNull().default(1),
  updatedAt: text('updated_at').notNull(),
}, (table) => ({
  workspace: index('idx_permission_prefs_workspace').on(table.workspaceId),
}));

export const executionPolicySnapshots = sqliteTable('execution_policy_snapshots', {
  id: text('id').primaryKey(),
  threadId: text('thread_id'),
  workerRunId: text('worker_run_id'),
  missionId: text('mission_id'),
  requestedMode: text('requested_mode').notNull(),
  effectiveMode: text('effective_mode').notNull(),
  canonicalRole: text('canonical_role').notNull(),
  policyJson: text('policy_json').notNull(),
  policyFingerprint: text('policy_fingerprint').notNull(),
  revision: integer('revision').notNull().default(1),
  createdAt: text('created_at').notNull(),
}, (table) => ({
  thread: index('idx_execution_policy_snapshots_thread').on(table.threadId, table.createdAt),
  worker: index('idx_execution_policy_snapshots_worker').on(table.workerRunId, table.createdAt),
}));

export type WorkspaceSelect = typeof workspaces.$inferSelect;
export type WorkspaceInsert = typeof workspaces.$inferInsert;

export type MissionSelect = typeof missions.$inferSelect;
export type MissionInsert = typeof missions.$inferInsert;

export type MissionEventSelect = typeof missionEvents.$inferSelect;
export type MissionEventInsert = typeof missionEvents.$inferInsert;
export type EventSelect = MissionEventSelect;
export type EventInsert = MissionEventInsert;

export type ConversationTurnSelect = typeof conversationTurns.$inferSelect;
export type ConversationTurnInsert = typeof conversationTurns.$inferInsert;
export type MissionRunSelect = typeof missionRuns.$inferSelect;
export type MissionRunInsert = typeof missionRuns.$inferInsert;
export type MissionCommandSelect = typeof missionCommands.$inferSelect;
export type MissionCommandInsert = typeof missionCommands.$inferInsert;

export type TaskSelect = typeof tasks.$inferSelect;
export type TaskInsert = typeof tasks.$inferInsert;

export type TaskDependencySelect = typeof taskDependencies.$inferSelect;
export type TaskDependencyInsert = typeof taskDependencies.$inferInsert;

export type TaskAttemptSelect = typeof taskAttempts.$inferSelect;
export type TaskAttemptInsert = typeof taskAttempts.$inferInsert;

export type AgentInstanceSelect = typeof agentInstances.$inferSelect;
export type AgentInstanceInsert = typeof agentInstances.$inferInsert;
export type AgentMessageSelect = typeof agentMessages.$inferSelect;
export type AgentMessageInsert = typeof agentMessages.$inferInsert;

export type AccountProfileSelect = typeof accountProfiles.$inferSelect;
export type AccountProfileInsert = typeof accountProfiles.$inferInsert;

export type ModelProfileSelect = typeof modelProfiles.$inferSelect;
export type ModelProfileInsert = typeof modelProfiles.$inferInsert;

export type AgentProfileSelect = typeof agentProfiles.$inferSelect;
export type AgentProfileInsert = typeof agentProfiles.$inferInsert;

export type AgentProfileBindingSelect = typeof agentProfileBindings.$inferSelect;
export type AgentProfileBindingInsert = typeof agentProfileBindings.$inferInsert;

export type TeamTemplateSelect = typeof teamTemplates.$inferSelect;
export type TeamTemplateInsert = typeof teamTemplates.$inferInsert;

export type TeamRoleSelect = typeof teamRoles.$inferSelect;
export type TeamRoleInsert = typeof teamRoles.$inferInsert;

export type ResourceLeaseSelect = typeof resourceLeases.$inferSelect;
export type ResourceLeaseInsert = typeof resourceLeases.$inferInsert;

export type ApprovalSelect = typeof approvals.$inferSelect;
export type ApprovalInsert = typeof approvals.$inferInsert;
export type ApprovalOperationSelect = typeof approvalOperations.$inferSelect;
export type ApprovalOperationInsert = typeof approvalOperations.$inferInsert;
export type MissionCompletionSelect = typeof missionCompletions.$inferSelect;
export type MissionCompletionInsert = typeof missionCompletions.$inferInsert;

export type ArtifactSelect = typeof artifacts.$inferSelect;
export type ArtifactInsert = typeof artifacts.$inferInsert;

export type UsageSnapshotSelect = typeof usageSnapshots.$inferSelect;
export type UsageSnapshotInsert = typeof usageSnapshots.$inferInsert;
export type RuntimeTelemetrySelect = typeof runtimeTelemetry.$inferSelect;
export type RuntimeTelemetryInsert = typeof runtimeTelemetry.$inferInsert;
export type ApplyVerificationOperationSelect = typeof applyVerificationOperations.$inferSelect;
export type ApplyVerificationOperationInsert = typeof applyVerificationOperations.$inferInsert;
export type DeletionOperationSelect = typeof deletionOperations.$inferSelect;
export type DeletionOperationInsert = typeof deletionOperations.$inferInsert;

export type WorktreeSelect = typeof worktrees.$inferSelect;
export type WorktreeInsert = typeof worktrees.$inferInsert;

export type CheckpointSelect = typeof checkpoints.$inferSelect;
export type CheckpointInsert = typeof checkpoints.$inferInsert;

export type OrchestratorSettingSelect = typeof orchestratorSettings.$inferSelect;
export type OrchestratorSettingInsert = typeof orchestratorSettings.$inferInsert;

export type ExecutionThreadSelect = typeof executionThreads.$inferSelect;
export type ExecutionThreadInsert = typeof executionThreads.$inferInsert;
export type ExecutionSessionSelect = typeof executionSessions.$inferSelect;
export type ExecutionSessionInsert = typeof executionSessions.$inferInsert;
export type WorkerRunSelect = typeof workerRuns.$inferSelect;
export type WorkerRunInsert = typeof workerRuns.$inferInsert;
export type ContinuationBarrierSelect = typeof continuationBarriers.$inferSelect;
export type ContinuationBarrierInsert = typeof continuationBarriers.$inferInsert;
export type ContinuationDependencySelect = typeof continuationDependencies.$inferSelect;
export type ContinuationDependencyInsert = typeof continuationDependencies.$inferInsert;
export type ContinuationOperationSelect = typeof continuationOperations.$inferSelect;
export type ContinuationOperationInsert = typeof continuationOperations.$inferInsert;
export type PermissionPreferenceSelect = typeof permissionPreferences.$inferSelect;
export type PermissionPreferenceInsert = typeof permissionPreferences.$inferInsert;
export type ExecutionPolicySnapshotSelect = typeof executionPolicySnapshots.$inferSelect;
export type ExecutionPolicySnapshotInsert = typeof executionPolicySnapshots.$inferInsert;

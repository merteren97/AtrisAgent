export interface BaseEvent {
  id: string;
  missionId: string;
  timestamp: string;
  sequence?: number;
  schemaVersion?: number;
  turnId?: string;
  runId?: string;
  clientMessageId?: string;
}

export interface TurnQueued extends BaseEvent {
  type: 'turn_queued';
  content: string;
  delivery: 'steer' | 'queue' | 'stop_and_replan';
  priorityPending: boolean;
}

export interface TurnStarted extends BaseEvent {
  type: 'turn_started';
  content: string;
  delivery: 'steer' | 'queue' | 'stop_and_replan';
}

export interface TurnSteered extends BaseEvent {
  type: 'turn_steered';
  content: string;
  targetTurnId?: string;
  disposition: 'priority_pending' | 'applied_future_tasks' | 'applied_synthesis';
}

export interface TurnCancelled extends BaseEvent {
  type: 'turn_cancelled';
  reason: string;
}

export interface UserMessage extends BaseEvent {
  type: 'user_message';
  content: string;
  planId?: string | null;
  previousPlanId?: string | null;
}

export interface MissionStarted extends BaseEvent {
  type: 'mission_started';
  title: string;
  workspaceId: string;
}

export interface PlanGenerated extends BaseEvent {
  type: 'plan_generated';
  planId: string;
  taskCount: number;
  summary: string;
  orchestrationMode?: 'prompt_driven' | 'fixed';
  directSingleAgent?: boolean;
  requestOptions?: Record<string, unknown>;
}

export interface PlanRevised extends BaseEvent {
  type: 'plan_revised';
  planId: string;
  previousPlanId?: string | null;
  reason: string;
  changedTaskIds?: string[];
}

export interface TaskCreated extends BaseEvent {
  type: 'task_created';
  taskId: string;
  title: string;
  assignedRole: string | null;
  agentInstanceId?: string;
  parentAgentId?: string | null;
  /** Named profile identity; assignedRole remains the fixed security boundary. */
  profileId?: string;
  /** Canonical named profile identity; profileId is a compatibility alias. */
  agentProfileId?: string;
  /** Validated route preference persisted with the task plan. */
  routePreference?: unknown;
  /** Optional inline profile metadata for trusted producers. */
  profile?: Record<string, unknown>;
  agentProfile?: Record<string, unknown>;
  displayName?: string;
  specialty?: string;
  spawnReason?: string;
  workspaceMode?: 'shared' | 'isolated_worktree' | 'read_only';
  modelCatalogId?: string;
  accountProfileId?: string;
  reasoningLevel?: string;
  fallbackCatalogIds?: string[];
  routeSelectionMode?: 'auto' | 'prefer' | 'fixed';
  targetDescriptor?:
    | { kind: 'workspace_root' }
    | { kind: 'existing_project'; projectName: string }
    | { kind: 'new_sibling_project'; projectName: string };
  planId?: string;
  parentTaskId?: string | null;
  revisionOfTaskId?: string | null;
  dependsOn?: string[];
  accessMode?: 'read-only' | 'workspace-write';
  sandboxTier?: 'inspect' | 'implement' | 'verify';
}

export interface TaskAssigned extends BaseEvent {
  type: 'task_assigned';
  taskId: string;
  agentInstanceId: string;
  role: string;
  agentProfileId?: string;
}

export interface TaskClaimed extends BaseEvent {
  type: 'task_claimed';
  taskId: string;
  agentInstanceId: string;
  worktreePath?: string | null;
  agentProfileId?: string;
}

export interface TaskSplit extends BaseEvent {
  type: 'task_split';
  taskId: string;
  childTaskIds: string[];
  reason: string;
}

export interface TaskMerged extends BaseEvent {
  type: 'task_merged';
  taskIds: string[];
  mergedTaskId: string;
  reason: string;
}

export interface AgentStarted extends BaseEvent {
  type: 'agent_started';
  agentInstanceId: string;
  role: string;
  model: string;
  parentAgentId?: string | null;
  profileId?: string;
  agentProfileId?: string;
  displayName?: string;
  specialty?: string;
  spawnReason?: string;
  taskId?: string | null;
  workspaceMode?: 'shared' | 'isolated_worktree' | 'read_only';
  runtimeType?: string;
  modelCatalogId?: string;
  runtimeModelId?: string;
  reasoningLevel?: string;
  accountProfileId?: string;
  accessMode?: 'read-only' | 'workspace-write';
}

export interface AgentSpawned extends BaseEvent {
  type: 'agent_spawned';
  agentInstanceId: string;
  parentAgentId?: string | null;
  role: string;
  profileId?: string;
  agentProfileId?: string;
  displayName: string;
  specialty?: string;
  spawnReason: string;
  taskId?: string | null;
  model?: string;
  workspaceMode?: 'shared' | 'isolated_worktree' | 'read_only';
  runtimeType?: string;
  modelCatalogId?: string;
  runtimeModelId?: string;
  reasoningLevel?: string;
  accountProfileId?: string;
  accessMode?: 'read-only' | 'workspace-write';
}

export interface AgentProgressed extends BaseEvent {
  type: 'agent_progressed';
  agentInstanceId: string;
  taskId?: string;
  progress: string;
  percentage?: number;
}

export interface AgentWaiting extends BaseEvent {
  type: 'agent_waiting';
  agentInstanceId: string;
  reason: string;
  waitingForAgentId?: string;
}

export interface AgentResumed extends BaseEvent {
  type: 'agent_resumed';
  agentInstanceId: string;
  reason?: string;
}

export interface AgentMessageSent extends BaseEvent {
  type: 'agent_message_sent';
  messageId: string;
  fromAgentId: string;
  toAgentId: string;
  content: string;
  kind: 'message' | 'handoff' | 'review_request' | 'summary' | 'status' | 'error';
  replyToMessageId?: string | null;
  taskId?: string | null;
  deliveryMode?: 'mailbox' | 'live_steer' | 'queued_follow_up';
}

export interface AgentMessageRead extends BaseEvent {
  type: 'agent_message_read';
  messageId: string;
  agentInstanceId: string;
}

export interface AgentContextAttached extends BaseEvent {
  type: 'agent_context_attached';
  agentInstanceId: string;
  label: string;
  sourceType: string;
  sourceId?: string;
  tokenEstimate?: number;
}

export interface AgentContextCompacted extends BaseEvent {
  type: 'agent_context_compacted';
  agentInstanceId: string;
  beforeTokens?: number;
  afterTokens?: number;
  summaryArtifactId?: string;
}

export interface AgentCompleted extends BaseEvent {
  type: 'agent_completed';
  agentInstanceId: string;
  summary?: string;
  agentProfileId?: string;
}

export interface AgentCancelled extends BaseEvent {
  type: 'agent_cancelled';
  agentInstanceId: string;
  taskId?: string | null;
  reason?: string;
  agentProfileId?: string;
}

export interface TextDelta extends BaseEvent {
  type: 'text_delta';
  agentInstanceId: string;
  content: string;
}

export interface ToolCallStarted extends BaseEvent {
  type: 'tool_call_started';
  agentInstanceId: string;
  toolName: string;
  args: Record<string, unknown>;
  toolCallId?: string;
  runId?: string;
  attemptId?: string;
  mcpServer?: string;
  mcpTool?: string;
  toolCategory?: 'coordination' | 'subagent' | 'artifact' | 'standard';
}

export interface ToolCallCompleted extends BaseEvent {
  type: 'tool_call_completed';
  agentInstanceId: string;
  toolName: string;
  result: string;
  success: boolean;
  toolCallId?: string;
  runId?: string;
  attemptId?: string;
  mcpServer?: string;
  mcpTool?: string;
  toolCategory?: 'coordination' | 'subagent' | 'artifact' | 'standard';
}

export interface FileChanged extends BaseEvent {
  type: 'file_changed';
  taskId: string;
  path: string;
  changeType: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  agentInstanceId?: string;
}

/** User information requests are independent of consequential-action approvals. */
export interface QuestionInfo {
  header: string;
  question: string;
  options: { label: string; description: string }[];
  multiple?: boolean;
  custom?: boolean;
}

export interface QuestionCorrelation extends BaseEvent {
  questionId: string;
  requestId: string;
  taskId: string;
  attemptId?: string;
  agentInstanceId: string;
  runtimeSessionId: string;
  adapterId: string;
}

export interface QuestionAsked extends QuestionCorrelation {
  type: 'question_asked';
  questions: QuestionInfo[];
}

export interface QuestionReplied extends QuestionCorrelation {
  type: 'question_replied';
  answers: string[][];
}

export interface QuestionRejected extends QuestionCorrelation {
  type: 'question_rejected';
  reason: string;
  outcome: 'rejected' | 'cancelled';
}

export interface QuestionReplyUpdated extends QuestionCorrelation {
  type: 'question_reply_updated';
  clientRequestId: string;
  status: 'delivering' | 'delivered' | 'delivery_failed' | 'stale';
  error?: string;
}

export interface ApprovalRequested extends BaseEvent {
  type: 'approval_requested';
  approvalId: string;
  approvalType: string;
  description: string;
  taskId?: string;
  agentInstanceId?: string;
  toolName?: string;
  path?: string;
  command?: string;
  args?: Record<string, unknown>;
}

export interface ProcessStarted extends BaseEvent {
  type: 'process_started';
  processId: string;
  runtimeSessionId: string;
  role: string;
  model?: string;
  phase: 'decision' | 'synthesis' | 'task' | 'turn';
  parentProcessId?: string;
  taskId?: string;
}

export interface ProcessOutputDelta extends BaseEvent {
  type: 'process_output_delta';
  processId: string;
  runtimeSessionId: string;
  role: string;
  content: string;
  taskId?: string;
}

export interface ProcessToolStarted extends BaseEvent {
  type: 'process_tool_started';
  processId: string;
  runtimeSessionId: string;
  role: string;
  toolName: string;
  toolCallId?: string;
  taskId?: string;
}

export interface ProcessToolCompleted extends BaseEvent {
  type: 'process_tool_completed';
  processId: string;
  runtimeSessionId: string;
  role: string;
  toolName: string;
  toolCallId?: string;
  success: boolean;
  result?: string;
  taskId?: string;
}

export interface ProcessCompleted extends BaseEvent {
  type: 'process_completed';
  processId: string;
  runtimeSessionId: string;
  role: string;
  summary?: string;
  taskId?: string;
}

export interface ProcessFailed extends BaseEvent {
  type: 'process_failed';
  processId: string;
  runtimeSessionId: string;
  role: string;
  error: string;
  taskId?: string;
}

export interface ApprovalResponded extends BaseEvent {
  type: 'approval_responded';
  approvalId: string;
  approved: boolean;
  decidedBy: string;
}

export interface ApprovalReconciled extends BaseEvent {
  type: 'approval_reconciled';
  approvalId: string;
  outcome: 'applied' | 'not_applied';
}

export interface CheckCompleted extends BaseEvent {
  type: 'check_completed';
  taskId: string;
  checkName: string;
  passed: boolean;
  summary: string;
}

export interface ReviewCompleted extends BaseEvent {
  type: 'review_completed';
  taskId: string;
  reviewerAgentId: string;
  approved: boolean;
  findings: string;
}

export interface VerificationStarted extends BaseEvent {
  type: 'verification_started';
  taskId: string;
  reviewerAgentId?: string;
}

export interface VerificationFinding extends BaseEvent {
  type: 'verification_finding';
  taskId: string;
  reviewerAgentId?: string;
  findingId: string;
  severity: 'critical' | 'major' | 'minor';
  title: string;
  description: string;
  path?: string;
}

export interface VerificationCompleted extends BaseEvent {
  type: 'verification_completed';
  taskId: string;
  reviewerAgentId?: string;
  passed: boolean;
  findingCount: number;
  summary: string;
}

export interface RevisionRequested extends BaseEvent {
  type: 'revision_requested';
  taskId: string;
  reason: string;
  builderAgentId: string;
}

export interface CandidateSelected extends BaseEvent {
  type: 'candidate_selected';
  taskId: string;
  selectedCandidateId: string;
  reason: string;
}

export interface ChangesApplied extends BaseEvent {
  type: 'changes_applied';
  taskId: string;
  filesChanged: number;
  checkpointId: string;
}

export interface ArtifactCreated extends BaseEvent {
  type: 'artifact_created';
  artifactId: string;
  taskId?: string | null;
  agentInstanceId?: string | null;
  artifactType: string;
  name: string;
  path?: string | null;
  contentHash?: string | null;
  sizeBytes?: number | null;
}

export interface SupervisorDecisionLogged extends BaseEvent {
  type: 'supervisor_decision';
  decisionId: string;
  epoch: number;
  kind: 'plan' | 'spawn' | 'steer' | 'revise' | 'recover_env' | 'replan' | 'synthesize' | 'escalate';
  summary: string;
  affectedTaskIds?: string[];
  artifactIds?: string[];
}

export interface TaskOutcomeRecorded extends BaseEvent {
  type: 'task_outcome_recorded';
  taskId: string;
  agentInstanceId?: string | null;
  role?: string | null;
  execution: 'completed' | 'interrupted' | 'timed_out' | 'provider_error' | 'policy_denied' | 'cancelled';
  verdict?: 'pass' | 'fail' | 'blocked_by_env' | 'inconclusive';
  summary: string;
  findingCount?: number;
  retryable?: boolean;
}

export interface MissionCompleted extends BaseEvent {
  type: 'mission_completed';
  summary: string;
  tasksCompleted: number;
  totalTasks: number;
}

export interface MissionFailed extends BaseEvent {
  type: 'mission_failed';
  reason: string;
  failedTaskId: string | null;
}

export interface TaskCompleted extends BaseEvent {
  type: 'task_completed';
  taskId: string;
  result?: string;
  agentInstanceId?: string;
  agentProfileId?: string;
}

export interface TaskFailed extends BaseEvent {
  type: 'task_failed';
  taskId: string;
  error: string;
  exitCode?: number | null;
  agentInstanceId?: string;
  agentProfileId?: string;
}

export interface AgentThought extends BaseEvent {
  type: 'agent_thought';
  taskId: string;
  thought: string;
  agentInstanceId?: string;
}

export interface AgentToolCall extends BaseEvent {
  type: 'agent_tool_call';
  taskId: string;
  toolName: string;
  args?: Record<string, unknown>;
  agentInstanceId?: string;
  toolCallId?: string;
  runId?: string;
  attemptId?: string;
}

export interface AgentError extends BaseEvent {
  type: 'agent_error';
  taskId: string;
  error: string;
  agentInstanceId?: string;
  agentProfileId?: string;
}

export interface RuntimeTelemetry extends BaseEvent {
  type: 'runtime_telemetry';
  taskId: string;
  agentInstanceId: string;
  adapterId: string;
  accountProfileId?: string;
  profileId?: string;
  agentProfileId?: string;
  profileName?: string;
  profileSource?: string;
  attemptId?: string;
  outcome: 'completed' | 'failed';
  usageAvailable: boolean;
  usageSource: 'provider_reported' | 'unavailable';
  inputTokens: number;
  outputTokens: number;
  cost: number | null;
  currency: string | null;
  queueWaitMs: number;
  durationMs: number;
  retryCount: number;
  workerUtilization: number;
}

export type AgentEvent =
  | UserMessage
  | TurnQueued
  | TurnStarted
  | TurnSteered
  | TurnCancelled
  | MissionStarted
  | PlanGenerated
  | PlanRevised
  | TaskCreated
  | TaskAssigned
  | TaskClaimed
  | TaskSplit
  | TaskMerged
  | TaskCompleted
  | TaskFailed
  | AgentStarted
  | AgentSpawned
  | AgentProgressed
  | AgentWaiting
  | AgentResumed
  | AgentMessageSent
  | AgentMessageRead
  | AgentContextAttached
  | AgentContextCompacted
  | AgentCompleted
  | AgentCancelled
  | AgentThought
  | AgentToolCall
  | AgentError
  | RuntimeTelemetry
  | TextDelta
  | ProcessStarted
  | ProcessOutputDelta
  | ProcessToolStarted
  | ProcessToolCompleted
  | ProcessCompleted
  | ProcessFailed
  | ToolCallStarted
  | ToolCallCompleted
  | FileChanged
  | ApprovalRequested
  | QuestionAsked
  | QuestionReplied
  | QuestionRejected
  | QuestionReplyUpdated
  | ApprovalResponded
  | ApprovalReconciled
  | CheckCompleted
  | ReviewCompleted
  | VerificationStarted
  | VerificationFinding
  | VerificationCompleted
  | RevisionRequested
  | CandidateSelected
  | ChangesApplied
  | ArtifactCreated
  | SupervisorDecisionLogged
  | TaskOutcomeRecorded
  | MissionCompleted
  | MissionFailed;

export type AgentEventType = AgentEvent['type'];
export type EventCategory = 'lifecycle' | 'execution' | 'governance' | 'agent_stream' | 'coordination' | 'context';

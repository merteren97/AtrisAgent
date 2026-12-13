import type { AgentRole } from './agent';
import type { TaskRoutePreference } from './task';

export interface TaskBriefScope {
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  nonGoals?: string[];
}

export interface TaskBriefContext {
  artifactRefs?: string[];
  relevantFiles?: string[];
  establishedFacts?: string[];
  unresolvedQuestions?: string[];
}

export interface TaskBrief {
  objective: string;
  rationale?: string;
  role: AgentRole;
  displayName?: string;
  specialty?: string;
  scope?: TaskBriefScope;
  context?: TaskBriefContext;
  deliverables?: string[];
  acceptanceCriteria?: string[];
  escalationConditions?: string[];
  accessMode?: 'read-only' | 'workspace-write';
  routePreference?: TaskRoutePreference;
  revisionOfTaskId?: string;
  revisionRound?: number;
}

export interface TaskBriefValidationIssue {
  code:
    | 'empty_objective'
    | 'raw_prompt_clone'
    | 'duplicate_sibling_brief'
    | 'overlapping_write_scope'
    | 'missing_deliverable';
  severity: 'error' | 'warning';
  message: string;
}

export interface TaskBriefValidationResult {
  valid: boolean;
  issues: TaskBriefValidationIssue[];
}

export interface SupervisorDecisionRecord {
  id: string;
  missionId: string;
  turnId?: string;
  epoch: number;
  kind: 'plan' | 'spawn' | 'steer' | 'revise' | 'recover_env' | 'replan' | 'synthesize' | 'escalate';
  summary: string;
  affectedTaskIds?: string[];
  artifactIds?: string[];
  timestamp: string;
}

export interface ReviewPackMetadata {
  packId: string;
  taskId: string;
  worktreePath: string;
  baseRevision?: string;
  contentHash: string;
  changedFileCount: number;
  createdAt: string;
  stale?: boolean;
}

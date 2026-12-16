import { createHash } from 'node:crypto';
import type {
  ApplyVerificationOperationContext,
  ApplyVerificationOperationResult,
  PostApplyVerificationResult,
} from '@atris-agent-code/domain';

const MAX_SUMMARY_CHARS = 4_000;
const MAX_EVIDENCE_ITEMS = 20;
const MAX_EVIDENCE_CHARS = 16_384;

export interface ScopedApplyVerificationInput
  extends Omit<ApplyVerificationOperationContext, 'operationId' | 'idempotencyKey'> {
  candidateId?: string;
  expectedRevision?: string;
  allowAutoCommit?: boolean;
}

export interface ScopedApplyVerificationOperationContext extends ApplyVerificationOperationContext {
  candidateId?: string;
  expectedRevision?: string;
  allowAutoCommit?: boolean;
}

export interface ApplyOperationTaskContext {
  operationId: string;
  idempotencyKey: string;
  expectedRevision?: string;
  allowAutoCommit?: boolean;
}

interface OperationRow {
  id: string;
  mission_id: string;
  plan_id: string;
  run_id: string | null;
  idempotency_key: string;
  apply_phase: 'pending' | 'in_progress' | 'applied' | 'blocked';
  verification_phase: 'pending' | 'running' | 'blocked' | 'completed';
  builder_task_ids: string;
  applied_task_ids: string;
  verification_passed: number | null;
  summary: string | null;
  evidence: string | null;
  error: string | null;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function parseTaskIdsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function taskIdsEqual(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((id, index) => id === right[index]);
}

function resolveOperationIdentity(context: ScopedApplyVerificationInput): {
  operationId: string;
  idempotencyKey: string;
  runId?: string;
  candidateId?: string;
  expectedRevision?: string;
  isCandidateScoped: boolean;
} {
  const runId = normalizeOptionalString(context.runId);
  const candidateId = normalizeOptionalString(context.candidateId);
  const expectedRevision = normalizeOptionalString(context.expectedRevision);
  const isCandidateScoped = Boolean(candidateId || expectedRevision);

  if (isCandidateScoped) {
    if (!candidateId || !expectedRevision) {
      throw new Error('Candidate-scoped apply operation requires both candidateId and expectedRevision.');
    }
    const scopeDigest = createHash('sha256')
      .update(JSON.stringify({
        missionId: context.missionId,
        planId: context.planId,
        runId: runId ?? null,
        candidateId,
        expectedRevision,
      }))
      .digest('hex')
      .slice(0, 16);
    const operationId = `apply-verify:${context.missionId}:${context.planId}:${candidateId}:${scopeDigest}`;
    return {
      operationId,
      idempotencyKey: operationId,
      runId,
      candidateId,
      expectedRevision,
      isCandidateScoped: true,
    };
  }

  const operationId = `apply-verify:${context.missionId}:${context.planId}`;
  return {
    operationId,
    idempotencyKey: operationId,
    runId,
    isCandidateScoped: false,
  };
}

function assertOperationMatchesContext(
  row: OperationRow,
  context: ScopedApplyVerificationInput,
  expectedIdentity: ReturnType<typeof resolveOperationIdentity>,
): void {
  if (row.id !== expectedIdentity.operationId || row.idempotency_key !== expectedIdentity.idempotencyKey) {
    throw new Error(
      `Persisted apply operation '${row.id}' does not match requested operation '${expectedIdentity.operationId}'.`,
    );
  }
  if (row.mission_id !== context.missionId || row.plan_id !== context.planId) {
    throw new Error(
      `Persisted apply operation '${row.id}' belongs to (${row.mission_id}, ${row.plan_id}), not (${context.missionId}, ${context.planId}).`,
    );
  }
  if (expectedIdentity.isCandidateScoped) {
    if ((row.run_id || null) !== (expectedIdentity.runId || null)) {
      throw new Error(
        `Persisted apply operation '${row.id}' run '${row.run_id || ''}' does not match requested run '${expectedIdentity.runId || ''}'.`,
      );
    }
  } else if (expectedIdentity.runId && row.run_id && row.run_id !== expectedIdentity.runId) {
    throw new Error(
      `Persisted apply operation '${row.id}' run '${row.run_id}' does not match requested run '${expectedIdentity.runId}'.`,
    );
  }
  const persistedBuilderIds = parseTaskIdsJson(row.builder_task_ids);
  if (!taskIdsEqual(persistedBuilderIds, context.builderTaskIds)) {
    throw new Error(
      `Persisted apply operation '${row.id}' builder tasks [${persistedBuilderIds.join(', ')}] do not match requested tasks [${context.builderTaskIds.join(', ')}].`,
    );
  }
  if (expectedIdentity.candidateId && !context.builderTaskIds.includes(expectedIdentity.candidateId)) {
    throw new Error(
      `Candidate-scoped apply operation '${row.id}' must include candidate '${expectedIdentity.candidateId}' in builderTaskIds.`,
    );
  }
}

function boundedResult(result: PostApplyVerificationResult): PostApplyVerificationResult {
  const summary = String(result.summary || '').slice(0, MAX_SUMMARY_CHARS);
  const evidence: string[] = [];
  let remaining = MAX_EVIDENCE_CHARS;
  for (const value of Array.isArray(result.evidence) ? result.evidence.slice(0, MAX_EVIDENCE_ITEMS) : []) {
    const item = String(value).slice(0, remaining);
    if (!item) continue;
    evidence.push(item);
    remaining -= item.length;
    if (remaining <= 0) break;
  }
  return { passed: result.passed === true, summary, evidence };
}

export class ApplyVerificationOperationStore {
  constructor(private readonly sqlite: any) {}

  get(missionId: string, planId: string): OperationRow | null {
    return this.sqlite.prepare(`SELECT id, mission_id, plan_id, run_id, idempotency_key,
      apply_phase, verification_phase, builder_task_ids, applied_task_ids,
      verification_passed, summary, evidence, error FROM apply_verification_operations
      WHERE mission_id = ? AND plan_id = ?`).get(missionId, planId) as OperationRow | undefined || null;
  }

  getById(operationId: string): OperationRow | null {
    return this.sqlite.prepare(`SELECT id, mission_id, plan_id, run_id, idempotency_key,
      apply_phase, verification_phase, builder_task_ids, applied_task_ids,
      verification_passed, summary, evidence, error FROM apply_verification_operations
      WHERE id = ?`).get(operationId) as OperationRow | undefined || null;
  }

  ensure(context: ScopedApplyVerificationInput): ScopedApplyVerificationOperationContext {
    const identity = resolveOperationIdentity(context);
    if (identity.candidateId && !context.builderTaskIds.includes(identity.candidateId)) {
      throw new Error(
        `Candidate-scoped apply operation '${identity.operationId}' must include candidate '${identity.candidateId}' in builderTaskIds.`,
      );
    }

    const existingById = this.getById(identity.operationId);
    if (existingById) {
      assertOperationMatchesContext(existingById, context, identity);
      return {
        ...context,
        runId: identity.runId ?? context.runId,
        ...(identity.candidateId ? { candidateId: identity.candidateId } : {}),
        ...(identity.expectedRevision ? { expectedRevision: identity.expectedRevision } : {}),
        operationId: identity.operationId,
        idempotencyKey: identity.idempotencyKey,
      };
    }

    const now = new Date().toISOString();
    try {
      this.sqlite.prepare(`INSERT INTO apply_verification_operations
        (id, mission_id, plan_id, run_id, idempotency_key, apply_phase, verification_phase,
         builder_task_ids, applied_task_ids, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'pending', 'pending', ?, '[]', ?, ?)`)
        .run(
          identity.operationId,
          context.missionId,
          context.planId,
          identity.runId || null,
          identity.idempotencyKey,
          JSON.stringify(context.builderTaskIds),
          now,
          now,
        );
    } catch (error: any) {
      const code = String(error?.code || '');
      const message = String(error?.message || '');
      if (code.includes('SQLITE_CONSTRAINT') || /UNIQUE constraint/i.test(message)) {
        const concurrentById = this.getById(identity.operationId);
        if (concurrentById) {
          assertOperationMatchesContext(concurrentById, context, identity);
          return {
            ...context,
            runId: identity.runId ?? context.runId,
            ...(identity.candidateId ? { candidateId: identity.candidateId } : {}),
            ...(identity.expectedRevision ? { expectedRevision: identity.expectedRevision } : {}),
            operationId: identity.operationId,
            idempotencyKey: identity.idempotencyKey,
          };
        }
        const conflicting = this.get(context.missionId, context.planId);
        throw new Error(
          `Persisted apply operation '${conflicting?.id || 'unknown'}' does not match requested operation '${identity.operationId}'.`,
        );
      }
      throw error;
    }

    return {
      ...context,
      runId: identity.runId ?? context.runId,
      ...(identity.candidateId ? { candidateId: identity.candidateId } : {}),
      ...(identity.expectedRevision ? { expectedRevision: identity.expectedRevision } : {}),
      operationId: identity.operationId,
      idempotencyKey: identity.idempotencyKey,
    };
  }

  claimApply(operationId: string): boolean {
    return this.sqlite.prepare(`UPDATE apply_verification_operations SET apply_phase = 'in_progress',
      updated_at = ? WHERE id = ? AND apply_phase = 'pending'`)
      .run(new Date().toISOString(), operationId).changes === 1;
  }

  recordApplied(operationId: string, taskIds: string[]): void {
    this.sqlite.prepare(`UPDATE apply_verification_operations SET apply_phase = 'applied',
      applied_task_ids = ?, verification_phase = 'pending', error = NULL, updated_at = ?
      WHERE id = ? AND apply_phase = 'in_progress'`)
      .run(JSON.stringify(taskIds), new Date().toISOString(), operationId);
  }

  blockApply(operationId: string, error: unknown): void {
    this.sqlite.prepare(`UPDATE apply_verification_operations SET apply_phase = 'blocked', error = ?, updated_at = ?
      WHERE id = ? AND apply_phase = 'in_progress'`)
      .run(String(error instanceof Error ? error.message : error).slice(0, MAX_SUMMARY_CHARS), new Date().toISOString(), operationId);
  }

  claimVerification(operationId: string): boolean {
    return this.sqlite.prepare(`UPDATE apply_verification_operations SET verification_phase = 'running',
      error = NULL, updated_at = ? WHERE id = ? AND apply_phase = 'applied'
      AND verification_phase IN ('pending', 'blocked')`)
      .run(new Date().toISOString(), operationId).changes === 1;
  }

  finishVerification(operationId: string, raw: PostApplyVerificationResult): PostApplyVerificationResult {
    const result = boundedResult(raw);
    const now = new Date().toISOString();
    this.sqlite.prepare(`UPDATE apply_verification_operations SET verification_phase = ?, verification_passed = ?,
      summary = ?, evidence = ?, error = ?, updated_at = ?, completed_at = ?
      WHERE id = ? AND verification_phase = 'running'`)
      .run(result.passed ? 'completed' : 'blocked', result.passed ? 1 : 0, result.summary,
        JSON.stringify(result.evidence), result.passed ? null : result.summary, now, result.passed ? now : null, operationId);
    return result;
  }

  recoverInterrupted(): void {
    const now = new Date().toISOString();
    this.sqlite.transaction(() => {
      this.sqlite.prepare(`UPDATE apply_verification_operations SET apply_phase = 'blocked', updated_at = ?,
        error = COALESCE(error, 'Gateway restarted during apply; external state requires reconciliation')
        WHERE apply_phase = 'in_progress'`).run(now);
      this.sqlite.prepare(`UPDATE apply_verification_operations SET verification_phase = 'blocked', updated_at = ?,
        error = COALESCE(error, 'Gateway restarted during verification; retry is safe')
        WHERE verification_phase = 'running'`).run(now);
    })();
  }

}

export async function executeApplyVerificationOperation(
  store: ApplyVerificationOperationStore,
  context: ScopedApplyVerificationInput,
  apply: (taskId: string, operation: ApplyOperationTaskContext) => Promise<{ success: boolean; output?: string }>,
  verify: (context: ScopedApplyVerificationOperationContext) => Promise<PostApplyVerificationResult>,
): Promise<ApplyVerificationOperationResult> {
  const identity = resolveOperationIdentity(context);
  const operation = store.ensure(context);
  let row = store.getById(operation.operationId);
  if (!row) {
    throw new Error(`Apply operation '${operation.operationId}' could not be loaded after initialization.`);
  }
  assertOperationMatchesContext(row, context, identity);
  if (row.apply_phase === 'blocked') throw new Error(row.error || 'Apply operation requires explicit reconciliation.');
  if (row.apply_phase === 'pending') {
    if (!store.claimApply(operation.operationId)) throw new Error('Apply operation is already claimed.');
    const applied: string[] = [];
    try {
      for (const taskId of context.builderTaskIds) {
        const result = await apply(taskId, {
          operationId: operation.operationId,
          idempotencyKey: `${operation.idempotencyKey}:task:${taskId}`,
          ...(identity.expectedRevision ? { expectedRevision: identity.expectedRevision } : {}),
          ...(context.allowAutoCommit === false ? { allowAutoCommit: false } : {}),
        });
        if (!result.success) throw new Error(result.output || `Applying task ${taskId} failed.`);
        applied.push(taskId);
      }
      store.recordApplied(operation.operationId, applied);
    } catch (error) {
      store.blockApply(operation.operationId, error);
      throw error;
    }
    row = store.getById(operation.operationId)!;
  }
  if (row.apply_phase !== 'applied') throw new Error('Apply operation is in progress and cannot be replayed.');
  const appliedTaskIds = parseTaskIdsJson(row.applied_task_ids);
  if (!taskIdsEqual(appliedTaskIds, context.builderTaskIds)
    || (identity.candidateId && !appliedTaskIds.includes(identity.candidateId))) {
    throw new Error(
      `Persisted apply operation '${row.id}' applied tasks [${appliedTaskIds.join(', ')}] do not match expected tasks [${context.builderTaskIds.join(', ')}].`,
    );
  }
  if (row.verification_phase === 'completed') {
    return { operationId: row.id, appliedTaskIds, passed: row.verification_passed === 1,
      summary: row.summary || '', evidence: row.evidence ? JSON.parse(row.evidence) : [] };
  }
  if (!store.claimVerification(operation.operationId)) throw new Error('Verification operation is already claimed.');
  let verified: PostApplyVerificationResult;
  try { verified = await verify(operation); }
  catch (error) { verified = { passed: false, summary: String(error instanceof Error ? error.message : error), evidence: [] }; }
  const result = store.finishVerification(operation.operationId, verified);
  const refreshedAppliedTaskIds = parseTaskIdsJson(store.getById(operation.operationId)?.applied_task_ids);
  if (!taskIdsEqual(refreshedAppliedTaskIds, context.builderTaskIds)
    || (identity.candidateId && !refreshedAppliedTaskIds.includes(identity.candidateId))) {
    throw new Error(
      `Persisted apply operation '${operation.operationId}' applied tasks [${refreshedAppliedTaskIds.join(', ')}] do not match expected tasks [${context.builderTaskIds.join(', ')}].`,
    );
  }
  return { ...result, operationId: operation.operationId, appliedTaskIds: refreshedAppliedTaskIds };
}

export type ApprovalFile = { path: string; revision: string };
export type ChangeResult = {
  completed: string[];
  conflicts?: Array<{ path: string; reason: string }>;
  error?: string;
};

// Keep the gateway's per-request limit and serialize writes to the same project.
const batchSize = 200;

export async function approveChanges(
  files: ApprovalFile[],
  submit: (batch: ApprovalFile[]) => Promise<ChangeResult>,
  progress: (processed: number) => void,
  missingResult: string,
) {
  const completed: string[] = [];
  const conflicts: NonNullable<ChangeResult['conflicts']> = [];
  const retry: ApprovalFile[] = [];
  let error: string | undefined;
  progress(0);
  for (let start = 0; start < files.length; start += batchSize) {
    const batch = files.slice(start, start + batchSize);
    let result: ChangeResult;
    try {
      result = await submit(batch);
    } catch (cause) {
      // The server may have committed part of this request. Refresh before offering
      // the remaining revisions; never replay a request automatically.
      error = cause instanceof Error && cause.message || missingResult;
      retry.push(...files.slice(start));
      break;
    }
    const done = new Set(result.completed);
    const reasons = new Map(result.conflicts?.map(item => [item.path, item.reason]));
    for (const file of batch) {
      if (done.has(file.path)) completed.push(file.path);
      else {
        conflicts.push({ path: file.path, reason: reasons.get(file.path) || result.error || missingResult });
        retry.push(file);
      }
    }
    progress(start + batch.length);
    if (result.error) {
      error = result.error;
      retry.push(...files.slice(start + batch.length));
      break;
    }
  }
  return { completed, conflicts, error, retry };
}

export function retryableApprovals<T extends { path: string; revision?: string; state?: string }>(
  retry: ApprovalFile[],
  current: T[],
) {
  const revisions = new Map(retry.map(file => [file.path, file.revision]));
  return current.filter(file => file.state === 'pending' && file.revision && revisions.get(file.path) === file.revision);
}

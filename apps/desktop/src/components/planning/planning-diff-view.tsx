import { useMemo } from 'react';
import { useI18n } from '@/stores/language-store';

export interface DiffLine {
  kind: 'context' | 'add' | 'remove';
  text: string;
  oldLine?: number;
  newLine?: number;
}

/** Compute a bounded line-level diff between two text snapshots. */
export function computeLineDiff(before: string, after: string, maxLines = 1200): DiffLine[] {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  if (a.length > maxLines || b.length > maxLines) {
    return [
      ...a.slice(0, 80).map((text, idx) => ({ kind: 'remove' as const, text, oldLine: idx + 1 })),
      ...b.slice(0, 80).map((text, idx) => ({ kind: 'add' as const, text, newLine: idx + 1 })),
    ];
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      result.push({ kind: 'context', text: a[i], oldLine: i + 1, newLine: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ kind: 'remove', text: a[i], oldLine: i + 1 });
      i++;
    } else {
      result.push({ kind: 'add', text: b[j], newLine: j + 1 });
      j++;
    }
  }
  while (i < m) {
    result.push({ kind: 'remove', text: a[i], oldLine: i + 1 });
    i++;
  }
  while (j < n) {
    result.push({ kind: 'add', text: b[j], newLine: j + 1 });
    j++;
  }
  return result;
}

export function PlanningDiffView({
  before,
  after,
  beforeLabel,
  afterLabel,
  summaryItems,
  maxHeightClass = 'max-h-[45vh]',
}: {
  before: string;
  after: string;
  beforeLabel?: string;
  afterLabel?: string;
  summaryItems?: string[];
  maxHeightClass?: string;
}) {
  const { t } = useI18n();
  const resolvedBeforeLabel = beforeLabel ?? t('Current');
  const resolvedAfterLabel = afterLabel ?? t('Proposed');
  const lines = useMemo(() => computeLineDiff(before, after), [before, after]);
  const stats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const line of lines) {
      if (line.kind === 'add') added++;
      else if (line.kind === 'remove') removed++;
    }
    return { added, removed };
  }, [lines]);

  return (
    <div className="min-w-0 space-y-3">
      {summaryItems && summaryItems.length > 0 && (
        <ul className="space-y-1 rounded-lg border border-border bg-muted/20 p-3 text-xs leading-5">
          {summaryItems.map((item, idx) => (
            <li key={idx} className="flex items-start gap-2">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
              <span className="min-w-0 break-words">{item}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span className="truncate">
            {resolvedBeforeLabel} → {resolvedAfterLabel}
          </span>
          <span className="flex items-center gap-2 font-mono tabular-nums">
            <span className="text-emerald-600 dark:text-emerald-400">+{stats.added}</span>
            <span className="text-destructive">-{stats.removed}</span>
          </span>
        </div>
        <div className={`${maxHeightClass} overflow-auto font-mono text-[11px] leading-5`}>
          {lines.length === 0 ? (
            <p className="p-4 text-center text-xs text-muted-foreground">{t('No text differences.')}</p>
          ) : (
            lines.map((line, index) => (
              <div
                key={index}
                className={`flex min-w-0 px-2 py-0.5 ${
                  line.kind === 'add'
                    ? 'bg-emerald-500/10 text-emerald-900 dark:text-emerald-200'
                    : line.kind === 'remove'
                      ? 'bg-destructive/10 text-destructive'
                      : 'text-muted-foreground'
                }`}
              >
                <span className="w-8 shrink-0 select-none pr-2 text-right opacity-60 tabular-nums">
                  {line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{line.text || ' '}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

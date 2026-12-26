export const DEFAULT_TIMELINE_WINDOW = 160;

export interface TailWindow<T> {
  items: T[];
  hiddenCount: number;
  hiddenUnits?: number;
}

export function tailWindow<T>(items: T[], visibleCount: number): TailWindow<T> {
  const count = Math.max(0, Math.floor(visibleCount));
  const hiddenCount = Math.max(0, items.length - count);
  return { items: items.slice(hiddenCount), hiddenCount };
}

/**
 * Slices a timeline from the tail while counting only primary conversational
 * entries (skipping auxiliary thoughts/tool/activity entries) and snapping the
 * cut back to include any leading auxiliary entries that belong to the first
 * visible turn so a turn's "Worked" thoughts/tools are never severed.
 */
export function tailWindowByTurns<T>(
  items: T[],
  visiblePrimaryCount: number,
  isAuxiliary: (item: T) => boolean,
): TailWindow<T> {
  const target = Math.max(0, Math.floor(visiblePrimaryCount));
  if (target === 0) {
    const totalPrimary = items.reduce((sum, item) => sum + (isAuxiliary(item) ? 0 : 1), 0);
    return { items: [], hiddenCount: items.length, hiddenUnits: totalPrimary };
  }
  let primarySeen = 0;
  let start = items.length;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (!isAuxiliary(items[i])) {
      primarySeen += 1;
      if (primarySeen > target) break;
    }
    start = i;
  }
  // Include any immediately preceding auxiliary entries (thoughts/tools/activity)
  // that belong to the turn starting at `start`.
  while (start > 0 && isAuxiliary(items[start - 1])) {
    start -= 1;
  }
  let hiddenUnits = 0;
  for (let i = 0; i < start; i += 1) {
    if (!isAuxiliary(items[i])) hiddenUnits += 1;
  }
  return { items: items.slice(start), hiddenCount: start, hiddenUnits };
}

export function growTimelineWindow(current: number, total: number, pageSize = DEFAULT_TIMELINE_WINDOW): number {
  return Math.min(total, Math.max(0, current) + Math.max(1, pageSize));
}

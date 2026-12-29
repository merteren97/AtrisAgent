import { useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock,
  Zap,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/stores/language-store';
import type {
  PlanningBoardItem,
  PlanningBoardItemUsage,
  PlanningBoardVerdict,
  PlanningCollaborator,
  TimelineScheduleVariant,
} from '@/stores/planning-store';
import { InlineCodeText } from './planning-board-kinds';
import { UserAvatar } from './planning-sharing';

export interface TimelineScheduleEntry {
  item: PlanningBoardItem;
  sectionPath?: string[];
  sectionTrail?: string[];
}

export interface ResolvedScheduleEntry {
  entry: TimelineScheduleEntry;
  startMs: number;
  endMs: number;
  durationMs: number;
  isMilestone: boolean;
  dateKey: string;
  authorId: string;
  authorName: string;
  avatarUrl?: string | null;
  email?: string;
  color: string;
  tokens: number;
  costUsd: number;
}

const FALLBACK_COLORS = [
  '#3b82f6',
  '#10b981',
  '#f59e0b',
  '#8b5cf6',
  '#ec4899',
  '#06b6d4',
  '#f97316',
  '#6366f1',
];

const VERDICT_DOT_CLASSES: Record<PlanningBoardVerdict, string> = {
  pass: 'bg-emerald-500',
  warn: 'bg-amber-500',
  fail: 'bg-destructive',
  info: 'bg-primary',
};

const HOUR_MS = 3_600_000;

function pickFallbackColor(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  return FALLBACK_COLORS[Math.abs(hash) % FALLBACK_COLORS.length];
}

export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

export function formatCostUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

export function usageTotalTokens(usage?: PlanningBoardItemUsage): number {
  if (!usage) return 0;
  if (typeof usage.totalTokens === 'number' && usage.totalTokens > 0) return usage.totalTokens;
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cachedTokens ?? 0) + (usage.reasoningTokens ?? 0);
}

export function formatDurationMs(
  ms: number,
  t: (k: string, v?: Record<string, string | number>) => string,
): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 60_000) {
    return t('{s}s', { s: Math.max(1, Math.round(ms / 1000)) });
  }
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 60) {
    return t('{m}m', { m: totalMinutes });
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (minutes === 0) {
    return t('{h}h', { h: hours });
  }
  return t('{h}h {m}m', { h: hours, m: minutes });
}

export function resolveScheduleDuration(item: PlanningBoardItem): {
  startMs: number;
  endMs: number;
  durationMs: number;
  isMilestone: boolean;
} {
  const rawEnd = item.createdAt || item.updatedAt;
  const parsedEnd = rawEnd ? Date.parse(rawEnd) : Number.NaN;
  const endMs = Number.isNaN(parsedEnd) ? Date.now() : parsedEnd;

  const metaDuration =
    typeof item.meta?.durationMs === 'number' && Number.isFinite(item.meta.durationMs) && item.meta.durationMs > 0
      ? item.meta.durationMs
      : 0;

  if (item.meta?.startedAt) {
    const parsedStart = Date.parse(item.meta.startedAt);
    if (!Number.isNaN(parsedStart) && parsedStart < endMs) {
      const durationMs = metaDuration > 0 ? metaDuration : endMs - parsedStart;
      return { startMs: parsedStart, endMs, durationMs, isMilestone: durationMs <= 0 };
    }
  }

  if (metaDuration > 0) {
    return { startMs: endMs - metaDuration, endMs, durationMs: metaDuration, isMilestone: false };
  }

  return { startMs: endMs, endMs, durationMs: 0, isMilestone: true };
}

function toDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseDateKey(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

function formatClock(ms: number, language: 'en' | 'tr'): string {
  const d = new Date(ms);
  try {
    return new Intl.DateTimeFormat(language === 'tr' ? 'tr-TR' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
}

function formatDayHeading(dateKey: string, language: 'en' | 'tr', includeWeekday = false): string {
  const date = parseDateKey(dateKey);
  try {
    return new Intl.DateTimeFormat(language === 'tr' ? 'tr-TR' : 'en-US', {
      weekday: includeWeekday ? 'long' : undefined,
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }).format(date);
  } catch {
    return dateKey;
  }
}

function formatShortDate(ms: number, language: 'en' | 'tr'): string {
  const d = new Date(ms);
  try {
    return new Intl.DateTimeFormat(language === 'tr' ? 'tr-TR' : 'en-US', {
      day: 'numeric',
      month: 'short',
    }).format(d);
  } catch {
    return toDateKey(ms);
  }
}

function formatMonthLabel(year: number, monthIndex: number, language: 'en' | 'tr'): string {
  const date = new Date(year, monthIndex, 1);
  try {
    return new Intl.DateTimeFormat(language === 'tr' ? 'tr-TR' : 'en-US', {
      month: 'long',
      year: 'numeric',
    }).format(date);
  } catch {
    return `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
  }
}

function resolveEntries(
  entries: TimelineScheduleEntry[],
  collaborators?: PlanningCollaborator[],
): ResolvedScheduleEntry[] {
  const collabById = new Map<string, PlanningCollaborator>();
  for (const c of collaborators || []) {
    collabById.set(c.userId, c);
  }

  return entries.map(entry => {
    const item = entry.item;
    const { startMs, endMs, durationMs, isMilestone } = resolveScheduleDuration(item);
    const author = item.createdBy || item.updatedBy;
    const authorId = author?.userId || 'unassigned';
    const collab = collabById.get(authorId);
    const authorName = author?.displayName || collab?.displayName || '—';
    const avatarUrl = author?.avatarUrl ?? collab?.avatarUrl;
    const email = collab?.email;
    const color = collab?.color || pickFallbackColor(authorId || authorName);
    const tokens = usageTotalTokens(item.meta?.usage);
    const costUsd = item.meta?.usage?.costUsd ?? 0;

    return {
      entry,
      startMs,
      endMs,
      durationMs,
      isMilestone,
      dateKey: toDateKey(endMs),
      authorId,
      authorName,
      avatarUrl,
      email,
      color,
      tokens,
      costUsd,
    };
  });
}

function buildHourTicks(startMs: number, endMs: number): number[] {
  const spanHours = Math.max(1, Math.round((endMs - startMs) / HOUR_MS));
  const stepHours = spanHours <= 8 ? 1 : spanHours <= 16 ? 2 : spanHours <= 24 ? 3 : 4;
  const ticks: number[] = [];
  for (let ms = startMs; ms <= endMs; ms += stepHours * HOUR_MS) {
    ticks.push(ms);
  }
  if (ticks[ticks.length - 1] !== endMs && endMs - ticks[ticks.length - 1] >= HOUR_MS * 0.5) {
    ticks.push(endMs);
  }
  return ticks;
}

function ScheduleBarTooltipContent({
  item,
  language,
  t,
}: {
  item: ResolvedScheduleEntry;
  language: 'en' | 'tr';
  t: (k: string, v?: Record<string, string | number>) => string;
}) {
  const durLabel = item.durationMs > 0 ? formatDurationMs(item.durationMs, t) : t('Point-in-time update');
  const timeText = item.isMilestone
    ? formatClock(item.endMs, language)
    : `${formatClock(item.startMs, language)} – ${formatClock(item.endMs, language)}`;
  return (
    <div className="max-w-xs space-y-1 text-[11px]">
      <p className="font-semibold text-foreground">{item.entry.item.title}</p>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground">
        <span>{item.authorName}</span>
        <span>·</span>
        <span className="tabular-nums">{timeText}</span>
        <span>·</span>
        <span className="font-medium text-foreground tabular-nums">{durLabel}</span>
      </div>
      {(item.tokens > 0 || item.costUsd > 0) && (
        <p className="font-mono text-[10px] tabular-nums text-amber-700 dark:text-amber-300">
          {item.tokens > 0 ? `${formatTokenCount(item.tokens)} tok` : ''}
          {item.tokens > 0 && item.costUsd > 0 ? ' · ' : ''}
          {item.costUsd > 0 ? formatCostUsd(item.costUsd) : ''}
        </p>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Variation 1: Daily Gantt / Time-Bar Chart                                  */
/* -------------------------------------------------------------------------- */

function GanttScheduleView({
  resolved,
  language,
  t,
  onOpenModal,
}: {
  resolved: ResolvedScheduleEntry[];
  language: 'en' | 'tr';
  t: (k: string, v?: Record<string, string | number>) => string;
  onOpenModal: (itemId: string) => void;
}) {
  const days = useMemo(() => {
    const groups = new Map<string, ResolvedScheduleEntry[]>();
    for (const r of resolved) {
      const list = groups.get(r.dateKey);
      if (list) list.push(r);
      else groups.set(r.dateKey, [r]);
    }
    return Array.from(groups.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([dateKey, items]) => {
        const sorted = [...items].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
        let minStart = Infinity;
        let maxEnd = -Infinity;
        let totalDurationMs = 0;
        let totalTokens = 0;
        let totalCostUsd = 0;
        for (const r of sorted) {
          if (r.startMs < minStart) minStart = r.startMs;
          if (r.endMs > maxEnd) maxEnd = r.endMs;
          totalDurationMs += r.durationMs;
          totalTokens += r.tokens;
          totalCostUsd += r.costUsd;
        }
        const rangeStartDate = new Date(minStart);
        rangeStartDate.setMinutes(0, 0, 0);
        let rangeStart = rangeStartDate.getTime();

        const rangeEndDate = new Date(maxEnd);
        if (rangeEndDate.getMinutes() > 0 || rangeEndDate.getSeconds() > 0 || rangeEndDate.getMilliseconds() > 0) {
          rangeEndDate.setHours(rangeEndDate.getHours() + 1, 0, 0, 0);
        } else {
          rangeEndDate.setMinutes(0, 0, 0);
        }
        let rangeEnd = rangeEndDate.getTime();
        if (rangeEnd - rangeStart < HOUR_MS * 2) {
          rangeEnd = rangeStart + HOUR_MS * 2;
        }
        const ticks = buildHourTicks(rangeStart, rangeEnd);
        return {
          dateKey,
          items: sorted,
          rangeStart,
          rangeEnd,
          span: Math.max(HOUR_MS, rangeEnd - rangeStart),
          ticks,
          totalDurationMs,
          totalTokens,
          totalCostUsd,
        };
      });
  }, [resolved]);

  return (
    <div className="space-y-4">
      {days.map(day => {
        const durText = formatDurationMs(day.totalDurationMs, t);
        return (
          <section key={day.dateKey} className="overflow-hidden rounded-xl border border-border/70 bg-card">
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-4 py-2.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-semibold text-foreground">{formatDayHeading(day.dateKey, language)}</span>
                <span className="text-muted-foreground">·</span>
                <span className="tabular-nums text-muted-foreground">
                  {t('{count} updates', { count: day.items.length })}
                </span>
                {durText && (
                  <>
                    <span className="text-muted-foreground">·</span>
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium tabular-nums text-foreground/90">
                      <Clock className="h-3 w-3 text-muted-foreground" />
                      {durText}
                    </span>
                  </>
                )}
                {day.totalTokens > 0 && (
                  <>
                    <span className="text-muted-foreground">·</span>
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-amber-700 dark:text-amber-300">
                      <Zap className="h-3 w-3" />
                      {formatTokenCount(day.totalTokens)} tok
                    </span>
                  </>
                )}
                {day.totalCostUsd > 0 && (
                  <>
                    <span className="text-muted-foreground">·</span>
                    <span className="font-mono text-[11px] tabular-nums text-amber-700 dark:text-amber-300">
                      {formatCostUsd(day.totalCostUsd)}
                    </span>
                  </>
                )}
              </div>
              <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                {formatClock(day.rangeStart, language)} – {formatClock(day.rangeEnd, language)}
              </span>
            </header>

            {/* Time ruler */}
            <div className="flex border-b border-border/50 bg-muted/10 px-3 py-1.5 sm:px-4">
              <div className="hidden w-48 shrink-0 pr-3 text-[10px] font-medium uppercase tracking-wider text-muted-foreground sm:block lg:w-56">
                {t('Update')}
              </div>
              <div className="relative h-4 min-w-0 flex-1">
                {day.ticks.map((tick, idx) => {
                  const pct = ((tick - day.rangeStart) / day.span) * 100;
                  const alignClass =
                    idx === 0
                      ? 'translate-x-0'
                      : idx === day.ticks.length - 1
                        ? '-translate-x-full'
                        : '-translate-x-1/2';
                  return (
                    <span
                      key={tick}
                      style={{ left: `${pct}%` }}
                      className={`absolute top-0 whitespace-nowrap font-mono text-[10px] tabular-nums text-muted-foreground ${alignClass}`}
                    >
                      {formatClock(tick, language)}
                    </span>
                  );
                })}
              </div>
            </div>

            {/* Rows */}
            <div className="divide-y divide-border/45">
              {day.items.map(r => {
                const { item } = r.entry;
                const verdictDot = item.meta?.verdict ? VERDICT_DOT_CLASSES[item.meta.verdict] : null;
                const startPct = Math.max(0, Math.min(100, ((r.startMs - day.rangeStart) / day.span) * 100));
                const rawWidthPct = ((r.endMs - r.startMs) / day.span) * 100;
                const widthPct = r.isMilestone ? 0 : Math.max(1.8, Math.min(100 - startPct, rawWidthPct));
                const durLabel = formatDurationMs(r.durationMs, t);
                const pillParts: string[] = [];
                if (durLabel) pillParts.push(durLabel);
                if (r.tokens > 0) pillParts.push(`${formatTokenCount(r.tokens)}`);
                if (r.costUsd > 0) pillParts.push(formatCostUsd(r.costUsd));
                const placePillLeft = startPct + widthPct > 72;

                return (
                  <button
                    key={`${r.entry.sectionPath?.join('/') || 'sec'}:${item.id}`}
                    type="button"
                    onClick={() => onOpenModal(item.id)}
                    className="group flex w-full flex-col gap-1.5 px-3 py-2 text-left transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:flex-row sm:items-center sm:gap-0 sm:px-4"
                  >
                    <div className="flex w-full min-w-0 items-center gap-2 sm:w-48 sm:shrink-0 sm:pr-3 lg:w-56">
                      <UserAvatar
                        name={r.authorName}
                        email={r.email}
                        avatarUrl={r.avatarUrl}
                        size="xs"
                        className="shrink-0"
                      />
                      <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground group-hover:text-primary">
                        <InlineCodeText text={item.title} />
                      </span>
                      {verdictDot && (
                        <span
                          aria-hidden="true"
                          className={`h-2 w-2 shrink-0 rounded-full ${verdictDot}`}
                          title={item.meta?.verdict}
                        />
                      )}
                    </div>

                    <div className="relative h-8 w-full min-w-0 flex-1 overflow-hidden rounded-md bg-muted/20">
                      {/* Hour gridlines */}
                      {day.ticks.map(tick => {
                        const pct = ((tick - day.rangeStart) / day.span) * 100;
                        return (
                          <span
                            key={tick}
                            aria-hidden="true"
                            style={{ left: `${pct}%` }}
                            className="pointer-events-none absolute inset-y-0 border-l border-border/35"
                          />
                        );
                      })}

                      <Tooltip delayDuration={200}>
                        <TooltipTrigger asChild>
                          {r.isMilestone ? (
                            <span
                              style={{ left: `${startPct}%` }}
                              className="absolute inset-y-0 flex items-center"
                            >
                              <span
                                style={{ backgroundColor: r.color }}
                                className="-ml-1.5 h-3 w-3 rotate-45 rounded-[2px] border border-background shadow-sm transition-transform group-hover:scale-125"
                              />
                              {pillParts.length > 0 && (
                                <span
                                  className={`pointer-events-none absolute whitespace-nowrap rounded border border-border/70 bg-background/90 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-foreground/85 shadow-xs ${
                                    placePillLeft ? 'right-3' : 'left-3'
                                  }`}
                                >
                                  {pillParts.join(' · ')}
                                </span>
                              )}
                            </span>
                          ) : (
                            <span
                              style={{
                                left: `${startPct}%`,
                                width: `${widthPct}%`,
                                backgroundColor: `${r.color}24`,
                                borderColor: `${r.color}88`,
                                borderLeftColor: r.color,
                              }}
                              className="absolute top-1.5 bottom-1.5 flex min-w-[10px] items-center rounded border border-l-[3px] px-1.5 transition-shadow group-hover:shadow-sm"
                            >
                              {widthPct >= 20 && pillParts.length > 0 && (
                                <span className="truncate font-mono text-[10px] font-medium tabular-nums text-foreground">
                                  {pillParts.join(' · ')}
                                </span>
                              )}
                            </span>
                          )}
                        </TooltipTrigger>
                        <TooltipContent side="top">
                          <ScheduleBarTooltipContent item={r} language={language} t={t} />
                        </TooltipContent>
                      </Tooltip>

                      {!r.isMilestone && widthPct < 20 && pillParts.length > 0 && (
                        <span
                          style={
                            placePillLeft
                              ? { right: `${Math.max(0.5, 100 - startPct + 0.8)}%` }
                              : { left: `${Math.min(99, startPct + widthPct + 0.8)}%` }
                          }
                          className="pointer-events-none absolute top-1/2 -translate-y-1/2 whitespace-nowrap rounded border border-border/60 bg-background/90 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground"
                        >
                          {pillParts.join(' · ')}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Variation 2: Contributor Swimlanes                                         */
/* -------------------------------------------------------------------------- */

function SwimlaneScheduleView({
  resolved,
  language,
  t,
  onOpenModal,
}: {
  resolved: ResolvedScheduleEntry[];
  language: 'en' | 'tr';
  t: (k: string, v?: Record<string, string | number>) => string;
  onOpenModal: (itemId: string) => void;
}) {
  const layout = useMemo(() => {
    let minStart = Infinity;
    let maxEnd = -Infinity;
    const dayKeys = new Set<string>();
    for (const r of resolved) {
      if (r.startMs < minStart) minStart = r.startMs;
      if (r.endMs > maxEnd) maxEnd = r.endMs;
      dayKeys.add(r.dateKey);
    }
    const sortedDayKeys = Array.from(dayKeys).sort((a, b) => a.localeCompare(b));
    const isSingleDay = sortedDayKeys.length <= 1;

    let rangeStart: number;
    let rangeEnd: number;
    if (isSingleDay) {
      const s = new Date(minStart);
      s.setMinutes(0, 0, 0);
      rangeStart = s.getTime();
      const e = new Date(maxEnd);
      if (e.getMinutes() > 0 || e.getSeconds() > 0) e.setHours(e.getHours() + 1, 0, 0, 0);
      else e.setMinutes(0, 0, 0);
      rangeEnd = e.getTime();
      if (rangeEnd - rangeStart < HOUR_MS * 2) rangeEnd = rangeStart + HOUR_MS * 2;
    } else {
      rangeStart = minStart;
      rangeEnd = maxEnd;
    }
    const span = Math.max(HOUR_MS, rangeEnd - rangeStart);

    // Axis ticks (used for single-day continuous swimlane)
    const ticks: Array<{ ms: number; label: string }> = isSingleDay
      ? buildHourTicks(rangeStart, rangeEnd).map(ms => ({
          ms,
          label: formatClock(ms, language),
        }))
      : [];

    // Group by contributor
    const laneMap = new Map<
      string,
      {
        authorId: string;
        authorName: string;
        avatarUrl?: string | null;
        email?: string;
        color: string;
        items: ResolvedScheduleEntry[];
        totalDurationMs: number;
        totalTokens: number;
        totalCostUsd: number;
      }
    >();
    let maxItemDuration = 1;
    for (const r of resolved) {
      if (r.durationMs > maxItemDuration) maxItemDuration = r.durationMs;
      let lane = laneMap.get(r.authorId);
      if (!lane) {
        lane = {
          authorId: r.authorId,
          authorName: r.authorName,
          avatarUrl: r.avatarUrl,
          email: r.email,
          color: r.color,
          items: [],
          totalDurationMs: 0,
          totalTokens: 0,
          totalCostUsd: 0,
        };
        laneMap.set(r.authorId, lane);
      }
      lane.items.push(r);
      lane.totalDurationMs += r.durationMs;
      lane.totalTokens += r.tokens;
      lane.totalCostUsd += r.costUsd;
    }

    const minVisualSpan = span * 0.065;
    const lanes = Array.from(laneMap.values())
      .sort(
        (a, b) =>
          b.totalDurationMs - a.totalDurationMs ||
          b.items.length - a.items.length ||
          a.authorName.localeCompare(b.authorName),
      )
      .map(lane => {
        const sorted = [...lane.items].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
        const byDay = new Map<string, ResolvedScheduleEntry[]>();
        for (const r of sorted) {
          const list = byDay.get(r.dateKey);
          if (list) list.push(r);
          else byDay.set(r.dateKey, [r]);
        }
        const tracks: Array<{ lastEnd: number; items: ResolvedScheduleEntry[] }> = [];
        for (const r of sorted) {
          const visualEnd = Math.max(r.endMs, r.startMs + minVisualSpan);
          let placed = false;
          for (const track of tracks) {
            if (track.lastEnd <= r.startMs) {
              track.items.push(r);
              track.lastEnd = visualEnd;
              placed = true;
              break;
            }
          }
          if (!placed) {
            tracks.push({ lastEnd: visualEnd, items: [r] });
          }
        }
        return { ...lane, tracks, byDay };
      });

    return { isSingleDay, sortedDayKeys, maxItemDuration, rangeStart, rangeEnd, span, ticks, lanes };
  }, [resolved, language]);

  if (!layout.isSingleDay) {
    return (
      <div className="overflow-x-auto rounded-xl border border-border/70 bg-card">
        <div className="min-w-[640px]">
          {/* Active-day column headers (zero dead air, zero duplicate dates) */}
          <div
            className="grid border-b border-border/60 bg-muted/20"
            style={{
              gridTemplateColumns: `13rem repeat(${layout.sortedDayKeys.length}, minmax(11rem, 1fr))`,
            }}
          >
            <div className="px-4 py-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {t('Contributor')}
            </div>
            {layout.sortedDayKeys.map(dayKey => {
              const dayItems = resolved.filter(r => r.dateKey === dayKey);
              const dayDur = dayItems.reduce((sum, r) => sum + r.durationMs, 0);
              return (
                <div key={dayKey} className="flex items-center justify-between gap-2 border-l border-border/50 px-3 py-2">
                  <span className="text-[11px] font-semibold text-foreground">
                    {formatShortDate(parseDateKey(dayKey).getTime(), language)}
                  </span>
                  {dayDur > 0 && (
                    <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                      {formatDurationMs(dayDur, t)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>

          {/* Contributor lanes */}
          <div className="divide-y divide-border/60">
            {layout.lanes.map(lane => {
              const durText = formatDurationMs(lane.totalDurationMs, t);
              return (
                <div
                  key={lane.authorId}
                  className="grid"
                  style={{
                    gridTemplateColumns: `13rem repeat(${layout.sortedDayKeys.length}, minmax(11rem, 1fr))`,
                  }}
                >
                  {/* Lane header */}
                  <div className="flex flex-col justify-center gap-1 px-4 py-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: lane.color }}
                      />
                      <UserAvatar
                        name={lane.authorName}
                        email={lane.email}
                        avatarUrl={lane.avatarUrl}
                        size="xs"
                        className="shrink-0"
                      />
                      <span className="truncate text-xs font-semibold text-foreground">{lane.authorName}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-4 text-[10px] text-muted-foreground">
                      <span className="tabular-nums">{t('{count} updates', { count: lane.items.length })}</span>
                      {durText && (
                        <>
                          <span>·</span>
                          <span className="inline-flex items-center gap-0.5 font-mono font-medium tabular-nums text-foreground/85">
                            <Clock className="h-2.5 w-2.5" />
                            {durText}
                          </span>
                        </>
                      )}
                      {(lane.totalTokens > 0 || lane.totalCostUsd > 0) && (
                        <span className="w-full font-mono tabular-nums text-amber-700 dark:text-amber-300">
                          {lane.totalTokens > 0 ? `${formatTokenCount(lane.totalTokens)} tok` : ''}
                          {lane.totalTokens > 0 && lane.totalCostUsd > 0 ? ' · ' : ''}
                          {lane.totalCostUsd > 0 ? formatCostUsd(lane.totalCostUsd) : ''}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Per-day activity cells */}
                  {layout.sortedDayKeys.map(dayKey => {
                    const dayItems = lane.byDay.get(dayKey) || [];
                    return (
                      <div key={dayKey} className="flex flex-col gap-1.5 border-l border-border/50 bg-muted/[0.06] p-2">
                        {dayItems.length === 0 ? (
                          <div className="flex flex-1 items-center justify-center text-[11px] text-muted-foreground/35">
                            —
                          </div>
                        ) : (
                          dayItems.map(r => {
                            const { item } = r.entry;
                            const durLabel = formatDurationMs(r.durationMs, t);
                            const verdictDot = item.meta?.verdict ? VERDICT_DOT_CLASSES[item.meta.verdict] : null;
                            const barPct = r.isMilestone
                              ? 18
                              : Math.max(16, Math.round((r.durationMs / layout.maxItemDuration) * 100));
                            const timeText = r.isMilestone
                              ? formatClock(r.endMs, language)
                              : `${formatClock(r.startMs, language)}–${formatClock(r.endMs, language)}`;
                            return (
                              <Tooltip key={`${r.entry.sectionPath?.join('/') || 'sec'}:${item.id}`} delayDuration={200}>
                                <TooltipTrigger asChild>
                                  <button
                                    type="button"
                                    onClick={() => onOpenModal(item.id)}
                                    style={{
                                      backgroundColor: `${lane.color}18`,
                                      borderColor: `${lane.color}55`,
                                      borderLeftColor: lane.color,
                                    }}
                                    className="group relative flex w-full flex-col gap-1 overflow-hidden rounded-lg border border-l-[3px] px-2.5 py-2 text-left transition-all hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                  >
                                    <div className="flex items-start gap-1.5">
                                      {verdictDot && (
                                        <span
                                          aria-hidden="true"
                                          className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${verdictDot}`}
                                        />
                                      )}
                                      <span className="line-clamp-2 text-[11.5px] font-medium leading-4 text-foreground group-hover:text-primary">
                                        <InlineCodeText text={item.title} />
                                      </span>
                                    </div>
                                    <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] tabular-nums text-muted-foreground">
                                      <span>{timeText}</span>
                                      <span className="flex items-center gap-1">
                                        {durLabel && (
                                          <span className="font-medium text-foreground/90">{durLabel}</span>
                                        )}
                                        {r.costUsd > 0 && (
                                          <span className="text-amber-700 dark:text-amber-300">
                                            · {formatCostUsd(r.costUsd)}
                                          </span>
                                        )}
                                      </span>
                                    </div>
                                    <div className="mt-0.5 h-1 w-full overflow-hidden rounded-full bg-background/50">
                                      <div
                                        className="h-full rounded-full"
                                        style={{ width: `${barPct}%`, backgroundColor: lane.color }}
                                      />
                                    </div>
                                  </button>
                                </TooltipTrigger>
                                <TooltipContent side="top">
                                  <ScheduleBarTooltipContent item={r} language={language} t={t} />
                                </TooltipContent>
                              </Tooltip>
                            );
                          })
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-xl border border-border/70 bg-card">
      {/* Shared axis */}
      <div className="flex border-b border-border/60 bg-muted/20 px-3 py-2 sm:px-4">
        <div className="hidden w-48 shrink-0 pr-3 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground sm:block lg:w-56">
          {t('Contributor')}
        </div>
        <div className="relative h-4 min-w-0 flex-1">
          {layout.ticks.map((tick, idx) => {
            const pct = Math.max(0, Math.min(100, ((tick.ms - layout.rangeStart) / layout.span) * 100));
            const alignClass =
              idx === 0
                ? 'translate-x-0'
                : idx === layout.ticks.length - 1
                  ? '-translate-x-full'
                  : '-translate-x-1/2';
            return (
              <span
                key={`${tick.ms}-${idx}`}
                style={{ left: `${pct}%` }}
                className={`absolute top-0 whitespace-nowrap font-mono text-[10px] tabular-nums text-muted-foreground ${alignClass}`}
              >
                {tick.label}
              </span>
            );
          })}
        </div>
      </div>

      {/* Lanes */}
      <div className="divide-y divide-border/60">
        {layout.lanes.map(lane => {
          const durText = formatDurationMs(lane.totalDurationMs, t);
          return (
            <div key={lane.authorId} className="flex flex-col gap-2 px-3 py-3 sm:flex-row sm:items-stretch sm:gap-0 sm:px-4">
              {/* Lane header */}
              <div className="flex w-full shrink-0 items-center justify-between gap-2 sm:w-48 sm:flex-col sm:items-start sm:justify-center sm:pr-3 lg:w-56">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: lane.color }}
                  />
                  <UserAvatar
                    name={lane.authorName}
                    email={lane.email}
                    avatarUrl={lane.avatarUrl}
                    size="xs"
                    className="shrink-0"
                  />
                  <span className="truncate text-xs font-semibold text-foreground">{lane.authorName}</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px] text-muted-foreground sm:pl-4">
                  <span className="tabular-nums">{t('{count} updates', { count: lane.items.length })}</span>
                  {durText && (
                    <>
                      <span>·</span>
                      <span className="inline-flex items-center gap-0.5 font-mono font-medium tabular-nums text-foreground/85">
                        <Clock className="h-2.5 w-2.5" />
                        {durText}
                      </span>
                    </>
                  )}
                  {(lane.totalTokens > 0 || lane.totalCostUsd > 0) && (
                    <span className="w-full font-mono tabular-nums text-amber-700 dark:text-amber-300">
                      {lane.totalTokens > 0 ? `${formatTokenCount(lane.totalTokens)} tok` : ''}
                      {lane.totalTokens > 0 && lane.totalCostUsd > 0 ? ' · ' : ''}
                      {lane.totalCostUsd > 0 ? formatCostUsd(lane.totalCostUsd) : ''}
                    </span>
                  )}
                </div>
              </div>

              {/* Lane tracks */}
              <div className="relative min-w-0 flex-1 space-y-1.5 overflow-hidden rounded-lg bg-muted/15 p-1.5">
                {layout.ticks.map((tick, idx) => {
                  const pct = Math.max(0, Math.min(100, ((tick.ms - layout.rangeStart) / layout.span) * 100));
                  return (
                    <span
                      key={`${tick.ms}-${idx}`}
                      aria-hidden="true"
                      style={{ left: `${pct}%` }}
                      className="pointer-events-none absolute inset-y-0 border-l border-border/35"
                    />
                  );
                })}
                {lane.tracks.map((track, trackIdx) => (
                  <div key={trackIdx} className="relative h-9 w-full">
                    {track.items.map(r => {
                      const { item } = r.entry;
                      const startPct = Math.max(
                        0,
                        Math.min(96, ((r.startMs - layout.rangeStart) / layout.span) * 100),
                      );
                      const rawWidthPct = ((r.endMs - r.startMs) / layout.span) * 100;
                      const widthPct = Math.max(6, Math.min(100 - startPct, rawWidthPct));
                      const durLabel = formatDurationMs(r.durationMs, t);
                      const verdictDot = item.meta?.verdict ? VERDICT_DOT_CLASSES[item.meta.verdict] : null;
                      return (
                        <Tooltip key={`${r.entry.sectionPath?.join('/') || 'sec'}:${item.id}`} delayDuration={200}>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              onClick={() => onOpenModal(item.id)}
                              style={{
                                left: `${startPct}%`,
                                width: `${widthPct}%`,
                                backgroundColor: `${lane.color}22`,
                                borderColor: `${lane.color}70`,
                                borderLeftColor: lane.color,
                              }}
                              className="absolute inset-y-0 flex min-w-10 flex-col justify-center overflow-hidden rounded-md border border-l-[3px] px-2 text-left transition-shadow hover:z-10 hover:shadow-sm focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <div className="flex items-center gap-1">
                                {verdictDot && (
                                  <span
                                    aria-hidden="true"
                                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${verdictDot}`}
                                  />
                                )}
                                <span className="truncate text-[11px] font-medium text-foreground">
                                  <InlineCodeText text={item.title} />
                                </span>
                              </div>
                              {durLabel && (
                                <span className="truncate font-mono text-[9.5px] tabular-nums text-muted-foreground">
                                  {durLabel}
                                </span>
                              )}
                            </button>
                          </TooltipTrigger>
                          <TooltipContent side="top">
                            <ScheduleBarTooltipContent item={r} language={language} t={t} />
                          </TooltipContent>
                        </Tooltip>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Variation 3: Monthly Calendar Grid + Selected Day Breakdown                */
/* -------------------------------------------------------------------------- */

function CalendarScheduleView({
  resolved,
  language,
  t,
  onOpenModal,
}: {
  resolved: ResolvedScheduleEntry[];
  language: 'en' | 'tr';
  t: (k: string, v?: Record<string, string | number>) => string;
  onOpenModal: (itemId: string) => void;
}) {
  const byDay = useMemo(() => {
    const map = new Map<
      string,
      {
        items: ResolvedScheduleEntry[];
        totalDurationMs: number;
        totalTokens: number;
        totalCostUsd: number;
        colors: string[];
      }
    >();
    for (const r of resolved) {
      let bucket = map.get(r.dateKey);
      if (!bucket) {
        bucket = { items: [], totalDurationMs: 0, totalTokens: 0, totalCostUsd: 0, colors: [] };
        map.set(r.dateKey, bucket);
      }
      bucket.items.push(r);
      bucket.totalDurationMs += r.durationMs;
      bucket.totalTokens += r.tokens;
      bucket.totalCostUsd += r.costUsd;
      if (!bucket.colors.includes(r.color)) bucket.colors.push(r.color);
    }
    for (const bucket of map.values()) {
      bucket.items.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    }
    return map;
  }, [resolved]);

  const latestDateKey = useMemo(() => {
    const keys = Array.from(byDay.keys()).sort((a, b) => b.localeCompare(a));
    return keys[0] || toDateKey(Date.now());
  }, [byDay]);

  const [viewMonth, setViewMonth] = useState<{ year: number; month: number }>(() => {
    const d = parseDateKey(latestDateKey);
    return { year: d.getFullYear(), month: d.getMonth() };
  });
  const [selectedDay, setSelectedDay] = useState<string>(latestDateKey);

  useEffect(() => {
    if (!byDay.has(selectedDay) && latestDateKey && byDay.has(latestDateKey)) {
      setSelectedDay(latestDateKey);
      const d = parseDateKey(latestDateKey);
      setViewMonth({ year: d.getFullYear(), month: d.getMonth() });
    }
  }, [byDay, latestDateKey, selectedDay]);

  const todayKey = toDateKey(Date.now());

  const weekdayLabels = useMemo(
    () =>
      language === 'tr'
        ? ['Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt', 'Paz']
        : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    [language],
  );

  const calendarCells = useMemo(() => {
    const firstOfMonth = new Date(viewMonth.year, viewMonth.month, 1);
    const jsDay = firstOfMonth.getDay(); // 0=Sun..6=Sat
    const mondayOffset = (jsDay + 6) % 7;
    const gridStart = new Date(viewMonth.year, viewMonth.month, 1 - mondayOffset);
    const lastOfMonth = new Date(viewMonth.year, viewMonth.month + 1, 0);
    const totalDaysNeeded = mondayOffset + lastOfMonth.getDate();
    const cellCount = Math.ceil(totalDaysNeeded / 7) * 7;

    let maxActivity = 1;
    const cells: Array<{ dateKey: string; dayNum: number; inMonth: boolean }> = [];
    for (let i = 0; i < cellCount; i += 1) {
      const d = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
      const key = toDateKey(d.getTime());
      const bucket = byDay.get(key);
      if (bucket && bucket.items.length > maxActivity) maxActivity = bucket.items.length;
      cells.push({
        dateKey: key,
        dayNum: d.getDate(),
        inMonth: d.getMonth() === viewMonth.month,
      });
    }
    return { cells, maxActivity };
  }, [viewMonth, byDay]);

  const shiftMonth = (delta: number) => {
    setViewMonth(prev => {
      const next = new Date(prev.year, prev.month + delta, 1);
      return { year: next.getFullYear(), month: next.getMonth() };
    });
  };

  const jumpToLatest = () => {
    const d = parseDateKey(latestDateKey);
    setViewMonth({ year: d.getFullYear(), month: d.getMonth() });
    setSelectedDay(latestDateKey);
  };

  const jumpToToday = () => {
    const d = new Date();
    setViewMonth({ year: d.getFullYear(), month: d.getMonth() });
    setSelectedDay(toDateKey(d.getTime()));
  };

  const selectedBucket = byDay.get(selectedDay);
  const selectedMaxDuration = useMemo(() => {
    if (!selectedBucket) return 1;
    return Math.max(1, ...selectedBucket.items.map(r => r.durationMs));
  }, [selectedBucket]);

  return (
    <div className="grid gap-4 @min-[860px]/board:grid-cols-[minmax(0,1.15fr)_minmax(300px,1fr)] @min-[860px]/board:items-start">
      <div className="overflow-hidden rounded-xl border border-border/70 bg-card">
        {/* Calendar toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/20 px-4 py-2.5">
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              aria-label={t('Previous month')}
              onClick={() => shiftMonth(-1)}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <h3 className="min-w-36 text-center text-sm font-semibold capitalize text-foreground">
              {formatMonthLabel(viewMonth.year, viewMonth.month, language)}
            </h3>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              aria-label={t('Next month')}
              onClick={() => shiftMonth(1)}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
          <div className="flex items-center gap-1.5">
            {byDay.size > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-[11px]"
                onClick={jumpToLatest}
              >
                {t('Latest')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2.5 text-[11px]"
              onClick={jumpToToday}
            >
              {t('Today')}
            </Button>
          </div>
        </div>

        {/* Weekday header */}
        <div className="grid grid-cols-7 border-b border-border/50 bg-muted/10 text-center text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          {weekdayLabels.map(label => (
            <div key={label} className="py-1.5">
              {label}
            </div>
          ))}
        </div>

        {/* Days grid */}
        <div className="grid grid-cols-7 gap-px bg-border/45">
          {calendarCells.cells.map(cell => {
            const bucket = byDay.get(cell.dateKey);
            const isSelected = cell.dateKey === selectedDay;
            const isToday = cell.dateKey === todayKey;
            const count = bucket?.items.length ?? 0;
            const durText = bucket ? formatDurationMs(bucket.totalDurationMs, t) : '';
            const heatRatio = count > 0 ? Math.min(1, count / calendarCells.maxActivity) : 0;
            const heatClass =
              heatRatio >= 0.75
                ? 'bg-primary/[0.13]'
                : heatRatio >= 0.4
                  ? 'bg-primary/[0.08]'
                  : heatRatio > 0
                    ? 'bg-primary/[0.04]'
                    : 'bg-card';

            return (
              <button
                key={cell.dateKey}
                type="button"
                aria-pressed={isSelected}
                onClick={() => setSelectedDay(cell.dateKey)}
                className={`relative flex min-h-14 flex-col justify-between p-1.5 text-left transition-colors hover:bg-muted/40 focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${heatClass} ${
                  isSelected ? 'z-[1] ring-2 ring-inset ring-primary' : ''
                } ${!cell.inMonth ? 'opacity-45' : ''}`}
              >
                <div className="flex w-full items-center justify-between gap-1">
                  <span
                    className={`inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[11px] font-medium tabular-nums ${
                      isToday
                        ? 'bg-primary text-primary-foreground'
                        : isSelected
                          ? 'font-semibold text-primary'
                          : 'text-foreground'
                    }`}
                  >
                    {cell.dayNum}
                  </span>
                  {count > 0 && (
                    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary/15 px-1 font-mono text-[10px] font-semibold tabular-nums text-primary">
                      {count}
                    </span>
                  )}
                </div>

                {bucket && (
                  <div className="mt-1 space-y-1">
                    {durText && (
                      <div className="hidden items-center gap-0.5 truncate font-mono text-[9.5px] font-medium tabular-nums text-foreground/80 sm:flex">
                        <Clock className="h-2.5 w-2.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">{durText}</span>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-1">
                      {bucket.colors.slice(0, 5).map(color => (
                        <span
                          key={color}
                          aria-hidden="true"
                          className="h-1.5 w-1.5 rounded-full sm:h-2 sm:w-2"
                          style={{ backgroundColor: color }}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Selected Day Schedule Panel */}
      <section className="overflow-hidden rounded-xl border border-border/70 bg-card">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/20 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Calendar className="h-3.5 w-3.5 text-primary" />
            <span className="font-semibold capitalize text-foreground">
              {formatDayHeading(selectedDay, language, true)}
            </span>
            {selectedBucket && (
              <>
                <span className="text-muted-foreground">·</span>
                <span className="tabular-nums text-muted-foreground">
                  {t('{count} updates', { count: selectedBucket.items.length })}
                </span>
                {selectedBucket.totalDurationMs > 0 && (
                  <>
                    <span className="text-muted-foreground">·</span>
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium tabular-nums text-foreground/90">
                      <Clock className="h-3 w-3 text-muted-foreground" />
                      {formatDurationMs(selectedBucket.totalDurationMs, t)}
                    </span>
                  </>
                )}
                {(selectedBucket.totalTokens > 0 || selectedBucket.totalCostUsd > 0) && (
                  <>
                    <span className="text-muted-foreground">·</span>
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-amber-700 dark:text-amber-300">
                      <Zap className="h-3 w-3" />
                      {selectedBucket.totalTokens > 0 ? `${formatTokenCount(selectedBucket.totalTokens)} tok` : ''}
                      {selectedBucket.totalTokens > 0 && selectedBucket.totalCostUsd > 0 ? ' · ' : ''}
                      {selectedBucket.totalCostUsd > 0 ? formatCostUsd(selectedBucket.totalCostUsd) : ''}
                    </span>
                  </>
                )}
              </>
            )}
          </div>
        </header>

        {!selectedBucket ? (
          <div className="px-6 py-8 text-center text-xs text-muted-foreground">
            {t('No updates on this day.')}
          </div>
        ) : (
          <div className="divide-y divide-border/50">
            {selectedBucket.items.map(r => {
              const { item } = r.entry;
              const verdictDot = item.meta?.verdict ? VERDICT_DOT_CLASSES[item.meta.verdict] : null;
              const durText = formatDurationMs(r.durationMs, t);
              const barPct = r.isMilestone ? 0 : Math.max(8, Math.round((r.durationMs / selectedMaxDuration) * 100));
              const timeRange = r.isMilestone
                ? formatClock(r.endMs, language)
                : `${formatClock(r.startMs, language)} – ${formatClock(r.endMs, language)}`;

              return (
                <button
                  key={`${r.entry.sectionPath?.join('/') || 'sec'}:${item.id}`}
                  type="button"
                  onClick={() => onOpenModal(item.id)}
                  className="group flex w-full flex-col gap-2 px-4 py-3 text-left transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <div className="flex w-full items-center gap-2">
                    <UserAvatar
                      name={r.authorName}
                      email={r.email}
                      avatarUrl={r.avatarUrl}
                      size="xs"
                      className="shrink-0"
                    />
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground group-hover:text-primary">
                      <InlineCodeText text={item.title} />
                    </span>
                    {verdictDot && (
                      <span
                        aria-hidden="true"
                        className={`h-2 w-2 shrink-0 rounded-full ${verdictDot}`}
                        title={item.meta?.verdict}
                      />
                    )}
                  </div>

                  <div className="flex w-full flex-wrap items-center justify-between gap-2 pl-6">
                    <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                      {timeRange}
                    </span>
                    <div className="flex items-center gap-2">
                      {r.isMilestone ? (
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 rotate-45 rounded-[2px]"
                          style={{ backgroundColor: r.color }}
                        />
                      ) : (
                        <div className="h-1.5 w-16 overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full"
                            style={{ width: `${barPct}%`, backgroundColor: r.color }}
                          />
                        </div>
                      )}
                      {durText && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border/70 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-foreground/90">
                          <Clock className="h-2.5 w-2.5 text-muted-foreground" />
                          {durText}
                        </span>
                      )}
                      {(r.tokens > 0 || r.costUsd > 0) && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/[0.07] px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-amber-700 dark:text-amber-300">
                          {r.tokens > 0 ? `${formatTokenCount(r.tokens)}` : ''}
                          {r.tokens > 0 && r.costUsd > 0 ? ' · ' : ''}
                          {r.costUsd > 0 ? formatCostUsd(r.costUsd) : ''}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Main Container Component                                                   */
/* -------------------------------------------------------------------------- */

export interface PlanningTimelineScheduleProps {
  entries: TimelineScheduleEntry[];
  collaborators?: PlanningCollaborator[];
  variant: TimelineScheduleVariant;
  onVariantChange?: (variant: TimelineScheduleVariant) => void;
  onOpenModal: (itemId: string) => void;
}

export function PlanningTimelineSchedule({
  entries,
  collaborators,
  variant,
  onOpenModal,
}: PlanningTimelineScheduleProps) {
  const { t, language } = useI18n();
  const resolved = useMemo(() => resolveEntries(entries, collaborators), [entries, collaborators]);

  return (
    <div className="min-w-0">
      {variant === 'gantt' ? (
        <GanttScheduleView resolved={resolved} language={language} t={t} onOpenModal={onOpenModal} />
      ) : variant === 'swimlane' ? (
        <SwimlaneScheduleView resolved={resolved} language={language} t={t} onOpenModal={onOpenModal} />
      ) : (
        <CalendarScheduleView resolved={resolved} language={language} t={t} onOpenModal={onOpenModal} />
      )}
    </div>
  );
}

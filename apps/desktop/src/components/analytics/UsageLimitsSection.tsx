import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import type {
  ProviderUsageLimit,
  QuotaProviderId,
  QuotaWindow,
  UsageLimitsResponse,
  UsageLimitStatus,
} from '@/lib/activity-types';
import { apiRequest } from '@/lib/api-client';
import { cn } from '@/lib/utils';
import { RuntimeBrandIcon } from '@/components/runtime/runtime-brand-icon';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useI18n, type TranslationVars } from '@/stores/language-store';

const QUOTA_PROVIDER_ORDER: readonly QuotaProviderId[] = ['antigravity', 'codex', 'claude_code'];
const REFRESH_INTERVAL_MS = 120_000;

const QUOTA_PROVIDER_META: Record<
  QuotaProviderId,
  { label: string; tintBg: string; tintText: string }
> = {
  antigravity: {
    label: 'Antigravity',
    tintBg: 'bg-indigo-500/12',
    tintText: 'text-indigo-600 dark:text-indigo-400',
  },
  codex: {
    label: 'Codex',
    tintBg: 'bg-emerald-500/12',
    tintText: 'text-emerald-600 dark:text-emerald-400',
  },
  claude_code: {
    label: 'Claude Code',
    tintBg: 'bg-[#d97757]/12',
    tintText: 'text-[#d97757]',
  },
};

export type QuotaTone = 'healthy' | 'warning' | 'critical';

export interface GroupedQuotaWindows {
  group: string | null;
  description?: string;
  windows: QuotaWindow[];
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function formatResetCountdown(
  resetsAt: string | null,
  nowMs = Date.now(),
  tFn?: (key: string, vars?: TranslationVars) => string,
): string {
  if (!resetsAt) return '';
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs)) return '';

  const diffMs = targetMs - nowMs;
  if (diffMs < 60_000) return tFn ? tFn('Resetting soon') : 'Resetting soon';

  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    if (hours > 0) {
      return tFn ? tFn('Resets in {days}d {hours}h', { days, hours }) : `Resets in ${days}d ${hours}h`;
    }
    return tFn ? tFn('Resets in {days}d', { days }) : `Resets in ${days}d`;
  }
  if (hours > 0) {
    if (minutes > 0) {
      return tFn ? tFn('Resets in {hours}h {minutes}m', { hours, minutes }) : `Resets in ${hours}h ${minutes}m`;
    }
    return tFn ? tFn('Resets in {hours}h', { hours }) : `Resets in ${hours}h`;
  }
  return tFn ? tFn('Resets in {minutes}m', { minutes }) : `Resets in ${minutes}m`;
}

export function getQuotaTone(remainingPercent: number): QuotaTone {
  const remaining = clampPercent(remainingPercent);
  if (remaining <= 10) return 'critical';
  if (remaining <= 25) return 'warning';
  return 'healthy';
}

export function groupQuotaWindows(windows: QuotaWindow[]): GroupedQuotaWindows[] {
  const groups = new Map<string | null, GroupedQuotaWindows>();

  for (const win of windows) {
    const key = win.group?.trim() ? win.group.trim() : null;
    let entry = groups.get(key);
    if (!entry) {
      entry = {
        group: key,
        ...(win.groupDescription ? { description: win.groupDescription } : {}),
        windows: [],
      };
      groups.set(key, entry);
    } else if (!entry.description && win.groupDescription) {
      entry.description = win.groupDescription;
    }
    entry.windows.push(win);
  }

  return Array.from(groups.values());
}

function formatUpdatedAgo(
  isoString: string | undefined,
  t: (key: string, vars?: TranslationVars) => string,
): string {
  if (!isoString) return '';
  const parsed = Date.parse(isoString);
  if (!Number.isFinite(parsed)) return '';
  const diffMs = Math.max(0, Date.now() - parsed);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return t('Updated just now');
  if (minutes < 60) return t('Updated {count}m ago', { count: minutes });
  const hours = Math.floor(minutes / 60);
  return t('Updated {count}h ago', { count: hours });
}

function getStatusBadge(provider: ProviderUsageLimit): {
  label: string;
  variant: 'secondary' | 'warning' | 'destructive';
} | null {
  if (provider.status === 'ok') {
    if (provider.stale) {
      return { label: 'Stale', variant: 'warning' };
    }
    if (provider.planLabel) {
      return { label: provider.planLabel, variant: 'secondary' };
    }
    return null;
  }

  const labels: Record<Exclude<UsageLimitStatus, 'ok'>, { label: string; variant: 'secondary' | 'warning' | 'destructive' }> = {
    unauthenticated: { label: 'Not connected', variant: 'secondary' },
    unavailable: { label: 'Unavailable', variant: 'secondary' },
    rate_limited: { label: 'Rate limited', variant: 'warning' },
    error: { label: 'Error', variant: 'destructive' },
  };
  return labels[provider.status];
}

function getEmptyStateClasses(status: Exclude<UsageLimitStatus, 'ok'>): string {
  if (status === 'rate_limited') {
    return 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300';
  }
  if (status === 'error') {
    return 'border-destructive/30 bg-destructive/5 text-destructive';
  }
  return 'border-border/60 bg-muted/35 text-muted-foreground';
}

function getToneClasses(tone: QuotaTone): { text: string; bar: string } {
  if (tone === 'critical') {
    return {
      text: 'text-destructive',
      bar: 'bg-destructive',
    };
  }
  if (tone === 'warning') {
    return {
      text: 'text-amber-600 dark:text-amber-400',
      bar: 'bg-amber-500',
    };
  }
  return {
    text: 'text-emerald-600 dark:text-emerald-400',
    bar: 'bg-emerald-500',
  };
}

function UsageLimitsSkeleton() {
  const { t } = useI18n();
  return (
    <div className="atris-insights-limits-grid animate-pulse motion-reduce:animate-none" aria-busy="true" aria-label={t('Loading plan usage limits')}>
      {Array.from({ length: 3 }).map((_, index) => (
        <Card key={index} className="min-w-0 gap-3 border-border/80 bg-card/75 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="h-7 w-7 rounded-lg bg-muted" />
              <div className="h-4 w-24 rounded bg-muted" />
            </div>
            <div className="h-5 w-16 rounded-md bg-muted" />
          </div>
          <div className="space-y-2.5">
            <div className="space-y-1.5">
              <div className="flex justify-between">
                <div className="h-3 w-20 rounded bg-muted" />
                <div className="h-3 w-14 rounded bg-muted" />
              </div>
              <div className="h-1.5 w-full rounded-full bg-muted/70" />
            </div>
            <div className="space-y-1.5">
              <div className="flex justify-between">
                <div className="h-3 w-20 rounded bg-muted" />
                <div className="h-3 w-14 rounded bg-muted" />
              </div>
              <div className="h-1.5 w-full rounded-full bg-muted/70" />
            </div>
          </div>
        </Card>
      ))}
    </div>
  );
}

const USAGE_LIMITS_STORAGE_KEY = 'atris.insights.usageLimits.v1';
const USAGE_LIMITS_STORAGE_MAX_AGE_MS = 24 * 60 * 60_000;
const SWR_FOLLOWUP_DELAY_MS = 2_500;

let cachedUsageLimitsMemory: UsageLimitsResponse | null = null;

function readCachedUsageLimits(): UsageLimitsResponse | null {
  if (cachedUsageLimitsMemory) return cachedUsageLimitsMemory;
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(USAGE_LIMITS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UsageLimitsResponse;
    if (!parsed || !Array.isArray(parsed.providers) || typeof parsed.generatedAt !== 'string') {
      return null;
    }
    const ageMs = Date.now() - Date.parse(parsed.generatedAt);
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > USAGE_LIMITS_STORAGE_MAX_AGE_MS) {
      return null;
    }
    cachedUsageLimitsMemory = parsed;
    return parsed;
  } catch {
    return null;
  }
}

function writeCachedUsageLimits(response: UsageLimitsResponse): void {
  cachedUsageLimitsMemory = response;
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(USAGE_LIMITS_STORAGE_KEY, JSON.stringify(response));
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

export function UsageLimitsSection() {
  const { t, locale } = useI18n();
  const initialCached = useRef<UsageLimitsResponse | null>(readCachedUsageLimits());
  const [data, setData] = useState<UsageLimitsResponse | null>(() => initialCached.current);
  const [loading, setLoading] = useState<boolean>(() => initialCached.current === null);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef<boolean>(true);
  const requestSeqRef = useRef<number>(0);
  const swrFollowupTimerRef = useRef<number | null>(null);

  const clearSwrFollowup = useCallback(() => {
    if (swrFollowupTimerRef.current !== null) {
      window.clearTimeout(swrFollowupTimerRef.current);
      swrFollowupTimerRef.current = null;
    }
  }, []);

  const loadLimits = useCallback(async (options?: { refresh?: boolean; signal?: AbortSignal; followupAttempt?: number }) => {
    clearSwrFollowup();
    const requestId = ++requestSeqRef.current;
    if (options?.refresh || cachedUsageLimitsMemory !== null) {
      setRefreshing(true);
    }
    setError(null);

    try {
      const endpoint = options?.refresh ? '/insights/usage-limits?refresh=1' : '/insights/usage-limits';
      const response = await apiRequest<UsageLimitsResponse>(endpoint, { signal: options?.signal });
      if (!mountedRef.current || requestSeqRef.current !== requestId) return;
      writeCachedUsageLimits(response);
      setData(response);
      const attempt = options?.followupAttempt ?? 0;
      if (response.refreshing && attempt < 2 && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
        swrFollowupTimerRef.current = window.setTimeout(() => {
          if (!mountedRef.current) return;
          void loadLimits({ followupAttempt: attempt + 1 });
        }, SWR_FOLLOWUP_DELAY_MS);
      }
    } catch (cause: unknown) {
      if (cause instanceof Error && cause.name === 'AbortError') return;
      if (!mountedRef.current || requestSeqRef.current !== requestId) return;
      const message =
        cause instanceof Error && cause.message
          ? cause.message
          : t('Could not load plan usage limits.');
      setError(message);
    } finally {
      if (mountedRef.current && requestSeqRef.current === requestId) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [clearSwrFollowup, t]);

  useEffect(() => {
    mountedRef.current = true;
    const initialController = new AbortController();
    let intervalController: AbortController | null = null;
    let timerId: number | null = null;

    const triggerPoll = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      intervalController?.abort();
      intervalController = new AbortController();
      void loadLimits({ signal: intervalController.signal });
    };

    const startTimer = () => {
      if (timerId !== null) window.clearInterval(timerId);
      timerId = window.setInterval(triggerPoll, REFRESH_INTERVAL_MS);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        clearSwrFollowup();
        if (timerId !== null) {
          window.clearInterval(timerId);
          timerId = null;
        }
      } else {
        triggerPoll();
        startTimer();
      }
    };

    void loadLimits({ signal: initialController.signal });
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      startTimer();
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      mountedRef.current = false;
      clearSwrFollowup();
      initialController.abort();
      intervalController?.abort();
      if (timerId !== null) window.clearInterval(timerId);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [clearSwrFollowup, loadLimits]);

  const providersById = new Map<QuotaProviderId, ProviderUsageLimit>();
  for (const item of data?.providers ?? []) {
    providersById.set(item.provider, item);
  }

  const orderedProviders: ProviderUsageLimit[] = QUOTA_PROVIDER_ORDER.map((providerId) => {
    const existing = providersById.get(providerId);
    if (existing) return existing;
    return {
      provider: providerId,
      label: QUOTA_PROVIDER_META[providerId].label,
      status: 'unavailable',
      windows: [],
      message: t('Quota information unavailable.'),
      fetchedAt: data?.generatedAt ?? new Date().toISOString(),
    };
  });

  const updatedLabel = formatUpdatedAgo(data?.generatedAt, t);

  return (
    <section aria-label={t('Plan Usage Limits')} className="min-w-0 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">{t('Plan Usage Limits')}</h2>
          <p className="text-xs text-muted-foreground">
            {t('Remaining 5-hour and weekly quota across connected CLIs.')}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {data?.cached && (
            <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium">
              {t('Cached')}
            </Badge>
          )}
          {updatedLabel && (
            <span className="text-[11px] tabular-nums text-muted-foreground" title={data?.generatedAt}>
              {updatedLabel}
            </span>
          )}
          <Button
            variant="outline"
            size="icon"
            className="h-7 w-7 shrink-0"
            onClick={() => void loadLimits({ refresh: true })}
            disabled={loading || refreshing}
            aria-label={t('Refresh plan usage limits')}
            title={t('Refresh plan usage limits')}
          >
            <RefreshCw
              className={cn(
                'h-3.5 w-3.5',
                (loading || refreshing || Boolean(data?.refreshing)) && 'animate-spin motion-reduce:animate-none',
              )}
              aria-hidden="true"
            />
          </Button>
        </div>
      </div>

      {error && data && (
        <div
          role="alert"
          className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs text-destructive"
        >
          <span className="flex min-w-0 flex-1 items-start gap-2 break-words [overflow-wrap:anywhere]">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0">{error}</span>
          </span>
          <Button
            variant="outline"
            size="sm"
            className="h-7 shrink-0 text-xs"
            onClick={() => void loadLimits({ refresh: true })}
            disabled={loading || refreshing}
          >
            {t('Retry')}
          </Button>
        </div>
      )}

      {loading && !data ? (
        <UsageLimitsSkeleton />
      ) : error && !data ? (
        <Card className="min-w-0 flex-row flex-wrap items-center justify-between gap-3 border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-destructive" role="alert">
          <span className="flex min-w-0 flex-1 items-start gap-2 break-words [overflow-wrap:anywhere]">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0">{error}</span>
          </span>
          <Button variant="outline" size="sm" className="h-7 shrink-0 text-xs" onClick={() => void loadLimits({ refresh: true })}>
            {t('Retry')}
          </Button>
        </Card>
      ) : (
        <>
          <div className="atris-insights-limits-grid">
            {orderedProviders.map((provider) => {
              const meta = QUOTA_PROVIDER_META[provider.provider];
              const badge = getStatusBadge(provider);
              const grouped = groupQuotaWindows(provider.windows);

              return (
                <Card
                  key={provider.provider}
                  className="min-w-0 gap-3.5 overflow-hidden border-border/80 bg-card/85 p-4 shadow-xs transition-colors hover:border-border"
                >
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        className={cn(
                          'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/40',
                          meta.tintBg,
                          meta.tintText,
                        )}
                      >
                        <RuntimeBrandIcon runtimeId={provider.provider} className="h-4 w-4" />
                      </span>
                      <span className="truncate text-sm font-semibold text-foreground">
                        {provider.label || meta.label}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {provider.status === 'ok' && provider.stale && provider.planLabel && (
                        <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium">
                          {provider.planLabel}
                        </Badge>
                      )}
                      {badge && (
                        <Badge variant={badge.variant} className="px-1.5 py-0 text-[10px] font-medium">
                          {t(badge.label)}
                        </Badge>
                      )}
                    </div>
                  </div>

                  {provider.status === 'ok' && provider.windows.length > 0 ? (
                    <div className="min-w-0 space-y-3.5">
                      {grouped.map((group) => (
                        <div key={group.group ?? '__default'} className="min-w-0 space-y-2">
                          {group.group && (
                            <p
                              className="truncate text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
                              title={group.description}
                            >
                              {group.group}
                            </p>
                          )}

                          <div className="space-y-2.5">
                            {group.windows.map((win) => {
                              const remaining = clampPercent(win.remainingPercent);
                              const used = clampPercent(win.usedPercent);
                              const tone = getToneClasses(getQuotaTone(remaining));
                              const resetText = formatResetCountdown(win.resetsAt, Date.now(), t);
                              const resetTitle = win.resetsAt
                                ? new Date(win.resetsAt).toLocaleString(locale)
                                : undefined;

                              return (
                                <div key={win.id} className="min-w-0 space-y-1.5">
                                  <div className="flex min-w-0 items-baseline justify-between gap-2">
                                    <span className="truncate text-xs font-medium text-foreground" title={win.description ?? undefined}>
                                      {win.label}
                                    </span>
                                    <span className={cn('shrink-0 text-xs font-semibold tabular-nums', tone.text)}>
                                      {t('{percent}% left', { percent: Math.round(remaining) })}
                                    </span>
                                  </div>

                                  <div
                                    className="h-2 w-full overflow-hidden rounded-full bg-muted/90"
                                    title={t('{remaining}% remaining · {used}% used', { remaining: Math.round(remaining), used: Math.round(used) })}
                                  >
                                    <div
                                      className={cn('h-full rounded-full transition-all duration-300', tone.bar)}
                                      style={{ width: `${remaining}%` }}
                                    />
                                  </div>

                                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
                                    <span>{t('{percent}% used', { percent: Math.round(used) })}</span>
                                    {resetText && (
                                      <span className="truncate" title={resetTitle}>{resetText}</span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div
                      className={cn(
                        'min-w-0 rounded-lg border px-3 py-2.5 text-xs leading-relaxed break-words [overflow-wrap:anywhere]',
                        provider.status === 'ok'
                          ? 'border-border/60 bg-muted/35 text-muted-foreground'
                          : getEmptyStateClasses(provider.status),
                      )}
                    >
                      {provider.message || t('Not connected · Sign in via CLI to view quota limits.')}
                    </div>
                  )}
                </Card>
              );
            })}
          </div>

          <div className="flex min-w-0 items-start gap-2.5 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-sky-500/12 text-sky-600 dark:text-sky-400">
              <RuntimeBrandIcon runtimeId="opencode" className="h-3.5 w-3.5" />
            </span>
            <span className="min-w-0 break-words">
              {data?.opencodeNote || t('OpenCode uses provider API keys and has no 5-hour or weekly plan limits.')}
            </span>
          </div>
        </>
      )}
    </section>
  );
}

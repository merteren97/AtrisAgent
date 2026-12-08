import { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Clock3,
  Compass,
  FileText,
  FolderOpen,
  Sparkles,
  WifiOff,
} from 'lucide-react';
import type { Agent, AgentStatus, Workspace, WorkspaceItem } from '../api';
import { useI18n, type TranslationKey } from '../i18n';

export interface ActivityViewProps {
  workspaces: Workspace[];
  onOpenAgent: (workspaceId: string, agent: Agent) => void;
  onOpenMission: (workspaceId: string, mission: { id: string; title: string; status: string }) => void;
  onOpenPlan: (workspaceId: string, plan: { id: string; title: string; status: string }) => void;
}

type ActivityFilter = 'all' | 'waiting' | 'working' | 'missions' | 'plans';
type ActivityTone = 'working' | 'waiting' | 'error' | 'idle' | 'offline';

interface ActivityEntryBase {
  tier: number;
  subPriority: number;
  timestampMs: number;
  originalIndex: number;
  workspaceId: string;
  workspaceName: string;
  tone: ActivityTone;
}

type ActivityEntry =
  | (ActivityEntryBase & {
      kind: 'agent';
      agent: Agent;
    })
  | (ActivityEntryBase & {
      kind: 'mission';
      mission: WorkspaceItem;
    })
  | (ActivityEntryBase & {
      kind: 'plan';
      plan: WorkspaceItem;
    });

function parseTimestampMs(value?: string): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isActiveMissionStatus(status: string): boolean {
  const normalized = status.toLowerCase();
  return (
    normalized === 'running' ||
    normalized === 'in-progress' ||
    normalized === 'in_progress' ||
    normalized === 'active' ||
    normalized === 'waiting'
  );
}

function isFailedStatus(status: string): boolean {
  const normalized = status.toLowerCase();
  return normalized === 'failed' || normalized === 'error';
}

function isCompletedStatus(status: string): boolean {
  const normalized = status.toLowerCase();
  return normalized === 'completed' || normalized === 'done' || normalized === 'ready';
}

function formatItemStatus(status: string): string {
  return status.replace(/[-_]/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function getAgentTone(status: AgentStatus): ActivityTone {
  if (status === 'working') return 'working';
  if (status === 'waiting') return 'waiting';
  if (status === 'error') return 'error';
  if (status === 'offline') return 'offline';
  return 'idle';
}

function getAgentStatusLabel(status: AgentStatus, t: (key: TranslationKey) => string): string {
  if (status === 'waiting') return t('manual.needsInput');
  if (status === 'working') return t('activity.working');
  if (status === 'idle') return t('activity.ready');
  if (status === 'error') return t('activity.error');
  if (status === 'offline') return t('activity.offline');
  return t('activity.unknown');
}

function formatRelativeTime(timestampMs: number, t: (key: TranslationKey) => string): string | null {
  if (!timestampMs) return null;
  const diffMs = Math.max(0, Date.now() - timestampMs);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return t('activity.justNow');
  if (diffMin < 60) return t('activity.minutesAgo').replace('{n}', String(diffMin));
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return t('activity.hoursAgo').replace('{n}', String(diffHours));
  const diffDays = Math.floor(diffHours / 24);
  return t('activity.daysAgo').replace('{n}', String(diffDays));
}

function compareEntries(a: ActivityEntry, b: ActivityEntry): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.timestampMs !== b.timestampMs) return b.timestampMs - a.timestampMs;
  if (a.subPriority !== b.subPriority) return a.subPriority - b.subPriority;
  return a.originalIndex - b.originalIndex;
}

export function ActivityView({
  workspaces,
  onOpenAgent,
  onOpenMission,
  onOpenPlan,
}: ActivityViewProps) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<ActivityFilter>('all');

  const { entries, counts } = useMemo(() => {
    const allEntries: ActivityEntry[] = [];
    let index = 0;

    for (const ws of workspaces) {
      for (const agent of ws.agents) {
        const timestampMs = parseTimestampMs(agent.lastActivityAt || agent.updatedAt || agent.createdAt);
        const isLive = agent.status === 'working' || agent.status === 'waiting';
        const isError = agent.status === 'error';
        const isOffline = agent.status === 'offline' || agent.status === 'unknown';
        allEntries.push({
          kind: 'agent',
          tier: isLive ? 0 : isError ? 1 : isOffline ? 3 : 2,
          subPriority:
            agent.status === 'working'
              ? 0
              : agent.status === 'waiting'
                ? 1
                : agent.status === 'error'
                  ? 3
                  : agent.status === 'idle'
                    ? 6
                    : 7,
          timestampMs,
          originalIndex: index++,
          workspaceId: ws.id,
          workspaceName: ws.name,
          tone: getAgentTone(agent.status),
          agent,
        });
      }

      if (ws.missions) {
        for (const mission of ws.missions) {
          const active = isActiveMissionStatus(mission.status);
          const failed = isFailedStatus(mission.status);
          const tone: ActivityTone = active
            ? mission.status.toLowerCase() === 'waiting'
              ? 'waiting'
              : 'working'
            : failed
              ? 'error'
              : 'idle';
          allEntries.push({
            kind: 'mission',
            tier: active ? 0 : failed ? 1 : 2,
            subPriority: active ? 2 : failed ? 3 : 4,
            timestampMs: parseTimestampMs(mission.updatedAt),
            originalIndex: index++,
            workspaceId: ws.id,
            workspaceName: ws.name,
            tone,
            mission,
          });
        }
      }

      if (ws.plans) {
        for (const plan of ws.plans) {
          allEntries.push({
            kind: 'plan',
            tier: 2,
            subPriority: 5,
            timestampMs: parseTimestampMs(plan.updatedAt),
            originalIndex: index++,
            workspaceId: ws.id,
            workspaceName: ws.name,
            tone: 'idle',
            plan,
          });
        }
      }
    }

    const allOrdered = [...allEntries].sort(compareEntries);
    const waiting = allOrdered.filter((e) => e.kind === 'agent' && e.agent.status === 'waiting');
    const working = allOrdered.filter((e) => e.kind === 'agent' && e.agent.status === 'working');
    const missions = allOrdered.filter((e) => e.kind === 'mission');
    const plans = allOrdered.filter((e) => e.kind === 'plan');

    return {
      entries: {
        all: allOrdered,
        waiting,
        working,
        missions,
        plans,
      },
      counts: {
        all: allOrdered.length,
        waiting: waiting.length,
        working: working.length,
        missions: missions.length,
        plans: plans.length,
      },
    };
  }, [workspaces]);

  const visibleEntries = entries[filter];

  const chips: Array<{ id: ActivityFilter; label: string; count: number; tone?: 'working' | 'waiting' }> = [
    { id: 'all', label: t('activity.all'), count: counts.all },
    { id: 'working', label: t('activity.working'), count: counts.working, tone: counts.working > 0 ? 'working' : undefined },
    { id: 'waiting', label: t('manual.needsInput'), count: counts.waiting, tone: counts.waiting > 0 ? 'waiting' : undefined },
    { id: 'missions', label: t('activity.missions'), count: counts.missions },
    { id: 'plans', label: t('activity.plans'), count: counts.plans },
  ];

  const renderStatusPill = (tone: ActivityTone, label: string, completed = false) => (
    <span className={`activity-status-pill activity-status-pill--${tone}`}>
      {tone === 'working' ? (
        <span className="activity-dot activity-dot--pulse" aria-hidden="true" />
      ) : tone === 'waiting' ? (
        <AlertCircle size={12} aria-hidden="true" />
      ) : tone === 'error' ? (
        <CircleAlert size={12} aria-hidden="true" />
      ) : tone === 'offline' ? (
        <WifiOff size={12} aria-hidden="true" />
      ) : completed ? (
        <CheckCircle2 size={12} aria-hidden="true" />
      ) : (
        <span className="activity-dot" aria-hidden="true" />
      )}
      <span>{label}</span>
    </span>
  );

  const renderWorkspaceBadge = (workspaceName: string) => (
    <span className="activity-workspace-badge">
      <FolderOpen size={11} aria-hidden="true" />
      <span>{workspaceName}</span>
    </span>
  );

  const emptyMessage =
    filter === 'waiting'
      ? t('activity.emptyWaiting')
      : filter === 'working'
        ? t('activity.emptyWorking')
        : filter === 'missions'
          ? t('activity.emptyMissions')
          : filter === 'plans'
            ? t('activity.emptyPlans')
            : t('activity.emptyAll');

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div className="chip-strip" role="group" aria-label="Filter activity">
        {chips.map((chip) => (
          <button
            key={chip.id}
            type="button"
            className={`filter-chip ${filter === chip.id ? 'is-active' : ''} ${chip.tone ? `filter-chip--${chip.tone}` : ''}`}
            onClick={() => setFilter(chip.id)}
          >
            {chip.tone && <span className={`filter-chip-dot filter-chip-dot--${chip.tone}`} aria-hidden="true" />}
            <span>{chip.label}</span>
            <span className="filter-chip-count">{chip.count}</span>
          </button>
        ))}
      </div>

      {visibleEntries.length === 0 ? (
        <div className="empty-state" style={{ display: 'grid', justifyItems: 'center', gap: 8 }}>
          <Sparkles size={20} style={{ color: 'var(--muted-fg)', opacity: 0.7 }} />
          <span>{emptyMessage}</span>
        </div>
      ) : (
        <div className="agent-list activity-list" style={{ marginTop: 2 }}>
          {visibleEntries.map((entry) => {
            const relTime = formatRelativeTime(entry.timestampMs, t);

            if (entry.kind === 'agent') {
              const { agent, workspaceId, workspaceName, tone } = entry;
              return (
                <button
                  key={`agent-${workspaceId}-${agent.id}`}
                  type="button"
                  className={`agent-card activity-card activity-card--${tone}`}
                  data-activity-id={`agent-${agent.id}`}
                  data-activity-tone={tone}
                  onClick={() => onOpenAgent(workspaceId, agent)}
                >
                  <div className="agent-card-top">
                    <div className={`avatar activity-avatar--${tone}`}>
                      {agent.name.slice(0, 2).toUpperCase()}
                    </div>
                    <div className="agent-title">
                      <strong>{agent.name}</strong>
                      <span>
                        {agent.runtime} · {agent.model}
                      </span>
                    </div>
                    {relTime && (
                      <span className="activity-time">
                        <Clock3 size={11} aria-hidden="true" />
                        {relTime}
                      </span>
                    )}
                    <ChevronRight size={18} />
                  </div>
                  <p>{agent.summary || t('activity.openHint')}</p>
                  <div className="agent-card-bottom">
                    {renderStatusPill(tone, getAgentStatusLabel(agent.status, t), agent.status === 'idle')}
                    {renderWorkspaceBadge(workspaceName)}
                  </div>
                </button>
              );
            }

            if (entry.kind === 'mission') {
              const { mission, workspaceId, workspaceName, tone } = entry;
              return (
                <button
                  key={`mission-${workspaceId}-${mission.id}`}
                  type="button"
                  className={`agent-card activity-card activity-card--${tone}`}
                  data-activity-id={`mission-${mission.id}`}
                  data-activity-tone={tone}
                  onClick={() => onOpenMission(workspaceId, mission)}
                >
                  <div className="agent-card-top">
                    <div className={`avatar activity-avatar--${tone}`}>
                      <Compass size={17} />
                    </div>
                    <div className="agent-title">
                      <strong>{mission.title}</strong>
                      <span>{t('nav.mission')}</span>
                    </div>
                    {relTime && (
                      <span className="activity-time">
                        <Clock3 size={11} aria-hidden="true" />
                        {relTime}
                      </span>
                    )}
                    <ChevronRight size={18} />
                  </div>
                  <div className="agent-card-bottom" style={{ marginTop: 12 }}>
                    {renderStatusPill(tone, formatItemStatus(mission.status), isCompletedStatus(mission.status))}
                    {renderWorkspaceBadge(workspaceName)}
                  </div>
                </button>
              );
            }

            const { plan, workspaceId, workspaceName, tone } = entry;
            return (
              <button
                key={`plan-${workspaceId}-${plan.id}`}
                type="button"
                className={`agent-card activity-card activity-card--${tone}`}
                data-activity-id={`plan-${plan.id}`}
                data-activity-tone={tone}
                onClick={() => onOpenPlan(workspaceId, plan)}
              >
                <div className="agent-card-top">
                  <div className="avatar">
                    <FileText size={17} />
                  </div>
                  <div className="agent-title">
                    <strong>{plan.title}</strong>
                    <span>{t('nav.plan')}</span>
                  </div>
                  {relTime && (
                    <span className="activity-time">
                      <Clock3 size={11} aria-hidden="true" />
                      {relTime}
                    </span>
                  )}
                  <ChevronRight size={18} />
                </div>
                <div className="agent-card-bottom" style={{ marginTop: 12 }}>
                  {renderStatusPill(tone, formatItemStatus(plan.status), isCompletedStatus(plan.status))}
                  {renderWorkspaceBadge(workspaceName)}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

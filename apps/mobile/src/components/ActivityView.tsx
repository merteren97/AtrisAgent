import { useMemo, useState } from 'react';
import { ChevronRight, Compass, FileText, FolderOpen, Sparkles } from 'lucide-react';
import type { Agent, AgentStatus, Workspace, WorkspaceItem } from '../api';
import { useI18n } from '../i18n';

export interface ActivityViewProps {
  workspaces: Workspace[];
  onOpenAgent: (workspaceId: string, agent: Agent) => void;
  onOpenMission: (workspaceId: string, mission: { id: string; title: string; status: string }) => void;
  onOpenPlan: (workspaceId: string, plan: { id: string; title: string; status: string }) => void;
}

type ActivityFilter = 'all' | 'waiting' | 'working' | 'missions' | 'plans';

type ActivityEntry =
  | {
      kind: 'agent';
      priority: number;
      workspaceId: string;
      workspaceName: string;
      agent: Agent;
    }
  | {
      kind: 'mission';
      priority: number;
      workspaceId: string;
      workspaceName: string;
      mission: WorkspaceItem;
    }
  | {
      kind: 'plan';
      priority: number;
      workspaceId: string;
      workspaceName: string;
      plan: WorkspaceItem;
    };

function getAgentStatusClass(status: AgentStatus): string {
  if (status === 'waiting') return 'status status-waiting';
  if (status === 'working') return 'status status-working';
  if (status === 'error') return 'status status-error';
  return 'status';
}

function getAgentStatusLabel(status: AgentStatus, needsInputLabel: string): string {
  if (status === 'waiting') return needsInputLabel;
  if (status === 'working') return 'Working';
  if (status === 'idle') return 'Idle';
  if (status === 'error') return 'Error';
  if (status === 'offline') return 'Offline';
  return 'Unknown';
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

function formatItemStatus(status: string): string {
  return status.replace(/[-_]/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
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
    const waitingAgents: ActivityEntry[] = [];
    const workingAgents: ActivityEntry[] = [];
    const otherAgents: ActivityEntry[] = [];
    const activeMissions: ActivityEntry[] = [];
    const otherMissions: ActivityEntry[] = [];
    const plans: ActivityEntry[] = [];

    for (const ws of workspaces) {
      for (const agent of ws.agents) {
        const entry: ActivityEntry = {
          kind: 'agent',
          priority:
            agent.status === 'waiting'
              ? 0
              : agent.status === 'working'
                ? 1
                : agent.status === 'error'
                  ? 4
                  : 5,
          workspaceId: ws.id,
          workspaceName: ws.name,
          agent,
        };
        if (agent.status === 'waiting') waitingAgents.push(entry);
        else if (agent.status === 'working') workingAgents.push(entry);
        else otherAgents.push(entry);
      }

      if (ws.missions) {
        for (const mission of ws.missions) {
          const active = isActiveMissionStatus(mission.status);
          const entry: ActivityEntry = {
            kind: 'mission',
            priority: active ? 2 : 3,
            workspaceId: ws.id,
            workspaceName: ws.name,
            mission,
          };
          if (active) activeMissions.push(entry);
          else otherMissions.push(entry);
        }
      }

      if (ws.plans) {
        for (const plan of ws.plans) {
          plans.push({
            kind: 'plan',
            priority: 3,
            workspaceId: ws.id,
            workspaceName: ws.name,
            plan,
          });
        }
      }
    }

    const allOrdered = [
      ...waitingAgents,
      ...workingAgents,
      ...activeMissions,
      ...otherMissions,
      ...plans,
      ...otherAgents,
    ];

    const missionsCount = activeMissions.length + otherMissions.length;
    const plansCount = plans.length;

    return {
      entries: {
        all: allOrdered,
        waiting: waitingAgents,
        working: workingAgents,
        missions: [...activeMissions, ...otherMissions],
        plans,
      },
      counts: {
        all: allOrdered.length,
        waiting: waitingAgents.length,
        working: workingAgents.length,
        missions: missionsCount,
        plans: plansCount,
      },
    };
  }, [workspaces]);

  const visibleEntries = entries[filter];

  const chips: Array<{ id: ActivityFilter; label: string; count: number }> = [
    { id: 'all', label: 'All', count: counts.all },
    { id: 'waiting', label: t('manual.needsInput'), count: counts.waiting },
    { id: 'working', label: 'Working', count: counts.working },
    { id: 'missions', label: 'Missions', count: counts.missions },
    { id: 'plans', label: 'Plans', count: counts.plans },
  ];

  const renderWorkspaceBadge = (workspaceName: string) => (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 8px',
        borderRadius: 999,
        border: '1px solid var(--border-hairline)',
        background: 'var(--muted-bg)',
        color: 'var(--muted-fg)',
        fontSize: 11,
        fontWeight: 600,
        maxWidth: 160,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      }}
    >
      <FolderOpen size={11} style={{ flexShrink: 0 }} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{workspaceName}</span>
    </span>
  );

  const emptyMessage =
    filter === 'waiting'
      ? 'No agents need input right now.'
      : filter === 'working'
        ? 'No agents are currently working.'
        : filter === 'missions'
          ? 'No orchestrator missions across your workspaces.'
          : filter === 'plans'
            ? 'No plans across your workspaces.'
            : 'No activity yet. Open a workspace on desktop to get started.';

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div className="chip-strip" role="group" aria-label="Filter activity">
        {chips.map((chip) => (
          <button
            key={chip.id}
            type="button"
            className={`filter-chip ${filter === chip.id ? 'is-active' : ''}`}
            onClick={() => setFilter(chip.id)}
          >
            <span>{chip.label}</span>
            <span style={{ opacity: 0.78, fontVariantNumeric: 'tabular-nums' }}>{chip.count}</span>
          </button>
        ))}
      </div>

      {visibleEntries.length === 0 ? (
        <div className="empty-state" style={{ display: 'grid', justifyItems: 'center', gap: 8 }}>
          <Sparkles size={20} style={{ color: 'var(--muted-fg)', opacity: 0.7 }} />
          <span>{emptyMessage}</span>
        </div>
      ) : (
        <div className="agent-list" style={{ marginTop: 2 }}>
          {visibleEntries.map((entry) => {
            if (entry.kind === 'agent') {
              const { agent, workspaceId, workspaceName } = entry;
              return (
                <button
                  key={`agent-${workspaceId}-${agent.id}`}
                  type="button"
                  className="agent-card"
                  style={{ minHeight: 44 }}
                  onClick={() => onOpenAgent(workspaceId, agent)}
                >
                  <div className="agent-card-top">
                    <div className="avatar">{agent.name.slice(0, 2).toUpperCase()}</div>
                    <div className="agent-title">
                      <strong>{agent.name}</strong>
                      <span>
                        {agent.runtime} · {agent.model}
                      </span>
                    </div>
                    <ChevronRight size={18} />
                  </div>
                  <p>{agent.summary || 'Open this conversation to continue your work.'}</p>
                  <div className="agent-card-bottom">
                    <span className={getAgentStatusClass(agent.status)}>
                      <i />
                      {getAgentStatusLabel(agent.status, t('manual.needsInput'))}
                    </span>
                    {renderWorkspaceBadge(workspaceName)}
                  </div>
                </button>
              );
            }

            if (entry.kind === 'mission') {
              const { mission, workspaceId, workspaceName } = entry;
              const active = isActiveMissionStatus(mission.status);
              return (
                <button
                  key={`mission-${workspaceId}-${mission.id}`}
                  type="button"
                  className="agent-card"
                  style={{ minHeight: 44 }}
                  onClick={() => onOpenMission(workspaceId, mission)}
                >
                  <div className="agent-card-top">
                    <div className="avatar" style={{ color: 'hsl(var(--primary))' }}>
                      <Compass size={17} />
                    </div>
                    <div className="agent-title">
                      <strong>{mission.title}</strong>
                      <span>{t('nav.mission')}</span>
                    </div>
                    <ChevronRight size={18} />
                  </div>
                  <div className="agent-card-bottom" style={{ marginTop: 12 }}>
                    <span className={active ? 'status status-working' : 'status'}>
                      <i />
                      {formatItemStatus(mission.status)}
                    </span>
                    {renderWorkspaceBadge(workspaceName)}
                  </div>
                </button>
              );
            }

            const { plan, workspaceId, workspaceName } = entry;
            return (
              <button
                key={`plan-${workspaceId}-${plan.id}`}
                type="button"
                className="agent-card"
                style={{ minHeight: 44 }}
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
                  <ChevronRight size={18} />
                </div>
                <div className="agent-card-bottom" style={{ marginTop: 12 }}>
                  <span className="status">
                    <i />
                    {formatItemStatus(plan.status)}
                  </span>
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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  Bot,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  GitBranch,
  HelpCircle,
  Loader2,
  RefreshCw,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import type {
  MobileMissionAgent,
  MobileMissionApproval,
  MobileMissionGraph,
  MobileMissionQuestion,
  MobileMissionTask,
} from '@atris-agent-code/remote';
import { api, type MissionDetail } from '../api';
import type { ConnectionState } from '../connection-manager';
import { useI18n } from '../i18n';
import { ConnectionBanner } from './ConnectionBanner';
import { MarkdownPreviewSheet } from './MarkdownPreviewSheet';
import { MarkdownView } from './MarkdownView';
import { Sheet } from './Sheet';

export interface MissionViewProps {
  workspaceId: string;
  mission: { id: string; title: string; status: string };
  capabilities: string[];
  connectionState: ConnectionState;
  onReconnect: () => void;
  onBack: () => void;
}

type MissionTab = 'overview' | 'tasks' | 'agents' | 'actions';
type TaskFilter = 'all' | 'running' | 'blocked' | 'pending' | 'done' | 'failed';

interface ExtendedMissionTask extends MobileMissionTask {
  description?: string;
  role?: string;
  model?: string;
  route?: string;
}

interface ExtendedMissionAgent extends MobileMissionAgent {
  displayName?: string;
  role?: string;
  statusMessage?: string;
}

interface ExtendedMissionApproval extends MobileMissionApproval {
  action?: string;
  risk?: string;
}

interface MissionTimelineEvent {
  id?: string;
  timestamp?: string;
  time?: string;
  title?: string;
  message?: string;
  text?: string;
  actor?: string;
  kind?: string;
}

interface ExtendedMissionGraph extends MobileMissionGraph {
  description?: string;
  status?: string;
  timeline?: MissionTimelineEvent[];
  tasks: ExtendedMissionTask[];
  agents: ExtendedMissionAgent[];
  approvals: ExtendedMissionApproval[];
}

const POLL_INTERVAL_MS = 4000;

function formatStatusLabel(status: string): string {
  return status.replace(/[-_]/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function getStatusColorVar(status: string): string {
  const normalized = status.toLowerCase();
  if (normalized === 'in-progress' || normalized === 'running' || normalized === 'working' || normalized === 'active') {
    return 'hsl(var(--primary))';
  }
  if (normalized === 'done' || normalized === 'completed' || normalized === 'approved') {
    return 'hsl(var(--success))';
  }
  if (normalized === 'waiting' || normalized === 'blocked' || normalized === 'pending') {
    return 'hsl(var(--warning))';
  }
  if (normalized === 'failed' || normalized === 'error' || normalized === 'rejected') {
    return 'hsl(var(--destructive))';
  }
  return 'var(--muted-fg)';
}

function mapDetailStatusToTaskStatus(status: string): MobileMissionTask['status'] {
  const normalized = status.toLowerCase().replace(/_/g, '-');
  if (normalized === 'in-progress' || normalized === 'running' || normalized === 'working') return 'in-progress';
  if (normalized === 'done' || normalized === 'completed') return 'done';
  if (normalized === 'failed' || normalized === 'error') return 'failed';
  if (normalized === 'blocked') return 'blocked';
  if (normalized === 'skipped') return 'skipped';
  return 'pending';
}

function normalizeTaskFilterMatch(task: MobileMissionTask, filter: TaskFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'running') return task.status === 'in-progress';
  return task.status === filter;
}

function formatTimestamp(raw?: string): string {
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function MissionView({
  workspaceId,
  mission,
  capabilities,
  connectionState,
  onReconnect,
  onBack,
}: MissionViewProps) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<MissionTab>('overview');
  const [taskFilter, setTaskFilter] = useState<TaskFilter>('all');
  const [selectedTask, setSelectedTask] = useState<ExtendedMissionTask | null>(null);

  const [graph, setGraph] = useState<ExtendedMissionGraph | null>(null);
  const [detail, setDetail] = useState<MissionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>('');
  const [usingFallback, setUsingFallback] = useState(false);

  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const [busyQuestionId, setBusyQuestionId] = useState<string | null>(null);
  const [questionInputs, setQuestionInputs] = useState<Record<string, string>>({});
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState<string>('');

  const [directiveText, setDirectiveText] = useState('');
  const [selectedAgentId, setSelectedAgentId] = useState<string>('');
  const [sendingDirective, setSendingDirective] = useState(false);
  const [previewMdPath, setPreviewMdPath] = useState<string | null>(null);
  const [teamBarOpen, setTeamBarOpen] = useState(false);

  const mountedRef = useRef(true);
  const supportsMissionGraph = capabilities.includes('missionGraph');

  const fetchMissionData = useCallback(
    async (isManual = false) => {
      if (isManual) setRefreshing(true);
      try {
        if (supportsMissionGraph && !usingFallback) {
          try {
            const [graphRes, detailRes] = await Promise.all([
              api.missionGraph(workspaceId, mission.id) as Promise<ExtendedMissionGraph>,
              api.missionDetail(workspaceId, mission.id).catch(() => null),
            ]);
            if (!mountedRef.current) return;
            setGraph(graphRes);
            if (detailRes) setDetail(detailRes);
            setError('');
            return;
          } catch (err) {
            const msg = err instanceof Error ? err.message.toLowerCase() : '';
            if (msg.includes('unsupported') || msg.includes('unknown') || msg.includes('not found')) {
              if (mountedRef.current) setUsingFallback(true);
            } else {
              throw err;
            }
          }
        }

        const detailRes = await api.missionDetail(workspaceId, mission.id);
        if (!mountedRef.current) return;
        setDetail(detailRes);
        setGraph({
          missionId: mission.id,
          title: mission.title,
          description: detailRes.description,
          tasks: detailRes.tasks.map((task) => ({
            id: task.id,
            title: task.title,
            status: mapDetailStatusToTaskStatus(task.status),
            description: task.description,
          })),
          agents: [],
          approvals: [],
          questions: [],
        });
        setError('');
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : 'Unable to load mission state.');
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [mission.id, mission.title, supportsMissionGraph, usingFallback, workspaceId],
  );

  useEffect(() => {
    mountedRef.current = true;
    setLoading(true);
    void fetchMissionData(false);

    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void fetchMissionData(false);
    }, POLL_INTERVAL_MS);

    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
    };
  }, [fetchMissionData]);

  const tasks = graph?.tasks ?? [];
  const agents = graph?.agents ?? [];
  const approvals = graph?.approvals ?? [];
  const questions = graph?.questions ?? [];

  const pendingApprovals = useMemo(
    () => approvals.filter((item) => item.status === 'pending'),
    [approvals],
  );
  const pendingQuestions = useMemo(
    () => questions.filter((item) => !item.answered),
    [questions],
  );
  const pendingActionCount = pendingApprovals.length + pendingQuestions.length;

  const taskCounts = useMemo(() => {
    const counts = {
      all: tasks.length,
      running: 0,
      blocked: 0,
      pending: 0,
      done: 0,
      failed: 0,
    };
    for (const task of tasks) {
      if (task.status === 'in-progress') counts.running += 1;
      else if (task.status === 'blocked') counts.blocked += 1;
      else if (task.status === 'pending') counts.pending += 1;
      else if (task.status === 'done') counts.done += 1;
      else if (task.status === 'failed') counts.failed += 1;
    }
    return counts;
  }, [tasks]);

  const filteredTasks = useMemo(
    () => tasks.filter((task) => normalizeTaskFilterMatch(task, taskFilter)),
    [tasks, taskFilter],
  );

  const taskTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const task of tasks) {
      map.set(task.id, task.title);
    }
    return map;
  }, [tasks]);

  const agentNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of agents) {
      map.set(agent.id, agent.displayName || agent.name);
    }
    return map;
  }, [agents]);

  const descriptionMap = useMemo(() => {
    const map = new Map<string, string>();
    if (detail?.tasks) {
      for (const task of detail.tasks) {
        if (task.description) map.set(task.id, task.description);
      }
    }
    return map;
  }, [detail]);

  const missionTitle = graph?.title || mission.title;
  const missionStatus = graph?.status || mission.status;
  const missionDescription = graph?.description ?? detail?.description ?? '';
  const progressPercent = taskCounts.all > 0 ? Math.round((taskCounts.done / taskCounts.all) * 100) : 0;
  const isConnected = connectionState === 'connected';

  const activeWorkers = useMemo(
    () => agents.filter((agent) => agent.status === 'working' || agent.status === 'waiting'),
    [agents],
  );

  const timelineEvents = useMemo<MissionTimelineEvent[]>(() => {
    if (graph?.timeline && graph.timeline.length > 0) {
      return graph.timeline;
    }
    const synthesized: MissionTimelineEvent[] = [];
    for (const approval of pendingApprovals) {
      synthesized.push({
        id: `apr-${approval.id}`,
        title: `Approval needed: ${approval.title}`,
        actor: approval.agentId ? agentNameMap.get(approval.agentId) || approval.agentId : undefined,
        kind: 'approval',
      });
    }
    for (const question of pendingQuestions) {
      synthesized.push({
        id: `q-${question.id}`,
        title: `Question: ${question.prompt}`,
        actor: question.agentId ? agentNameMap.get(question.agentId) || question.agentId : undefined,
        kind: 'question',
      });
    }
    for (const agent of activeWorkers) {
      synthesized.push({
        id: `ag-${agent.id}`,
        title: agent.statusMessage || `${agent.displayName || agent.name} is ${agent.status}`,
        actor: agent.displayName || agent.name,
        kind: agent.status,
      });
    }
    return synthesized;
  }, [activeWorkers, agentNameMap, graph?.timeline, pendingApprovals, pendingQuestions]);

  const handleDecideApproval = async (approvalId: string, approved: boolean) => {
    setActionError('');
    setBusyApprovalId(approvalId);
    try {
      await api.decideApproval(workspaceId, mission.id, approvalId, approved ? 'approve' : 'reject');
      await fetchMissionData(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to submit approval decision.');
    } finally {
      if (mountedRef.current) setBusyApprovalId(null);
    }
  };

  const handleReplyQuestion = async (question: MobileMissionQuestion) => {
    const selected = selectedOptions[question.id];
    const custom = questionInputs[question.id]?.trim();
    const answer = custom || selected;
    if (!answer) return;

    setActionError('');
    setBusyQuestionId(question.id);
    try {
      await api.replyMissionQuestion(workspaceId, mission.id, question.id, [[answer]]);
      setQuestionInputs((prev) => ({ ...prev, [question.id]: '' }));
      setSelectedOptions((prev) => {
        const next = { ...prev };
        delete next[question.id];
        return next;
      });
      await fetchMissionData(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to send question reply.');
    } finally {
      if (mountedRef.current) setBusyQuestionId(null);
    }
  };

  const handleSendDirective = async () => {
    const text = directiveText.trim();
    if (!text || sendingDirective || !isConnected) return;

    setActionError('');
    setSendingDirective(true);
    try {
      await api.missionSend(workspaceId, mission.id, text, selectedAgentId || undefined);
      setDirectiveText('');
      await fetchMissionData(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to send directive.');
    } finally {
      if (mountedRef.current) setSendingDirective(false);
    }
  };

  const renderStatusPill = (status: string) => {
    const color = getStatusColorVar(status);
    return (
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '3px 9px',
          borderRadius: 999,
          border: `1px solid color-mix(in srgb, ${color} 40%, var(--border-hairline))`,
          background: `color-mix(in srgb, ${color} 14%, var(--card-bg))`,
          color,
          fontSize: 11,
          fontWeight: 700,
          whiteSpace: 'nowrap',
        }}
      >
        <i style={{ width: 6, height: 6, borderRadius: '50%', background: color }} />
        {formatStatusLabel(status)}
      </span>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100dvh', background: 'var(--bg)' }}>
      {/* Sticky Header */}
      <header className="chat-header">
        <button
          type="button"
          className="icon-button"
          aria-label="Back"
          onClick={onBack}
        >
          <ArrowLeft size={20} />
        </button>

        <div className="header-title">
          <strong>{missionTitle}</strong>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {renderStatusPill(missionStatus)}
          </div>
        </div>

        <div className="header-actions">
          {pendingActionCount > 0 && (
            <button
              type="button"
              onClick={() => setActiveTab('actions')}
              aria-label={`${pendingActionCount} pending actions`}
              style={{
                minHeight: 44,
                minWidth: 44,
                padding: '0 10px',
                borderRadius: 999,
                border: '1px solid color-mix(in srgb, hsl(var(--warning)) 45%, var(--border-hairline))',
                background: 'color-mix(in srgb, hsl(var(--warning)) 16%, var(--card-bg))',
                color: 'hsl(var(--warning))',
                fontSize: 12,
                fontWeight: 700,
                fontVariantNumeric: 'tabular-nums',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
              }}
            >
              <ShieldAlert size={14} />
              <span>{pendingActionCount}</span>
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label="Refresh mission"
            onClick={() => void fetchMissionData(true)}
            disabled={refreshing}
          >
            <RefreshCw size={18} className={refreshing ? 'spin' : undefined} />
          </button>
        </div>
      </header>

      {/* Sticky Connection Banner */}
      <ConnectionBanner connectionState={connectionState} onReconnect={onReconnect} />

      {/* Segmented Tabs */}
      <div
        style={{
          padding: '10px max(16px, env(safe-area-inset-right)) 6px max(16px, env(safe-area-inset-left))',
          background: 'var(--bg)',
        }}
      >
        <div className="seg-tabs" role="tablist" aria-label="Mission sections">
          {(
            [
              { id: 'overview', label: t('mission.overview') },
              { id: 'tasks', label: t('mission.tasks') },
              { id: 'agents', label: t('mission.agents') },
              { id: 'actions', label: t('mission.actionsTab'), badge: pendingActionCount },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`seg-tab ${active ? 'is-active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
              >
                <span>{tab.label}</span>
                {'badge' in tab && typeof tab.badge === 'number' && tab.badge > 0 && (
                  <span
                    style={{
                      minWidth: 18,
                      height: 18,
                      padding: '0 5px',
                      borderRadius: 999,
                      background: 'hsl(var(--warning))',
                      color: '#0b0e14',
                      fontSize: 10,
                      fontWeight: 800,
                      fontVariantNumeric: 'tabular-nums',
                      display: 'inline-grid',
                      placeItems: 'center',
                    }}
                  >
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Main Content */}
      <div
        style={{
          flex: 1,
          padding: '12px max(16px, env(safe-area-inset-right)) calc(28px + env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left))',
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        {error && (
          <div
            role="alert"
            style={{
              padding: '10px 12px',
              borderRadius: 12,
              border: '1px solid color-mix(in srgb, hsl(var(--destructive)) 40%, var(--border-hairline))',
              background: 'color-mix(in srgb, hsl(var(--destructive)) 12%, var(--card-bg))',
              color: 'hsl(var(--destructive))',
              fontSize: 12,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <AlertTriangle size={15} />
            <span>{error}</span>
          </div>
        )}

        {loading && !graph ? (
          <div className="center-state" style={{ padding: '40px 0', gap: 10 }}>
            <Loader2 size={22} className="spin" />
            <span>Loading mission…</span>
          </div>
        ) : null}

        {/* OVERVIEW TAB */}
        {(!loading || graph) && activeTab === 'overview' && (
          <>
            {pendingActionCount > 0 && (
              <button
                type="button"
                onClick={() => setActiveTab('actions')}
                style={{
                  width: '100%',
                  minHeight: 52,
                  padding: '12px 14px',
                  borderRadius: 14,
                  border: '1px solid color-mix(in srgb, hsl(var(--warning)) 45%, var(--border-hairline))',
                  background: 'color-mix(in srgb, hsl(var(--warning)) 12%, var(--card-bg))',
                  color: 'var(--fg)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  textAlign: 'left',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <ShieldAlert size={18} style={{ color: 'hsl(var(--warning))', flexShrink: 0 }} />
                  <div>
                    <strong style={{ display: 'block', fontSize: 13 }}>
                      {pendingActionCount} pending {pendingActionCount === 1 ? 'action' : 'actions'}
                    </strong>
                    <span style={{ fontSize: 11, color: 'var(--muted-fg)' }}>
                      {pendingApprovals.length} {t('mission.approvals').toLowerCase()} · {pendingQuestions.length}{' '}
                      {t('mission.questions').toLowerCase()}
                    </span>
                  </div>
                </div>
                <ChevronRight size={18} style={{ color: 'var(--muted-fg)' }} />
              </button>
            )}

            {/* Task Progress Card */}
            <section
              className="agent-card"
              style={{ display: 'grid', gap: 10 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span className="eyebrow">TASK PROGRESS</span>
                <strong style={{ fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>
                  {taskCounts.done} / {taskCounts.all} ({progressPercent}%)
                </strong>
              </div>
              <div
                style={{
                  height: 8,
                  borderRadius: 999,
                  background: 'var(--muted-bg)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${progressPercent}%`,
                    height: '100%',
                    borderRadius: 999,
                    background: 'hsl(var(--primary))',
                    transition: 'width 200ms ease',
                  }}
                />
              </div>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 10,
                  fontSize: 11,
                  color: 'var(--muted-fg)',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                <span>Running: {taskCounts.running}</span>
                <span>Blocked: {taskCounts.blocked}</span>
                <span>Pending: {taskCounts.pending}</span>
                <span>Failed: {taskCounts.failed}</span>
              </div>
            </section>

            {/* Active Workers Summary */}
            <section className="agent-card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span className="eyebrow">ACTIVE WORKERS</span>
                <span style={{ fontSize: 12, color: 'var(--muted-fg)', fontVariantNumeric: 'tabular-nums' }}>
                  {activeWorkers.length} / {agents.length}
                </span>
              </div>
              {agents.length === 0 ? (
                <p style={{ margin: 0, fontSize: 12, color: 'var(--muted-fg)' }}>
                  {usingFallback || !supportsMissionGraph
                    ? 'Worker details require Mission Graph support on desktop.'
                    : 'No worker agents assigned yet.'}
                </p>
              ) : (
                <div style={{ display: 'grid', gap: 8 }}>
                  {(activeWorkers.length > 0 ? activeWorkers : agents.slice(0, 3)).map((agent) => (
                    <div
                      key={agent.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '8px 10px',
                        borderRadius: 10,
                        background: 'var(--muted-bg)',
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <strong style={{ display: 'block', fontSize: 13 }}>
                          {agent.displayName || agent.name}
                        </strong>
                        {agent.currentTaskId && (
                          <span style={{ fontSize: 11, color: 'var(--muted-fg)' }}>
                            {taskTitleMap.get(agent.currentTaskId) || agent.currentTaskId}
                          </span>
                        )}
                      </div>
                      {renderStatusPill(agent.status)}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Mission Description */}
            <section className="agent-card" style={{ display: 'grid', gap: 8 }}>
              <span className="eyebrow">MISSION BRIEF</span>
              {missionDescription ? (
                <MarkdownView
                  content={missionDescription}
                  onLocalFileLink={(p) => setPreviewMdPath(p)}
                />
              ) : (
                <p style={{ margin: 0, fontSize: 12, color: 'var(--muted-fg)' }}>
                  No mission description provided.
                </p>
              )}
            </section>

            {/* Fallback Tasks List when Mission Graph is unavailable */}
            {(!supportsMissionGraph || usingFallback) && tasks.length > 0 && (
              <section className="agent-card" style={{ display: 'grid', gap: 10 }}>
                <span className="eyebrow">{t('mission.tasks').toUpperCase()}</span>
                <div style={{ display: 'grid', gap: 8 }}>
                  {tasks.map((task) => (
                    <div className="detail-task" key={task.id}>
                      <strong>{task.title}</strong>
                      <span>{formatStatusLabel(task.status)}</span>
                      {task.description && <p>{task.description}</p>}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        {/* TASKS TAB (Mobile DAG View) */}
        {(!loading || graph) && activeTab === 'tasks' && (
          <>
            <div className="chip-strip" role="group" aria-label="Filter tasks by status">
              {(
                [
                  { id: 'all', label: 'All', count: taskCounts.all },
                  { id: 'running', label: 'Running', count: taskCounts.running },
                  { id: 'blocked', label: 'Blocked', count: taskCounts.blocked },
                  { id: 'pending', label: 'Pending', count: taskCounts.pending },
                  { id: 'done', label: 'Done', count: taskCounts.done },
                  { id: 'failed', label: 'Failed', count: taskCounts.failed },
                ] as const
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  className={`filter-chip ${taskFilter === chip.id ? 'is-active' : ''}`}
                  onClick={() => setTaskFilter(chip.id)}
                >
                  <span>{chip.label}</span>
                  <span style={{ opacity: 0.75, fontVariantNumeric: 'tabular-nums' }}>{chip.count}</span>
                </button>
              ))}
            </div>

            {filteredTasks.length === 0 ? (
              <p className="empty-state">No tasks match this filter.</p>
            ) : (
              <div style={{ display: 'grid', gap: 10 }}>
                {filteredTasks.map((task) => {
                  const assigneeLabel = task.assignee
                    ? agentNameMap.get(task.assignee) || task.assignee
                    : undefined;
                  const metaChip = task.role || task.model || task.route;
                  return (
                    <button
                      key={task.id}
                      type="button"
                      className="agent-card"
                      onClick={() => setSelectedTask(task)}
                      style={{
                        display: 'grid',
                        gap: 8,
                        minHeight: 44,
                        textAlign: 'left',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
                        <strong style={{ fontSize: 14, color: 'var(--fg)', lineHeight: 1.35 }}>
                          {task.title}
                        </strong>
                        {renderStatusPill(task.status)}
                      </div>

                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                        {metaChip && (
                          <span
                            style={{
                              fontSize: 11,
                              padding: '2px 8px',
                              borderRadius: 7,
                              background: 'var(--secondary-bg)',
                              color: 'var(--secondary-fg)',
                              border: '1px solid var(--border-hairline)',
                            }}
                          >
                            {metaChip}
                          </span>
                        )}
                        {assigneeLabel && (
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                              fontSize: 11,
                              color: 'var(--muted-fg)',
                            }}
                          >
                            <Bot size={12} />
                            {assigneeLabel}
                          </span>
                        )}
                      </div>

                      {task.dependencies && task.dependencies.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                          <span style={{ fontSize: 11, color: 'var(--muted-fg)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <GitBranch size={11} />
                            Depends on:
                          </span>
                          {task.dependencies.map((depId) => (
                            <span
                              key={depId}
                              style={{
                                fontSize: 11,
                                padding: '2px 7px',
                                borderRadius: 6,
                                background: 'var(--muted-bg)',
                                color: 'var(--fg)',
                                border: '1px solid var(--border-hairline)',
                              }}
                            >
                              {taskTitleMap.get(depId) || depId}
                            </span>
                          ))}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}

        {/* AGENTS TAB */}
        {(!loading || graph) && activeTab === 'agents' && (
          <>
            <section style={{ display: 'grid', gap: 10 }}>
              <span className="eyebrow">WORKERS ({agents.length})</span>
              {agents.length === 0 ? (
                <p className="empty-state">No worker agents reported for this mission.</p>
              ) : (
                agents.map((agent) => {
                  const displayName = agent.displayName || agent.name;
                  const currentTaskTitle = agent.currentTaskId
                    ? taskTitleMap.get(agent.currentTaskId) || agent.currentTaskId
                    : null;
                  return (
                    <div key={agent.id} className="agent-card" style={{ display: 'grid', gap: 8 }}>
                      <div className="agent-card-top">
                        <div className="avatar">{displayName.slice(0, 2).toUpperCase()}</div>
                        <div className="agent-title">
                          <strong>{displayName}</strong>
                          <span>{agent.role || 'Worker'}</span>
                        </div>
                        {renderStatusPill(agent.status)}
                      </div>
                      {currentTaskTitle && (
                        <div style={{ fontSize: 12, color: 'var(--fg)' }}>
                          <span style={{ color: 'var(--muted-fg)' }}>Task: </span>
                          {currentTaskTitle}
                        </div>
                      )}
                      {agent.statusMessage && (
                        <p style={{ margin: 0, fontSize: 12, color: 'var(--muted-fg)' }}>
                          {agent.statusMessage}
                        </p>
                      )}
                    </div>
                  );
                })
              )}
            </section>

            <section style={{ display: 'grid', gap: 10, marginTop: 6 }}>
              <span className="eyebrow">TIMELINE</span>
              {timelineEvents.length === 0 ? (
                <p className="empty-state">No timeline events yet.</p>
              ) : (
                <div className="agent-card" style={{ display: 'grid', gap: 10 }}>
                  {timelineEvents.map((event, idx) => {
                    const timestamp = formatTimestamp(event.timestamp || event.time);
                    const text = event.title || event.message || event.text || 'Mission event';
                    return (
                      <div
                        key={event.id || `timeline-${idx}`}
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          justifyContent: 'space-between',
                          gap: 10,
                          paddingTop: idx === 0 ? 0 : 10,
                          borderTop: idx === 0 ? '0' : '1px solid var(--border-hairline)',
                        }}
                      >
                        <div style={{ display: 'grid', gap: 2, minWidth: 0 }}>
                          <span style={{ fontSize: 12, color: 'var(--fg)' }}>{text}</span>
                          {event.actor && (
                            <span style={{ fontSize: 11, color: 'var(--muted-fg)' }}>{event.actor}</span>
                          )}
                        </div>
                        {timestamp && (
                          <span
                            style={{
                              fontSize: 11,
                              color: 'var(--muted-fg)',
                              fontVariantNumeric: 'tabular-nums',
                              flexShrink: 0,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                            }}
                          >
                            <Clock size={11} />
                            {timestamp}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}

        {/* ACTIONS TAB */}
        {(!loading || graph) && activeTab === 'actions' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14, flex: 1 }}>
            {actionError && (
              <p role="alert" className="inline-error" style={{ margin: 0 }}>
                {actionError}
              </p>
            )}

            {/* Pending Approvals */}
            <section style={{ display: 'grid', gap: 10 }}>
              <span className="eyebrow">
                {t('mission.approvals')} ({pendingApprovals.length})
              </span>
              {pendingApprovals.length === 0 ? (
                <div className="agent-card" style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--muted-fg)', fontSize: 12 }}>
                  <CheckCircle2 size={16} style={{ color: 'hsl(var(--success))' }} />
                  <span>No pending approvals.</span>
                </div>
              ) : (
                pendingApprovals.map((approval) => {
                  const busy = busyApprovalId === approval.id;
                  const agentLabel = approval.agentId
                    ? agentNameMap.get(approval.agentId) || approval.agentId
                    : undefined;
                  return (
                    <div key={approval.id} className="agent-card" style={{ display: 'grid', gap: 10 }}>
                      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
                        <div>
                          <strong style={{ fontSize: 14, display: 'block' }}>{approval.title}</strong>
                          {agentLabel && (
                            <span style={{ fontSize: 11, color: 'var(--muted-fg)' }}>Requested by {agentLabel}</span>
                          )}
                        </div>
                        {approval.risk && renderStatusPill(approval.risk)}
                      </div>
                      {(approval.detail || approval.action) && (
                        <p style={{ margin: 0, fontSize: 12, color: 'var(--muted-fg)', lineHeight: 1.5 }}>
                          {approval.detail || approval.action}
                        </p>
                      )}
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button
                          type="button"
                          disabled={busy || !isConnected}
                          onClick={() => void handleDecideApproval(approval.id, true)}
                          style={{
                            flex: 1,
                            minHeight: 44,
                            padding: '0 12px',
                            borderRadius: 10,
                            border: 0,
                            background: 'hsl(var(--success))',
                            color: '#08120c',
                            fontSize: 13,
                            fontWeight: 700,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 6,
                          }}
                        >
                          {busy ? <Loader2 size={15} className="spin" /> : <Check size={15} />}
                          <span>{t('mission.approve')}</span>
                        </button>
                        <button
                          type="button"
                          disabled={busy || !isConnected}
                          onClick={() => void handleDecideApproval(approval.id, false)}
                          style={{
                            flex: 1,
                            minHeight: 44,
                            padding: '0 12px',
                            borderRadius: 10,
                            border: '1px solid color-mix(in srgb, hsl(var(--destructive)) 45%, var(--border-hairline))',
                            background: 'color-mix(in srgb, hsl(var(--destructive)) 14%, var(--card-bg))',
                            color: 'hsl(var(--destructive))',
                            fontSize: 13,
                            fontWeight: 700,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 6,
                          }}
                        >
                          <XCircle size={15} />
                          <span>{t('mission.reject')}</span>
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </section>

            {/* Pending Worker Questions */}
            <section style={{ display: 'grid', gap: 10 }}>
              <span className="eyebrow">
                {t('mission.questions')} ({pendingQuestions.length})
              </span>
              {pendingQuestions.length === 0 ? (
                <div className="agent-card" style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--muted-fg)', fontSize: 12 }}>
                  <HelpCircle size={16} />
                  <span>No pending worker questions.</span>
                </div>
              ) : (
                pendingQuestions.map((question) => {
                  const busy = busyQuestionId === question.id;
                  const agentLabel = question.agentId
                    ? agentNameMap.get(question.agentId) || question.agentId
                    : undefined;
                  const chosenOption = selectedOptions[question.id] ?? '';
                  const customText = questionInputs[question.id] ?? '';
                  const canSubmit = Boolean(customText.trim() || chosenOption) && !busy && isConnected;

                  return (
                    <div key={question.id} className="agent-card" style={{ display: 'grid', gap: 10 }}>
                      <div>
                        <strong style={{ fontSize: 14, display: 'block', lineHeight: 1.4 }}>
                          {question.prompt}
                        </strong>
                        {agentLabel && (
                          <span style={{ fontSize: 11, color: 'var(--muted-fg)' }}>From {agentLabel}</span>
                        )}
                      </div>

                      {question.options && question.options.length > 0 && (
                        <div className="inline-question-options">
                          {question.options.map((opt) => {
                            const value = opt.id || opt.label;
                            const isSelected = chosenOption === value;
                            return (
                              <button
                                key={value}
                                type="button"
                                className={`inline-question-opt ${isSelected ? 'is-selected' : ''}`}
                                onClick={() =>
                                  setSelectedOptions((prev) => ({ ...prev, [question.id]: value }))
                                }
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <input
                          type="text"
                          value={customText}
                          onChange={(e) =>
                            setQuestionInputs((prev) => ({ ...prev, [question.id]: e.target.value }))
                          }
                          placeholder={t('mission.answerPlaceholder')}
                          aria-label={`Answer for ${question.prompt}`}
                          style={{
                            flex: 1,
                            minHeight: 44,
                            padding: '0 12px',
                            borderRadius: 10,
                            border: '1px solid var(--border-hairline)',
                            background: 'var(--muted-bg)',
                            color: 'var(--fg)',
                            fontSize: 16,
                          }}
                        />
                        <button
                          type="button"
                          disabled={!canSubmit}
                          onClick={() => void handleReplyQuestion(question)}
                          style={{
                            minHeight: 44,
                            minWidth: 76,
                            padding: '0 14px',
                            borderRadius: 10,
                            border: 0,
                            background: 'var(--primary-bg)',
                            color: 'var(--primary-fg)',
                            fontSize: 13,
                            fontWeight: 700,
                            opacity: canSubmit ? 1 : 0.5,
                          }}
                        >
                          {busy ? 'Sending…' : t('mission.submit')}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </section>

            {/* In-flow responsive Team / Swarm bar above directive composer */}
            {agents.length > 0 && (
              <div className="swarm-inline-dock" style={{ marginTop: 'auto' }}>
                {teamBarOpen && (
                  <div className="swarm-inline-panel" role="region" aria-label={t('mission.agents')}>
                    <div className="swarm-chip-row">
                      {agents.map((agent) => {
                        const label = agent.displayName || agent.name;
                        const statusColor = getStatusColorVar(agent.status);
                        return (
                          <button
                            key={agent.id}
                            type="button"
                            className="swarm-chip"
                            onClick={() => {
                              setSelectedAgentId(agent.id);
                              setTeamBarOpen(false);
                              setActiveTab('agents');
                            }}
                          >
                            <span
                              aria-hidden="true"
                              className="swarm-status-dot"
                              style={{ background: statusColor }}
                            />
                            <span className="swarm-chip-name">{label}</span>
                            <span className="swarm-chip-status">{formatStatusLabel(agent.status)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                <button
                  type="button"
                  className="swarm-inline-trigger"
                  aria-expanded={teamBarOpen}
                  onClick={() => setTeamBarOpen((open) => !open)}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <Bot size={15} />
                    <strong>{t('mission.agents')}</strong>
                    <span className="swarm-inline-meta">
                      {activeWorkers.length} / {agents.length} {t('manual.active')}
                    </span>
                  </span>
                  <ChevronRight
                    size={16}
                    aria-hidden="true"
                    style={{
                      flexShrink: 0,
                      transform: teamBarOpen ? 'rotate(-90deg)' : 'rotate(90deg)',
                      transition: 'transform 150ms ease',
                    }}
                  />
                </button>
              </div>
            )}

            {/* Directive Composer */}
            <section
              className="composer"
              style={{ marginTop: agents.length > 0 ? 0 : 'auto', display: 'grid', gap: 8 }}
              aria-label={t('mission.sendDirective')}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span className="eyebrow">{t('mission.sendDirective')}</span>
                {agents.length > 0 && (
                  <select
                    aria-label="Target worker"
                    value={selectedAgentId}
                    onChange={(e) => setSelectedAgentId(e.target.value)}
                    style={{
                      minHeight: 44,
                      maxWidth: 180,
                      padding: '0 10px',
                      borderRadius: 10,
                      border: '1px solid var(--border-hairline)',
                      background: 'var(--secondary-bg)',
                      color: 'var(--fg)',
                      fontSize: 12,
                      fontWeight: 600,
                    }}
                  >
                    <option value="">{t('mission.allTargets')}</option>
                    {agents.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.displayName || agent.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <textarea
                aria-label="Directive message"
                value={directiveText}
                onChange={(e) => setDirectiveText(e.target.value)}
                placeholder={t('mission.directivePlaceholder')}
                style={{ fontSize: 16 }}
              />

              <div className="composer-actions" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  disabled={!directiveText.trim() || sendingDirective || !isConnected}
                  onClick={() => void handleSendDirective()}
                  style={{
                    minHeight: 44,
                    minWidth: 96,
                    padding: '0 16px',
                    borderRadius: 11,
                    border: 0,
                    background: 'var(--primary-bg)',
                    color: 'var(--primary-fg)',
                    fontSize: 13,
                    fontWeight: 700,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 6,
                    opacity: !directiveText.trim() || sendingDirective || !isConnected ? 0.5 : 1,
                  }}
                >
                  {sendingDirective ? <Loader2 size={16} className="spin" /> : <ArrowUp size={16} />}
                  <span>Send</span>
                </button>
              </div>
            </section>
          </div>
        )}
      </div>

      {/* Task Detail Sheet */}
      {selectedTask && (
        <Sheet
          title={selectedTask.title}
          subtitle={formatStatusLabel(selectedTask.status)}
          onClose={() => setSelectedTask(null)}
        >
          <div style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              {renderStatusPill(selectedTask.status)}
              {(selectedTask.role || selectedTask.model || selectedTask.route) && (
                <span
                  style={{
                    fontSize: 12,
                    padding: '3px 9px',
                    borderRadius: 8,
                    background: 'var(--secondary-bg)',
                    color: 'var(--secondary-fg)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  {selectedTask.role || selectedTask.model || selectedTask.route}
                </span>
              )}
            </div>

            {selectedTask.assignee && (
              <div style={{ fontSize: 13 }}>
                <span style={{ color: 'var(--muted-fg)' }}>Assigned to: </span>
                <strong>{agentNameMap.get(selectedTask.assignee) || selectedTask.assignee}</strong>
              </div>
            )}

            {selectedTask.dependencies && selectedTask.dependencies.length > 0 && (
              <div style={{ display: 'grid', gap: 6 }}>
                <span className="eyebrow">DEPENDS ON</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {selectedTask.dependencies.map((depId) => (
                    <span
                      key={depId}
                      style={{
                        fontSize: 12,
                        padding: '4px 9px',
                        borderRadius: 8,
                        background: 'var(--muted-bg)',
                        border: '1px solid var(--border-hairline)',
                      }}
                    >
                      {taskTitleMap.get(depId) || depId}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {(selectedTask.description || descriptionMap.get(selectedTask.id)) ? (
              <div style={{ display: 'grid', gap: 6 }}>
                <span className="eyebrow">DETAILS</span>
                <MarkdownView
                  content={selectedTask.description || descriptionMap.get(selectedTask.id) || ''}
                  onLocalFileLink={(p) => setPreviewMdPath(p)}
                />
              </div>
            ) : (
              <p style={{ margin: 0, fontSize: 12, color: 'var(--muted-fg)' }}>
                No additional task details available.
              </p>
            )}

            <button
              type="button"
              onClick={() => setSelectedTask(null)}
              style={{
                minHeight: 44,
                padding: '0 14px',
                borderRadius: 10,
                border: '1px solid var(--border-hairline)',
                background: 'var(--secondary-bg)',
                color: 'var(--secondary-fg)',
                fontSize: 13,
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
              }}
            >
              <X size={15} />
              <span>Close</span>
            </button>
          </div>
        </Sheet>
      )}

      {previewMdPath && (
        <MarkdownPreviewSheet
          path={previewMdPath}
          workspaceId={workspaceId}
          onClose={() => setPreviewMdPath(null)}
        />
      )}
    </div>
  );
}

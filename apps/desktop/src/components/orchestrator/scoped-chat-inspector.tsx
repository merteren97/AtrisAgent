import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { RuntimeType } from '@atris-agent-code/domain';
import {
  AlertCircle,
  ArrowLeft,
  Bot,
  Check,
  ChevronRight,
  Clock3,
  FileCode2,
  FileText,
  FolderGit2,
  Loader2,
  MessageSquare,
  MessageSquareText,
  Package,
  Send,
  ShieldAlert,
  Sparkles,
  Terminal,
  X,
  Zap,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ChatTimeline } from '@/components/chat/chat-timeline';
import { ChatChangeSummary } from '@/components/chat/chat-change-summary';
import { CoordinatorChat, WorkerInbox } from './external-orchestrator';
import { ChatComposer } from '@/components/composer/chat-composer';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { EventCard } from '@/components/chat/event-card';
import { ChangesTab } from '@/components/inspector/changes-tab';
import { ArtifactsTab } from '@/components/inspector/artifacts-tab';
import { ChecksTab } from '@/components/inspector/checks-tab';
import { LiveProcesses } from '@/components/processes/live-processes';
import { RuntimeBrandIcon } from '@/components/runtime/runtime-brand-icon';
import { TurnProcessView } from '@/components/shared/TurnProcessView';
import { ArtifactPreviewDialog, type SharedToolArtifact } from '@/components/shared/ArtifactPreviewDialog';
import { isMarkdownFilePath, loadLocalMarkdownPreview, markdownPreviewTitle } from '@/lib/markdown-file-preview';
import { apiRequest } from '@/lib/api-client';
import { cn } from '@/lib/utils';
import { useAccountStore } from '@/stores/account-store';
import { useAgentStore } from '@/stores/agent-store';
import { useMissionStore, type TimelineItem } from '@/stores/mission-store';
import {
  findAgentForTask,
  useOrchestrationGraphStore,
  type GraphAgent,
  type GraphSupervisorDecision,
  type GraphTaskBrief,
} from '@/stores/orchestration-graph-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useI18n } from '@/stores/language-store';

export type ScopedInspectorSubTab = 'chat' | 'diff' | 'artifacts' | 'console';

const KNOWN_RUNTIMES = new Set<string>([
  'codex',
  'claude_code',
  'antigravity',
  'opencode',
  'openai_compatible',
]);

function asRuntimeType(value?: string | null): RuntimeType | null {
  return value && KNOWN_RUNTIMES.has(value) ? (value as RuntimeType) : null;
}

function formatAgentLabel(id: string, agents: GraphAgent[], t: (key: string) => string): string {
  if (!id) return t('Unknown');
  const found = agents.find((a) => a.id === id);
  if (found) return found.displayName || found.role || id;
  if (id.startsWith('orchestrator')) return t('Orchestrator');
  return id;
}

function SupervisorDecisionFeed({ decisions }: { decisions: GraphSupervisorDecision[] }) {
  const { t, locale } = useI18n();
  if (!decisions.length) return null;
  const ordered = [...decisions].reverse();
  const latest = ordered[0];
  return (
    <details className="group shrink-0 border-b border-border/70 bg-muted/20 px-3.5 py-2 text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-2 select-none text-muted-foreground hover:text-foreground">
        <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" />
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span className="shrink-0 font-medium text-foreground">
          {t('Supervisor Decisions ({count})', { count: decisions.length })}
        </span>
        {latest && (
          <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground group-open:hidden">
            [{t(latest.kind.replace(/_/g, ' '))}] {latest.summary}
          </span>
        )}
      </summary>
      <div className="mt-2 max-h-48 space-y-1.5 overflow-y-auto border-l-2 border-primary/25 pl-3">
        {ordered.map((decision) => (
          <div
            key={decision.id || decision.decisionId}
            className="rounded-lg border border-border/60 bg-card/70 px-2.5 py-1.5 text-[11px]"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Badge variant="outline" className="h-4 px-1.5 text-[9px] uppercase">
                  {t(decision.kind.replace(/_/g, ' '))}
                </Badge>
                <span className="text-[10px] text-muted-foreground">{t('Epoch {epoch}', { epoch: decision.epoch })}</span>
              </div>
              <span className="text-[10px] text-muted-foreground">
                {new Date(decision.timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
              </span>
            </div>
            {decision.summary && (
              <p className="mt-1 whitespace-pre-wrap text-foreground/90">{decision.summary}</p>
            )}
          </div>
        ))}
      </div>
    </details>
  );
}

function TaskBriefSection({ brief }: { brief: GraphTaskBrief }) {
  const { t } = useI18n();
  return (
    <details className="group rounded-xl border border-border/70 bg-card/60 px-3 py-2 text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-2 select-none text-muted-foreground hover:text-foreground">
        <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" />
        <FileText className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span className="font-semibold uppercase tracking-wider text-[10px] text-foreground">
          {t('Task Brief')}
        </span>
        {brief.accessMode && (
          <Badge variant="outline" className="h-4 px-1.5 text-[9px]">
            {brief.accessMode}
          </Badge>
        )}
        {typeof brief.revisionRound === 'number' && brief.revisionRound > 0 && (
          <Badge variant="secondary" className="h-4 px-1.5 text-[9px]">
            {t('Rev {round}', { round: brief.revisionRound })}
          </Badge>
        )}
        {brief.objective && (
          <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground group-open:hidden">
            {brief.objective}
          </span>
        )}
      </summary>
      <div className="mt-2.5 space-y-2 border-t border-border/50 pt-2 text-[11px]">
        {brief.objective && (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{t('Objective')}</div>
            <p className="mt-0.5 whitespace-pre-wrap text-foreground/90">{brief.objective}</p>
          </div>
        )}
        {brief.rationale && (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{t('Rationale')}</div>
            <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{brief.rationale}</p>
          </div>
        )}
        {brief.scope && (brief.scope.allowedPaths?.length || brief.scope.forbiddenPaths?.length || brief.scope.nonGoals?.length) ? (
          <div className="space-y-1">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{t('Scope')}</div>
            {brief.scope.allowedPaths?.length ? (
              <p className="text-muted-foreground">
                <span className="font-medium text-foreground/80">{t('Allowed:')} </span>
                <span className="font-mono text-[10px]">{brief.scope.allowedPaths.join(', ')}</span>
              </p>
            ) : null}
            {brief.scope.forbiddenPaths?.length ? (
              <p className="text-muted-foreground">
                <span className="font-medium text-foreground/80">{t('Forbidden:')} </span>
                <span className="font-mono text-[10px]">{brief.scope.forbiddenPaths.join(', ')}</span>
              </p>
            ) : null}
            {brief.scope.nonGoals?.length ? (
              <p className="text-muted-foreground">
                <span className="font-medium text-foreground/80">{t('Non-goals:')} </span>
                {brief.scope.nonGoals.join('; ')}
              </p>
            ) : null}
          </div>
        ) : null}
        {brief.deliverables?.length ? (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{t('Deliverables')}</div>
            <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-foreground/90">
              {brief.deliverables.map((item, idx) => <li key={idx}>{item}</li>)}
            </ul>
          </div>
        ) : null}
        {brief.acceptanceCriteria?.length ? (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{t('Acceptance Criteria')}</div>
            <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-foreground/90">
              {brief.acceptanceCriteria.map((item, idx) => <li key={idx}>{item}</li>)}
            </ul>
          </div>
        ) : null}
        {brief.context?.relevantFiles?.length ? (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{t('Relevant Files')}</div>
            <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
              {brief.context.relevantFiles.join(', ')}
            </p>
          </div>
        ) : null}
        {brief.context?.establishedFacts?.length ? (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{t('Established Facts')}</div>
            <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-muted-foreground">
              {brief.context.establishedFacts.map((item, idx) => <li key={idx}>{item}</li>)}
            </ul>
          </div>
        ) : null}
        {brief.escalationConditions?.length ? (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{t('Escalation Conditions')}</div>
            <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-muted-foreground">
              {brief.escalationConditions.map((item, idx) => <li key={idx}>{item}</li>)}
            </ul>
          </div>
        ) : null}
      </div>
    </details>
  );
}

function statusBadgeVariant(status?: string | null): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (!status) return 'outline';
  if (status === 'failed' || status === 'blocked' || status === 'rejected') return 'destructive';
  if (status === 'running' || status === 'working' || status === 'completed' || status === 'done') return 'default';
  return 'secondary';
}

function WorkerScopedChat({
  missionId,
  agentId,
  taskId,
}: {
  missionId: string;
  agentId: string | null;
  taskId: string | null;
}) {
  const { t, locale } = useI18n();
  const snapshot = useOrchestrationGraphStore((state) => state.snapshotsByMission[missionId]);
  const hydrateMissionGraph = useOrchestrationGraphStore((state) => state.hydrateMissionGraph);
  const timeline = useMissionStore((state) => state.timeline);
  const storeAgents = useAgentStore((state) => state.agents);
  const workspaces = useWorkspaceStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspaceStore((state) => state.activeWorkspaceId);
  const runtimes = useAccountStore((state) => state.runtimes);

  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [deliveryNotice, setDeliveryNotice] = useState<{ effective: string; reason?: string } | null>(null);
  const [approvalBusy, setApprovalBusy] = useState<string | null>(null);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [selectedAttemptId, setSelectedAttemptId] = useState<string | null>(null);
  const [openArtifact, setOpenArtifact] = useState<SharedToolArtifact | null>(null);
  const [artifactHistory, setArtifactHistory] = useState<SharedToolArtifact[]>([]);
  const artifactLookup = useRef(0);

  useEffect(() => {
    setSelectedAttemptId(null);
  }, [taskId, agentId]);

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);

  const handleLocalFileLink = (path: string, fromDialog = false) => {
    if (!isMarkdownFilePath(path)) return;
    const lookup = ++artifactLookup.current;
    const title = markdownPreviewTitle(path);
    if (fromDialog && openArtifact && !openArtifact.loading) {
      setArtifactHistory((prev) => [...prev, openArtifact]);
    } else if (!fromDialog) {
      setArtifactHistory([]);
    }
    setOpenArtifact({ title, path, loading: true });
    void loadLocalMarkdownPreview({ cwd: activeWorkspace?.path, path })
      .then((doc) => {
        if (artifactLookup.current === lookup) {
          setOpenArtifact({ title: doc.title, path: doc.path, content: doc.content });
        }
      })
      .catch((error: unknown) => {
        if (artifactLookup.current === lookup) {
          setOpenArtifact({
            title,
            path,
            error: error instanceof Error ? error.message : t('Unable to load document.'),
          });
        }
      });
  };
  const requestedTask = taskId ? snapshot?.tasks.find((t) => t.id === taskId) : undefined;
  const graphAgent = snapshot
    ? (requestedTask
        ? findAgentForTask(snapshot.agents, requestedTask.id, requestedTask.assignedAgentId)
          || snapshot.agents.find((a) => a.id === agentId)
        : snapshot.agents.find((a) => a.id === agentId))
    : undefined;
  const storeAgent = storeAgents.find((a) => a.id === (graphAgent?.id || agentId));
  const graphTask = requestedTask || snapshot?.tasks.find((t) => t.id === graphAgent?.taskId);
  const taskAttempts = useMemo(() => {
    const targetAgentId = graphAgent?.id || agentId;
    const targetTaskId = graphTask?.id || taskId;
    return (snapshot?.attempts || [])
      .filter((att) =>
        targetTaskId
          ? att.taskId === targetTaskId
          : Boolean(targetAgentId && att.agentInstanceId === targetAgentId),
      )
      .sort((a, b) => a.attemptNumber - b.attemptNumber);
  }, [snapshot?.attempts, graphAgent?.id, agentId, graphTask?.id, taskId]);
  const latestAttempt = taskAttempts[taskAttempts.length - 1];
  const displayedAttempt =
    (selectedAttemptId ? taskAttempts.find((att) => att.id === selectedAttemptId) : undefined) ||
    latestAttempt;

  const effectiveAgentId = graphAgent?.id || agentId || null;
  const runtimeId =
    displayedAttempt?.routeAdapterId ||
    graphAgent?.runtimeAdapterId ||
    latestAttempt?.routeAdapterId ||
    '';
  const caps = snapshot?.runtimeCapabilities?.[runtimeId]
    || runtimes.find((r) => r.runtimeType === runtimeId)?.adapterCapabilities;
  const agentStatus = graphAgent?.status || storeAgent?.status || 'idle';
  const canLiveSteer = Boolean(caps?.liveSteer && agentStatus === 'running');

  const pendingApprovals = useMemo(() => {
    if (!snapshot?.approvals?.length) return [];
    const targetTaskId = graphTask?.id || taskId;
    return snapshot.approvals.filter(
      (approval) => approval.status === 'pending' && (!targetTaskId || approval.taskId === targetTaskId),
    );
  }, [snapshot?.approvals, graphTask?.id, taskId]);

  const workerTimeline = useMemo(() => {
    const targetAgentId = displayedAttempt?.agentInstanceId || effectiveAgentId;
    const targetTaskId = graphTask?.id || taskId;
    const hasAttemptScopedItems = Boolean(
      displayedAttempt &&
      timeline.some((item) => item.metadata?.attemptId === displayedAttempt.id),
    );
    return timeline.filter((item: TimelineItem) => {
      if (item.eventType?.startsWith('process_')) return false;
      if (hasAttemptScopedItems && displayedAttempt) {
        if (typeof item.metadata?.attemptId === 'string') {
          return item.metadata.attemptId === displayedAttempt.id;
        }
      }
      const metaAgentId = typeof item.metadata?.agentInstanceId === 'string' ? item.metadata.agentInstanceId : undefined;
      const metaTaskId = typeof item.metadata?.taskId === 'string' ? item.metadata.taskId : undefined;
      if (targetAgentId && metaAgentId === targetAgentId) return true;
      if (
        (!selectedAttemptId || !displayedAttempt || displayedAttempt.id === latestAttempt?.id) &&
        targetTaskId &&
        metaTaskId === targetTaskId
      ) {
        return true;
      }
      return false;
    });
  }, [timeline, effectiveAgentId, graphTask?.id, taskId, displayedAttempt, selectedAttemptId, latestAttempt?.id]);

  const coalescedWorkerItems = useMemo(() => {
    type CoalescedWorkerEntry =
      | { kind: 'thought'; id: string; content: string }
      | { kind: 'text'; id: string; content: string }
      | { kind: 'item'; item: TimelineItem };
    const entries: CoalescedWorkerEntry[] = [];
    for (const item of workerTimeline) {
      if (item.eventType === 'agent_thought') {
        const last = entries[entries.length - 1];
        if (last?.kind === 'thought') {
          last.content += item.content;
        } else {
          entries.push({ kind: 'thought', id: item.id, content: item.content });
        }
        continue;
      }
      if (item.eventType === 'text_delta') {
        const last = entries[entries.length - 1];
        if (last?.kind === 'text') {
          last.content += item.content;
        } else {
          entries.push({ kind: 'text', id: item.id, content: item.content });
        }
        continue;
      }
      entries.push({ kind: 'item', item });
    }
    return entries;
  }, [workerTimeline]);

  const workerDirectives = useMemo(() => {
    if (!effectiveAgentId || !snapshot?.directives?.length) return [];
    return snapshot.directives.filter((d) => d.targetAgentId === effectiveAgentId);
  }, [snapshot?.directives, effectiveAgentId]);

  const workerMessages = useMemo(() => {
    if (!effectiveAgentId || !snapshot?.messages?.length) return [];
    const targetIds = new Set<string>([effectiveAgentId]);
    if (displayedAttempt?.agentInstanceId) targetIds.add(displayedAttempt.agentInstanceId);
    return snapshot.messages.filter(
      (msg) => targetIds.has(msg.fromAgentId) || targetIds.has(msg.toAgentId),
    );
  }, [snapshot?.messages, effectiveAgentId, displayedAttempt?.agentInstanceId]);

  const taskBrief = graphTask?.taskBrief || graphTask?.taskBriefJson || null;

  const decideApproval = async (approvalId: string, decision: 'approved' | 'rejected') => {
    setApprovalBusy(approvalId);
    setApprovalError(null);
    try {
      await apiRequest(`/approvals/${encodeURIComponent(approvalId)}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      await hydrateMissionGraph(missionId);
    } catch (cause) {
      setApprovalError(cause instanceof Error ? cause.message : t('Approval decision failed.'));
    } finally {
      setApprovalBusy(null);
    }
  };

  const sendWorkerDirective = async () => {
    const content = draft.trim();
    if (!content || !effectiveAgentId || sending) return;
    setSending(true);
    setSendError(null);
    setDeliveryNotice(null);
    try {
      const response = await apiRequest<{
        deliveredLive?: boolean;
        effectiveDelivery?: 'live_steer' | 'queued_directive';
        reason?: string;
      }>(`/missions/${encodeURIComponent(missionId)}/agents/${encodeURIComponent(effectiveAgentId)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content, delivery: 'steer' }),
      });
      setDraft('');
      setDeliveryNotice({
        effective: response.effectiveDelivery || (response.deliveredLive ? 'live_steer' : 'queued_directive'),
        reason: response.reason,
      });
      await hydrateMissionGraph(missionId);
    } catch (cause) {
      setSendError(cause instanceof Error ? cause.message : t('Failed to send directive to worker.'));
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    void sendWorkerDirective();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Worker metadata bar */}
      {(displayedAttempt || graphTask) && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-border/70 bg-muted/20 px-4 py-2 text-[11px] text-muted-foreground">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 min-w-0">
            {displayedAttempt && (
              <span>
                {t('Attempt #{number}', { number: displayedAttempt.attemptNumber })} ·{' '}
                <span className="capitalize text-foreground/80">{t(displayedAttempt.status)}</span>
              </span>
            )}
            {displayedAttempt?.worktreePath && (
              <span className="flex min-w-0 items-center gap-1 truncate font-mono text-[10px]" title={displayedAttempt.worktreePath}>
                <FolderGit2 className="h-3 w-3 shrink-0" />
                <span className="truncate">{displayedAttempt.worktreePath}</span>
              </span>
            )}
            {displayedAttempt?.routeReasoningLevel && (
              <span>{t('Reasoning:')} <strong className="font-medium text-foreground/80">{t(displayedAttempt.routeReasoningLevel)}</strong></span>
            )}
          </div>
          {taskAttempts.length > 1 && (
            <div className="flex items-center gap-1 shrink-0" role="group" aria-label={t('Switch attempt')}>
              {taskAttempts.map((att) => {
                const active = displayedAttempt?.id === att.id;
                const isFailed = ['failed', 'error', 'cancelled'].includes((att.status || '').toLowerCase());
                return (
                  <button
                    key={att.id}
                    type="button"
                    onClick={() => setSelectedAttemptId(att.id)}
                    title={t('Attempt #{number} ({status})', { number: att.attemptNumber, status: t(att.status) })}
                    className={cn(
                      'rounded border px-1.5 py-0.5 text-[10px] font-medium transition-colors',
                      active
                        ? 'border-primary bg-primary/15 text-primary'
                        : isFailed
                          ? 'border-destructive/40 bg-destructive/5 text-destructive hover:bg-destructive/10'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground',
                    )}
                  >
                    #{att.attemptNumber}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Pending approvals for this worker/task */}
      {pendingApprovals.length > 0 && (
        <div className="shrink-0 space-y-2 border-b border-amber-500/30 bg-amber-500/5 px-4 py-2.5">
          {pendingApprovals.map((approval) => (
            <div key={approval.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <ShieldAlert className="h-4 w-4 shrink-0 text-amber-400" />
                <span className="min-w-0 truncate font-medium text-foreground">
                  {approval.description || t('{type} approval required', { type: approval.type.replace(/_/g, ' ') })}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  disabled={approvalBusy === approval.id}
                  onClick={() => void decideApproval(approval.id, 'approved')}
                >
                  {approvalBusy === approval.id ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <Check className="mr-1 h-3 w-3" />}
                  {t('Approve')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={approvalBusy === approval.id}
                  onClick={() => void decideApproval(approval.id, 'rejected')}
                >
                  <X className="mr-1 h-3 w-3" />
                  {t('Reject')}
                </Button>
              </div>
            </div>
          ))}
          {approvalError && <p role="alert" className="text-xs text-destructive">{approvalError}</p>}
        </div>
      )}

      {/* Worker transcript */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-3 p-4">
          {graphTask?.description && (
            <div className="rounded-xl border border-border/70 bg-card/60 p-3 text-xs">
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t('Task Assignment')}
              </div>
              <p className="font-medium text-foreground">{graphTask.title}</p>
              <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{graphTask.description}</p>
            </div>
          )}

          {taskBrief && <TaskBriefSection brief={taskBrief} />}

          {workerMessages.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                <MessageSquareText className="h-3 w-3" />
                {t('Agent Messages ({count})', { count: workerMessages.length })}
              </div>
              {workerMessages.map((msg) => {
                const fromLabel = formatAgentLabel(msg.fromAgentId, snapshot?.agents || [], t);
                const toLabel = formatAgentLabel(msg.toAgentId, snapshot?.agents || [], t);
                return (
                  <div key={msg.id} className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs">
                    <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {fromLabel} → {toLabel}
                      </span>
                      <div className="flex items-center gap-1.5">
                        {msg.kind && (
                          <Badge variant="outline" className="h-4 px-1.5 text-[9px] capitalize">
                            {t(msg.kind.replace(/_/g, ' '))}
                          </Badge>
                        )}
                        <span>
                          {new Date(msg.createdAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      </div>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-foreground/90">{msg.content}</p>
                  </div>
                );
              })}
            </div>
          )}

          {workerDirectives.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t('Directives')}
              </div>
              {workerDirectives.map((dir) => (
                <div key={dir.id} className="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                    <span className="font-medium text-primary">{t('You → Worker')}</span>
                    <Badge variant="outline" className="h-4 px-1.5 text-[9px] capitalize">{t(dir.status)}</Badge>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-foreground/90">{dir.content}</p>
                </div>
              ))}
            </div>
          )}

          {coalescedWorkerItems.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border/70 px-4 py-10 text-center text-xs text-muted-foreground">
              <Bot className="mb-2 h-7 w-7 opacity-30" />
              <p>
                {effectiveAgentId
                  ? t('No transcript events recorded for this worker yet.')
                  : t('No worker has been assigned to this task yet.')}
              </p>
            </div>
          ) : (
            coalescedWorkerItems.map((entry) => {
              if (entry.kind === 'thought') {
                return (
                  <TurnProcessView
                    key={entry.id}
                    thinking={entry.content}
                    cwd={activeWorkspace?.path}
                  />
                );
              }
              if (entry.kind === 'text') {
                if (!entry.content.trim()) return null;
                return (
                  <div key={entry.id} className="atris-chat-prose rounded-xl border border-border/60 bg-card/70 px-3.5 py-2.5">
                    <MarkdownContent content={entry.content} cwd={activeWorkspace?.path} onLocalFileLink={handleLocalFileLink} />
                  </div>
                );
              }
              const item = entry.item;
              if (item.eventType === 'agent_tool_call' || item.eventType === 'tool_call_started' || item.eventType === 'tool_call_completed') {
                return (
                  <TurnProcessView
                    key={item.id}
                    tools={[{
                      id: item.id,
                      name: String(item.metadata?.toolName || item.eventType || 'tool'),
                      summary: item.content || String(item.metadata?.toolName || 'Tool call'),
                      status: item.eventType === 'tool_call_started' ? 'running' : item.metadata?.failed ? 'failed' : 'completed',
                    }]}
                    cwd={activeWorkspace?.path}
                  />
                );
              }
              if (item.type === 'orchestrator_message') {
                return (
                  <div key={item.id} className="atris-chat-prose rounded-xl border border-border/60 bg-card/70 px-3.5 py-2.5">
                    <MarkdownContent content={item.content} cwd={activeWorkspace?.path} onLocalFileLink={handleLocalFileLink} />
                  </div>
                );
              }
              return (
                <EventCard
                  key={item.id}
                  eventType={item.eventType || 'event'}
                  content={item.content}
                  timestamp={item.timestamp}
                  agentRole={item.agentRole}
                  metadata={item.metadata}
                />
              );
            })
          )}

          {displayedAttempt?.resultSummary && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3 text-xs">
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-emerald-400">
                {t('Attempt #{number} Summary', { number: displayedAttempt.attemptNumber })}
              </div>
              <MarkdownContent content={displayedAttempt.resultSummary} cwd={activeWorkspace?.path} onLocalFileLink={handleLocalFileLink} />
            </div>
          )}

          {displayedAttempt?.error &&
            !['completed', 'done', 'running'].includes((displayedAttempt.status || '').toLowerCase()) &&
            (displayedAttempt.id !== latestAttempt?.id ||
              !['completed', 'done', 'running'].includes((graphTask?.status || '').toLowerCase())) && (
            <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
              <div className="mb-1 flex items-center gap-1.5 font-semibold">
                <AlertCircle className="h-3.5 w-3.5" />
                {t('Attempt #{number} Error', { number: displayedAttempt.attemptNumber })}
              </div>
              <p className="whitespace-pre-wrap">{displayedAttempt.error}</p>
            </div>
          )}
        </div>
      </ScrollArea>

      <ArtifactPreviewDialog
        artifact={openArtifact}
        cwd={activeWorkspace?.path}
        onClose={() => {
          artifactLookup.current += 1;
          setArtifactHistory([]);
          setOpenArtifact(null);
        }}
        onLocalFileLink={(path) => handleLocalFileLink(path, true)}
        canGoBack={artifactHistory.length > 0}
        onBack={() => {
          artifactLookup.current += 1;
          setArtifactHistory((prev) => {
            const next = [...prev];
            const previous = next.pop() ?? null;
            setOpenArtifact(previous);
            return next;
          });
        }}
      />

      {/* Direct Worker Steering Composer */}
      <div className="shrink-0 border-t border-border bg-background p-3">
        <div className="rounded-xl border border-input bg-card p-2.5 shadow-sm focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-ring/15">
          <textarea
            aria-label={t('Send directive to worker')}
            rows={2}
            disabled={!effectiveAgentId || sending}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setSendError(null);
            }}
            onKeyDown={handleKeyDown}
            placeholder={
              !effectiveAgentId
                ? t('Waiting for a worker to be assigned…')
                : canLiveSteer
                  ? t('Steer this active worker mid-turn…')
                  : t('Queue a directive for this worker…')
            }
            className="block w-full resize-none bg-transparent text-xs leading-5 outline-none placeholder:text-muted-foreground disabled:opacity-60"
          />
          <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/60 pt-2">
            <div className="flex items-center gap-1.5">
              {canLiveSteer ? (
                <Badge variant="secondary" className="gap-1 bg-amber-500/15 text-[10px] text-amber-700 dark:text-amber-400">
                  <Zap className="h-2.5 w-2.5" />
                  {t('Live Steer')}
                </Badge>
              ) : (
                <Badge variant="outline" className="gap-1 text-[10px] text-muted-foreground">
                  <Clock3 className="h-2.5 w-2.5" />
                  {t('Queue Directive')}
                </Badge>
              )}
              {runtimeId && (
                <span className="text-[10px] text-muted-foreground">{runtimeId}</span>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              className="h-7 gap-1.5 px-2.5 text-xs"
              disabled={!effectiveAgentId || sending || !draft.trim()}
              onClick={() => void sendWorkerDirective()}
            >
              {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              {t('Send')}
            </Button>
          </div>
        </div>
        {sendError && <p role="alert" className="mt-1.5 text-xs text-destructive">{sendError}</p>}
        {deliveryNotice && (
          <p role="status" className="mt-1.5 text-[11px] text-muted-foreground">
            {t('Delivered as')} <strong>{deliveryNotice.effective === 'live_steer' ? t('Live Steer') : t('Queued Directive')}</strong>
            {deliveryNotice.reason ? ` · ${deliveryNotice.reason}` : ''}
          </p>
        )}
      </div>
    </div>
  );
}

export function ScopedChatInspector({
  missionId,
  activeSubTab: controlledSubTab,
  onSubTabChange,
}: {
  missionId?: string | null;
  activeSubTab?: ScopedInspectorSubTab;
  onSubTabChange?: (tab: ScopedInspectorSubTab) => void;
}) {
  const { t } = useI18n();
  const [internalSubTab, setInternalSubTab] = useState<ScopedInspectorSubTab>('chat');
  const activeSubTab = controlledSubTab ?? internalSubTab;
  const setSubTab = onSubTabChange ?? setInternalSubTab;

  const selectedNodeId = useOrchestrationGraphStore((state) => state.selectedNodeId);
  const selectedAgentId = useOrchestrationGraphStore((state) => state.selectedAgentId);
  const selectNode = useOrchestrationGraphStore((state) => state.selectNode);
  const snapshot = useOrchestrationGraphStore((state) => (missionId ? state.snapshotsByMission[missionId] : undefined));
  const missions = useMissionStore((state) => state.missions);
  const storeAgents = useAgentStore((state) => state.agents);

  const mission = missions.find((m) => m.id === missionId);
  const isWorkerScoped = Boolean(missionId && (selectedNodeId || selectedAgentId));

  const selectedTask = isWorkerScoped
    ? snapshot?.tasks.find((t) => t.id === selectedNodeId)
    : undefined;
  const selectedGraphAgent = isWorkerScoped && snapshot
    ? (selectedTask
        ? findAgentForTask(snapshot.agents, selectedTask.id, selectedTask.assignedAgentId)
          || snapshot.agents.find((a) => a.id === selectedAgentId)
        : snapshot.agents.find((a) => a.id === selectedAgentId))
    : undefined;
  const selectedStoreAgent = isWorkerScoped
    ? storeAgents.find((a) => a.id === (selectedGraphAgent?.id || selectedAgentId))
    : undefined;

  const selectedLatestAttempt = isWorkerScoped && snapshot
    ? snapshot.attempts
        .filter(
          (att) =>
            (selectedTask && att.taskId === selectedTask.id) ||
            (selectedGraphAgent && att.agentInstanceId === selectedGraphAgent.id),
        )
        .sort((a, b) => b.attemptNumber - a.attemptNumber)[0]
    : undefined;

  const workerDisplayName = selectedGraphAgent?.displayName
    || selectedStoreAgent?.displayName
    || selectedTask?.title
    || (selectedGraphAgent?.role ? t('{role} worker', { role: selectedGraphAgent.role }) : t('Worker'));
  const workerRuntime = asRuntimeType(
    selectedLatestAttempt?.routeAdapterId || selectedGraphAgent?.runtimeAdapterId,
  );
  const workerStatus = selectedGraphAgent?.status || selectedStoreAgent?.status || selectedTask?.status;
  const workerModel = (selectedLatestAttempt?.routeAdapterId || selectedGraphAgent?.runtimeAdapterId) === 'external_mcp'
    ? 'External MCP'
    : selectedLatestAttempt?.routeRuntimeModelId
      || selectedLatestAttempt?.routeModelCatalogId
      || selectedGraphAgent?.modelProfileId
      || selectedStoreAgent?.model
      || selectedTask?.routePreference?.modelDisplayName;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-border bg-card/60 shadow-sm">
      {/* Header scope bar */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/80 px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {isWorkerScoped ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => selectNode(null, null)}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                {t('Back to Orchestrator')}
              </Button>
              <span className="h-4 w-px bg-border" />
              {workerRuntime ? (
                <RuntimeBrandIcon runtimeId={workerRuntime} className="h-3.5 w-3.5 shrink-0 text-foreground" />
              ) : (
                <Bot className="h-3.5 w-3.5 shrink-0 text-primary" />
              )}
              <span className="min-w-0 truncate text-xs font-semibold text-foreground" title={workerDisplayName}>
                {workerDisplayName}
              </span>
              {selectedGraphAgent?.sandboxTier && (
                <Badge variant="outline" className="h-5 px-1.5 text-[10px] capitalize">
                  {selectedGraphAgent.sandboxTier}
                </Badge>
              )}
              {workerModel && (
                <Badge variant="secondary" className="hidden h-5 max-w-[140px] truncate px-1.5 text-[10px] sm:inline-flex">
                  {workerModel === 'External MCP' ? t('External MCP') : workerModel}
                </Badge>
              )}
              {workerStatus && (
                <Badge variant={statusBadgeVariant(workerStatus)} className="h-5 px-1.5 text-[10px] capitalize">
                  {t(workerStatus)}
                </Badge>
              )}
            </>
          ) : (
            <>
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
                <Sparkles className="h-3.5 w-3.5" />
              </div>
              <span className="truncate text-xs font-semibold text-foreground">
                {mission ? mission.title : t('Orchestrator (Mission)')}
              </span>
              {mission?.status && (
                <Badge variant={statusBadgeVariant(mission.status)} className="h-5 px-1.5 text-[10px] capitalize">
                  {t(mission.status.replace(/_/g, ' '))}
                </Badge>
              )}
            </>
          )}
        </div>

        <WorkerInbox />
        {/* Sub-tabs */}
        <nav aria-label={t('Inspector sections')} className="flex items-center gap-0.5 rounded-lg border border-border/70 bg-muted/30 p-0.5">
          {([
            { id: 'chat', label: 'Chat', icon: MessageSquare },
            { id: 'diff', label: 'Diff & Review', icon: FileCode2 },
            { id: 'artifacts', label: 'Artifacts & Checks', icon: Package },
            { id: 'console', label: 'Console', icon: Terminal },
          ] as const).map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-current={activeSubTab === tab.id ? 'page' : undefined}
              onClick={() => setSubTab(tab.id)}
              className={cn(
                'flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
                activeSubTab === tab.id
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <tab.icon className="h-3 w-3 shrink-0" />
              <span className="hidden xl:inline">{t(tab.label)}</span>
              <span className="xl:hidden">
                {tab.id === 'diff' ? t('Diff') : tab.id === 'artifacts' ? t('Checks') : t(tab.label)}
              </span>
            </button>
          ))}
        </nav>
      </header>

      {/* Body */}
      {activeSubTab === 'chat' ? (
        isWorkerScoped && missionId ? (
          <WorkerScopedChat
            missionId={missionId}
            agentId={selectedGraphAgent?.id || selectedAgentId}
            taskId={selectedNodeId}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <CoordinatorChat>
            {snapshot?.decisions && snapshot.decisions.length > 0 && (
              <SupervisorDecisionFeed decisions={snapshot.decisions} />
            )}
            <ChatTimeline />
            {missionId && <ChatChangeSummary endpoint={`/missions/${encodeURIComponent(missionId)}/changes`} maxWidthClass="atris-chat-composer-column" />}
            <ChatComposer />
            </CoordinatorChat>
          </div>
        )
      ) : activeSubTab === 'diff' ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <ChangesTab />
        </div>
      ) : activeSubTab === 'artifacts' ? (
        <div className="grid min-h-0 flex-1 grid-rows-2 divide-y divide-border overflow-hidden">
          <div className="min-h-0 overflow-hidden">
            <ArtifactsTab />
          </div>
          <div className="min-h-0 overflow-hidden">
            <ChecksTab />
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <LiveProcesses />
        </div>
      )}
    </div>
  );
}

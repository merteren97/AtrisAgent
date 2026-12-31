import { ManualWorkerQuestions } from './worker-questions';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  formatCleanModelDisplayName,
  formatRuntimeCliLabel,
  type RuntimeType,
} from '@atris-agent-code/domain';
import {
  AlertCircle,
  Archive,
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  ChevronRight,
  Loader2,
  MessageSquareText,
  Send,
  Square,
  Trash2,
  Users,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { RuntimeBrandIcon } from '@/components/runtime/runtime-brand-icon';
import { apiRequest, fetchSubagentMessages, fetchSwarmBoard } from '@/lib/api-client';
import { useI18n } from '@/stores/language-store';
import type {
  ManualChatSnapshot,
  ManualSwarmBoardMessage,
  ManualSwarmMember,
  ManualSwarmSubagent,
  ManualSwarmSummary,
} from '@/stores/manual-store';
import { ManualChatContent } from './manual-chat-content';
import { groupManualMessagesIntoTurns } from './manual-turn-grouping';

export interface SwarmInspectorTarget {
  conversationId: string;
  label: string;
}

export type SwarmInspectorTab = 'overview' | 'board' | 'transcript';

const KNOWN_RUNTIMES = new Set<string>([
  'codex',
  'claude_code',
  'antigravity',
  'opencode',
  'openai_compatible',
]);

function asRuntimeType(value?: string): RuntimeType | null {
  return value && KNOWN_RUNTIMES.has(value) ? (value as RuntimeType) : null;
}

function isManagedWorker(member?: ManualSwarmMember): boolean {
  if (!member || member.role === 'coordinator' || member.authority === 'observed') return false;
  return Boolean(member.accessMode || member.origin === 'managed');
}

function isComplete(member: ManualSwarmMember) {
  return !(member.failed || member.outcome === 'failed') && (member.outcome === 'completed' || !!member.completedSignaled);
}

function MemberStatusBadge({ member }: { member: ManualSwarmMember }) {
  const { t } = useI18n();
  if (member.failed || member.outcome === 'failed') {
    return (
      <Badge
        variant="outline"
        title={member.error || t('Worker failed')}
        className="border-destructive/40 bg-destructive/10 text-[10px] text-destructive"
      >
        <AlertCircle className="mr-1 h-2.5 w-2.5" />
        {t('Failed')}
      </Badge>
    );
  }
  if (!isComplete(member) && (member.state === 'working' || member.outcome === 'running')) {
    return (
      <Badge variant="outline" className="border-primary/40 bg-primary/10 text-[10px] text-primary">
        <Loader2 className="mr-1 h-2.5 w-2.5 animate-spin motion-reduce:animate-none" />
        {t('Working')}
      </Badge>
    );
  }
  if (member.outcome === 'completed' || member.completedSignaled) {
    return (
      <Badge
        variant="outline"
        title={member.cleanedUp ? t('Completed & cleaned up') : undefined}
        className="border-success/35 bg-success/10 text-[10px] text-success"
      >
        <Check className="mr-1 h-2.5 w-2.5" />
        {t('Done')}
      </Badge>
    );
  }
  if (member.outcome === 'ended') {
    return (
      <Badge variant="outline" className="text-[10px] text-muted-foreground">
        {t('Ended')}
      </Badge>
    );
  }
  if (member.state === 'stopped' || member.outcome === 'stopped') {
    return (
      <Badge variant="outline" className="text-[10px] text-muted-foreground">
        {t('Stopped')}
      </Badge>
    );
  }
  if (member.state === 'killed' || member.outcome === 'killed') {
    return (
      <Badge variant="outline" className="text-[10px] text-muted-foreground">
        {t('Killed')}
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="border-warning/35 bg-warning/10 text-[10px] text-warning">
      {t('Waiting')}
    </Badge>
  );
}

function SubagentStatusBadge({ sub }: { sub: ManualSwarmSubagent }) {
  const { t } = useI18n();
  if (sub.outcome === 'failed') {
    return (
      <Badge
        variant="outline"
        className="border-destructive/40 bg-destructive/10 text-[10px] text-destructive"
      >
        <AlertCircle className="mr-1 h-2.5 w-2.5" />
        {t('Failed')}
      </Badge>
    );
  }
  if (sub.outcome === 'completed') {
    return (
      <Badge
        variant="outline"
        title={sub.cleanedUp ? t('Completed & cleaned up') : undefined}
        className="border-success/35 bg-success/10 text-[10px] text-success"
      >
        <Check className="mr-1 h-2.5 w-2.5" />
        {t('Done')}
      </Badge>
    );
  }
  if (sub.outcome === 'running' || sub.state === 'alive') {
    return (
      <Badge variant="outline" className="border-primary/40 bg-primary/10 text-[10px] text-primary">
        <Loader2 className="mr-1 h-2.5 w-2.5 animate-spin motion-reduce:animate-none" />
        {sub.outcome === 'running' ? t('Working') : t('Alive')}
      </Badge>
    );
  }
  if (sub.outcome === 'ended') {
    return (
      <Badge variant="outline" className="text-[10px] text-muted-foreground">
        {t('Ended')}
      </Badge>
    );
  }
  if (sub.outcome === 'killed') {
    return (
      <Badge variant="outline" className="text-[10px] text-muted-foreground">
        {t('Killed')}
      </Badge>
    );
  }
  if (sub.outcome === 'stopped' || sub.state === 'stopped') {
    return (
      <Badge variant="outline" className="text-[10px] text-muted-foreground">
        {t('Stopped')}
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="text-[10px] text-muted-foreground">
      {t('Unknown')}
    </Badge>
  );
}

function formatBoardText(text: string) {
  const parts = text.split(/(@[a-z0-9_-]+)/gi);
  return parts.map((part, idx) =>
    part.startsWith('@') ? (
      <span key={idx} className="rounded bg-primary/15 px-1 font-medium text-primary">
        {part}
      </span>
    ) : (
      part
    ),
  );
}

export function ManualSwarmInspector({
  open,
  onOpenChange,
  agentId,
  apiBase,
  observed,
  cwd,
  swarm,
  onRefreshSnapshot,
  tab,
  onTabChange,
  transcriptStack,
  onSelectTranscript,
  onPushTranscript,
  onPopTranscript,
  onJumpTranscriptStack,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentId: string;
  apiBase?: string;
  observed?: Map<string,ManualChatSnapshot>;
  cwd: string;
  swarm: ManualSwarmSummary;
  onRefreshSnapshot?: () => void;
  tab: SwarmInspectorTab;
  onTabChange: (tab: SwarmInspectorTab) => void;
  transcriptStack: SwarmInspectorTarget[];
  onSelectTranscript: (target: SwarmInspectorTarget) => void;
  onPushTranscript: (target: SwarmInspectorTarget) => void;
  onPopTranscript: () => void;
  onJumpTranscriptStack: (index: number) => void;
}) {
  const { t } = useI18n();
  const [boardMessages, setBoardMessages] = useState<ManualSwarmBoardMessage[]>([]);
  const [boardHasMore, setBoardHasMore] = useState(false);
  const [boardOldestSeq, setBoardOldestSeq] = useState<number | undefined>();
  const [boardLoading, setBoardLoading] = useState(false);
  const [boardError, setBoardError] = useState<string | null>(null);

  const [transcriptSnapshot, setTranscriptSnapshot] = useState<ManualChatSnapshot | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [followUpDraft, setFollowUpDraft] = useState('');
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [followUpError, setFollowUpError] = useState<string | null>(null);
  const [followUpStatus, setFollowUpStatus] = useState<string | null>(null);
  const [stoppingWorker, setStoppingWorker] = useState(false);
  const [stopWorkerError, setStopWorkerError] = useState<string | null>(null);
  const [cleaningUp, setCleaningUp] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const lastRevisionRef = useRef<string | undefined>(undefined);
  const anchorRef = useRef<string | undefined>(undefined);

  const activeTarget = transcriptStack[transcriptStack.length - 1];
  const activeMember = activeTarget
    ? swarm.members.find(
        (m) => m.conversationId === activeTarget.conversationId || (!m.conversationId && m.name === activeTarget.label),
      )
    : undefined;
  const activeSubagent = activeTarget
    ? swarm.subagents.find((s) => s.conversationId === activeTarget.conversationId)
    : undefined;
  const workerFinished = activeMember
    ? isComplete(activeMember) || activeMember.failed || activeMember.state === 'stopped' || activeMember.state === 'killed'
      || (!!activeMember.outcome && ['failed', 'ended', 'stopped', 'killed'].includes(activeMember.outcome))
    : activeSubagent?.state === 'stopped' || (!!activeSubagent?.outcome && ['completed', 'failed', 'ended', 'stopped', 'killed'].includes(activeSubagent.outcome));
  const captured = activeTarget && observed?.get(activeTarget.conversationId);
  const activeIsManaged = !captured && isManagedWorker(activeMember);
  const activeRuntime = asRuntimeType(activeMember?.runtimeType || activeSubagent?.runtimeType);
  const activeOrigin = activeMember?.origin || activeSubagent?.origin;
  const activeCleanModel = formatCleanModelDisplayName(
    activeMember?.modelDisplayName || activeMember?.model || activeSubagent?.modelDisplayName || activeSubagent?.model,
    activeMember?.reasoningLevel || activeSubagent?.reasoningLevel,
  );
  const groupedTranscriptTurns = useMemo(
    () => groupManualMessagesIntoTurns(transcriptSnapshot?.messages || []),
    [transcriptSnapshot?.messages],
  );
  const transcriptConversationTools = useMemo(
    () => (transcriptSnapshot?.messages || []).flatMap((m) => m.tools || []),
    [transcriptSnapshot?.messages],
  );

  const loadBoard = useCallback(async (beforeSeq?: number) => {
    setBoardLoading(true);
    setBoardError(null);
    try {
      const response = await fetchSwarmBoard(agentId, beforeSeq, 50, apiBase);
      setBoardMessages((prev) => {
        if (beforeSeq === undefined) return response.messages;
        const seen = new Set(response.messages.map((m) => m.id ?? String(m.seq)));
        return [...response.messages, ...prev.filter((m) => !seen.has(m.id ?? String(m.seq)))];
      });
      setBoardHasMore(response.hasMore);
      setBoardOldestSeq(response.oldestSeq);
    } catch (error) {
      setBoardError(error instanceof Error ? error.message : String(error));
    } finally {
      setBoardLoading(false);
    }
  }, [agentId,apiBase]);

  useEffect(() => {
    if (!open || tab !== 'board') return;
    void loadBoard();
  }, [open, tab, swarm.latestBoardSeq, swarm.totalBoardCount, loadBoard]);

  useEffect(() => {
    lastRevisionRef.current = undefined;
    anchorRef.current = undefined;
    setTranscriptSnapshot(null);
    setTranscriptError(null);
    setFollowUpDraft('');
    setFollowUpError(null);
    setFollowUpStatus(null);
    setStopWorkerError(null);
    if (!open || tab !== 'transcript' || !activeTarget) return;
    if (captured) {
      setTranscriptSnapshot(captured);
      setTranscriptLoading(false);
      return;
    }

    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let disposed = false;

    const poll = async () => {
      if (disposed || abort.signal.aborted) return;
      if (!lastRevisionRef.current) setTranscriptLoading(true);
      try {
        const result = await fetchSubagentMessages(agentId, activeTarget.conversationId, { base:apiBase,
          anchor: anchorRef.current,
          known: lastRevisionRef.current,
          signal: abort.signal,
        });
        if (disposed || abort.signal.aborted) return;
        if (result.messages !== undefined) {
          lastRevisionRef.current = result.revision;
          setTranscriptSnapshot(result);
        }
        setTranscriptError(null);
      } catch (error) {
        if (!disposed && !abort.signal.aborted) {
          setTranscriptError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (!disposed) {
          setTranscriptLoading(false);
          timer = setTimeout(() => void poll(), 1_500);
        }
      }
    };

    void poll();
    return () => {
      disposed = true;
      abort.abort();
      clearTimeout(timer);
    };
  }, [open, tab, agentId, apiBase, activeTarget?.conversationId, captured]);

  const loadOlderTranscript = async () => {
    if (!activeTarget || !transcriptSnapshot?.hasOlder) return;
    const anchor = transcriptSnapshot.messages[0]?.id;
    if (!anchor) return;
    setTranscriptLoading(true);
    try {
      const result = await fetchSubagentMessages(agentId, activeTarget.conversationId, { base:apiBase,
        anchor,
        older: true,
      });
      if (result.messages !== undefined) {
        anchorRef.current = result.messages[0]?.id ?? anchor;
        lastRevisionRef.current = result.revision;
        setTranscriptSnapshot(result);
      }
    } catch (error) {
      setTranscriptError(error instanceof Error ? error.message : String(error));
    } finally {
      setTranscriptLoading(false);
    }
  };

  const refreshTranscriptNow = useCallback(async () => {
    if (!activeTarget) return;
    try {
      const result = await fetchSubagentMessages(agentId, activeTarget.conversationId, { base:apiBase,
        anchor: anchorRef.current,
      });
      if (result.messages !== undefined) {
        lastRevisionRef.current = result.revision;
        setTranscriptSnapshot(result);
      }
    } catch {
      // Polling loop will surface persistent errors.
    }
  }, [agentId, apiBase, activeTarget]);

  const handleStopActiveWorker = async (archive=false) => {
    if (!activeTarget || stoppingWorker) return;
    setStoppingWorker(true);
    setStopWorkerError(null);
    try {
      await apiRequest(
        `${apiBase ?? `/manual/agents/${encodeURIComponent(agentId)}`}/subagents/${encodeURIComponent(activeTarget.conversationId)}/stop`,
        { method: 'POST', body: JSON.stringify({archive}) },
      );
      if(archive) { onTabChange('overview'); return; }
      await refreshTranscriptNow();
    } catch (error) {
      setStopWorkerError(error instanceof Error ? error.message : String(error));
    } finally {
      setStoppingWorker(false);
    }
  };

  const handleSendFollowUp = async () => {
    const content = followUpDraft.trim();
    if (!activeTarget || !content || sendingFollowUp) return;
    setSendingFollowUp(true);
    setFollowUpError(null);
    setFollowUpStatus(null);
    try {
      const res = await apiRequest<{ mode?: string }>(
        `${apiBase ?? `/manual/agents/${encodeURIComponent(agentId)}`}/subagents/${encodeURIComponent(activeTarget.conversationId)}/messages`,
        { method: 'POST', body: JSON.stringify({ content }) },
      );
      setFollowUpDraft('');
      setFollowUpStatus(
        res.mode === 'live_steer'
          ? t('Delivered as live steer')
          : res.mode === 'queued_follow_up'
            ? t('Queued behind active turn')
            : t('Follow-up turn started'),
      );
      await refreshTranscriptNow();
    } catch (error) {
      setFollowUpError(error instanceof Error ? error.message : String(error));
    } finally {
      setSendingFollowUp(false);
    }
  };

  const handleFollowUpKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    void handleSendFollowUp();
  };

  const resolveThreadMember = (memberName: string, threadOrigin?: 'native' | 'managed') => {
    const candidates = swarm.members.filter((m) => m.name === memberName);
    if (candidates.length <= 1) return candidates[0];
    if (threadOrigin === 'managed') {
      return candidates.find((m) => m.origin === 'managed') || candidates[0];
    }
    return candidates.find((m) => m.origin !== 'managed') || candidates[0];
  };
  const threadedMemberKeys = new Set<string>();
  for (const thread of swarm.threads || []) {
    for (const memberName of thread.tasks) {
      const resolved = resolveThreadMember(memberName, thread.origin);
      if (resolved) threadedMemberKeys.add(resolved.conversationId || `${resolved.origin || 'native'}:${resolved.name}`);
    }
  }
  const ungroupedMembers = swarm.members.filter(
    (m) => !threadedMemberKeys.has(m.conversationId || `${m.origin || 'native'}:${m.name}`),
  );
  const workers = ungroupedMembers.filter(member => member.role !== 'coordinator');
  const standaloneSubagents = swarm.subagents.filter(
    (s) => !swarm.members.some((m) => m.conversationId === s.conversationId),
  );
  const inactiveWorkerCount = swarm.members.filter(
    (m) => m.role !== 'coordinator' && (isComplete(m) || m.failed || m.outcome === 'failed' || (m.state !== 'working' && m.outcome !== 'running')),
  ).length + standaloneSubagents.filter(
    (s) => s.outcome !== 'running' && (Boolean(s.outcome) || s.state !== 'alive'),
  ).length;

  useEffect(() => {
    setCleanupError(null);
  }, [agentId, open]);

  const handleCleanupInactive = async () => {
    if (!agentId || apiBase || cleaningUp || inactiveWorkerCount === 0) return;
    setCleaningUp(true);
    setCleanupError(null);
    try {
      await apiRequest(
        `/manual/agents/${encodeURIComponent(agentId)}/subagents/cleanup`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      onRefreshSnapshot?.();
    } catch (error) {
      setCleanupError(error instanceof Error ? error.message : t('Could not clean up inactive subagents.'));
    } finally {
      setCleaningUp(false);
    }
  };
  const showBoardTab = swarm.totalBoardCount > 0 || swarm.members.some(m=>!observed?.has(m.conversationId));
  const effectiveTab: SwarmInspectorTab = !showBoardTab && tab === 'board' ? 'overview' : tab;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`flex max-h-[86dvh] w-[min(1024px,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none ${effectiveTab === 'transcript' ? 'h-[min(86dvh,68rem)]' : ''}`}>
        <DialogHeader className="shrink-0 border-b border-border px-6 py-4">
          <DialogTitle className="flex items-center gap-2 pr-8 text-base">
            <Users className="h-4 w-4 text-primary" />
            <span className="truncate">{swarm.title || swarm.goal?.title || t('Swarm & Subagents')}</span>
          </DialogTitle>
          {swarm.goal?.line && (
            <DialogDescription className="truncate text-xs">{swarm.goal.line}</DialogDescription>
          )}
        </DialogHeader>

        {open && !apiBase && <ManualWorkerQuestions key={agentId} agentId={agentId}/>}
        <Tabs
          value={effectiveTab}
          onValueChange={(value) => onTabChange(value as SwarmInspectorTab)}
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-0 overflow-hidden"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-6 py-2">
            <TabsList className="max-w-full max-sm:flex max-sm:flex-1 max-sm:[&>button]:flex-1 max-sm:[&>button]:px-1 max-sm:[&>button]:text-xs sm:[&>button]:flex-none">
              <TabsTrigger value="overview"><span className="hidden sm:inline">{t('Overview & Roster')}</span><span className="sm:hidden">{t('Team')}</span></TabsTrigger>
              {showBoardTab && (
                <TabsTrigger value="board" className="tabular-nums">
                  <span className="hidden sm:inline">{t('Board Feed ({count})', { count: swarm.totalBoardCount })}</span><span className="sm:hidden">{t('Board')}</span>
                </TabsTrigger>
              )}
              <TabsTrigger value="transcript" className="min-w-0 max-w-[40vw] sm:!flex-initial" disabled={!activeTarget}><span className="sm:hidden">{t('Worker')}</span><span className="hidden truncate sm:inline">
                {activeTarget ? t('Worker: {label}', { label: activeTarget.label }) : t('Worker Transcript')}</span>
              </TabsTrigger>
            </TabsList>
            {agentId && !apiBase && inactiveWorkerCount > 0 && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                disabled={cleaningUp}
                title={t('Clear inactive')}
                aria-label={t('Clear inactive')}
                onClick={() => void handleCleanupInactive()}
                className="h-7 w-7 shrink-0 rounded-lg border border-rose-500/20 bg-rose-500/[0.07] text-rose-600 transition-colors hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300"
              >
                {cleaningUp ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
              </Button>
            )}
          </div>

          <TabsContent value="overview" className="min-h-0 flex-auto overflow-y-auto overscroll-contain px-6 py-4">
              <div className="space-y-5">
                {cleanupError && (
                  <p role="alert" className="text-xs text-destructive">
                    {cleanupError}
                  </p>
                )}
                {swarm.threads && swarm.threads.length > 0 && (
                  <div className="space-y-3">
                    <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                      {t('Workstreams')}
                    </h3>
                    <div className="grid gap-3 md:grid-cols-2">
                      {swarm.threads.map((thread) => {
                        const isManagedThread = thread.origin === 'managed';
                        return (
                        <div key={thread.id} className="rounded-xl border border-border/80 bg-card/70 p-3.5">
                          <div className="flex min-w-0 items-center justify-between gap-2">
                            <div className="truncate text-sm font-medium text-foreground">
                              {isManagedThread ? t(thread.title) : thread.title}
                            </div>
                            {isManagedThread && (
                              <Badge variant="outline" className="shrink-0 border-primary/30 bg-primary/10 text-[10px] text-primary">
                                {t('Cross-CLI')}
                              </Badge>
                            )}
                          </div>
                          {thread.goal && (
                            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                              {isManagedThread ? t(thread.goal) : thread.goal}
                            </p>
                          )}
                          <div className="mt-3 space-y-2">
                            {thread.tasks.map((memberName) => {
                              const member = resolveThreadMember(memberName, thread.origin);
                              if (!member) return null;
                              const memberRuntime = asRuntimeType(member.runtimeType);
                              const memberCli = memberRuntime ? formatRuntimeCliLabel(memberRuntime) : undefined;
                              const memberModel = formatCleanModelDisplayName(
                                member.modelDisplayName || member.model,
                                member.reasoningLevel,
                              );
                              const isManagedMember = isManagedThread || member.origin === 'managed';
                              return (
                                <div
                                  key={member.conversationId || member.name}
                                  className="flex items-start justify-between gap-2 rounded-lg border border-border/60 bg-muted/25 px-2.5 py-2 text-xs"
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                      {memberRuntime && (
                                        <RuntimeBrandIcon
                                          runtimeId={memberRuntime}
                                          title={memberCli}
                                          className="h-3.5 w-3.5 shrink-0 text-primary"
                                        />
                                      )}
                                      <span className="truncate font-medium text-foreground">{member.name}</span>
                                      {isManagedMember && (
                                        <Badge variant="outline" className="border-primary/25 bg-primary/10 px-1 py-0 text-[9px] text-primary">
                                          {t('Cross-CLI')}
                                        </Badge>
                                      )}
                                      {memberCli && (
                                        <span className="shrink-0 text-[10px] text-foreground/80">{memberCli}</span>
                                      )}
                                      {memberModel && (
                                        <span className="max-w-[160px] truncate text-[10px] text-muted-foreground">
                                          {memberModel}
                                        </span>
                                      )}
                                      {isManagedMember && member.accessMode && (
                                        <Badge variant="outline" className="px-1 py-0 text-[9px] text-muted-foreground">
                                          {member.accessMode}
                                        </Badge>
                                      )}
                                    </div>
                                    {member.task && (
                                      <div
                                        title={member.task}
                                        className={isManagedMember
                                          ? 'mt-1 line-clamp-2 break-words text-[11px] leading-snug text-muted-foreground'
                                          : 'mt-0.5 truncate text-[11px] text-muted-foreground'}
                                      >
                                        {member.task}
                                      </div>
                                    )}
                                  </div>
                                  <div className="flex shrink-0 items-center gap-2">
                                    <MemberStatusBadge member={member} />
                                    {member.role !== 'coordinator' && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="ghost"
                                        className="h-6 px-2 text-[11px]"
                                        onClick={() => onSelectTranscript({ conversationId: member.conversationId, label: member.name })}
                                      >
                                        {t('Inspect')}
                                        <ArrowRight className="ml-1 h-3 w-3" />
                                      </Button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {ungroupedMembers.length > 0 && (
                  <section className="space-y-3" aria-label={t('Members')}>
                    {ungroupedMembers.filter(member => member.role === 'coordinator').map(member => (
                      <div key={member.conversationId || member.name} className="flex min-w-0 items-center gap-3 border-b border-border/70 pb-3 text-xs">
                        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                          {member.runtimeType ? <RuntimeBrandIcon runtimeId={member.runtimeType} className="size-4" /> : <Bot className="size-4" />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-semibold">{t('Coordinator')}{member.name.toLowerCase() !== 'coordinator' && ' · ' + member.name}</p>
                          <p className="truncate text-muted-foreground">{[member.runtimeType && formatRuntimeCliLabel(member.runtimeType), formatCleanModelDisplayName(member.modelDisplayName || member.model, member.reasoningLevel)].filter(Boolean).join(' · ')}</p>
                        </div>
                        <MemberStatusBadge member={member} />
                      </div>
                    ))}
                    {workers.length > 0 && <>
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        <h3 className="font-medium">{t('Members')} · {workers.length}</h3>
                        <span className="tabular-nums">{t('Done')} {workers.filter(isComplete).length}/{workers.length}</span>
                      </div>
                      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,21rem),1fr))] gap-2">
                        {workers.map(member => {
                          const runtime = asRuntimeType(member.runtimeType);
                          const model = formatCleanModelDisplayName(member.modelDisplayName || member.model, member.reasoningLevel);
                          const detail = member.error || member.statusMessage || member.task;
                          return (
                            <button type="button" key={member.conversationId || member.name}
                              className="group flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card px-3 py-3 text-left text-xs transition-colors hover:border-primary/40 hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              onClick={() => onSelectTranscript({ conversationId: member.conversationId, label: member.name })}>
                              <span className="flex w-full min-w-0 items-center gap-2">
                                {runtime ? <RuntimeBrandIcon runtimeId={runtime} className="size-4 shrink-0 text-primary" /> : <Bot className="size-4 shrink-0" />}
                                <span className="min-w-0 flex-1 truncate font-semibold">{member.name}</span>
                                <MemberStatusBadge member={member} />
                                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" />
                                <span className="sr-only">{t('Inspect')}</span>
                              </span>
                              <span className="block w-full truncate text-muted-foreground">{[runtime && formatRuntimeCliLabel(runtime), model].filter(Boolean).join(' · ')}</span>
                              {detail && <span title={detail} className={member.failed || member.error ? 'line-clamp-2 break-all text-destructive' : 'line-clamp-2 break-words text-muted-foreground'}>{detail}</span>}
                              <span className="mt-auto text-[11px] text-muted-foreground">{[member.origin === 'managed' ? t('Cross-CLI') : member.origin === 'native' ? t('Native') : '', member.accessMode || (member.workspaceMode !== 'inherit' && member.workspaceMode)].filter(Boolean).join(' · ')}</span>
                            </button>
                          );
                        })}
                      </div>
                    </>}
                  </section>
                )}

                {standaloneSubagents.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                      {t('Subagents')}
                    </h3>
                    <div className="space-y-2">
                      {standaloneSubagents.map((sub) => {
                        const subRuntime = asRuntimeType(sub.runtimeType);
                        const subCli = subRuntime ? formatRuntimeCliLabel(subRuntime) : undefined;
                        const subModel = formatCleanModelDisplayName(
                          sub.modelDisplayName || sub.model,
                          sub.reasoningLevel,
                        );
                        const originLabel =
                          sub.origin === 'native'
                            ? t('Native')
                            : sub.origin === 'managed'
                              ? t('Cross-CLI')
                              : undefined;
                        return (
                        <div
                          key={sub.conversationId}
                          className="flex items-start justify-between gap-3 rounded-xl border border-border/70 bg-card/70 px-3.5 py-2.5 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              {subRuntime ? (
                                <RuntimeBrandIcon
                                  runtimeId={subRuntime}
                                  title={subCli}
                                  className="h-3.5 w-3.5 shrink-0 text-primary"
                                />
                              ) : (
                                <Bot className="h-3.5 w-3.5 shrink-0 text-primary" />
                              )}
                              <span className="min-w-0 truncate font-medium text-foreground">{sub.role}</span>
                              {sub.origin==='managed' && sub.authority==='observed' && <Badge variant="outline">{t('Archived')}</Badge>}
                              {subCli && (
                                <Badge variant="outline" className="text-[10px]">{subCli}</Badge>
                              )}
                              {sub.typeName && (!subCli || sub.typeName.toLowerCase() !== subCli.toLowerCase()) && (
                                <Badge variant="outline" className="text-[10px]">{sub.typeName}</Badge>
                              )}
                              {subModel && (
                                <span className="max-w-[200px] truncate text-[11px] text-muted-foreground">{subModel}</span>
                              )}
                              {originLabel && (
                                <Badge variant="outline" className="text-[10px] text-muted-foreground">{originLabel}</Badge>
                              )}
                            </div>
                            {sub.task && (
                              <div title={sub.task} className="mt-1 line-clamp-2 break-words text-[11px] leading-snug text-muted-foreground">
                                {sub.task}
                              </div>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <SubagentStatusBadge sub={sub} />
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 shrink-0 px-2.5 text-xs"
                              onClick={() => onSelectTranscript({ conversationId: sub.conversationId, label: sub.role })}
                            >
                              {t('Inspect')}
                              <ArrowRight className="ml-1 h-3 w-3" />
                            </Button>
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
          </TabsContent>

          {showBoardTab && (
            <TabsContent value="board" className="min-h-[320px] flex-1 overflow-y-auto px-6 py-4">
              <div className="space-y-3">
                {boardHasMore && (
                  <div className="flex justify-center">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={boardLoading}
                      onClick={() => void loadBoard(boardOldestSeq)}
                    >
                      {boardLoading ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin motion-reduce:animate-none" /> : null}
                      {t('Load older messages')}
                    </Button>
                  </div>
                )}
                {boardError && (
                  <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    {boardError}
                  </p>
                )}
                {!boardMessages.length && !boardLoading && !boardError && (
                  <div className="flex flex-col items-center justify-center py-12 text-xs text-muted-foreground">
                    <MessageSquareText className="mb-2 h-6 w-6 opacity-60" />
                    {t('No board messages recorded yet.')}
                  </div>
                )}
                {boardMessages.map((msg) => {
                  const isDone = /\[done\]/i.test(msg.text);
                  return (
                    <div key={msg.id ?? msg.seq} className="rounded-xl border border-border/70 bg-card/70 p-3.5 text-xs">
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">#{msg.seq}</span>
                          <span className="font-semibold text-foreground">{msg.agent}</span>
                          {msg.kind && (
                            <Badge variant="outline" className="text-[10px]">{msg.kind}</Badge>
                          )}
                          {isDone && (
                            <Badge variant="outline" className="border-success/35 bg-success/10 text-[10px] text-success">
                              {t('done')}
                            </Badge>
                          )}
                        </div>
                        {msg.time && (
                          <span className="text-[10px] text-muted-foreground">{msg.time}</span>
                        )}
                      </div>
                      <div className="whitespace-pre-wrap break-words leading-relaxed text-foreground/90">
                        {formatBoardText(msg.text)}
                      </div>
                    </div>
                  );
                })}
              </div>
            </TabsContent>
          )}

          <TabsContent value="transcript" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {activeTarget && (
              <>
                <div className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-muted/20 px-6 py-2 text-xs">
                  {transcriptStack.length > 1 && (
                    <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={onPopTranscript}>
                      <ArrowLeft className="mr-1 h-3 w-3" />
                      {t('Back')}
                    </Button>
                  )}
                  <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
                    {transcriptStack.map((item, idx) => (
                      <div key={`${item.conversationId}:${idx}`} className="flex shrink-0 items-center gap-1">
                        {idx > 0 && <ChevronRight className="h-3 w-3 text-muted-foreground" />}
                        <button
                          type="button"
                          onClick={() => onJumpTranscriptStack(idx)}
                          className={`truncate rounded px-1.5 py-0.5 ${
                            idx === transcriptStack.length - 1
                              ? 'font-medium text-foreground'
                              : 'text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          {item.label}
                        </button>
                      </div>
                    ))}
                  </div>
                  {transcriptLoading && (
                    <Loader2 className="ml-auto h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none text-muted-foreground" />
                  )}
                </div>

                {/* Worker Header */}
                {(activeMember || activeSubagent) && (
                  <div className="shrink-0 border-b border-border/60 bg-card/60 px-6 py-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        {activeRuntime ? (
                          <RuntimeBrandIcon
                            runtimeId={activeRuntime}
                            title={formatRuntimeCliLabel(activeRuntime)}
                            className="h-3.5 w-3.5 shrink-0 text-primary"
                          />
                        ) : (
                          <Bot className="h-3.5 w-3.5 shrink-0 text-primary" />
                        )}
                        {activeRuntime && (
                          <span className="font-medium text-foreground">
                            {formatRuntimeCliLabel(activeRuntime)}
                          </span>
                        )}
                        {activeCleanModel && (
                          <Badge variant="secondary" className="max-w-[220px] truncate text-[10px]">
                            {activeCleanModel}
                          </Badge>
                        )}
                        {activeOrigin && (
                          <Badge variant="outline" className="text-[10px] text-muted-foreground">
                            {activeOrigin === 'native' ? t('Native') : t('Cross-CLI')}
                          </Badge>
                        )}
                        {activeMember?.accessMode && (
                          <Badge variant="outline" className="text-[10px]">
                            {activeMember.accessMode}
                          </Badge>
                        )}
                        {activeMember ? (
                          <MemberStatusBadge member={activeMember} />
                        ) : activeSubagent ? (
                          <SubagentStatusBadge sub={activeSubagent} />
                        ) : null}
                      </div>

                      {activeIsManaged && activeMember?.origin==='managed' && activeMember.state!=='working' && (
                        <Button type="button" size="sm" variant="outline" disabled={stoppingWorker}
                          onClick={()=>void handleStopActiveWorker(true)} className="h-7 gap-1 px-2 text-xs">
                          <Archive className="size-3"/>{t('Archive')}
                        </Button>
                      )}
                      {activeIsManaged && activeMember?.state === 'working' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={stoppingWorker}
                          onClick={() => void handleStopActiveWorker()}
                          className="h-7 gap-1 border-destructive/40 px-2.5 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                        >
                          {stoppingWorker ? (
                            <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                          ) : (
                            <Square className="h-3 w-3 fill-current" />
                          )}
                          {t('Stop')}
                        </Button>
                      )}
                    </div>
                    {(activeMember?.error || activeMember?.statusMessage || stopWorkerError) && (
                      <p
                        className={`mt-1 truncate text-[11px] ${
                          activeMember?.failed || stopWorkerError ? 'text-destructive' : 'text-muted-foreground'
                        }`}
                        title={stopWorkerError || activeMember?.error || activeMember?.statusMessage}
                      >
                        {stopWorkerError || (activeMember?.failed && activeMember?.error ? activeMember.error : activeMember?.statusMessage)}
                      </p>
                    )}
                  </div>
                )}

                <div key={activeTarget.conversationId} tabIndex={0} role="region" aria-label={t('Worker Transcript')}
                  className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring sm:px-6 [overflow-wrap:anywhere]">
                  <div className="mx-auto max-w-3xl space-y-4">
                    {transcriptError && (
                      <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                        {transcriptError}
                      </p>
                    )}
                    {transcriptSnapshot?.hasOlder && (
                      <div className="flex justify-center">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={transcriptLoading}
                          onClick={() => void loadOlderTranscript()}
                        >
                          {t('Load older messages')}
                        </Button>
                      </div>
                    )}
                    {!transcriptSnapshot?.messages.length && !transcriptLoading && !transcriptError && (
                      <p className="py-12 text-center text-xs text-muted-foreground">
                        {t('No transcript messages available for this worker yet.')}
                      </p>
                    )}
                    {groupedTranscriptTurns.map((turn, index) => {
                      const prevTurn = index > 0 ? groupedTranscriptTurns[index - 1] : undefined;
                      const prevRole = prevTurn ? (prevTurn.kind === 'message' ? prevTurn.message.role : 'assistant') : undefined;
                      const currentRole = turn.kind === 'message' ? turn.message.role : 'assistant';
                      const showAuthor = index === 0 || prevRole !== currentRole;

                      if (turn.kind === 'message') {
                        const message = turn.message;
                        return (
                          <article
                            key={`${activeTarget.conversationId}:${turn.key}`}
                            className={
                              message.role === 'user'
                                ? 'ml-auto max-w-[90%] rounded-xl bg-secondary px-4 py-3'
                                : `min-w-0${showAuthor ? '' : ' !mt-2'}`
                            }
                          >
                            {showAuthor && (
                              <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                                {message.role === 'user' ? t('Prompt / System') : (message.toolName || t('Tool'))}
                              </p>
                            )}
                            <ManualChatContent
                              text={message.text}
                              agentId={agentId}
                              cwd={cwd}
                              user={message.role === 'user'}
                              thinking={message.thinking}
                              thinkingTokens={message.thinkingTokens}
                              tools={message.tools}
                              conversationTools={transcriptConversationTools}
                              swarm={swarm}
                              readOnly
                              onOpenSubagent={(childConvId, label) =>
                                onPushTranscript({ conversationId: childConvId, label: label || t('Subagent') })
                              }
                            />
                          </article>
                        );
                      }

                      return (
                        <article
                          key={`${activeTarget.conversationId}:${turn.key}`}
                          className={`min-w-0${showAuthor ? '' : ' !mt-2'}`}
                        >
                          {showAuthor && (
                            <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                              {activeTarget.label}
                            </p>
                          )}
                          <div className={turn.failed ? 'rounded-xl border border-destructive/35 bg-destructive/5 px-3.5 py-2.5' : undefined}>
                            <ManualChatContent
                              text={turn.text}
                              agentId={agentId}
                              cwd={cwd}
                              user={false}
                              settled={index < groupedTranscriptTurns.length - 1 || workerFinished || turn.failed}
                              processSteps={turn.processSteps}
                              allTools={turn.allTools}
                              conversationTools={transcriptConversationTools}
                              swarm={swarm}
                              readOnly
                              onOpenSubagent={(childConvId, label) =>
                                onPushTranscript({ conversationId: childConvId, label: label || t('Subagent') })
                              }
                            />
                            {turn.failed && !turn.text.trim() && (
                              <p className="text-xs text-destructive">{t('Failed')}</p>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </div>

                {activeIsManaged && (
                  <div className="shrink-0 border-t border-border bg-background/95 px-6 py-3">
                    <div className="mx-auto max-w-3xl">
                      <div className="rounded-xl border border-input bg-card p-2 shadow-sm focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-ring/15">
                        <textarea
                          aria-label={t('Send follow-up or steer {label}', { label: activeTarget.label })}
                          rows={2}
                          disabled={sendingFollowUp || activeMember?.state === 'killed'}
                          value={followUpDraft}
                          onChange={(event) => {
                            setFollowUpDraft(event.target.value);
                            setFollowUpError(null);
                          }}
                          onKeyDown={handleFollowUpKeyDown}
                          placeholder={
                            activeMember?.state === 'killed'
                              ? t('This worker was stopped/killed. Spawn a new worker to continue.')
                              : activeMember?.state === 'working'
                                ? t('Steer {label} mid-turn or queue a follow-up…', { label: activeTarget.label })
                                : t('Send a follow-up message to {label}…', { label: activeTarget.label })
                          }
                          className="block w-full resize-none bg-transparent text-xs leading-5 outline-none placeholder:text-muted-foreground disabled:opacity-60"
                        />
                        <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-border/60 pt-1.5">
                          <span className="text-[10px] text-muted-foreground">
                            {followUpStatus || (activeMember?.state === 'working' ? t('Worker active · live steer or queued follow-up') : t('Starts a follow-up turn'))}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            className="h-7 gap-1.5 px-2.5 text-xs"
                            disabled={
                              sendingFollowUp ||
                              activeMember?.state === 'killed' ||
                              !followUpDraft.trim()
                            }
                            onClick={() => void handleSendFollowUp()}
                          >
                            {sendingFollowUp ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Send className="h-3.5 w-3.5" />
                            )}
                            {t('Send')}
                          </Button>
                        </div>
                      </div>
                      {followUpError && (
                        <p role="alert" className="mt-1.5 text-xs text-destructive">
                          {followUpError}
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

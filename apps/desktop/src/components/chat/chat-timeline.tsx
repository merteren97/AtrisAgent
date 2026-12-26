import { useEffect, useMemo, useRef, useState, type CSSProperties, type UIEvent } from 'react';
import type { RuntimeType, WorkerOutcome } from '@atris-agent-code/domain';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Button } from '@/components/ui/button';
import { MessageCard } from './message-card';
import { EventCard } from './event-card';
import { ActivityGroup } from './activity-group';
import { ThinkingStrip } from './thinking-strip';
import { ToolCallRow, toolCallStatus, toolName } from './tool-call-row';
import { useOrchestratorPreferences } from '@/stores/orchestrator-preferences-store';
import { useMissionStore, type TimelineItem } from '@/stores/mission-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useAgentStore } from '@/stores/agent-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useOrchestrationGraphStore } from '@/stores/orchestration-graph-store';
import { ManualSwarmPanel } from '@/components/manual/manual-swarm-panel';
import type { ManualSwarmMember, ManualSwarmSummary } from '@/stores/manual-store';
import { isMarkdownFilePath, loadLocalMarkdownPreview, markdownPreviewTitle } from '@/lib/markdown-file-preview';
import { DEFAULT_TIMELINE_WINDOW, growTimelineWindow, tailWindowByTurns } from '@/lib/timeline-window';
import { ArrowDown, Sparkles, Loader2, Check, AlertCircle, Search, Wrench, Ban, MessageSquarePlus, FolderGit2 } from 'lucide-react';
import { OrchestratorQuestions } from '@/components/orchestrator/orchestrator-questions';
import { OrchestratorWorkCard } from '@/components/orchestrator/orchestrator-work-card';
import { useAccountStore } from '@/stores/account-store';
import { useI18n } from '@/stores/language-store';
import { ChatContextControl } from '@/components/shared/ChatContextControl';
import { TurnProcessView, type TurnProcessStep } from '@/components/shared/TurnProcessView';
import { ArtifactPreviewDialog, type SharedToolArtifact, type SharedToolItem } from '@/components/shared/ArtifactPreviewDialog';

const COMPACT_EVENT_TYPES = new Set([
  'task_created',
  'task_assigned',
  'task_claimed',
  'agent_spawned',
  'agent_started',
  'agent_progressed',
  'agent_thought',
  'agent_context_attached',
  'agent_context_compacted',
  'agent_message_read',
  'agent_tool_call',
  'agent_error',
  'text_delta',
  'tool_call_started',
  'tool_call_completed',
  'tool_call_failed',
]);
const TOOL_CALL_EVENT_TYPES = new Set(['agent_tool_call', 'tool_call_started', 'tool_call_completed', 'tool_call_failed']);
const BOTTOM_THRESHOLD = 32;
const TIMELINE_ROW_STYLE: CSSProperties = { contentVisibility: 'auto', containIntrinsicSize: 'auto 120px' };

const KNOWN_RUNTIMES = new Set<string>([
  'codex',
  'claude_code',
  'antigravity',
  'opencode',
  'openai_compatible',
]);

function asRuntimeType(value?: string | null): RuntimeType | undefined {
  return value && KNOWN_RUNTIMES.has(value) ? (value as RuntimeType) : undefined;
}

function isNearBottom(viewport: HTMLElement): boolean {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= BOTTOM_THRESHOLD;
}

type RenderEntry =
  | { kind: 'item'; item: TimelineItem }
  | { kind: 'activity'; items: TimelineItem[] }
  | { kind: 'tool'; item: TimelineItem }
  | { kind: 'thinking'; item: TimelineItem };

function metadataString(item: TimelineItem, key: string): string | undefined {
  const value = item.metadata?.[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function extractTurnProcessProps(item: TimelineItem): {
  thinking?: string;
  thinkingTokens?: number;
  tools?: SharedToolItem[];
} {
  const meta = item.metadata;
  if (!meta) return {};
  const thinking = typeof meta.thinking === 'string' && meta.thinking.trim() ? meta.thinking : undefined;
  const thinkingTokens = typeof meta.thinkingTokens === 'number' && Number.isFinite(meta.thinkingTokens)
    ? meta.thinkingTokens
    : undefined;
  const tools: SharedToolItem[] = [];
  if (Array.isArray(meta.tools)) {
    meta.tools.forEach((raw, toolIndex) => {
      if (raw && typeof raw === 'object') {
        const record = raw as Record<string, unknown>;
        tools.push({
          id: String(record.id || `${item.id}-tool-${toolIndex}`),
          name: String(record.name || 'tool'),
          summary: String(record.summary || record.name || 'Tool call'),
          detail: typeof record.detail === 'string' ? record.detail : undefined,
          output: typeof record.output === 'string' ? record.output : undefined,
          status: record.status === 'running' || record.status === 'failed' ? record.status : 'completed',
          artifact: record.artifact && typeof record.artifact === 'object'
            ? (record.artifact as SharedToolArtifact)
            : undefined,
          subagent: record.subagent && typeof record.subagent === 'object'
            ? (record.subagent as SharedToolItem['subagent'])
            : undefined,
        });
      }
    });
  }
  if (Array.isArray(meta.artifacts)) {
    meta.artifacts.forEach((raw, artifactIndex) => {
      if (raw && typeof raw === 'object') {
        const record = raw as Record<string, unknown>;
        tools.push({
          id: String(record.id || `${item.id}-artifact-${artifactIndex}`),
          name: 'artifact',
          summary: String(record.title || record.name || 'Artifact'),
          status: 'completed',
          artifact: {
            title: String(record.title || record.name || 'Artifact'),
            summary: typeof record.summary === 'string' ? record.summary : undefined,
            path: typeof record.path === 'string' ? record.path : undefined,
            content: typeof record.content === 'string' ? record.content : undefined,
          },
        });
      }
    });
  }
  return { thinking, thinkingTokens, tools: tools.length ? tools : undefined };
}

function streamIdentity(item: TimelineItem): string {
  return metadataString(item, 'agentInstanceId') || item.agentRole || 'orchestrator';
}

function joinStreamText(previous: string, next: string): string {
  return previous + next;
}

function isDuplicateTerminalDiagnostic(items: TimelineItem[], index: number): boolean {
  const item = items[index];
  if (item.eventType !== 'agent_error') return false;

  const taskId = metadataString(item, 'taskId');
  const error = metadataString(item, 'error');
  if (!taskId || !error) return false;

  // RuntimeHost may attach an agent-level diagnostic while propagating the same
  // task_failed event. Keep that diagnostic in the Activity inspector for deep
  // telemetry, but show one authoritative failure in the conversational timeline.
  const limit = Math.min(items.length, index + 4);
  for (let i = index + 1; i < limit; i++) {
    const candidate = items[i];
    if (
      candidate.eventType === 'task_failed'
      && metadataString(candidate, 'taskId') === taskId
      && metadataString(candidate, 'error') === error
    ) {
      return true;
    }
  }
  return false;
}

export function prepareTimeline(items: TimelineItem[], showLiveThinking: boolean): RenderEntry[] {
  const conversationalItems = items.filter((_, index) => !isDuplicateTerminalDiagnostic(items, index));
  const coalesced: TimelineItem[] = [];
  let latestThinking: TimelineItem | undefined;
  for (let i = conversationalItems.length - 1; i >= 0; i--) {
    const candidate = conversationalItems[i];
    if (candidate.type === 'user_message') break;
    if (candidate.eventType === 'agent_thought' && candidate.content.trim()) {
      latestThinking = candidate;
      break;
    }
  }

  let promptIndex = conversationalItems.length - 1;
  while (promptIndex >= 0 && conversationalItems[promptIndex].type !== 'user_message') promptIndex--;
  for (const [index, item] of conversationalItems.entries()) {
    if (item.eventType === 'agent_thought' && showLiveThinking && index > promptIndex) continue;
    const previous = coalesced[coalesced.length - 1];
    const canMerge = item.type === 'orchestrator_message'
      && previous?.type === 'orchestrator_message'
      && streamIdentity(previous) === streamIdentity(item)
      && previous.eventType === 'text_delta'
      && item.eventType === 'text_delta';

    if (canMerge) {
      coalesced[coalesced.length - 1] = {
        ...previous,
        content: joinStreamText(previous.content, item.content),
        timestamp: item.timestamp || previous.timestamp,
        metadata: { ...previous.metadata, ...item.metadata, coalescedEventCount: Number(previous.metadata?.coalescedEventCount || 1) + 1 },
      };
    } else {
      coalesced.push(item);
    }
  }

  const result: RenderEntry[] = [];
  let activity: TimelineItem[] = [];

  const flush = () => {
    if (activity.length === 0) return;
    result.push({ kind: 'activity', items: activity });
    activity = [];
  };

  for (const item of coalesced) {
    const isCompact = item.type === 'event' && COMPACT_EVENT_TYPES.has(item.eventType || '');
    if (!isCompact) {
      flush();
      result.push({ kind: 'item', item });
      continue;
    }

    if (TOOL_CALL_EVENT_TYPES.has(item.eventType || '')) {
      flush();
      result.push({ kind: 'tool', item });
      continue;
    }

    activity.push(item);
  }
  flush();
  if (showLiveThinking && latestThinking) result.push({ kind: 'thinking', item: latestThinking });
  return result;
}

// Keep previous turns in the transcript and project only the current prompt into the fixed panel.
export function splitLatestActivity(entries: RenderEntry[]) {
  let start = entries.length;
  while (start > 0) {
    const previous = entries[start - 1];
    if (previous.kind === 'item' && previous.item.type === 'user_message') break;
    start--;
  }
  const prompt = entries[start - 1];
  const key = prompt?.kind === 'item' ? prompt.item.id : 'initial';
  const history = entries.slice(0, start);
  const steps: TurnProcessStep[] = [];
  const actions = new Map<string, TimelineItem>();
  const tools = new Map<string, SharedToolItem>();
  for (const entry of entries.slice(start)) {
    if (entry.kind === 'tool') {
      const item = entry.item;
      const callId = metadataString(item,'toolCallId') || metadataString(item,'callId');
      const id = callId ? JSON.stringify([streamIdentity(item),metadataString(item,'attemptId'),callId]) : item.id;
      const previous = actions.get(id);
      const state = toolCallStatus(item);
      const merged = previous ? {...item, metadata:{...previous.metadata,...item.metadata,
        status:state === 'unknown' && item.eventType === 'tool_call_completed' ? 'completed' : state}} : item;
      const status = state === 'failure' ? 'failed' : state === 'running' ? 'running' : 'completed';
      const name = toolName(merged);
      actions.set(id, merged);
      tools.set(id, {id, name, summary:name, status});
    } else if (entry.kind === 'activity') {
      const other = entry.items.filter(item => {
        if (item.eventType !== 'agent_thought' || !item.content.trim()) return true;
        steps.push({id:item.id,thinking:item.content});
        return false;
      });
      if (other.length) history.push({kind:'activity',items:other});
    } else if (entry.kind === 'thinking') {
      steps.push({id:entry.item.id,thinking:entry.item.content});
    } else if (entry.kind === 'item' && entry.item.type === 'orchestrator_message') {
      const {thinking,thinkingTokens,tools:embedded} = extractTurnProcessProps(entry.item);
      if (thinking) steps.push({id:entry.item.id,thinking,thinkingTokens});
      for (const tool of embedded ?? []) if (!tool.artifact) tools.set(tool.id,tool);
      history.push(entry);
    } else history.push(entry);
  }
  if (tools.size) steps.push({id:'calls',tools:[...tools.values()]});
  return {key,history,steps,actions,start};
}

export function ChatTimeline() {
  const { t } = useI18n();
  const modelsReady = useAccountStore(state => state.serviceOnline && state.discoveredModels.some(model => model.available && (!model.suitableRoles.length || model.suitableRoles.some(role => role.toLowerCase() === 'orchestrator'))));
  const timeline = useMissionStore((state) => state.timeline);
  const missions = useMissionStore((state) => state.missions);
  const activeMissionId = useMissionStore((state) => state.activeMissionId);
  const activeTasks = useMissionStore((state) => state.activeTasks);
  const loading = useMissionStore((state) => state.loading);
  const missionStateLoading = useMissionStore((state) => state.missionStateLoading);
  const missionStateError = useMissionStore((state) => state.missionStateError);
  const fetchMissionState = useMissionStore((state) => state.fetchMissionState);
  const transportStatus = useMissionStore((state) => state.transportStatus);
  const transportError = useMissionStore((state) => state.transportError);
  const detailMode = useSettingsStore((state) => state.timelineDetailMode);
  const setComposerInput = useMissionStore((state) => state.setComposerInput);
  const workspaces = useWorkspaceStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspaceStore((state) => state.activeWorkspaceId);
  const agents = useAgentStore((state) => state.agents);
  const viewportRef = useRef<HTMLDivElement>(null);
  const shouldFollowRef = useRef(true);
  const [isDetached, setIsDetached] = useState(false);
  const [visibleEntryCount, setVisibleEntryCount] = useState(DEFAULT_TIMELINE_WINDOW);
  const [openArtifact, setOpenArtifact] = useState<SharedToolArtifact | null>(null);
  const [artifactHistory, setArtifactHistory] = useState<SharedToolArtifact[]>([]);
  const artifactLookup = useRef(0);
  const snapshot = useOrchestrationGraphStore((state) => (activeMissionId ? state.snapshotsByMission[activeMissionId] : undefined));

  const activeMission = missions.find((mission) => mission.id === activeMissionId);
  const activeWorkspace = workspaces.find((workspace) => workspace.id === activeWorkspaceId);
  const missionCancelled = activeMission?.status === 'cancelled';
  const missionAgents = useMemo(
    () => activeMissionId ? agents.filter((agent) => agent.missionId === activeMissionId) : [],
    [activeMissionId, agents],
  );
  const orchestratorSwarm = useMemo<ManualSwarmSummary | null>(() => {
    if (!activeMissionId) return null;
    const workerAgents = missionAgents.filter((agent) => agent.role.toLowerCase() !== 'orchestrator');
    if (workerAgents.length === 0) return null;
    const members: ManualSwarmMember[] = workerAgents.map((agent) => {
      const graphAgent = snapshot?.agents.find((item) => item.id === agent.id);
      const task = snapshot?.tasks.find((item) => item.id === (graphAgent?.taskId || agent.taskId) || item.assignedAgentId === agent.id)
        || activeTasks.find((item) => item.id === agent.taskId);
      const latestAttempt = snapshot?.attempts
        .filter((att) => att.agentInstanceId === agent.id || (task && att.taskId === task.id))
        .sort((a, b) => b.attemptNumber - a.attemptNumber)[0];
      const status = graphAgent?.status || agent.status;
      const isWorking = status === 'running' && !missionCancelled;
      const isFailed = status === 'failed';
      const isCompleted = status === 'completed' || status === 'done';
      const outcome: WorkerOutcome = isWorking
        ? 'running'
        : isFailed
          ? 'failed'
          : isCompleted
            ? 'completed'
            : status === 'cancelled'
              ? 'ended'
              : 'stopped';
      const modelValue = latestAttempt?.routeRuntimeModelId
        || latestAttempt?.routeModelCatalogId
        || graphAgent?.modelCatalogId
        || graphAgent?.modelProfileId
        || agent.model;
      const accessMode = graphAgent?.accessMode === 'read-only' || graphAgent?.accessMode === 'workspace-write'
        ? graphAgent.accessMode
        : undefined;
      return {
        name: graphAgent?.displayName || agent.displayName || agent.role || agent.id,
        conversationId: agent.id,
        role: 'worker',
        runtimeType: asRuntimeType(latestAttempt?.routeAdapterId || graphAgent?.runtimeAdapterId),
        modelDisplayName: modelValue || undefined,
        model: modelValue || undefined,
        reasoningLevel: latestAttempt?.routeReasoningLevel || graphAgent?.reasoningLevel || undefined,
        origin: 'managed',
        authority: 'observed',
        state: isWorking ? 'working' : isCompleted ? 'waiting' : 'stopped',
        ...(isFailed ? { failed: true } : {}),
        ...(isCompleted ? { completedSignaled: true } : {}),
        outcome,
        accessMode,
        statusMessage: graphAgent?.statusMessage || agent.statusMessage || undefined,
        task: task?.title || undefined,
      };
    });
    return {
      title: activeMission?.title,
      members,
      subagents: [],
      totalBoardCount: 0,
      latestBoardSeq: 0,
    };
  }, [activeMission?.title, activeMissionId, activeTasks, missionAgents, missionCancelled, snapshot]);

  const handleOpenArtifact = (artifact: SharedToolArtifact | null) => {
    artifactLookup.current += 1;
    setArtifactHistory([]);
    setOpenArtifact(artifact);
  };

  const handleArtifactFileLink = (path: string) => {
    if (!isMarkdownFilePath(path)) return;
    const lookup = ++artifactLookup.current;
    const title = markdownPreviewTitle(path);
    if (openArtifact && !openArtifact.loading) {
      setArtifactHistory((prev) => [...prev, openArtifact]);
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
  const runningAgents = missionCancelled ? 0 : missionAgents.filter((agent) => agent.status === 'running').length;
  const completedTasks = activeTasks.filter((task) => task.status === 'completed' || task.status === 'done').length;
  const liveMission = Boolean(activeMission && !['completed', 'failed', 'cancelled'].includes(activeMission.status));
  const visibleTimeline = useMemo(() => timeline.filter((item) => {
    if (item.eventType?.startsWith('process_')) return false;
    if (detailMode === 'telemetry') return true;
    if (item.type !== 'event') return true;
    const type = item.eventType || '';
    const important = type.includes('approval') || type.includes('failed') || type.includes('error') || type.includes('blocked') || type.startsWith('turn_')
      || ['mission_started', 'plan_generated', 'plan_revised', 'mission_completed', 'verification_finding', 'verification_completed', 'review_completed', 'revision_requested'].includes(type);
    if (detailMode === 'summary') return important;
    return type !== 'agent_message_read' && type !== 'agent_context_compacted';
  }), [detailMode, timeline]);
  const renderTimeline = useMemo(() => prepareTimeline(visibleTimeline, liveMission && detailMode !== 'summary'), [detailMode, liveMission, visibleTimeline]);
  const activity = useMemo(() => splitLatestActivity(renderTimeline), [renderTimeline]);
  const {draft,setDraft}=useOrchestratorPreferences();
  const contextEntries=useMemo(()=>[
    ...visibleTimeline.filter(item=>item.type!=='event'||item.eventType==='agent_error')
      .map(item=>({role:item.type,content:item.content})),
    ...activity.steps.map(step=>({role:'activity',thinking:step.thinking,tools:step.tools})),
  ],[visibleTimeline,activity]);
  const isAuxiliaryTimelineEntry = (entry: RenderEntry) => entry.kind !== 'item';
  const timelineWindow = useMemo(
    () => tailWindowByTurns(activity.history, visibleEntryCount, isAuxiliaryTimelineEntry),
    [activity, visibleEntryCount],
  );

  useEffect(() => {
    shouldFollowRef.current = true;
    setIsDetached(false);
    setVisibleEntryCount(DEFAULT_TIMELINE_WINDOW);
  }, [activeMissionId]);

  useEffect(() => setVisibleEntryCount(DEFAULT_TIMELINE_WINDOW), [detailMode]);

  const handleViewportScroll = (event: UIEvent<HTMLDivElement>) => {
    const shouldFollow = isNearBottom(event.currentTarget);
    shouldFollowRef.current = shouldFollow;
    setIsDetached(!shouldFollow);
  };

  useEffect(() => {
    const frameId = requestAnimationFrame(() => {
      const viewport = viewportRef.current;
      if (!viewport) return;

      if (shouldFollowRef.current) {
        viewport.scrollTop = viewport.scrollHeight;
      } else if (isNearBottom(viewport)) {
        shouldFollowRef.current = true;
        setIsDetached(false);
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [renderTimeline]);

  const jumpToLatest = () => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    shouldFollowRef.current = true;
    setIsDetached(false);
    viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'auto' });
  };

  const handleSuggestion = (text: string) => setComposerInput(text);

  const loadOlder = () => {
    const viewport = viewportRef.current;
    const previousHeight = viewport?.scrollHeight || 0;
    shouldFollowRef.current = false;
    setVisibleEntryCount((current) => growTimelineWindow(current, activity.history.length));
    requestAnimationFrame(() => {
      if (viewport) viewport.scrollTop += viewport.scrollHeight - previousHeight;
    });
  };

  const emptyState = activeMission ? (
    <div className="flex min-h-[420px] items-center justify-center px-4 py-12">
      <div className="w-full max-w-lg rounded-2xl border border-border bg-card/50 p-6 shadow-sm">
        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-primary/20 bg-primary/10">
            {activeMission.status === 'cancelled'
              ? <Ban className="h-4 w-4 text-muted-foreground" />
              : ['failed', 'blocked'].includes(activeMission.status)
                ? <AlertCircle className="h-4 w-4 text-destructive" />
                : missionStateError
                  ? <AlertCircle className="h-4 w-4 text-destructive" />
                : activeMission.status === 'completed'
                  ? <Check className="h-4 w-4 text-emerald-400" />
                  : <Loader2 className="h-4 w-4 animate-spin text-primary" />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">{t('Mission')}</div>
            <h2 className="mt-1 line-clamp-2 text-lg font-semibold tracking-tight">{activeMission.title}</h2>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
              {missionStateError
                ? missionStateError
                : loading || missionStateLoading
                ? t('Restoring the mission timeline and agent sessions…')
                : missionCancelled
                  ? t('This mission was cancelled. Completed work and recorded agent activity remain available, but unfinished work is no longer active.')
                  : runningAgents > 0
                    ? runningAgents === 1
                      ? t('{count} agent actively working. Their delegated sessions remain available in the workspace tree.', { count: runningAgents })
                      : t('{count} agents actively working. Their delegated sessions remain available in the workspace tree.', { count: runningAgents })
                    : missionAgents.length > 0
                      ? missionAgents.length === 1
                        ? t('{count} agent session restored for this mission.', { count: missionAgents.length })
                        : t('{count} agent sessions restored for this mission.', { count: missionAgents.length })
                      : t('Preparing the orchestrator and mission context…')}
            </p>
          </div>
        </div>
        {missionStateError && (
          <Button type="button" size="sm" variant="outline" className="mt-4" onClick={() => void fetchMissionState(activeMission.id)}>
            {t('Retry mission state')}
          </Button>
        )}
        <div className="mt-5 flex flex-wrap gap-2">
          <div className="min-w-[100px] flex-1 rounded-lg border border-border bg-background/60 px-3 py-2">
            <div className="text-[9px] uppercase tracking-wider text-muted-foreground">{t('Agents')}</div>
            <div className="mt-1 text-sm font-semibold">{missionAgents.length}</div>
          </div>
          <div className="min-w-[100px] flex-1 rounded-lg border border-border bg-background/60 px-3 py-2">
            <div className="text-[9px] uppercase tracking-wider text-muted-foreground">{t('Active')}</div>
            <div className="mt-1 text-sm font-semibold">{runningAgents}</div>
          </div>
          <div className="min-w-[100px] flex-1 rounded-lg border border-border bg-background/60 px-3 py-2">
            <div className="text-[9px] uppercase tracking-wider text-muted-foreground">{t('Tasks')}</div>
            <div className="mt-1 text-sm font-semibold">{completedTasks}/{activeTasks.length}</div>
          </div>
        </div>
      </div>
    </div>
  ) : activeWorkspace ? (
    <div className="flex min-h-[520px] flex-col items-center justify-center px-4 py-14 text-center">
      <div className="mb-4 flex items-center gap-2 rounded-full border border-border/80 bg-card/70 px-3 py-1.5 text-[10px] text-muted-foreground shadow-sm">
        <FolderGit2 className="h-3 w-3 text-primary" />
        <span className="max-w-[280px] truncate font-medium text-foreground/90">{activeWorkspace.name}</span>
        <span className="h-1 w-1 rounded-full bg-muted-foreground/50" />
        <span>{t('New chat')}</span>
      </div>

      <div className="relative flex h-14 w-14 items-center justify-center rounded-2xl border border-primary/20 bg-primary/10 text-primary shadow-sm">
        <MessageSquarePlus className="h-5 w-5" />
        {modelsReady && <span className="absolute -right-1 -top-1 h-3 w-3 rounded-full border-2 border-background bg-primary" />}
      </div>
      <h2 className="mt-5 text-xl font-semibold tracking-tight">{t('What would you like to accomplish?')}</h2>
      <p className="mt-2 max-w-lg text-xs leading-relaxed text-muted-foreground">
        {t('Describe your goal or add a reference image. AtrisAgent will choose the right expertise, coordinate the work, and bring the results back here.')}
      </p>

      <div className="mt-7 flex max-w-xl flex-wrap justify-center gap-2">
        <button onClick={() => handleSuggestion(t('Investigate and fix the current bug, then verify the result'))} className="flex items-center gap-2 rounded-full border border-border bg-card px-3 py-2 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:bg-card/90 hover:text-foreground">
          <Wrench className="h-3.5 w-3.5" />{t('Fix a bug')}
        </button>
        <button onClick={() => handleSuggestion(t('Implement this feature cleanly and add the necessary tests'))} className="flex items-center gap-2 rounded-full border border-border bg-card px-3 py-2 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:bg-card/90 hover:text-foreground">
          <Sparkles className="h-3.5 w-3.5" />{t('Build a feature')}
        </button>
        <button onClick={() => handleSuggestion(t('Review the recent changes, find risks, and propose fixes'))} className="flex items-center gap-2 rounded-full border border-border bg-card px-3 py-2 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:bg-card/90 hover:text-foreground">
          <Search className="h-3.5 w-3.5" />{t('Review changes')}
        </button>
      </div>
    </div>
  ) : (
    <div className="flex min-h-[480px] flex-col items-center justify-center px-4 py-14 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-primary/20 bg-primary/10 text-primary">
        <Sparkles className="h-5 w-5" />
      </div>
      <h2 className="mt-5 text-xl font-semibold tracking-tight">{t('Open a project to get started')}</h2>
      <p className="mt-2 max-w-md text-xs leading-relaxed text-muted-foreground">
        {t('Choose a workspace from the sidebar or open a project folder. Conversations are grouped by project so their plans, agents, and history stay organized.')}
      </p>
    </div>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <ScrollArea
        className="min-h-0 flex-1"
        viewportRef={viewportRef}
        onViewportScroll={handleViewportScroll}
      >
        <div role="log" aria-live="polite" aria-relevant="additions text" aria-label={t('Conversation timeline')} className="atris-chat-column min-w-0 space-y-3 px-5 py-6 sm:px-8">
          <OrchestratorWorkCard />
          <OrchestratorQuestions />
          {timelineWindow.hiddenCount > 0 && (
            <div className="flex justify-center pb-1">
              <Button type="button" variant="outline" size="sm" className="h-7 text-[10px]" onClick={loadOlder}>
                {t('Load {count} older updates', { count: Math.min(DEFAULT_TIMELINE_WINDOW, timelineWindow.hiddenUnits ?? timelineWindow.hiddenCount) })}
              </Button>
            </div>
          )}
          {activeMissionId && transportStatus !== 'connected' && transportStatus !== 'idle' && (
            <div role="status" className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-[10px] text-muted-foreground">
              {transportStatus !== 'error' && <Loader2 className="h-3 w-3 animate-spin" />}
              <span>{transportStatus === 'error' ? (transportError ? t('Live updates unavailable: {error}', { error: transportError }) : t('Live updates unavailable.')) : t('Reconnecting live updates...')}</span>
            </div>
          )}
          {missionStateError && timeline.length > 0 && (
            <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[10px] text-destructive">
              <span className="min-w-0 truncate">{t('Mission state could not be restored: {error}', { error: missionStateError })}</span>
              <Button type="button" variant="outline" size="sm" className="h-6 shrink-0 text-[10px]" onClick={() => activeMissionId && void fetchMissionState(activeMissionId)}>
                {t('Retry')}
              </Button>
            </div>
          )}
          {timeline.length === 0 ? emptyState : timelineWindow.items.map((entry, index) => {
            if (entry.kind === 'thinking') {
              return <div key={`thinking-${entry.item.id || index}`} style={TIMELINE_ROW_STYLE}><ThinkingStrip item={entry.item} /></div>;
            }
            if (entry.kind === 'activity') {
              return <div key={`activity-${entry.items[0]?.id || index}`} style={TIMELINE_ROW_STYLE}><ActivityGroup items={entry.items} /></div>;
            }
            if (entry.kind === 'tool') {
              return <div key={entry.item.id} style={TIMELINE_ROW_STYLE}><ToolCallRow item={entry.item} /></div>;
            }
            const item = entry.item;
            if (item.type === 'user_message') {
              const deliveryState = item.metadata?.failed ? 'failed' : item.metadata?.cancelled ? 'cancelled' : item.metadata?.starting ? 'starting' : item.metadata?.queued ? 'queued' : undefined;
              return <div key={item.id} style={TIMELINE_ROW_STYLE}><MessageCard role="user" content={item.content} timestamp={item.timestamp} deliveryState={deliveryState} metadata={item.metadata} workspaceId={activeWorkspace?.id} /></div>;
            }
            if (item.type === 'orchestrator_message') {
              const processProps = extractTurnProcessProps(item);
              if (timelineWindow.hiddenCount + index >= activity.start) {
                processProps.thinking = undefined;
                processProps.tools = processProps.tools?.filter(tool => tool.artifact);
              }
              const hasProcess = Boolean(processProps.thinking || processProps.tools?.length);
              return (
                <div key={item.id} className="space-y-1" style={TIMELINE_ROW_STYLE}>
                  {hasProcess && (
                    <div className="pl-11">
                      <TurnProcessView
                        thinking={processProps.thinking}
                        thinkingTokens={processProps.thinkingTokens}
                        tools={processProps.tools}
                        cwd={activeWorkspace?.path}
                        openArtifact={openArtifact}
                        onOpenArtifact={handleOpenArtifact}
                      />
                    </div>
                  )}
                  <MessageCard role="orchestrator" content={item.content} timestamp={item.timestamp} metadata={item.metadata} workspaceId={activeWorkspace?.id} />
                </div>
              );
            }
            if (item.type === 'event' && (item.eventType === 'artifact_published' || item.eventType === 'artifact_created' || item.metadata?.artifact)) {
              const rawArtifact = (item.metadata?.artifact && typeof item.metadata.artifact === 'object'
                ? item.metadata.artifact
                : item.metadata) as Record<string, unknown> | undefined;
              const artifact: SharedToolArtifact = {
                title: String(rawArtifact?.title || rawArtifact?.name || item.content || t('Published artifact')),
                summary: typeof rawArtifact?.summary === 'string' ? rawArtifact.summary : (item.content || undefined),
                path: typeof rawArtifact?.path === 'string' ? rawArtifact.path : undefined,
                content: typeof rawArtifact?.content === 'string' ? rawArtifact.content : undefined,
              };
              return (
                <div key={item.id} style={TIMELINE_ROW_STYLE}>
                  <TurnProcessView
                    tools={[{ id: item.id, name: 'artifact', summary: artifact.title, status: 'completed', artifact }]}
                    cwd={activeWorkspace?.path}
                    openArtifact={openArtifact}
                    onOpenArtifact={handleOpenArtifact}
                  />
                </div>
              );
            }
            return (
              <div key={item.id} style={TIMELINE_ROW_STYLE}>
                <EventCard
                  eventType={item.eventType || 'event'}
                  content={item.content}
                  timestamp={item.timestamp}
                  agentRole={item.agentRole}
                  metadata={item.metadata}
                />
              </div>
            );
          })}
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
        onLocalFileLink={handleArtifactFileLink}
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
      {isDetached && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="mb-1 h-7 shrink-0 self-center rounded-full border border-border/80 bg-card/95 px-2.5 text-[10px] shadow-md backdrop-blur-sm"
          onClick={jumpToLatest}
          aria-label={t('Jump to latest activity')}
        >
          <ArrowDown className="h-3.5 w-3.5" />
          <span>{t('New activity')}</span>
        </Button>
      )}
      <TurnProcessView pinned="orchestrator"
        contextControl={activeMissionId && contextEntries.length ? <ChatContextControl scopeId={activeMissionId} entries={contextEntries}
          prepare={text=>setDraft(draft?draft+'\n\n'+text:text)}/> : undefined}
        key={activeMissionId + ':' + activity.key} steps={activity.steps} settled={!liveMission}
        renderAction={id => {
          const item = activity.actions.get(id);
          return item && <ToolCallRow key={id} item={item} />;
        }} />
      {orchestratorSwarm && (
        <div className="shrink-0 px-5 py-1 sm:px-8">
          <div className="atris-chat-composer-column">
          <ManualSwarmPanel
            triggerLabel={t('Swarm')}
            dropdownPlacement="top"
            swarm={orchestratorSwarm}
            onOpenOverview={() => useSettingsStore.getState().openInspector('agents')}
            onOpenBoard={() => useSettingsStore.getState().openInspector('board')}
            onInspectWorker={(conversationId) => {
              const matchedAgent = snapshot?.agents.find((a) => a.id === conversationId);
              const matchedStoreAgent = missionAgents.find((a) => a.id === conversationId);
              const matchedTask = snapshot?.tasks.find((item) => item.assignedAgentId === conversationId)
                || (matchedAgent?.taskId ? snapshot?.tasks.find((item) => item.id === matchedAgent.taskId) : undefined)
                || (matchedStoreAgent?.taskId ? activeTasks.find((item) => item.id === matchedStoreAgent.taskId) : undefined);
              useOrchestrationGraphStore.getState().selectNode(
                matchedTask?.id ?? matchedAgent?.taskId ?? matchedStoreAgent?.taskId ?? null,
                conversationId,
              );
            }}
          />
          </div>
        </div>
      )}
    </div>
  );
}

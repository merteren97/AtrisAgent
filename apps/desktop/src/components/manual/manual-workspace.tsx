import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { McpSetup } from './mcp-connections';
import { ExternalMcpChat } from './external-mcp';
import { Unplug, Bot, Code2, MessageSquare, Plus, X, Loader2, RotateCcw, ImagePlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { RuntimeBrandIcon, RUNTIME_BRANDS } from '@/components/runtime/runtime-brand-icon';
import { usePlanningStore } from '@/stores/planning-store';
import { supportsChat, useManualStore, type ManualAgent, type ManualMessage, type ManualQuestion, type ManualQueuedPrompt } from '@/stores/manual-store';
import { useMissionStore } from '@/stores/mission-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useAccountStore, type DiscoveredModel } from '@/stores/account-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useI18n } from '@/stores/language-store';
import { requestExecutionHandoff } from '@/components/shared/UnifiedWorkspaceBar';
import { apiRequest } from '@/lib/api-client';
import { isTauriRuntime } from '@/lib/secure-storage';
import { TerminalCanvas } from './terminal-canvas';
import { ensureManualTerminal, disposeManualTerminal, type TerminalSnapshot } from './manual-terminal';
import { ContextTransfer } from './context-transfer';
import { ManualHandoffDialog, type HandoffExecutionPayload, type HandoffOriginBanner } from './manual-handoff-dialog';
import { markManualLaunch, markManualClosed, forgetManualActivity, useManualActivity } from './manual-activity';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Trash2 } from 'lucide-react';
import { nativeInput, parseSlash } from '@/lib/slash-commands';
import { ManualComposer, addManualFiles } from './manual-composer';
import { ManualQueuePanel } from './manual-queue-panel';
import { sendManualDraft, sendManualPayload } from './manual-attachment-send';
import { ManualAgentSwitcher } from './manual-agent-switcher';
import { ManualMemory } from './manual-memory';
import { findMatchingArtifact, ManualChatContent } from './manual-chat-content';
import { LatestMessagesButton, LoadOlderMessages, useChatHistoryScroll } from '@/components/chat/chat-history';
import { ChatContextControl } from '@/components/shared/ChatContextControl';
import { ManualStatusDock } from './manual-status-dock';
import { WorkspaceTrustCard } from '@/components/shared/workspace-trust-card';
import { useManualChatHistory } from './use-manual-chat-history';
import { ManualLiveQuestionsDock, ManualQuestionCard, buildAntigravityQuestionKeystrokes } from './manual-question';
import { type CodexLivePermissions } from './codex-permissions';
import { PermissionModeSelector } from '@/components/shared/PermissionModeSelector';
import { ManualSwarmPanel } from './manual-swarm-panel';
import { ManualSwarmInspector, type SwarmInspectorTab, type SwarmInspectorTarget } from './manual-swarm-inspector';
import { groupManualMessagesIntoTurns, resolveStableTurnKeys } from './manual-turn-grouping';
import {
  canManuallySendCodexQueue,
  decideCodexQueuedDispatch,
  decideCodexSendAction,
  isCodexRpcLive,
  isCodexRpcReady,
} from './codex-delivery-policy';
import {
  codexModeToUnifiedPermissionMode,
  unifiedPermissionModeToCodexMode,
  type CodexPermissionMode,
  type FullAccessConfirmationScope,
  type UnifiedPermissionMode,
} from '@atris-agent-code/domain';

export { buildAntigravityQuestionKeystrokes };

const EMPTY_FILES: File[] = [];
const EMPTY_QUEUED: ManualQueuedPrompt[] = [];

const OPTIMISTIC_BUSY_MS = 4500;
const agentStillExists = (target: Pick<ManualAgent, 'id' | 'conversationId'>) =>
  Object.values(useManualStore.getState().conversations).some(items =>
    items.some(c => c.id === target.conversationId && c.agents.some(item => item.id === target.id)),
  );
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const cliName = (kind: string) => ({ claude_code: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity', openai_compatible: 'Local / API' }[kind] || kind);
const selectStyle = 'h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export { ConversationChoice } from '@/components/layout/workspace-home';

function ManualAgentSetup({ conversationId, onClose, onCreated }: { conversationId?: string; onClose: () => void; onCreated: (agents: ManualAgent[]) => Promise<void> }) {
  const { t } = useI18n();
  const models = useAccountStore(s => s.discoveredModels);
  const workspaceId = useWorkspaceStore(s => s.activeWorkspaceId);
  const [runtime, setRuntime] = useState('claude_code'); const [catalogId, setCatalogId] = useState('');
  const [reasoning, setReasoning] = useState<string | undefined>(undefined);
  const [count, setCount] = useState(1);
  const [isolated, setIsolated] = useState(false);
  const external = !conversationId && runtime === 'external_mcp';
  const existingCount = useManualStore(s => Object.values(s.conversations).flat().find(c => c.id === conversationId)?.agents.length || 0);
  const remaining = 30 - existingCount;
  const [pending, setPending] = useState(false); const [error, setError] = useState<string | null>(null);
  const conversationKey = useRef(crypto.randomUUID()); const agentKeys = useRef(Array.from({ length: 30 }, () => crypto.randomUUID()));
  const createdConversation = useRef<string | undefined>(conversationId);
  const options = useMemo(() => models.filter(m => m.runtimeType === runtime && m.available), [models, runtime]);
  const selected = options.find(m => m.catalogId === catalogId)
    || options.find(m => m.availability === 'available' && m.supportedReasoning?.length)
    || options[0];
  const selectedEffort = selected?.supportedReasoning?.length
    ? (reasoning && selected.supportedReasoning.includes(reasoning as any) ? reasoning : (selected.defaultReasoning || selected.supportedReasoning[0]))
    : undefined;
  const submit = async () => {
    if (!workspaceId || (!selected && !external) || pending) return;
    setPending(true); setError(null);
    try {
      if (external || !selected) return;
      if (!createdConversation.current) {
        const conversation = await useManualStore.getState().create(workspaceId, undefined, conversationKey.current, isolated);
        createdConversation.current = conversation.id;
      }
      const agents = await useManualStore.getState().addAgents(createdConversation.current, Array.from({ length: count }, (_, index) => ({
        id: agentKeys.current[index], catalogId: selected.catalogId, ...(selectedEffort ? { reasoning: selectedEffort } : {}),
      })));
      // Creation is durable before launch. A failed launch remains visible and can be retried explicitly.
      await onCreated(agents);
    } catch (e) { setError(errorText(e)); } finally { setPending(false); }
  };
  const renderProviderCard = (provider: (typeof RUNTIME_BRANDS)[number]) => {
    const count = models.filter(model => model.runtimeType === provider.id && model.available).length;
    return <label key={provider.id} className={`relative flex h-full min-w-0 cursor-pointer flex-col rounded-2xl border p-4 transition-colors focus-within:ring-2 focus-within:ring-ring ${runtime === provider.id ? 'border-primary bg-primary/5 shadow-sm' : 'border-border bg-card hover:border-primary/40 hover:bg-accent/30'}`}>
      <input type="radio" name="provider" value={provider.id} checked={runtime === provider.id} onChange={() => { setRuntime(provider.id); setCatalogId(''); setReasoning(undefined); }} className="absolute right-4 top-4 h-4 w-4 accent-primary" />
      <RuntimeBrandIcon runtimeId={provider.id} className="mb-5 h-8 w-8 text-foreground" />
      <span className="text-sm font-semibold">{t(cliName(provider.id))}</span>
      <span className="mt-1 text-xs leading-5 text-muted-foreground">{count ? (count === 1 ? t('{count} available model', { count }) : t('{count} available models', { count })) : t('Connect in Accounts')}</span>
    </label>;
  };
  return <section aria-label={t('Manual agent setup')} className="min-h-0 flex-1 overflow-y-auto bg-background">
    <div className="mx-auto w-full max-w-4xl px-6 py-6 lg:px-10 lg:py-8">
      <Button variant="ghost" size="sm" className="-ml-3 mb-5 text-muted-foreground" onClick={onClose} disabled={pending}>{t('← Back to workspace')}</Button>
      <p className="text-xs font-medium text-primary">{t('Manual workspace')}</p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight">{conversationId ? t('Add an independent agent') : t('Start your workspace')}</h1>
      <p className="mt-3 max-w-2xl text-sm leading-6 text-muted-foreground">{external ? t('Connect an MCP client to this conversation. You control which workspace actions it can perform.') : t('Each agent has its own context and terminal. Switch between Chat and Code, work side by side, and close agents only when you decide.')}</p>
      <form className="mt-6 space-y-6" onSubmit={e => { e.preventDefault(); void submit(); }}>
        <fieldset><legend className="mb-3 text-sm font-medium">{t('1. Choose an AI provider')}</legend>
          <div className="grid auto-rows-fr gap-3">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {RUNTIME_BRANDS.filter(provider => provider.id !== 'openai_compatible').map(renderProviderCard)}
            </div>
            <div className={!conversationId ? 'grid grid-cols-2 gap-3' : 'grid grid-cols-2 gap-3 sm:grid-cols-4'}>
              {RUNTIME_BRANDS.filter(provider => provider.id === 'openai_compatible').map(renderProviderCard)}

              {!conversationId && <label className={`relative flex h-full min-w-0 cursor-pointer flex-col rounded-2xl border p-4 transition-colors focus-within:ring-2 focus-within:ring-ring ${external ? 'border-primary bg-primary/5 shadow-sm' : 'border-border bg-card hover:border-primary/40 hover:bg-accent/30'}`}>
                <input type="radio" aria-label={t('External MCP')} name="provider" checked={external} onChange={() => setRuntime('external_mcp')} className="absolute right-4 top-4 h-4 w-4 accent-primary" />
                <Unplug className="mb-5 h-8 w-8 text-foreground" />
                <span className="text-sm font-semibold">{t('External MCP')}</span>
                <span className="mt-1 text-xs leading-5 text-muted-foreground">{t('Local or web')}</span>
              </label>}
            </div>
          </div>
        </fieldset>
        {external ? workspaceId && <McpSetup key={workspaceId} workspaceId={workspaceId} kind="manual" onCancel={onClose}
          onCreated={link=>{
            const store=useManualStore.getState();
            const chat=store.conversations[workspaceId]?.find(c=>c.id===link.id);
            if(chat) store.select(chat);
            void onCreated([]);
          }}/> : <>
        <div className="rounded-2xl border border-border bg-card p-5 sm:p-6">
          <h2 className="text-sm font-medium">{t('2. Choose a model')}</h2>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <label className="grid min-w-0 gap-2 text-xs font-medium sm:col-span-2">{t('Model')}<select className={selectStyle} value={selected?.catalogId || ''} onChange={e => { setCatalogId(e.target.value); setReasoning(undefined); }} disabled={!options.length}>{!options.length && <option value="">{t('No verified model available')}</option>}{options.map(model => <option key={model.catalogId} value={model.catalogId}>{model.name} · {model.accountName}</option>)}</select></label>
            {!!selected?.supportedReasoning?.length && (
              <fieldset className="sm:col-span-2">
                <legend className="mb-2 text-xs font-medium">{t('Reasoning level')}</legend>
                <div className="flex flex-wrap gap-2">
                  {selected.supportedReasoning.map(level => (
                    <Button key={level} type="button" size="sm" variant={selectedEffort === level ? 'secondary' : 'outline'} aria-pressed={selectedEffort === level} onClick={() => setReasoning(level)} className="h-8 px-3 text-xs capitalize">
                      {level}
                    </Button>
                  ))}
                </div>
              </fieldset>
            )}
          </div>
          <p className="mt-3 text-xs leading-5 text-muted-foreground">{t('Conversation and terminal titles are created automatically from your first task, in Chat or Code.')}</p>
          {runtime === 'codex' && <p className="mt-3 text-xs leading-5 text-muted-foreground">{t('New Codex agents use your saved preference. Confirm Full access separately for each agent beside Send.')}</p>}
          {runtime === 'antigravity' && <p className="mt-3 text-xs leading-5 text-muted-foreground">{t('Antigravity uses your existing CLI account. Chat reads this agent’s own transcript; approvals and live tool output remain in Code.')}</p>}
          {!options.length && <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/40 p-3"><p className="text-xs leading-5 text-muted-foreground">{t('Connect or verify this provider to load its available models.')}</p><Button type="button" variant="outline" size="sm" onClick={() => { useSettingsStore.getState().setActiveView('accounts'); onClose(); }}>{t('Open Accounts')}</Button></div>}
        </div>
        <fieldset disabled={pending}><legend className="mb-3 text-sm font-medium">{t('3. How many agents?')}</legend>
          <div className="grid grid-cols-4 gap-3">{[1, 2, 4, 8].map(amount => <label key={amount} className={`relative rounded-xl border p-4 text-center focus-within:ring-2 focus-within:ring-ring ${amount > remaining ? 'cursor-not-allowed opacity-40' : 'cursor-pointer'} ${count === amount ? 'border-primary bg-primary/5' : 'border-border bg-card hover:bg-accent/30'}`}>
            <input type="radio" name="agent-count" value={amount} checked={count === amount} disabled={amount > remaining} onChange={() => setCount(amount)} className="sr-only" />
            <span className="block text-xl font-semibold">{amount}</span><span className="mt-1 block text-xs text-muted-foreground">{amount === 1 ? t('agent') : t('agents')}</span>
          </label>)}</div>
          <p className="mt-3 text-xs leading-5 text-muted-foreground">{count === 1 ? t('Opens {count} independent CLI session. Terminals arrange automatically. Add more later, up to 30 per conversation.', { count }) : t('Opens {count} independent CLI sessions. Terminals arrange automatically. Add more later, up to 30 per conversation.', { count })}</p>
           {!conversationId && <label className="mt-4 flex items-start gap-2 text-xs leading-5"><input type="checkbox" className="mt-1 accent-primary" checked={isolated} disabled={Boolean(createdConversation.current)} onChange={event => setIsolated(event.target.checked)} /><span><strong>{t('Work in a separate review copy')}</strong><span className="block text-muted-foreground">{isolated ? t('Edits stay in the copy until you select Apply. The CLI may ask you to trust the new folder.') : t('Agents use the registered project folder. Review saved edits and undo recorded versions in Changes.')}</span></span></label>}
        </fieldset>
        {!isTauriRuntime() && <p className="text-xs text-muted-foreground">{t('Use the desktop app to launch interactive terminals.')}</p>}
        </>}
        {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
        {!external && <div className="sticky bottom-0 z-10 flex items-center justify-end gap-3 border-t border-border bg-background/95 py-4 backdrop-blur-sm"><Button type="button" variant="ghost" onClick={onClose} disabled={pending}>{t('Cancel')}</Button><Button type="submit" className="rounded-xl px-6" disabled={pending || (!external && (!selected || count > remaining))}>{pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{conversationId ? t('Add agent') : t('Create conversation')}</Button></div>}
      </form>
    </div>
  </section>;
}

function sameQuestionPrompts(a: ManualQuestion, b: ManualQuestion): boolean {
  if (a.id === b.id) return true;
  if (a.questions.length !== b.questions.length || !a.questions.length) return false;
  return a.questions.every((entry, idx) => entry.question.trim() === b.questions[idx]?.question.trim());
}

function ConnectedManualComposer(
  props: Omit<ComponentProps<typeof ManualComposer>, 'draft' | 'files' | 'onDraft' | 'onRemoveFile'> & { manualWorkspace: string },
) {
  const agentId = props.agent.id;
  const draft = useManualStore(state => state.drafts[agentId] || '');
  const files = useManualStore(state => state.attachments[agentId] || EMPTY_FILES);
  const setDraft = useManualStore(state => state.setDraft);
  const updateAttachments = useManualStore(state => state.updateAttachments);
  return (
    <ManualComposer
      {...props}
      manualWorkspace={props.manualWorkspace}
      draft={draft}
      files={files}
      onDraft={value => setDraft(agentId, value)}
      onRemoveFile={file => updateAttachments(agentId, current => current.filter(item => item !== file))}
    />
  );
}

function PlanSuggestion({ conversationId, agentId, workspaceId }: {
  conversationId: string;
  agentId: string;
  workspaceId: string;
}) {
  const { t } = useI18n();
  const source = usePlanningStore(state => state.sources[`manual:${conversationId}`]);
  const hasDraft = useManualStore(state => Boolean(state.drafts[agentId]));
  if (!source?.snapshotPath || source.workspaceId !== workspaceId || hasDraft) return null;

  const folder = source.snapshotPath.replace(/[\\/]+$/, '');
  const file = folder + (folder.includes('\\') ? '\\' : '/') + 'plan.md';
  const label = t('Analyze plan.md');
  return (
    <Button type="button" size="sm" variant="outline" className="rounded-full border-primary/40 bg-primary/10 text-xs text-foreground"
      title={file} onClick={() => useManualStore.getState().setDraft(agentId, `${label} — ${file}`)}>
      {label}
    </Button>
  );
}

export function ManualWorkspace() {
  const { t, isTurkish } = useI18n();
  const workspaceId = useWorkspaceStore(s => s.activeWorkspaceId);
  const conversations = useManualStore(s => s.conversations);
  const activeByWorkspace = useManualStore(s => s.activeByWorkspace);
  const agentByConversation = useManualStore(s => s.agentByConversation);
  const surfaceByConversation = useManualStore(s => s.surfaceByConversation);
  const creating = useManualStore(s => s.creating);
  const setCreating = useManualStore(s => s.setCreating);
  const selectAgent = useManualStore(s => s.selectAgent);
  const setSurface = useManualStore(s => s.setSurface);
  const setDraft = useManualStore(s => s.setDraft);
  const updateAttachments = useManualStore(s => s.updateAttachments);
  const conversation = (workspaceId ? conversations[workspaceId] || [] : []).find(c => c.id === activeByWorkspace[workspaceId!]);
  const surface = conversation ? surfaceByConversation[conversation.id] || 'chat' : 'chat';
  const [adding, setAdding] = useState(false); const [handoff, setHandoff] = useState<ManualAgent | null>(null);
  const [contextHandoffTarget, setContextHandoffTarget] = useState<{ model?: DiscoveredModel; reasoning?: string } | null>(null);
  const [handoffOriginByAgent, setHandoffOriginByAgent] = useState<Record<string, HandoffOriginBanner>>({});
  const [handoffPending, setHandoffPending] = useState(false);
  const handoffIdempotencyRef = useRef<{ sourceKey: string; key: string } | null>(null);
  const hidden = useManualStore(state => state.hiddenAgents);
  const orders = useManualStore(state => state.orderByConversation);
  const order = conversation ? orders[conversation.id] || [] : [];
  const [pending, setPending] = useState<string | null>(null); const [error, setError] = useState<string | null>(null);
  const actionPending = useRef(false);
  const [statuses, setStatuses] = useState<Record<string, TerminalSnapshot['status']>>({});
  const [inputReady, setInputReady] = useState<Record<string, boolean | null | undefined>>({});
  const [promptKinds, setPromptKinds] = useState<Record<string, string | null | undefined>>({});
  const [trustFolders, setTrustFolders] = useState<Record<string, string | null | undefined>>({});
  const [trustBusyByAgent, setTrustBusyByAgent] = useState<Record<string, boolean>>({});
  const [trustErrorByAgent, setTrustErrorByAgent] = useState<Record<string, string | undefined>>({});
  const trustSuppressedUntil = useRef<Record<string, number>>({});
  const [memory, setMemory] = useState<{message?:ManualMessage} | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ManualAgent | null>(null);
  const [codexLive, setCodexLive] = useState<CodexLivePermissions | undefined>(undefined);
  const [swarmInspectorOpen, setSwarmInspectorOpen] = useState(false);
  const [swarmInspectorTab, setSwarmInspectorTab] = useState<SwarmInspectorTab>('overview');
  const [swarmTranscriptStack, setSwarmTranscriptStack] = useState<SwarmInspectorTarget[]>([]);
  const observations = useManualActivity(state => state.agents);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepth = useRef(0);
  const lifecycleEpoch = useRef(0);
  const prevStatusesRef = useRef<Record<string, TerminalSnapshot['status']>>({});
  const snapshotErrorCountsRef = useRef<Record<string, number>>({});
  const attentionRef = useRef(false);
  const inputReadyRef = useRef<Record<string, boolean | null | undefined>>({});
  inputReadyRef.current = inputReady;
  const optimisticBusyUntil = useRef<Record<string, number>>({});
  const lastDirectSendAt = useRef<Record<string, number>>({});
  const deliveryChains = useRef<Record<string, Promise<void>>>({});
  const busyTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const sendCheckInFlight = useRef<Set<string>>(new Set());
  const [busyTick, setBusyTick] = useState(0);
  const [queueActionId, setQueueActionId] = useState<string | null>(null);
  const visibleAgents = (conversation?.agents || []).filter(item => !hidden[item.id] && !['closed','exited','disconnected'].includes(statuses[item.id])).sort((a, b) => (order.includes(a.id) ? order.indexOf(a.id) : 999) - (order.includes(b.id) ? order.indexOf(b.id) : 999));
  const agent = (surface === 'code' ? visibleAgents : conversation?.agents.filter(a => !hidden[a.id]) || []).find(a => a.id === agentByConversation[conversation!.id]) || (surface === 'code' ? visibleAgents[0] : undefined) || conversation?.agents.find(a => !hidden[a.id]);
  const openCount = (conversation?.agents || []).filter(item => statuses[item.id] === 'open' && !hidden[item.id]).length;
  const [generation, setGeneration] = useState(0);
  const native = isTauriRuntime();
  const agentId = agent?.id;
  const queuedForAgent = useManualStore(state => (agentId ? state.queuedPrompts[agentId] || EMPTY_QUEUED : EMPTY_QUEUED));
  const agentIds = conversation?.agents.map(a => a.id).join(',') || '';
  const scroll = useChatHistoryScroll(`${agentId}:${surface}`);
  const { snapshot, messages, recentTools, questions, status, loadOlder, refresh: handleRefreshSnapshot, dismissConnectionError } = useManualChatHistory(
    supportsChat(agent?.runtimeType) ? agentId : undefined, agent?.conversationId, scroll.following, scroll.preservePosition,
  );
  const { bound, truncated, loading: historyLoading, autoApprove, routeStatus, hasOlder } = snapshot ?? {};
  const connectionError = status?.connectionError;
  const conversationTools = useMemo(() => messages.flatMap(message => message.tools || []), [messages]);
  const groupedTurns = useMemo(() => groupManualMessagesIntoTurns(messages), [messages]);
  const prevTurnKeysRef = useRef<{ agentId?: string; map: Map<string, string> }>({ map: new Map() });
  const { keys: turnRenderKeys, nextMap: nextTurnKeyMap } = useMemo(() => {
    const prevMap = prevTurnKeysRef.current.agentId === agentId ? prevTurnKeysRef.current.map : new Map<string, string>();
    return resolveStableTurnKeys(groupedTurns, prevMap);
  }, [agentId, groupedTurns]);
  useLayoutEffect(() => {
    prevTurnKeysRef.current = { agentId, map: nextTurnKeyMap };
  }, [agentId, nextTurnKeyMap]);
  const findOlderArtifact = useCallback(async (path: string) => {
    if (!agentId || !hasOlder) return undefined;
    const { messages } = await apiRequest<{messages: ManualMessage[]}>(`/manual/agents/${encodeURIComponent(agentId)}/messages`, { cache: 'no-store' });
    return findMatchingArtifact(messages.filter(message => message.role !== 'tool').flatMap(message => message.tools || []), path);
  }, [agentId, hasOlder]);
  const handleOpenSubagent = useCallback((childConvId: string, label?: string) => {
    setSwarmTranscriptStack([{ conversationId: childConvId, label: label || t('Subagent') }]);
    setSwarmInspectorTab('transcript');
    setSwarmInspectorOpen(true);
  }, [t]);

  useEffect(() => {
    if (!agentId || surface !== 'chat' || document.visibilityState === 'hidden' || !document.hasFocus()) return;
    const observation = observations[agentId];
    if (observation?.lifecycle === 'open' && (observation.state === 'attention' || observation.state === 'completed') && observation.at) {
      useManualStore.getState().acknowledgeActivity(agentId, `${observation.state}:${observation.at}`);
    }
  }, [agentId, surface, observations]);
  useEffect(() => {
    const acknowledgeVisible = () => {
      if (document.visibilityState !== 'visible' || !document.hasFocus() || !agentId || surface !== 'chat') return;
      const observation = useManualActivity.getState().agents[agentId];
      if (observation?.at && (observation.state === 'attention' || observation.state === 'completed')) useManualStore.getState().acknowledgeActivity(agentId, `${observation.state}:${observation.at}`);
    };
    document.addEventListener('visibilitychange', acknowledgeVisible);
    window.addEventListener('focus', acknowledgeVisible);
    return () => { document.removeEventListener('visibilitychange', acknowledgeVisible); window.removeEventListener('focus', acknowledgeVisible); };
  }, [agentId, surface]);

  useEffect(() => { setError(null); setAdding(false); setHandoff(null); setContextHandoffTarget(null); setMemory(null); setDeleteTarget(null); }, [conversation?.id]);
  useEffect(() => { setSwarmInspectorOpen(false); setSwarmInspectorTab('overview'); setSwarmTranscriptStack([]); }, [agentId, conversation?.id]);
  useEffect(() => {
    if (!native || !agentIds) return;
    const ids = agentIds.split(',');
    let disposed = false; let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const epoch = lifecycleEpoch.current;
      const results = await Promise.allSettled(ids.map(async id => {
        const snapshot = await invoke<TerminalSnapshot>('manual_terminal_snapshot', { id, after: 0, statusOnly: true });
        if (!disposed && snapshot.status === 'open') ensureManualTerminal(id);
        return [id, snapshot.status, snapshot.inputReady, snapshot.promptKind ?? null, snapshot.trustFolder ?? null] as const;
      }));
      if (disposed) return;
      if (epoch !== lifecycleEpoch.current) { timer = setTimeout(poll, 1500); return; }
      setStatuses(previous => {
        let next = previous;
        results.forEach((result, index) => {
          const id = ids[index];
          if (result.status === 'fulfilled') {
            snapshotErrorCountsRef.current[id] = 0;
            const value = result.value[1];
            if (previous[id] !== value) { if (next === previous) next = { ...previous }; next[id] = value; }
          } else {
            const count = (snapshotErrorCountsRef.current[id] || 0) + 1;
            snapshotErrorCountsRef.current[id] = count;
            if (previous[id] === 'open' && count < 3) return;
            if (previous[id] !== 'disconnected') { if (next === previous) next = { ...previous }; next[id] = 'disconnected'; }
          }
        });
        return next;
      });
      setInputReady(previous => {
        let next = previous;
        results.forEach((result, index) => {
          const value = result.status === 'fulfilled' ? result.value[2] : undefined;
          if (previous[ids[index]] !== value) { if (next === previous) next = { ...previous }; next[ids[index]] = value; }
        });
        return next;
      });
      setPromptKinds(previous => {
        let next = previous;
        const now = Date.now();
        results.forEach((result, index) => {
          const id = ids[index];
          let value = result.status === 'fulfilled' ? result.value[3] : undefined;
          if (value === 'trust' && (trustSuppressedUntil.current[id] || 0) > now) {
            value = null;
          }
          if (previous[id] !== value) { if (next === previous) next = { ...previous }; next[id] = value; }
        });
        return next;
      });
      setTrustFolders(previous => {
        let next = previous;
        results.forEach((result, index) => {
          const value = result.status === 'fulfilled' ? result.value[4] : undefined;
          if (previous[ids[index]] !== value) { if (next === previous) next = { ...previous }; next[ids[index]] = value; }
        });
        return next;
      });
      timer = setTimeout(poll, 1500);
    };
    void poll(); return () => { disposed = true; clearTimeout(timer); };
  }, [agentIds, native, generation]);
  useEffect(() => {
    const prev = prevStatusesRef.current;
    for (const item of conversation?.agents || []) {
      if (item.runtimeType === 'opencode' && prev[item.id] === 'open' && (statuses[item.id] === 'exited' || statuses[item.id] === 'closed')) {
        void apiRequest(`/manual/agents/${item.id}/opencode-runtime`, { method: 'DELETE' }).catch(() => {});
      }
    }
    prevStatusesRef.current = statuses;
  }, [statuses, conversation?.agents]);
  useEffect(() => {
    if (!agentId) return;
    const obs = observations[agentId];
    if ((obs?.state === 'completed' || obs?.state === 'ready') && obs.at) {
      const atMs = Date.parse(obs.at);
      if (Number.isFinite(atMs) && atMs >= (lastDirectSendAt.current[agentId] || 0)) {
        delete optimisticBusyUntil.current[agentId];
        setBusyTick(v => v + 1);
      }
    }
  }, [agentId, observations]);
  const launch = async (target: ManualAgent, showCode = false) => {
    if (!native) return;
    markManualLaunch(target.id);
    try {
      const request = await apiRequest<{codexRuntimeId?: string; openCodeRuntimeId?: string}>(`/manual/agents/${target.id}/launch`, { method: 'POST', timeoutMs: 60_000 });
      try { await invoke('manual_terminal_start', { request }); }
      catch (error) {
        if (request.codexRuntimeId) await apiRequest(`/manual/agents/${target.id}/codex-runtime`, {method:'DELETE', body:JSON.stringify({runtimeId:request.codexRuntimeId})}).catch(() => {});
        if (request.openCodeRuntimeId) await apiRequest(`/manual/agents/${target.id}/opencode-runtime`, {method:'DELETE', body:JSON.stringify({runtimeId:request.openCodeRuntimeId})}).catch(() => {});
        await apiRequest(`/manual/agents/${target.id}/coordination`, {method:'DELETE'}).catch(() => {});
        throw error;
      }
      lifecycleEpoch.current += 1;
      useManualStore.getState().hideAgent(target.id, false);
      ensureManualTerminal(target.id, true);
      setStatuses(previous => ({ ...previous, [target.id]: 'open' })); setGeneration(value => value + 1);
      setInputReady(previous => ({...previous, [target.id]: target.runtimeType === 'codex' || target.runtimeType === 'antigravity' ? false : null}));
      if (showCode) setSurface(target.conversationId, 'code');
    } catch (error) {
      forgetManualActivity(target.id);
      throw error;
    }
  };
  const action = async (label: string, run: () => Promise<unknown>, propagate = false): Promise<boolean> => {
    if (actionPending.current) return false;
    actionPending.current = true;
    setPending(label); setError(null);
    try { await run(); return true; } catch (e) { setError(errorText(e)); if (propagate) throw e; return false; } finally { setPending(null); actionPending.current = false; }
  };
  const created = async (targets: ManualAgent[]) => {
    setCreating(false); setAdding(false); setError(null);
    if (!native) return;
    actionPending.current = true;
    const failures: string[] = [];
    try {
      for (let index = 0; index < targets.length; index += 2) {
        setPending(`opening:${t('Opening agents {start}–{end} of {total}', { start: index + 1, end: Math.min(index + 2, targets.length), total: targets.length })}`);
        await Promise.all(targets.slice(index, index + 2).map(async target => {
          try { await launch(target, false); } catch (e) { failures.push(`${target.name}: ${errorText(e)}`); }
        }));
      }
    } finally { setPending(null); actionPending.current = false; }
    if (failures.length) setError(t('Agents saved. {details}. Select the offline agent in Chat and use Open agent to retry.', { details: failures.map(f => f.replace(/\.+$/, '')).join(' · ') }));
  };
  const closeDialog = () => { if (creating) useManualStore.getState().setMode('choose'); setCreating(false); setAdding(false); };
  const interrupt = (target: ManualAgent) => {
    // Esc interrupts only the active turn/stream without triggering Ctrl+C CLI exit.
    const run = () => invoke('manual_terminal_write', { id: target.id, data: '\u001b', paste: false });
    if (pending === 'send') {
      void run().catch(e => setError(errorText(e)));
      return;
    }
    void action('interrupt', run);
  };
  const closeCli = (target: ManualAgent) => void action('stop', async () => {
    if (!native) return;
    await invoke('manual_terminal_close', { id: target.id });
    lifecycleEpoch.current += 1;
    markManualClosed(target.id);
    if (target.runtimeType === 'opencode') {
      await apiRequest(`/manual/agents/${target.id}/opencode-runtime`, { method: 'DELETE' }).catch(() => {});
    }
    await apiRequest(`/manual/agents/${target.id}/coordination`, { method: 'DELETE' }).catch(() => {});
    setStatuses(previous => ({ ...previous, [target.id]: 'closed' }));
    setInputReady(previous => ({ ...previous, [target.id]: undefined }));
    setPromptKinds(previous => ({ ...previous, [target.id]: null }));
    disposeManualTerminal(target.id);
  });
  const close = (target: ManualAgent) => void action('close', async () => {
    if (native) {
      try { await invoke('manual_terminal_close', { id: target.id }); }
      catch (err) {
        // Only abort deletion if a live process refused to close; already-closed/disconnected sessions can be removed.
        if (statuses[target.id] === 'open') throw err;
      }
      if (target.runtimeType === 'opencode') {
        await apiRequest(`/manual/agents/${target.id}/opencode-runtime`, { method: 'DELETE' }).catch(() => {});
      }
    }
    lifecycleEpoch.current += 1;
    markManualClosed(target.id); setStatuses(previous => ({ ...previous, [target.id]: 'closed' }));
    await useManualStore.getState().removeAgent(target);
    forgetManualActivity(target.id);
    disposeManualTerminal(target.id);
    setDeleteTarget(null);
  });
  const restart = (target: ManualAgent) => void action('restart', async () => {
    await invoke('manual_terminal_close', { id: target.id }); lifecycleEpoch.current += 1; markManualClosed(target.id);
    if (target.runtimeType === 'opencode') {
      await apiRequest(`/manual/agents/${target.id}/opencode-runtime`, { method: 'DELETE' }).catch(() => {});
    }
    await apiRequest(`/manual/agents/${target.id}/coordination`, {method:'DELETE'});
    setStatuses(previous => ({ ...previous, [target.id]: 'closed' })); await launch(target);
  });
  const applyModel = (model: DiscoveredModel, independent: boolean, reasoning?: string): Promise<boolean> => {
    if (!agent || !native) return Promise.resolve(false);
    return action('model', async () => {
      if (independent) {
        const created = await useManualStore.getState().addAgent(agent.conversationId, undefined, model.catalogId, crypto.randomUUID(), reasoning);
        await launch(created, !supportsChat(created.runtimeType));
      } else if (agent.runtimeType === 'opencode') {
        await useManualStore.getState().updateModel(agent, model.catalogId, reasoning, Boolean(live));
      } else {
        await invoke('manual_terminal_close', { id: agent.id }); lifecycleEpoch.current += 1; markManualClosed(agent.id);
        await apiRequest(`/manual/agents/${agent.id}/coordination`, {method:'DELETE'});
        setStatuses(previous => ({ ...previous, [agent.id]: 'closed' }));
        const updated = await useManualStore.getState().updateModel(agent, model.catalogId, reasoning);
        await launch(updated, false);
      }
    });
  };
  const executeContextHandoff = async (
    payload: HandoffExecutionPayload,
    onStage: (stage: 'preparing' | 'launching' | 'delivering' | 'done') => void,
  ) => {
    if (!agent || !conversation) throw new Error(t('No active conversation to hand off.'));
    onStage('launching');
    const created = await useManualStore.getState().addAgent(
      conversation.id,
      undefined,
      payload.model.catalogId,
      crypto.randomUUID(),
      payload.reasoning,
    );
    if (native) {
      await launch(created, !supportsChat(created.runtimeType));
    }
    onStage('delivering');
    setHandoffOriginByAgent(prev => ({
      ...prev,
      [created.id]: {
        fromName: agent.name,
        fromRuntime: agent.runtimeType,
        fromModel: agent.model,
        changedFileCount: payload.pack.stats.changedFileCount,
        estimatedTokens: payload.pack.stats.estimatedTokens,
        deliveryMode: payload.deliveryMode,
        createdAt: Date.now(),
      },
    }));
    if (payload.deliveryMode === 'draft' || !native || !supportsChat(created.runtimeType)) {
      useManualStore.getState().setDraft(created.id, payload.brief);
    } else {
      useManualStore.getState().enqueuePrompt(created.id, {
        id: crypto.randomUUID(),
        text: payload.brief,
        files: [],
        createdAt: Date.now(),
        status: 'queued',
      });
    }
    onStage('done');
  };
  const applyPermissions = (mode: CodexPermissionMode, now: boolean, confirmed: boolean, confirmation?: FullAccessConfirmationScope, target?: CodexLivePermissions): Promise<boolean> => {
    if (!agent || !native) return Promise.resolve(false);
    return action('permissions', async () => {
      if (now) {
        if (!target?.available) throw new Error(t('The live Codex session is not ready.'));
        await apiRequest(`/manual/agents/${agent.id}/permissions/live`, {method:'POST', body:JSON.stringify({
          mode, runtimeId:target.runtimeId, threadId:target.threadId, revision:target.revision,
          expectedMode:agent.codexPermissionMode || null, fullAccessConfirmed:confirmed,
          fullAccessConfirmation: confirmation && { ...confirmation, policyRevision: agent.policyRevision ?? 1 },
        })});
      } else await useManualStore.getState().updateCodexPermissions(agent, mode, confirmed, confirmation);
    }, true);
  };
  const live = agent && statuses[agent.id] === 'open';
  const agentRuntime = useAccountStore(state => (agent ? state.runtimes.find(r => r.runtimeType === agent.runtimeType) : undefined));
  const codexLiveRequest = useRef(0);
  const refreshCodexLive = useCallback(() => {
    const targetId = agent?.id;
    const request = ++codexLiveRequest.current;
    if (!targetId || agent?.runtimeType !== 'codex' || !live) {
      setCodexLive(undefined);
      return;
    }
    void apiRequest<CodexLivePermissions>(`/manual/agents/${targetId}/permissions/live`)
      .then((value) => {
        if (codexLiveRequest.current === request) setCodexLive(value);
      })
      .catch((err) => {
        if (codexLiveRequest.current === request) {
          setCodexLive({ available: false, reason: errorText(err) });
        }
      });
  }, [agent?.id, agent?.runtimeType, live]);
  const codexInputReady = agent?.id ? inputReady[agent.id] : undefined;
  useEffect(() => {
    setCodexLive(undefined);
  }, [agent?.id, live]);
  const lastVisible = messages[messages.length - 1];
  const questionIndex = recentTools.map(message => Boolean(message.question)).lastIndexOf(true);
  const questionMessage = questionIndex >= 0 ? recentTools[questionIndex] : undefined;
  const questionToolUseId = (questionMessage as (ManualMessage & { toolUseId?: string }) | undefined)?.toolUseId;
  const questionResolved = questionIndex >= 0 && (
    questionToolUseId
      ? recentTools.some(message =>
          message.id !== questionMessage?.id
          && !message.question
          && (message as ManualMessage & { toolUseId?: string }).toolUseId === questionToolUseId
          && (!message.toolName || message.failed !== undefined)
        )
      : recentTools.slice(questionIndex + 1).some(message => !message.toolName)
  );
  const unresolvedQuestion = questionMessage && !questionResolved ? questionMessage.question : undefined;
  const activity = recentTools[recentTools.length - 1];
  const replyQuestion = async (question: ManualQuestion, answers: string[][]) => {
    if (agent?.runtimeType === 'antigravity') {
      if (!live || !native) throw new Error(t('Open the agent first to submit answers, or answer in Code.'));
      void apiRequest(`/manual/agents/${agent.id}/turn-started`, { method: 'POST' }).catch(() => {});
      const steps = buildAntigravityQuestionKeystrokes(question, answers);
      for (const step of steps) {
        await invoke('manual_terminal_write', { id: agent.id, data: step, paste: false });
        await new Promise(r => setTimeout(r, 65));
      }
      handleRefreshSnapshot();
      return;
    }
    await apiRequest(`/manual/agents/${agentId}/questions/${encodeURIComponent(question.id)}/reply`, { method: 'POST', body: JSON.stringify({ answers }) });
    handleRefreshSnapshot();
  };
  const dismissQuestion = async (question: ManualQuestion) => {
    if (!agentId) return;
    await apiRequest(`/manual/agents/${agentId}/questions/${encodeURIComponent(question.id)}`, { method: 'DELETE' });
    handleRefreshSnapshot();
  };
  const addFiles = (incoming: File[]) => {
    if (!agent || !incoming.length) return;
    try {
      updateAttachments(agent.id, current => addManualFiles(current, incoming));
      setError(null);
    } catch (e) { setError(errorText(e)); }
  };
  const steerMode = snapshot?.steerCapabilities?.mode ?? (agent?.runtimeType === 'antigravity' ? 'antigravity_alt_m' : 'none');
  const observation = agent ? observations[agent.id] : undefined;
  const codexRpcConfirmed = Boolean(agent?.runtimeType === 'codex' && isCodexRpcLive(observation?.state));
  const codexSetupPending = Boolean(live && agent?.runtimeType === 'codex' && inputReady[agent.id] === false && !codexRpcConfirmed);
  const lastTurn = groupedTurns[groupedTurns.length - 1];
  const pinnedTurn = lastTurn?.kind === 'assistant_turn' ? lastTurn : undefined;
  useEffect(() => {
    refreshCodexLive();
  }, [codexInputReady, observation?.state, refreshCodexLive]);
  const blockingQuestions = questions.filter(q => !q.nonBlocking);
  const attention = Boolean(live && (observation?.state === 'attention' || blockingQuestions.length > 0 || Boolean(unresolvedQuestion && !unresolvedQuestion.nonBlocking)));
  attentionRef.current = attention;
  const canUrgentSteer = steerMode === 'opencode_v2_inbox'
    || steerMode === 'antigravity_alt_m'
    || Boolean(agent?.runtimeType === 'codex' && canManuallySendCodexQueue({
      observationState: observation?.state,
      attention,
      inputReady: codexInputReady,
    }));

  const stageAttachment = useCallback(
    async (id: string, file: File) => invoke<string>('manual_stage_attachment', { id, name: file.name, data: Array.from(new Uint8Array(await file.arrayBuffer())) }),
    [],
  );

  const serializeDelivery = useCallback((id: string, task: () => Promise<void>): Promise<void> => {
    const previous = deliveryChains.current[id] || Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    deliveryChains.current[id] = next;
    void next.finally(() => {
      if (deliveryChains.current[id] === next) delete deliveryChains.current[id];
    });
    return next;
  }, []);

  useEffect(() => () => {
    Object.values(busyTimers.current).forEach(clearTimeout);
    busyTimers.current = {};
  }, []);

  const markOptimisticBusy = useCallback((id: string) => {
    const now = Date.now();
    lastDirectSendAt.current[id] = now;
    optimisticBusyUntil.current[id] = now + OPTIMISTIC_BUSY_MS;
    if (busyTimers.current[id]) clearTimeout(busyTimers.current[id]);
    busyTimers.current[id] = setTimeout(() => {
      delete busyTimers.current[id];
      setBusyTick(v => v + 1);
    }, OPTIMISTIC_BUSY_MS + 50);
    setBusyTick(v => v + 1);
  }, []);

  const send = () => {
    if (!agent || !live || !native) return;
    if (agent.runtimeType === 'codex' && inputReadyRef.current[agent.id] === false && !codexRpcConfirmed) {
      setError(t('Codex is still starting. Your draft is kept; check CLI setup in Code.'));
      return;
    }
    const currentState = useManualStore.getState();
    const currentDraft = currentState.drafts[agent.id] || '';
    const currentFiles = currentState.attachments[agent.id] || EMPTY_FILES;
    if (!currentDraft.trim() && !currentFiles.length) return;
    setError(null);

    if (parseSlash(currentDraft)) {
      const payload = nativeInput(agent.runtimeType, currentDraft);
      if (!payload || currentFiles.length) {
        setError(isTurkish ? 'Ek olmadan desteklenen tek bir CLI komutu girin.' : 'Use a single supported CLI command without attachments.');
        return;
      }
      if (sendCheckInFlight.current.has(agent.id)) return;
      const unavailable = isTurkish ? 'CLI hazır olana kadar bekleyin veya Kod sekmesini açın. Taslağınız korundu.' : 'Wait for the CLI to be ready or open Code. Your draft is kept.';
      if (pending || attention || queuedForAgent.length || observation?.state === 'working'
          || (optimisticBusyUntil.current[agent.id] || 0) > Date.now()) {
        setError(unavailable);
        return;
      }
      sendCheckInFlight.current.add(agent.id);
      void serializeDelivery(agent.id, async () => {
        try {
          const fresh = await apiRequest<{state:string}>(`/manual/agents/${agent.id}/activity`);
          const latest = useManualStore.getState();
          const selected = latest.agentByConversation[agent.conversationId];
          if (!workspaceId || useWorkspaceStore.getState().activeWorkspaceId !== workspaceId ||
              latest.activeByWorkspace[workspaceId] !== agent.conversationId ||
              latest.surfaceByConversation[agent.conversationId] === 'code' ||
              !latest.conversations[workspaceId]?.some(c=>c.id===agent.conversationId && c.agents.some(a=>a.id===agent.id)) ||
              (selected && selected !== agent.id) || latest.drafts[agent.id] !== currentDraft) return;
          if (latest.attachments[agent.id]?.length || latest.queuedPrompts[agent.id]?.length ||
              !['ready','completed', 'unknown'].includes(fresh.state)) {
            setError(unavailable);
            return;
          }
          // A new CLI may not have reported a turn yet. In that case only
          // populate its interactive input, leaving confirmation to the user.
          await invoke('manual_terminal_write', { id:agent.id, data:payload.data, paste:payload.paste && fresh.state!=='unknown' });
          if (useManualStore.getState().drafts[agent.id] === currentDraft) setDraft(agent.id,'');
          setSurface(agent.conversationId,'code');
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
          sendCheckInFlight.current.delete(agent.id);
        }
      });
      return;
    }

    if (steerMode === 'opencode_v2_inbox') {
      void serializeDelivery(agent.id, async () => {
        try {
          await sendManualDraft(agent, {
            stage: stageAttachment,
            write: async (id, prompt) => {
              await apiRequest(`/manual/agents/${id}/prompt`, {
                method: 'POST',
                body: JSON.stringify({ text: prompt, delivery: 'auto' }),
              });
            },
          });
        } catch (e) { setError(errorText(e)); }
      });
      return;
    }

    if (sendCheckInFlight.current.has(agent.id)) return;
    sendCheckInFlight.current.add(agent.id);
    const targetAgent = agent;
    void (async () => {
      try {
        const fresh = await apiRequest<{ state?: string; steerTurnId?: string }>(`/manual/agents/${targetAgent.id}/activity`).catch(() => ({ state: undefined, steerTurnId: undefined }));
        const liveAttention = attentionRef.current;
        const cachedBusy = observations[targetAgent.id]?.state === 'working' || (optimisticBusyUntil.current[targetAgent.id] || 0) > Date.now();
        const busy = fresh.state === 'working' || ((fresh.state === undefined || fresh.state === 'unknown') && cachedBusy);
        const codex = targetAgent.runtimeType === 'codex';
        const codexDecision = codex
          ? decideCodexSendAction({
              freshState: fresh.state,
              steerTurnId: fresh.steerTurnId,
              liveAttention,
              inputReady: inputReadyRef.current[targetAgent.id],
              cachedBusy,
            })
          : null;
        if (codexDecision?.action === 'status_unavailable' || (!codexDecision && fresh.state === undefined && !busy)) {
          setError(t('Could not check agent status. Your draft is kept; please retry.'));
          return;
        }
        if (codexDecision?.action === 'starting_error') {
          setError(t('Codex is still starting. Your draft is kept; check CLI setup in Code.'));
          return;
        }
        if (!busy) {
          delete optimisticBusyUntil.current[targetAgent.id];
        }
        const latest = useManualStore.getState();
        if (!agentStillExists(targetAgent)) return;
        const latestDraft = latest.drafts[targetAgent.id] || '';
        const latestFiles = latest.attachments[targetAgent.id] || EMPTY_FILES;
        const sameDraft = latestDraft === currentDraft
          && latestFiles.length === currentFiles.length
          && latestFiles.every((file, index) => file === currentFiles[index]);
        if (!sameDraft || (!latestDraft.trim() && !latestFiles.length)) return;

        if (codexDecision ? codexDecision.action === 'enqueue' : busy) {
          latest.enqueuePrompt(targetAgent.id, {
            id: crypto.randomUUID(),
            text: currentDraft,
            files: currentFiles,
            createdAt: Date.now(),
            status: 'queued',
          });
          latest.clearSentDraft(targetAgent.id, currentDraft, currentFiles);
          return;
        }
        if (codexDecision?.action === 'steer') {
          const expectedTurnId = codexDecision.steerTurnId;
          await serializeDelivery(targetAgent.id, async () => {
            try {
              await sendManualDraft(targetAgent, {
                stage: stageAttachment,
                write: async (id, prompt) => {
                  await apiRequest(`/manual/agents/${id}/prompt`, {
                    method: 'POST', body: JSON.stringify({ text: prompt, delivery: 'steer', expectedTurnId }),
                  });
                },
              });
            } catch (e) { setError(errorText(e)); }
          });
          return;
        }
        const sendWithRpcReady = Boolean(codexDecision?.action === 'direct' && codexDecision.rpcReady);
        markOptimisticBusy(targetAgent.id);
        await serializeDelivery(targetAgent.id, async () => {
          try {
            await sendManualDraft(targetAgent, {
              stage: stageAttachment,
              write: async (id, prompt) => {
                await invoke('manual_terminal_write', {
                  id,
                  data: prompt,
                  paste: true,
                  ...(sendWithRpcReady ? { rpcReady: true } : {}),
                });
                void apiRequest(`/manual/agents/${id}/turn-started`, { method: 'POST' }).catch(() => {});
              },
            });
          } catch (e) {
            delete optimisticBusyUntil.current[targetAgent.id];
            setBusyTick(v => v + 1);
            setError(errorText(e));
          }
        });
      } finally {
        sendCheckInFlight.current.delete(targetAgent.id);
      }
    })();
  };

  const steerInboxItem = (inboxId: string) => {
    if (!agent) return;
    setQueueActionId(inboxId);
    setError(null);
    void apiRequest(`/manual/agents/${agent.id}/inbox/${encodeURIComponent(inboxId)}/steer`, { method: 'POST' })
      .catch(e => setError(errorText(e)))
      .finally(() => setQueueActionId(current => (current === inboxId ? null : current)));
  };

  const cancelInboxItem = (inboxId: string) => {
    if (!agent) return;
    setQueueActionId(inboxId);
    setError(null);
    void apiRequest(`/manual/agents/${agent.id}/inbox/${encodeURIComponent(inboxId)}`, { method: 'DELETE' })
      .catch(e => setError(errorText(e)))
      .finally(() => setQueueActionId(current => (current === inboxId ? null : current)));
  };

  const dispatchQueuedItem = (
    item: ManualQueuedPrompt,
    allowSteer: boolean,
    allowUnknownRecovery = allowSteer,
  ) => {
    const lockKey = `queue:${item.id}`;
    if (!agent || !live || !native || attentionRef.current || item.status === 'sending' || sendCheckInFlight.current.has(lockKey)) return;
    const targetAgent = agent;
    sendCheckInFlight.current.add(lockKey);
    useManualStore.getState().updateQueuedPrompt(targetAgent.id, item.id, { status: 'sending', error: undefined });
    setError(null);
    void (async () => {
      try {
        const fresh = await apiRequest<{ state?: string; steerTurnId?: string }>(`/manual/agents/${targetAgent.id}/activity`).catch(() => ({ state: undefined, steerTurnId: undefined }));
        const stillQueued = useManualStore.getState().queuedPrompts[targetAgent.id]?.some(entry => entry.id === item.id);
        if (!stillQueued) return;
        const codexDecision = targetAgent.runtimeType === 'codex'
          ? decideCodexQueuedDispatch({
              freshState: fresh.state,
              steerTurnId: fresh.steerTurnId,
              liveAttention: attentionRef.current,
              inputReady: inputReadyRef.current[targetAgent.id],
              allowSteer,
              allowUnknownRecovery,
            })
          : null;
        if (codexDecision?.action === 'keep_queued') {
          useManualStore.getState().updateQueuedPrompt(targetAgent.id, item.id, { status: 'queued', error: undefined });
          return;
        }
        if (!codexDecision) {
          if (attentionRef.current || inputReadyRef.current[targetAgent.id] === false) {
            useManualStore.getState().updateQueuedPrompt(targetAgent.id, item.id, { status: 'queued', error: undefined });
            return;
          }
          const busy = fresh.state === 'working'
            || ((fresh.state === undefined || fresh.state === 'unknown') && (observations[targetAgent.id]?.state === 'working' || (optimisticBusyUntil.current[targetAgent.id] || 0) > Date.now()));
          if (!busy) {
            delete optimisticBusyUntil.current[targetAgent.id];
          }
          if (!allowSteer && busy) {
            useManualStore.getState().updateQueuedPrompt(targetAgent.id, item.id, { status: 'queued', error: undefined });
            return;
          }
        } else if (fresh.state !== 'working') {
          delete optimisticBusyUntil.current[targetAgent.id];
        }
        if (codexDecision?.action === 'steer') {
          const expectedTurnId = codexDecision.steerTurnId;
          await serializeDelivery(targetAgent.id, async () => {
            try {
              const sent = await sendManualPayload(targetAgent, { text: item.text, files: item.files }, {
                stage: stageAttachment,
                write: async (id, prompt) => {
                  await apiRequest(`/manual/agents/${id}/prompt`, {
                    method: 'POST',
                    body: JSON.stringify({ text: prompt, delivery: 'steer', expectedTurnId }),
                  });
                },
              });
              if (sent) {
                useManualStore.getState().removeQueuedPrompt(targetAgent.id, item.id);
              } else if (!agentStillExists(targetAgent)) {
                useManualStore.getState().removeQueuedPrompt(targetAgent.id, item.id);
              } else {
                useManualStore.getState().updateQueuedPrompt(targetAgent.id, item.id, {
                  status: 'error',
                  error: t('Could not send queued message. Check the agent and retry.'),
                });
              }
            } catch (e) {
              useManualStore.getState().updateQueuedPrompt(targetAgent.id, item.id, { status: 'error', error: errorText(e) });
            }
          });
          return;
        }
        const busy = fresh.state === 'working'
          || ((fresh.state === undefined || fresh.state === 'unknown') && (observations[targetAgent.id]?.state === 'working' || (optimisticBusyUntil.current[targetAgent.id] || 0) > Date.now()));
        const submitMode = targetAgent.runtimeType === 'antigravity' && busy && snapshot?.steerCapabilities?.queuedMessagesSetting !== 'send-immediately'
          ? 'alt_m'
          : 'enter';
        const sendWithRpcReady = Boolean(codexDecision?.action === 'direct' && codexDecision.rpcReady);
        markOptimisticBusy(targetAgent.id);
        await serializeDelivery(targetAgent.id, async () => {
          try {
            const sent = await sendManualPayload(targetAgent, { text: item.text, files: item.files }, {
              stage: stageAttachment,
              write: (id, prompt) => invoke('manual_terminal_write', {
                id,
                data: prompt,
                paste: true,
                submitMode,
                ...(sendWithRpcReady ? { rpcReady: true } : {}),
              }),
            });
            if (sent) {
              void apiRequest(`/manual/agents/${targetAgent.id}/turn-started`, { method: 'POST' }).catch(() => {});
              useManualStore.getState().removeQueuedPrompt(targetAgent.id, item.id);
            } else {
              delete optimisticBusyUntil.current[targetAgent.id];
              setBusyTick(v => v + 1);
              if (!agentStillExists(targetAgent)) {
                useManualStore.getState().removeQueuedPrompt(targetAgent.id, item.id);
              } else {
                useManualStore.getState().updateQueuedPrompt(targetAgent.id, item.id, {
                  status: 'error',
                  error: t('Could not send queued message. Check the agent and retry.'),
                });
              }
            }
          } catch (e) {
            delete optimisticBusyUntil.current[targetAgent.id];
            setBusyTick(v => v + 1);
            useManualStore.getState().updateQueuedPrompt(targetAgent.id, item.id, { status: 'error', error: errorText(e) });
          }
        });
      } finally {
        sendCheckInFlight.current.delete(lockKey);
      }
    })();
  };

  useEffect(() => {
    if (!agent || !live || !native || attention || promptKinds[agent.id] === 'trust') return;
    const head = queuedForAgent[0];
    if (!head) return;
    if (queuedForAgent.some(item => item.status === 'sending' || item.status === 'error')) return;
    const observed = observations[agent.id];
    // A cached idle sample may predate the approval that caused this message to be queued.
    if (agent.runtimeType === 'codex' && (!observed || observed.checkedAt <= head.createdAt)) return;
    const state = observed?.state;
    if (state !== 'completed' && state !== 'ready') return;
    const liveCodexRpcReady = agent.runtimeType === 'codex' && isCodexRpcReady(state);
    if (inputReady[agent.id] === false && !liveCodexRpcReady) return;
    if ((optimisticBusyUntil.current[agent.id] || 0) > Date.now()) return;

    const targetAgent = agent;
    useManualStore.getState().updateQueuedPrompt(targetAgent.id, head.id, { status: 'sending', error: undefined });
    markOptimisticBusy(targetAgent.id);
    void serializeDelivery(targetAgent.id, async () => {
      try {
        const sent = await sendManualPayload(targetAgent, { text: head.text, files: head.files }, {
          stage: stageAttachment,
          write: (id, prompt) => invoke('manual_terminal_write', {
            id,
            data: prompt,
            paste: true,
            ...(liveCodexRpcReady && inputReadyRef.current[id] === false ? { rpcReady: true } : {}),
          }),
        });
        if (sent) {
          void apiRequest(`/manual/agents/${targetAgent.id}/turn-started`, { method: 'POST' }).catch(() => {});
          useManualStore.getState().removeQueuedPrompt(targetAgent.id, head.id);
        } else {
          delete optimisticBusyUntil.current[targetAgent.id];
          setBusyTick(v => v + 1);
          if (!agentStillExists(targetAgent)) {
            useManualStore.getState().removeQueuedPrompt(targetAgent.id, head.id);
          } else {
            useManualStore.getState().updateQueuedPrompt(targetAgent.id, head.id, {
              status: 'error',
              error: t('Could not send queued message. Check the agent and retry.'),
            });
          }
        }
      } catch (e) {
        delete optimisticBusyUntil.current[targetAgent.id];
        setBusyTick(v => v + 1);
        useManualStore.getState().updateQueuedPrompt(targetAgent.id, head.id, { status: 'error', error: errorText(e) });
      }
    });
  }, [agent, live, native, attention, promptKinds, queuedForAgent, observations, inputReady, busyTick, stageAttachment, serializeDelivery, markOptimisticBusy, t]);

  const handleHandOffToOrchestrator = async () => {
    if (!conversation || !agent || handoffPending) return;
    const sourceId = agent.id || conversation.id;
    const sourceKey = `${workspaceId || ''}:${sourceId}`;
    const idempotencyKey = handoffIdempotencyRef.current?.sourceKey === sourceKey
      ? handoffIdempotencyRef.current.key
      : crypto.randomUUID();
    handoffIdempotencyRef.current = { sourceKey, key: idempotencyKey };
    setHandoffPending(true);
    setError(null);
    try {
      const result = await requestExecutionHandoff({
        fromMode: 'direct',
        toMode: 'orchestrator',
        workspaceId,
        sourceId,
        conversationId: conversation.id,
        agentId: agent.id,
        idempotencyKey,
        runtimeType: agent.runtimeType,
        catalogId: agent.catalogId,
      });
      if (!result.ok) {
        if (!result.uncertain) {
          handoffIdempotencyRef.current = null;
        }
        setError(
          result.uncertain
            ? t('Handoff status is uncertain — destination may already exist: {error}', {
                error: result.error || t('Could not hand off to Orchestrator mode.'),
              })
            : (result.error || t('Could not hand off to Orchestrator mode.')),
        );
        return;
      }
      handoffIdempotencyRef.current = null;
      if (result.missionId) {
        useMissionStore.getState().setActiveMission(result.missionId, true);
        useManualStore.getState().setMode('orchestrator');
        void useMissionStore.getState().fetchMissions(workspaceId || undefined);
      } else {
        // Keep all parked ManualTerminal xterm instances intact on fallback switch.
        useManualStore.getState().setMode('orchestrator');
      }
    } finally {
      setHandoffPending(false);
    }
  };

  if (creating || adding) return <ManualAgentSetup conversationId={adding ? conversation?.id : undefined} onClose={closeDialog} onCreated={created} />;

  if (conversation?.mcpMode) return <ExternalMcpChat key={conversation.id} id={conversation.id} mode={conversation.mcpMode} title={conversation.title} />;
  return <section className="manual-workspace relative flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground" aria-label={t('Manual conversation')}
    onDragEnter={event => { if (surface !== 'chat' || !agent || !supportsChat(agent.runtimeType) || !event.dataTransfer.types.includes('Files')) return; event.preventDefault(); dragDepth.current++; setDraggingFiles(true); }}
    onDragOver={event => { if (surface === 'chat' && event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = agent && supportsChat(agent.runtimeType) ? 'copy' : 'none'; } }}
    onDragLeave={event => { if (!event.dataTransfer.types.includes('Files')) return; dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDraggingFiles(false); }}
    onDrop={event => { if (surface !== 'chat' || !event.dataTransfer.files.length) return; event.preventDefault(); dragDepth.current = 0; setDraggingFiles(false); addFiles(Array.from(event.dataTransfer.files)); }}>
    {draggingFiles && surface === 'chat' && <div role="status" className="manual-drop-overlay pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary bg-background/90 backdrop-blur-sm"><div className="flex flex-col items-center gap-2 rounded-2xl bg-primary/10 px-10 py-8 text-center text-primary shadow-lg"><ImagePlus className="h-9 w-9" /><span className="text-base font-semibold">{t('Drop files into this chat')}</span><span className="text-xs text-muted-foreground">{t('Images and documents · preview before sending')}</span></div></div>}
    <header className="flex min-h-16 shrink-0 flex-wrap items-end justify-between gap-x-3 gap-y-1.5 border-b border-border bg-background px-4">
      <div className="flex min-w-0 flex-1 items-end gap-3 overflow-hidden">
        <div className="flex shrink-0 items-center gap-2 pb-2.5">
          <h1 className="truncate text-sm font-medium">{conversation?.title || t('Independent agents')}</h1>
          <span className="text-xs tabular-nums text-muted-foreground">{t('{count} open', { count: openCount })}</span>
        </div>
        <div className="mb-2 h-4 w-px shrink-0 bg-border/60" />
        {conversation && (
          <ManualAgentSwitcher
            agents={conversation.agents}
            selectedId={agent?.id}
            statuses={statuses}
            hidden={hidden}
            pending={Boolean(pending) || !native}
            onSelect={id => selectAgent(conversation.id, id)}
            onDelete={setDeleteTarget}
            onAdd={() => setAdding(true)}
            canAdd={!pending && conversation.agents.length < 30}
          />
        )}
      </div>
      <div className="self-center flex shrink-0 items-center gap-1 rounded-lg bg-muted/40 p-1" aria-label={t('Conversation view')}>
        {(['chat', 'code'] as const).map(view => (
          <Button
            key={view}
            variant={surface === view ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={surface === view}
            disabled={!conversation}
            onClick={() => conversation && setSurface(conversation.id, view)}
          >
            {view === 'chat' ? <MessageSquare className="mr-1.5 h-3.5 w-3.5" /> : <Code2 className="mr-1.5 h-3.5 w-3.5" />}
            {view === 'chat' ? t('Chat') : t('Code')}
          </Button>
        ))}
      </div>
    </header>
    {pending?.startsWith('opening:') && <p role="status" className="shrink-0 border-b border-border px-4 py-2 text-xs text-muted-foreground">{pending.slice(8)}</p>}
    {(error || connectionError) && (
      <div role="alert" className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/20 bg-destructive/5 px-4 py-2 text-xs text-destructive">
        <span className="min-w-0 break-words">{error || connectionError}</span>
        <div className="flex shrink-0 items-center gap-2">
          {error && agent && !live && native && (
            <Button
              size="sm"
              variant="outline"
              className="h-6 border-destructive/30 px-2 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={Boolean(pending)}
              onClick={() => void action('open', () => launch(agent))}
            >
              <RotateCcw className="mr-1 h-3 w-3" />
              {t('Open agent')}
            </Button>
          )}
          <button type="button" aria-label={t('Dismiss error')} onClick={() => { setError(null); dismissConnectionError(); }}>
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    )}
    {!conversation || !agent ? <div className="flex flex-1 items-center justify-center p-6"><div className="max-w-md text-center"><Bot className="mx-auto mb-4 h-8 w-8 text-muted-foreground" /><h2 className="text-lg font-medium">{t('Your agents, your workflow')}</h2><p className="mt-2 text-sm leading-6 text-muted-foreground">{t('Group independent agents in a conversation. Each agent keeps its own context and stays under your control.')}</p><Button className="mt-5" disabled={!workspaceId} onClick={() => conversation ? setAdding(true) : setCreating(true)}><Plus className="mr-2 h-4 w-4" />{conversation ? t('Add first agent') : t('New manual conversation')}</Button></div></div> : <>
       {surface === 'code' ? native ? visibleAgents.length ? (
         <div className="flex min-h-0 min-w-0 flex-1 flex-col">
           {snapshot?.swarm && (snapshot.swarm.members.length > 0 || snapshot.swarm.subagents.length > 0) && (
             <ManualSwarmPanel
               agentId={agent.id}
               swarm={snapshot.swarm}
               compact
               onOpenOverview={() => {
                 setSwarmInspectorTab('overview');
                 setSwarmInspectorOpen(true);
               }}
               onOpenBoard={() => {
                 setSwarmInspectorTab('board');
                 setSwarmInspectorOpen(true);
               }}
               onInspectWorker={(conversationId, label) => {
                 setSwarmTranscriptStack([{ conversationId, label }]);
                 setSwarmInspectorTab('transcript');
                 setSwarmInspectorOpen(true);
               }}
             />
           )}
           <TerminalCanvas agents={visibleAgents} statuses={statuses} selectedId={agentId} pending={Boolean(pending)} generation={generation} onSelect={item => selectAgent(conversation.id, item.id)} onOpen={item => void action('open', () => launch(item))} onInterrupt={interrupt} onClose={setDeleteTarget} onRestart={restart} onHandoff={setHandoff} onMove={(source, target) => useManualStore.getState().moveAgent(conversation.id, source, target)} />
         </div>
       ) : <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6"><Bot className="h-8 w-8 text-muted-foreground" /><h2 className="text-base font-medium">{t('All terminal panes closed')}</h2><p className="text-sm text-muted-foreground">{t('No terminals are running. Open an offline agent in Chat or add a new one.')}</p><Button variant="outline" onClick={() => setSurface(conversation.id, 'chat')}>{t('View agents')}</Button></div> : <p className="p-6 text-sm text-muted-foreground">{t('Interactive Code is available in the desktop app.')}</p> : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col p-1.5 sm:p-2">
          <div data-command-scope="manual" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-sm">
            <div className="relative flex min-h-0 flex-1 flex-col">
            <div data-chat-viewport="manual" ref={scroll.viewport} onScroll={scroll.onScroll} style={{ overflowAnchor: scroll.detached ? 'auto' : 'none' }} className="min-h-0 flex-1 overflow-y-auto select-text">
              <div className="px-5 py-5 sm:px-8">
              <div ref={scroll.content} className="atris-chat-column space-y-5">
                {!supportsChat(agent.runtimeType) ? <div className="rounded-lg border border-border p-5"><h3 className="text-sm font-medium">{t('Continue in Code')}</h3><p className="mt-2 text-sm leading-6 text-muted-foreground">{t('This provider’s structured Chat history is not connected yet. Use its interactive terminal to continue this agent.')}</p><Button className="mt-3" variant="outline" onClick={() => setSurface(conversation.id, 'code')}>{t('Open Code')}</Button></div> : <>
                  {handoffOriginByAgent[agent.id] && (
                    <div
                      role="status"
                      data-handoff-origin-banner
                      className="flex items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary/[0.06] px-3.5 py-2 text-xs text-foreground"
                    >
                      <span className="min-w-0 truncate">
                        {t('Continued from {name} ({model}) · ~{tokens} tok brief', {
                          name: handoffOriginByAgent[agent.id].fromName,
                          model: handoffOriginByAgent[agent.id].fromModel,
                          tokens: handoffOriginByAgent[agent.id].estimatedTokens.toLocaleString(),
                        })}
                        {handoffOriginByAgent[agent.id].changedFileCount > 0 && (
                          <span className="text-muted-foreground">
                            {' · '}
                            {t('{count} changed files', { count: handoffOriginByAgent[agent.id].changedFileCount })}
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        aria-label={t('Dismiss')}
                        onClick={() => setHandoffOriginByAgent(prev => { const next = { ...prev }; delete next[agent.id]; return next; })}
                        className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                  {!bound && <div role="status" className="flex items-start gap-3 rounded-xl bg-muted/40 px-4 py-3"><Code2 className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" /><p className="text-xs leading-5 text-muted-foreground">{t('Connect this CLI’s history to see its replies here.')}{' '}{agent.runtimeType === 'codex' ? t('Waiting for Codex startup. If an older CLI is waiting for hook review, reopen the agent to load the managed bridge.') : agent.runtimeType === 'antigravity' ? t('Reopen older agents once to enable their dedicated session link, then send a message.') : t('Complete CLI setup in Code and send your first message.')}<button className="ml-2 font-medium text-foreground underline underline-offset-4" onClick={() => setSurface(conversation.id, 'code')}>{t('Open terminal')}</button></p></div>}
                  {hasOlder ? <LoadOlderMessages onLoad={loadOlder} loading={status?.loading} error={status?.pageError} />
                    : truncated && <p className="text-xs text-muted-foreground">{t('Showing recent messages from this long session.')}</p>}
                  {historyLoading && <p role="status" className="text-xs text-muted-foreground">{t('Syncing Codex history… Displayed messages remain available while records arrive.')}</p>}
                  {!messages.length && <div className="py-8"><RuntimeBrandIcon runtimeId={agent.runtimeType} className="mb-4 h-9 w-9 text-foreground" /><h3 className="text-xl font-semibold tracking-tight">{t('What would you like to work on?')}</h3><p className="mt-2 max-w-lg text-sm leading-6 text-muted-foreground">{t('Message {name}, choose a model in the composer, or open Code for the live terminal. Each agent keeps its own conversation.', { name: agent.name })}</p><div className="mt-5 flex flex-wrap gap-2">
                    {workspaceId && !historyLoading && <PlanSuggestion conversationId={conversation.id} agentId={agent.id} workspaceId={workspaceId} />}
                    {['Explore this project', 'Review recent changes', 'Help me plan a task'].map(prompt => <Button key={prompt} size="sm" variant="outline" className="rounded-full text-xs" onClick={() => setDraft(agent.id, t(prompt))}>{t(prompt)}</Button>)}</div></div>}
                    {groupedTurns.map((turn, index) => {
                      const prevTurn = index > 0 ? groupedTurns[index - 1] : undefined;
                      const prevRole = prevTurn ? (prevTurn.kind === 'message' ? prevTurn.message.role : 'assistant') : undefined;
                      const currentRole = turn.kind === 'message' ? turn.message.role : 'assistant';
                      const showAuthor = index === 0 || prevRole !== currentRole;
                      const turnRenderKey = turnRenderKeys[index] ?? turn.anchorId;

                      if (turn.kind === 'message') {
                        const message = turn.message;
                        const messageQuestionAlreadyRendered = Boolean(
                          message.question && (
                            questions.some(q => sameQuestionPrompts(q, message.question!))
                            || (unresolvedQuestion && sameQuestionPrompts(unresolvedQuestion, message.question))
                          ),
                        );
                        return (
                          <article key={`${agent.id}:${turnRenderKey}`} data-chat-message data-message-id={turn.anchorId} className={message.role === 'user' ? 'ml-auto max-w-[90%] rounded-xl bg-secondary px-4 py-3' : `min-w-0${showAuthor ? '' : ' !mt-2.5'}`}>
                            {showAuthor && (
                              <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                                {message.role === 'user' ? t('You') : (message.toolName || t('Tool'))}
                              </p>
                            )}
                            <ManualChatContent
                              text={message.text}
                              agentId={agent.id}
                              cwd={agent.cwd}
                              user={message.role === 'user'}
                              thinking={message.thinking}
                              thinkingTokens={message.thinkingTokens}
                              tools={message.tools}
                              conversationTools={conversationTools}
                              findOlderArtifact={findOlderArtifact}
                              swarm={snapshot?.swarm}
                              onOpenSubagent={handleOpenSubagent}
                            />
                            {message.question && !messageQuestionAlreadyRendered && (
                              <div className="mt-3">
                                <ManualQuestionCard
                                  draftScope={`manual:${agent.id}`}
                                  request={message.question}
                                  onReply={live ? answers => replyQuestion(message.question!, answers) : undefined}
                                  onOpenCode={() => setSurface(conversation.id, 'code')}
                                />
                              </div>
                            )}
                          </article>
                        );
                      }

                      const inlineQuestionAlreadyRendered = Boolean(
                        turn.question && (
                          questions.some(q => sameQuestionPrompts(q, turn.question!))
                          || (unresolvedQuestion && sameQuestionPrompts(unresolvedQuestion, turn.question))
                        ),
                      );

                      return (
                        <article key={`${agent.id}:${turnRenderKey}`} data-chat-message data-message-id={turn.anchorId} className={`min-w-0${showAuthor ? '' : ' !mt-2.5'}`}>
                          {showAuthor && (
                            <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                              {agent.autoName !== false ? t(cliName(agent.runtimeType)) : agent.name}
                            </p>
                          )}
                          <div className={turn.failed ? 'rounded-xl border border-destructive/35 bg-destructive/5 px-3.5 py-2.5' : undefined}>
                            <ManualChatContent
                              text={turn.text}
                              agentId={agent.id}
                              cwd={agent.cwd}
                              user={false}
                              settled={index < groupedTurns.length - 1 || turn.failed || !live || observation?.state === 'completed' || observation?.state === 'ready'}
                              processSteps={turn === pinnedTurn ? undefined : turn.processSteps}
                              tools={turn === pinnedTurn ? turn.allTools.filter(tool => tool.artifact) : undefined}
                              allTools={turn.allTools}
                              conversationTools={conversationTools}
                              findOlderArtifact={findOlderArtifact}
                              swarm={snapshot?.swarm}
                              onOpenSubagent={handleOpenSubagent}
                            />
                            {turn.failed && !turn.text.trim() && (
                              <p className="text-xs text-destructive">{t('Failed')}</p>
                            )}
                          </div>
                          {turn.question && !inlineQuestionAlreadyRendered && (
                            <div className="mt-3">
                              <ManualQuestionCard
                                draftScope={`manual:${agent.id}`}
                                request={turn.question}
                                onReply={live ? answers => replyQuestion(turn.question!, answers) : undefined}
                                onOpenCode={() => setSurface(conversation.id, 'code')}
                              />
                            </div>
                          )}
                        </article>
                      );
                    })}
                     {unresolvedQuestion && !questions.length && <ManualQuestionCard key={`${agent.id}:${unresolvedQuestion.id}`} draftScope={`manual:${agent.id}`} request={unresolvedQuestion} onReply={agent.runtimeType === 'antigravity' && live ? answers => replyQuestion(unresolvedQuestion, answers) : undefined} onOpenCode={() => setSurface(conversation.id, 'code')} />}
                   {live && (observation?.state === 'working' || (optimisticBusyUntil.current[agent.id] || 0) > Date.now()) && !blockingQuestions.length && !(unresolvedQuestion && !unresolvedQuestion.nonBlocking) && !pinnedTurn?.allTools.some(tool => !tool.artifact && tool.status === 'running') && (activity || lastVisible?.role === 'user') && <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" /><span className="truncate">{activity ? (activity.failed ? t('{tool} failed', { tool: activity.toolName || t('Tool') }) : t('{tool} · working…', { tool: activity.toolName || t('Tool') })) : t('Thinking…')}</span></div>}
                </>}
              </div>
              </div>
            </div>
            </div>
            {scroll.detached && <div className="flex shrink-0 justify-center pb-1"><LatestMessagesButton onClick={scroll.jumpToLatest} /></div>}
            <ManualStatusDock
              agentId={agent.id}
              turnKey={agent.id + ':' + turnRenderKeys[turnRenderKeys.length - 1]}
              hasMessages={messages.length > 0}
              steps={pinnedTurn?.processSteps}
              settled={Boolean(pinnedTurn?.failed || !live || observation?.state === 'completed' || observation?.state === 'ready')}
              swarm={snapshot?.swarm}
              backgroundTasks={live ? snapshot?.backgroundTasks : undefined}
              onRefreshSnapshot={handleRefreshSnapshot}
              changesEndpoint={`/manual/conversations/${encodeURIComponent(conversation.id)}/changes?summary=1`}
              contextControl={messages.length > 0 ? (
                <ChatContextControl
                  entries={messages}
                  disabled={Boolean(pending)}
                  onHandoff={conversation.agents.length < 30 ? () => setContextHandoffTarget({}) : undefined}
                  prepare={(text) => {
                    const prior = useManualStore.getState().drafts[agent.id];
                    setDraft(agent.id, prior ? prior + '\n\n' + text : text);
                  }}
                />
              ) : undefined}
              onOpenSwarmOverview={() => {
                setSwarmInspectorTab('overview');
                setSwarmInspectorOpen(true);
              }}
              onOpenSwarmBoard={() => {
                setSwarmInspectorTab('board');
                setSwarmInspectorOpen(true);
              }}
              onOpenSubagent={handleOpenSubagent}
            />
             {Boolean(live) && (agent.runtimeType === 'antigravity' || agent.runtimeType === 'codex') && promptKinds[agent.id] === 'trust' && (
               <div className="px-5 pt-1 sm:px-8">
                 <div className="atris-chat-composer-column">
                   <WorkspaceTrustCard
                     runtimeType={agent.runtimeType}
                     folderPath={trustFolders[agent.id] || agent.cwd}
                     busy={Boolean(trustBusyByAgent[agent.id])}
                     error={trustErrorByAgent[agent.id]}
                     onTrust={async () => {
                       const targetId = agent.id;
                       const targetRuntime = agent.runtimeType;
                       const targetWorkspaceId = conversation.workspaceId;
                       const targetConversationId = conversation.id;
                       if (trustBusyByAgent[targetId]) return;
                       setTrustBusyByAgent(prev => ({ ...prev, [targetId]: true }));
                       setTrustErrorByAgent(prev => ({ ...prev, [targetId]: undefined }));
                       try {
                         const liveSnap = await invoke<TerminalSnapshot>('manual_terminal_snapshot', { id: targetId, after: 0, statusOnly: true });
                         await apiRequest(`/workspaces/${encodeURIComponent(targetWorkspaceId)}/trust`, {
                           method: 'POST',
                           body: JSON.stringify({
                             runtimeType: targetRuntime,
                             conversationId: targetConversationId,
                           }),
                         });
                         if (liveSnap.status === 'open' && liveSnap.promptKind === 'trust') {
                           await invoke('manual_terminal_write', { id: targetId, data: '\r', paste: false });
                         }
                         trustSuppressedUntil.current[targetId] = Date.now() + 3000;
                         setPromptKinds(previous => ({ ...previous, [targetId]: null }));
                         setError(current => (current && /not ready|still starting/i.test(current) ? null : current));
                       } catch (cause) {
                         setTrustErrorByAgent(prev => ({
                           ...prev,
                           [targetId]: cause instanceof Error ? cause.message : t('Could not confirm folder trust. Try in Code.'),
                         }));
                       } finally {
                         setTrustBusyByAgent(prev => ({ ...prev, [targetId]: false }));
                       }
                     }}
                     onDecline={async () => {
                       const targetId = agent.id;
                       if (trustBusyByAgent[targetId]) return;
                       setTrustBusyByAgent(prev => ({ ...prev, [targetId]: true }));
                       setTrustErrorByAgent(prev => ({ ...prev, [targetId]: undefined }));
                       try {
                         const liveSnap = await invoke<TerminalSnapshot>('manual_terminal_snapshot', { id: targetId, after: 0, statusOnly: true });
                         if (liveSnap.status === 'open' && liveSnap.promptKind === 'trust') {
                           await invoke('manual_terminal_write', { id: targetId, data: '\x1b[B\r', paste: false });
                         }
                         trustSuppressedUntil.current[targetId] = Date.now() + 3000;
                         setPromptKinds(previous => ({ ...previous, [targetId]: null }));
                       } catch (cause) {
                         setTrustErrorByAgent(prev => ({
                           ...prev,
                           [targetId]: cause instanceof Error ? cause.message : t('Could not decline folder trust. Try in Code.'),
                         }));
                       } finally {
                         setTrustBusyByAgent(prev => ({ ...prev, [targetId]: false }));
                       }
                     }}
                     onViewCode={() => setSurface(conversation.id, 'code')}
                   />
                 </div>
               </div>
             )}
             {supportsChat(agent.runtimeType) && questions.length > 0 && (
               <div className="px-5 pt-1 sm:px-8">
                 <div className="atris-chat-composer-column">
                   <ManualLiveQuestionsDock
                     draftScope={`manual:${agent.id}`}
                     questions={questions}
                     onReply={live ? replyQuestion : undefined}
                     onDismiss={live ? dismissQuestion : undefined}
                     onOpenCode={() => setSurface(conversation.id, 'code')}
                   />
                 </div>
               </div>
             )}
             {supportsChat(agent.runtimeType) && (
               <ManualQueuePanel
                 maxWidthClass="atris-chat-composer-column"
                 inbox={snapshot?.inbox}
                 queued={queuedForAgent}
                 canSteer={canUrgentSteer}
                 attention={attention}
                 pendingActionId={queueActionId}
                 onSteerInbox={steerInboxItem}
                 onCancelInbox={cancelInboxItem}
                 onSteerQueued={item => dispatchQueuedItem(item, true, true)}
                 onRetryQueued={item => dispatchQueuedItem(item, agent.runtimeType === 'codex' ? false : canUrgentSteer, true)}
                 onCancelQueued={itemId => useManualStore.getState().removeQueuedPrompt(agent.id, itemId)}
               />
             )}
             {supportsChat(agent.runtimeType) && (
               <ConnectedManualComposer
                 manualWorkspace={conversation.workspaceId}
                 key={agent.id}
                 agent={agent}
                 agents={conversation.agents}
                 live={Boolean(live)}
                 native={native}
                 pending={Boolean(pending)}
                 autoApprove={autoApprove}
                 routeStatus={routeStatus}
                 setupPending={codexSetupPending && promptKinds[agent.id] !== 'trust'}
                 sendDisabled={promptKinds[agent.id] === 'trust'}
                 onOpenCode={() => setSurface(conversation.id, 'code')}
                 onOpenAgent={() => void action('open', () => launch(agent))}
                 onInterrupt={() => interrupt(agent)}
                 onCloseAgent={() => closeCli(agent)}
                 openAgentDisabled={!native || Boolean(pending)}
                 interruptDisabled={Boolean(pending) && pending !== 'send'}
                 closeAgentDisabled={!native || Boolean(pending)}
                 permissionControl={
                   <PermissionModeSelector
                     key={`perm:${agent.id}`}
                     scopeKey={`manual:${agent.id}`}
                     scopeType="manual_agent"
                     runtimeType={agent.runtimeType}
                     role="builder"
                     scope="manual"
                     workspaceId={conversation.workspaceId}
                     sessionId={agent.id}
                     transport={
                       agent.runtimeType === 'codex'
                         ? 'app-server'
                         : agent.runtimeType === 'opencode'
                           ? 'http-session'
                           : agent.runtimeType === 'claude_code'
                             ? 'resumable-process'
                             : 'print'
                     }
                     live={Boolean(live)}
                     disabled={Boolean(pending)}
                     initialMode={
                       agent.runtimeType === 'codex'
                         ? codexModeToUnifiedPermissionMode(agent.codexPermissionMode)
                         : agent.runtimeType === 'opencode' && autoApprove?.enabled
                           ? 'auto_safe'
                           : 'supervised'
                     }
                     supportedLiveModes={
                       (agent.runtimeType === 'codex'
                         ? ['read_only', 'supervised', 'auto_safe', 'full_access']
                         : agent.runtimeType === 'opencode'
                           ? ['supervised', 'auto_safe']
                           : []) as readonly UnifiedPermissionMode[]
                     }
                     liveMode={
                       !native || !live
                         ? undefined
                         : agent.runtimeType === 'codex'
                           ? (codexLive?.mode
                             ? codexModeToUnifiedPermissionMode(codexLive.mode)
                             : undefined)
                           : agent.runtimeType === 'opencode' && autoApprove?.available
                             ? (autoApprove.enabled ? 'auto_safe' : 'supervised')
                             : undefined
                     }
                     liveControlAvailable={
                       native && Boolean(live) && (
                         agent.runtimeType === 'codex'
                           ? Boolean(codexLive?.available)
                           : agent.runtimeType === 'opencode'
                             ? Boolean(autoApprove?.available)
                             : false
                       )
                     }
                     liveControlReason={
                       agent.runtimeType === 'codex'
                         ? codexLive?.reason
                         : agent.runtimeType === 'opencode' && native && live && !autoApprove?.available
                           ? t('OpenCode live approval control is unavailable for this session.')
                           : undefined
                     }
                     capabilities={{
                       ...agentRuntime?.adapterCapabilities,
                       ...(agentRuntime?.capabilities as Record<string, boolean> | undefined),
                     }}
                     codexLiveAvailable={native && Boolean(live) && Boolean(codexLive?.available)}
                     codexApplying={Boolean(codexLive?.applying)}
                     codexLiveReason={codexLive?.reason}
                     onOpenRefresh={agent.runtimeType === 'codex' ? refreshCodexLive : undefined}
                     onApplyMode={async (mode, ctx) => {
                       if (agent.runtimeType === 'codex') {
                         const codexMode = unifiedPermissionModeToCodexMode(mode);
                         if (ctx.applyLive) {
                           try {
                             const appliedLive = await applyPermissions(codexMode, true, ctx.fullAccessConfirmed, ctx.fullAccessConfirmation, codexLive);
                             if (!appliedLive) {
                               throw new Error(t('Could not finish applying permissions. Check the workspace error and retry.'));
                             }
                             await useManualStore.getState().updateCodexPermissions(agent, codexMode, ctx.fullAccessConfirmed, ctx.fullAccessConfirmation);
                           } finally {
                             refreshCodexLive();
                           }
                         } else {
                           const savedPref = await applyPermissions(codexMode, false, ctx.fullAccessConfirmed, ctx.fullAccessConfirmation);
                           if (!savedPref) {
                             throw new Error(t('Could not finish applying permissions. Check the workspace error and retry.'));
                           }
                         }
                       } else if (agent.runtimeType === 'opencode') {
                         if (ctx.applyLive) {
                           if (!native || !live || !autoApprove?.available) {
                             throw new Error(t('OpenCode live approval control is unavailable for this session.'));
                           }
                           if (mode !== 'supervised' && mode !== 'auto_safe') {
                             throw new Error(t('Not live-enforced by OpenCode manual session'));
                           }
                           await apiRequest(`/manual/agents/${agent.id}/auto-approve`, {
                             method: 'POST',
                             body: JSON.stringify({ enabled: mode === 'auto_safe' }),
                           });
                         }
                       } else if (ctx.applyLive) {
                         throw new Error(t('Saved preference only — Claude/Antigravity manual sessions manage live approvals in terminal'));
                       }
                     }}
                   />
                 }
                 onAutoApprove={async enabled => { await apiRequest(`/manual/agents/${agent.id}/auto-approve`, {method:'POST',body:JSON.stringify({enabled})}); }}
                 onAddFiles={addFiles}
                 onSend={send}
                 onMemory={() => setMemory({})}
                 onHandOffToOrchestrator={() => void handleHandOffToOrchestrator()}
                 handoffPending={handoffPending}
                 hasContext={messages.length > 0}
                 onHandoffToAgent={(model, reasoning) => setContextHandoffTarget({ model, reasoning })}
                 onApply={applyModel}
               />
             )}
             {Boolean(live) && agent.runtimeType === 'antigravity' && inputReady[agent.id] === false && promptKinds[agent.id] !== 'trust' && !questions.length && !unresolvedQuestion && <p role="status" className="mx-auto mb-2 max-w-4xl px-6 text-xs text-muted-foreground xl:max-w-5xl 2xl:max-w-6xl">{t('Antigravity is starting or waiting for input in Code. Your draft is kept until the CLI is ready.')}{' '}<button type="button" className="font-medium text-foreground underline underline-offset-4" onClick={() => setSurface(conversation.id, 'code')}>{t('View CLI setup')}</button></p>}
          </div>
        </div>
      )}
    </>}
    {handoff && conversation && <ContextTransfer source={handoff} agents={conversation.agents} onClose={() => setHandoff(null)} />}
    {contextHandoffTarget && agent && conversation && (
      <ManualHandoffDialog
        open
        source={agent}
        initialModel={contextHandoffTarget.model}
        initialReasoning={contextHandoffTarget.reasoning}
        canCreateAgent={conversation.agents.length < 30}
        onClose={() => setContextHandoffTarget(null)}
        onExecute={executeContextHandoff}
      />
    )}
    {memory && conversation && <ManualMemory key={conversation.id+':'+(memory.message?.id||'notes')} conversation={conversation} agent={agent} message={memory.message} onClose={()=>setMemory(null)}/>}
    {snapshot?.swarm && agent && (
      <ManualSwarmInspector
        open={swarmInspectorOpen}
        onOpenChange={setSwarmInspectorOpen}
        agentId={agent.id}
        cwd={agent.cwd}
        swarm={snapshot.swarm}
        onRefreshSnapshot={handleRefreshSnapshot}
        tab={swarmInspectorTab}
        onTabChange={setSwarmInspectorTab}
        transcriptStack={swarmTranscriptStack}
        onSelectTranscript={(target) => {
          setSwarmTranscriptStack([target]);
          setSwarmInspectorTab('transcript');
          setSwarmInspectorOpen(true);
        }}
        onPushTranscript={(target) => {
          setSwarmTranscriptStack((prev) => [...prev, target]);
          setSwarmInspectorTab('transcript');
          setSwarmInspectorOpen(true);
        }}
        onPopTranscript={() => setSwarmTranscriptStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev))}
        onJumpTranscriptStack={(index) => setSwarmTranscriptStack((prev) => prev.slice(0, index + 1))}
      />
    )}
    {deleteTarget && <Dialog open onOpenChange={open => { if (!open && pending !== 'close') setDeleteTarget(null); }}><DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>{t('Delete agent?')}</DialogTitle><DialogDescription>{t('This agent’s CLI will stop and its AtrisAgent record will be removed. Provider-owned history and saved project memory are retained.')}</DialogDescription></DialogHeader><div className="break-words rounded-xl border border-border bg-muted/30 p-4 text-sm font-medium">{deleteTarget.name}</div>{error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}<DialogFooter><Button variant="outline" disabled={pending === 'close'} onClick={() => setDeleteTarget(null)}>{t('Cancel')}</Button><Button variant="destructive" disabled={pending === 'close'} onClick={() => close(deleteTarget)}><Trash2 className="mr-2 h-4 w-4" />{pending === 'close' ? t('Removing…') : t('Delete agent')}</Button></DialogFooter></DialogContent></Dialog>}
  </section>;
}

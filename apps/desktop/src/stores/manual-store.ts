import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { apiRequest } from '@/lib/api-client';
import type { TerminalLayout } from '@/components/manual/terminal-layout';
import type {
  ActivityToolKind,
  CodexPermissionMode,
  FullAccessConfirmationScope,
  RuntimeType,
  WorkerAuthority,
  WorkerModelSource,
  WorkerOrigin,
  WorkerOutcome,
  WorkerTermination,
} from '@atris-agent-code/domain';

export const supportsChat = (kind?: string) => ['claude_code', 'codex', 'opencode', 'antigravity'].includes(kind || '');

export interface ManualAgent {
  id: string; conversationId: string; name: string; catalogId: string; runtimeType: RuntimeType;
  reasoning?: string; model: string; accountProfileId: string; providerSessionId: string; cwd: string; createdAt: string;
  codexPermissionMode?: CodexPermissionMode;
  policyRevision?: number;
  autoName?: boolean;
}
export interface ManualConversation { id: string; workspaceId: string; title: string; createdAt: string; agents: ManualAgent[]; mcpMode?: 'local' | 'remote' }
export interface ManualToolSubagent {
  conversationId?: string;
  role?: string;
  typeName?: string;
  model?: string;
  runtimeType?: RuntimeType;
  modelId?: string;
  modelDisplayName?: string;
  origin?: WorkerOrigin;
  authority?: WorkerAuthority;
  modelSource?: WorkerModelSource;
}
export interface ManualToolArtifact {
  path: string;
  title: string;
  summary?: string;
  content?: string;
  requestFeedback?: boolean;
}
export interface ManualToolItem {
  id: string;
  name: string;
  summary: string;
  detail?: string;
  output?: string;
  status: 'running' | 'completed' | 'failed';
  mcpServer?: string;
  mcpTool?: string;
  toolCategory?: 'coordination' | 'subagent' | 'artifact' | 'standard';
  toolKind?: ActivityToolKind;
  labelKey?: string;
  labelParams?: Record<string, string | number>;
  target?: string;
  subagent?: ManualToolSubagent;
  artifact?: ManualToolArtifact;
}
export interface ManualQuestion {
  id: string;
  questions: Array<{
    header: string;
    question: string;
    options: Array<{ label: string; description?: string }>;
    multiple?: boolean;
    custom?: boolean;
    secret?: boolean;
  }>;
  deliveryError?: string;
  nonBlocking?: boolean;
  source?: 'rpc' | 'async_followup' | 'transcript';
}
export interface ManualMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  toolName?: string;
  failed?: boolean;
  question?: ManualQuestion;
  thinking?: string;
  thinkingTokens?: number;
  tools?: ManualToolItem[];
  model?: string;
}
export interface ManualNamingUpdate { conversationId: string; agentId: string; agentName?: string; conversationTitle?: string }
export interface ManualSwarmMember {
  name: string;
  conversationId: string;
  role: 'coordinator' | 'worker';
  model?: string;
  modelId?: string;
  modelDisplayName?: string;
  reasoningLevel?: string;
  modelSource?: WorkerModelSource;
  origin?: WorkerOrigin;
  authority?: WorkerAuthority;
  outcome?: WorkerOutcome;
  cleanedUp?: boolean;
  termination?: WorkerTermination;
  workspaceMode?: 'inherit' | 'share' | 'branch';
  state: 'working' | 'waiting' | 'stopped' | 'killed';
  completedSignaled?: boolean;
  failed?: boolean;
  error?: string;
  statusMessage?: string;
  runtimeType?: RuntimeType;
  accessMode?: 'read-only' | 'workspace-write';
  task?: string;
  threadTitle?: string;
}
export interface ManualSwarmSubagent {
  conversationId: string;
  role: string;
  typeName?: string;
  model?: string;
  task?: string;
  runtimeType?: RuntimeType;
  modelId?: string;
  modelDisplayName?: string;
  reasoningLevel?: string;
  modelSource?: WorkerModelSource;
  origin?: WorkerOrigin;
  authority?: WorkerAuthority;
  outcome?: WorkerOutcome;
  cleanedUp?: boolean;
  termination?: WorkerTermination;
  state: 'alive' | 'stopped' | 'unknown';
}
export interface ManualSwarmThread {
  id: string;
  title: string;
  goal?: string;
  origin?: WorkerOrigin;
  tasks: string[];
}
export interface ManualSwarmSummary {
  title?: string;
  goal?: { title: string; line: string };
  threads?: ManualSwarmThread[];
  members: ManualSwarmMember[];
  subagents: ManualSwarmSubagent[];
  totalBoardCount: number;
  latestBoardSeq: number;
}
export interface ManualSwarmBoardMessage {
  id?: string;
  source?: 'native' | 'managed';
  seq: number;
  agent: string;
  text: string;
  time?: string;
  kind?: string;
}
export interface ManualSwarmBoardResponse {
  messages: ManualSwarmBoardMessage[];
  totalCount: number;
  hasMore: boolean;
  oldestSeq?: number;
  latestSeq?: number;
}
export interface ManualInboxItem {
  id: string;
  text: string;
  delivery: 'queue' | 'steer';
  createdAt?: number;
}
export interface ManualSteerCapabilities {
  mode: 'opencode_v2_inbox' | 'antigravity_alt_m' | 'none';
  queuedMessagesSetting?: 'queue' | 'send-immediately';
}
export interface ManualQueuedPrompt {
  id: string;
  text: string;
  files: File[];
  createdAt: number;
  status: 'queued' | 'sending' | 'error';
  error?: string;
}
export interface ManualBackgroundTask {
  id: string;
  command: string;
  summary?: string;
  status: 'running';
  startedAt?: string;
  isDaemon?: boolean;
  urls?: string[];
  logTail?: string;
  source: 'antigravity' | 'pty';
  pid?: number;
}
export interface ManualChatSnapshot {
  revision: string;
  messages: ManualMessage[];
  recentTools: ManualMessage[];
  questions?: ManualQuestion[];
  autoApprove?: { available: boolean; enabled: boolean; error?: string; reason?: string };
  routeStatus?: { pending: boolean; error?: string };
  inbox?: ManualInboxItem[];
  steerCapabilities?: ManualSteerCapabilities;
  truncated: boolean;
  bound: boolean;
  loading?: boolean;
  naming?: ManualNamingUpdate;
  hasOlder: boolean;
  memoryRevision?: string;
  swarm?: ManualSwarmSummary;
  backgroundTasks?: ManualBackgroundTask[];
}
export type ManualMode = 'choose' | 'manual' | 'orchestrator' | 'planning';
interface ManualState {
  creating: boolean;
  setCreating: (creating: boolean) => void;
  mode: ManualMode;
  conversations: Record<string, ManualConversation[]>;
  activeByWorkspace: Record<string, string>;
  agentByConversation: Record<string, string>;
  surfaceByConversation: Record<string, 'chat' | 'code'>;
  layoutByConversation: Record<string, number>;
  orderByConversation: Record<string, string[]>;
  terminalLayouts: Record<string, TerminalLayout | undefined>;
  setTerminalLayout: (conversationId: string, layout?: TerminalLayout) => void;
  hiddenAgents: Record<string, boolean>;
  acknowledgedActivity: Record<string, string>;
  acknowledgeActivity: (id: string, key: string) => void;
  moveAgent: (conversationId: string, source: string, target: string) => void;
  hideAgent: (id: string, hidden: boolean) => void;
  setLayout: (conversationId: string, panes: number) => void;
  drafts: Record<string, string>;
  // File objects survive workspace unmounts, but must never enter persisted navigation.
  attachments: Record<string, File[]>;
  queuedPrompts: Record<string, ManualQueuedPrompt[]>;
  error: string | null;
  setMode: (mode: ManualMode) => void;
  select: (conversation: ManualConversation) => void;
  selectAgent: (conversationId: string, id: string) => void;
  setSurface: (conversationId: string, surface: 'chat' | 'code') => void;
  setDraft: (id: string, text: string) => void;
  updateAttachments: (id: string, update: (files: File[]) => File[]) => void;
  clearSentDraft: (id: string, draft: string, files: File[]) => void;
  enqueuePrompt: (agentId: string, item: ManualQueuedPrompt) => void;
  removeQueuedPrompt: (agentId: string, itemId: string) => void;
  updateQueuedPrompt: (agentId: string, itemId: string, patch: Partial<ManualQueuedPrompt>) => void;
  clearQueuedPrompts: (agentId: string) => void;
  forgetWorkspace: (workspaceId: string, knownConversations?: ManualConversation[]) => void;
  refresh: (workspaceId: string) => Promise<void>;
  create: (workspaceId: string, title: string | undefined, id: string, isolated?: boolean, mcpMode?: ManualConversation['mcpMode'], mcpAccess?: string) => Promise<ManualConversation>;
  rename: (conversation: ManualConversation, title: string) => Promise<void>;
  applyNaming: (naming?: ManualNamingUpdate) => void;
  addAgent: (conversationId: string, name: string | undefined, catalogId: string, id: string, reasoning?: string) => Promise<ManualAgent>;
  remove: (conversation: ManualConversation) => Promise<void>;
  removeAgent: (agent: ManualAgent) => Promise<void>;
  updateModel: (agent: ManualAgent, catalogId: string, reasoning?: string, live?: boolean) => Promise<ManualAgent>;
  updateCodexPermissions: (agent: ManualAgent, mode: CodexPermissionMode, fullAccessConfirmed: boolean, confirmation?: FullAccessConfirmationScope) => Promise<ManualAgent>;
  addAgents: (conversationId: string, agents: Array<{id: string; name?: string; catalogId: string; reasoning?: string}>) => Promise<ManualAgent[]>;
}
const fetchVersions = new Map<string, number>();
function withoutAgentDrafts(state: ManualState, ids: Set<string>) {
  return {
    drafts: Object.fromEntries(Object.entries(state.drafts).filter(([id]) => !ids.has(id))),
    attachments: Object.fromEntries(Object.entries(state.attachments).filter(([id]) => !ids.has(id))),
    queuedPrompts: Object.fromEntries(Object.entries(state.queuedPrompts).filter(([id]) => !ids.has(id))),
  };
}
export function migrateManualNavigation(persisted: unknown) {
  const previous = (persisted || {}) as Partial<ManualState>;
  return { mode: 'choose' as ManualMode, activeByWorkspace: previous.activeByWorkspace || {},
    agentByConversation: previous.agentByConversation || {}, surfaceByConversation: previous.surfaceByConversation || {} };
}
export const useManualStore = create<ManualState>()(persist((set, get) => ({
  creating: false, setCreating: creating => set({ creating }),
  mode: 'choose', conversations: {}, activeByWorkspace: {}, agentByConversation: {}, surfaceByConversation: {}, drafts: {}, attachments: {}, queuedPrompts: {}, error: null,
  layoutByConversation: {},
  orderByConversation: {}, hiddenAgents: {}, acknowledgedActivity: {},
  acknowledgeActivity: (id, key) => set(state => state.acknowledgedActivity[id] === key ? {} : ({ acknowledgedActivity: { ...state.acknowledgedActivity, [id]: key } })),
  terminalLayouts: {},
  setTerminalLayout: (conversationId, layout) => set(state => ({ terminalLayouts: { ...state.terminalLayouts, [conversationId]: layout } })),
  hideAgent: (id, hidden) => set(state => ({ hiddenAgents: { ...state.hiddenAgents, [id]: hidden } })),
  moveAgent: (conversationId, source, target) => set(state => {
    const agents = Object.values(state.conversations).flat().find(c => c.id === conversationId)?.agents || [];
    const ids = agents.map(a => a.id);
    const order = [...(state.orderByConversation[conversationId] || []).filter(id => ids.includes(id))];
    ids.forEach(id => { if (!order.includes(id)) order.push(id); });
    if (source === target || !order.includes(source) || !order.includes(target)) return {};
    const destination = order.indexOf(target); order.splice(order.indexOf(source), 1); order.splice(destination, 0, source);
    return { orderByConversation: { ...state.orderByConversation, [conversationId]: order }, terminalLayouts: { ...state.terminalLayouts, [conversationId]: undefined } };
  }),
  setLayout: (conversationId, panes) => set(state => ({ layoutByConversation: { ...state.layoutByConversation, [conversationId]: [1, 2, 4].includes(panes) ? panes : 1 } })),
  setMode: mode => set({ mode }),
  select: conversation => set(state => ({ mode: 'manual', activeByWorkspace: { ...state.activeByWorkspace, [conversation.workspaceId]: conversation.id } })),
  selectAgent: (conversationId, id) => set(state => ({ agentByConversation: { ...state.agentByConversation, [conversationId]: id } })),
  setSurface: (conversationId, surface) => set(state => ({ surfaceByConversation: { ...state.surfaceByConversation, [conversationId]: surface } })),
  setDraft: (id, text) => set(state => ({ drafts: { ...state.drafts, [id]: text } })),
  updateAttachments: (id, update) => set(state => {
    if (!Object.values(state.conversations).some(items => items.some(c => c.agents.some(agent => agent.id === id)))) return {};
    // Validate against the latest draft; a thrown batch validation leaves state untouched.
    const files = update(state.attachments[id] || []);
    const { [id]: _previous, ...attachments } = state.attachments;
    return { attachments: files.length ? { ...attachments, [id]: files } : attachments };
  }),
  clearSentDraft: (id, draft, sentFiles) => set(state => {
    // Late send completion must not recreate drafts removed by deletion.
    if (!Object.values(state.conversations).some(items => items.some(c => c.agents.some(agent => agent.id === id)))) return {};
    const files = (state.attachments[id] || []).filter(file => !sentFiles.includes(file));
    const { [id]: _previous, ...attachments } = state.attachments;
    return {
      drafts: state.drafts[id] === draft ? { ...state.drafts, [id]: '' } : state.drafts,
      attachments: files.length ? { ...attachments, [id]: files } : attachments,
    };
  }),
  enqueuePrompt: (agentId, item) => set(state => {
    if (!Object.values(state.conversations).some(items => items.some(c => c.agents.some(agent => agent.id === agentId)))) return {};
    return { queuedPrompts: { ...state.queuedPrompts, [agentId]: [...(state.queuedPrompts[agentId] || []), item] } };
  }),
  removeQueuedPrompt: (agentId, itemId) => set(state => {
    const existing = state.queuedPrompts[agentId];
    if (!existing) return {};
    const next = existing.filter(item => item.id !== itemId);
    const { [agentId]: _previous, ...rest } = state.queuedPrompts;
    return { queuedPrompts: next.length ? { ...rest, [agentId]: next } : rest };
  }),
  updateQueuedPrompt: (agentId, itemId, patch) => set(state => {
    const existing = state.queuedPrompts[agentId];
    if (!existing?.some(item => item.id === itemId)) return {};
    return {
      queuedPrompts: {
        ...state.queuedPrompts,
        [agentId]: existing.map(item => item.id === itemId ? { ...item, ...patch } : item),
      },
    };
  }),
  clearQueuedPrompts: agentId => set(state => {
    if (!(agentId in state.queuedPrompts)) return {};
    const { [agentId]: _previous, ...queuedPrompts } = state.queuedPrompts;
    return { queuedPrompts };
  }),
  applyNaming: naming => {
    if (!naming) return;
    const workspaceId = Object.keys(get().conversations).find(key => get().conversations[key].some(c => c.id === naming.conversationId && c.agents.some(a => a.id === naming.agentId)));
    if (!workspaceId) return; // A late poll must not recreate a deleted conversation/agent.
    const conversation = get().conversations[workspaceId].find(c => c.id === naming.conversationId)!;
    const changed = (naming.conversationTitle && naming.conversationTitle !== conversation.title)
      || (naming.agentName && conversation.agents.some(a => a.id === naming.agentId && a.name !== naming.agentName));
    if (!changed) return;
    fetchVersions.set(workspaceId, (fetchVersions.get(workspaceId) || 0) + 1);
    set(state => ({ conversations: { ...state.conversations, [workspaceId]: state.conversations[workspaceId].map(c => c.id !== naming.conversationId ? c : {
      ...c, title: naming.conversationTitle || c.title,
      agents: c.agents.map(a => a.id === naming.agentId && naming.agentName ? { ...a, name: naming.agentName } : a),
    }) } }));
  },
  forgetWorkspace: (workspaceId, knownConversations = []) => {
    // Confirmed workspace deletion also invalidates older list requests.
    fetchVersions.set(workspaceId, (fetchVersions.get(workspaceId) || 0) + 1);
    set(state => {
      const ids = new Set([...(state.conversations[workspaceId] || []), ...knownConversations.filter(c => c.workspaceId === workspaceId)].flatMap(c => c.agents.map(agent => agent.id)));
      const { [workspaceId]: _conversations, ...conversations } = state.conversations;
      const { [workspaceId]: _active, ...activeByWorkspace } = state.activeByWorkspace;
      return { conversations, activeByWorkspace, ...withoutAgentDrafts(state, ids) };
    });
  },
  refresh: async workspaceId => {
    const version = (fetchVersions.get(workspaceId) || 0) + 1; fetchVersions.set(workspaceId, version);
    try {
      const conversations = await apiRequest<ManualConversation[]>(`/manual/conversations?workspaceId=${encodeURIComponent(workspaceId)}`);
      if (fetchVersions.get(workspaceId) !== version) return;
      set(state => {
        const retained = new Set(conversations.flatMap(c => c.agents.map(agent => agent.id)));
        // Only this workspace's previously loaded agents can be declared orphaned.
        const removed = new Set((state.conversations[workspaceId] || []).flatMap(c => c.agents.map(agent => agent.id)).filter(id => !retained.has(id)));
        return { conversations: { ...state.conversations, [workspaceId]: conversations }, ...withoutAgentDrafts(state, removed), error: null };
      });
    } catch (error) { if (fetchVersions.get(workspaceId) === version) set({ error: error instanceof Error ? error.message : 'Could not load manual conversations.' }); }
  },
  create: async (workspaceId, title, id, isolated = false, mcpMode, mcpAccess) => {
    const conversation = await apiRequest<ManualConversation>('/manual/conversations', { method: 'POST', body: JSON.stringify({ workspaceId, title, id, isolated, mcpMode, mcpAccess }), timeoutMs: 60_000 });
    // Invalidate older hydration before merging this authoritative write response.
    fetchVersions.set(workspaceId, (fetchVersions.get(workspaceId) || 0) + 1);
    set(state => ({ conversations: { ...state.conversations, [workspaceId]: [conversation, ...(state.conversations[workspaceId] || []).filter(c => c.id !== conversation.id)] } }));
    get().select(conversation);
    return conversation;
  },
  rename: async (conversation, title) => {
    const updated = await apiRequest<ManualConversation>(`/manual/conversations/${conversation.id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
    fetchVersions.set(conversation.workspaceId, (fetchVersions.get(conversation.workspaceId) || 0) + 1);
    set(state => ({ conversations: { ...state.conversations, [conversation.workspaceId]: (state.conversations[conversation.workspaceId] || []).map(item => item.id === updated.id ? { ...item, title: updated.title } : item) } }));
  },
  addAgent: async (conversationId, name, catalogId, id, reasoning) => {
    const agent = await apiRequest<ManualAgent>(`/manual/conversations/${conversationId}/agents`, { method: 'POST', body: JSON.stringify({ name, catalogId, id, reasoning }) });
    const workspaceId = Object.keys(get().conversations).find(key => get().conversations[key].some(c => c.id === conversationId));
    if (workspaceId) {
      fetchVersions.set(workspaceId, (fetchVersions.get(workspaceId) || 0) + 1);
      set(state => ({ conversations: { ...state.conversations, [workspaceId]: state.conversations[workspaceId].map(c => c.id === conversationId ? { ...c, agents: [...c.agents.filter(a => a.id !== id), agent] } : c) } }));
    }
    get().selectAgent(conversationId, agent.id);
    return agent;
  },
  updateModel: async (agent, catalogId, reasoning, live) => {
    const updated = await apiRequest<ManualAgent>(`/manual/agents/${agent.id}/model`, { method: 'PATCH', body: JSON.stringify({ catalogId, expectedCatalogId: agent.catalogId, reasoning, live }) });
    const workspaceId = Object.keys(get().conversations).find(key => get().conversations[key].some(c => c.id === agent.conversationId));
    if (workspaceId) {
      fetchVersions.set(workspaceId, (fetchVersions.get(workspaceId) || 0) + 1);
      set(state => ({ conversations: { ...state.conversations, [workspaceId]: state.conversations[workspaceId].map(c => c.id === agent.conversationId ? { ...c, agents: c.agents.map(item => item.id === agent.id ? updated : item) } : c) } }));
    }
    return updated;
  },
  updateCodexPermissions: async (agent, mode, fullAccessConfirmed, confirmation) => {
    const updated = await apiRequest<ManualAgent>(`/manual/agents/${agent.id}/permissions`, { method:'PATCH', body:JSON.stringify({
      mode, expectedMode: agent.codexPermissionMode || null, fullAccessConfirmed,
      fullAccessConfirmation: confirmation && { ...confirmation, policyRevision: (agent.policyRevision ?? 1) + 1 },
    }) });
    const workspaceId = Object.keys(get().conversations).find(key => get().conversations[key].some(c => c.id === agent.conversationId));
    if (workspaceId) {
      fetchVersions.set(workspaceId, (fetchVersions.get(workspaceId) || 0) + 1);
      set(state => ({conversations:{...state.conversations, [workspaceId]:state.conversations[workspaceId].map(c => c.id === agent.conversationId ? {...c, agents:c.agents.map(item => item.id === agent.id ? updated : item)} : c)}}));
    }
    return updated;
  },
  removeAgent: async agent => {
    const workspaceId = Object.keys(get().conversations).find(key => get().conversations[key].some(c => c.id === agent.conversationId));
    try {
      await apiRequest(`/manual/agents/${agent.id}`, { method: 'DELETE' });
    } catch (error) {
      const status = typeof error === 'object' && error !== null && 'status' in error ? (error as { status?: number }).status : undefined;
      if (status !== 404) {
        if (workspaceId) void get().refresh(workspaceId);
        throw error;
      }
    }
    if (!workspaceId) {
      set(state => withoutAgentDrafts(state, new Set([agent.id])));
      return;
    }
    fetchVersions.set(workspaceId, (fetchVersions.get(workspaceId) || 0) + 1);
    set(state => {
      const current = state.conversations[workspaceId].find(c => c.id === agent.conversationId);
      const order = state.orderByConversation[agent.conversationId] || [];
      const ordered = current ? [...current.agents].sort((a,b) => (order.includes(a.id) ? order.indexOf(a.id) : 999) - (order.includes(b.id) ? order.indexOf(b.id) : 999)) : [];
      const index = ordered.findIndex(item => item.id === agent.id);
      const nextVisible = [...ordered.slice(index + 1), ...ordered.slice(0, index)].find(item => item.id !== agent.id && !state.hiddenAgents[item.id]);
      const conversations = state.conversations[workspaceId].map(c => c.id === agent.conversationId ? { ...c, agents: c.agents.filter(item => item.id !== agent.id) } : c);
      const { [agent.id]: _hidden, ...hiddenAgents } = state.hiddenAgents;
      const { [agent.id]: _ack, ...acknowledgedActivity } = state.acknowledgedActivity;
      return { conversations: { ...state.conversations, [workspaceId]: conversations }, ...withoutAgentDrafts(state, new Set([agent.id])), hiddenAgents, acknowledgedActivity,
        terminalLayouts: { ...state.terminalLayouts, [agent.conversationId]: undefined },
        agentByConversation: { ...state.agentByConversation, [agent.conversationId]: state.agentByConversation[agent.conversationId] === agent.id ? nextVisible?.id || '' : state.agentByConversation[agent.conversationId] },
        orderByConversation: { ...state.orderByConversation, [agent.conversationId]: (state.orderByConversation[agent.conversationId] || []).filter(id => id !== agent.id) } };
    });
  },
  remove: async conversation => {
    try {
      await apiRequest(`/manual/conversations/${conversation.id}`, { method: 'DELETE' });
    } catch (error) {
      const status = typeof error === 'object' && error !== null && 'status' in error ? (error as { status?: number }).status : undefined;
      if (status !== 404) {
        void get().refresh(conversation.workspaceId);
        throw error;
      }
    }
    fetchVersions.set(conversation.workspaceId, (fetchVersions.get(conversation.workspaceId) || 0) + 1);
    set(state => {
      const { [conversation.workspaceId]: selected, ...others } = state.activeByWorkspace;
      // Include agents added while the delete request was in flight.
      const ids = new Set([...conversation.agents, ...(state.conversations[conversation.workspaceId]?.find(item => item.id === conversation.id)?.agents || [])].map(agent => agent.id));
      return { conversations: { ...state.conversations, [conversation.workspaceId]: (state.conversations[conversation.workspaceId] || []).filter(item => item.id !== conversation.id) },
        ...withoutAgentDrafts(state, ids),
        activeByWorkspace: selected === conversation.id ? others : state.activeByWorkspace, mode: selected === conversation.id ? 'choose' : state.mode };
    });
  },
  addAgents: async (conversationId, inputs) => {
    const agents = await apiRequest<ManualAgent[]>(`/manual/conversations/${conversationId}/agents`, { method: 'POST', body: JSON.stringify({ agents: inputs }) });
    const workspaceId = Object.keys(get().conversations).find(key => get().conversations[key].some(c => c.id === conversationId));
    if (workspaceId) {
      fetchVersions.set(workspaceId, (fetchVersions.get(workspaceId) || 0) + 1);
      const ids = new Set(agents.map(agent => agent.id));
      set(state => ({ conversations: { ...state.conversations, [workspaceId]: state.conversations[workspaceId].map(c => c.id === conversationId ? { ...c, agents: [...c.agents.filter(agent => !ids.has(agent.id)), ...agents] } : c) } }));
    }
    if (agents[0]) get().selectAgent(conversationId, agents[0].id);
    return agents;
  },
}), { name: 'atris-manual-navigation', version: 1,
  migrate: migrateManualNavigation,
   partialize: state => ({ mode: state.mode, activeByWorkspace: state.activeByWorkspace, agentByConversation: state.agentByConversation, surfaceByConversation: state.surfaceByConversation, layoutByConversation: state.layoutByConversation, orderByConversation: state.orderByConversation, hiddenAgents: state.hiddenAgents, terminalLayouts: state.terminalLayouts, acknowledgedActivity: state.acknowledgedActivity }) }));

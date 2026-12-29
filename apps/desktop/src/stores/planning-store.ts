import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import { apiRequest } from '@/lib/api-client';

export type PlanSyncState = 'saved' | 'saving' | 'synced' | 'syncing' | 'offline' | 'error' | 'no_board';

export function planSyncLabel(state: PlanSyncState): string {
  switch (state) {
    case 'saved':
    case 'no_board':
      return 'Saved';
    case 'saving':
      return 'Saving…';
    case 'synced':
      return 'Synced';
    case 'syncing':
      return 'Syncing…';
    case 'offline':
      return 'Offline — will sync';
    case 'error':
      return 'Sync issue';
  }
}

export function planSyncLabelWithQueue(state: PlanSyncState, pendingOps?: number): string {
  if (pendingOps && pendingOps > 0) {
    if (state === 'offline') return `Offline — ${pendingOps} queued`;
    if (state === 'syncing') return `Syncing ${pendingOps}…`;
  }
  return planSyncLabel(state);
}

export function planSyncDotClass(state: PlanSyncState): string {
  switch (state) {
    case 'saved':
    case 'synced':
    case 'no_board':
      return 'bg-emerald-500';
    case 'saving':
    case 'syncing':
    case 'offline':
      return 'bg-amber-500';
    case 'error':
      return 'bg-destructive';
  }
}

export interface PlanExecutionRecord {
  executionId: string;
  target: 'manual' | 'orchestrator';
  targetId: string | null;
  createdAt: string;
  boardRevision: string | null;
  planRevision: string | null;
  sharedRevision?: number | null;
}

export interface PlanningCollaborator {
  userId: string;
  displayName: string;
  email: string;
  avatarUrl?: string | null;
  color: string;
  role: 'owner' | 'editor' | 'viewer';
}

export interface PlanningSyncMetadata {
  mode: 'auto';
  lastSyncedAt?: string | null;
  serverRevision?: number | null;
  pendingOps: number;
}

export type PlanningBoardVerdict = 'pass' | 'warn' | 'fail' | 'info';

export interface PlanningBoardAuthor {
  userId: string;
  displayName: string;
  avatarUrl?: string | null;
  agentModel?: string;
}

export interface PlanningBoardItemUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  model?: string;
  provider?: string;
}

export type TimelineViewMode = 'detailed' | 'compact' | 'schedule';
export type TimelineScheduleVariant = 'gantt' | 'swimlane' | 'calendar';

export interface PlanningBoardItemMeta {
  commitRef?: string;
  branch?: string;
  testSummary?: string;
  verdict?: PlanningBoardVerdict;
  tags?: string[];
  usage?: PlanningBoardItemUsage;
  durationMs?: number;
  startedAt?: string;
  // Rules
  severity?: 'must' | 'should' | 'info';
  scope?: string[];
  enforcement?: string;
  // Risks
  impact?: 'low' | 'medium' | 'high' | 'critical';
  likelihood?: 'low' | 'medium' | 'high';
  mitigation?: string;
  killSwitch?: string;
  // Decisions
  decisionState?: 'proposed' | 'accepted' | 'superseded' | 'rejected';
  rationale?: string;
  alternatives?: string[];
  // Metrics
  metric?: { value: string; target?: string; unit?: string; trend?: 'up' | 'down' | 'flat'; progress?: number };
  // Roadmap
  phase?: string;
  targetDate?: string;
  progress?: number;
}

export interface PlanningBoardAttachment {
  id: string;
  path: string;
  remoteUrl?: string;
  caption?: string;
  width?: number;
  height?: number;
  sha256?: string;
}

export interface PlanningDocument {
  id: string; workspaceId: string; title: string; status: 'draft' | 'ready';
  createdAt: string; updatedAt: string; pinned: boolean; archivedAt: string | null;
  schemaVersion?: 1 | 2;
  collaborators?: PlanningCollaborator[];
  sync?: PlanningSyncMetadata;
}
export interface PlanningFile { path: string; byteSize: number; mimeType: string }
export interface LinkedSharedPlanSummary {
  id: string;
  title: string;
  status?: 'draft' | 'ready';
  role: 'owner' | 'editor' | 'viewer';
  revision?: number;
  updatedAt?: string;
  pending?: boolean;
  localPlanId?: string | null;
  memberCount?: number;
  memberPreview?: Array<{ email: string; name?: string | null; avatarUrl?: string | null }>;
}
export interface DocumentVersion { path: string; content: string; revision: string }
export interface PlanningDraft { content: string; baseContent: string; baseRevision: string }
export interface PlanningSource { workspaceId: string; planId: string; executionId: string; snapshotPath: string }
export type PlanningBoardKind = 'section' | 'gallery' | 'comparison' | 'checklist' | 'research' | 'note' | 'timeline' | 'rules' | 'risks' | 'decisions' | 'metrics' | 'roadmap';
export type PlanningBoardStatus = 'idea' | 'in-progress' | 'review' | 'done' | 'blocked';
export type PlanningBoardCompareMode = 'slider' | 'side-by-side';
export interface PlanningBoardMedia { path: string; alt?: string; label?: string }
export interface PlanningBoardCompare { mode: PlanningBoardCompareMode; before: string; after: string }
export interface PlanningBoardItem {
  id: string; title: string; status?: PlanningBoardStatus; body?: string;
  media?: PlanningBoardMedia[]; compare?: PlanningBoardCompare; prompt?: string; source?: string;
  createdAt?: string; updatedAt?: string; createdBy?: PlanningBoardAuthor; updatedBy?: PlanningBoardAuthor;
  meta?: PlanningBoardItemMeta; attachments?: PlanningBoardAttachment[];
  corrupt?: boolean; bodyError?: string;
}
export interface PlanningBoardSection {
  id: string; title: string; kind: PlanningBoardKind; status?: PlanningBoardStatus;
  summary?: string; cover?: string; body?: string;
  children?: PlanningBoardSection[]; items?: PlanningBoardItem[];
  corrupt?: boolean; bodyError?: string;
}
export interface PlanningBoardHealthError {
  nodeId: string;
  kind: 'section' | 'item';
  title: string;
  bodyPath?: string;
  error: string;
}
export interface PlanningBoardHealth {
  corruptCount: number;
  errors: PlanningBoardHealthError[];
}
export type PlanningCoverFit = 'cover' | 'logo' | 'contain';
export type PlanningNavFont = 'inherit' | 'sans' | 'editorial' | 'mono' | 'display' | 'rounded';
export type PlanningNavSize = 'xs' | 'sm' | 'md' | 'lg';
export type PlanningNavWeight = 'normal' | 'medium' | 'semibold' | 'bold';

export interface PlanningAppearance {
  font: 'sans' | 'editorial' | 'mono';
  accent: 'default' | 'blue' | 'sage' | 'amber' | 'rose';
  density: 'comfortable' | 'compact';
  navFont?: PlanningNavFont;
  navSize?: PlanningNavSize;
  navWeight?: PlanningNavWeight;
}

export interface PlanningBoard {
  schemaVersion: 1 | 2;
  planId: string;
  updatedAt: string;
  title?: string;
  summary?: string;
  cover?: string;
  coverFit?: PlanningCoverFit;
  navLabel?: string;
  versionLabel?: string;
  appearance?: PlanningAppearance;
  sections: PlanningBoardSection[];
  boardHealth?: PlanningBoardHealth;
}
export interface PlanningBoardVersion { board: PlanningBoard; revision: string }
export interface PlanningHistoryEntry {
  id: string;
  kind: 'board' | 'document';
  targetPath: string;
  createdAt: string;
  source?: string;
  summary?: string;
  byteSize?: number;
  revision?: string;
}
export interface PlanningHistoryDetail extends PlanningHistoryEntry {
  content?: string;
  board?: PlanningBoard;
}
export type PlanningRepairMode = 'sanitize' | 'restore_history' | 'rebuild_from_plan';
export interface PlanningRepairResult {
  repaired: boolean;
  mode: PlanningRepairMode;
  board?: PlanningBoardVersion | null;
  document?: DocumentVersion | null;
  backupId?: string;
  message?: string;
}
export interface PlanningLocation {
  path: string[]; itemId: string | null; query: string; status: PlanningBoardStatus | '';
  view: 'board' | 'document' | 'timeline' | 'history'; documentPath: string; scroll: Record<string, number>;
  appearance?: PlanningAppearance;
  comparisonDrafts?: Record<string, { before: string; after: string }>;
}
export const emptyPlanningLocation = (): PlanningLocation => ({ path: [], itemId: null, query: '', status: '', view: 'board', documentPath: 'plan.md', scroll: {} });
export const boardApi = (workspaceId: string, planId: string) => `${planApi(workspaceId, planId)}/board`;
export const isSharedPlanningWorkspace = (workspaceId?: string) => Boolean(workspaceId?.startsWith('shared:'));
export const sharedPlanningWorkspace = (userId: string, workspaceId: string) => 'shared:' + userId + ':' + workspaceId;
export function planApi(workspaceId: string, planId?: string) {
  const shared = isSharedPlanningWorkspace(workspaceId);
  const id = shared ? workspaceId.slice(workspaceId.indexOf(':', 7) + 1) : workspaceId;
  return (shared ? '/planning-share-workspaces/' : '/workspaces/') + encodeURIComponent(id) + '/plans' +
    (planId ? '/' + encodeURIComponent(planId) : '');
}
export async function listPlanHistory(workspaceId: string, planId: string, path?: string): Promise<PlanningHistoryEntry[]> {
  const query = path ? `?path=${encodeURIComponent(path)}` : '';
  const res = await apiRequest<PlanningHistoryEntry[] | { entries?: PlanningHistoryEntry[] }>(`${planApi(workspaceId, planId)}/history${query}`);
  return Array.isArray(res) ? res : res?.entries || [];
}
export async function readPlanHistoryEntry(workspaceId: string, planId: string, entryId: string): Promise<PlanningHistoryDetail> {
  return apiRequest<PlanningHistoryDetail>(`${planApi(workspaceId, planId)}/history/${encodeURIComponent(entryId)}`);
}
export async function restorePlanHistoryEntry(
  workspaceId: string,
  planId: string,
  entryId: string,
  expectedRevision?: string | null,
  nodeId?: string,
): Promise<{ restored: boolean; board?: PlanningBoardVersion | null; document?: DocumentVersion | null }> {
  return apiRequest(`${planApi(workspaceId, planId)}/history/${encodeURIComponent(entryId)}/restore`, {
    method: 'POST',
    body: JSON.stringify({
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      ...(nodeId ? { nodeId } : {}),
    }),
  });
}
export async function repairPlan(
  workspaceId: string,
  planId: string,
  payload: { mode: PlanningRepairMode; path?: string; nodeId?: string },
): Promise<PlanningRepairResult> {
  return apiRequest<PlanningRepairResult>(`${planApi(workspaceId, planId)}/repair`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}
export async function patchPlanBoard(
  workspaceId: string,
  planId: string,
  payload: { expectedRevision: string | null; edits: unknown[] },
): Promise<PlanningBoardVersion> {
  return apiRequest<PlanningBoardVersion>(boardApi(workspaceId, planId), {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}
export async function renamePlanFile(
  workspaceId: string,
  planId: string,
  payload: { fromPath: string; toPath: string; expectedRevision?: string | null },
): Promise<{ oldPath: string; newPath: string; file: PlanningFile; updatedReferences?: { board: boolean; documents: string[] }; revision?: string }> {
  return apiRequest(`${planApi(workspaceId, planId)}/files/rename`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}
export async function deletePlanFile(
  workspaceId: string,
  planId: string,
  filePath: string,
  expectedRevision?: string | null,
): Promise<{ deleted: true; path: string; updatedBoard?: boolean; revision?: string }> {
  const query = new URLSearchParams({ path: filePath });
  if (expectedRevision) query.set('expectedRevision', expectedRevision);
  return apiRequest(`${planApi(workspaceId, planId)}/files?${query.toString()}`, {
    method: 'DELETE',
  });
}
export const documentKey = (workspaceId: string, planId: string, path: string) => JSON.stringify([workspaceId, planId, path]);
interface PlanningState {
  plans: Record<string, PlanningDocument[]>;
  linkedPlans: Record<string, LinkedSharedPlanSummary[]>;
  activeByWorkspace: Record<string, string | null>;
  linkedPlanByWorkspace: Record<string, string | null>;
  groups: Record<string, boolean>;
  widths: Record<string, number>;
  navWidths: Record<string, number>;
  chatHidden: Record<string, boolean>;
  drafts: Record<string, PlanningDraft>;
  sources: Record<string, PlanningSource>;
  handoffIds: Record<string, string>;
  locations: Record<string, PlanningLocation>;
  sharedMediaVersion: Record<string, number>;
  timelineViewMode: TimelineViewMode;
  timelineScheduleVariant: TimelineScheduleVariant;
  lastViewedRevisions: Record<string, number>;
  errors: Record<string, string>;
  loading: Record<string, boolean>;
  creating: boolean;
  setCreating(value: boolean): void;
  setTimelineViewMode(mode: TimelineViewMode): void;
  setTimelineScheduleVariant(variant: TimelineScheduleVariant): void;
  markLinkedPlanViewed(sharedPlanId: string, revision: number): void;
  bumpSharedMediaVersion(planId: string): void;
  select(workspaceId: string, planId: string | null): void;
  selectLinkedPlan(workspaceId: string, sharedPlanId: string | null): void;
  toggleGroup(workspaceId: string, group: string): void;
  setWidth(workspaceId: string, width: number): void;
  setNavWidth(key: string, width: number): void;
  setChatHidden(workspaceId: string, hidden: boolean): void;
  setLocation(key: string, patch: Partial<PlanningLocation>): void;
  setDraft(key: string, draft: PlanningDraft): void;
  clearDraft(key: string, expectedContent?: string): void;
  clearWorkspaceDrafts(workspaceId: string, planId?: string): void;
  rememberSource(target: string, id: string, source: PlanningSource): void;
  prepareHandoff(fingerprint: string): string;
  acknowledgeHandoff(fingerprint: string, id: string): void;
  refresh(workspaceId: string): Promise<void>;
  refreshLinked(userId: string | undefined, workspaceId: string): Promise<LinkedSharedPlanSummary[]>;
  linkSharedPlan(userId: string, workspaceId: string, sharedPlanId: string, localPlanId?: string | null): Promise<void>;
  unlinkSharedPlan(userId: string, workspaceId: string, sharedPlanId: string): Promise<void>;
  create(workspaceId: string, title: string, content?: string): Promise<PlanningDocument>;
  update(workspaceId: string, planId: string, patch: Partial<PlanningDocument>): Promise<void>;
  remove(workspaceId: string, planId: string): Promise<void>;
}

function matchesPlanKey(key: string, workspaceId: string, planId: string): boolean {
  if (key === `${workspaceId}:${planId}` || key.startsWith(`${workspaceId}:${planId}:`)) {
    return true;
  }
  try {
    const parsed = JSON.parse(key);
    return Array.isArray(parsed) && parsed[0] === workspaceId && parsed[1] === planId;
  } catch {
    return false;
  }
}
function createDebouncedPlanningStorage(): StateStorage {
  const pending = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (typeof window === 'undefined' || !window.localStorage) return;
    for (const [key, value] of pending) {
      try { window.localStorage.setItem(key, value); } catch { /* Ignore storage quota errors on huge drafts. */ }
    }
    pending.clear();
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
  }
  return {
    getItem: (name) => {
      if (pending.has(name)) return pending.get(name)!;
      if (typeof window === 'undefined' || !window.localStorage) return null;
      try { return window.localStorage.getItem(name); } catch { return null; }
    },
    setItem: (name, value) => {
      pending.set(name, value);
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, 450);
      if (typeof timer === 'object' && timer && 'unref' in timer) {
        (timer as { unref?: () => void }).unref?.();
      }
    },
    removeItem: (name) => {
      pending.delete(name);
      if (typeof window === 'undefined' || !window.localStorage) return;
      try { window.localStorage.removeItem(name); } catch { /* ignore */ }
    },
  };
}

const generations = new Map<string, number>();
const linkedGenerations = new Map<string, number>();
export const usePlanningStore = create<PlanningState>()(persist((set, get) => ({
  plans: {}, linkedPlans: {}, activeByWorkspace: {}, linkedPlanByWorkspace: {}, groups: {}, widths: {}, navWidths: {}, chatHidden: {}, drafts: {}, sources: {}, handoffIds: {}, locations: {}, sharedMediaVersion: {}, timelineViewMode: 'detailed', timelineScheduleVariant: 'gantt', lastViewedRevisions: {}, errors: {}, loading: {}, creating: false,
  setCreating: creating => set({ creating }),
  setTimelineViewMode: timelineViewMode => set({ timelineViewMode }),
  setTimelineScheduleVariant: timelineScheduleVariant => set({ timelineScheduleVariant }),
  markLinkedPlanViewed: (sharedPlanId, revision) => set(state => {
    if (state.lastViewedRevisions[sharedPlanId] === revision) return state;
    return { lastViewedRevisions: { ...state.lastViewedRevisions, [sharedPlanId]: Math.max(state.lastViewedRevisions[sharedPlanId] ?? 0, revision) } };
  }),
  bumpSharedMediaVersion: (planId) => set((state) => ({
    sharedMediaVersion: { ...state.sharedMediaVersion, [planId]: (state.sharedMediaVersion[planId] ?? 0) + 1 },
  })),
  select: (workspaceId, planId) => set(state => ({
    activeByWorkspace: { ...state.activeByWorkspace, [workspaceId]: planId },
    linkedPlanByWorkspace: { ...state.linkedPlanByWorkspace, [workspaceId]: null },
  })),
  selectLinkedPlan: (workspaceId, sharedPlanId) => set(state => ({
    activeByWorkspace: sharedPlanId ? { ...state.activeByWorkspace, [workspaceId]: null } : state.activeByWorkspace,
    linkedPlanByWorkspace: { ...state.linkedPlanByWorkspace, [workspaceId]: sharedPlanId },
  })),
  toggleGroup: (workspaceId, group) => set(state => { const key = `${workspaceId}:${group}`; return { groups: { ...state.groups, [key]: !state.groups[key] } }; }),
  setWidth: (workspaceId, width) => set(state => ({ widths: { ...state.widths, [workspaceId]: Math.max(320, Math.min(640, width)) } })),
  setNavWidth: (key, width) => set(state => ({ navWidths: { ...state.navWidths, [key]: Math.max(176, Math.min(380, Math.round(width))) } })),
  setChatHidden: (workspaceId, hidden) => set(state => ({ chatHidden: { ...state.chatHidden, [workspaceId]: hidden } })),
  setLocation: (key, patch) => set(state => ({ locations: { ...state.locations, [key]: { ...emptyPlanningLocation(), ...state.locations[key], ...patch } } })),
  setDraft: (key, draft) => set(state => ({ drafts: { ...state.drafts, [key]: draft } })),
  clearDraft: (key, expectedContent) => set(state => {
    if (expectedContent !== undefined && state.drafts[key]?.content !== expectedContent) return state;
    return { drafts: Object.fromEntries(Object.entries(state.drafts).filter(([id]) => id !== key)) };
  }),
  clearWorkspaceDrafts: (workspaceId, planId) => set(state => ({
    drafts: Object.fromEntries(Object.entries(state.drafts).filter(([key]) => {
      try {
        const parsed = JSON.parse(key) as [string, string, string];
        if (parsed[0] !== workspaceId) return true;
        if (planId !== undefined && parsed[1] !== planId) return true;
        return false;
      } catch {
        return true;
      }
    })),
  })),
  rememberSource: (target, id, source) => set(state => ({ sources: { ...state.sources, [`${target}:${id}`]: source } })),
  prepareHandoff: fingerprint => {
    const previous = get().handoffIds[fingerprint]; if (previous) return previous;
    const id = crypto.randomUUID(); set(state => ({ handoffIds: { ...state.handoffIds, [fingerprint]: id } })); return id;
  },
  acknowledgeHandoff: (fingerprint, id) => set(state => state.handoffIds[fingerprint] !== id ? state : { handoffIds: Object.fromEntries(Object.entries(state.handoffIds).filter(([key]) => key !== fingerprint)) }),
  refresh: async workspaceId => {
    const generation = (generations.get(workspaceId) || 0) + 1; generations.set(workspaceId, generation);
    set(state => ({ loading: { ...state.loading, [workspaceId]: true } }));
    try {
      const plans = await apiRequest<PlanningDocument[]>(planApi(workspaceId));
      if (generations.get(workspaceId) !== generation) return;
      set(state => ({ plans: { ...state.plans, [workspaceId]: plans }, errors: { ...state.errors, [workspaceId]: '' }, loading: { ...state.loading, [workspaceId]: false } }));
    } catch (error) {
      if (generations.get(workspaceId) === generation) set(state => ({ errors: { ...state.errors, [workspaceId]: error instanceof Error ? error.message : 'Could not load plans.' }, loading: { ...state.loading, [workspaceId]: false } }));
    }
  },
  refreshLinked: async (userId, workspaceId) => {
    const generation = (linkedGenerations.get(workspaceId) || 0) + 1;
    linkedGenerations.set(workspaceId, generation);
    if (!userId) {
      set(state => ({ linkedPlans: { ...state.linkedPlans, [workspaceId]: [] } }));
      return [];
    }
    try {
      const linked = await apiRequest<LinkedSharedPlanSummary[]>(planApi(sharedPlanningWorkspace(userId, workspaceId)));
      if (linkedGenerations.get(workspaceId) !== generation) return get().linkedPlans[workspaceId] || [];
      const list = Array.isArray(linked) ? linked : [];
      set(state => ({ linkedPlans: { ...state.linkedPlans, [workspaceId]: list } }));
      return list;
    } catch {
      return get().linkedPlans[workspaceId] || [];
    }
  },
  linkSharedPlan: async (userId, workspaceId, sharedPlanId, localPlanId) => {
    await apiRequest(planApi(sharedPlanningWorkspace(userId, workspaceId), sharedPlanId) + '/link', {
      method: 'POST',
      ...(localPlanId ? { body: JSON.stringify({ localPlanId }) } : {}),
    });
    await get().refreshLinked(userId, workspaceId);
  },
  unlinkSharedPlan: async (userId, workspaceId, sharedPlanId) => {
    await apiRequest(planApi(sharedPlanningWorkspace(userId, workspaceId), sharedPlanId) + '/link', {
      method: 'DELETE',
    });
    set(state => ({
      linkedPlans: {
        ...state.linkedPlans,
        [workspaceId]: (state.linkedPlans[workspaceId] || []).filter(item => item.id !== sharedPlanId),
      },
      linkedPlanByWorkspace: state.linkedPlanByWorkspace[workspaceId] === sharedPlanId
        ? { ...state.linkedPlanByWorkspace, [workspaceId]: null }
        : state.linkedPlanByWorkspace,
    }));
  },
  create: async (workspaceId, title, content) => {
    const plan = await apiRequest<PlanningDocument>(`${planApi(workspaceId)}${content === undefined ? '' : '/import'}`, { method: 'POST', body: JSON.stringify({ id: crypto.randomUUID(), title, ...(content === undefined ? {} : { content }) }) });
    generations.set(workspaceId, (generations.get(workspaceId) || 0) + 1);
    set(state => ({ plans: { ...state.plans, [workspaceId]: [plan, ...(state.plans[workspaceId] || [])] }, activeByWorkspace: { ...state.activeByWorkspace, [workspaceId]: plan.id }, creating: false, loading: { ...state.loading, [workspaceId]: false } }));
    return plan;
  },
  update: async (workspaceId, planId, patch) => {
    const plan = await apiRequest<PlanningDocument>(planApi(workspaceId, planId), { method: 'PATCH', body: JSON.stringify(patch) });
    generations.set(workspaceId, (generations.get(workspaceId) || 0) + 1);
    set(state => ({ plans: { ...state.plans, [workspaceId]: (state.plans[workspaceId] || []).map(item => item.id === plan.id ? plan : item) }, loading: { ...state.loading, [workspaceId]: false } }));
  },
  remove: async (workspaceId, planId) => {
    await apiRequest(planApi(workspaceId, planId), { method: 'DELETE' });
    generations.set(workspaceId, (generations.get(workspaceId) || 0) + 1);
    set(state => ({
      plans: { ...state.plans, [workspaceId]: (state.plans[workspaceId] || []).filter(item => item.id !== planId) },
      activeByWorkspace: state.activeByWorkspace[workspaceId] === planId
        ? { ...state.activeByWorkspace, [workspaceId]: null }
        : state.activeByWorkspace,
      drafts: Object.fromEntries(Object.entries(state.drafts).filter(([key]) => !matchesPlanKey(key, workspaceId, planId))),
      locations: Object.fromEntries(Object.entries(state.locations).filter(([key]) => !matchesPlanKey(key, workspaceId, planId))),
      loading: { ...state.loading, [workspaceId]: false },
    }));
  },
}), {
  name: 'atris-planning-workspace', version: 1,
  storage: createJSONStorage(() => createDebouncedPlanningStorage()),
  partialize: ({ activeByWorkspace, linkedPlanByWorkspace, groups, widths, navWidths, chatHidden, drafts, sources, handoffIds, locations, timelineViewMode, timelineScheduleVariant, lastViewedRevisions }) => ({ activeByWorkspace, linkedPlanByWorkspace, groups, widths, navWidths, chatHidden, drafts, sources, handoffIds, locations, timelineViewMode, timelineScheduleVariant, lastViewedRevisions }),
}));

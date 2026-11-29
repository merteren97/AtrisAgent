import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { apiRequest } from '@/lib/api-client';
import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '@/lib/secure-storage';
import { useManualStore, type ManualConversation } from './manual-store';

export interface Workspace {
  id: string;
  name: string;
  path: string;
  gitInitialized?: boolean;
  lastOpenedAt?: string | null;
  lastTeamTemplateId?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

interface WorkspaceState {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  lastMissionByWorkspace: Record<string, string>;
  workspaceOrder: string[];
  pinnedWorkspaceIds: string[];
  loading: boolean;
  error: string | null;
  fetchWorkspaces: () => Promise<void>;
  createWorkspace: (name: string, path: string, gitInitialized?: boolean) => Promise<Workspace | null>;
  addWorkspace: (workspace: Workspace) => void;
  setActiveWorkspace: (id: string) => void;
  togglePinWorkspace: (workspaceId: string) => void;
  moveWorkspace: (sourceId: string, targetId: string, position: 'before' | 'after') => void;
  stepWorkspace: (workspaceId: string, direction: -1 | 1) => void;
  rememberMission: (workspaceId: string, missionId: string) => void;
  forgetMission: (workspaceId: string, missionId: string) => void;
  removeWorkspace: (id: string, removeMemory?: boolean) => Promise<void>;
  clearError: () => void;
}

export function orderWorkspaces(
  workspaces: Workspace[],
  workspaceOrder: string[],
  pinnedWorkspaceIds: string[],
): Workspace[] {
  if (workspaces.length === 0) return [];

  const orderIndex = new Map<string, number>();
  for (const id of workspaceOrder) {
    if (!orderIndex.has(id)) orderIndex.set(id, orderIndex.size);
  }

  const pinnedIndex = new Map<string, number>();
  for (const id of pinnedWorkspaceIds) {
    if (!pinnedIndex.has(id)) pinnedIndex.set(id, pinnedIndex.size);
  }

  const originalIndex = new Map<string, number>();
  workspaces.forEach((ws, idx) => originalIndex.set(ws.id, idx));

  const pinned: Workspace[] = [];
  const unpinned: Workspace[] = [];
  for (const ws of workspaces) {
    if (pinnedIndex.has(ws.id)) pinned.push(ws);
    else unpinned.push(ws);
  }

  pinned.sort((a, b) => {
    const aOrder = orderIndex.get(a.id);
    const bOrder = orderIndex.get(b.id);
    if (aOrder !== undefined && bOrder !== undefined) return aOrder - bOrder;
    if (aOrder !== undefined) return -1;
    if (bOrder !== undefined) return 1;
    const aPin = pinnedIndex.get(a.id)!;
    const bPin = pinnedIndex.get(b.id)!;
    if (aPin !== bPin) return aPin - bPin;
    return (originalIndex.get(a.id) ?? 0) - (originalIndex.get(b.id) ?? 0);
  });

  unpinned.sort((a, b) => {
    const aOrder = orderIndex.get(a.id);
    const bOrder = orderIndex.get(b.id);
    if (aOrder !== undefined && bOrder !== undefined) return aOrder - bOrder;
    if (aOrder !== undefined) return -1;
    if (bOrder !== undefined) return 1;
    return (originalIndex.get(a.id) ?? 0) - (originalIndex.get(b.id) ?? 0);
  });

  return [...pinned, ...unpinned];
}

export function migrateWorkspaceStoreState(persistedState: unknown, version: number) {
  const state = (persistedState && typeof persistedState === 'object' ? persistedState : {}) as Record<string, unknown>;
  if (version < 3) {
    return {
      ...state,
      activeWorkspaceId: typeof state.activeWorkspaceId === 'string' || state.activeWorkspaceId === null
        ? state.activeWorkspaceId
        : null,
      lastMissionByWorkspace: state.lastMissionByWorkspace && typeof state.lastMissionByWorkspace === 'object'
        ? (state.lastMissionByWorkspace as Record<string, string>)
        : {},
      workspaceOrder: Array.isArray(state.workspaceOrder)
        ? state.workspaceOrder.filter((id): id is string => typeof id === 'string')
        : [],
      pinnedWorkspaceIds: Array.isArray(state.pinnedWorkspaceIds)
        ? state.pinnedWorkspaceIds.filter((id): id is string => typeof id === 'string')
        : [],
    };
  }
  return state;
}

// Keep only the latest GET and replay mutations it overlapped. This keeps
// unrelated projects from the refresh without undoing a confirmed local write.
let pendingFetch: { changes: Map<string, Workspace | null>; canReportError: boolean } | undefined;
let pendingMutations = 0;

function recordWorkspaceChange(id: string, workspace: Workspace | null) {
  if (!pendingFetch) return;
  pendingFetch.changes.delete(id);
  pendingFetch.changes.set(id, workspace);
}

function beginWorkspaceMutation() {
  pendingMutations += 1;
  if (pendingFetch) pendingFetch.canReportError = false;
}

export const useWorkspaceStore = create<WorkspaceState>()(
  persist(
    (set, get) => ({
      workspaces: [],
      activeWorkspaceId: null,
      lastMissionByWorkspace: {},
      workspaceOrder: [],
      pinnedWorkspaceIds: [],
      loading: false,
      error: null,

      clearError: () => set({ error: null }),

      fetchWorkspaces: async () => {
        const request = { changes: new Map<string, Workspace | null>(), canReportError: pendingMutations === 0 };
        pendingFetch = request;
        set({ loading: true, error: null });
        try {
          const fetched = await apiRequest<Workspace[]>('/workspaces');
          if (pendingFetch !== request) return;
          const workspaces = [
            ...Array.from(request.changes.values()).reverse().filter((workspace) => workspace !== null),
            ...fetched.filter((workspace) => !request.changes.has(workspace.id)),
          ];
          const current = get().activeWorkspaceId;
          const validIds = new Set(workspaces.map((workspace) => workspace.id));
          pendingFetch = undefined;
          set((state) => ({
            workspaces,
            activeWorkspaceId: current && workspaces.some((workspace) => workspace.id === current)
              ? current
              : workspaces[0]?.id || null,
            workspaceOrder: state.workspaceOrder.filter((id) => validIds.has(id)),
            pinnedWorkspaceIds: state.pinnedWorkspaceIds.filter((id) => validIds.has(id)),
            loading: pendingMutations > 0,
          }));
        } catch (error: any) {
          if (pendingFetch !== request) return;
          pendingFetch = undefined;
          // A temporary gateway restart must never make a user's projects appear
          // deleted. Keep the last known navigation state and surface a degraded
          // status until the runtime supervisor reconnects and refreshes it.
          set({
            loading: pendingMutations > 0,
            ...(request.canReportError && {
              error: error?.message || 'Could not refresh workspaces from the local service. Showing the last known workspace list.',
            }),
          });
        }
      },

      createWorkspace: async (name, workspacePath, gitInitialized = false) => {
        beginWorkspaceMutation();
        set({ loading: true, error: null });
        try {
          const normalizedPath = workspacePath.trim();
          const duplicate = get().workspaces.find((workspace) => workspace.path.toLowerCase() === normalizedPath.toLowerCase());
          if (duplicate) {
            set({ activeWorkspaceId: duplicate.id });
            return duplicate;
          }

          const workspace = await apiRequest<Workspace>('/workspaces', {
            method: 'POST',
            body: JSON.stringify({ name: name.trim(), path: normalizedPath, gitInitialized }),
          });
          recordWorkspaceChange(workspace.id, workspace);
          set((state) => ({
            workspaces: [workspace, ...state.workspaces.filter((item) => item.id !== workspace.id)],
            activeWorkspaceId: workspace.id,
          }));
          return workspace;
        } catch (error: any) {
          set({ error: error?.message || 'Workspace creation failed.' });
          return null;
        } finally {
          pendingMutations -= 1;
          if (!pendingFetch && pendingMutations === 0) set({ loading: false });
        }
      },

      addWorkspace: (workspace) => {
        recordWorkspaceChange(workspace.id, workspace);
        set((state) => ({
          workspaces: [workspace, ...state.workspaces.filter((item) => item.id !== workspace.id)],
        }));
      },

      setActiveWorkspace: (id) => set({ activeWorkspaceId: id }),

      togglePinWorkspace: (workspaceId) => set((state) => {
        if (!state.workspaces.some((workspace) => workspace.id === workspaceId)) return state;
        const isPinned = state.pinnedWorkspaceIds.includes(workspaceId);
        const nextPinned = isPinned
          ? state.pinnedWorkspaceIds.filter((id) => id !== workspaceId)
          : [...state.pinnedWorkspaceIds, workspaceId];
        const ordered = orderWorkspaces(state.workspaces, state.workspaceOrder, nextPinned);
        const nextPinnedSet = new Set(nextPinned);
        return {
          pinnedWorkspaceIds: ordered.filter((ws) => nextPinnedSet.has(ws.id)).map((ws) => ws.id),
          workspaceOrder: ordered.map((ws) => ws.id),
        };
      }),

      moveWorkspace: (sourceId, targetId, position) => set((state) => {
        if (sourceId === targetId) return state;
        const knownIds = new Set(state.workspaces.map((workspace) => workspace.id));
        if (!knownIds.has(sourceId) || !knownIds.has(targetId)) return state;
        const pinnedSet = new Set(state.pinnedWorkspaceIds);
        const sourcePinned = pinnedSet.has(sourceId);
        const targetPinned = pinnedSet.has(targetId);
        if (sourcePinned !== targetPinned) return state;

        const ordered = orderWorkspaces(state.workspaces, state.workspaceOrder, state.pinnedWorkspaceIds);
        const pinnedIds = ordered.filter((ws) => pinnedSet.has(ws.id)).map((ws) => ws.id);
        const unpinnedIds = ordered.filter((ws) => !pinnedSet.has(ws.id)).map((ws) => ws.id);
        const group = sourcePinned ? [...pinnedIds] : [...unpinnedIds];
        const filtered = group.filter((id) => id !== sourceId);
        const targetIndex = filtered.indexOf(targetId);
        if (targetIndex === -1) return state;
        filtered.splice(position === 'before' ? targetIndex : targetIndex + 1, 0, sourceId);

        return {
          workspaceOrder: sourcePinned ? [...filtered, ...unpinnedIds] : [...pinnedIds, ...filtered],
          ...(sourcePinned ? { pinnedWorkspaceIds: filtered } : {}),
        };
      }),

      stepWorkspace: (workspaceId, direction) => set((state) => {
        const pinnedSet = new Set(state.pinnedWorkspaceIds);
        const isPinned = pinnedSet.has(workspaceId);
        const ordered = orderWorkspaces(state.workspaces, state.workspaceOrder, state.pinnedWorkspaceIds);
        const pinnedIds = ordered.filter((ws) => pinnedSet.has(ws.id)).map((ws) => ws.id);
        const unpinnedIds = ordered.filter((ws) => !pinnedSet.has(ws.id)).map((ws) => ws.id);
        const group = isPinned ? [...pinnedIds] : [...unpinnedIds];
        const index = group.indexOf(workspaceId);
        if (index === -1) return state;
        const nextIndex = index + direction;
        if (nextIndex < 0 || nextIndex >= group.length) return state;
        [group[index], group[nextIndex]] = [group[nextIndex], group[index]];

        return {
          workspaceOrder: isPinned ? [...group, ...unpinnedIds] : [...pinnedIds, ...group],
          ...(isPinned ? { pinnedWorkspaceIds: group } : {}),
        };
      }),

      rememberMission: (workspaceId, missionId) => set((state) => ({
        lastMissionByWorkspace: { ...state.lastMissionByWorkspace, [workspaceId]: missionId },
      })),
      forgetMission: (workspaceId, missionId) => set((state) => {
        if (state.lastMissionByWorkspace[workspaceId] !== missionId) return state;
        const { [workspaceId]: _removed, ...lastMissionByWorkspace } = state.lastMissionByWorkspace;
        return { lastMissionByWorkspace };
      }),

      removeWorkspace: async (id, removeMemory = false) => {
        beginWorkspaceMutation();
        set({ loading: true, error: null });
        try {
          const manual = await apiRequest<ManualConversation[]>(`/manual/conversations?workspaceId=${encodeURIComponent(id)}`);
          const agents = manual.flatMap(conversation => conversation.agents);
          if (agents.length) {
            if (!isTauriRuntime()) throw new Error('Remove this project in the desktop app so its manual terminals can be checked first.');
            const states = await Promise.all(agents.map(agent => invoke<{status: string}>('manual_terminal_snapshot', { id: agent.id, after: 0, statusOnly: true })));
            if (states.some(state => state.status === 'open')) throw new Error('Close the project’s manual agents before removing it. Their sessions will not be closed automatically.');
          }
          await apiRequest(`/workspaces/${id}`, {
            method: 'DELETE',
            body: JSON.stringify({ removeMemory }),
          });
          recordWorkspaceChange(id, null);
          useManualStore.getState().forgetWorkspace(id, manual);
          set((state) => {
            const workspaces = state.workspaces.filter((workspace) => workspace.id !== id);
            const { [id]: _removed, ...lastMissionByWorkspace } = state.lastMissionByWorkspace;
            return {
              workspaces,
              lastMissionByWorkspace,
              workspaceOrder: state.workspaceOrder.filter((item) => item !== id),
              pinnedWorkspaceIds: state.pinnedWorkspaceIds.filter((item) => item !== id),
              activeWorkspaceId: state.activeWorkspaceId === id ? workspaces[0]?.id || null : state.activeWorkspaceId,
            };
          });
        } catch (error: any) {
          const message = error?.message || 'Workspace removal failed.';
          set({ error: message });
          throw new Error(message);
        } finally {
          pendingMutations -= 1;
          if (!pendingFetch && pendingMutations === 0) set({ loading: false });
        }
      },
    }),
    {
      name: 'atris-workspace-navigation',
      version: 3,
      migrate: migrateWorkspaceStoreState,
      partialize: (state) => ({
        activeWorkspaceId: state.activeWorkspaceId,
        lastMissionByWorkspace: state.lastMissionByWorkspace,
        workspaceOrder: state.workspaceOrder,
        pinnedWorkspaceIds: state.pinnedWorkspaceIds,
      }),
    },
  ),
);

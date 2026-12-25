import { create } from 'zustand';
import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { apiRequest } from '@/lib/api-client';
import { isTauriRuntime } from '@/lib/secure-storage';
import { useManualStore, type ManualAgent, type ManualNamingUpdate } from '@/stores/manual-store';
import type { TerminalSnapshot } from './manual-terminal';

export interface AgentActivity { lifecycle: TerminalSnapshot['status']; state: string; at?: string; checkedAt: number }
export const useManualActivity = create<{ agents: Record<string, AgentActivity>; launched: Record<string, number> }>(() => ({ agents: {}, launched: {} }));
export function markManualLaunch(id: string) {
  useManualActivity.setState(state => ({ launched: { ...state.launched, [id]: Date.now() }, agents: { ...state.agents, [id]: { lifecycle: 'open', state: 'unknown', checkedAt: Date.now() } } }));
}
export function markManualClosed(id: string) {
  useManualActivity.setState(state => ({ launched: { ...state.launched, [id]: Date.now() }, agents: { ...state.agents, [id]: { lifecycle: 'closed', state: 'unknown', checkedAt: Date.now() } } }));
}
export function forgetManualActivity(id: string) {
  useManualActivity.setState(state => {
    const { [id]: _agent, ...agents } = state.agents;
    const { [id]: _launch, ...launched } = state.launched;
    return { agents, launched };
  });
}
export function shouldUpdateActivityEntry(prev: AgentActivity | undefined, entry: AgentActivity, hasQueuedPrompts = false): boolean {
  const meaningful = !prev || prev.lifecycle !== entry.lifecycle || prev.state !== entry.state || prev.at !== entry.at;
  const stale = !prev || entry.checkedAt - prev.checkedAt >= 8000;
  return meaningful || stale || hasQueuedPrompts;
}
export async function refreshManualActivity(agentId: string): Promise<AgentActivity | null> {
  if (!isTauriRuntime()) return null;
  const epoch = useManualActivity.getState().launched[agentId];
  try {
    const snapshot = await invoke<TerminalSnapshot>('manual_terminal_snapshot', { id: agentId, after: 0, statusOnly: true });
    const activity: { state: string; at?: string; naming?: ManualNamingUpdate } = snapshot.status === 'open'
      ? await apiRequest<{ state: string; at?: string; naming?: ManualNamingUpdate }>(`/manual/agents/${agentId}/activity`).catch(() => ({ state: 'unknown', at: undefined }))
      : { state: 'unknown', at: undefined };
    if (epoch !== useManualActivity.getState().launched[agentId]) return null;
    if (!Object.values(useManualStore.getState().conversations).flat().some(c => c.agents.some(a => a.id === agentId))) return null;
    useManualStore.getState().applyNaming(activity.naming);
    const verified = activity.at && Date.parse(activity.at) >= (epoch || 0) && Date.parse(activity.at) <= Date.now() + 5000;
    const entry: AgentActivity = { lifecycle: snapshot.status, state: verified ? activity.state : 'unknown', at: verified ? activity.at : undefined, checkedAt: Date.now() };
    useManualActivity.setState(state => ({ agents: { ...state.agents, [agentId]: entry } }));
    return entry;
  } catch {
    if (epoch !== useManualActivity.getState().launched[agentId]) return null;
    if (!Object.values(useManualStore.getState().conversations).flat().some(c => c.agents.some(a => a.id === agentId))) return null;
    const entry: AgentActivity = { lifecycle: 'disconnected', state: 'unknown', checkedAt: Date.now() };
    useManualActivity.setState(state => ({ agents: { ...state.agents, [agentId]: entry } }));
    return entry;
  }
}
export function activityNotice(item: AgentActivity | undefined, acknowledged?: string, now = Date.now()): 'attention' | 'completed' | null {
  if (!item || item.lifecycle !== 'open' || now - item.checkedAt > 15000 || !item.at || !Number.isFinite(Date.parse(item.at))) return null;
  if (item.state !== 'attention' && item.state !== 'completed') return null;
  return acknowledged === `${item.state}:${item.at}` ? null : item.state;
}
export function conversationActivity(agents: ManualAgent[], observations: Record<string, AgentActivity>, now: number) {
  if (!agents.length) return { text: 'No agents yet', kind: 'empty' };
  const items = agents.map(agent => observations[agent.id]);
  if (items.some(item => !item || now - item.checkedAt > 15000)) return { text: 'Checking sessions', kind: 'unknown' };
  const live = items.filter(item => item.lifecycle === 'open');
  if (!live.length) return items.every(item => ['closed', 'exited'].includes(item.lifecycle)) ? { text: 'All terminals closed', kind: 'closed' } : { text: 'Sessions disconnected', kind: 'unknown' };
  if (live.some(item => item.state === 'attention')) return { text: 'Needs your attention', kind: 'attention' };
  if (live.some(item => item.state === 'working')) return { text: 'Processing', kind: 'working' };
  if (items.every(item => item.lifecycle === 'open' || ['closed', 'exited'].includes(item.lifecycle)) && live.every(item => item.state === 'completed' && item.at)) {
    const seconds = Math.max(0, Math.floor((now - Math.max(...live.map(item => Date.parse(item.at!)))) / 1000));
    const ago = seconds < 60 ? 'just now' : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago` : `${Math.floor(seconds / 3600)}h ago`;
    return { text: `Turns finished ${ago}`, kind: 'completed' };
  }
  return { text: `${live.length} open · ${live.every(item => item.state === 'ready') ? 'Ready' : 'Activity unavailable'}`, kind: 'open' };
}
// One shell-level observer keeps inactive conversations truthful without mounting terminal emulators.
export function useManualActivityMonitor() {
  const conversations = useManualStore(state => state.conversations);
  const ids = Object.values(conversations).flat().flatMap(c => c.agents.map(a => a.id)).sort().join(',');
  useEffect(() => {
    if (!ids || !isTauriRuntime()) return;
    let disposed = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      clearTimeout(timer);
      timer = undefined;
      if (disposed || inFlight) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      inFlight = true;
      try {
        const agentIds = ids.split(',');
        const updates: Record<string, AgentActivity> = {};
        for (let start = 0; start < agentIds.length && !disposed; start += 4) {
          await Promise.all(agentIds.slice(start, start + 4).map(async id => {
            const epoch = useManualActivity.getState().launched[id];
            try {
              const snapshot = await invoke<TerminalSnapshot>('manual_terminal_snapshot', { id, after: 0, statusOnly: true });
              const activity: { state: string; at?: string; naming?: ManualNamingUpdate } = snapshot.status === 'open' ? await apiRequest<{ state: string; at?: string; naming?: ManualNamingUpdate }>(`/manual/agents/${id}/activity`).catch(() => ({ state: 'unknown', at: undefined })) : { state: 'unknown', at: undefined };
              if (disposed || epoch !== useManualActivity.getState().launched[id] || !Object.values(useManualStore.getState().conversations).flat().some(c => c.agents.some(a => a.id === id))) return;
              useManualStore.getState().applyNaming(activity.naming);
              const verified = activity.at && Date.parse(activity.at) >= (epoch || 0) && Date.parse(activity.at) <= Date.now() + 5000;
              updates[id] = { lifecycle: snapshot.status, state: verified ? activity.state : 'unknown', at: verified ? activity.at : undefined, checkedAt: Date.now() };
            } catch {
              if (!disposed && Object.values(useManualStore.getState().conversations).flat().some(c => c.agents.some(a => a.id === id))) {
                updates[id] = { lifecycle: 'disconnected', state: 'unknown', checkedAt: Date.now() };
              }
            }
          }));
        }
        if (!disposed && Object.keys(updates).length) {
          useManualActivity.setState(state => {
            let changed = false;
            const next = { ...state.agents };
            for (const [id, entry] of Object.entries(updates)) {
              const prev = state.agents[id];
              const hasQueued = (useManualStore.getState().queuedPrompts[id]?.length ?? 0) > 0;
              if (shouldUpdateActivityEntry(prev, entry, hasQueued)) {
                next[id] = entry;
                changed = true;
              }
            }
            return changed ? { agents: next } : state;
          });
        }
      } finally {
        inFlight = false;
        if (!disposed && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
          timer = setTimeout(poll, 3000);
        }
      }
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void poll();
      else clearTimeout(timer);
    };
    document.addEventListener('visibilitychange', onVisibility);
    void poll();
    return () => { disposed = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisibility); };
  }, [ids]);
}

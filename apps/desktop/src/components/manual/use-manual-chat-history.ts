import { useEffect, useRef, useState, type RefObject } from 'react';
import { apiRequest } from '@/lib/api-client';
import { useManualStore, type ManualChatSnapshot, type ManualMessage, type ManualQuestion } from '@/stores/manual-store';

export type ChatSnapshot = ManualChatSnapshot;

type UnchangedSnapshot = { revision: string; messages?: never };
type HistoryStatus = { loading?: boolean; pageError?: boolean; connectionError?: string };
const EMPTY_MESSAGES: ManualMessage[] = [];
const EMPTY_QUESTIONS: ManualQuestion[] = [];
const MAX_MANUAL_HISTORY_CACHE = 20;
const manualHistoryCache = new Map<string, ChatSnapshot>();

function touchManualHistoryCache(agentId: string, snapshot: ChatSnapshot): void {
  manualHistoryCache.delete(agentId);
  manualHistoryCache.set(agentId, snapshot);
  if (manualHistoryCache.size > MAX_MANUAL_HISTORY_CACHE) {
    const oldest = manualHistoryCache.keys().next().value;
    if (oldest !== undefined) manualHistoryCache.delete(oldest);
  }
}

export function useManualChatHistory(agentId: string | undefined, conversationId: string | undefined,
  following: RefObject<boolean>, preservePosition: () => void) {
  const [state, setState] = useState<{ agentId: string; snapshot: ChatSnapshot } | undefined>(() => {
    if (!agentId) return undefined;
    const cached = manualHistoryCache.get(agentId);
    return cached ? { agentId, snapshot: cached } : undefined;
  });
  const [status, setStatus] = useState<HistoryStatus & { agentId: string }>();
  const load = useRef<() => void>(undefined);
  const refreshRef = useRef<() => void>(undefined);
  const snapshot = state?.agentId === agentId
    ? state?.snapshot
    : (agentId ? manualHistoryCache.get(agentId) : undefined);
  const currentStatus = status?.agentId === agentId ? status : undefined;

  useEffect(() => {
    const cached = agentId ? manualHistoryCache.get(agentId) : undefined;
    if (agentId && cached) touchManualHistoryCache(agentId, cached);
    setState(agentId && cached ? { agentId, snapshot: cached } : undefined);
    setStatus(undefined);
    if (!agentId || !conversationId) return;
    const abort = new AbortController();
    const { signal } = abort;
    const base = `/manual/agents/${encodeURIComponent(agentId)}/messages`;
    let timer: ReturnType<typeof setTimeout>;
    let current: ChatSnapshot | undefined = cached;
    let polling = false;
    let queuedOlder = false;
    let queuedRefresh = false;
    let loadingOlder = false;
    let memoryRevision: string | undefined;
    let syncingMemory = false;
    let failures = 0;
    const updateStatus = (next: HistoryStatus) => {
      setStatus(previous => ({ ...(previous?.agentId === agentId ? previous : {}), agentId, ...next }));
    };
    const poll = async () => {
      if (polling || signal.aborted) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !queuedOlder && !queuedRefresh) return;
      clearTimeout(timer);
      polling = true;
      const older = queuedOlder;
      queuedOlder = false;
      queuedRefresh = false;
      try {
        const query = new URLSearchParams({ view: 'chat' });
        const anchor = current?.messages[0]?.id;
        if (anchor && (older || !following.current)) query.set('anchor', anchor);
        if (older && anchor) query.set('older', '1');
        if (current && !older) query.set('known', current.revision);
        const result = await apiRequest<ChatSnapshot | UnchangedSnapshot>(`${base}?${query}`, { signal, cache: 'no-store' });
        if (signal.aborted) return;
        if (result.messages !== undefined) {
          // A poll started at the bottom may finish after the reader scrolled up.
          // Keep the rendered anchor for the next poll instead of dropping it now.
          if (!following.current && !query.has('anchor') && anchor && result.messages[0]?.id !== anchor) return;
          if (older && anchor && result.messages[0]?.id !== anchor && result.messages.some(message => message.id === anchor)) {
            preservePosition();
          }
          current = result;
          touchManualHistoryCache(agentId, result);
          setState({ agentId, snapshot: result });
          useManualStore.getState().applyNaming(result.naming);
        }
        if (older) updateStatus({ loading: false, pageError: false });
        if (failures >= 3) updateStatus({ connectionError: undefined });
        failures = 0;
        const nextMemoryRevision = current?.bound && current.memoryRevision;
        if (nextMemoryRevision && nextMemoryRevision !== memoryRevision && !syncingMemory) {
          syncingMemory = true;
          void apiRequest(`/manual/conversations/${encodeURIComponent(conversationId)}/memory/sync`, {
            method: 'POST', body: JSON.stringify({ agentId }), signal,
          }).then(() => { memoryRevision = nextMemoryRevision; }).catch(() => {}).finally(() => { syncingMemory = false; });
        }
      } catch (error) {
        if (!signal.aborted) {
          if (older) updateStatus({ loading: false, pageError: true });
          else if (++failures >= 3) updateStatus({ connectionError: error instanceof Error ? error.message : String(error) });
        }
      } finally {
        if (older) loadingOlder = false;
        polling = false;
        if (!signal.aborted) timer = setTimeout(poll, queuedOlder || queuedRefresh ? 0 : 1500);
      }
    };
    load.current = () => {
      if (loadingOlder || !current?.hasOlder) return;
      loadingOlder = true;
      queuedOlder = true;
      updateStatus({ loading: true, pageError: false });
      void poll();
    };
    refreshRef.current = () => {
      if (signal.aborted) return;
      queuedRefresh = true;
      if (!polling) void poll();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && !signal.aborted) void poll();
      else clearTimeout(timer);
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
      load.current = undefined;
      refreshRef.current = undefined;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [agentId, conversationId, following, preservePosition]);

  return {
    snapshot, messages: snapshot?.messages ?? EMPTY_MESSAGES, recentTools: snapshot?.recentTools ?? EMPTY_MESSAGES,
    questions: snapshot?.questions ?? EMPTY_QUESTIONS, status: currentStatus, loadOlder: () => load.current?.(),
    refresh: () => refreshRef.current?.(),
    dismissConnectionError: () => setStatus(previous => previous && { ...previous, connectionError: undefined }),
  };
}

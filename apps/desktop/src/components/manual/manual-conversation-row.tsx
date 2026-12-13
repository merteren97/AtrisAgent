import { useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Check, Circle, Loader2, AlertCircle } from 'lucide-react';
import { NavigationRowActions } from '@/components/layout/navigation-row-actions';
import { type ManualConversation, useManualStore } from '@/stores/manual-store';
import { useI18n } from '@/stores/language-store';
import { activityNotice, conversationActivity, type AgentActivity, useManualActivity } from './manual-activity';

let sharedClockNow = Date.now();
let sharedClockTimer: ReturnType<typeof setInterval> | null = null;
const sharedClockListeners = new Set<() => void>();

function subscribeSharedClock(listener: () => void): () => void {
  sharedClockListeners.add(listener);
  if (sharedClockTimer === null) {
    sharedClockNow = Date.now();
    sharedClockTimer = setInterval(() => {
      sharedClockNow = Date.now();
      sharedClockListeners.forEach(notify => notify());
    }, 10000);
  }
  return () => {
    sharedClockListeners.delete(listener);
    if (sharedClockListeners.size === 0 && sharedClockTimer !== null) {
      clearInterval(sharedClockTimer);
      sharedClockTimer = null;
    }
  };
}

function getSharedClockSnapshot(): number {
  return sharedClockNow;
}

function localizeActivityText(text: string, t: ReturnType<typeof useI18n>['t']): string {
  const finishedMatch = /^Turns finished (\d+)(m|h) ago$/.exec(text);
  if (finishedMatch) {
    return finishedMatch[2] === 'm'
      ? t('Turns finished {count}m ago', { count: finishedMatch[1] })
      : t('Turns finished {count}h ago', { count: finishedMatch[1] });
  }
  const openMatch = /^(\d+) open · (Ready|Activity unavailable)$/.exec(text);
  if (openMatch) {
    return t('{count} open · {status}', { count: openMatch[1], status: t(openMatch[2]) });
  }
  return t(text);
}

export function ManualConversationRow({ conversation, active, onSelect, onRename, onDelete }: { conversation: ManualConversation; active: boolean; onSelect: () => void; onRename: () => void; onDelete: () => void }) {
  const { t } = useI18n();
  const observations = useManualActivity(
    useShallow(state => {
      const subset: Record<string, AgentActivity> = {};
      for (const agent of conversation.agents) {
        const entry = state.agents[agent.id];
        if (entry) subset[agent.id] = entry;
      }
      return subset;
    }),
  );
  const acknowledged = useManualStore(
    useShallow(state => {
      const subset: Record<string, string> = {};
      for (const agent of conversation.agents) {
        const entry = state.acknowledgedActivity[agent.id];
        if (entry) subset[agent.id] = entry;
      }
      return subset;
    }),
  );
  const now = useSyncExternalStore(subscribeSharedClock, getSharedClockSnapshot, getSharedClockSnapshot);
  const status = conversationActivity(conversation.agents, observations, now);
  const notices = conversation.agents.map(agent => activityNotice(observations[agent.id], acknowledged[agent.id], now));
  const questions = notices.filter(kind => kind === 'attention').length;
  const finished = notices.filter(kind => kind === 'completed').length;
  const notification = questions ? t('{count} need attention', { count: questions }) : finished ? t('{count} finished', { count: finished }) : null;
  const statusText = localizeActivityText(status.text, t);
  const Icon = status.kind === 'working' ? Loader2 : status.kind === 'completed' ? Check : status.kind === 'attention' ? AlertCircle : Circle;
  const color = status.kind === 'working' ? 'text-primary' : status.kind === 'completed' ? 'text-emerald-500' : status.kind === 'attention' ? 'text-amber-500' : 'text-sidebar-muted';
  return (
    <div className="navigation-row mb-1 flex items-center rounded-lg hover:bg-sidebar-accent" data-active={active}>
          <button type="button" aria-current={active ? 'page' : undefined} onClick={onSelect}
             title={`${conversation.title} · ${notification || statusText} · ${t('{count} agents', { count: conversation.agents.length })}`}
            className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-2 text-left text-sidebar-foreground">
             {questions ? <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-500" /> : finished ? <Check className="h-3.5 w-3.5 shrink-0 text-emerald-500" /> : <Icon className={`h-3.5 w-3.5 shrink-0 ${color} ${status.kind === 'working' ? 'motion-safe:animate-spin' : ''}`} />}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs">{conversation.title}</span>
               <span className={`mt-0.5 block truncate text-[11px] ${questions ? 'text-amber-500' : finished ? 'text-emerald-500' : color}`}>{notification || statusText}</span>
            </span>
          </button>
          <NavigationRowActions name={conversation.title} onRename={onRename} onDelete={onDelete} deleteLabel={t('Delete conversation…')} />
    </div>
  );
}

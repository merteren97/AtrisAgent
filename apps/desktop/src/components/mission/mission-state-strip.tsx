import { useShallow } from 'zustand/react/shallow';
import { Badge } from '@/components/ui/badge';
import { missionStatusLabel, projectMissionError, projectMissionLifecycle } from '@/lib/mission-display';
import { useMissionStore } from '@/stores/mission-store';
import { useAccountStore } from '@/stores/account-store';
import { AlertCircle, Loader2, Wifi } from 'lucide-react';
import { useI18n } from '@/stores/language-store';

const TRANSPORT_LABEL = {
  idle: 'Offline',
  connecting: 'Connecting',
  connected: 'Live',
  reconnecting: 'Reconnecting',
  error: 'Live error',
} as const;

export function MissionStateStrip() {
  const { t } = useI18n();
  const { missions, activeMissionId, activeTasks, commandQueue, transportStatus, transportError, error, timeline, pendingMissionStart } = useMissionStore(useShallow((state) => ({
    missions: state.missions,
    activeMissionId: state.activeMissionId,
    activeTasks: state.activeTasks,
    commandQueue: state.commandQueue,
    transportStatus: state.transportStatus,
    transportError: state.transportError,
    error: state.error,
    timeline: state.timeline,
    pendingMissionStart: state.pendingMissionStart,
  })));
  const serviceOnline = useAccountStore((state) => state.serviceOnline);
  const serviceError = useAccountStore((state) => state.error);
  const mission = missions.find((item) => item.id === activeMissionId);
  if (!mission && !pendingMissionStart) return null;

  const completedTasks = activeTasks.filter((task) => ['completed', 'done', 'verified', 'applied'].includes(task.status)).length;
  const missionQueueCount = mission ? commandQueue.filter((command) => command.missionId === mission.id).length : 0;
  const visibleError = transportError || error || (!serviceOnline ? serviceError : null);
  const projectedError = projectMissionError(visibleError, timeline);
  const lifecycle = projectMissionLifecycle(mission?.status || 'starting', { pending: Boolean(pendingMissionStart) });
  const title = mission?.title || pendingMissionStart?.request || t('New mission');
  const attentionTask = activeTasks.find((task) => ['blocked', 'failed', 'rejected'].includes(task.status));
  const attentionLabel = mission?.status === 'waiting_for_approval'
    ? t('Approval needed in chat')
    : attentionTask
      ? `${mission?.status === 'blocked' ? t('Blocked') : t('Needs attention')}: ${attentionTask.title}`
      : null;

  return (
    <section className="flex shrink-0 items-center gap-3 border-b border-border/70 bg-card/35 px-3 py-1.5" aria-label={t('Mission and connection status')} role="status">
      <div className="min-w-0 flex-1 truncate text-xs font-medium" title={title}>
        {activeTasks.length ? t('{completed} of {total} steps complete', { completed: completedTasks, total: activeTasks.length }) : t('Conversation')}
      </div>
      <div className="flex shrink-0 items-center gap-2 text-[10px] text-muted-foreground">
        {attentionLabel && !visibleError ? (
          <span className="flex max-w-80 items-center gap-1 truncate text-amber-400" title={attentionLabel} aria-label={attentionLabel}>
            <AlertCircle className="h-3 w-3 shrink-0" />
            <span className="truncate md:hidden">{mission?.status === 'waiting_for_approval' ? t('Approval') : t('Blocked')}</span>
            <span className="hidden truncate md:inline">{attentionLabel}</span>
          </span>
        ) : null}
        {visibleError ? (
          <span className="flex max-w-72 items-center gap-1 truncate text-destructive" title={projectedError?.action || visibleError} role="alert">
            <AlertCircle className="h-3 w-3 shrink-0" />
            <span className="truncate">{projectedError ? `${projectedError.stageLabel}: ${projectedError.message}` : visibleError}</span>
          </span>
        ) : (
          <span className="hidden items-center gap-1 sm:flex" title={lifecycle.description}>
            {lifecycle.isPending || transportStatus === 'connecting' || transportStatus === 'reconnecting' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Wifi className="h-3 w-3" />}
            {pendingMissionStart?.reason === 'deadline' ? t('Start uncertain') : serviceOnline ? t(TRANSPORT_LABEL[transportStatus]) : t('Service offline')}
          </span>
        )}
        {missionQueueCount > 0 && <Badge variant="secondary" className="text-[9px]">{t('{count} queued', { count: missionQueueCount })}</Badge>}
        <Badge variant={mission?.status === 'failed' || mission?.status === 'blocked' ? 'destructive' : 'outline'} className="text-[9px]">
          {t(lifecycle.label || missionStatusLabel(mission?.status || 'starting'))}
        </Badge>
      </div>
    </section>
  );
}

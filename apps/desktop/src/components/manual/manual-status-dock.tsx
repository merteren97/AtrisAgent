import { useEffect, useId, useState, type ReactNode } from 'react';
import { ArrowUpRight, FileDiff } from 'lucide-react';
import { useChatChangeSummary } from '@/components/chat/chat-change-summary';
import {
  hasTurnProcessContent,
  TurnProcessView,
  type TurnProcessStep,
} from '@/components/shared/TurnProcessView';
import { ManualSwarmPanel } from './manual-swarm-panel';
import { useI18n } from '@/stores/language-store';
import { useRightDockStore } from '@/stores/right-dock-store';
import type { ManualSwarmSummary, ManualToolArtifact } from '@/stores/manual-store';

export interface ManualStatusDockProps {
  agentId: string;
  turnKey: string;
  hasMessages: boolean;
  steps?: Array<TurnProcessStep<ManualToolArtifact>>;
  settled: boolean;
  swarm?: ManualSwarmSummary;
  changesEndpoint: string;
  contextControl?: ReactNode;
  onOpenSwarmOverview: () => void;
  onOpenSwarmBoard: () => void;
  onOpenSubagent: (conversationId: string, label?: string) => void;
}

export function ManualStatusDock({
  agentId,
  turnKey,
  hasMessages,
  steps,
  settled,
  swarm,
  changesEndpoint,
  contextControl,
  onOpenSwarmOverview,
  onOpenSwarmBoard,
  onOpenSubagent,
}: ManualStatusDockProps) {
  const { t } = useI18n();
  const dockOpen = useRightDockStore((state) => state.open);
  const [openDrawer, setOpenDrawer] = useState<'activity' | 'swarm' | null>(null);
  const activityPanelId = useId();
  const swarmPanelId = useId();

  const changesSnapshot = useChatChangeSummary(dockOpen ? null : changesEndpoint);
  const changedFiles = changesSnapshot?.files ?? [];

  const hasActivity = hasMessages && hasTurnProcessContent(steps);
  const hasSwarm = Boolean(swarm && (swarm.members.length > 0 || swarm.subagents.length > 0));
  const hasChanges = !dockOpen && changedFiles.length > 0;
  const hasAnySegment = hasActivity || hasSwarm || hasChanges;

  useEffect(() => {
    setOpenDrawer(null);
  }, [agentId]);

  useEffect(() => {
    if (openDrawer === 'activity' && !hasActivity) setOpenDrawer(null);
    if (openDrawer === 'swarm' && !hasSwarm) setOpenDrawer(null);
  }, [openDrawer, hasActivity, hasSwarm]);

  useEffect(() => {
    if (!openDrawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][data-state="open"]')) return;
      event.stopPropagation();
      setOpenDrawer(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [openDrawer]);

  if (!hasAnySegment && !contextControl) return null;

  if (!hasAnySegment && contextControl) {
    return (
      <div className="shrink-0 px-4 pt-1">
        <div className="mx-auto flex w-full max-w-4xl justify-end xl:max-w-5xl 2xl:max-w-6xl">
          {contextControl}
        </div>
      </div>
    );
  }

  const changedTitle = changedFiles.length
    ? [
        t('Review files'),
        ...changedFiles.slice(0, 5).map((file) => file.path),
        ...(changedFiles.length > 5 ? [`+${changedFiles.length - 5}`] : []),
      ].join('\n')
    : t('Review files');

  const toggleActivity = () => setOpenDrawer((current) => (current === 'activity' ? null : 'activity'));

  return (
    <div data-manual-status-dock className="shrink-0 px-4 pt-1">
      <div className="mx-auto w-full max-w-4xl xl:max-w-5xl 2xl:max-w-6xl">
        {hasActivity && (
          <TurnProcessView
            key={`drawer:${turnKey}`}
            pinned="manual"
            steps={steps}
            swarm={swarm}
            settled={settled}
            onOpenSubagent={onOpenSubagent}
            dockControl={{
              part: 'drawer',
              open: openDrawer === 'activity',
              onToggle: toggleActivity,
              panelId: activityPanelId,
            }}
          />
        )}

        {hasSwarm && swarm && (
          <ManualSwarmPanel
            key={`drawer:${agentId}`}
            triggerLabel="Swarm"
            dropdownPlacement="top"
            dockMode="drawer"
            open={openDrawer === 'swarm'}
            onOpenChange={(next) => setOpenDrawer(next ? 'swarm' : null)}
            panelId={swarmPanelId}
            agentId={agentId}
            swarm={swarm}
            onOpenOverview={onOpenSwarmOverview}
            onOpenBoard={onOpenSwarmBoard}
            onInspectWorker={onOpenSubagent}
          />
        )}

        <div
          role="toolbar"
          aria-label={t('Session status bar')}
          className="flex min-h-9 w-full flex-wrap items-center gap-1 rounded-xl border border-border/75 bg-card/65 px-1.5 py-1 text-xs sm:flex-nowrap"
        >
          {hasActivity && (
            <TurnProcessView
              key={`trigger:${turnKey}`}
              pinned="manual"
              steps={steps}
              swarm={swarm}
              settled={settled}
              onOpenSubagent={onOpenSubagent}
              dockControl={{
                part: 'trigger',
                open: openDrawer === 'activity',
                onToggle: toggleActivity,
                panelId: activityPanelId,
              }}
            />
          )}

          {hasSwarm && swarm && (
            <>
              {hasActivity && <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border/60 sm:inline-block" />}
              <ManualSwarmPanel
                key={`trigger:${agentId}`}
                triggerLabel="Swarm"
                dropdownPlacement="top"
                dockMode="trigger"
                dockExpand={!hasActivity}
                open={openDrawer === 'swarm'}
                onOpenChange={(next) => setOpenDrawer(next ? 'swarm' : null)}
                panelId={swarmPanelId}
                agentId={agentId}
                swarm={swarm}
                onOpenOverview={onOpenSwarmOverview}
                onOpenBoard={onOpenSwarmBoard}
                onInspectWorker={onOpenSubagent}
              />
            </>
          )}

          {hasChanges && (
            <>
              {(hasActivity || hasSwarm) && (
                <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border/60 sm:inline-block" />
              )}
              <button
                type="button"
                data-changed-files-dock-trigger
                title={changedTitle}
                aria-label={`${t('Changed files')} ${changedFiles.length} — ${t('Review files')}`}
                onClick={() => useRightDockStore.setState({ open: true, activeTab: 'changes' })}
                className="flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <FileDiff aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-primary" />
                <span className="font-medium text-foreground">{t('Changed files')}</span>
                <span className="rounded-md bg-muted/80 px-1.5 py-px text-[11px] font-medium tabular-nums text-foreground">
                  {changedFiles.length}
                </span>
                {changesSnapshot?.quality === 'failed' && (
                  <span className="hidden text-[11px] text-destructive md:inline">{t('Verification failed')}</span>
                )}
                <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 opacity-75" />
              </button>
              {!hasActivity && !hasSwarm && <span aria-hidden="true" className="hidden flex-1 sm:block" />}
            </>
          )}

          {contextControl && (
            <>
              <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border/60 sm:inline-block" />
              <div className="ml-auto shrink-0 sm:ml-0">{contextControl}</div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { apiRequest } from '@/lib/api-client';
import { useI18n } from '@/stores/language-store';
import type { ManualChatSnapshot, ManualSwarmSummary, ManualToolArtifact, ManualToolItem } from '@/stores/manual-store';
import {
  hasTurnProcessContent,
  TurnProcessView,
  type TurnProcessStep,
} from '@/components/shared/TurnProcessView';
import {
  ManualSwarmInspector,
  type SwarmInspectorTab,
  type SwarmInspectorTarget,
} from '@/components/manual/manual-swarm-inspector';
import { ManualSwarmPanel } from '@/components/manual/manual-swarm-panel';
import { WorkerQuestions, type WorkerQuestion } from '@/components/manual/worker-questions';

type Approval = { approvalId: string; summary: string; workerRunId: string };
type Snapshot = { approvals?: Approval[]; swarm: ManualSwarmSummary | null; questions: WorkerQuestion[] };

export interface PlanningStatusDockProps {
  base: string;
  turnKey: string;
  hasMessages: boolean;
  steps?: Array<TurnProcessStep<ManualToolArtifact>>;
  settled: boolean;
  running: boolean;
  tools?: ManualToolItem[];
  workerTarget?: SwarmInspectorTarget;
  contextControl?: ReactNode;
  onOpenSubagent: (conversationId: string, label?: string) => void;
}

export function PlanningStatusDock({
  base,
  turnKey,
  hasMessages,
  steps,
  settled,
  running,
  tools,
  workerTarget,
  contextControl,
  onOpenSubagent,
}: PlanningStatusDockProps) {
  const { t, isTurkish: tr } = useI18n();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [tab, setTab] = useState<SwarmInspectorTab>('overview');
  const [stack, setStack] = useState<SwarmInspectorTarget[]>([]);
  const [offline, setOffline] = useState(false);
  const [openDrawer, setOpenDrawer] = useState<'activity' | 'swarm' | null>(null);
  const activityPanelId = useId();
  const swarmPanelId = useId();

  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      let delay = 5000;
      try {
        const data = await apiRequest<Snapshot>(base + '/swarm', { signal: abort.signal, cache: 'no-store' });
        if (abort.signal.aborted) return;
        setSnapshot(data);
        setOffline(false);
        if (inspectorOpen || running || data.swarm?.members.some((m) => m.state === 'working')) delay = 1500;
      } catch {
        if (!abort.signal.aborted) setOffline(true);
      }
      if (!abort.signal.aborted) timer = setTimeout(poll, delay);
    }
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [base, running, inspectorOpen]);

  useEffect(() => {
    if (!workerTarget) return;
    setStack([workerTarget]);
    setTab('transcript');
    setInspectorOpen(true);
  }, [workerTarget]);

  const { swarm, observed } = useMemo(() => {
    const managed = snapshot?.swarm;
    const entries = new Map<string, ManualChatSnapshot>();
    const members = [...(managed?.members ?? [])];
    for (const tool of tools ?? []) {
      const ref = tool.subagent;
      const id = ref?.conversationId;
      if (!id || !ref || managed?.members.some((m) => m.conversationId === id)) continue;
      let entry = entries.get(id);
      if (!entry) {
        members.push({
          conversationId: id,
          name: ref.role || ref.typeName || tool.summary,
          role: 'worker',
          origin: ref.origin || 'native',
          authority: 'observed',
          runtimeType: ref.runtimeType,
          model: ref.model,
          modelDisplayName: ref.modelDisplayName,
          reasoningLevel: (ref as { reasoningLevel?: string }).reasoningLevel,
          task: tool.detail,
          state: running && tool.status === 'running' ? 'working' : 'stopped',
          statusMessage: tr ? 'Sağlayıcının kaydettiği etkinlik' : 'Recorded provider activity',
        });
        entry = { revision: tool.id, hasOlder: false, truncated: true, bound: false, recentTools: [], messages: [] };
        entries.set(id, entry);
      }
      entry.messages.push({
        id: tool.id,
        role: 'assistant',
        text: [tool.summary, tool.output || tool.detail].filter(Boolean).join('\n\n'),
      });
    }
    return {
      swarm: {
        ...managed,
        members,
        subagents: managed?.subagents ?? [],
        latestBoardSeq: managed?.latestBoardSeq ?? 0,
        totalBoardCount: managed?.totalBoardCount ?? 0,
      } as ManualSwarmSummary,
      observed: entries,
    };
  }, [tools, snapshot?.swarm, running, tr]);

  const workers = swarm.members.filter((m) => m.role === 'worker');
  const hasSwarm = workers.length > 0 || swarm.subagents.length > 0;
  const hasActivity = hasMessages && hasTurnProcessContent(steps);
  const hasAnySegment = hasActivity || hasSwarm;
  const approval = snapshot?.approvals?.[0];

  useEffect(() => {
    setOpenDrawer(null);
  }, [base]);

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

  const toggleActivity = () => setOpenDrawer((current) => (current === 'activity' ? null : 'activity'));

  const handleOpenOverview = () => {
    setTab('overview');
    setStack([]);
    setInspectorOpen(true);
  };

  const handleOpenBoard = () => {
    setTab('board');
    setStack([]);
    setInspectorOpen(true);
  };

  const handleInspectWorker = (conversationId: string, label?: string) => {
    setStack([{ conversationId, label: label || 'Worker' }]);
    setTab('transcript');
    setInspectorOpen(true);
  };

  return (
    <>
      {(approval || (snapshot?.questions && snapshot.questions.length > 0)) && (
        <div className="shrink-0 px-4 pt-1 sm:px-6">
          <div className="atris-chat-composer-column space-y-2">
            {approval && (
              <PlanningWorkerDecision
                key={approval.approvalId}
                approval={approval}
                disabled={offline}
                name={workers.find((m) => m.conversationId === approval.workerRunId)?.name || 'Worker'}
                decide={async (decision) => {
                  await apiRequest(base + '/subagents/approvals/' + encodeURIComponent(approval.approvalId) + '/decide', {
                    method: 'POST',
                    body: JSON.stringify({ decision, binding: approval }),
                  });
                  setSnapshot((prev) => prev && { ...prev, approvals: prev.approvals?.filter((a) => a.approvalId !== approval.approvalId) });
                }}
              />
            )}
            <WorkerQuestions
              items={snapshot?.questions || []}
              disabled={offline}
              answer={async (id, answers) => {
                await apiRequest(base + '/subagents/questions/' + encodeURIComponent(id), {
                  method: 'POST',
                  body: JSON.stringify({ answers }),
                });
                setSnapshot((prev) => prev && { ...prev, questions: prev.questions.filter((q) => q.questionId !== id) });
              }}
            />
          </div>
        </div>
      )}

      {!hasAnySegment && contextControl ? (
        <div className="shrink-0 px-4 pt-1 sm:px-6">
          <div className="atris-chat-composer-column flex justify-end">{contextControl}</div>
        </div>
      ) : hasAnySegment ? (
        <div data-planning-status-dock className="shrink-0 px-4 pt-1 sm:px-6">
          <div className="atris-chat-composer-column">
            {hasActivity && (
              <TurnProcessView
                key={`drawer:${turnKey}`}
                pinned="planning"
                steps={steps}
                swarm={hasSwarm ? swarm : undefined}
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

            {hasSwarm && (
              <ManualSwarmPanel
                key={`drawer:${base}`}
                triggerLabel="Swarm"
                summaryText={offline ? (tr ? 'Bağlantı kesildi' : 'Disconnected') : undefined}
                dropdownPlacement="top"
                dockMode="drawer"
                open={openDrawer === 'swarm'}
                onOpenChange={(next) => setOpenDrawer(next ? 'swarm' : null)}
                panelId={swarmPanelId}
                agentId={base}
                swarm={swarm}
                onOpenOverview={handleOpenOverview}
                onOpenBoard={handleOpenBoard}
                onInspectWorker={handleInspectWorker}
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
                  pinned="planning"
                  steps={steps}
                  swarm={hasSwarm ? swarm : undefined}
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

              {hasSwarm && (
                <>
                  {hasActivity && <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border/60 sm:inline-block" />}
                  <ManualSwarmPanel
                    key={`trigger:${base}`}
                    triggerLabel="Swarm"
                    summaryText={offline ? (tr ? 'Bağlantı kesildi' : 'Disconnected') : undefined}
                    dropdownPlacement="top"
                    dockMode="trigger"
                    dockExpand={!hasActivity}
                    open={openDrawer === 'swarm'}
                    onOpenChange={(next) => setOpenDrawer(next ? 'swarm' : null)}
                    panelId={swarmPanelId}
                    agentId={base}
                    swarm={swarm}
                    onOpenOverview={handleOpenOverview}
                    onOpenBoard={handleOpenBoard}
                    onInspectWorker={handleInspectWorker}
                  />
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
      ) : null}

      {hasSwarm && (
        <ManualSwarmInspector
          observed={observed}
          agentId={base}
          apiBase={base}
          cwd=""
          swarm={swarm}
          open={inspectorOpen}
          onOpenChange={setInspectorOpen}
          tab={tab}
          onTabChange={setTab}
          transcriptStack={stack}
          onSelectTranscript={(nextTarget) => {
            setStack([nextTarget]);
            setTab('transcript');
          }}
          onPushTranscript={(nextTarget) => {
            setStack((prev) => [...prev, nextTarget]);
            setTab('transcript');
          }}
          onPopTranscript={() => {
            if (stack.length <= 1) setTab('overview');
            setStack((prev) => prev.slice(0, -1));
          }}
          onJumpTranscriptStack={(index) => setStack((prev) => prev.slice(0, index + 1))}
        />
      )}
    </>
  );
}

function PlanningWorkerDecision({
  approval,
  name,
  disabled,
  decide,
}: {
  approval: Approval;
  name: string;
  disabled: boolean;
  decide: (decision: 'approved' | 'rejected') => Promise<void>;
}) {
  const { t, isTurkish: tr } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const handle = async (decision: 'approved' | 'rejected') => {
    setBusy(true);
    try {
      await decide(decision);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset disabled={disabled || busy} className="min-w-0 rounded-lg border border-border bg-card p-3 text-xs">
      <legend className="max-w-full truncate font-medium">
        {name} · {tr ? 'İşlem izni' : 'Action approval'}
      </legend>
      <p className="max-h-20 overflow-auto [overflow-wrap:anywhere]">{approval.summary}</p>
      {failed && <p role="alert">{tr ? 'İzin uygulanamadı.' : 'Could not apply the decision.'}</p>}
      <div className="mt-2 flex gap-2">
        <button type="button" className="rounded-md border px-3 py-2" onClick={() => void handle('rejected')}>
          {t('Deny')}
        </button>
        <button
          type="button"
          className="rounded-md bg-primary px-3 py-2 text-primary-foreground"
          onClick={() => void handle('approved')}
        >
          {t('Allow once')}
        </button>
      </div>
    </fieldset>
  );
}

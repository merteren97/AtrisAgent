import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertTriangle,
  AtSign,
  Clock3,
  FileText,
  Globe,
  Loader2,
  Paperclip,
  Send,
  Settings2,
  Sparkles,
  Square,
  Terminal,
  X,
  Zap,
} from 'lucide-react';
import { trustProfileToUnifiedPermissionMode } from '@atris-agent-code/domain';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { OrchestratorModelSelector } from '@/components/orchestrator/orchestrator-model-selector';
import { OrchestratorPreferenceFields } from '@/components/orchestrator/orchestrator-defaults';
import { TierRoutingPopover } from '@/components/orchestrator/tier-routing-popover';
import { useMcpLinks } from '../manual/mcp-connections';
import { WebAgentButton, type TurnWorker } from '@/components/orchestrator/web-agent-button';
import { PermissionModeSelector } from '@/components/shared/PermissionModeSelector';
import { AutomationSettingsFields } from './trust-mode-selector';
import { useOrchestrationGraphStore } from '@/stores/orchestration-graph-store';
import { useOrchestratorAttachments, canPreviewAttachment } from '@/stores/orchestrator-attachments-store';
import { useOrchestratorPreferences, useOrchestratorPreferencesStore } from '@/stores/orchestrator-preferences-store';
import { useMissionStore, type StartMissionOptions, type TurnDelivery } from '@/stores/mission-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useAccountStore } from '@/stores/account-store';
import { AGENT_ROLES, parseAgentDirective } from '@/lib/agent-directive';
import { resolveOrchestratorRoute } from '@/lib/orchestrator-route';
import { cn } from '@/lib/utils';
import { useI18n } from '@/stores/language-store';
import { IntegrationMentionOptions, matchingIntegrationMentions, useConnectedIntegrationMentions } from '@/components/integrations/integration-mentions';
import { MentionTextarea } from '@/components/integrations/mention-textarea';
import { extractClipboardFiles } from '@/lib/clipboard-files';
import { ComposerResizeHandle } from '@/components/shared/ComposerResizeHandle';
import { ImageLightbox } from '@/components/shared/ImageLightbox';

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'blocked']);
const COMMANDS = [
  { id: 'plan', label: 'Plan without launching workers' },
  { id: 'agent', label: 'Delegate a focused task' },
  { id: 'review', label: 'Request a focused review' },
  { id: 'summarize', label: 'Summarize the current work' },
];

function ComposerAttachmentChip({
  file,
  onOpen,
  onRemove,
}: {
  file: File;
  onOpen: () => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string>();
  const isImage = canPreviewAttachment(file);

  useEffect(() => {
    if (!isImage) {
      setUrl(undefined);
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file, isImage]);

  return (
    <div
      className={cn(
        'group relative flex h-16 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border bg-muted/40',
        isImage ? 'w-16' : 'w-28',
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={t('Preview {name}', { name: file.name })}
        title={file.name}
        className="flex h-full w-full flex-col items-center justify-center gap-1 px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {isImage && url ? (
          <img src={url} alt={file.name} className="h-full w-full object-cover transition-transform group-hover:scale-105" />
        ) : (
          <>
            <FileText className="h-5 w-5 shrink-0 text-muted-foreground" />
            <span className="w-full truncate text-[10px] text-muted-foreground">{file.name}</span>
          </>
        )}
      </button>
      <button
        type="button"
        onClick={onRemove}
        aria-label={t('Remove {name}', { name: file.name })}
        className="absolute right-0.5 top-0.5 rounded-full bg-background/90 p-0.5 text-foreground shadow-sm hover:bg-destructive hover:text-destructive-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

import { resolveWorkerBindings, useExternalRouting } from '@/stores/external-routing-store';

// A single mounted composer preserves drafts, attachments and controls throughout a turn.
export function ChatComposer() {
  const { t } = useI18n();
  const { preferences, updatePreferences, scopeKey, workspaceId, missionId, draft: message, setDraft: setMessage, customized } = useOrchestratorPreferences();
  const routing = useExternalRouting(state => workspaceId ? state.routes[workspaceId] : undefined);
  const externalMcpRoles = resolveWorkerBindings(routing, preferences.teamTemplate, preferences.agentProfileIds);
  const attachmentState = useOrchestratorAttachments(scopeKey, workspaceId);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [height, setHeight] = useState(72);
  const [previewFile, setPreviewFile] = useState<File | null>(null);
  const [sending, setSending] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [saveNotice, setSaveNotice] = useState('');
  const [delivery, setDelivery] = useState<TurnDelivery>('queue');
  const [deliveryFeedback, setDeliveryFeedback] = useState<{ effective: string; reason?: string } | null>(null);
  const [picker, setPicker] = useState<'mention' | 'command' | null>(null);
  const integrations = useConnectedIntegrationMentions(picker === 'mention');
  const [integrationNotice, setIntegrationNotice] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [scopedFullAccessByIdentity, setScopedFullAccessByIdentity] = useState<Record<string, boolean>>({});
  const snapshot = useOrchestrationGraphStore((state) => (missionId ? state.snapshotsByMission[missionId] : undefined));
  const { missions, loading, pendingMissionStart, composerInput, setComposerInput, queuedTurns, error } = useMissionStore(useShallow((state) => ({
    missions: state.missions,
    loading: state.loading,
    pendingMissionStart: state.pendingMissionStart,
    composerInput: state.composerInput,
    setComposerInput: state.setComposerInput,
    queuedTurns: state.queuedTurns,
    error: state.error,
  })));
  const { discoveredModels, runtimes, serviceOnline } = useAccountStore(useShallow((state) => ({
    discoveredModels: state.discoveredModels,
    runtimes: state.runtimes,
    serviceOnline: state.serviceOnline,
  })));

  const mission = missions.find((item) => item.id === missionId);
  const busy = Boolean(mission && !TERMINAL.has(mission.status));
  const locked = sending || attachmentState.uploading || loading || Boolean(pendingMissionStart) || !workspaceId;
  const isV4Thread = Boolean(
    (mission as { engine?: string } | undefined)?.engine === 'v4_thread'
    || (snapshot?.mission as { engine?: string } | undefined)?.engine === 'v4_thread'
    || (snapshot as { engine?: string } | undefined)?.engine === 'v4_thread',
  );
  const isIsolated = Boolean(
    snapshot?.tasks.some((task) => Boolean(task.worktreeId))
    || snapshot?.agents.some((agent) => Boolean(agent.worktreeId) || agent.workspaceMode === 'worktree' || agent.workspaceMode === 'isolated'),
  );
  const isReadOnlyWorkMode = preferences.workMode === 'research' || preferences.workMode === 'plan';
  const permissionScopeKey = missionId
    ? `mission:${missionId}`
    : `workspace:${workspaceId || 'default'}`;
  const hasScopedFullAccess = !isV4Thread && Boolean(scopedFullAccessByIdentity[permissionScopeKey]);
  const [worker, setWorker] = useState<TurnWorker>();
  const turnWorker = worker?.scope === scopeKey ? worker : undefined;
  const webLinks = useMcpLinks(turnWorker ? workspaceId ?? undefined : undefined);
  const workerReady = turnWorker && webLinks.some(item => item.id === turnWorker.id && item.kind === 'worker'
    && item.workspaceId === workspaceId && item.status === 'ready' && item.connected);
  const mcpRoleKeys = Object.keys(externalMcpRoles);
  const mcpSummary = mcpRoleKeys.filter((key) => !key.startsWith('profile:')).join(', ');
  const preferredCoordinatorModel = discoveredModels.find((m) => m.catalogId === preferences.selectedModel);
  const directive = useMemo(
    () => parseAgentDirective(message, discoveredModels, 'Orchestrator', { preferredRuntimeType: preferredCoordinatorModel?.runtimeType }),
    [message, discoveredModels, preferredCoordinatorModel?.runtimeType],
  );
  const route = useMemo(() => resolveOrchestratorRoute(directive, preferences, discoveredModels), [directive, preferences, discoveredModels]);
  const hasModel = discoveredModels.some(
    (model) => model.available && (!model.suitableRoles.length || model.suitableRoles.some((role) => role.toLowerCase() === 'orchestrator')),
  );
  const filter = message.match(/@([\w-]*)$/)?.[1]?.toLowerCase() || '';
  const commandFilter = message.match(/^\/(\w*)$/)?.[1]?.toLowerCase() || '';
  const queued = queuedTurns.filter((turn) => turn.missionId === missionId).length;

  // Determine live-steer capability for the active coordinator model/runtime
  const activeCoordinatorModel = discoveredModels.find((m) => m.catalogId === preferences.selectedModel)
    || discoveredModels.find((m) => m.available && (!m.suitableRoles.length || m.suitableRoles.some((r) => r.toLowerCase() === 'orchestrator')));
  const activeRuntimeStatus = activeCoordinatorModel
    ? runtimes.find((r) => r.runtimeType === activeCoordinatorModel.runtimeType)
    : undefined;
  const supportsLiveSteer = activeRuntimeStatus?.adapterCapabilities?.liveSteer ?? true;

  const steerDowngradePreview = useMemo(() => {
    if (!busy || delivery !== 'steer') return null;
    if (attachmentState.files.length > 0) {
      return t('Attachments start a new queued turn rather than steering mid-turn.');
    }
    if (directive.modelCatalogId || directive.targetRole) {
      return t('Route or model overrides queue as a new turn.');
    }
    if (!supportsLiveSteer) {
      return t('{runtime} queues mid-turn guidance until the next turn.', { runtime: activeRuntimeStatus?.name || t('Active CLI') });
    }
    return null;
  }, [busy, delivery, attachmentState.files.length, directive.modelCatalogId, directive.targetRole, supportsLiveSteer, activeRuntimeStatus?.name, t]);

  useEffect(() => {
    setPicker(null);
    setLocalError(null);
    setSaveNotice('');
    setDelivery('queue');
    setDeliveryFeedback(null);
    setIntegrationNotice(false);
  }, [scopeKey]);

  useEffect(() => {
    if (!composerInput) return;
    setMessage(composerInput);
    setComposerInput('');
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [composerInput, setComposerInput, setMessage]);

  const submit = async () => {
    if (locked || !serviceOnline || !hasModel || route.error || (!message.trim() && !attachmentState.files.length)) return;
    if (turnWorker && !workerReady) return;
    setSending(true);
    setLocalError(null);
    setDeliveryFeedback(null);
    const submittedKey = scopeKey;
    const submittedMissionId = missionId;
    const submittedWorkspaceId = workspaceId;
    const submittedDelivery = turnWorker ? 'queue' : delivery;
    const submittedBusy = busy;
    const submittedPreferences = preferences;
    const submittedMessage = message;
    const expectedDowngrade = steerDowngradePreview;

    try {
      const uploaded = await attachmentState.upload();
      const liveModels = useAccountStore.getState().discoveredModels;
      const liveCoordinator = liveModels.find((m) => m.catalogId === submittedPreferences.selectedModel);
      const liveRoute = resolveOrchestratorRoute(
        parseAgentDirective(submittedMessage, liveModels, 'Orchestrator', { preferredRuntimeType: liveCoordinator?.runtimeType }),
        submittedPreferences,
        liveModels,
      );
      if (liveRoute.error) throw new Error(liveRoute.error);

      const options: StartMissionOptions = {
        teamTemplate: submittedPreferences.teamTemplate,
        externalMcpRoles: turnWorker ? { ...externalMcpRoles, [turnWorker.role]: turnWorker.id } : externalMcpRoles,
        agentProfileIds: submittedPreferences.agentProfileIds,
        trustMode: submittedPreferences.trustMode,
        automationSettings: submittedPreferences.automationSettings,
        ...liveRoute.options,
        ...uploaded,
        ...(!submittedBusy || submittedDelivery !== 'steer' || uploaded.attachmentIds.length
          ? {
              workMode: submittedPreferences.workMode,
              teamLaunch: submittedPreferences.teamLaunch,
              orchestrationMode: submittedPreferences.orchestrationMode,
            }
          : {}),
      };

      const store = useMissionStore.getState();
      if (submittedMissionId && submittedBusy) {
        await store.sendMissionCommand(submittedMissionId, submittedMessage, submittedDelivery, options);
        if (submittedDelivery === 'steer' && expectedDowngrade) {
          setDeliveryFeedback({ effective: 'queue', reason: expectedDowngrade });
        } else if (submittedDelivery === 'steer') {
          setDeliveryFeedback({ effective: 'steer' });
        }
      } else if (submittedMissionId) {
        await store.continueMission(submittedMissionId, submittedMessage, options);
      } else {
        await store.startMission(submittedMessage, submittedWorkspaceId || undefined, options);
      }

      const result = useMissionStore.getState();
      if (result.error) throw new Error(result.error);

      if (turnWorker) setWorker(current => current === turnWorker ? undefined : current);
      const prefStore = useOrchestratorPreferencesStore.getState();
      const destination = submittedMissionId || result.activeMissionId;
      const destinationKey = destination ? `conversation:${destination}` : submittedKey;
      if (!submittedMissionId && !prefStore.conversations[destinationKey]) {
        prefStore.setConversation(destinationKey, submittedPreferences);
      }
      if (prefStore.drafts[submittedKey] === submittedMessage) {
        prefStore.setDraft(submittedKey, '');
      }
      const activeScopeKey = result.activeMissionId ? `conversation:${result.activeMissionId}` : submittedKey;
      if (activeScopeKey === submittedKey || (!submittedMissionId && activeScopeKey === destinationKey)) {
        attachmentState.clearFiles();
      }
      setPicker(null);
      setIntegrationNotice(false);
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : t('Message could not be delivered. Your draft and attachments are retained.'));
    } finally {
      setSending(false);
    }
  };

  const chooseMention = (role: string) => {
    setMessage(message.replace(/@[\w-]*$/, `@${role} `));
    setPicker(null);
    textareaRef.current?.focus();
  };
  const chooseIntegration = (mention: string) => {
    chooseMention(mention);
    setIntegrationNotice(mention !== 'github');
  };
  const chooseCommand = (command: string) => {
    setMessage(message.replace(/^\/\w*$/, `/${command} `));
    setPicker(null);
    textareaRef.current?.focus();
  };

  const handleStopMission = async () => {
    if (!missionId || cancelling) return;
    setCancelling(true);
    setLocalError(null);
    try {
      await useMissionStore.getState().stopMission(missionId);
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : t('Mission cancellation failed.'));
    } finally {
      setCancelling(false);
    }
  };

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape' && picker) {
      setPicker(null);
      return;
    }
    if (event.key === 'Tab' && !event.shiftKey && !event.nativeEvent.isComposing && picker === 'mention') {
      const role = AGENT_ROLES.find((value) => value.toLowerCase().includes(filter));
      const integration = matchingIntegrationMentions(integrations.items, filter)[0];
      if (role || integration) {
        event.preventDefault();
        if (role) chooseMention(role);
        else if (integration) chooseIntegration(integration.mention);
      }
      return;
    }
    if (event.nativeEvent.isComposing || event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    const role = AGENT_ROLES.find((value) => value.toLowerCase().includes(filter));
    const command = COMMANDS.find((value) => value.id.includes(commandFilter));
    if (picker === 'mention' && role) chooseMention(role);
    else if (picker === 'mention') {
      const match = matchingIntegrationMentions(integrations.items, filter)[0];
      if (match) chooseIntegration(match.mention);
    } else if (picker === 'command' && command) {
      chooseCommand(command.id);
    } else {
      void submit();
    }
  };

  const visibleError = localError || attachmentState.error || route.error || error;

  return (
    <div className="shrink-0 border-t border-border bg-background">
      <div className="mx-auto max-w-4xl px-4 py-3">
        {busy && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <div className="flex min-w-0 items-center gap-2">
              <Clock3 className="h-3.5 w-3.5 shrink-0" />
              <span>{t('Work is in progress. Keep the conversation going.')}</span>
              {queued > 0 && <span className="tabular-nums">{t('{count} queued', { count: queued })}</span>}
            </div>
            <div className="flex items-center gap-1.5">
              {delivery === 'steer' && supportsLiveSteer && !steerDowngradePreview && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                  <Zap className="h-2.5 w-2.5" />{t('Live Steer')}
                </span>
              )}
              <select
                aria-label={t('Message delivery')}
                className="h-7 max-w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
                value={delivery}
                disabled={Boolean(turnWorker)}
                onChange={(event) => setDelivery(event.target.value as TurnDelivery)}
              >
                <option value="queue">{t('Queue for next turn')}</option>
                <option value="steer">{t('Guide current work (Steer)')}</option>
                <option value="stop_and_replan">{t('Stop and replan')}</option>
              </select>
            </div>
          </div>
        )}
        {(directive.dynamicAgent || directive.teamWideModel) && (
          <div className="mb-2 flex items-start gap-2 rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs">
            <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
            <span>
              {directive.teamWideModel
                ? t('Worker override: {model} · coordinator unchanged', { model: directive.modelName || t('selected model') })
                : t('Delegate to {role}', { role: directive.targetRole || t('a specialist') })}
            </span>
          </div>
        )}
        <div
          className={cn(
            'relative rounded-2xl border bg-card px-3 pb-2 pt-3 shadow-sm transition-colors focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-ring/15',
            dragging ? 'border-primary bg-primary/5' : 'border-input',
          )}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes('Files')) {
              event.preventDefault();
              if (!locked) setDragging(true);
            }
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
          }}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            if (!locked) attachmentState.addFiles(Array.from(event.dataTransfer.files));
          }}
        >
          {dragging && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary bg-background/95 text-sm font-medium">
              {t('Drop files into this conversation')}
            </div>
          )}
          {picker && (
            <div className="absolute bottom-full left-0 z-20 mb-2 w-[min(300px,calc(100vw-2rem))] rounded-lg border border-border bg-popover p-1 shadow-lg">
              {picker === 'mention' ? (
                <>
                  {AGENT_ROLES.filter((role) => role.toLowerCase().includes(filter)).map((role, index) => (
                    <button
                      key={role}
                      type="button"
                      onClick={() => chooseMention(role)}
                      className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-xs hover:bg-accent ${index === 0 ? 'bg-accent' : ''}`}
                    >
                      <AtSign className="h-3.5 w-3.5" />
                      {role}
                      {index === 0 && <kbd className="ml-auto rounded border border-border px-1 text-[10px] text-muted-foreground">Tab</kbd>}
                    </button>
                  ))}
                  <IntegrationMentionOptions
                    {...integrations}
                    query={filter}
                    onSelect={chooseIntegration}
                    first={!AGENT_ROLES.some((role) => role.toLowerCase().includes(filter))}
                  />
                </>
              ) : (
                COMMANDS.filter((command) => command.id.includes(commandFilter)).map((command) => (
                  <button
                    key={command.id}
                    type="button"
                    onClick={() => chooseCommand(command.id)}
                    className="block w-full rounded-md px-3 py-2 text-left hover:bg-accent"
                  >
                    <span className="block text-xs font-medium">/{command.id}</span>
                    <span className="text-xs text-muted-foreground">{t(command.label)}</span>
                  </button>
                ))
              )}
            </div>
          )}

          {attachmentState.files.length > 0 && (
            <div aria-label={t('Attached files')} className="mb-2 flex gap-2 overflow-x-auto border-b border-border/60 pb-3">
              {attachmentState.files.map((file, index) => (
                <ComposerAttachmentChip
                  key={`${file.name}-${file.size}-${file.lastModified}-${index}`}
                  file={file}
                  onOpen={() => setPreviewFile(file)}
                  onRemove={() => {
                    if (previewFile === file) setPreviewFile(null);
                    attachmentState.removeFile(index);
                  }}
                />
              ))}
            </div>
          )}

          <MentionTextarea
            ref={textareaRef}
            aria-label={t('Mission message')}
            value={message}
            disabled={locked}
            placeholder={
              !workspaceId
                ? t('Open a project to begin…')
                : busy
                  ? t('Add a follow-up or guide the current work…')
                  : preferences.orchestrationMode === 'prompt_driven'
                    ? t('Describe your goal (runs 1 agent directly, or ask for subagents/models/CLIs in your prompt)…')
                    : t('Describe your goal. AtrisAgent will assemble the right team…')
            }
            onChange={(event) => {
              const value = event.target.value;
              setMessage(value);
              setPicker(/(?:^|\s)@([\w-]*)$/.test(value) ? 'mention' : /^\/\w*$/.test(value) ? 'command' : null);
              setLocalError(null);
            }}
            onKeyDown={keyDown}
            onPaste={(event) => {
              const files = extractClipboardFiles(event.clipboardData);
              if (files.length && !locked) {
                event.preventDefault();
                attachmentState.addFiles(files);
              }
            }}
            style={{ height }}
            className="block w-full resize-none bg-transparent px-1 py-1 text-sm leading-6 outline-none placeholder:text-muted-foreground disabled:opacity-60"
          />

          <ComposerResizeHandle height={height} onHeightChange={setHeight} />

          <input
            ref={fileRef}
            type="file"
            multiple
            tabIndex={-1}
            className="hidden"
            aria-label={t('Attach files')}
            onChange={(event) => {
              attachmentState.addFiles(Array.from(event.target.files || []));
              event.target.value = '';
            }}
          />

          {turnWorker && <div role="status" className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
            <Globe className="size-3.5 shrink-0" />
            <span>{t('Web worker for this turn')} · {turnWorker.role}</span>
            {!workerReady && <span>{t('The selected web worker is not connected. Pair it in the worker inbox or remove it.')}</span>}
            <Button type="button" variant="ghost" size="icon" className="ml-auto size-7 shrink-0" disabled={sending}
              aria-label={t('Remove worker from this turn')} onClick={() => setWorker(undefined)}>×</Button>
          </div>}
          <div className="mt-1 flex flex-wrap items-center justify-between gap-1.5 border-t border-border/70 pt-2">
            <div className="flex min-w-0 flex-wrap items-center gap-0.5">
              <PermissionModeSelector
                scopeKey={permissionScopeKey}
                onWorkspacePreference={mode => {
                  if (!workspaceId || missionId || isV4Thread || mode === 'full_access') return;
                  const current = useOrchestratorPreferencesStore.getState().conversations[scopeKey];
                  if (current) return;
                  if (mode === 'read_only') updatePreferences({workMode:'plan'});
                  else updatePreferences({trustMode:mode === 'auto_safe' ? 'Autonomous' : 'Balanced'});
                }}
                scopeType={missionId ? 'mission' : 'workspace'}
                runtimeType={activeCoordinatorModel?.runtimeType || 'codex'}
                role={isV4Thread ? 'orchestrator' : (isReadOnlyWorkMode ? 'researcher' : 'builder')}
                scope="orchestrator"
                workspaceId={workspaceId}
                sessionId={missionId ?? undefined}
                isolated={isIsolated}
                capabilities={activeRuntimeStatus?.adapterCapabilities}
                compactTrigger
                side="top"
                align="start"
                initialMode={
                  isV4Thread
                    ? 'read_only'
                    : hasScopedFullAccess
                      ? 'full_access'
                      : isReadOnlyWorkMode
                        ? 'read_only'
                        : trustProfileToUnifiedPermissionMode(
                            preferences.trustMode === 'Autonomous' ? 'auto' : 'ask',
                          )
                }
                onApplyMode={(nextMode, context) => {
                  if (nextMode === 'full_access') {
                    // Keep full_access scoped strictly to this execution identity; never mutate global Autonomous.
                    if (context.fullAccessConfirmed && !isV4Thread) {
                      setScopedFullAccessByIdentity((prev) => ({
                        ...prev,
                        [permissionScopeKey]: true,
                      }));
                    }
                    return;
                  }
                  setScopedFullAccessByIdentity((prev) => {
                    if (!prev[permissionScopeKey]) return prev;
                    const { [permissionScopeKey]: _removed, ...rest } = prev;
                    return rest;
                  });
                  if (isV4Thread) {
                    return;
                  }
                  if (nextMode === 'read_only') {
                    updatePreferences({ workMode: 'plan' });
                    return;
                  }
                  const nextTrustMode = nextMode === 'auto_safe'
                    ? 'Autonomous'
                    : preferences.trustMode === 'Autonomous'
                      ? 'Balanced'
                      : preferences.trustMode;
                  updatePreferences({
                    trustMode: nextTrustMode,
                    ...(isReadOnlyWorkMode ? { workMode: 'auto' } : {}),
                  });
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('Attach files')}
                className="h-7 w-7 text-muted-foreground"
                disabled={locked}
                onClick={() => fileRef.current?.click()}
              >
                <Paperclip className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('Target a specialist')}
                className="h-7 w-7 text-muted-foreground"
                disabled={locked}
                onClick={() => {
                  setMessage(`${message}${message ? ' ' : ''}@`);
                  setPicker('mention');
                  textareaRef.current?.focus();
                }}
              >
                <AtSign className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('Mission commands')}
                className="h-7 w-7 text-muted-foreground"
                disabled={locked}
                onClick={() => {
                  setMessage('/');
                  setPicker('command');
                  textareaRef.current?.focus();
                }}
              >
                <Terminal className="h-3.5 w-3.5" />
              </Button>
            </div>
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
              <WebAgentButton draft={message} onWorker={next => { setDelivery('queue'); setWorker(next); }} disabled={sending} />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t('Conversation settings')}
                title={t('Work settings')}
                className="h-7 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setSaveNotice('');
                  setSettingsOpen(true);
                }}
              >
                <Settings2 className="h-3.5 w-3.5 shrink-0" />
              </Button>
              <TierRoutingPopover compact align="end" side="top" />
              <OrchestratorModelSelector />
              {busy && missionId && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t('Stop mission')}
                  title={t('Stop / Cancel Run')}
                  disabled={cancelling}
                  onClick={() => void handleStopMission()}
                  className="h-7 gap-1 px-2 text-xs font-medium text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  {cancelling ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Square className="h-3 w-3 fill-current" />
                  )}
                  <span>{cancelling ? t('Stopping…') : t('Stop')}</span>
                </Button>
              )}
              <Button
                type="button"
                size="icon"
                className="h-7 w-7 shrink-0"
                aria-label={busy ? t('Send with {delivery} delivery', { delivery }) : missionId ? t('Continue conversation') : t('Send mission')}
                disabled={locked || Boolean(turnWorker && !workerReady) || !serviceOnline || !hasModel || Boolean(route.error) || (!message.trim() && !attachmentState.files.length)}
                onClick={() => void submit()}
              >
                {sending || attachmentState.uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              </Button>
            </div>
          </div>
        </div>

        {visibleError && <p role="alert" className="mt-2 break-words text-xs text-destructive">{visibleError}</p>}
        {integrationNotice && (
          <p role="status" className="mt-2 text-xs text-muted-foreground">
            {t('Integration tool access is not yet available in chat; the mention is text only.')}
          </p>
        )}
        {(!serviceOnline || !hasModel) && (
          <div className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{!serviceOnline ? t('Connecting to the local service…') : t('Connect a compatible model to start.')}</span>
            <Button variant="link" size="sm" className="h-6 text-xs" onClick={() => useSettingsStore.getState().setActiveView('accounts')}>
              {t('Connections')}
            </Button>
          </div>
        )}
        {busy && delivery === 'steer' && (
          <p className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            {steerDowngradePreview ? (
              <>
                <AlertTriangle className="h-3 w-3 shrink-0 text-amber-400" />
                <span>{steerDowngradePreview}</span>
              </>
            ) : (
              <span>{t('Guidance reaches the next safe boundary. Attachments start a new turn; other settings apply to queued work.')}</span>
            )}
          </p>
        )}
        {deliveryFeedback?.reason && (
          <div role="status" className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
            <span className="flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{t('Delivered as queued: {reason}', { reason: deliveryFeedback.reason })}</span>
            </span>
            <button type="button" onClick={() => setDeliveryFeedback(null)} className="text-amber-800/80 hover:text-amber-950 dark:text-amber-300/80 dark:hover:text-amber-200" aria-label={t('Dismiss delivery notice')}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        {pendingMissionStart && (
          <p role="status" className="mt-2 text-xs text-muted-foreground">
            {t('Checking durable start acceptance before another request can be sent…')}
          </p>
        )}
      </div>

      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent className="max-h-[85vh] max-w-xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('Conversation settings')}</DialogTitle>
            <DialogDescription>
              {t('These choices apply to this conversation and its next turns. Active workers keep their current settings.')}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{isIsolated ? t('Isolated worktree') : t('Workspace')}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => { setSettingsOpen(false); useSettingsStore.getState().setActiveView('agents'); }}>
              <Globe className="size-4" />{mcpRoleKeys.length ? t('MCP routing: {roles}', { roles: mcpSummary || t('Specialist profiles') }) : t('MCP routing')}
            </Button>
          </div>
          <OrchestratorPreferenceFields value={preferences} onChange={updatePreferences} />
          <div className="border-t border-border pt-3">
            <h3 className="mb-1 text-xs font-semibold text-foreground">{t('Automation settings')}</h3>
            <AutomationSettingsFields compact automationSettings={preferences.automationSettings}
              setAutomationSettings={patch => updatePreferences({ automationSettings: { ...preferences.automationSettings, ...patch } })} />
          </div>
          <div className="flex flex-wrap gap-2 border-t border-border pt-4">
            <Button
              variant="outline"
              size="sm"
              disabled={!workspaceId}
              onClick={() => {
                useOrchestratorPreferencesStore.getState().saveDefaults(preferences, workspaceId || undefined);
                setSaveNotice(t('Saved as this project’s defaults.'));
              }}
            >
              {t('Save as project defaults')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                useOrchestratorPreferencesStore.getState().saveDefaults(preferences);
                setSaveNotice(t('Saved as application defaults.'));
              }}
            >
              {t('Save as application defaults')}
            </Button>
            {customized && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  useOrchestratorPreferencesStore.getState().resetConversation(scopeKey);
                  setSaveNotice(t('Using inherited defaults.'));
                }}
              >
                {t('Reset to defaults')}
              </Button>
            )}
          </div>
          {saveNotice && <p role="status" className="text-xs text-muted-foreground">{saveNotice}</p>}
        </DialogContent>
      </Dialog>

      {previewFile && <ImageLightbox file={previewFile} onClose={() => setPreviewFile(null)} />}
    </div>
  );
}

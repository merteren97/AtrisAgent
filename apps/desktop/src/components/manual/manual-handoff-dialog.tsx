import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  FileDiff,
  GitBranch,
  Layers,
  Loader2,
  MessageSquare,
  Search,
  Send,
  Sparkles,
  Users,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { RuntimeBrandIcon, RUNTIME_BRANDS } from '@/components/runtime/runtime-brand-icon';
import { apiRequest } from '@/lib/api-client';
import { useAccountStore, type DiscoveredModel } from '@/stores/account-store';
import { useI18n } from '@/stores/language-store';
import type { ManualAgent } from '@/stores/manual-store';
import type { RuntimeType } from '@atris-agent-code/domain';

export type HandoffDensity = 'compact' | 'balanced' | 'detailed';
export type HandoffDeliveryMode = 'auto' | 'draft';

export interface ManualHandoffPackResponse {
  handoffId: string;
  sourceAgentId: string;
  sourceAgentName: string;
  sourceRuntimeType: string;
  sourceModel: string;
  generatedAt: string;
  density: HandoffDensity;
  brief: string;
  archivePath?: string;
  stats: {
    messageCount: number;
    userTurns: number;
    assistantTurns: number;
    changedFileCount: number;
    swarmWorkerCount: number;
    briefChars: number;
    estimatedTokens: number;
    gitBranch?: string;
    recentCommits: string[];
    linkedPlanPath?: string;
  };
  highlights: {
    primaryGoal: string;
    latestUserPrompt: string;
    latestAssistantSummary: string;
    changedFiles: Array<{ path: string; status: string }>;
    pendingQuestions: string[];
    swarmHighlights: string[];
  };
}

export interface HandoffExecutionPayload {
  model: DiscoveredModel;
  reasoning?: string;
  brief: string;
  deliveryMode: HandoffDeliveryMode;
  pack: ManualHandoffPackResponse;
}

export interface HandoffOriginBanner {
  fromName: string;
  fromRuntime: string;
  fromModel: string;
  changedFileCount: number;
  estimatedTokens: number;
  deliveryMode: HandoffDeliveryMode;
  createdAt: number;
}

const providerLabel = (id: string) =>
  ({ claude_code: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity', openai_compatible: 'Local / API' } as Record<string, string>)[id] || id;

const defaultEffort = (model?: DiscoveredModel) => model?.defaultReasoning || model?.supportedReasoning?.[0];

function pickPreferredTarget(models: DiscoveredModel[], source: ManualAgent): DiscoveredModel | undefined {
  const available = models.filter(m => m.available && m.availability === 'available');
  const otherProvider = available.find(m => m.runtimeType !== source.runtimeType);
  if (otherProvider) return otherProvider;
  const otherAccount = available.find(m => m.accountProfileId !== source.accountProfileId);
  return otherAccount || available[0];
}

type TransferStage = 'idle' | 'preparing' | 'launching' | 'delivering' | 'done';

export function ManualHandoffDialog({
  open,
  source,
  initialModel,
  initialReasoning,
  canCreateAgent,
  onClose,
  onExecute,
}: {
  open: boolean;
  source: ManualAgent;
  initialModel?: DiscoveredModel;
  initialReasoning?: string;
  canCreateAgent: boolean;
  onClose: () => void;
  onExecute: (payload: HandoffExecutionPayload, onStage: (stage: Exclude<TransferStage, 'idle'>) => void) => Promise<void>;
}) {
  const { t, locale, isTurkish } = useI18n();
  const models = useAccountStore(state => state.discoveredModels);
  const [targetModelId, setTargetModelId] = useState<string>(() => initialModel?.catalogId || pickPreferredTarget(models, source)?.catalogId || '');
  const [targetRuntime, setTargetRuntime] = useState<RuntimeType>(() => initialModel?.runtimeType || pickPreferredTarget(models, source)?.runtimeType || 'antigravity');
  const [reasoning, setReasoning] = useState<string | undefined>(() => initialReasoning || defaultEffort(initialModel || pickPreferredTarget(models, source)));
  const [pickingTarget, setPickingTarget] = useState<boolean>(() => !initialModel);
  const [modelQuery, setModelQuery] = useState('');

  const [density, setDensity] = useState<HandoffDensity>('balanced');
  const [deliveryMode, setDeliveryMode] = useState<HandoffDeliveryMode>('auto');
  const [includeChangedFiles, setIncludeChangedFiles] = useState(true);
  const [includeGit, setIncludeGit] = useState(true);
  const [includeSwarm, setIncludeSwarm] = useState(true);
  const [extraNote, setExtraNote] = useState('');
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [editedBrief, setEditedBrief] = useState<string | null>(null);

  const [pack, setPack] = useState<ManualHandoffPackResponse | null>(null);
  const [loadingPack, setLoadingPack] = useState(false);
  const [packError, setPackError] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [stage, setStage] = useState<TransferStage>('idle');
  const [submitError, setSubmitError] = useState<string>();
  const requestSeq = useRef(0);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    requestSeq.current += 1;
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const selectedModel = useMemo(
    () => models.find(m => m.catalogId === targetModelId) || (targetModelId ? initialModel : undefined),
    [models, targetModelId, initialModel],
  );
  const effectiveReasoning = selectedModel?.supportedReasoning?.length
    ? (selectedModel.supportedReasoning.some(level => level === reasoning) ? reasoning : defaultEffort(selectedModel))
    : undefined;

  useEffect(() => {
    if (!open) return;
    const target = initialModel || pickPreferredTarget(models, source);
    setTargetModelId(target?.catalogId || '');
    setTargetRuntime(target?.runtimeType || 'antigravity');
    setReasoning(initialReasoning || defaultEffort(target));
    setPickingTarget(!initialModel);
    setModelQuery('');
    setEditedBrief(null);
    setStage('idle');
    setSubmitError(undefined);
  }, [open, initialModel, initialReasoning, source.id]);

  useEffect(() => {
    if (!open) return;
    const seq = ++requestSeq.current;
    // Mark loading immediately during debounce so Launch never uses a stale pack.
    setLoadingPack(true);
    setPackError(undefined);
    const timer = setTimeout(() => {
      void apiRequest<ManualHandoffPackResponse>(`/manual/agents/${encodeURIComponent(source.id)}/handoff-pack`, {
        method: 'POST',
        body: JSON.stringify({
          density,
          targetRuntimeType: selectedModel?.runtimeType,
          targetModelName: selectedModel ? `${selectedModel.name}${effectiveReasoning ? ` (${effectiveReasoning})` : ''}` : undefined,
          extraInstructions: extraNote.trim() || undefined,
          includeChangedFiles,
          includeGit,
          includeSwarm,
          persistArchive: false,
          locale: isTurkish ? 'tr' : 'en',
        }),
      })
        .then(result => {
          if (requestSeq.current !== seq) return;
          setPack(result);
        })
        .catch(cause => {
          if (requestSeq.current !== seq) return;
          setPackError(cause instanceof Error ? cause.message : t('Could not build handoff context.'));
        })
        .finally(() => {
          if (requestSeq.current === seq) setLoadingPack(false);
        });
    }, extraNote ? 260 : 0);
    return () => {
      clearTimeout(timer);
      requestSeq.current += 1;
    };
  }, [open, source.id, density, includeChangedFiles, includeGit, includeSwarm, extraNote, selectedModel?.catalogId, effectiveReasoning, isTurkish, t]);

  const activeBrief = editedBrief ?? pack?.brief ?? '';
  const activeTokens = Math.max(1, Math.round(activeBrief.length / 3.8));
  const activeKb = (new TextEncoder().encode(activeBrief).length / 1024).toFixed(1);
  const busy = stage !== 'idle' && stage !== 'done';
  const filteredModels = useMemo(
    () => models.filter(m =>
      m.runtimeType === targetRuntime
      && m.available
      && m.availability === 'available'
      && `${m.name} ${m.accountName}`.toLowerCase().includes(modelQuery.toLowerCase()),
    ),
    [models, targetRuntime, modelQuery],
  );

  const canLaunch = Boolean(selectedModel && activeBrief.trim() && canCreateAgent && !loadingPack && !busy);

  const handleLaunch = async () => {
    if (!canLaunch || !selectedModel || !pack) return;
    setSubmitError(undefined);
    setStage('preparing');
    try {
      let finalPack = pack;
      let finalBrief = activeBrief;
      if (editedBrief === null) {
        try {
          finalPack = await apiRequest<ManualHandoffPackResponse>(`/manual/agents/${encodeURIComponent(source.id)}/handoff-pack`, {
            method: 'POST',
            body: JSON.stringify({
              density,
              targetRuntimeType: selectedModel.runtimeType,
              targetModelName: `${selectedModel.name}${effectiveReasoning ? ` (${effectiveReasoning})` : ''}`,
              extraInstructions: extraNote.trim() || undefined,
              includeChangedFiles,
              includeGit,
              includeSwarm,
              persistArchive: true,
              locale: isTurkish ? 'tr' : 'en',
            }),
          });
          finalBrief = finalPack.brief;
        } catch {
          // Fall back to the already-loaded preview brief if archive persistence fails.
        }
      }
      await onExecute(
        {
          model: selectedModel,
          reasoning: effectiveReasoning,
          brief: finalBrief,
          deliveryMode,
          pack: finalPack,
        },
        nextStage => setStage(nextStage),
      );
      setStage('done');
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        onClose();
      }, 360);
    } catch (cause) {
      setStage('idle');
      setSubmitError(cause instanceof Error ? cause.message : t('Context handoff failed.'));
    }
  };

  const densityOptions: Array<{ id: HandoffDensity; label: string; hint: string }> = [
    { id: 'compact', label: t('Short'), hint: t('Latest goal & changes (~1k tok)') },
    { id: 'balanced', label: t('Balanced'), hint: t('Recent turns, decisions & files') },
    { id: 'detailed', label: t('Detailed'), hint: t('Deep history & full task list') },
  ];

  const stages: Array<{ key: Exclude<TransferStage, 'idle'>; label: string }> = [
    { key: 'preparing', label: t('Preparing structured handoff brief') },
    {
      key: 'launching',
      label: selectedModel
        ? t('Opening {provider} · {model}', { provider: t(providerLabel(selectedModel.runtimeType)), model: selectedModel.name })
        : t('Opening new agent session'),
    },
    {
      key: 'delivering',
      label: deliveryMode === 'auto'
        ? t('Queuing context for automatic delivery')
        : t('Placing context brief into composer draft'),
    },
  ];
  const stageOrder: Record<TransferStage, number> = { idle: -1, preparing: 0, launching: 1, delivering: 2, done: 3 };
  const currentStageIdx = stageOrder[stage];

  return (
    <Dialog open={open} onOpenChange={next => { if (!next && !busy) onClose(); }}>
      <DialogContent
        data-manual-handoff-dialog
        className="flex max-h-[min(88vh,740px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
      >
        {/* Header + Animated Source -> Target Bridge */}
        <div className="shrink-0 border-b border-border/70 bg-muted/25 px-5 py-4">
          <DialogHeader className="space-y-1 text-left">
            <DialogTitle className="flex items-center gap-2 text-base font-semibold">
              <Sparkles className="h-4 w-4 text-primary" />
              {t('Continue in another CLI or account')}
            </DialogTitle>
            <DialogDescription className="text-xs leading-5 text-muted-foreground">
              {t('Transfers a structured digest of this session, changed files, and git state so the new agent resumes right where you left off.')}
            </DialogDescription>
          </DialogHeader>

          {/* Animated Source -> Target Visual Bridge */}
          <div className="mt-3.5 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2.5">
            <div className="flex min-w-0 items-center gap-2.5 rounded-xl border border-border/80 bg-background/90 px-3 py-2.5 shadow-xs">
              <RuntimeBrandIcon runtimeId={source.runtimeType} className="h-5 w-5 shrink-0 text-foreground" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold text-foreground">{source.name}</p>
                <p className="truncate text-[11px] text-muted-foreground">
                  {t(providerLabel(source.runtimeType))} · {source.model}
                </p>
              </div>
            </div>

            <div className="flex flex-col items-center justify-center px-1" aria-hidden="true">
              <div className="relative flex items-center gap-1">
                <span className={`h-1.5 w-1.5 rounded-full transition-opacity duration-300 ${loadingPack || busy ? 'bg-primary motion-safe:animate-pulse' : 'bg-primary/50'}`} />
                <span className={`h-0.5 w-5 rounded-full transition-colors duration-300 ${stage === 'done' ? 'bg-emerald-500' : loadingPack || busy ? 'bg-primary' : 'bg-border'}`} />
                <span className={`flex h-6 w-6 items-center justify-center rounded-full border transition-all duration-200 ${
                  stage === 'done'
                    ? 'scale-105 border-emerald-500/40 bg-emerald-500/15 text-emerald-500'
                    : loadingPack || busy
                      ? 'border-primary/40 bg-primary/15 text-primary'
                      : 'border-border bg-background text-muted-foreground'
                }`}>
                  {stage === 'done' ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : loadingPack || busy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ArrowRight className="h-3.5 w-3.5 transition-transform duration-200" />
                  )}
                </span>
                <span className={`h-0.5 w-5 rounded-full transition-colors duration-300 ${stage === 'done' ? 'bg-emerald-500' : loadingPack || busy ? 'bg-primary' : 'bg-border'}`} />
                <span className={`h-1.5 w-1.5 rounded-full transition-opacity duration-300 ${stage === 'done' ? 'bg-emerald-500' : loadingPack || busy ? 'bg-primary motion-safe:animate-pulse' : 'bg-primary/50'}`} />
              </div>
            </div>

            <button
              type="button"
              disabled={busy}
              onClick={() => setPickingTarget(v => !v)}
              className="group flex min-w-0 items-center gap-2.5 rounded-xl border border-primary/40 bg-primary/[0.06] px-3 py-2.5 text-left shadow-xs transition-colors hover:bg-primary/[0.1] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RuntimeBrandIcon runtimeId={selectedModel?.runtimeType || targetRuntime} className="h-5 w-5 shrink-0 text-primary" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold text-foreground">
                  {selectedModel ? selectedModel.name : t('Select target CLI')}
                </p>
                <p className="truncate text-[11px] text-muted-foreground">
                  {selectedModel
                    ? `${selectedModel.accountName}${effectiveReasoning ? ` · ${effectiveReasoning}` : ''}`
                    : t('Choose account & model')}
                </p>
              </div>
              <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-200 ${pickingTarget ? 'rotate-180' : ''}`} />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Animated Transfer Progress View when executing */}
          {stage !== 'idle' ? (
            <div className="space-y-3 rounded-xl border border-primary/25 bg-primary/[0.04] p-4" role="status" aria-live="polite">
              <p className="text-xs font-semibold text-foreground">
                {stage === 'done' ? t('Handoff ready — switching to your new agent') : t('Transferring workspace context…')}
              </p>
              <ol className="space-y-2.5">
                {stages.map((item, idx) => {
                  const completed = currentStageIdx > idx || stage === 'done';
                  const active = currentStageIdx === idx && stage !== 'done';
                  return (
                    <li
                      key={item.key}
                      className={`flex items-center gap-2.5 rounded-lg border px-3 py-2 text-xs transition-all duration-200 ${
                        completed
                          ? 'border-emerald-500/30 bg-emerald-500/[0.06] text-foreground'
                          : active
                            ? 'border-primary/40 bg-background text-foreground shadow-xs'
                            : 'border-transparent bg-muted/30 text-muted-foreground'
                      }`}
                    >
                      {completed ? (
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
                      ) : active ? (
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
                      ) : (
                        <span className="h-2 w-2 shrink-0 rounded-full bg-muted-foreground/40" />
                      )}
                      <span className="min-w-0 flex-1 font-medium">{item.label}</span>
                    </li>
                  );
                })}
              </ol>
            </div>
          ) : (
            <>
              {/* Expandable Target CLI & Model Selector */}
              {pickingTarget && (
                <div className="space-y-2.5 rounded-xl border border-border bg-muted/20 p-3">
                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                    {RUNTIME_BRANDS.map(provider => (
                      <button
                        key={provider.id}
                        type="button"
                        aria-pressed={targetRuntime === provider.id}
                        onClick={() => {
                          setTargetRuntime(provider.id);
                          setModelQuery('');
                          const first = models.find(m => m.runtimeType === provider.id && m.available && m.availability === 'available');
                          setTargetModelId(first?.catalogId || '');
                          setReasoning(defaultEffort(first));
                        }}
                        className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors ${
                          targetRuntime === provider.id
                            ? 'border-primary/50 bg-primary/10 text-foreground'
                            : 'border-border bg-background/70 text-muted-foreground hover:bg-accent'
                        }`}
                      >
                        <RuntimeBrandIcon runtimeId={provider.id} className="h-4 w-4 shrink-0" />
                        <span className="truncate">{t(providerLabel(provider.id))}</span>
                      </button>
                    ))}
                  </div>
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                      value={modelQuery}
                      onChange={e => setModelQuery(e.target.value)}
                      placeholder={t('Search models or accounts…')}
                      className="h-8 pl-8 text-xs"
                    />
                  </div>
                  <div className="max-h-36 space-y-1 overflow-y-auto pr-0.5">
                    {filteredModels.map(model => (
                      <button
                        key={model.catalogId}
                        type="button"
                        onClick={() => {
                          setTargetModelId(model.catalogId);
                          setReasoning(defaultEffort(model));
                          setPickingTarget(false);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors ${
                          targetModelId === model.catalogId
                            ? 'border-primary/50 bg-primary/10 text-foreground'
                            : 'border-transparent bg-background/60 hover:bg-accent/60'
                        }`}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{model.name}</span>
                          <span className="block truncate text-[10px] text-muted-foreground">{model.accountName}</span>
                        </span>
                        {targetModelId === model.catalogId && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                      </button>
                    ))}
                    {!filteredModels.length && (
                      <p className="py-2 text-center text-xs text-muted-foreground">
                        {t('No matching models. Connect or verify this CLI in Accounts.')}
                      </p>
                    )}
                  </div>
                  {selectedModel?.supportedReasoning?.length ? (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-[11px] font-medium text-muted-foreground">{t('Reasoning level')}:</span>
                      {selectedModel.supportedReasoning.map(level => (
                        <Button
                          key={level}
                          type="button"
                          size="sm"
                          variant={effectiveReasoning === level ? 'secondary' : 'outline'}
                          onClick={() => setReasoning(level)}
                          className="h-6 px-2 text-[11px] capitalize"
                        >
                          {level}
                        </Button>
                      ))}
                    </div>
                  ) : null}
                </div>
              )}

              {/* What Transfers: 4 Visual Metric Tiles */}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded-xl border border-border/70 bg-card px-3 py-2">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <MessageSquare className="h-3.5 w-3.5 text-primary/80" />
                    <span>{t('Messages')}</span>
                  </div>
                  <p className="mt-1 text-sm font-semibold tabular-nums text-foreground">
                    {pack ? pack.stats.messageCount.toLocaleString(locale) : '—'}
                  </p>
                </div>
                <div className="rounded-xl border border-border/70 bg-card px-3 py-2">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <FileDiff className="h-3.5 w-3.5 text-primary/80" />
                    <span>{t('Changed files')}</span>
                  </div>
                  <p className="mt-1 text-sm font-semibold tabular-nums text-foreground">
                    {pack ? pack.stats.changedFileCount.toLocaleString(locale) : '—'}
                  </p>
                </div>
                <div className="rounded-xl border border-border/70 bg-card px-3 py-2">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <GitBranch className="h-3.5 w-3.5 text-primary/80" />
                    <span>Git</span>
                  </div>
                  <p className="mt-1 truncate text-sm font-semibold text-foreground" title={pack?.stats.gitBranch || ''}>
                    {pack?.stats.gitBranch || t('Local')}
                  </p>
                </div>
                <div className="rounded-xl border border-border/70 bg-card px-3 py-2">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Layers className="h-3.5 w-3.5 text-primary/80" />
                    <span>{t('Brief size')}</span>
                  </div>
                  <p className="mt-1 text-sm font-semibold tabular-nums text-foreground">
                    {pack ? `~${Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(activeTokens)} tok` : '—'}
                    <span className="ml-1 text-[10px] font-normal text-muted-foreground">({activeKb} KB)</span>
                  </p>
                </div>
              </div>

              {/* Context Depth + Included Layers */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground">{t('Context depth')}</span>
                  <div className="grid grid-cols-3 gap-1 rounded-xl border border-border bg-muted/30 p-1">
                    {densityOptions.map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={density === opt.id}
                        onClick={() => { setDensity(opt.id); setEditedBrief(null); }}
                        className={`rounded-lg px-2 py-1.5 text-xs font-medium transition-all duration-150 ${
                          density === opt.id
                            ? 'bg-background text-foreground shadow-xs'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {densityOptions.find(opt => opt.id === density)?.hint}
                  </p>
                </div>

                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground">{t('Delivery mode')}</span>
                  <div className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-muted/30 p-1">
                    <button
                      type="button"
                      aria-pressed={deliveryMode === 'auto'}
                      onClick={() => setDeliveryMode('auto')}
                      className={`rounded-lg px-2 py-1.5 text-xs font-medium transition-all duration-150 ${
                        deliveryMode === 'auto'
                          ? 'bg-background text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {t('Auto-send')}
                    </button>
                    <button
                      type="button"
                      aria-pressed={deliveryMode === 'draft'}
                      onClick={() => setDeliveryMode('draft')}
                      className={`rounded-lg px-2 py-1.5 text-xs font-medium transition-all duration-150 ${
                        deliveryMode === 'draft'
                          ? 'bg-background text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {t('Draft only')}
                    </button>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {deliveryMode === 'auto'
                      ? t('Queued safely and sent as soon as the new CLI is ready (waits for folder trust).')
                      : t('Opens the new agent and places the brief into the composer for review.')}
                  </p>
                </div>
              </div>

              {/* Included Layers Toggle Pills */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-[11px] font-medium text-muted-foreground">{t('Include')}:</span>
                {[
                  { id: 'files', label: t('Changed files'), icon: FileDiff, active: includeChangedFiles, toggle: () => { setIncludeChangedFiles(v => !v); setEditedBrief(null); } },
                  { id: 'git', label: t('Git branch & commits'), icon: GitBranch, active: includeGit, toggle: () => { setIncludeGit(v => !v); setEditedBrief(null); } },
                  { id: 'swarm', label: t('Swarm workers'), icon: Users, active: includeSwarm, toggle: () => { setIncludeSwarm(v => !v); setEditedBrief(null); } },
                ].map(chip => {
                  const Icon = chip.icon;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      aria-pressed={chip.active}
                      onClick={chip.toggle}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                        chip.active
                          ? 'border-primary/40 bg-primary/10 text-foreground'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <Icon className="h-3 w-3" />
                      <span>{chip.label}</span>
                      {chip.active && <Check className="h-3 w-3 text-primary" />}
                    </button>
                  );
                })}
              </div>

              {/* Optional User Focus Note */}
              <div className="space-y-1">
                <label htmlFor="handoff-focus-note" className="text-xs font-medium text-foreground">
                  {t('Focus instruction for the new agent (optional)')}
                </label>
                <textarea
                  id="handoff-focus-note"
                  rows={2}
                  maxLength={2000}
                  value={extraNote}
                  onChange={e => setExtraNote(e.target.value)}
                  placeholder={t('e.g., Continue with Shorts candidates and run Playwright checks…')}
                  className="w-full resize-none rounded-xl border border-input bg-background px-3 py-2 text-xs outline-none transition-colors focus-visible:border-primary/50 focus-visible:ring-2 focus-visible:ring-ring/20"
                />
              </div>

              {/* Collapsible Editable Brief Preview */}
              <div className="rounded-xl border border-border/80 bg-muted/20">
                <div className="flex items-center justify-between gap-2 px-3 py-2">
                  <button
                    type="button"
                    onClick={() => setPreviewExpanded(v => !v)}
                    className="flex items-center gap-1.5 text-xs font-medium text-foreground hover:text-primary"
                  >
                    {previewExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    <span>{t('Preview & edit handoff brief')}</span>
                    {loadingPack && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
                  </button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 gap-1 px-2 text-[11px]"
                    disabled={!activeBrief}
                    onClick={() => {
                      void navigator.clipboard.writeText(activeBrief).then(() => {
                        setCopied(true);
                        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                        copyTimerRef.current = setTimeout(() => {
                          copyTimerRef.current = null;
                          setCopied(false);
                        }, 1800);
                      }).catch(() => {});
                    }}
                  >
                    {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                    {copied ? t('Copied') : t('Copy')}
                  </Button>
                </div>
                {previewExpanded && (
                  <div className="border-t border-border/60 p-2.5">
                    <textarea
                      aria-label={t('Handoff brief preview')}
                      rows={8}
                      value={activeBrief}
                      onChange={e => setEditedBrief(e.target.value)}
                      className="w-full resize-y rounded-lg border border-input bg-background p-2.5 font-mono text-[11px] leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  </div>
                )}
              </div>
            </>
          )}

          {(packError || submitError) && (
            <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {packError || submitError}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/20 px-5 py-3">
          <p className="text-[11px] text-muted-foreground">
            {t('Original session stays open for reference. Secrets and private thoughts are excluded.')}
          </p>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>
              {t('Cancel')}
            </Button>
            <Button type="button" size="sm" disabled={!canLaunch} onClick={() => void handleLaunch()} className="gap-1.5">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              {deliveryMode === 'auto' ? t('Launch & hand off') : t('Open with draft')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

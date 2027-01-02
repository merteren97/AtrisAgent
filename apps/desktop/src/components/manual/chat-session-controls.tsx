import { useEffect, useState } from 'react';
import { ArrowRightLeft, ChevronDown, Search, Sparkles } from 'lucide-react';
import { Popover } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { RuntimeBrandIcon, RUNTIME_BRANDS } from '@/components/runtime/runtime-brand-icon';
import { useAccountStore, type DiscoveredModel } from '@/stores/account-store';
import { useI18n } from '@/stores/language-store';
import type { ManualAgent } from '@/stores/manual-store';

const defaultEffort = (model?: DiscoveredModel) => model?.defaultReasoning || model?.supportedReasoning?.[0];
const providerLabel = (id: string) => ({ claude_code: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity', openai_compatible: 'Local / API' } as Record<string, string>)[id] || id;
const pickDefaultModel = (items: DiscoveredModel[], preferredCatalogId?: string) =>
  items.find(model => model.catalogId === preferredCatalogId)
  || items.find(model => model.available && model.availability === 'available' && model.supportedReasoning?.length)
  || items.find(model => model.available && model.availability === 'available')
  || items[0];

export type ChatControlAgent = Pick<ManualAgent, 'id' | 'catalogId' | 'runtimeType' | 'accountProfileId' | 'model' | 'reasoning'>;

export function ChatSessionControls({
  agent,
  agents,
  pending,
  onApply,
  hasContext = false,
  onHandoff,
  compact: _compact = false,
}: {
  compact?: boolean;
  agent: ChatControlAgent;
  agents: readonly unknown[];
  pending: boolean;
  hasContext?: boolean;
  onHandoff?: (model: DiscoveredModel, reasoning?: string) => void;
  onApply: (model: DiscoveredModel, independent: boolean, reasoning?: string) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const models = useAccountStore(state => state.discoveredModels);
  const current = models.find(model => model.catalogId === agent.catalogId);
  const [expanded, setExpanded] = useState(false);
  const [runtime, setRuntime] = useState(agent.runtimeType);
  const [chosen, setChosen] = useState(agent.catalogId);
  const [query, setQuery] = useState('');
  const [reasoning, setReasoning] = useState(agent.reasoning || defaultEffort(current));
  const [carryContext, setCarryContext] = useState(true);
  const [applying, setApplying] = useState(false);
  const currentCatalogId = current?.catalogId;
  const currentDefaultEffort = defaultEffort(current);
  useEffect(() => {
    if (expanded) return;
    setRuntime(agent.runtimeType);
    setChosen(agent.catalogId);
    setReasoning(agent.reasoning || currentDefaultEffort);
  }, [agent.catalogId, agent.reasoning, agent.runtimeType, currentCatalogId, currentDefaultEffort, expanded]);

  const selected = models.find(model => model.catalogId === chosen && model.runtimeType === runtime);
  const effort = selected?.supportedReasoning?.some(level => level === reasoning) ? reasoning : defaultEffort(selected);
  const currentEffort = current?.supportedReasoning?.some(level => level === agent.reasoning) ? agent.reasoning : defaultEffort(current);
  const displayEffort = currentEffort || agent.reasoning;
  const options = models.filter(model => model.runtimeType === runtime && `${model.name} ${model.accountName}`.toLowerCase().includes(query.toLowerCase()));
  const busy = pending || applying;
  const independent = Boolean(selected && (selected.runtimeType !== agent.runtimeType || selected.accountProfileId !== agent.accountProfileId));
  const unchanged = Boolean(selected && !independent && selected.catalogId === agent.catalogId && (effort || undefined) === (agent.reasoning || currentDefaultEffort || undefined));
  const canApplySelected = Boolean(selected && !busy && selected.available && selected.availability === 'available' && !unchanged && (!independent || agents.length < 30));

  const apply = async (model: DiscoveredModel, level?: string) => {
    if (busy || !model.available || model.availability !== 'available') return;
    const isIndependent = model.runtimeType !== agent.runtimeType || model.accountProfileId !== agent.accountProfileId;
    if (isIndependent && agents.length >= 30) return;
    const appliedLevel = model.supportedReasoning?.length ? (level || defaultEffort(model)) : undefined;
    if (!isIndependent && model.catalogId === agent.catalogId && appliedLevel === (agent.reasoning || currentDefaultEffort)) return;
    setApplying(true);
    try {
      const ok = await onApply(model, isIndependent, appliedLevel);
      if (ok) {
        setExpanded(false);
      } else {
        setChosen(agent.catalogId);
        setReasoning(agent.reasoning || currentDefaultEffort);
      }
    } finally { setApplying(false); }
  };

  return <div className="flex min-w-0 items-center gap-1">
    <Popover.Root open={expanded} onOpenChange={open => {
      setExpanded(open);
      if (open) {
        setRuntime(agent.runtimeType);
        setChosen(agent.catalogId);
        setReasoning(agent.reasoning || currentDefaultEffort);
        setQuery('');
      }
    }}>
      <Popover.Trigger asChild>
        <Button type="button" data-command-model variant={expanded ? 'secondary' : 'ghost'} size="sm" className="min-w-0 max-w-64 gap-1.5 text-xs text-muted-foreground" aria-label={t('Choose CLI and model: {model}', { model: current?.name || agent.model })}><RuntimeBrandIcon runtimeId={agent.runtimeType} className="h-4 w-4 shrink-0" /><span className="truncate">{current?.name || agent.model}</span>{displayEffort && <span className="shrink-0 text-[10px] capitalize opacity-70">· {displayEffort}</span>}<ChevronDown className="h-3 w-3 shrink-0" /></Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content side="top" align="start" sideOffset={12} collisionPadding={16} aria-label={t('CLI and model settings')} className="z-[120] flex max-h-[min(540px,var(--radix-popover-content-available-height))] w-[min(580px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl border border-border bg-popover p-4 text-popover-foreground shadow-xl outline-none">
          <h3 className="mb-3 shrink-0 text-sm font-semibold">{t('Model & CLI')}</h3>
          <div className="grid shrink-0 grid-cols-2 gap-2 sm:grid-cols-4">{RUNTIME_BRANDS.map(provider => <button type="button" key={provider.id} aria-pressed={runtime === provider.id} disabled={busy} onClick={() => {
            setRuntime(provider.id);
            setQuery('');
            const providerModels = models.filter(model => model.runtimeType === provider.id);
            const fallback = pickDefaultModel(providerModels, provider.id === agent.runtimeType ? agent.catalogId : undefined);
            setChosen(fallback?.catalogId || '');
            setReasoning(fallback?.catalogId === agent.catalogId && agent.reasoning ? agent.reasoning : defaultEffort(fallback));
          }} className={`flex items-center gap-2 rounded-lg border px-3 py-2.5 text-xs font-medium transition-colors ${runtime === provider.id ? 'border-primary/50 bg-primary/5 text-foreground' : 'border-border text-muted-foreground hover:bg-accent'}`}><RuntimeBrandIcon runtimeId={provider.id} className="h-5 w-5 shrink-0" />{t(providerLabel(provider.id))}</button>)}</div>
          <div className="relative mt-3 shrink-0"><Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" /><Input aria-label={t('Search CLI models')} placeholder={t('Search models or accounts…')} className="pl-9" value={query} onChange={event => setQuery(event.target.value)} /></div>
          <div className="mt-2 min-h-0 flex-1 overflow-y-auto" role="radiogroup" aria-label={t('Available CLI models')}>{options.map(model => <label key={model.catalogId} className={`flex items-center gap-3 rounded-lg px-3 py-2 ${model.available && model.availability === 'available' ? 'cursor-pointer hover:bg-accent/60' : 'opacity-50'} ${chosen === model.catalogId ? 'bg-primary/5' : ''}`}><input type="radio" name="chat-model" checked={chosen === model.catalogId} disabled={busy || !model.available || model.availability !== 'available' || (agents.length >= 30 && (model.runtimeType !== agent.runtimeType || model.accountProfileId !== agent.accountProfileId))} onChange={() => {
            const level = reasoning && model.supportedReasoning?.some(value => value === reasoning)
              ? reasoning
              : (agent.reasoning && model.supportedReasoning?.some(value => value === agent.reasoning) ? agent.reasoning : defaultEffort(model));
            setChosen(model.catalogId);
            setReasoning(level);
          }} className="accent-primary" /><span className="min-w-0 flex-1"><span className="flex items-center gap-2"><span className="truncate text-xs font-medium">{model.name}</span>{!!model.supportedReasoning?.length && <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{model.supportedReasoning.join(' · ')}</span>}</span><span className="block truncate text-[11px] text-muted-foreground">{model.accountName} · {model.available ? model.routeLabel : model.statusBadge}</span></span></label>)}{!options.length && <p className="p-3 text-xs text-muted-foreground">{t('No matching models. Connect or verify this CLI in Accounts.')}</p>}</div>
          <div className="mt-3 shrink-0 border-t border-border pt-3">
            {selected?.supportedReasoning?.length ? (
              <fieldset>
                <legend className="mb-2 text-xs font-medium">{t('Reasoning level')}</legend>
                <div className="flex flex-wrap gap-1.5">{selected.supportedReasoning.map(level => <Button key={level} type="button" size="sm" variant={effort === level ? 'secondary' : 'outline'} aria-pressed={effort === level} disabled={busy} onClick={() => setReasoning(level)} className="h-7 px-2.5 text-xs capitalize">{level}</Button>)}</div>
              </fieldset>
            ) : selected ? (
              <p className="text-[11px] text-muted-foreground">{t('{model} manages its own reasoning level. Choose a model family with effort levels (e.g. Gemini 4 Neon or Hydrogen) to pick reasoning.', { model: selected.name })}</p>
            ) : null}
            <div className="mt-3 space-y-2.5">
              {independent && hasContext && onHandoff && selected && (
                <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-primary/25 bg-primary/[0.05] px-3 py-2 text-xs transition-colors hover:bg-primary/[0.08]">
                  <input
                    type="checkbox"
                    checked={carryContext}
                    disabled={busy}
                    onChange={event => setCarryContext(event.target.checked)}
                    className="mt-0.5 accent-primary"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 font-medium text-foreground">
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
                      {t('Carry over conversation context')}
                    </span>
                    <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                      {t('Transfers a compact brief, changed files & git state to the new agent.')}
                    </span>
                  </span>
                </label>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[11px] text-muted-foreground">{independent ? t('Opens a new {provider} agent tab', { provider: t(providerLabel(runtime)) }) : selected && !unchanged ? (agent.runtimeType === 'opencode' ? t('Applies live without restarting') : t('Restarts this CLI session with the selected model')) : t('Select a model or reasoning level')}</span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button type="button" size="sm" variant="ghost" className="h-7 px-2.5 text-xs" disabled={busy} onClick={() => setExpanded(false)}>{t('Cancel')}</Button>
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 gap-1.5 px-3 text-xs"
                    disabled={!canApplySelected}
                    onClick={() => {
                      if (!selected) return;
                      if (independent && hasContext && onHandoff && carryContext) {
                        setExpanded(false);
                        onHandoff(selected, effort);
                        return;
                      }
                      void apply(selected, effort);
                    }}
                  >
                    {independent && hasContext && onHandoff && carryContext && <ArrowRightLeft className="h-3 w-3" />}
                    {applying
                      ? t('Applying…')
                      : independent && hasContext && onHandoff && carryContext
                        ? t('Continue with context')
                        : independent
                          ? t('Open new agent')
                          : t('Apply')}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  </div>;
}

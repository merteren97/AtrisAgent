import { formatRuntimeCliLabel } from '@atris-agent-code/domain';
import { ExternalSetupDialog } from './external-orchestrator';
import { useExternalRouting } from '@/stores/external-routing-store';
import { useMcpLinks, type McpLink } from '../manual/mcp-connections';
import { Plus, Unplug } from 'lucide-react';
import { useMemo, useState } from 'react';
import { AlertCircle, Check, ChevronDown, Loader2, RefreshCw, Search, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { RuntimeBrandIcon, RUNTIME_BRANDS } from '@/components/runtime/runtime-brand-icon';
import { useAccountStore, type DiscoveredModel } from '@/stores/account-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useOrchestratorPreferences } from '@/stores/orchestrator-preferences-store';
import { cn } from '@/lib/utils';
import { useI18n } from '@/stores/language-store';

export function modelSupportsRole(model: DiscoveredModel, role: string): boolean {
  return !model.suitableRoles.length || model.suitableRoles.some(value => value.toLowerCase() === role.toLowerCase());
}

export function OrchestratorModelSelector() {
  const { t } = useI18n();
  const { preferences, updatePreferences, workspaceId, scopeKey } = useOrchestratorPreferences();
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const links = useMcpLinks(workspaceId || undefined);
  function choose(link: McpLink) {
    if (!workspaceId || workspaceId !== link.workspaceId || link.kind !== 'orchestrator') return;
    setOpen(false);
    setConnecting(false);
    useExternalRouting.getState().select(workspaceId, scopeKey, link.id);
  }
  const { discoveredModels, modelCatalogLoading, modelCatalogError, refreshModels } = useAccountStore();
  const [search, setSearch] = useState('');
  const [runtime, setRuntime] = useState('all');
  const selected = discoveredModels.find(model => model.catalogId === preferences.selectedModel);
  const selectedCliLabel = selected ? formatRuntimeCliLabel(selected.runtimeType) : '';
  const selectedDisplayLabel = selected ? `${selectedCliLabel} · ${selected.name}` : t('Auto');
  const selectedReasoningLabel = selected?.supportedReasoning.length && preferences.reasoningLevel && preferences.reasoningLevel !== 'none'
    ? (preferences.reasoningLevel === 'xhigh' ? t('Extra high') : preferences.reasoningLevel)
    : '';
  const compatible = useMemo(() => discoveredModels.filter(model => model.available && modelSupportsRole(model, 'orchestrator') && (preferences.modelScope !== 'all' || ['builder', 'reviewer', 'researcher', 'qa'].every(role => modelSupportsRole(model, role)))), [discoveredModels, preferences.modelScope]);
  const matches = compatible.filter(model => (runtime === 'all' || model.runtimeType === runtime) && [model.name, model.accountName, model.routeLabel, formatRuntimeCliLabel(model.runtimeType), model.runtimeModelId].some(value => value.toLowerCase().includes(search.toLowerCase().trim())));
  return <><DropdownMenu open={open} onOpenChange={setOpen}>
    <DropdownMenuTrigger asChild><Button data-command-model onClick={event=>{ if (event.detail===0) setOpen(true); }} variant="ghost" size="sm" aria-label={t('Coordinator model: {model}', { model: selectedDisplayLabel })} title={selected ? `${selectedDisplayLabel}${selectedReasoningLabel ? ` · ${selectedReasoningLabel}` : ''} (${selected.accountName})` : t('Automatic selection')} className="h-8 max-w-[260px] gap-1.5 px-2 text-xs text-muted-foreground">
      {selected ? <RuntimeBrandIcon runtimeId={selected.runtimeType} className="h-3.5 w-3.5 shrink-0" /> : <Sparkles className="h-3.5 w-3.5 shrink-0" />}<span className="truncate">{selected ? selectedDisplayLabel : t('Model: Auto')}</span><ChevronDown className="h-3 w-3 shrink-0" />
    </Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" sideOffset={8} className="max-h-[min(78vh,var(--radix-dropdown-menu-content-available-height))] w-[min(420px,calc(100vw-2rem))] overflow-y-auto p-0">
      <div className="flex items-start justify-between gap-2 border-b border-border p-4"><div><h3 className="text-sm font-semibold">{t('Choose a model')}</h3><p className="mt-1 text-xs text-muted-foreground">{preferences.modelScope === 'all' ? t('Coordinator and all new specialists') : t('Coordinator only · specialists follow task policies')}</p></div><Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" aria-label={t('Refresh models')} disabled={modelCatalogLoading} onClick={() => void refreshModels().catch(() => undefined)}><RefreshCw className={cn('h-3.5 w-3.5', modelCatalogLoading && 'animate-spin')} /></Button></div>
      <div className="space-y-3 p-3"><label className="flex items-center justify-between gap-2 text-xs font-medium">{t('Applies to')}<select aria-label={t('Model applies to')} className="h-8 rounded-md border border-input bg-background px-2 text-xs" value={preferences.modelScope} onChange={event => updatePreferences({ modelScope: event.target.value as 'coordinator' | 'all' })}><option value="coordinator">{t('Coordinator only')}</option><option value="all">{t('Everyone')}</option></select></label>
        <button type="button" onClick={() => updatePreferences({ selectedModel: '' })} className={cn('flex w-full items-center gap-3 rounded-lg border p-3 text-left', !preferences.selectedModel ? 'border-primary/40 bg-primary/5' : 'border-border hover:bg-accent')}><Sparkles className="h-4 w-4 text-primary" /><span className="min-w-0 flex-1"><span className="block text-sm font-medium">{t('Automatic selection')}</span><span className="mt-0.5 block text-xs text-muted-foreground">{t('Choose compatible models for each role.')}</span></span>{!preferences.selectedModel && <Check className="h-4 w-4 text-primary" />}</button>
        <div className="relative"><Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" /><input aria-label={t('Search models')} placeholder={t('Search connected models…')} value={search} onChange={event => setSearch(event.target.value)} className="h-9 w-full rounded-md border border-input bg-background pl-8 pr-3 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" /></div>
        <div className="flex flex-wrap gap-1"><button type="button" aria-pressed={runtime === 'all'} className={cn('rounded-md px-2 py-1 text-xs', runtime === 'all' ? 'bg-secondary text-foreground' : 'text-muted-foreground')} onClick={() => setRuntime('all')}>{t('All')}</button>{RUNTIME_BRANDS.map(brand => <button type="button" key={brand.id} aria-label={t('Filter {brand} models', { brand: brand.label })} aria-pressed={runtime === brand.id} onClick={() => setRuntime(brand.id)} className={cn('flex items-center gap-1 rounded-md px-2 py-1 text-xs', runtime === brand.id ? 'bg-secondary text-foreground' : 'text-muted-foreground')}><RuntimeBrandIcon runtimeId={brand.id} className="h-3 w-3" />{brand.label}</button>)}</div>
      </div>
      <div className="max-h-56 overflow-y-auto border-t border-border p-2">
        {matches.map(model => {
          const cliLabel = formatRuntimeCliLabel(model.runtimeType);
          const isCurrent = model.catalogId === preferences.selectedModel;
          const activeEffort = isCurrent ? preferences.reasoningLevel : model.defaultReasoning;
          const effortLabel = activeEffort && activeEffort !== 'none'
            ? (activeEffort === 'xhigh' ? t('Extra high') : activeEffort)
            : '';
          const routeMeta = [
            model.accountName,
            effortLabel,
            model.routeLabel && model.routeLabel.toLowerCase() !== cliLabel.toLowerCase() ? model.routeLabel : '',
          ].filter(Boolean).join(' · ');
          return <button type="button" key={model.catalogId} onClick={() => updatePreferences({ selectedModel: model.catalogId, reasoningLevel: model.defaultReasoning || model.supportedReasoning[0] || 'none' })} className={cn('flex w-full items-center gap-3 rounded-lg p-2.5 text-left hover:bg-accent', isCurrent && 'bg-secondary')}><RuntimeBrandIcon runtimeId={model.runtimeType} className="h-4 w-4 shrink-0" /><span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium"><span className="text-muted-foreground">{cliLabel} · </span>{model.name}</span><span className="block truncate text-xs text-muted-foreground">{routeMeta}</span></span>{isCurrent && <Check className="h-4 w-4 text-primary" />}</button>;
        })}
        {!matches.length && <div className="space-y-2 p-3 text-xs text-muted-foreground">{modelCatalogLoading ? <span className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />{t('Discovering models…')}</span> : modelCatalogError ? <><p className="flex items-start gap-2"><AlertCircle className="h-4 w-4 shrink-0" />{modelCatalogError}</p><Button variant="outline" size="sm" onClick={() => void refreshModels().catch(() => undefined)}>{t('Retry discovery')}</Button></> : compatible.length ? <><p>{t('No models match these filters.')}</p><Button variant="ghost" size="sm" onClick={() => { setRuntime('all'); setSearch(''); }}>{t('Clear filters')}</Button></> : <><p>{t('No local model supports this scope.')}</p><Button variant="outline" size="sm" onClick={() => useSettingsStore.getState().setActiveView('accounts')}>{t('Connect a model')}</Button></>}</div>}
      </div>
      {workspaceId && <div className="border-t border-border p-2">
        <div className="px-2 py-1 text-xs font-medium text-muted-foreground">{t('External MCP')}</div>
        {links.filter(link => link.kind === 'orchestrator' && link.workspaceId === workspaceId && link.title.toLowerCase().includes(search.trim().toLowerCase())).map(link =>
          <button type="button" key={link.id} onClick={() => choose(link)} className="flex w-full items-center gap-2 rounded-lg p-2 text-sm hover:bg-accent">
            <Unplug className="size-4 shrink-0 text-primary" /><span className="min-w-0 flex-1 truncate text-left">{link.title}</span>
            <span className="flex items-center gap-1.5 text-xs capitalize text-muted-foreground"><span className={cn('size-2 rounded-full',link.connected ? 'bg-emerald-500' : 'bg-muted-foreground')} />{link.connected ? t('Connected') : t(link.status)}</span>
          </button>)}
        <Button type="button" variant="ghost" size="sm" className="w-full justify-start gap-2 px-2 text-xs" onClick={() => { setOpen(false); setConnecting(true); }}>
          <Plus className="size-4" />{t('Connect external agent')}
        </Button>
      </div>}
      {selected?.supportedReasoning.length ? <div className="flex flex-wrap items-center gap-1 border-t border-border p-3"><span className="mr-1 text-xs text-muted-foreground">{t('Reasoning')}</span>{selected.supportedReasoning.map(level => <Button key={level} size="sm" variant={preferences.reasoningLevel === level ? 'secondary' : 'ghost'} className="h-7 px-2 text-xs" onClick={() => updatePreferences({ reasoningLevel: level })}>{level === 'xhigh' ? t('Extra high') : t(level)}</Button>)}</div> : null}
      <p className="border-t border-border px-3 py-2 text-[11px] text-muted-foreground">{t('This conversation · active workers keep their current model')}</p>
    </DropdownMenuContent>
  </DropdownMenu>
  {connecting && workspaceId && <ExternalSetupDialog key={workspaceId} workspace={workspaceId} kind="orchestrator" onClose={() => setConnecting(false)} onCreated={choose} />}
  </>;
}

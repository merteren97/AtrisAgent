import { useState } from 'react';
import { Check, SlidersHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useOrchestratorPreferencesStore, type OrchestratorPreferences } from '@/stores/orchestrator-preferences-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useI18n } from '@/stores/language-store';

const SELECT = 'mt-1.5 h-9 w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export function OrchestratorPreferenceFields({ value, onChange }: { value: OrchestratorPreferences; onChange(patch: Partial<OrchestratorPreferences>): void }) {
  const { t } = useI18n();
  return <div className="grid gap-4 sm:grid-cols-2">
    <label className="text-sm font-medium sm:col-span-2">{t('Orchestration mode')}
      <select aria-label={t('Orchestration mode')} className={SELECT} value={value.orchestrationMode} onChange={event => onChange({ orchestrationMode: event.target.value as OrchestratorPreferences['orchestrationMode'] })}>
        <option value="prompt_driven">{t('Prompt-driven (Default) — single agent unless orchestrated in prompt')}</option>
        <option value="fixed">{t('Fixed settings — always use configured orchestrator & tier defaults')}</option>
      </select>
      <span className="mt-1.5 block text-xs font-normal leading-5 text-muted-foreground">{t('In Prompt-driven mode, normal prompts run directly with a single agent; mentioning orchestration, workers, subagents, or other CLIs/models in your prompt dynamically spawns them.')}</span>
    </label>
    <label className="text-sm font-medium">{t('Team launch')}
      <select aria-label={t('Team launch')} className={SELECT} value={value.teamLaunch} onChange={event => onChange({ teamLaunch: event.target.value as OrchestratorPreferences['teamLaunch'] })}>
        <option value="automatic">{t('Choose and launch automatically')}</option><option value="confirm">{t('Show team plan before launching')}</option>
      </select>
      <span className="mt-1.5 block text-xs font-normal leading-5 text-muted-foreground">{t('Controls team startup. Action permissions remain separate.')}</span>
    </label>
    <label className="text-sm font-medium">{t('Working mode')}
      <select aria-label={t('Working mode')} className={SELECT} value={value.workMode} onChange={event => onChange({ workMode: event.target.value as OrchestratorPreferences['workMode'] })}>
        <option value="auto">{t('Auto — follow the request')}</option><option value="research">{t('Research — read-only')}</option><option value="plan">{t('Plan — no workers or edits')}</option><option value="execute">{t('Execute — implement and verify')}</option>
      </select>
      <span className="mt-1.5 block text-xs font-normal leading-5 text-muted-foreground">{t('Explicit instructions to plan or wait are respected in Auto mode.')}</span>
    </label>
    <label className="text-sm font-medium">{t('Model applies to')}
      <select aria-label={t('Model scope')} className={SELECT} value={value.modelScope} onChange={event => onChange({ modelScope: event.target.value as OrchestratorPreferences['modelScope'] })}>
        <option value="coordinator">{t('Coordinator only')}</option><option value="all">{t('Coordinator and all specialists')}</option>
      </select>
      <span className="mt-1.5 block text-xs font-normal leading-5 text-muted-foreground">{t('Active workers keep their model. Changes apply to new turns and tasks.')}</span>
    </label>
    <label className="text-sm font-medium">{t('Action permissions')}
      <select aria-label={t('Action permissions')} className={SELECT} value={value.trustMode} onChange={event => onChange({ trustMode: event.target.value as OrchestratorPreferences['trustMode'] })}>
        <option value="Review Driven">{t('Ask before consequential actions')}</option><option value="Balanced">{t('Review changes before applying')}</option><option value="Autonomous">{t('Automatic within policy boundaries')}</option><option value="Candidate">{t('Review alternative implementations')}</option>
      </select>
      <span className="mt-1.5 block text-xs font-normal leading-5 text-muted-foreground">{t('Repository policies and runtime capabilities always apply.')}</span>
    </label>
  </div>;
}

export function OrchestratorDefaults() {
  const { t } = useI18n();
  const workspaceId = useWorkspaceStore(state => state.activeWorkspaceId);
  const workspace = useWorkspaceStore(state => state.workspaces.find(item => item.id === workspaceId));
  const defaults = useOrchestratorPreferencesStore(state => state.defaults);
  const project = useOrchestratorPreferencesStore(state => workspaceId ? state.projects[workspaceId] : undefined);
  const [scope, setScope] = useState<'application' | 'project'>('application');
  const [saved, setSaved] = useState(false);
  const value = scope === 'project' ? project || defaults : defaults;
  const update = (patch: Partial<OrchestratorPreferences>) => {
    useOrchestratorPreferencesStore.getState().saveDefaults({ ...value, ...patch }, scope === 'project' ? workspaceId || undefined : undefined);
    setSaved(true);
  };
  return <section aria-label={t('Orchestrator defaults')} className="space-y-5 rounded-xl border border-border bg-card p-5">
    <div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="flex items-center gap-2 text-base font-semibold"><SlidersHorizontal className="h-4 w-4 text-muted-foreground" />{t('Orchestrator defaults')}</h2><p className="mt-1 text-sm text-muted-foreground">{t('Start simply. Customize a conversation from chat whenever you need to.')}</p></div><select aria-label={t('Defaults scope')} className="h-9 rounded-md border border-input bg-background px-3 text-sm" value={scope} onChange={event => { setScope(event.target.value as typeof scope); setSaved(false); }}><option value="application">{t('Application defaults')}</option><option value="project" disabled={!workspaceId}>{workspace ? t('This project · {name}', { name: workspace.name }) : t('This project')}</option></select></div>
    <OrchestratorPreferenceFields value={value} onChange={update} />
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground"><span role="status">{saved ? <span className="flex items-center gap-1"><Check className="h-3 w-3" />{t('Saved locally')}</span> : t('New conversations inherit these defaults. Customized conversations keep their choices.')}</span>{scope === 'project' && project && workspaceId && <Button variant="ghost" size="sm" onClick={() => { useOrchestratorPreferencesStore.getState().resetProject(workspaceId); setSaved(false); }}>{t('Use application defaults')}</Button>}</div>
  </section>;
}

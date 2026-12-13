import { useState } from 'react';
import { ArrowRight, BookOpen, Bot, FileText, FolderGit2, MessageSquare, Plus, TerminalSquare, Workflow } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CreateWorkspaceDialog } from '@/components/workspace/create-workspace-dialog';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useManualStore } from '@/stores/manual-store';
import { useMissionStore } from '@/stores/mission-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useAccountStore } from '@/stores/account-store';
import { usePlanningStore } from '@/stores/planning-store';
import { useI18n } from '@/stores/language-store';

export function ConversationChoice() {
  const { t } = useI18n();
  const [isWorkspaceDialogOpen, setIsWorkspaceDialogOpen] = useState(false);
  const workspaceId = useWorkspaceStore(s => s.activeWorkspaceId);
  const workspace = useWorkspaceStore(s => s.workspaces.find(w => w.id === s.activeWorkspaceId));
  const manualConversations = useManualStore(s => s.conversations);
  const conversations = workspaceId ? manualConversations[workspaceId] || [] : [];
  const missions = useMissionStore(s => s.missions);
  const plans = usePlanningStore(s => s.plans);
  const availableModels = useAccountStore(s => s.discoveredModels.filter(m => m.available).length);
  const recent = [
    ...conversations.map(c => ({id:c.id, title:c.title, mode:'Manual' as const, modeLabel: t('Manual'), detail: c.agents.length === 1 ? t('{count} independent agent', { count: c.agents.length }) : t('{count} independent agents', { count: c.agents.length }), date:c.createdAt, open:() => { useManualStore.getState().select(c); useSettingsStore.getState().setActiveView('chat'); }})),
    ...missions.filter(m => m.workspaceId === workspaceId).map(m => ({id:m.id, title:m.title, mode:'Orchestrator' as const, modeLabel: t('Orchestrator'), detail: t(m.status.replaceAll('_',' ')), date:m.createdAt || '', open:() => { useManualStore.getState().setMode('orchestrator'); useMissionStore.getState().setActiveMission(m.id); useSettingsStore.getState().setActiveView('chat'); }})),
    ...(workspaceId ? plans[workspaceId] || [] : []).filter(plan => !plan.archivedAt).map(plan => ({ id: plan.id, title: plan.title, mode: 'Planning' as const, modeLabel: t('Planning'), detail: plan.status === 'ready' ? t('Ready to put into action') : t('Plan, research and references'), date: plan.updatedAt, open: () => { usePlanningStore.getState().select(plan.workspaceId, plan.id); useManualStore.getState().setMode('planning'); useSettingsStore.getState().setActiveView('chat'); } })),
  ].sort((a,b) => b.date.localeCompare(a.date)).slice(0,5);
  const startManual = () => { useManualStore.getState().setMode('manual'); useManualStore.getState().setCreating(true); };
  const startOrchestrator = () => { useMissionStore.getState().clearActiveMission(); useManualStore.getState().setMode('orchestrator'); };

  return <section className="workspace-home min-h-0 flex-1 overflow-y-auto" aria-label={t('Workspace home')}>
    <div className="mx-auto w-full max-w-5xl px-6 py-8 lg:px-10 lg:py-10">
      <div className="mb-7 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="mb-2 flex items-center gap-2 text-xs font-medium text-muted-foreground"><FolderGit2 className="h-4 w-4" />{workspace ? t('Project workspace') : t('Welcome to AtrisAgent')}</p>
          <h2 className="truncate text-2xl font-semibold tracking-tight">{workspace?.name || t('A place for your next idea')}</h2>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">{t('Start a conversation. Keep your agents and their work in one place.')}</p>
        </div>
        <Button variant="outline" size="sm" className="hidden shrink-0 sm:inline-flex" onClick={() => useSettingsStore.setState({ sidebarCollapsed: false })}><FolderGit2 className="mr-2 h-4 w-4" />{t('Workspaces')}</Button>
      </div>

       <div className="mb-4 flex items-center gap-2"><h3 className="text-sm font-semibold">{t('Choose a workflow')}</h3><span className="text-xs text-muted-foreground">{t('Same project, different levels of control')}</span></div>
       <div className="grid gap-4 @min-[620px]:grid-cols-2 @min-[940px]:grid-cols-3">
         <button disabled={!workspace} onClick={startManual} className="workspace-mode-card group flex flex-col rounded-xl border border-border bg-card p-5 text-left transition-colors hover:border-primary/50 hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50">
           <div className="mb-5 flex w-full items-center justify-between"><span className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary"><TerminalSquare className="h-5 w-5" /></span><span className="text-[11px] font-medium text-primary">{t('You lead')}</span></div>
           <h4 className="text-base font-semibold tracking-tight">{t('Manual')}</h4>
           <p className="mt-2 text-sm leading-6 text-muted-foreground">{t('Choose a CLI and model. Direct independent agents in Chat or their live terminals.')}</p>
           <div className="mt-5 flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground"><span className="flex items-center gap-1.5"><MessageSquare className="h-3.5 w-3.5" />{t('Chat + Code')}</span><span className="flex items-center gap-1.5"><Bot className="h-3.5 w-3.5" />{t('Independent sessions')}</span></div>
           <span className="mt-6 flex w-full items-center justify-between border-t border-border pt-4 text-sm font-medium text-primary">{t('Start manual conversation')}<ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-1 motion-reduce:transform-none" /></span>
         </button>
         <button disabled={!workspace} onClick={startOrchestrator} className="workspace-mode-card group flex flex-col rounded-xl border border-border bg-card p-5 text-left transition-colors hover:border-primary/50 hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50">
           <div className="mb-5 flex w-full items-center justify-between"><span className="flex h-9 w-9 items-center justify-center rounded-lg bg-secondary text-foreground"><Workflow className="h-5 w-5" /></span><span className="text-[11px] font-medium text-muted-foreground">{t('Agents coordinate')}</span></div>
           <h4 className="text-base font-semibold tracking-tight">{t('Orchestrator')}</h4>
           <p className="mt-2 text-sm leading-6 text-muted-foreground">{t('Describe a goal. Follow a coordinated plan, delegation and review in one conversation.')}</p>
           <div className="mt-5 flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground"><span className="flex items-center gap-1.5"><Workflow className="h-3.5 w-3.5" />{t('Shared plan')}</span><span>{t('Approval checkpoints')}</span></div>
          <span className="mt-6 flex w-full items-center justify-between border-t border-border pt-4 text-sm font-medium">{t('Start orchestrated conversation')}<ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-1 motion-reduce:transform-none" /></span>
        </button>
         <button disabled={!workspace} onClick={() => { if (workspaceId) usePlanningStore.getState().select(workspaceId, null); useManualStore.getState().setMode('planning'); useSettingsStore.getState().setActiveView('chat'); }} className="workspace-mode-card group flex flex-col rounded-xl border border-border bg-card p-5 text-left transition-colors hover:border-primary/50 hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50">
           <div className="mb-5 flex w-full items-center justify-between"><span className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary"><BookOpen className="h-5 w-5" /></span><span className="text-[11px] font-medium text-muted-foreground">{t('Think it through')}</span></div>
           <h4 className="text-base font-semibold tracking-tight">{t('Planning')}</h4><p className="mt-2 text-sm leading-6 text-muted-foreground">{t('Shape an idea with AI. Keep plans, research and media together, then choose how to implement it.')}</p>
           <div className="mt-5 flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground"><span className="flex items-center gap-1.5"><FileText className="h-3.5 w-3.5" />{t('Local Markdown')}</span><span>{t('AI alongside your work')}</span></div>
           <span className="mt-6 flex w-full items-center justify-between border-t border-border pt-4 text-sm font-medium text-primary">{t('Open planning workspace')}<ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-1 motion-reduce:transform-none" /></span>
         </button>
       </div>

      {!workspace ? <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4"><p className="text-sm text-muted-foreground">{t('Open a project before starting your first conversation.')}</p><Button onClick={() => setIsWorkspaceDialogOpen(true)}><Plus className="mr-2 h-4 w-4" />{t('Open a project')}</Button></div>
        : availableModels === 0 && <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border px-4 py-3"><p className="text-xs leading-5 text-muted-foreground">{t('No available model in the current catalog. Connect a CLI account to get started.')}</p><Button size="sm" variant="outline" onClick={() => useSettingsStore.getState().setActiveView('accounts')}>{t('Connect an account')}</Button></div>}

      <div className="mb-3 mt-8 flex items-center justify-between"><h3 className="text-sm font-semibold">{t('Recent work')}</h3><span className="text-xs text-muted-foreground">{workspace ? t('In this project') : t('Your work stays organized here')}</span></div>
      <div className="divide-y divide-border rounded-xl border border-border bg-card">
        {recent.length ? recent.map(item => <button key={item.id} onClick={item.open} className="flex w-full items-center gap-3 px-4 py-3.5 text-left first:rounded-t-xl last:rounded-b-xl hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground">{item.mode === 'Manual' ? <TerminalSquare className="h-4 w-4" /> : item.mode === 'Planning' ? <BookOpen className="h-4 w-4" /> : <Workflow className="h-4 w-4" />}</span>
          <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{item.title}</span><span className="mt-0.5 block text-xs text-muted-foreground">{item.detail}</span></span><span className="hidden text-xs text-muted-foreground sm:inline">{item.modeLabel}</span><ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground" />
        </button>) : <div className="flex items-center gap-3 px-4 py-5"><MessageSquare className="h-5 w-5 shrink-0 text-muted-foreground" /><div><p className="text-sm font-medium">{t('Ready when you are')}</p><p className="mt-1 text-xs text-muted-foreground">{t('Your conversations will appear here once you start.')}</p></div></div>}
      </div>
    </div>
    <CreateWorkspaceDialog open={isWorkspaceDialogOpen} onOpenChange={setIsWorkspaceDialogOpen} />
  </section>;
}

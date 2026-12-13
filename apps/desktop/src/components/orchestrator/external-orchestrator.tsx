import { useState, type ReactNode } from 'react';
import { ArrowLeft, Plus, Unplug } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { routeKey, useExternalRouting } from '@/stores/external-routing-store';
import { useOrchestratorPreferences } from '@/stores/orchestrator-preferences-store';
import { ExternalMcpChat } from '../manual/external-mcp';
import { McpSetup, useMcpLinks, type McpLink } from '../manual/mcp-connections';
import { useI18n } from '@/stores/language-store';

export function ExternalSetupDialog({ workspace, kind, onClose, onCreated }: {
  workspace: string; kind: 'orchestrator' | 'worker'; onClose: () => void; onCreated: (link: McpLink) => void;
}) {
  const { t } = useI18n();
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{kind === 'worker' ? t('Connect an external worker') : t('Connect an external coordinator')}</DialogTitle>
        <DialogDescription>{kind === 'worker'
          ? t('The agent checks its assigned tasks through MCP. Review requests from the inspector.')
          : t('The client checks chat messages and requests missions through MCP. You approve workspace actions.')}</DialogDescription>
      </DialogHeader>
      <McpSetup workspaceId={workspace} kind={kind} onCancel={onClose} onCreated={onCreated} />
    </DialogContent>
  </Dialog>;
}

export function WorkerRuntimePicker({ workspace, links, label, value, onChange }: {
  workspace: string; links: McpLink[]; label: string; value?: string; onChange: (id: string) => void;
}) {
  const { t } = useI18n();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<McpLink>();
  const workers = links.filter(link => link.workspaceId === workspace && link.kind === 'worker');
  if (created && created.workspaceId === workspace && !workers.some(link => link.id === created.id)) workers.push(created);
  return <div className="flex min-w-0 flex-wrap items-center gap-2">
    <label className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-xs font-medium">
      <span className="w-24">{label}</span>
      <select aria-label={t('{label} runtime', { label })} value={value || ''} onChange={e => onChange(e.target.value)}
        className="h-9 min-w-0 flex-1 truncate rounded-md border border-input bg-background px-2 text-xs focus-visible:ring-2 focus-visible:ring-ring">
        <option value="">{t('Default routing')}</option>
        <optgroup label={t('External MCP')}>
          {workers.map(link => <option value={link.id} key={link.id}>{link.title} · {link.connected ? t('Connected') : t(link.status)}</option>)}
          {value && !workers.some(link => link.id === value) && <option value={value}>{t('MCP · Unavailable')}</option>}
        </optgroup>
      </select>
    </label>
    <Button type="button" variant="outline" size="sm" onClick={() => setCreating(true)} aria-label={t('Connect MCP for {label}', { label })}><Plus className="size-3.5" />MCP</Button>
    {creating && <ExternalSetupDialog workspace={workspace} kind="worker" onClose={() => setCreating(false)}
      onCreated={link => { setCreated(link); onChange(link.id); setCreating(false); }} />}
  </div>;
}

export function CoordinatorChat({ children }: { children: ReactNode }) {
  const { workspaceId, scopeKey } = useOrchestratorPreferences();
  const id = useExternalRouting(state => workspaceId ? state.active[routeKey(workspaceId, scopeKey)] : undefined);
  return id && workspaceId ? <ExternalCoordinator key={id} workspace={workspaceId} id={id} scope={scopeKey} /> : <>{children}</>;
}

function ExternalCoordinator({ workspace, id, scope }: { workspace: string; id: string; scope: string }) {
  const { t } = useI18n();
  const link = useMcpLinks(workspace).find(item => item.id === id && item.kind === 'orchestrator' && item.workspaceId === workspace);
  return <>
    <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border px-2 py-1.5">
      <Button size="sm" variant="ghost" className="gap-1 text-xs" onClick={() => useExternalRouting.getState().select(workspace, scope)}>
        <ArrowLeft className="size-3.5" />{t('Back to mission')}
      </Button>
      <span className="truncate text-xs text-muted-foreground">{t('External coordinator')}</span>
    </div>
    {link ? <ExternalMcpChat key={link.id} compact id={link.id} title={link.title} mode={link.mode} />
      : <p role="status" className="p-4 text-sm text-muted-foreground">{t('Waiting for this MCP connection. Return to the mission to select another agent.')}</p>}
  </>;
}

export function WorkerInbox() {
  const { t } = useI18n();
  const { workspaceId } = useOrchestratorPreferences();
  const workers = useMcpLinks(workspaceId || undefined).filter(link => link.kind === 'worker' && link.workspaceId === workspaceId);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('');
  if (!workers.length) return null;
  const waiting = workers.filter(item => item.pending || item.assigned);
  const current = workers.find(item => item.id === selected) || waiting[0] || workers[0];
  return <>
    <Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs" aria-label={t('MCP worker inbox')} onClick={() => { setSelected(''); setOpen(true); }}>
      <Unplug className="size-3.5 text-primary" />MCP <span className="tabular-nums">{workers.length}</span>
      {waiting.length > 0 && <span className="size-2 rounded-full bg-amber-500" aria-label={t('External work pending')} />}
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="flex h-[82vh] max-h-[85vh] min-w-0 flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('MCP workers')}</DialogTitle>
          <DialogDescription>{t('Review tasks, connection details and approvals for this workspace.')}</DialogDescription>
        </DialogHeader>
        <select aria-label={t('External worker')} className="h-9 w-full shrink-0 rounded-md border border-input bg-background px-2 text-xs"
          value={current.id} onChange={event => setSelected(event.target.value)}>
          {workers.map(link => <option key={link.id} value={link.id}>{link.title} · {link.pending ? t('Approval requested') : link.assigned ? t('Assigned') : link.connected ? t('Connected') : t(link.status)}</option>)}
        </select>
        <ExternalMcpChat key={current.id} compact id={current.id} title={current.title} mode={current.mode} />
      </DialogContent>
    </Dialog>
  </>;
}

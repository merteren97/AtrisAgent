import { useEffect, useState } from 'react';
import { Unplug } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useI18n } from '@/stores/language-store';
import { workerRoles, useExternalRouting } from '@/stores/external-routing-store';
import { useManualStore } from '@/stores/manual-store';
import { useOrchestratorPreferences } from '@/stores/orchestrator-preferences-store';
import { ExternalMcpChat } from '../manual/external-mcp';
import { McpSetup, type McpLink } from '../manual/mcp-connections';

type WorkerRole = typeof workerRoles[number];
export type TurnWorker = { scope: string; id: string; role: WorkerRole };

export function WebAgentButton({ manualWorkspace, onWorker, disabled, draft, open: controlledOpen, onOpenChange, hideTrigger }: {
  draft?: string;
  manualWorkspace?: string;
  onWorker?: (worker: TurnWorker) => void;
  disabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hideTrigger?: boolean;
}) {
  const { t } = useI18n();
  const { workspaceId, scopeKey } = useOrchestratorPreferences();
  const workspace = manualWorkspace ?? workspaceId;
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  const [role, setRole] = useState<WorkerRole>();
  const [pairing, setPairing] = useState<McpLink>();
  const kind = manualWorkspace ? 'manual' : role ? 'worker' : 'orchestrator';
  useEffect(() => {
    setInternalOpen(false);
    onOpenChange?.(false);
    setRole(undefined);
    setPairing(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace, scopeKey]);

  function created(link: McpLink) {
    if (!workspace || link.workspaceId !== workspace || link.kind !== kind) return;
    if (role && onWorker) {
      onWorker({ scope: scopeKey, id: link.id, role });
      if (!link.connected) { setPairing(link); return; }
    } else if (manualWorkspace) {
      const store = useManualStore.getState();
      const chat = store.conversations[workspace]?.find(item => item.id === link.id);
      if (chat) store.select(chat);
    } else {
      useExternalRouting.getState().select(workspace, scopeKey, link.id);
    }
    setOpen(false);
  }

  return <>
    {!hideTrigger && (
      <Button type="button" size="icon" variant="ghost" className="size-8 shrink-0"
        title={t('External MCP')} aria-label={t('External MCP')} disabled={disabled || !workspace}
        onClick={() => { setRole(undefined); setPairing(undefined); setOpen(true); }}>
        <Unplug className="size-4" />
      </Button>
    )}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className={pairing ? 'flex h-[80vh] flex-col overflow-hidden sm:max-w-2xl' : 'max-h-[90dvh] overflow-y-auto sm:max-w-lg'}>
        <DialogHeader>
          <DialogTitle>{role ? t('Web worker for this turn') : t('External MCP')}</DialogTitle>
          <DialogDescription>{t('Open existing chat')} · {t('New connection')}</DialogDescription>
        </DialogHeader>
        {pairing ? <ExternalMcpChat compact key={pairing.id} id={pairing.id} mode={pairing.mode} title={pairing.title} /> : <>
          {onWorker && <label className="grid gap-2 text-xs font-medium">{t('Worker role')}
            <select className="h-9 w-full rounded-lg border border-input bg-background px-2 text-sm"
              value={role ?? ''} onChange={e => setRole(workerRoles.find(item => item === e.target.value))}>
              <option value="">{t('Web coordinator')}</option>
              {workerRoles.map(item => <option key={item} value={item}>{t(item)}</option>)}
            </select>
          </label>}
          {workspace && <McpSetup key={JSON.stringify([workspace, scopeKey, role])} workspaceId={workspace}
            kind={kind} draft={draft} onCancel={()=>setOpen(false)} onCreated={created}/>}
        </>}
      </DialogContent>
    </Dialog>
  </>;
}

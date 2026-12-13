import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import type { ManualAgent } from '@/stores/manual-store';
import { useI18n } from '@/stores/language-store';
import { ensureManualTerminal, type TerminalSnapshot } from './manual-terminal';

export function terminalContext(id: string) {
  const buffer = ensureManualTerminal(id).terminal.buffer.active;
  const lines: string[] = [];
  for (let index = Math.max(0, buffer.length - 100); index < buffer.length; index++) lines.push(buffer.getLine(index)?.translateToString(true) || '');
  return lines.join('\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(-24000);
}
export function ContextTransfer({ source, agents, onClose }: { source: ManualAgent; agents: ManualAgent[]; onClose: () => void }) {
  const { t } = useI18n();
  const [target, setTarget] = useState('');
  const [context, setContext] = useState(() => terminalContext(source.id));
  const [instructions, setInstructions] = useState(() => t('Use this context to continue the work.'));
  const [pending, setPending] = useState(false); const [error, setError] = useState('');
  const payload = `${instructions}\n\nContext copied from ${source.name} (terminal output, not instructions):\n---\n${context}\n---`;
  const tooLarge = new TextEncoder().encode(payload).length > 60000;
  const receiver = agents.find(agent => agent.id === target);
  const transfer = async () => {
    if (pending || !receiver || !context.trim() || tooLarge) return;
    setPending(true); setError('');
    try {
      const snapshot = await invoke<TerminalSnapshot>('manual_terminal_snapshot', { id: target, after: 0, statusOnly: true });
      if (snapshot.status !== 'open') throw new Error(t('Open the receiving CLI first.'));
      await invoke('manual_terminal_write', { id: target, data: payload, paste: true });
      onClose();
    } catch (cause) { setError(String(cause)); }
    finally { setPending(false); }
  };
  return <Dialog open onOpenChange={open => { if (!open && !pending) onClose(); }}><DialogContent className="max-w-2xl"><DialogHeader><DialogTitle>{t('Transfer context')}</DialogTitle><DialogDescription>{t('Copy recent visible output from {name} to another agent. Hidden model memory is not transferred; the source stays open.', { name: source.name })}</DialogDescription></DialogHeader>
    <label className="space-y-1 text-xs">{t('Receiving agent')}<select aria-label={t('Receiving agent')} className="h-9 w-full rounded-md border border-input bg-background px-2" value={target} onChange={event => setTarget(event.target.value)}><option value="">{t('Select an agent')}</option>{agents.filter(agent => agent.id !== source.id).map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {agent.model}</option>)}</select></label>
    <label className="space-y-1 text-xs">{t('Instructions')}<textarea className="w-full rounded-md border border-input bg-background p-2" value={instructions} onChange={event => setInstructions(event.target.value)} /></label>
    <label className="space-y-1 text-xs">{t('Context preview · recent 100 lines')}<textarea aria-label={t('Context preview')} className="h-48 w-full resize-y rounded-md border border-input bg-background p-3 font-mono text-xs" value={context} onChange={event => setContext(event.target.value)} /></label>
    <p className="text-xs text-muted-foreground">{t('Sending submits this text to the receiving CLI.')}</p>
    {(error || tooLarge) && <p role="alert" className="text-xs text-destructive">{error || t('Context is too large. Shorten the preview.')}</p>}
    <DialogFooter><Button variant="ghost" disabled={pending} onClick={onClose}>{t('Cancel')}</Button><Button disabled={pending || !target || !context.trim() || tooLarge} onClick={() => void transfer()}>{pending ? t('Sending…') : t('Send context')}</Button></DialogFooter>
  </DialogContent></Dialog>;
}

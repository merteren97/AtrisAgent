import { useEffect, useRef, useState } from 'react';
import { Globe2, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useBrowserStore } from '@/stores/browser-store';
import { workerRoles, useExternalRouting } from '@/stores/external-routing-store';
import { useI18n } from '@/stores/language-store';
import { useManualStore } from '@/stores/manual-store';
import { useOrchestratorPreferences } from '@/stores/orchestrator-preferences-store';
import { ConnectionChoice, ExternalMcpChat } from '../manual/external-mcp';
import { createLink, useMcpLinks } from '../manual/mcp-connections';
import { availableRoots, beginGeminiSetup, geminiRequest, geminiRoots, openGemini, webRequest, type WebMode } from '../manual/web-agent';

type WorkerRole = typeof workerRoles[number];
export type TurnWorker = { scope: string; id: string; role: WorkerRole };

export function WebAgentButton({ manualWorkspace, onWorker, disabled, draft, onManualCreated }: {
  onManualCreated?: () => void;
  draft?: string;
  manualWorkspace?: string;
  onWorker?: (worker: TurnWorker) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const { workspaceId, scopeKey } = useOrchestratorPreferences();
  const workspace = manualWorkspace ?? workspaceId;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [gemini, setGemini] = useState(false);
  const [geminiChoice, setGeminiChoice] = useState('auto');
  const [mode, setMode] = useState<WebMode>('temporary');
  const [root, setRoot] = useState('');
  const [includeDraft, setIncludeDraft] = useState(false);
  const [launch, setLaunch] = useState(false);
  const [role, setRole] = useState<WorkerRole>();
  const [pairing, setPairing] = useState<string>();
  const kind = manualWorkspace ? 'manual' : role ? 'worker' : 'orchestrator';
  const [access, setAccess] = useState(kind === 'manual' ? 'read' : 'delegate');
  const links = useMcpLinks(open && workspace ? workspace : undefined);
  const roots = availableRoots(links, workspace);
  const selected = roots.find(item => item.id === root);
  const paired = geminiRoots(links, workspace);
  const geminiRoot = geminiChoice === 'auto' ? (paired.length === 1 ? paired[0] : undefined)
    : paired.find(item => item.pairingKey === geminiChoice);
  const needsChoice = geminiChoice === 'auto' ? paired.length > 1 : geminiChoice !== 'new' && !geminiRoot;
  useEffect(() => setIncludeDraft(false), [geminiRoot?.pairingKey, geminiChoice, gemini]);
  const active = useRef(false);
  const submitting = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const scope = useRef(scopeKey);
  useEffect(() => {
    scope.current = scopeKey;
    setOpen(false);
    setRoot('');
    setMode('temporary');
    setGemini(false);
    setGeminiChoice('auto');
    setRole(undefined);
    setAccess(manualWorkspace ? 'read' : 'delegate');
    setPairing(undefined);
  }, [workspace, scopeKey, manualWorkspace]);

  async function connect() {
    if (!workspace || submitting.current) return;
    if (gemini && needsChoice) return;
    const request = gemini ? geminiRequest(workspace, kind, access, geminiRoot)
      : webRequest(workspace, kind, access, mode, selected);
    if (!request) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const link = await createLink({ ...request,
        ...(includeDraft && !role && draft?.trim() && draft.length <= 12000 ? {initialMessage:draft} : {}),
      });
      if (!active.current || scope.current !== scopeKey || link.workspaceId !== workspace || link.kind !== kind) return;
      if (gemini) {
        if (!request.rootId) beginGeminiSetup(link.id);
        // The connection screen also exposes the browser action for retry.
        void openGemini(!request.rootId).catch(() => useBrowserStore.getState().open(
          request.rootId ? 'https://gemini.google.com/app' : 'https://gemini.google.com/apps'));
      } else if (launch && !request.rootId) {
        // No conversation content, endpoint or credentials go in this URL.
        useBrowserStore.getState().open('https://chatgpt.com/?temporary-chat=true');
      }
      if (kind === 'worker' && role && onWorker) {
        onWorker({ scope: scopeKey, id: link.id, role });
        if (!link.connected) setPairing(link.id);
        else setOpen(false);
        return;
      }
      if (kind === 'manual') {
        const store = useManualStore.getState();
        const chat = store.conversations[workspace]?.find(item => item.id === link.id);
        if (!chat) throw Error(t('Open the new MCP chat from the sidebar.'));
        store.select(chat);
        onManualCreated?.();
      } else {
        useExternalRouting.getState().select(workspace, scopeKey, link.id);
      }
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const label = t('Web agent');
  return <>
    {onManualCreated ? <button type="button" disabled={disabled || !workspace}
      className="flex min-w-0 flex-col items-start rounded-2xl border border-border bg-card p-4 text-left hover:border-primary/40 hover:bg-accent/30 focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => {setError(''); setGemini(false); setGeminiChoice('auto'); setOpen(true);}}>
      <Globe2 className="mb-5 size-8 text-primary" />
      <span className="text-sm font-semibold">{label}</span>
      <span className="mt-1 text-xs leading-5 text-muted-foreground">ChatGPT &middot; Gemini Web</span>
    </button> : <Button type="button" variant="ghost" size="icon" className="size-8 shrink-0 text-muted-foreground"
      title={label} aria-label={label} disabled={disabled || !workspace} onClick={() => { setError(''); setPairing(undefined); setIncludeDraft(false); setOpen(true); }}>
      <Globe2 className="size-4" />
    </Button>}
    <Dialog open={open} onOpenChange={next => { if (!busy) setOpen(next); }}>
      <DialogContent className={pairing ? 'flex h-[80vh] flex-col overflow-hidden sm:max-w-2xl' : 'flex max-h-[90dvh] flex-col overflow-hidden sm:max-w-md'}>
        <DialogHeader>
          <DialogTitle>{kind === 'manual' ? label : role ? t('Web worker for this turn') : t('Connect an external coordinator')}</DialogTitle>
          <DialogDescription>{gemini ? t('Gemini opens in your default browser using a regular chat.') : t('Connect an existing web client or start a Cloudflare tunnel. New clients require pairing.')}</DialogDescription>
        </DialogHeader>
        {pairing ? <ExternalMcpChat compact key={pairing} id={pairing} mode="remote" title={t('Web worker for this turn')} /> : <>
        <div className="min-h-0 overflow-y-auto overscroll-contain px-1 py-1">
        <fieldset disabled={busy} className="grid min-w-0 gap-3">
          <div role="group" aria-label={t('Web provider')} className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
            {['MCP / ChatGPT','Gemini Web'].map((label,index) => (
              <Button key={label} type="button" size="sm" variant="ghost" aria-pressed={gemini === (index===1)}
                className="h-8 text-xs aria-pressed:bg-primary/10 aria-pressed:text-primary aria-pressed:ring-1 aria-pressed:ring-primary/40"
                onClick={() => {setGemini(index===1); setGeminiChoice('auto'); setError('');}}>
                {label}
              </Button>
            ))}
          </div>
          {onWorker && <label className="grid gap-2 text-xs font-medium">{t('Worker role')}
            <select className="h-9 w-full rounded-lg border border-input bg-background px-2 text-sm"
              value={role ?? ''} onChange={e => {
                const selectedRole = workerRoles.find(item => item === e.target.value);
                setIncludeDraft(false);
                setRole(selectedRole);
                setAccess(selectedRole ? 'read' : 'delegate');
              }}>
              <option value="">{t('Web coordinator')}</option>
              {workerRoles.map(item => <option key={item} value={item}>{t('Web worker for this turn')} · {item}</option>)}
            </select>
          </label>}
          {role && <p className="text-xs text-muted-foreground">{t('The worker receives tasks for this role only. Pair it before sending.')}</p>}
          {gemini ? <>
            <label className="grid gap-2 text-xs font-medium">{t('Connection')}
              <select className="h-9 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm"
                value={geminiChoice} onChange={e=>setGeminiChoice(e.target.value)}>
                <option value="auto">{paired.length > 1 ? t('Select a paired Gemini connection') : paired.length ?
                  t('Automatic · {name}', {name:paired[0].title}) : t('Automatic · New connection')}</option>
                {(paired.length > 1 || geminiChoice !== 'auto') && paired.map(item => <option key={item.id} value={item.pairingKey}>
                  {item.title} · {item.client} · {item.id.slice(0,8)}
                </option>)}
                {(paired.length > 0 || geminiChoice === 'new') && <option value="new">{t('New connection')}</option>}
                {geminiChoice !== 'auto' && geminiChoice !== 'new' && !geminiRoot && <option disabled value={geminiChoice}>{t('MCP · Unavailable')}</option>}
              </select>
            </label>
            <p className="text-xs leading-5 text-muted-foreground">
              {geminiRoot
                ? t('The same client can access this new session. Its history and access settings stay separate.')
                : t('Gemini requires Custom apps access and Google account history.')}
            </p>
          </> : <>
          <label className="grid gap-2 text-xs font-medium">{t('Connection')}
            <select className="h-9 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm"
              value={mode === 'reuse' ? 'root:' + root : mode}
              onChange={event => {
                const value = event.target.value;
                setMode(value === 'temporary' || value === 'persistent' ? value : 'reuse');
                setIncludeDraft(false);
                setRoot(value.startsWith('root:') ? value.slice(5) : '');
              }}>
              <option value="temporary">{t('Temporary tunnel')}</option>
              <option value="persistent">{t('New connection')}</option>
              {roots.map(item => <option key={item.id} value={'root:' + item.id}>{t('Use connection')} · {item.title} · {item.client}</option>)}
              {mode === 'reuse' && !selected && <option disabled value={'root:' + root}>{t('MCP · Unavailable')}</option>}
            </select>
          </label>
          {mode === 'temporary' && <p className="text-xs text-muted-foreground">{role ? t('Temporary worker · Closes after the assignment or 30 minutes of inactivity.') : t('Temporary tunnel · Closes after 30 minutes of inactivity. Local chat history is kept.')}</p>}
          {mode === 'reuse' ? <p className="text-xs text-muted-foreground">{t('The same client can access this new session. Its history and access settings stay separate.')}</p>
            : <label className="flex items-start gap-2 text-xs leading-5">
              <input type="checkbox" className="mt-1" checked={launch} onChange={e => setLaunch(e.target.checked)} />
              {t('Open ChatGPT and request Temporary Chat. Check the Temporary label before sharing anything.')}
            </label>}
          </>}
          {!role && draft?.trim() && draft.length <= 12000 && <label className="grid gap-1 text-xs">
            <span className="flex items-center gap-2">
              <input type="checkbox" checked={includeDraft} onChange={e=>setIncludeDraft(e.target.checked)} />
              {t('Queue my current draft as the first MCP message (text only).')}
            </span>
            <span className="line-clamp-2 break-words pl-5 text-muted-foreground">{draft}</span>
          </label>}
          {(gemini ? !geminiRoot : mode !== 'reuse') && <p className="text-xs leading-5 text-muted-foreground">{t('First use may download cloudflared. If the address changes, reconnect your agent. Requires OAuth and JSON responses without SSE.')}</p>}
          <ConnectionChoice reuse mode="remote" change={() => {}} kind={kind} access={access} setAccess={setAccess} />
        </fieldset>
        </div>
        {error && <p className="break-words text-xs text-destructive" role="alert">{error}</p>}
        <div className="flex shrink-0 justify-end gap-2 border-t border-border pt-3">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>{t('Cancel')}</Button>
          <Button type="button" disabled={busy || (gemini ? needsChoice : mode === 'reuse' && !selected)} onClick={() => void connect()}>
            {busy && <Loader2 className="size-4 animate-spin" />}{gemini ? (geminiRoot ? t('Open Gemini Web') : t('Set up Gemini')) : t('Create & connect')}
          </Button>
        </div>
        </>}
      </DialogContent>
    </Dialog>
  </>;
}

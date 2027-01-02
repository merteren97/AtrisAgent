import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { ArrowRightLeft, Brain, FileText, ImagePlus, Loader2, MoreHorizontal, Power, RotateCcw, Send, Shield, ShieldCheck, Square, Unplug, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { WebAgentButton } from '@/components/orchestrator/web-agent-button';
import { ChatSessionControls, type ChatControlAgent } from './chat-session-controls';
import type { DiscoveredModel } from '@/stores/account-store';
import type { ReactNode } from 'react';
import { IntegrationMentionOptions, matchingIntegrationMentions, useConnectedIntegrationMentions } from '@/components/integrations/integration-mentions';
import { useSlashCommands } from '../shared/SlashCommands';
import { MentionTextarea } from '@/components/integrations/mention-textarea';
import { extractClipboardFiles } from '@/lib/clipboard-files';
import { ComposerResizeHandle } from '@/components/shared/ComposerResizeHandle';
import { ImageLightbox } from '@/components/shared/ImageLightbox';
import { t as translateNow, useI18n } from '@/stores/language-store';

export const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
const MAX_TOTAL_SIZE = 25 * 1024 * 1024;
export interface OpenCodeAutoApprove { available: boolean; enabled: boolean; error?: string }

export function addManualFiles(current: File[], incoming: File[]): File[] {
  const next = [...current];
  for (const file of incoming) {
    if (next.some(item => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified)) continue;
    if (next.length >= MAX_ATTACHMENTS) throw new Error(translateNow('Attach up to {count} files at a time.', { count: MAX_ATTACHMENTS }));
    if (!file.size) throw new Error(translateNow('{name} is empty.', { name: file.name }));
    if (file.size > MAX_ATTACHMENT_SIZE) throw new Error(translateNow('{name} exceeds the 10 MB per-file limit.', { name: file.name }));
    if (next.reduce((sum, item) => sum + item.size, 0) + file.size > MAX_TOTAL_SIZE) throw new Error(translateNow('Attachments exceed the 25 MB total limit.'));
    next.push(file);
  }
  return next;
}

function FilePreview({ file, onOpen, onRemove }: { file: File; onOpen: () => void; onRemove: () => void }) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!file.type.startsWith('image/')) return;
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);
  return <div className={`group relative flex h-16 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border bg-muted/40 ${file.type.startsWith('image/') ? 'w-16' : 'w-28'}`}>
    <button type="button" onClick={onOpen} aria-label={t('Preview {name}', { name: file.name })} title={file.name} className="flex h-full w-full flex-col items-center justify-center gap-1 px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
      {url ? <img src={url} alt={file.name} decoding="async" className="h-full w-full object-cover transition-transform group-hover:scale-105" /> : <><FileText className="h-5 w-5 shrink-0 text-muted-foreground" /><span className="w-full truncate text-[10px] text-muted-foreground">{file.name}</span></>}
    </button>
    <button type="button" onClick={onRemove} aria-label={t('Remove {name}', { name: file.name })} className="absolute right-0.5 top-0.5 rounded-full bg-background/90 p-0.5 text-foreground shadow-sm hover:bg-destructive hover:text-destructive-foreground focus-visible:ring-2 focus-visible:ring-ring"><X className="h-3.5 w-3.5" /></button>
  </div>;
}

export function ManualComposer({ agent, agents, live, native, pending, draft, files, autoApprove, routeStatus, permissionControl, webAgentControl: _webAgentControl, manualWorkspace, setupPending, onOpenCode, onOpenAgent, onInterrupt, onCloseAgent, openAgentDisabled, interruptDisabled, closeAgentDisabled, onAutoApprove, onDraft, onAddFiles, onRemoveFile, onSend, onMemory, onHandOffToOrchestrator, handoffPending = false, onApply, hasContext = false, onHandoffToAgent, surface = 'manual', sendDisabled = false, statusText: _statusText }: {
  agent: ChatControlAgent & { name: string }; agents: readonly unknown[]; live: boolean; native: boolean; pending: boolean;
  autoApprove?: OpenCodeAutoApprove; onAutoApprove?: (enabled: boolean) => Promise<void>;
  routeStatus?: {pending: boolean; error?: string};
  permissionControl?: ReactNode; webAgentControl?: ReactNode; manualWorkspace?: string; setupPending?: boolean; onOpenCode?: () => void;
  onOpenAgent?: () => void; onInterrupt?: () => void; onCloseAgent?: () => void; openAgentDisabled?: boolean; interruptDisabled?: boolean; closeAgentDisabled?: boolean;
  draft: string; files: File[]; onDraft: (value: string) => void; onAddFiles: (files: File[]) => void; onRemoveFile: (file: File) => void;
  onSend: () => void; onMemory?: () => void; onHandOffToOrchestrator?: () => void; handoffPending?: boolean; onApply: (model: DiscoveredModel, independent: boolean, reasoning?: string) => Promise<boolean>;
  hasContext?: boolean; onHandoffToAgent?: (model: DiscoveredModel, reasoning?: string) => void;
  surface?: 'manual' | 'planning'; sendDisabled?: boolean; statusText?: string;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [height, setHeight] = useState(72);
  const [preview, setPreview] = useState<File | null>(null);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [requestedMode, setRequestedMode] = useState<boolean | null>(null);
  const [modeError, setModeError] = useState<string>();
  const [mentionOpen, setMentionOpen] = useState(false);
  const integrations = useConnectedIntegrationMentions(mentionOpen);
  const [integrationNotice, setIntegrationNotice] = useState(false);
  const mentionQuery = draft.match(/(?:^|\s)@([\w-]*)$/)?.[1] || '';
  const chooseIntegration = (mention:string) => { onDraft(draft.replace(/@[\w-]*$/, `@${mention} `)); setMentionOpen(false); setIntegrationNotice(mention !== 'github'); textarea.current?.focus(); };
  const slash = useSlashCommands({
    surface, runtime: agent.runtimeType, scope: agent.id, model: agent.model, input: textarea,
    value: draft, setValue: onDraft, attach: () => input.current?.click(), memory: onMemory, code: onOpenCode,
  });
  const canSendMessage = native && live && !pending && !sendDisabled && !setupPending && (draft.trim().length > 0 || files.length > 0);
  useEffect(() => {
    if (requestedMode === null) return;
    if (autoApprove?.enabled === requestedMode) setRequestedMode(null);
  }, [autoApprove?.enabled, requestedMode]);
  useEffect(() => {
    if (requestedMode === null) return;
    const timeout = setTimeout(() => { setRequestedMode(null); setModeError(t('OpenCode did not confirm the permission mode change.')); }, 5000);
    return () => clearTimeout(timeout);
  }, [requestedMode, t]);
  const toggleAutoApprove = () => {
    if (!onAutoApprove || !autoApprove?.available || requestedMode !== null) return;
    const next = !autoApprove.enabled;
    setModeError(undefined); setRequestedMode(next);
    void onAutoApprove(next).catch(error => { setRequestedMode(null); setModeError(error instanceof Error ? error.message : String(error)); });
  };
  const openCodePermissionControl = agent.runtimeType === 'opencode' && !permissionControl && (
    <Button
      type="button"
      variant={autoApprove?.enabled ? 'secondary' : 'ghost'}
      size="icon"
      className={surface === 'manual' ? 'h-8 w-8' : undefined}
      aria-label={autoApprove?.enabled ? t('Disable OpenCode auto-approve') : t('Enable OpenCode auto-approve')}
      aria-pressed={Boolean(autoApprove?.enabled)}
      title={autoApprove?.enabled ? t('Auto-approve on · click to turn off') : t('Auto-approve future permissions · explicit deny rules still apply')}
      disabled={!native || !live || pending || !autoApprove?.available || requestedMode !== null}
      onClick={toggleAutoApprove}
    >
      {requestedMode !== null ? <Loader2 className="h-4 w-4 animate-spin" /> : autoApprove?.enabled ? <ShieldCheck className="h-4 w-4 text-primary" /> : <Shield className="h-4 w-4" />}
    </Button>
  );
  const canSend = canSendMessage || (slash.local && !pending);
  const submit = () => { if (!slash.intercept() && canSendMessage) onSend(); };
  const widthClass = 'atris-chat-composer-column';
  const hasPrimaryMenuItems = Boolean(manualWorkspace || onMemory || onHandOffToOrchestrator);
  const hasSessionMenuAction = Boolean((!live && onOpenAgent) || (live && (onInterrupt || onCloseAgent)));
  const showMoreMenu = hasPrimaryMenuItems || hasSessionMenuAction;
  const moreMenuNeedsAttention = !live || handoffPending;
  return <form title={surface==='planning' ? t('Shift+Enter for a new line')+' · '+t('Drag the handle to resize') : undefined} aria-label={surface === 'manual' ? t('Manual message composer') : t('Planning message composer')} className={`shrink-0 ${surface === 'planning' ? '@container flex min-h-0 flex-col px-4 pb-3 pt-2 sm:px-6' : 'px-5 pb-2.5 pt-1.5 sm:px-8'}`} onSubmit={event => { event.preventDefault(); if (canSend) submit(); }}>
    {slash.popup}
    <div className={`relative mx-auto w-full ${widthClass} rounded-2xl border border-input bg-card p-3 shadow-sm transition-colors focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-ring/15 ${surface === 'planning' ? 'flex min-h-0 flex-1 flex-col !p-2 @[440px]:!p-3' : ''}`}>
      {mentionOpen && <div className="absolute bottom-full left-0 z-20 mb-2 w-[min(300px,calc(100vw-2rem))] rounded-lg border border-border bg-popover p-1 shadow-lg"><IntegrationMentionOptions {...integrations} query={mentionQuery} onSelect={chooseIntegration} /></div>}
      <div className={surface === 'planning' ? 'min-h-0 flex-1 overflow-y-auto' : 'contents'}>
      {files.length > 0 && <div aria-label={t('Attached files')} className="mb-2 flex gap-2 overflow-x-auto border-b border-border/60 pb-3">
        {files.map(file => <FilePreview key={`${file.name}-${file.size}-${file.lastModified}`} file={file} onOpen={() => setPreview(file)} onRemove={() => { if (preview === file) setPreview(null); onRemoveFile(file); }} />)}
      </div>}
      <MentionTextarea ref={textarea} {...slash.aria} aria-label={t('Message {name}', { name: agent.name })} onPaste={event => { const pastedFiles = extractClipboardFiles(event.clipboardData); if (pastedFiles.length) { event.preventDefault(); onAddFiles(pastedFiles); } }} value={draft} onChange={event => { const value = event.target.value; onDraft(value); slash.edit(value); setMentionOpen(/(?:^|\s)@([\w-]*)$/.test(value)); if (!value) setIntegrationNotice(false); }} onKeyDown={event => { if (slash.handleKey(event)) return; if (event.key === 'Escape' && mentionOpen) { event.preventDefault(); event.stopPropagation(); setMentionOpen(false); return; } if (event.nativeEvent.isComposing) return; if (event.key === 'Tab' && !event.shiftKey && mentionOpen) { const match = matchingIntegrationMentions(integrations.items, mentionQuery)[0]; if (match) { event.preventDefault(); chooseIntegration(match.mention); } return; } if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); if (mentionOpen) { const match = matchingIntegrationMentions(integrations.items, mentionQuery)[0]; if (match) { chooseIntegration(match.mention); return; } setMentionOpen(false); } if (canSend) submit(); } }} placeholder={live ? t('Message this agent…') : t('Open the agent to continue…')} maxLength={32000} style={{ height }} className="block w-full resize-none bg-transparent px-2 py-1 text-sm outline-none placeholder:text-muted-foreground" />
      </div>
      <ComposerResizeHandle height={height} onHeightChange={setHeight} />
      {surface === 'manual' ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {openCodePermissionControl}
            {permissionControl}
            <ChatSessionControls key={agent.id} agent={agent} agents={agents} pending={pending || !native} hasContext={hasContext} onHandoff={onHandoffToAgent} onApply={onApply} />
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <input ref={input} type="file" multiple className="sr-only" aria-label={t('Choose files to attach')} onChange={(event: ChangeEvent<HTMLInputElement>) => { onAddFiles(Array.from(event.target.files || [])); event.target.value = ''; }} />
            <Button type="button" variant="ghost" size="icon" className="h-8 w-8" aria-label={t('Attach files or images')} title={t('Attach files or images')} onClick={() => input.current?.click()}><ImagePlus className="h-4 w-4" /></Button>
            {showMoreMenu && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="relative h-8 w-8"
                    aria-label={t('More actions')}
                    title={t('More actions')}
                  >
                    <MoreHorizontal className="h-4 w-4" />
                    {moreMenuNeedsAttention && (
                      <span
                        aria-hidden="true"
                        className={`absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full ${!live ? 'bg-warning' : 'bg-primary'}`}
                      />
                    )}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="end" sideOffset={8} className="w-56">
                  {manualWorkspace && (
                    <DropdownMenuItem onSelect={() => setMcpOpen(true)}>
                      <Unplug className="h-4 w-4" />
                      <span>{t('External MCP')}</span>
                    </DropdownMenuItem>
                  )}
                  {onMemory && (
                    <DropdownMenuItem onSelect={onMemory}>
                      <Brain className="h-4 w-4" />
                      <span>{t('Memory & references')}</span>
                    </DropdownMenuItem>
                  )}
                  {onHandOffToOrchestrator && (
                    <DropdownMenuItem disabled={pending || handoffPending} onSelect={onHandOffToOrchestrator}>
                      {handoffPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowRightLeft className="h-4 w-4" />}
                      <span>{t('Hand off to Orchestrator')}</span>
                    </DropdownMenuItem>
                  )}
                  {hasPrimaryMenuItems && hasSessionMenuAction && <DropdownMenuSeparator />}
                  {!live && onOpenAgent && (
                    <DropdownMenuItem disabled={openAgentDisabled ?? (!native || pending)} onSelect={onOpenAgent}>
                      <RotateCcw className="h-4 w-4" />
                      <span>{t('Open agent')}</span>
                    </DropdownMenuItem>
                  )}
                  {live && onInterrupt && (
                    <DropdownMenuItem disabled={interruptDisabled} onSelect={onInterrupt}>
                      <Square className="h-4 w-4" />
                      <span>{t('Interrupt')}</span>
                    </DropdownMenuItem>
                  )}
                  {live && onCloseAgent && (
                    <DropdownMenuItem
                      disabled={closeAgentDisabled ?? (!native || pending)}
                      onSelect={onCloseAgent}
                      className="text-destructive focus:text-destructive"
                    >
                      <Power className="h-4 w-4" />
                      <span>{t('Close agent')}</span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button type="submit" size="icon" className="h-8 w-8" disabled={!canSend} aria-label={t('Send')} title={t('Send')}>
              {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex min-w-0 shrink-0 items-center gap-1 [&>button]:size-8 [&>button]:shrink-0">
          <input ref={input} type="file" multiple className="sr-only" aria-label={t('Choose files to attach')} onChange={(event: ChangeEvent<HTMLInputElement>) => { onAddFiles(Array.from(event.target.files || [])); event.target.value = ''; }} />
          {openCodePermissionControl}
          {permissionControl}
          <div className="min-w-0 flex-1"><ChatSessionControls compact key={agent.id} agent={agent} agents={agents} pending={pending || !native} onApply={onApply}/></div>
          <Button type="button" variant="ghost" size="icon" aria-label={t('Attach files or images')} title={t('Attach files or images')} onClick={() => input.current?.click()}><ImagePlus className="size-4" /></Button>
          <Button type="submit" size="icon" disabled={!canSend} aria-label={t('Send')} title={t('Send')}>{pending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}<span className="sr-only">{t('Send')}</span></Button>
        </div>
      )}
    </div>
    {setupPending && <p role="status" className={`mx-auto mt-2 ${widthClass} px-2 text-xs text-muted-foreground`}>{t('Codex is starting. Your draft is kept until the CLI is ready.')}{' '}<button type="button" className="font-medium text-foreground underline underline-offset-4" onClick={onOpenCode}>{t('View CLI setup')}</button></p>}
    {integrationNotice && draft && <p role="status" className={`mx-auto mt-2 ${widthClass} px-2 text-xs text-muted-foreground`}>{t('Integration tool access is not yet available in chat; the mention is text only.')}</p>}
    {requestedMode === null && (modeError || autoApprove?.error) && <p role="alert" className={`mx-auto ${widthClass} px-2 text-xs text-destructive`}>{modeError || autoApprove?.error}</p>}
    {live && routeStatus?.error && <p role="alert" className={`mx-auto ${widthClass} px-2 text-xs text-destructive`}>{routeStatus.error}</p>}
    {live && routeStatus?.pending && !routeStatus.error && <p role="status" className={`mx-auto ${widthClass} px-2 text-[10px] text-muted-foreground`}>{t('CLI selection is syncing… Active turns keep their current reasoning; a different model is restored after its next message.')}</p>}
    {surface === 'manual' && manualWorkspace && (
      <WebAgentButton hideTrigger manualWorkspace={manualWorkspace} draft={draft} open={mcpOpen} onOpenChange={setMcpOpen} />
    )}
    {preview && <ImageLightbox file={preview} onClose={() => setPreview(null)} />}
  </form>;
}

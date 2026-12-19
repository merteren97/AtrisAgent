import { Popover } from 'radix-ui';
import { ChatContextControl } from '../shared/ChatContextControl';
import { WorkerQuestions, type WorkerQuestion } from './worker-questions';
import { openConnector, openGemini, takeGeminiLaunch, type Connector } from './web-agent';
import { PlanningSwarm } from '../planning/planning-swarm';
import { AllowAllControl, groupActivity, McpActivity, McpReview, type McpJob } from './mcp-activity';
import { Fragment, useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowUp,
  Bot,
  Check,
  CircleAlert,
  Clock,
  Copy,
  Globe2,
  Info,
  Laptop,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Paperclip,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  Square,
  Unplug,
  User,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { apiRequest, getApiBaseUrl, runtimeHeaders } from '@/lib/api-client';
import { getAuthToken } from '@/lib/token-provider';
import { planApi } from '@/stores/planning-store';
import { useI18n } from '@/stores/language-store';

type Mode = 'local' | 'remote';
interface Snapshot {
  managedTeam?: boolean;
  workerQuestions?: WorkerQuestion[];
  workspaceId?: string;
  planId?: string;
  webProvider?: 'gemini';
  temporary?: boolean;
  stable?: boolean;
  kind?: string;
  rootId?: string;
  assignment?: { assignmentId: string; role: string; title: string; prompt: string; queued: number };
  status: string;
  access: string;
  url?: string;
  error?: string;
  bearer?: string;
  changed?: boolean;
  client?: string;
  connected: boolean;
  lastSeen?: number;
  pending?: { id: string; code: string; client: string };
  messages: { seq: number; author: string; body: string; sent: number; delivered: number }[];
  jobs: McpJob[];
  readSession?: boolean;
  allSession?: boolean;
  editSession?: boolean;
  readContext?: string;
}

const accessLabels: Record<string, string> = {
  read: 'Read only',
  edit: 'Read and edit files and plans',
  build: 'Edit, run commands and git operations',
  delegate: 'Edit, run commands, git and start missions',
};

function accessChoices(kind?: string): Record<string, string> {
  if (kind === 'planning') {
    return {
      read: 'Read this plan',
      edit: 'Read and edit this plan',
      build: 'Edit plan & workspace, run commands and git',
      delegate: 'Edit plan & workspace, commands, git and start missions',
    };
  }
  if (kind === 'worker') {
    return {
      read: 'Read assigned files',
      edit: 'Edit assigned files',
      build: 'Edit, run commands and git operations',
    };
  }
  return accessLabels;
}

export function ConnectionChoice({
  mode,
  change,
  access,
  setAccess,
  kind = 'manual',
  reuse = false,
  numbered = false,
}: {
  kind?: string;
  reuse?: boolean;
  numbered?: boolean;
  mode: Mode;
  change: (mode: Mode) => void;
  access: string;
  setAccess: (value: string) => void;
}) {
  const { t } = useI18n();
  const choices = accessChoices(kind);
  const planOnly = access === 'read' || access === 'edit';
  return (
    <fieldset className="min-w-0 rounded-2xl border border-border bg-card p-4">
      {!reuse && (
        <>
          <h2 className="text-sm font-medium">{numbered ? t('2. Choose a connection') : t('Choose a connection')}</h2>
          <div className="mt-4 grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr))]">
            {(['local', 'remote'] as const).map(value => {
              const Icon = value === 'local' ? Laptop : Globe2;
              return (
                <label
                  key={value}
                  className={`flex cursor-pointer items-start gap-3 rounded-xl border p-4 focus-within:ring-2 focus-within:ring-ring ${
                    value === mode ? 'border-primary bg-primary/5' : 'border-border hover:border-primary/50'
                  }`}
                >
                  <Icon className="size-5 shrink-0 text-primary" />
                  <span className="min-w-0 flex-1 text-sm font-medium">
                    {value === 'local' ? t('This computer') : t('Quick Tunnel')}
                    <span className="mt-1 block text-xs font-normal leading-5 text-muted-foreground">
                      {value === 'local'
                        ? t('Connect a local MCP client with a private token.')
                        : t('Connect a web agent via a temporary Cloudflare address.')}
                    </span>
                  </span>
                  <input
                    type="radio"
                    name="connection"
                    aria-label={value === 'local' ? t('Local MCP') : t('Quick Tunnel')}
                    checked={mode === value}
                    onChange={() => change(value)}
                    className="size-4 accent-primary"
                  />
                </label>
              );
            })}
          </div>
          {mode === 'remote' && (
            <p className="mt-3 text-xs leading-5 text-muted-foreground">
              <strong>{t('Experimental.')}</strong>{' '}
              {t('First use may download cloudflared. If the address changes, reconnect your agent. Requires OAuth and JSON responses without SSE.')}
            </p>
          )}
        </>
      )}
      <label className="mt-4 flex flex-wrap items-center gap-3 text-sm font-medium">
        {kind === 'planning' ? t('Plan access') : t('Workspace access')}
        <select
          value={access}
          onChange={e => setAccess(e.target.value)}
          className="min-w-0 max-w-full flex-1 rounded-lg border border-border bg-background px-3 py-2 text-xs focus-visible:ring-2 focus-visible:ring-ring"
        >
          {Object.entries(choices).map(([key, label]) => (
            <option key={key} value={key}>{t(label)}</option>
          ))}
        </select>
      </label>
      <p className="mt-4 flex gap-2 text-xs leading-5 text-muted-foreground">
        <ShieldCheck className="size-4 shrink-0 text-primary" />
        {kind === 'worker'
          ? t('The client receives assigned tasks. Non-builders can only read files. Choose session approvals after connecting. Approved data goes to the connected client.')
          : kind === 'planning'
            ? (planOnly
              ? t('Access is limited to this plan. Choose session approvals after connecting. Approved data goes to the connected client.')
              : t('Includes this plan, workspace tools, commands and git (plus missions on delegate). Choose session approvals after connecting. Approved data goes to the connected client.'))
            : t('Choose session approvals after connecting. Approved data goes to the connected client.')}
      </p>
    </fieldset>
  );
}

function request(id: string, body?: Record<string, unknown>) {
  return apiRequest<Snapshot>(
    '/manual/conversations/' + encodeURIComponent(id) + '/mcp',
    body ? { method: 'POST', body: JSON.stringify(body) } : {},
  );
}
export const startMcp = (id: string) => request(id, { action: 'start' });

type Grant = 'ask' | 'reads' | 'edits' | 'all';

function SessionPermissions({ mode, disabled, canEdit, notice, apply }: {
  mode: Grant;
  disabled: boolean;
  canEdit: boolean;
  notice?: string;
  apply: (grant: Grant) => void;
}) {
  const { t } = useI18n();
  const [choice, choose] = useState(mode);
  const labels = { ask: t('Ask each time'), reads: t('Reads'), edits: t('Reads and edits only'), all: t('All permitted tools') };
  const options: Grant[] = mode === 'ask' ? ['reads'] : ['ask'];
  if (canEdit && mode !== 'edits') options.push('edits');
  if (canEdit && mode !== 'all') options.push('all');
  const title = t('Session permissions');
  return <Popover.Root onOpenChange={() => choose(mode)}>
    <Popover.Trigger asChild>
      <button type="button" disabled={disabled} title={title} aria-label={title}
        className="inline-flex h-8 min-w-0 max-w-[45%] items-center gap-1.5 rounded-lg px-2 text-xs font-medium hover:bg-muted disabled:opacity-50">
        <ShieldCheck className={mode === 'ask' ? 'size-4 shrink-0 text-muted-foreground' : 'size-4 shrink-0 text-primary'} />
        <span className="truncate">{labels[mode]}</span>
      </button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content aria-label={title} side="top" align="start" sideOffset={8} collisionPadding={10}
        className="z-50 max-h-[min(75vh,var(--radix-popover-content-available-height))] w-[min(330px,calc(100vw-24px))] space-y-3 overflow-y-auto rounded-xl border bg-popover p-3 text-xs text-popover-foreground shadow-xl">
        <div className="flex flex-wrap items-center justify-between gap-1"><strong>{title}</strong><span className="text-muted-foreground">{labels[mode]}</span></div>
        <p className="leading-5 text-muted-foreground">{t('Future requests in this chat only. Pending requests still need review. Access ends on stop or re-pairing.')}</p>
        <div className="grid gap-1">
          {options.map(option => <button key={option} type="button" aria-pressed={choice === option}
            className="flex items-center justify-between rounded-lg border px-3 py-2.5 text-left hover:bg-muted aria-pressed:border-primary aria-pressed:bg-primary/10"
            onClick={() => choose(option)}>{labels[option]}{choice === option && <Check className="size-4"/>}</button>)}
        </div>
        {choice !== mode && <>
          {choice === 'reads' && <p className="leading-5">{notice}</p>}
          {choice === 'edits' && <p className="leading-5">{t('The client can read and change files within its access scope without asking.')}</p>}
          {choice === 'all' && <p className="rounded-lg bg-destructive/10 p-2 leading-5">{t('This may include commands, Git changes and launching workers within the connection scope.')}</p>}
          <Popover.Close asChild>
            <Button type="button" className="w-full" size="sm" variant={choice === 'all' ? 'destructive' : 'default'}
              disabled={disabled} onClick={() => apply(choice)}>
              {choice === 'ask' ? t('Revoke access') : choice === 'all' ? t('Confirm allow all') : t('Apply for session')}
            </Button>
          </Popover.Close>
        </>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

export function ExternalMcpChat({
  id,
  mode,
  title,
  compact = false,
  externalDraft,
  onDraftAccepted,
  onCompleted,
}: {
  compact?: boolean;
  externalDraft?: string;
  onDraftAccepted?: () => void;
  onCompleted?: (name: string, path?: string) => void;
  id: string;
  mode: Mode;
  title: string;
}) {
  const { t, locale } = useI18n();
  const [data, setData] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState('');
  const [copied, setCopied] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const revision = useRef(0);
  const draftId = useRef(crypto.randomUUID());
  const accepted = useRef<string | undefined>(undefined);
  const completed = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!externalDraft) {
      accepted.current = undefined;
      return;
    }
    if (externalDraft === accepted.current) return;
    accepted.current = externalDraft;
    setDraft(previous => (previous ? previous + '\n' + externalDraft : externalDraft));
    draftId.current = crypto.randomUUID();
    onDraftAccepted?.();
  }, [externalDraft, onDraftAccepted]);

  useEffect(() => {
    for (const job of data?.jobs ?? []) {
      if (job.state === 'completed' && !completed.current.has(job.id)) {
        completed.current.add(job.id);
        onCompleted?.(job.name, job.path);
      }
    }
  }, [data, onCompleted]);

  const end = useRef<HTMLDivElement>(null);
  const last = data?.messages[data.messages.length - 1]?.seq;
  useEffect(() => {
    if (last) end.current?.scrollIntoView({ block: 'nearest' });
  }, [last]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const before = revision.current;
      try {
        const next = await request(id);
        if (active && before === revision.current) {
          setData(next);
          setPollError('');
        }
      } catch (err) {
        if (active) setPollError(String(err));
      } finally {
        if (active) timer = setTimeout(read, document.hidden ? 10000 : 3000);
      }
    }
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id]);

  const picker = useRef<HTMLInputElement>(null);
  const canAttach = data?.kind === 'planning' && !!data.workspaceId && !!data.planId;
  async function attachImages(files: File[]) {
    if (!canAttach || !data?.workspaceId || !data.planId || busy || !files.length) return;
    if (files.some(file => !/^image\/(png|jpeg|gif|webp)$/.test(file.type))) {
      setError(t('Choose PNG, JPEG, GIF or WebP images.'));
      return;
    }
    const base = planApi(data.workspaceId, data.planId);
    setBusy(true);
    setError('');
    try {
      for (const file of files) {
        const headers = runtimeHeaders({ 'Content-Type': 'application/octet-stream' });
        const token = getAuthToken();
        if (token) headers.set('Authorization', 'Bearer ' + token);
        const query = new URLSearchParams({ filename: file.name, mimeType: file.type });
        const result = await fetch(getApiBaseUrl() + base + '/assets?' + query, { method: 'POST', headers, body: file });
        if (!result.ok) throw Error((await result.json().catch(() => ({}))).error || t('Import failed ({status}).', { status: result.status }));
        const asset = await result.json() as { path: string };
        const path = asset.path.split('/').map(encodeURIComponent).join('/');
        setDraft(previous => (previous ? previous + '\n' : '') + '![](' + path + ')');
        draftId.current = crypto.randomUUID();
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function act(action: string, args: Record<string, unknown> = {}) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await request(id, { action, ...args });
      revision.current++;
      setData(result);
      setPollError('');
      setConfirm(false);
      if (action === 'allowReads' || action === 'allowEdits' || action === 'allowAll' || action === 'stop') setExpanded(false);
      if (action === 'send') {
        if (wake && connected && remote) launchConnector();
        setDraft('');
        draftId.current = crypto.randomUUID();
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function copy(label: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(''), 1700);
    } catch {
      setError(t('Clipboard unavailable. Check clipboard permissions.'));
    }
  }

  const remote = mode === 'remote';
  const connected = (data?.connected || !!data?.client) && data?.status === 'ready';
  const [provider,setProvider] = useState<Connector>('chatgpt');
  const [wake,setWake] = useState(false);
  function launchConnector() {
    void openConnector(data?.webProvider ?? provider,id,data?.kind==='worker')
      .catch(()=>setError(t('Could not open the browser connector.')));
  }
  const isGemini = data?.webProvider === 'gemini';
  function launchGemini(setup: boolean) {
    void openGemini(setup).catch(() => setError(t('Could not open Gemini. Open gemini.google.com in your browser.')));
  }
  useEffect(() => {
    // OAuth completes before the first chat tool call. Waiting for activity here can deadlock setup.
    if (isGemini && data?.client && data.status === 'ready' && takeGeminiLaunch(id)) launchGemini(false);
  }, [id, isGemini, data?.client, data?.status]);
  const linked = !!data?.rootId && data.rootId !== id;
  const stopped = data?.status === 'stopped';
  const waiting = data?.status === 'starting' || data?.status === 'reconnecting';
  const status = pollError
    ? t('Offline')
    : connected
      ? t('Authorized')
      : data?.status === 'ready'
        ? t('Awaiting client')
        : data?.status
          ? t(data.status)
          : t('Loading');

  useEffect(() => {
    setCopied('');
    setConfirm(false);
  }, [data?.url]);

  const pair = data?.pending;
  const allJobs = data?.jobs ?? [];
  const pending = allJobs.filter(job => job.state === 'pending');
  const executedJobs = allJobs.filter(job => job.state !== 'pending');
  const completedCount = executedJobs.filter(job => job.state === 'completed').length;
  const runningCount = executedJobs.filter(job => job.state === 'running').length;
  const failedCount = executedJobs.filter(job => job.state === 'failed').length;
  const messageCount = data?.messages.length ?? 0;

  const groups = groupActivity(allJobs, data?.messages[0]?.seq);
  const activity = (seq: number | null) => (
    <McpActivity jobs={groups.get(seq)} busy={busy} cancel={jobId => void act('cancel', { id: jobId })} />
  );

  const sessionNotice = data?.readSession || data?.allSession || (data?.kind === 'worker' && !data.assignment)
    ? undefined
    : data?.kind === 'planning'
      ? (data.access === 'read' || data.access === 'edit'
        ? t('Allow the connected client to read this plan without asking again. Changes still need approval. Access ends on stop or re-pairing.')
        : t('Allow the connected client to read this plan and workspace without asking again. Changes still need approval. Access ends on stop or re-pairing.'))
      : data?.kind === 'worker'
        ? t('Allow the connected client to read the current assignment without asking again. Changes still need approval. Access ends on stop or re-pairing.')
        : t('Allow the connected client to read this workspace, including files, plans and mission status without asking again. Changes still need approval. Access ends on stop or re-pairing.');

  const allowReads = connected && !pollError && !pair && data?.readContext
    ? (ids: string[], session: boolean) => void act('allowReads', { ids, session, context: data.readContext })
    : undefined;

  const allowAll = connected && !pollError && !pair && data?.readContext && data?.access !== 'read' && !data?.allSession && !(data?.kind === 'worker' && !data.assignment)
    ? (ids: string[], editsOnly = false) => void act(editsOnly ? 'allowEdits' : 'allowAll', { context: data.readContext, ids })
    : undefined;

  const disconnect = linked && !stopped
    ? (
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void act('detach')}>
        {t('Detach')}
      </Button>
    )
    : data && (stopped
      ? (
        <Button size="sm" disabled={busy} onClick={() => void act('start')}>
          <PlugZap className="size-4" />{t('Start')}
        </Button>
      )
      : (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void act('stop')}>
          <Square className="size-3" />{t('Stop')}
        </Button>
      ));

  const kindChoices = accessChoices(data?.kind);
  const accessBadgeText = data?.access
    ? t(kindChoices[data.access] ?? accessLabels[data.access] ?? data.access)
    : undefined;

  const statusHint = [status, accessBadgeText,
    data?.allSession ? t('All permitted tools are allowed for this session.')
      : data?.editSession ? t('Reads and edits only')
      : data?.readSession ? t('Reads are allowed for this session.') : null,
  ].filter(Boolean).join(' · ');

  return (
    <section aria-label={t('External MCP chat')} className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      <header className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border px-3">
        {data?.allSession || data?.editSession
          ? <ShieldCheck className="size-4 shrink-0 text-amber-500" aria-label={statusHint} />
          : <Unplug className="size-4 shrink-0 text-primary" />}
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h1>
        <span
          role="status"
          aria-label={statusHint}
          title={statusHint}
          className="inline-flex size-4 shrink-0 items-center justify-center"
        >
          {waiting
            ? <Loader2 className="size-3 animate-spin text-amber-500 motion-reduce:animate-none" />
            : <span className={`size-2 rounded-full ${connected ? 'bg-emerald-500' : stopped ? 'bg-muted-foreground' : 'bg-amber-500'}`} />}
        </span>
        {isGemini ? (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7 shrink-0"
            aria-label={data.client ? t('Open Gemini Web') : t('Set up Gemini')}
            title={data.client ? t('Open Gemini Web') : t('Set up Gemini')}
            onClick={() => launchGemini(!data.client)}
          >
            <Globe2 className="size-3.5" />
          </Button>
        ) : remote && connected ? (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7 shrink-0"
            aria-label={t('Open with extension')}
            title={t('Open with extension')}
            onClick={launchConnector}
          >
            <PlugZap className="size-3.5" />
          </Button>
        ) : null}
        {connected && (
          <Button
            type="button"
            size="icon"
            variant={expanded ? 'secondary' : 'ghost'}
            className="size-7 shrink-0"
            aria-expanded={expanded}
            aria-label={expanded ? t('Hide details') : t('Details')}
            title={expanded ? t('Hide details') : t('Details')}
            onClick={() => setExpanded(!expanded)}
          >
            <MoreHorizontal className="size-4" />
          </Button>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={'mx-auto flex w-full max-w-3xl flex-col ' + (compact ? 'gap-3 p-3' : 'gap-4 p-5')}>
          {(!connected || expanded) && (
            <div className={'rounded-2xl border border-border bg-card p-3 ' + (connected ? 'sticky top-0 z-10 max-h-80 overflow-y-auto shadow-sm' : '')}>
              <div className="flex flex-wrap items-center gap-3">
                {remote ? <Globe2 className="size-5 shrink-0 text-primary" /> : <Laptop className="size-5 shrink-0 text-primary" />}
                <div className="min-w-0 flex-1">
                  <h2 className="truncate text-sm font-semibold">{data?.stable ? t('Stable tunnel') : remote ? t('Quick Tunnel') : t('Local MCP')}</h2>
                  <p className="mt-1 break-words text-xs text-muted-foreground">
                    {connected ? data?.client || t('Authorized client') : data?.stable ? t('Externally managed') : remote ? t('Cloudflare · Experimental') : t('This computer only')}
                    {' \u00b7 '}{status}
                    {accessBadgeText && ' \u00b7 ' + accessBadgeText}
                  </p>
                </div>
                {disconnect}
              </div>

              {connected && (
                <div
                  aria-label={t('Live session overview')}
                  className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-border/70 pt-2.5 text-xs text-muted-foreground tabular-nums"
                >
                  {accessBadgeText && (
                    <span className="inline-flex items-center gap-1 rounded-full border border-border/80 bg-background/80 px-2 py-0.5 text-[11px] font-medium text-foreground">
                      <ShieldCheck className="size-3 shrink-0 text-primary" />
                      <span className="max-w-64 truncate">{accessBadgeText}</span>
                    </span>
                  )}
                  <div className="ml-auto flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1">
                      <Activity className="size-3 shrink-0" />
                      {executedJobs.length === 1
                        ? t('{count} action', { count: executedJobs.length })
                        : t('{count} actions', { count: executedJobs.length })}
                    </span>
                    {completedCount > 0 && (
                      <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                        <Check className="size-3 shrink-0" />
                        {t('{count} completed', { count: completedCount })}
                      </span>
                    )}
                    {runningCount > 0 && (
                      <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
                        <Loader2 className="size-3 shrink-0 animate-spin motion-reduce:animate-none" />
                        {t('{count} running', { count: runningCount })}
                      </span>
                    )}
                    {failedCount > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 font-medium text-destructive">
                        <CircleAlert className="size-3 shrink-0" />
                        {t('{count} failed', { count: failedCount })}
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1 border-l border-border/80 pl-2">
                      <MessageSquare className="size-3 shrink-0" />
                      {messageCount === 1
                        ? t('{count} message', { count: messageCount })
                        : t('{count} messages', { count: messageCount })}
                    </span>
                  </div>
                </div>
              )}

              {( (remote && data?.rootId === id) || (remote && connected && !isGemini) || isGemini ) && (
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/70 pt-2.5 text-xs">
                  {remote && data?.rootId === id && (
                    <Button variant="ghost" size="sm" onClick={() => void copy('root', id)}>
                      {copied === 'root' ? t('Copied') : t('Copy connection ID')}
                    </Button>
                  )}
                  {remote && connected && !isGemini && (
                    <>
                      <select
                        aria-label={t('Browser connector')}
                        value={provider}
                        className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                        onChange={e => { setProvider(e.target.value as Connector); setWake(false); }}
                      >
                        <option value="chatgpt">ChatGPT</option>
                        <option value="claude">Claude</option>
                        <option value="gemini">Gemini</option>
                      </select>
                      <Button type="button" variant="outline" size="sm" onClick={launchConnector}>
                        <PlugZap className="size-3.5" />{t('Open with extension')}
                      </Button>
                      <label className="flex items-center gap-1.5 text-xs">
                        <input type="checkbox" checked={wake} onChange={e => setWake(e.target.checked)} />
                        {t('Open on send')}
                      </label>
                    </>
                  )}
                  {isGemini && (
                    <>
                      <Button type="button" variant="outline" size="sm" onClick={() => launchGemini(!data.client)}>
                        <Globe2 className="size-3.5" />{data.client ? t('Open Gemini Web') : t('Set up Gemini')}
                      </Button>
                      {data.client && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          title={t('Paste the start prompt in Gemini to pick up this session.')}
                          onClick={() => void copy('gemini', 'Use the AtrisAgent MCP app. Call session_list and select only session ' + id +
                            '. Use tools_search, tools_describe and session_call for this session. ' + (data.kind === 'worker'
                              ? 'Check worker_next for the assignment and submit the result via worker_complete.'
                              : 'Read chat_history for instructions and send updates and the final reply via chat_send.'))}
                        >
                          <Copy className="size-3.5" />{copied === 'gemini' ? t('Copied') : t('Copy start prompt')}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              )}

              {(data?.readSession || data?.allSession || (allowReads && sessionNotice && !pending.some(job => job.readEligible)) || allowAll) && (
                <div className="mt-3 space-y-2 border-t border-border pt-3 text-xs">
                  {data?.allSession ? (
                    <>
                      <p className="leading-5 text-muted-foreground">{t('All permitted tools are allowed for this session.')}</p>
                      <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void act('revokeReads')}>
                        <ShieldCheck />{t('Revoke all')}
                      </Button>
                    </>
                  ) : data?.readSession ? (
                    <>
                      <p className="leading-5 text-muted-foreground">{data.editSession ? t('Reads and edits only') : t('Reads are allowed for this session.')}</p>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void act('revokeReads')}>
                          <ShieldCheck />{data.editSession ? t('Revoke all') : t('Revoke reads')}
                        </Button>
                        {allowAll && <AllowAllControl key={data?.readContext} busy={busy} onConfirm={editsOnly => allowAll(pending.filter(job => job.currentContext).map(job => job.id), editsOnly)} />}
                      </div>
                    </>
                  ) : (
                    <>
                      {allowReads && sessionNotice && !pending.some(job => job.readEligible) && (
                        <p className="leading-5 text-muted-foreground">{sessionNotice}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        {allowReads && sessionNotice && !pending.some(job => job.readEligible) && (
                          <Button size="sm" variant="outline" disabled={busy} onClick={() => allowReads([], true)}>
                            {t('Allow reads for session')}
                          </Button>
                        )}
                        {allowAll && <AllowAllControl key={data?.readContext} busy={busy} onConfirm={editsOnly => allowAll(pending.filter(job => job.currentContext).map(job => job.id), editsOnly)} />}
                      </div>
                    </>
                  )}
                </div>
              )}
              {remote && !stopped && (
                <details className="mt-3 text-xs leading-5">
                  <summary className="cursor-pointer font-medium">{t('Gemini permissions')}</summary>
                  <p className="mt-1 text-muted-foreground">
                    {t('In Gemini, open Customize → Connectors → AtrisAgent → App actions. For trusted read actions, select')}{' '}
                    <strong>{t('Always allow')}</strong>{' '}
                    {t('where available. Gemini still asks before writes. These settings are separate from AtrisAgent approvals.')}
                  </p>
                </details>
              )}
              {linked && (!connected || expanded) && (
                <p className="mt-2 break-words text-xs leading-5 text-muted-foreground">
                  {t('Shared connection. Ask the agent to use session_list and session_call for this session. Detach to revoke access to this chat only.')}
                </p>
              )}
              {waiting && (
                <p className="mt-4 text-xs text-muted-foreground">
                  {data?.status === 'starting' ? t('Preparing your connection…') : t('Trying to restore the same address…')}
                </p>
              )}
              {data?.temporary && <p className="mt-2 text-xs text-muted-foreground">{data.kind === 'worker' ? t('Temporary worker · Closes after the assignment or 30 minutes of inactivity.') : t('Temporary tunnel · Closes after 30 minutes of inactivity. Local chat history is kept.')}</p>}
              {data?.error && <p role="alert" className="mt-3 break-words text-sm text-destructive">{data.error}</p>}
              {data && !stopped && (!connected || expanded) && (
                <>
                  {data.changed && !connected && data.url && (
                    <p className="mt-3 text-sm">{t('Reconnect the client with the new address. Your chat is preserved.')}</p>
                  )}
                  {data.url && data.status === 'ready' && (
                    <>
                      <p className="mb-2 mt-5 text-xs font-medium">{t('MCP server URL')}</p>
                      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-background p-2">
                        <code className="min-w-0 flex-1 break-all px-1 text-xs">{data.url}</code>
                        <Button size="sm" disabled={busy} onClick={() => void copy('URL', data.url!)}>
                          {copied === 'URL' ? <Check className="size-4" /> : <Copy className="size-4" />}
                          {copied === 'URL' ? t('Copied') : t('Copy URL')}
                        </Button>
                      </div>
                      <p className="mt-3 text-xs leading-5 text-muted-foreground">
                        {isGemini ? t('Add the MCP URL in Gemini under Connected Apps → Custom apps. Compare both pairing codes before approving.') : remote
                          ? t('Add this server in your web agent’s MCP settings. Compare the pairing code here before allowing access.')
                          : t('Choose Streamable HTTP in your MCP client. Set the bearer token separately and keep it private.')}
                      </p>
                    </>
                  )}
                  <div className="mt-3 flex flex-wrap gap-2">
                    {data.bearer && (
                      <Button variant="outline" size="sm" onClick={() => void copy('token', data.bearer!)}>
                        {copied === 'token' ? t('Copied') : t('Copy token')}
                      </Button>
                    )}
                    {data.status==='error' && <Button size="sm" disabled={busy} onClick={()=>void act('start')}>
                      {t('Retry connection')}
                    </Button>}
                    {!waiting && !linked && (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => (confirm ? void act('regenerate') : setConfirm(true))}
                      >
                        <RefreshCw className="size-3.5" />
                        {confirm ? t('Disconnect & replace') : data.stable ? t('Reset pairing') : t('Regenerate URL')}
                      </Button>
                    )}
                    {confirm && (
                      <Button variant="ghost" size="sm" onClick={() => setConfirm(false)}>
                        {t('Cancel')}
                      </Button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {data?.assignment && (
            <div className="space-y-2 rounded-xl border border-border bg-card p-3 text-sm">
              <h2 className="font-semibold">
                <span className="capitalize">{data.assignment.role}</span> · {t('Waiting for agent')}
              </h2>
              <p className="break-words">{data.assignment.title}</p>
              <p className="text-xs text-muted-foreground">
                {t('The client checks for this task with worker_next and responds with worker_complete.')}
                {data.assignment.queued > 0 && ' ' + t('In queue: {count}', { count: data.assignment.queued })}
              </p>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void act('cancelWorker', { id: data.assignment?.assignmentId })}>
                {t('Cancel task')}
              </Button>
            </div>
          )}

          {activity(null)}

          {data && !data.messages.length && !data.jobs.length && (
            <div className="py-6 text-center text-sm text-muted-foreground">
              <PlugZap className="mx-auto mb-3 size-6" />
              {t('Messages are saved here until the agent checks this chat.')}
            </div>
          )}

          {data && !data.messages.length && data.jobs.length > 0 && (
            <div className="flex items-start gap-2.5 rounded-xl border border-border/80 bg-muted/35 px-3.5 py-2.5 text-xs leading-5 text-muted-foreground">
              <Info className="mt-0.5 size-4 shrink-0 text-primary" />
              <p>
                {t('Tool activity is shown above. The connected agent can also reply directly in this chat using chat_send, or you can leave instructions below.')}
              </p>
            </div>
          )}

          {data?.messages.map(m => {
            const isUser = m.author === 'user';
            const timeText = new Date(m.sent).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
            return (
              <Fragment key={m.seq}>
                <article
                  className={`min-w-0 rounded-2xl text-sm ${
                    isUser
                      ? 'max-w-[92%] self-end rounded-br-md border border-primary/15 bg-primary/8 px-4 py-3'
                      : 'w-full self-start px-1 py-2'
                  }`}
                >
                  <header className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                      {isUser
                        ? <User className="size-3.5 text-primary" />
                        : <Bot className="size-3.5 text-primary" />}
                      <span>{isUser ? t('You') : data?.client || t('External agent')}</span>
                    </span>
                    {!isUser && data?.client && (
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {t('External agent')}
                      </span>
                    )}
                    {isUser && (
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          m.delivered
                            ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                            : 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
                        }`}
                      >
                        {m.delivered ? <Check className="size-2.5" /> : <Clock className="size-2.5" />}
                        {m.delivered ? t('Fetched by agent') : t('Waiting for agent')}
                      </span>
                    )}
                    <time className="ml-auto tabular-nums text-[11px]">{timeText}</time>
                  </header>
                  <MarkdownContent content={m.body} className="text-sm [overflow-wrap:anywhere]" />
                </article>
                {activity(m.seq)}
              </Fragment>
            );
          })}
          <div ref={end} />
        </div>
      </div>

      {!pair && data?.managedTeam && data.access==='delegate' && data.kind!=='worker' &&
        <PlanningSwarm key={id} base={'/manual/conversations/'+encodeURIComponent(id)+'/mcp'} running={false} external/>}
      {!pair && <WorkerQuestions items={data?.workerQuestions??[]} disabled={busy}
        answer={(id,answers)=>act('answerWorker',{id,answers})}/>}
      {(pair || pending.length > 0) && (
        <div className="mx-auto max-h-[45%] w-full max-w-3xl overflow-y-auto px-3 py-1">
          {pair ? (
            <div className="rounded-xl border border-primary/40 bg-primary/5 p-4 text-sm">
              <strong className="break-all">{t('Verify {client}', { client: pair.client })}</strong>
              <p>{t('Only allow access if the code matches your browser.')}</p>
              <code className="mt-2 block text-lg tracking-widest">{pair.code}</code>
              <div className="mt-3 flex gap-2">
                <Button size="sm" disabled={busy} onClick={() => void act('pair', { id: pair.id, allow: true })}>
                  {t('Allow once')}
                </Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void act('pair', { id: pair.id, allow: false })}>
                  {t('Deny')}
                </Button>
              </div>
            </div>
          ) : (
            <McpReview
              key={JSON.stringify([data?.readContext, pending[pending.length - 1]?.id])}
              pending={pending}
              busy={busy}
              allowReads={allowReads}
              allowAll={allowAll}
              sessionNotice={sessionNotice}
              decide={(jobId, allow) => void act('decide', { id: jobId, allow })}
            />
          )}
        </div>
      )}

      <div className={'mx-auto w-full max-w-3xl shrink-0 ' + (compact ? 'p-3 pt-1' : 'p-5 pt-2')}>
        {(error || pollError) && <p role="alert" className="mb-2 break-words text-sm text-destructive">{error || pollError}</p>}
        <form
          className="flex flex-wrap items-center gap-1 rounded-2xl border border-border bg-card p-2 shadow-sm transition-colors focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/10"
          onSubmit={e => {
            e.preventDefault();
            if (!busy && draft.trim()) void act('send', { id: draftId.current, text: draft });
          }}
        >
          {canAttach && <>
            <input type="file" hidden multiple ref={picker} accept="image/png,image/jpeg,image/webp,image/gif"
              onChange={e => { void attachImages(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
            <Button type="button" size="icon" variant="ghost" className="shrink-0" disabled={busy}
              title={t('Attach images to this plan')} aria-label={t('Attach images to this plan')} onClick={() => picker.current?.click()}>
              <Paperclip className="size-4" />
            </Button>
          </>}
          <textarea
            onPaste={e => {
              if (!canAttach || !e.clipboardData.files.length) return;
              e.preventDefault();
              void attachImages(Array.from(e.clipboardData.files));
            }}
            aria-label={t('Message external agent')}
            placeholder={t('Leave a message for the agent…')}
            rows={compact ? 1 : 2}
            maxLength={12000}
            value={draft}
            disabled={busy}
            onChange={e => {
              setDraft(e.target.value);
              draftId.current = crypto.randomUUID();
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            className="order-first min-w-0 basis-full resize-none bg-transparent px-2 py-1.5 text-sm outline-none"
          />
          <SessionPermissions
            key={[data?.readContext, data?.access,data?.allSession,data?.editSession,data?.readSession].join(':')}
            mode={data?.allSession ? 'all' : data?.editSession ? 'edits' : data?.readSession ? 'reads' : 'ask'}
            disabled={busy || !allowReads || (data?.kind === 'worker' && !data.assignment)}
            canEdit={!!allowAll} notice={sessionNotice}
            apply={grant => {
              if (grant === 'ask') void act('revokeReads');
              else if (grant === 'reads') allowReads?.([], true);
              else allowAll?.([], grant === 'edits');
            }}
          />
          <div className="ml-auto">
            {!!data?.messages.length && <ChatContextControl
              entries={[{role:'activity',tools:groups.get(null)}, ...data.messages.map(m => ({
                role:m.author === 'user' ? 'user' : 'assistant', text:m.body, tools:groups.get(m.seq),
              }))]}
              disabled={busy || !!draft}
              prepare={text => { setDraft(text); draftId.current = crypto.randomUUID(); }}
            />}
          </div>
          <Button aria-label={t('Send message')} size="icon" disabled={busy || !draft.trim()}>
            <ArrowUp className="size-4" />
          </Button>
        </form>
      </div>
    </section>
  );
}

import { memo, useMemo, useRef, useState } from 'react';
import {
  formatCleanModelDisplayName,
  formatRuntimeCliLabel,
  stripCliPrefixFromModelLabel,
  type ActivityToolKind,
  type RuntimeType,
  type WorkerAuthority,
  type WorkerModelSource,
  type WorkerOrigin,
  type WorkerOutcome,
  type WorkerTermination,
} from '@atris-agent-code/domain';
import {
  AlertCircle,
  ArrowRight,
  Bot,
  Brain,
  Check,
  ChevronRight,
  ChevronUp,
  FilePenLine,
  FileText,
  Layers,
  ListChecks,
  Loader2,
  MessageSquareText,
  Plug,
  Search,
  Terminal,
  Users,
  Wrench,
} from 'lucide-react';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { isMarkdownFilePath, loadLocalMarkdownPreview, markdownPreviewTitle } from '@/lib/markdown-file-preview';
import { RuntimeBrandIcon } from '@/components/runtime/runtime-brand-icon';
import { Button } from '@/components/ui/button';
import { chatEn } from '@/i18n/chat';
import { useI18n } from '@/stores/language-store';
import {
  ArtifactPreviewDialog,
  findMatchingArtifact,
  type SharedToolArtifact,
  type SharedToolItem,
} from './ArtifactPreviewDialog';

export const SWARM_COORDINATION_TOOLS = new Set([
  'read_board',
  'post_message',
  'swarm_wait',
  'swarm',
  'agent_send_message',
  'agent_read_messages',
  'agent_await',
  'agent_list',
  'agent_stop',
  'agent_list_models',
]);

const KNOWN_RUNTIMES = new Set<string>([
  'codex',
  'claude_code',
  'antigravity',
  'opencode',
  'openai_compatible',
]);

const CLI_LABEL_TO_RUNTIME: Record<string, RuntimeType> = {
  codex: 'codex',
  'codex cli': 'codex',
  'claude code': 'claude_code',
  claude_code: 'claude_code',
  antigravity: 'antigravity',
  'antigravity cli': 'antigravity',
  opencode: 'opencode',
  'local / api': 'openai_compatible',
  openai_compatible: 'openai_compatible',
};

function asRuntimeType(value?: string): RuntimeType | null {
  if (!value) return null;
  if (KNOWN_RUNTIMES.has(value)) return value as RuntimeType;
  return CLI_LABEL_TO_RUNTIME[value.trim().toLowerCase()] ?? null;
}

export type TurnProcessToolItem = SharedToolItem & {
  mcpServer?: string;
  mcpTool?: string;
  toolCategory?: 'coordination' | 'subagent' | 'artifact' | 'standard';
};

export interface TurnProcessStep<TArtifact extends SharedToolArtifact = SharedToolArtifact> {
  id: string;
  thinking?: string;
  thinkingTokens?: number;
  tools?: Array<Omit<TurnProcessToolItem, 'artifact'> & { artifact?: TArtifact }>;
  interimText?: string;
}

function isSwarmCoordinationTool(tool: TurnProcessToolItem): boolean {
  if (tool.toolCategory === 'coordination' || tool.toolCategory === 'subagent') {
    return true;
  }
  if (tool.toolCategory === 'artifact' || tool.toolCategory === 'standard') {
    return false;
  }
  if (tool.mcpTool) {
    return SWARM_COORDINATION_TOOLS.has(tool.mcpTool);
  }
  if (SWARM_COORDINATION_TOOLS.has(tool.name)) return true;
  if (tool.name === 'call_mcp_tool') {
    const summary = (tool.summary || '').toLowerCase();
    return summary.startsWith('message @')
      || summary === 'message subagent'
      || summary.startsWith('await ')
      || summary === 'read subagent messages'
      || summary === 'list subagents'
      || summary.startsWith('list models')
      || summary.startsWith('list available models')
      || summary.startsWith('stop ');
  }
  return false;
}

function isSubagentTool(tool: TurnProcessToolItem): boolean {
  return (
    tool.name === 'invoke_subagent' ||
    tool.name === 'agent_spawn' ||
    tool.mcpTool === 'agent_spawn' ||
    tool.mcpTool === 'invoke_subagent' ||
    tool.toolCategory === 'subagent' ||
    Boolean(tool.subagent)
  );
}

export interface SharedSwarmMember {
  name: string;
  conversationId?: string;
  state: 'working' | 'waiting' | 'stopped' | 'killed';
  completedSignaled?: boolean;
  failed?: boolean;
  workspaceMode?: string;
  model?: string;
  runtimeType?: RuntimeType;
  modelId?: string;
  modelDisplayName?: string;
  reasoningLevel?: string;
  modelSource?: WorkerModelSource;
  origin?: WorkerOrigin;
  authority?: WorkerAuthority;
  outcome?: WorkerOutcome;
  cleanedUp?: boolean;
  termination?: WorkerTermination;
}

export interface SharedSwarmSubagent {
  conversationId: string;
  state: 'alive' | 'stopped' | 'unknown';
  runtimeType?: RuntimeType;
  model?: string;
  modelId?: string;
  modelDisplayName?: string;
  reasoningLevel?: string;
  modelSource?: WorkerModelSource;
  origin?: WorkerOrigin;
  authority?: WorkerAuthority;
  outcome?: WorkerOutcome;
  cleanedUp?: boolean;
  termination?: WorkerTermination;
}

export interface SharedSwarmSummary {
  members?: SharedSwarmMember[];
  subagents?: SharedSwarmSubagent[];
}

type EnrichedState =
  | 'working'
  | 'waiting'
  | 'done'
  | 'ended'
  | 'stopped'
  | 'killed'
  | 'failed'
  | 'running'
  | 'completed';

function resolveLiveState(
  tool: SharedToolItem,
  member?: SharedSwarmMember,
  subagent?: SharedSwarmSubagent,
): EnrichedState {
  if (tool.status === 'failed' || member?.failed || member?.outcome === 'failed' || subagent?.outcome === 'failed') {
    return 'failed';
  }
  if (member) {
    if (member.outcome === 'completed' || member.completedSignaled) return 'done';
    if (member.state === 'working' || member.outcome === 'running') return 'working';
    if (member.outcome === 'ended') return 'ended';
    if (member.state === 'killed' || member.outcome === 'killed') return 'killed';
    if (member.state === 'stopped' || member.outcome === 'stopped') return 'stopped';
    return 'waiting';
  }
  if (subagent) {
    if (subagent.outcome === 'completed') return 'done';
    if (subagent.outcome === 'ended') return 'ended';
    if (subagent.outcome === 'killed') return 'killed';
    if (subagent.outcome === 'stopped' || subagent.state === 'stopped') return 'stopped';
    if (subagent.state === 'alive' || subagent.outcome === 'running') {
      return tool.status === 'completed' ? 'done' : 'working';
    }
  }
  return tool.status === 'running' ? 'running' : 'completed';
}

function StateIndicator({ state, cleanedUp }: { state: EnrichedState; cleanedUp?: boolean }) {
  const { t } = useI18n();
  if (state === 'working' || state === 'running') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-primary">
        <Loader2 aria-label={t('Running')} className="h-3 w-3 animate-spin motion-reduce:animate-none" />
        {t('Working')}
      </span>
    );
  }
  if (state === 'waiting') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-warning">
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warning" />
        {t('Waiting')}
      </span>
    );
  }
  if (state === 'failed') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-destructive">
        <AlertCircle aria-label={t('Failed')} className="h-3 w-3" />
        {t('Failed')}
      </span>
    );
  }
  if (state === 'ended' || state === 'killed' || state === 'stopped') {
    const label = state === 'ended' ? t('Ended') : state === 'killed' ? t('Killed') : t('Stopped');
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-muted-foreground/60" />
        {label}
      </span>
    );
  }
  return (
    <span
      title={cleanedUp ? t('Completed & cleaned up') : undefined}
      className="inline-flex items-center gap-1 text-[10px] font-medium text-success"
    >
      <Check aria-label={t('Completed')} className="h-3 w-3" />
      {t('Done')}
    </span>
  );
}

function ToolStatusIcon({ status, settled }: { status: SharedToolItem['status']; settled?: boolean }) {
  const { t } = useI18n();
  if (status === 'running' && settled) {
    return <span aria-label={t('Ended')} title={t('Ended')} className="size-1.5 shrink-0 rounded-full bg-muted-foreground/50" />;
  }
  if (status === 'running') {
    return <Loader2 aria-label={t('Running')} className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none text-primary" />;
  }
  if (status === 'failed') {
    return <AlertCircle aria-label={t('Failed')} className="h-3.5 w-3.5 shrink-0 text-destructive" />;
  }
  return <Check aria-label={t('Completed')} className="h-3.5 w-3.5 shrink-0 text-success" />;
}

function resolveToolKind(tool: TurnProcessToolItem): ActivityToolKind {
  if (tool.toolKind) return tool.toolKind;
  const name = (tool.mcpTool || tool.name || '').toLowerCase();
  if (name === 'update_steps' || name.startsWith('plan_')) return 'plan';
  if (name === 'read_file' || name === 'view_file' || name === 'read_resource' || name === 'list_dir' || name === 'list_resources') return 'read';
  if (name === 'grep_search' || name === 'find_by_name' || name === 'search_web') return 'search';
  if (name === 'edit_file' || name === 'write_file' || name === 'replace_file_content' || name === 'multi_replace_file_content') return 'edit';
  if (name === 'run_command' || name === 'command_status' || name === 'send_command_input') return 'command';
  if (isSwarmCoordinationTool(tool)) return 'coordination';
  if (tool.mcpServer || tool.mcpTool || name === 'call_mcp_tool') return 'mcp';
  return 'other';
}

function ToolKindIcon({ kind }: { kind: ActivityToolKind }) {
  const cls = 'h-3.5 w-3.5 shrink-0 text-muted-foreground';
  switch (kind) {
    case 'read':
      return <FileText className={cls} />;
    case 'search':
      return <Search className={cls} />;
    case 'edit':
      return <FilePenLine className={cls} />;
    case 'command':
      return <Terminal className={cls} />;
    case 'plan':
      return <ListChecks className={cls} />;
    case 'coordination':
      return <MessageSquareText className={cls} />;
    case 'mcp':
      return <Plug className={cls} />;
    case 'artifact':
      return <FileText className={cls} />;
    default:
      return <Wrench className={cls} />;
  }
}

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

function resolveToolLabel(
  key: string,
  params: Record<string, string | number> | undefined,
  t: TranslateFn,
): string {
  const translated = t(key, params);
  if (translated !== key) return translated;
  const enTemplate = chatEn[key];
  if (!enTemplate) return translated;
  return enTemplate.replace(/\{(\w+)\}/g, (match, k: string) =>
    params && Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : match,
  );
}

const DIRECT_TOOL_SUBKEYS = new Set([
  'tool.plan.progress',
  'tool.plan.count',
  'tool.read.target',
  'tool.search.target',
  'tool.search.list_dir.target',
  'tool.edit.target',
  'tool.create.target',
]);

export function formatToolSummary(tool: TurnProcessToolItem, t: TranslateFn): string {
  if ((tool.name === 'update_steps' || tool.toolKind === 'plan') && (!tool.summary || tool.summary === 'update_steps') && !tool.labelKey) {
    return t('Updated steps');
  }
  const key = tool.labelKey;
  if (key) {
    const params = tool.labelParams;
    const target = params?.target ?? tool.target;
    const targetParams = target !== undefined ? { ...params, target } : params;
    const isMissingOrEcho = !tool.summary || tool.summary === tool.name;
    const isListDirTool = tool.name === 'list_dir' || tool.name === 'ls';

    if (key === 'tool.plan') {
      if (params?.done !== undefined && params?.total !== undefined && (isMissingOrEcho || /^Updated steps \(\d+\/\d+ done\)$/.test(tool.summary))) {
        return resolveToolLabel('tool.plan.progress', params, t);
      }
      if (params?.count !== undefined && (isMissingOrEcho || /^Updated steps \(\d+\)$/.test(tool.summary))) {
        return resolveToolLabel('tool.plan.count', params, t);
      }
      if (isMissingOrEcho || tool.summary === 'update_steps' || tool.summary === 'Updated execution steps' || tool.summary === 'Updated steps') {
        return resolveToolLabel('tool.plan', params, t);
      }
      return tool.summary;
    }
    if (key === 'tool.read') {
      if (target !== undefined && (isMissingOrEcho || tool.summary === `Read ${target}`)) {
        return resolveToolLabel('tool.read.target', targetParams, t);
      }
      if (isMissingOrEcho || tool.summary === 'Read file') {
        return resolveToolLabel('tool.read', params, t);
      }
      return tool.summary;
    }
    if (key === 'tool.search') {
      if (target !== undefined && (
        tool.summary === `List ${target}`
        || tool.summary === `Listed ${target}`
        || (isListDirTool && isMissingOrEcho)
      )) {
        return resolveToolLabel('tool.search.list_dir.target', targetParams, t);
      }
      if (tool.summary === 'List directory' || (isListDirTool && isMissingOrEcho)) {
        return resolveToolLabel('tool.search.list_dir', params, t);
      }
      if (target !== undefined && (isMissingOrEcho || tool.summary === `Search ${target}`)) {
        return resolveToolLabel('tool.search.target', targetParams, t);
      }
      if (isMissingOrEcho || tool.summary === 'Search files') {
        return resolveToolLabel('tool.search', params, t);
      }
      return tool.summary;
    }
    if (key === 'tool.search.list_dir') {
      if (target !== undefined && (
        isMissingOrEcho
        || tool.summary === `Listed ${target}`
        || tool.summary === `List ${target}`
        || tool.summary === 'List directory'
      )) {
        return resolveToolLabel('tool.search.list_dir.target', targetParams, t);
      }
      if (isMissingOrEcho || tool.summary === 'List directory') {
        return resolveToolLabel('tool.search.list_dir', params, t);
      }
      return tool.summary;
    }
    if (key === 'tool.search.list_dir.target') {
      if (target !== undefined) {
        return resolveToolLabel('tool.search.list_dir.target', targetParams, t);
      }
      if (isMissingOrEcho || tool.summary === 'List directory') {
        return resolveToolLabel('tool.search.list_dir', params, t);
      }
      return tool.summary;
    }
    if (key === 'tool.edit') {
      if (target !== undefined) {
        if (params?.mode === 'create' && (isMissingOrEcho || tool.summary === `Created ${target}`)) {
          return resolveToolLabel('tool.create.target', { target }, t);
        }
        if (isMissingOrEcho || tool.summary === `Edited ${target}`) {
          return resolveToolLabel('tool.edit.target', { target }, t);
        }
        return tool.summary;
      }
      if (isMissingOrEcho || tool.summary === 'Edited file') {
        return resolveToolLabel('tool.edit', params, t);
      }
      return tool.summary;
    }
    if (key === 'tool.command') {
      if (tool.summary === 'Check command status' || (tool.name === 'command_status' && isMissingOrEcho)) {
        return resolveToolLabel('tool.command.status', params, t);
      }
      if (isMissingOrEcho || tool.summary === 'Run command') {
        return resolveToolLabel('tool.command', params, t);
      }
      return tool.summary;
    }
    if (key === 'tool.command.status') {
      if (isMissingOrEcho || tool.summary === 'Check command status') {
        return resolveToolLabel('tool.command.status', params, t);
      }
      return tool.summary;
    }
    if (DIRECT_TOOL_SUBKEYS.has(key)) {
      return resolveToolLabel(key, targetParams, t);
    }
    if (key in chatEn) {
      if (isMissingOrEcho || tool.summary === chatEn[key]) {
        return resolveToolLabel(key, targetParams, t);
      }
      return tool.summary;
    }
    if (isMissingOrEcho) {
      return resolveToolLabel(key, targetParams, t);
    }
  }
  return tool.summary || tool.name;
}

function ToolActivityRow({ tool, settled }: { tool: TurnProcessToolItem; settled?: boolean }) {
  const { t } = useI18n();
  const kind = resolveToolKind(tool);
  const summary = formatToolSummary(tool, t);
  const hasExpandable = Boolean(tool.detail || tool.output);

  if (!hasExpandable) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2 text-muted-foreground">
          <span aria-hidden="true" className="w-3 shrink-0" />
          <ToolKindIcon kind={kind} />
          <span className="min-w-0 truncate">{summary}</span>
        </div>
        <ToolStatusIcon status={tool.status} settled={settled} />
      </div>
    );
  }

  return (
    <details className="group/tool rounded-lg px-2 py-1 text-xs transition-colors hover:bg-muted/35 open:bg-muted/30">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 select-none">
        <div className="flex min-w-0 flex-1 items-center gap-2 text-muted-foreground group-open/tool:text-foreground">
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/75 transition-transform duration-150 motion-reduce:transition-none group-open/tool:rotate-90" />
          <ToolKindIcon kind={kind} />
          <span className="min-w-0 truncate">{summary}</span>
        </div>
        <ToolStatusIcon status={tool.status} settled={settled} />
      </summary>
      <div className="mt-1.5 space-y-1.5 pl-5">
        {tool.detail && (
          <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/50 bg-muted/40 p-2 font-mono text-[11px] text-muted-foreground">
            {tool.detail}
          </pre>
        )}
        {tool.output && (
          <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/50 bg-muted/40 p-2 font-mono text-[11px] text-muted-foreground">
            {tool.output}
          </pre>
        )}
      </div>
    </details>
  );
}

function SubagentActivityCard({
  tool,
  member,
  subagentMeta,
  onOpenSubagent,
}: {
  tool: TurnProcessToolItem;
  member?: SharedSwarmMember;
  subagentMeta?: SharedSwarmSubagent;
  onOpenSubagent?: (conversationId: string, label?: string) => void;
}) {
  const { t } = useI18n();
  const convId = tool.subagent?.conversationId;
  const liveState = resolveLiveState(tool, member, subagentMeta);
  const label = member?.name || tool.subagent?.role || tool.summary;

  const runtime =
    asRuntimeType(tool.subagent?.runtimeType) ||
    asRuntimeType(member?.runtimeType) ||
    asRuntimeType(subagentMeta?.runtimeType) ||
    asRuntimeType(tool.subagent?.typeName);

  const origin = member?.origin || subagentMeta?.origin || tool.subagent?.origin;
  const hasRichIdentity = Boolean(
    runtime ||
    origin ||
    member?.modelDisplayName ||
    subagentMeta?.modelDisplayName ||
    tool.subagent?.modelDisplayName,
  );

  const rawModel =
    member?.modelDisplayName ||
    member?.model ||
    subagentMeta?.modelDisplayName ||
    subagentMeta?.model ||
    tool.subagent?.modelDisplayName ||
    tool.subagent?.model;

  const cleanModel = hasRichIdentity
    ? formatCleanModelDisplayName(rawModel, member?.reasoningLevel || subagentMeta?.reasoningLevel)
    : (stripCliPrefixFromModelLabel(rawModel) || rawModel);

  const legacyBadge = !hasRichIdentity
    ? [
        member?.workspaceMode ? `swarm · ${member.workspaceMode}` : tool.subagent?.typeName,
        cleanModel,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  const isSwarm = tool.name === 'swarm' || Boolean(member) || (tool.subagent?.typeName || '').startsWith('swarm');
  const FallbackIcon = isSwarm ? Users : Bot;
  const hasExpandable = Boolean(tool.detail || tool.output);
  const originLabel = origin === 'native' ? t('Native') : origin === 'managed' ? t('Cross-CLI') : undefined;

  return (
    <details className="@container group/subagent rounded-xl border border-border/70 bg-card/70 px-3 py-2 text-xs transition-colors open:border-border">
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 select-none">
        <div className="flex min-w-0 basis-full flex-wrap items-center gap-2 @[34rem]:flex-1 @[34rem]:flex-nowrap">
          {hasExpandable && (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none group-open/subagent:rotate-90" />
          )}
          {runtime ? (
            <RuntimeBrandIcon
              runtimeId={runtime}
              title={formatRuntimeCliLabel(runtime)}
              className="h-3.5 w-3.5 shrink-0 text-primary"
            />
          ) : (
            <FallbackIcon className="h-3.5 w-3.5 shrink-0 text-primary" />
          )}
          <span className="min-w-0 truncate font-medium text-foreground">{label}</span>
          {hasRichIdentity ? (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
              {runtime && (
                <span className="rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 text-[10px] text-foreground/85">
                  {formatRuntimeCliLabel(runtime)}
                </span>
              )}
              {cleanModel && (
                <span className="max-w-[170px] truncate rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {cleanModel}
                </span>
              )}
              {originLabel && (
                <span className="rounded-md border border-border/60 bg-background/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {originLabel}
                </span>
              )}
              {member?.workspaceMode && member.workspaceMode !== 'inherit' && (
                <span className="rounded-md border border-border/60 bg-background/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {member.workspaceMode}
                </span>
              )}
            </div>
          ) : (
            legacyBadge && (
              <span className="max-w-[min(100%,220px)] truncate rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                {legacyBadge}
              </span>
            )
          )}
          {tool.detail && (
            <span className="hidden min-w-0 flex-1 truncate text-muted-foreground/80 sm:inline group-open/subagent:hidden">
              {tool.detail}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <StateIndicator state={liveState} cleanedUp={member?.cleanedUp || subagentMeta?.cleanedUp} />
          {convId && onOpenSubagent && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px] text-primary hover:bg-primary/10 hover:text-primary"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onOpenSubagent(convId, label);
              }}
            >
              {t('Inspect')}
              <ArrowRight className="ml-1 h-3 w-3" />
            </Button>
          )}
        </div>
      </summary>

      {hasExpandable && (
        <div className="mt-2 space-y-2 border-t border-border/50 pt-2 text-xs">
          {tool.detail && (
            <div>
              <div className="mb-0.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                {t('Assignment')}
              </div>
              <p className="whitespace-pre-wrap break-words leading-relaxed text-foreground/90">
                {tool.detail}
              </p>
            </div>
          )}
          {tool.output && (
            <div>
              <div className="mb-0.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                {t('Output')}
              </div>
              <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/40 p-2 font-mono text-[11px] text-muted-foreground">
                {tool.output}
              </pre>
            </div>
          )}
        </div>
      )}
    </details>
  );
}

export function SubagentActivityCards({
  subagents,
  swarm,
  onOpenSubagent,
}: {
  subagents: TurnProcessToolItem[];
  swarm?: SharedSwarmSummary;
  onOpenSubagent?: (conversationId: string, label?: string) => void;
}) {
  const { t } = useI18n();
  if (!subagents.length) return null;

  const memberByConv = new Map<string, SharedSwarmMember>();
  const memberByName = new Map<string, SharedSwarmMember>();
  for (const m of swarm?.members || []) {
    if (m.conversationId) memberByConv.set(m.conversationId.toLowerCase(), m);
    memberByName.set(m.name.toLowerCase(), m);
  }
  const subagentByConv = new Map<string, SharedSwarmSubagent>();
  for (const s of swarm?.subagents || []) {
    if (s.conversationId) subagentByConv.set(s.conversationId.toLowerCase(), s);
  }

  return (
    <div className="space-y-1.5" aria-label={t('Subagents')}>
      {subagents.map((tool) => {
        const convId = tool.subagent?.conversationId;
        const member = convId
          ? memberByConv.get(convId.toLowerCase())
          : (tool.subagent?.role ? memberByName.get(tool.subagent.role.toLowerCase()) : undefined);
        const subagentMeta = convId ? subagentByConv.get(convId.toLowerCase()) : undefined;
        return (
          <SubagentActivityCard
            key={tool.id}
            tool={tool}
            member={member}
            subagentMeta={subagentMeta}
            onOpenSubagent={onOpenSubagent}
          />
        );
      })}
    </div>
  );
}

export function SwarmCoordinationGroup({ tools }: { tools: TurnProcessToolItem[] }) {
  const { t } = useI18n();
  if (!tools.length) return null;
  return (
    <details className="group rounded-xl border border-border/60 bg-muted/20 px-3 py-2 text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-2 select-none text-muted-foreground hover:text-foreground">
        <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none group-open:rotate-90" />
        <MessageSquareText className="h-3.5 w-3.5 shrink-0" />
        <span className="font-medium text-foreground/90 tabular-nums">
          {t('Swarm coordination ({count})', { count: tools.length })}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground/80 group-open:hidden">
          {tools.map((tool) => tool.summary || tool.name).join(' · ')}
        </span>
      </summary>
      <div className="mt-2 space-y-1 border-l border-border/60 pl-3">
        {tools.map((tool) => (
          <ToolActivityRow key={tool.id} tool={tool} />
        ))}
      </div>
    </details>
  );
}

function formatTokenCount(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

function TurnProcessViewInner<TArtifact extends SharedToolArtifact = SharedToolArtifact>({
  thinking,
  thinkingTokens,
  tools,
  steps,
  cwd,
  swarm,
  onOpenSubagent,
  settled = false,
  pinned,
  contextControl,
  renderAction,
  openArtifact: controlledArtifact,
  onOpenArtifact,
  dockControl,
}: {
  thinking?: string;
  thinkingTokens?: number;
  tools?: Array<Omit<TurnProcessToolItem, 'artifact'> & { artifact?: TArtifact }>;
  steps?: Array<TurnProcessStep<TArtifact>>;
  cwd?: string;
  swarm?: SharedSwarmSummary;
  onOpenSubagent?: (conversationId: string, label?: string) => void;
  settled?: boolean;
  pinned?: 'manual' | 'planning' | 'orchestrator';
  contextControl?: React.ReactNode;
  renderAction?: (id: string) => React.ReactNode;
  openArtifact?: TArtifact | null;
  onOpenArtifact?: (artifact: TArtifact | null) => void;
  dockControl?: {
    part: 'trigger' | 'drawer';
    open: boolean;
    onToggle: () => void;
    panelId?: string;
  };
}) {
  const { t } = useI18n();
  const [internalArtifact, setInternalArtifact] = useState<TArtifact | null>(null);
  const internalLookupRef = useRef(0);
  const isControlled = onOpenArtifact !== undefined;
  const activeArtifact = isControlled ? (controlledArtifact ?? null) : internalArtifact;
  const setActiveArtifact = isControlled ? onOpenArtifact : setInternalArtifact;

  const normalizedSteps = useMemo<Array<TurnProcessStep<TArtifact>>>(() => {
    if (steps?.length) {
      // Some adapters emit the start and the result in different message snapshots.
      // Preserve first-seen ordering and the original detail when the result omits it.
      type Tool = NonNullable<TurnProcessStep<TArtifact>['tools']>[number];
      const seen = new Map<string, Tool>();
      return steps.map(step => {
        if (!step.tools?.length) return step;
        const unique: Tool[] = [];
        for (const tool of step.tools) {
          const identity = JSON.stringify([tool.name,tool.id]);
          const previous = seen.get(identity);
          if (tool.id && !tool.artifact && previous) {
            const detail = tool.detail ?? previous.detail;
            const output = tool.output ?? previous.output;
            if (previous.status === 'running' || tool.status !== 'running') Object.assign(previous,tool,{detail,output});
          } else {
            const copy = {...tool};
            if (tool.id && !tool.artifact) seen.set(identity,copy);
            unique.push(copy);
          }
        }
        return {...step,tools:unique};
      });
    }
    const trimmed = thinking?.trim() ? thinking : undefined;
    if (!trimmed && !(tools && tools.length > 0)) return [];
    return [{
      id: 'single',
      ...(trimmed ? { thinking: trimmed } : {}),
      ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
      ...(tools?.length ? { tools } : {}),
    }];
  }, [steps, thinking, thinkingTokens, tools]);

  const stats = useMemo(() => {
    const allTools: Array<Omit<TurnProcessToolItem, 'artifact'> & { artifact?: TArtifact }> = [];
    const artifacts: Array<Omit<TurnProcessToolItem, 'artifact'> & { artifact?: TArtifact }> = [];
    const nonArtifactTools: Array<Omit<TurnProcessToolItem, 'artifact'> & { artifact?: TArtifact }> = [];
    const subagents: Array<Omit<TurnProcessToolItem, 'artifact'> & { artifact?: TArtifact }> = [];
    const nonSubagentTools: Array<Omit<TurnProcessToolItem, 'artifact'> & { artifact?: TArtifact }> = [];
    let thoughtCount = 0;
    let interimTextCount = 0;
    let lastPreview = '';

    for (const step of normalizedSteps) {
      const trimmedThought = step.thinking?.trim();
      if (trimmedThought) {
        thoughtCount += 1;
        const firstLine = trimmedThought.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
        if (firstLine) lastPreview = firstLine;
      }
      if (step.tools) {
        for (const tool of step.tools) {
          allTools.push(tool);
          if (tool.artifact) {
            artifacts.push(tool);
          } else {
            nonArtifactTools.push(tool);
            if (isSubagentTool(tool)) subagents.push(tool);
            else nonSubagentTools.push(tool);
            lastPreview = formatToolSummary(tool, t);
          }
        }
      }
      if (step.interimText?.trim()) {
        interimTextCount += 1;
        const line = step.interimText.trim().split(/\r?\n/).map((l) => l.trim()).find(Boolean);
        if (line) lastPreview = line;
      }
    }

    const runningTools = settled ? [] : nonArtifactTools.filter((tool) => tool.status === 'running');
    const hasRunningTool = runningTools.length > 0;
    const hasFailedTool = nonArtifactTools.some((tool) => tool.status === 'failed');
    const hasRailContent = thoughtCount > 0 || nonArtifactTools.length > 0 || interimTextCount > 0;

    return {
      allTools,
      artifacts,
      nonArtifactTools,
      subagents,
      nonSubagentTools,
      thoughtCount,
      interimTextCount,
      runningTools,
      hasRunningTool,
      hasFailedTool,
      hasRailContent,
      lastPreview,
    };
  }, [normalizedSteps, settled, t]);

  // Native details owns disclosure state across streaming updates and tool completion.
  if (!contextControl && !stats.hasRailContent && (pinned || !stats.artifacts.length)) {
    return null;
  }

  const buildSummaryLabel = (): string => {
    if (stats.hasRunningTool) {
      const latestRunning = stats.runningTools[stats.runningTools.length - 1];
      const activeLabel = formatToolSummary(latestRunning, t);
      return `${t('Working')} · ${activeLabel}`;
    }

    // Single tool-only call (no thoughts, no subagents, no interim text)
    if (
      stats.thoughtCount === 0 &&
      stats.subagents.length === 0 &&
      stats.interimTextCount === 0 &&
      stats.nonSubagentTools.length === 1
    ) {
      const single = stats.nonSubagentTools[0];
      return `${stats.hasFailedTool ? t('Failed') : t('Worked')} · ${formatToolSummary(single, t)}`;
    }

    // Legacy single-step tool list without thoughts/subagents preserves "{count} tool calls" phrasing
    const isMultiStep = Boolean(steps && steps.length > 0);
    if (
      !isMultiStep &&
      stats.thoughtCount === 0 &&
      stats.subagents.length === 0 &&
      stats.nonSubagentTools.length > 1 &&
      !stats.nonSubagentTools.some((tool) => isSwarmCoordinationTool(tool))
    ) {
      return `${t('Worked')} · ${t('{count} tool calls', { count: stats.nonSubagentTools.length })}`;
    }

    const parts: string[] = [t('Worked')];
    if (stats.thoughtCount > 0) {
      parts.push(
        stats.thoughtCount === 1
          ? t('1 thought')
          : t('{count} thoughts', { count: stats.thoughtCount }),
      );
    }
    if (stats.subagents.length > 0) {
      parts.push(
        stats.subagents.length === 1
          ? t('1 subagent')
          : t('{count} subagents', { count: stats.subagents.length }),
      );
    }
    if (stats.nonSubagentTools.length > 0) {
      parts.push(
        stats.nonSubagentTools.length === 1
          ? t('1 tool')
          : t('{count} tools', { count: stats.nonSubagentTools.length }),
      );
    }
    if (stats.thoughtCount === 0 && stats.nonArtifactTools.length === 0 && stats.interimTextCount > 0) {
      parts.push(
        stats.interimTextCount === 1
          ? t('1 update')
          : t('{count} updates', { count: stats.interimTextCount }),
      );
    }
    return parts.join(' · ');
  };

  const activityDetailsContent = (
    <div className="ml-1.5 space-y-2 border-l border-border/60 pl-3">
      {normalizedSteps.map(step => step.interimText?.trim() && (
        <div key={step.id} className="rounded-lg bg-muted/25 px-2.5 py-1.5 text-xs leading-relaxed text-foreground/85 break-words">
          <MarkdownContent content={step.interimText.trim()} cwd={cwd} />
        </div>
      ))}
      {stats.thoughtCount > 0 && (
        <details key="thoughts" className="group/thought min-w-0">
          <summary className="flex cursor-pointer list-none items-center gap-2 py-1 font-medium">
            <ChevronRight className="size-3.5 shrink-0 group-open/thought:rotate-90" />
            <Brain className="size-3.5 shrink-0 text-primary/80" />
            {stats.thoughtCount === 1 ? t('Thought') : t('{count} thoughts', {count:stats.thoughtCount})}
          </summary>
          <div className="divide-y divide-border/50 border-l border-primary/25 pl-2.5">
            {normalizedSteps.map(step => step.thinking?.trim() && (
              <div key={step.id} className="py-1.5 whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed text-muted-foreground">
                {step.thinkingTokens ? <div className="mb-1 text-[10px] tabular-nums">{t('Thought · {count} tokens', { count:formatTokenCount(step.thinkingTokens) })}</div> : null}
                {step.thinking.trim()}
              </div>
            ))}
          </div>
        </details>
      )}
      {stats.nonSubagentTools.length > 0 && (
        <details key="actions" className="group/actions min-w-0">
          <summary className="flex cursor-pointer list-none items-center gap-2 py-1 font-medium">
            <ChevronRight className="size-3.5 group-open/actions:rotate-90" />
            {t('Actions')} · {stats.nonSubagentTools.length}
          </summary>
          <div className="space-y-1">
            {stats.nonSubagentTools.map(tool => renderAction?.(tool.id) ?? <ToolActivityRow key={tool.id} tool={tool} settled={settled} />)}
          </div>
        </details>
      )}
      {stats.subagents.length > 0 && (
        <details key="subagents" className="group/agents min-w-0">
          <summary className="flex cursor-pointer list-none items-center gap-2 py-1 font-medium">
            <ChevronRight className="size-3.5 group-open/agents:rotate-90" />
            {t('Subagents')} · {stats.subagents.length}
          </summary>
          <SubagentActivityCards subagents={stats.subagents} swarm={swarm} onOpenSubagent={onOpenSubagent} />
        </details>
      )}
    </div>
  );

  const artifactPreview = !isControlled && (
    <ArtifactPreviewDialog
      artifact={activeArtifact}
      cwd={cwd}
      onClose={() => { internalLookupRef.current += 1; setActiveArtifact(null); }}
      onLocalFileLink={(path) => {
        const lookup = ++internalLookupRef.current;
        const match = findMatchingArtifact(stats.allTools, path);
        if (match) {
          setActiveArtifact(match);
          return;
        }
        if (!isMarkdownFilePath(path)) return;
        const title = markdownPreviewTitle(path);
        setActiveArtifact({ title, path, loading: true } as TArtifact);
        void loadLocalMarkdownPreview({ cwd, path })
          .then((doc) => {
            if (internalLookupRef.current === lookup) {
              setActiveArtifact({ title: doc.title, path: doc.path, content: doc.content } as TArtifact);
            }
          })
          .catch((error: unknown) => {
            if (internalLookupRef.current === lookup) {
              setActiveArtifact({
                title,
                path,
                error: error instanceof Error ? error.message : t('Unable to load document.'),
              } as TArtifact);
            }
          });
      }}
    />
  );

  if (dockControl) {
    if (dockControl.part === 'trigger') {
      if (!stats.hasRailContent) return null;
      return (
        <button
          type="button"
          data-activity-dock-trigger
          aria-expanded={dockControl.open}
          aria-controls={dockControl.panelId}
          onClick={dockControl.onToggle}
          className={`flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            dockControl.open
              ? 'bg-accent/80 text-foreground'
              : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
          }`}
        >
          {stats.hasRunningTool ? (
            <Loader2 aria-label={t('Working')} className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none text-primary" />
          ) : stats.hasFailedTool ? (
            <AlertCircle aria-label={t('Failed')} className="h-3.5 w-3.5 shrink-0 text-destructive" />
          ) : (
            <Layers aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-success/85" />
          )}
          <span className="min-w-0 truncate font-medium text-foreground/90 tabular-nums">
            {buildSummaryLabel()}
          </span>
          {stats.lastPreview && !stats.hasRunningTool && !settled && (
            <span className="hidden min-w-0 flex-1 truncate text-muted-foreground/75 lg:inline">
              {stats.lastPreview}
            </span>
          )}
          <ChevronUp
            aria-hidden="true"
            className={`ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${
              dockControl.open ? 'rotate-180' : ''
            }`}
          />
        </button>
      );
    }

    return (
      <>
        {dockControl.open && stats.hasRailContent && (
          <div
            id={dockControl.panelId}
            role="region"
            aria-label={t('Activity details')}
            className="mb-1.5 max-h-[min(18rem,40vh)] w-full overflow-y-auto overscroll-contain rounded-xl border border-border bg-card p-2.5 text-xs text-foreground shadow-sm [overflow-wrap:anywhere]"
          >
            {activityDetailsContent}
          </div>
        )}
        {artifactPreview}
      </>
    );
  }

  return (
    <div data-turn-activity={pinned ? 'pinned' : 'inline'} className={pinned
      ? `mx-auto w-full min-w-0 shrink-0 py-1 ${pinned === 'orchestrator' ? 'max-w-4xl px-4' : 'px-4'}`
      : settled ? 'mt-2.5 space-y-2' : 'mb-2.5 space-y-2'}>
      {contextControl && <div className={`relative mx-auto flex w-full justify-end ${pinned==='orchestrator'?'':pinned==='manual'?'max-w-4xl xl:max-w-5xl 2xl:max-w-6xl':'max-w-3xl'}`}>
        <div className={stats.hasRailContent ? 'absolute right-1 top-1 z-10' : ''}>{contextControl}</div>
      </div>}
      {stats.hasRailContent && (
        <details
          className={`group/rail rounded-xl border border-border/65 bg-card/45 text-xs transition-colors open:border-border/85 open:bg-card/65 ${pinned === 'manual' ? 'mx-auto w-full max-w-4xl xl:max-w-5xl 2xl:max-w-6xl' : pinned === 'planning' ? 'mx-auto w-full max-w-3xl' : ''}`}
        >
          <summary className={`flex cursor-pointer list-none items-center gap-2 px-3 py-2 select-none text-muted-foreground hover:text-foreground ${contextControl?'pr-24':''}`}>
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none group-open/rail:rotate-90" />
            {stats.hasRunningTool ? (
              <Loader2 aria-label={t('Working')} className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none text-primary" />
            ) : stats.hasFailedTool ? (
              <AlertCircle aria-label={t('Failed')} className="h-3.5 w-3.5 shrink-0 text-destructive" />
            ) : (
              <Layers aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-success/85" />
            )}
            <span className="min-w-0 truncate font-medium text-foreground/90 tabular-nums">
              {buildSummaryLabel()}
            </span>
            {stats.lastPreview && !stats.hasRunningTool && !settled && (
              <span className="min-w-0 flex-1 truncate text-muted-foreground/75 group-open/rail:hidden">
                {stats.lastPreview}
              </span>
            )}
          </summary>

          <div className={`border-t border-border/50 px-3 py-2.5 ${pinned ? 'max-h-[clamp(5rem,calc(60vh-18rem),18rem)] overflow-y-auto overscroll-contain [overflow-wrap:anywhere]' : ''}`} aria-label={t('Activity details')}>
            {activityDetailsContent}
          </div>
        </details>
      )}

      {!pinned && stats.artifacts.length > 0 && (
        <div className="space-y-2" aria-label={t('Artifacts')}>
          {stats.artifacts.map((tool) => {
            const artifact = tool.artifact!;
            return (
              <div key={tool.id} className="rounded-xl border border-primary/30 bg-primary/5 p-3 text-xs">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <FileText className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">{artifact.title}</p>
                      {artifact.summary && (
                        <p className="mt-1 leading-relaxed text-muted-foreground">{artifact.summary}</p>
                      )}
                    </div>
                  </div>
                  {artifact.content && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 shrink-0 px-2.5 text-xs"
                      onClick={() => setActiveArtifact(artifact)}
                    >
                      {t('View document')}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {artifactPreview}
    </div>
  );
}

export function hasTurnProcessContent<TArtifact extends SharedToolArtifact = SharedToolArtifact>(
  steps?: Array<TurnProcessStep<TArtifact>>,
): boolean {
  if (!steps?.length) return false;
  return steps.some(
    (step) =>
      Boolean(step.thinking?.trim())
      || Boolean(step.interimText?.trim())
      || Boolean(step.tools?.some((tool) => !tool.artifact)),
  );
}

export const TurnProcessView = memo(TurnProcessViewInner) as typeof TurnProcessViewInner;

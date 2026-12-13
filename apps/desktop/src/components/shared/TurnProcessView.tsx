import { memo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Bot,
  Brain,
  Check,
  ChevronRight,
  FileText,
  Loader2,
  MessageSquareText,
  Users,
  Wrench,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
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

export type TurnProcessToolItem = SharedToolItem & {
  mcpServer?: string;
  mcpTool?: string;
  toolCategory?: 'coordination' | 'subagent' | 'artifact' | 'standard';
};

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
  workspaceMode?: string;
  model?: string;
}

export interface SharedSwarmSubagent {
  conversationId: string;
  state: 'alive' | 'stopped' | 'unknown';
}

export interface SharedSwarmSummary {
  members?: SharedSwarmMember[];
  subagents?: SharedSwarmSubagent[];
}

type EnrichedState = 'working' | 'waiting' | 'done' | 'stopped' | 'killed' | 'failed' | 'running' | 'completed';

function resolveLiveState(
  tool: SharedToolItem,
  member?: SharedSwarmMember,
  subagent?: SharedSwarmSubagent,
): EnrichedState {
  if (tool.status === 'failed') return 'failed';
  if (member) {
    if (member.state === 'killed') return 'killed';
    if (member.state === 'stopped') return 'stopped';
    if (member.state === 'working') return 'working';
    if (member.completedSignaled) return 'done';
    return 'waiting';
  }
  if (subagent) {
    if (subagent.state === 'alive') return tool.status === 'completed' ? 'done' : 'working';
    if (subagent.state === 'stopped') return 'stopped';
  }
  return tool.status === 'running' ? 'running' : 'completed';
}

function StateIndicator({ state }: { state: EnrichedState }) {
  const { t } = useI18n();
  if (state === 'working' || state === 'running') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-primary">
        <Loader2 aria-label={t('Running')} className="h-3 w-3 animate-spin" />
        {t('Working')}
      </span>
    );
  }
  if (state === 'waiting') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-400">
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-amber-400" />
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
  if (state === 'killed' || state === 'stopped') {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-muted-foreground/60" />
        {state === 'killed' ? t('Killed') : t('Stopped')}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-400">
      <Check aria-label={t('Completed')} className="h-3 w-3" />
      {t('Done')}
    </span>
  );
}

function ToolStatusIcon({ status }: { status: SharedToolItem['status'] }) {
  const { t } = useI18n();
  if (status === 'running') return <Loader2 aria-label={t('Running')} className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />;
  if (status === 'failed') return <AlertCircle aria-label={t('Failed')} className="h-3.5 w-3.5 shrink-0 text-destructive" />;
  return <Check aria-label={t('Completed')} className="h-3.5 w-3.5 shrink-0 text-emerald-500" />;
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
        const liveState = resolveLiveState(tool, member, subagentMeta);
        const label = member?.name || tool.subagent?.role || tool.summary;
        const badge = [
          member?.workspaceMode ? `swarm · ${member.workspaceMode}` : tool.subagent?.typeName,
          member?.model || tool.subagent?.model,
        ].filter(Boolean).join(' · ');
        const isSwarm = tool.name === 'swarm' || Boolean(member) || (tool.subagent?.typeName || '').startsWith('swarm');
        const Icon = isSwarm ? Users : Bot;
        const hasExpandable = Boolean(tool.detail || tool.output);

        return (
          <details
            key={tool.id}
            className="group rounded-xl border border-border/70 bg-card/70 px-3 py-2 text-xs transition-colors open:border-border"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 select-none">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {hasExpandable && (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
                )}
                <Icon className="h-3.5 w-3.5 shrink-0 text-primary" />
                <span className="truncate font-medium text-foreground">{label}</span>
                {badge && (
                  <span className="shrink-0 rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {badge}
                  </span>
                )}
                {tool.detail && (
                  <span className="hidden min-w-0 flex-1 truncate text-muted-foreground/80 sm:inline group-open:hidden">
                    {tool.detail}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <StateIndicator state={liveState} />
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
        <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" />
        <MessageSquareText className="h-3.5 w-3.5 shrink-0" />
        <span className="font-medium text-foreground/90">
          {t('Swarm coordination ({count})', { count: tools.length })}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground/80 group-open:hidden">
          {tools.map((tool) => tool.summary || tool.name).join(' · ')}
        </span>
      </summary>
      <div className="mt-2 space-y-1 border-l-2 border-border/60 pl-3">
        {tools.map((tool) => (
          <div key={tool.id} className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-muted-foreground">{tool.summary || tool.name}</span>
            <ToolStatusIcon status={tool.status} />
          </div>
        ))}
      </div>
    </details>
  );
}

function TurnProcessViewInner<TArtifact extends SharedToolArtifact = SharedToolArtifact>({
  thinking,
  thinkingTokens,
  tools,
  cwd,
  swarm,
  onOpenSubagent,
  openArtifact: controlledArtifact,
  onOpenArtifact,
}: {
  thinking?: string;
  thinkingTokens?: number;
  tools?: Array<Omit<TurnProcessToolItem, 'artifact'> & { artifact?: TArtifact }>;
  cwd?: string;
  swarm?: SharedSwarmSummary;
  onOpenSubagent?: (conversationId: string, label?: string) => void;
  openArtifact?: TArtifact | null;
  onOpenArtifact?: (artifact: TArtifact | null) => void;
}) {
  const { t } = useI18n();
  const [internalArtifact, setInternalArtifact] = useState<TArtifact | null>(null);
  const isControlled = onOpenArtifact !== undefined;
  const activeArtifact = isControlled ? (controlledArtifact ?? null) : internalArtifact;
  const setActiveArtifact = isControlled ? onOpenArtifact : setInternalArtifact;

  const trimmedThinking = thinking?.trim() ? thinking : undefined;
  const subagents = (tools || []).filter((tool) => isSubagentTool(tool));
  const artifacts = (tools || []).filter((tool) => Boolean(tool.artifact));
  const coordinationTools = (tools || []).filter(
    (tool) => !isSubagentTool(tool) && !tool.artifact && isSwarmCoordinationTool(tool),
  );
  const otherTools = (tools || []).filter(
    (tool) => !isSubagentTool(tool) && !tool.artifact && !isSwarmCoordinationTool(tool),
  );

  if (!trimmedThinking && !subagents.length && !coordinationTools.length && !otherTools.length && !artifacts.length) {
    return null;
  }

  const firstThinkingLine = trimmedThinking
    ? trimmedThinking.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || ''
    : '';
  const tokenCountText = thinkingTokens
    ? (thinkingTokens >= 1000 ? `${(thinkingTokens / 1000).toFixed(1)}k` : String(thinkingTokens))
    : '';

  return (
    <div className="mb-3 space-y-2">
      {trimmedThinking && (
        <details className="group rounded-xl border border-border/60 bg-muted/25 px-3 py-2 text-xs">
          <summary className="flex cursor-pointer list-none items-center gap-2 select-none text-muted-foreground hover:text-foreground">
            <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" />
            <Brain className="h-3.5 w-3.5 shrink-0 text-primary/80" />
            <span className="shrink-0 font-medium text-foreground/90">
              {thinkingTokens ? t('Thought · {count} tokens', { count: tokenCountText }) : t('Thought')}
            </span>
            {firstThinkingLine && (
              <span className="min-w-0 flex-1 truncate text-muted-foreground/80 group-open:hidden">
                {firstThinkingLine}
              </span>
            )}
          </summary>
          <div className="mt-2 border-l-2 border-primary/30 pl-3 whitespace-pre-wrap leading-relaxed text-muted-foreground">
            {trimmedThinking}
          </div>
        </details>
      )}

      <SubagentActivityCards
        subagents={subagents}
        swarm={swarm}
        onOpenSubagent={onOpenSubagent}
      />

      <SwarmCoordinationGroup tools={coordinationTools} />

      {otherTools.length > 0 && (
        otherTools.length <= 2 ? (
          <div className="space-y-1 rounded-xl border border-border/60 bg-muted/20 px-3 py-2 text-xs" aria-label={t('Tool calls')}>
            {otherTools.map((tool) => (
              <div key={tool.id} className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
                  <Wrench className="h-3 w-3 shrink-0" />
                  <span className="truncate">{tool.summary || tool.name}</span>
                </div>
                <ToolStatusIcon status={tool.status} />
              </div>
            ))}
          </div>
        ) : (
          <details className="group rounded-xl border border-border/60 bg-muted/20 px-3 py-2 text-xs">
            <summary className="flex cursor-pointer list-none items-center gap-2 select-none text-muted-foreground hover:text-foreground">
              <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" />
              <Wrench className="h-3.5 w-3.5 shrink-0" />
              <span className="font-medium text-foreground/90">{t('{count} tool calls', { count: otherTools.length })}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground/80 group-open:hidden">
                {otherTools.map((tool) => tool.summary || tool.name).join(' · ')}
              </span>
            </summary>
            <div className="mt-2 space-y-1 border-l-2 border-border/60 pl-3">
              {otherTools.map((tool) => (
                <div key={tool.id} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-muted-foreground">{tool.summary || tool.name}</span>
                  <ToolStatusIcon status={tool.status} />
                </div>
              ))}
            </div>
          </details>
        )
      )}

      {artifacts.length > 0 && (
        <div className="space-y-2" aria-label={t('Artifacts')}>
          {artifacts.map((tool) => {
            const artifact = tool.artifact!;
            return (
              <div key={tool.id} className="rounded-xl border border-primary/30 bg-primary/5 p-3 text-xs">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <FileText className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                    <div className="min-w-0">
                      <p className="font-medium text-foreground">{artifact.title}</p>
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

      {!isControlled && (
        <ArtifactPreviewDialog
          artifact={activeArtifact}
          cwd={cwd}
          onClose={() => setActiveArtifact(null)}
          onLocalFileLink={(path) => {
            const match = findMatchingArtifact(tools, path);
            if (match) setActiveArtifact(match);
          }}
        />
      )}
    </div>
  );
}

export const TurnProcessView = memo(TurnProcessViewInner) as typeof TurnProcessViewInner;

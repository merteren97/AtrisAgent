import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Layers,
  Loader2,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { stripAnsi } from '@atris-agent-code/remote';
import { MarkdownView } from './MarkdownView';
import {
  formatTime,
  MessageBubble,
  type RichMessage,
  type RichToolItem,
  ThinkingStrip,
  ToolCallRow,
} from './MessageBubble';

export interface ManualTurnProcessStep {
  id: string;
  thinking?: string;
  thinkingTokens?: number;
  tools?: RichToolItem[];
  interimText?: string;
}

export type GroupedManualTurn =
  | {
      kind: 'message';
      key: string;
      anchorId: string;
      message: RichMessage;
    }
  | {
      kind: 'assistant_turn';
      key: string;
      firstMessageId: string;
      lastMessageId: string;
      anchorId: string;
      message: RichMessage;
      processSteps: ManualTurnProcessStep[];
      text: string;
      model?: string;
      allTools: RichToolItem[];
      failed?: boolean;
    };

export interface ManualTimelineProps {
  messages: RichMessage[];
  agentName: string;
  working: boolean;
  onInspectSubagent: (id: string) => void;
}

function findPrimaryTextIndex(group: RichMessage[]): number {
  let lastTextIndex = -1;
  for (let i = group.length - 1; i >= 0; i -= 1) {
    if (group[i].role === 'assistant' && group[i].text.trim().length > 0) {
      lastTextIndex = i;
      break;
    }
  }
  if (lastTextIndex < 0 || lastTextIndex === group.length - 1) {
    return lastTextIndex;
  }
  const hasToolsAfterText = group
    .slice(lastTextIndex + 1)
    .some((msg) => msg.role === 'tool' || Boolean(msg.tools?.length));
  return hasToolsAfterText ? -1 : lastTextIndex;
}

function buildToolFromLegacyMessage(msg: RichMessage): RichToolItem | null {
  const cleanText = stripAnsi(msg.text).trim();
  const firstLine = cleanText.split('\n').find((line) => line.trim().length > 0)?.trim() ?? '';
  const name = msg.toolName?.trim() || firstLine || 'Activity';
  if (!cleanText && !msg.toolName) return null;

  return {
    id: `${msg.id}-activity`,
    name,
    ...(msg.toolName && firstLine && firstLine !== msg.toolName ? { title: `${msg.toolName}: ${firstLine}` } : {}),
    status: msg.failed ? 'error' : 'completed',
    ...(firstLine ? { summary: firstLine } : {}),
    ...(cleanText ? { detail: cleanText } : {}),
  };
}

function buildAssistantTurnGroup(group: RichMessage[]): GroupedManualTurn {
  const firstMessage = group[0];
  const lastMessage = group[group.length - 1];
  const primaryTextIndex = findPrimaryTextIndex(group);
  const text = primaryTextIndex >= 0 ? group[primaryTextIndex].text : '';

  const processSteps: ManualTurnProcessStep[] = [];
  const allTools: RichToolItem[] = [];

  for (let i = 0; i < group.length; i += 1) {
    const msg = group[i];
    if (msg.role === 'tool') {
      const legacyTool = buildToolFromLegacyMessage(msg);
      const msgTools = msg.tools?.length ? msg.tools : [];
      const tools = legacyTool && msgTools.length === 0 ? [legacyTool] : msgTools;
      if (tools.length > 0) {
        allTools.push(...tools);
        processSteps.push({
          id: msg.id,
          tools,
        });
      }
      continue;
    }

    const thinking = msg.thinking?.trim() ? msg.thinking : undefined;
    const thinkingTokens = thinking ? msg.thinkingTokens : undefined;
    const tools = msg.tools?.length ? msg.tools : undefined;
    const interimText = i !== primaryTextIndex && msg.text.trim() ? msg.text : undefined;

    if (tools) {
      allTools.push(...tools);
    }

    if (thinking || tools || interimText) {
      processSteps.push({
        id: msg.id,
        ...(thinking ? { thinking } : {}),
        ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
        ...(tools ? { tools } : {}),
        ...(interimText ? { interimText } : {}),
      });
    }
  }

  let model: string | undefined;
  for (let i = group.length - 1; i >= 0; i -= 1) {
    const candidate = group[i].model?.trim();
    if (candidate) {
      model = candidate;
      break;
    }
  }

  return {
    kind: 'assistant_turn',
    key: firstMessage.id,
    firstMessageId: firstMessage.id,
    lastMessageId: lastMessage.id,
    anchorId: lastMessage.id,
    message: lastMessage,
    processSteps,
    text,
    ...(model ? { model } : {}),
    allTools,
    ...(group.some((msg) => msg.failed) ? { failed: true } : {}),
  };
}

export function resolveStableTurnKeys(
  turns: GroupedManualTurn[],
  prevMap: Map<string, string>,
): { keys: string[]; nextMap: Map<string, string> } {
  const nextMap = new Map<string, string>();
  const keys = turns.map((turn, index) => {
    if (turn.kind === 'message') {
      return turn.key;
    }
    const existing =
      prevMap.get(`first:${turn.firstMessageId}`) ?? prevMap.get(`last:${turn.lastMessageId}`);
    const resolved = existing ?? (index < turns.length - 1 ? turn.anchorId : turn.key);
    nextMap.set(`first:${turn.firstMessageId}`, resolved);
    nextMap.set(`last:${turn.lastMessageId}`, resolved);
    return resolved;
  });
  return { keys, nextMap };
}

export function groupManualMessagesIntoTurns(messages: RichMessage[]): GroupedManualTurn[] {
  const result: GroupedManualTurn[] = [];
  let activeGroup: RichMessage[] = [];
  let activeGroupModel: string | undefined;

  const flush = () => {
    if (activeGroup.length === 0) return;
    result.push(buildAssistantTurnGroup(activeGroup));
    activeGroup = [];
    activeGroupModel = undefined;
  };

  for (const msg of messages) {
    if (msg.role === 'user' || msg.role === 'system') {
      flush();
      result.push({ kind: 'message', key: msg.id, anchorId: msg.id, message: msg });
      continue;
    }

    if (msg.role === 'assistant' && (msg.question || msg.failed)) {
      flush();
      result.push(buildAssistantTurnGroup([msg]));
      continue;
    }

    const nextModel = msg.role === 'assistant' ? msg.model?.trim() || undefined : undefined;
    if (activeGroup.length > 0 && activeGroupModel && nextModel && activeGroupModel !== nextModel) {
      flush();
    }

    activeGroup.push(msg);
    if (!activeGroupModel && nextModel) {
      activeGroupModel = nextModel;
    }
  }

  flush();
  return result;
}

function getLatestInterimPreview(
  processSteps: ManualTurnProcessStep[],
  allTools: RichToolItem[],
): string | null {
  for (let i = allTools.length - 1; i >= 0; i -= 1) {
    const tool = allTools[i];
    if (tool.status === 'running') {
      return stripAnsi(tool.title || tool.summary || tool.name || '').trim() || null;
    }
  }

  for (let i = processSteps.length - 1; i >= 0; i -= 1) {
    const step = processSteps[i];
    if (step.tools && step.tools.length > 0) {
      const lastTool = step.tools[step.tools.length - 1];
      const label = stripAnsi(lastTool.title || lastTool.summary || lastTool.name || '').trim();
      if (label) return label;
    }
    if (step.interimText) {
      const firstLine = stripAnsi(step.interimText)
        .split('\n')
        .find((line) => line.trim().length > 0)
        ?.trim();
      if (firstLine) return firstLine;
    }
  }

  return null;
}

function ProcessRail({
  steps,
  allTools,
  working,
  failed,
  onInspectSubagent,
}: {
  steps: ManualTurnProcessStep[];
  allTools: RichToolItem[];
  working: boolean;
  failed: boolean;
  onInspectSubagent: (id: string) => void;
}) {
  const { t: mt } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const hasToolError = allTools.some((tool) => tool.status === 'error');
  const hasToolRunning = allTools.some((tool) => tool.status === 'running');
  const hasToolPending = allTools.some((tool) => tool.status === 'pending');

  const railStatus: 'working' | 'failed' | 'pending' | 'completed' =
    working || hasToolRunning
      ? 'working'
      : failed || hasToolError
        ? 'failed'
        : hasToolPending
          ? 'pending'
          : 'completed';

  const statusLabel =
    railStatus === 'working'
      ? mt('manual.working')
      : railStatus === 'failed'
        ? mt('manual.failed')
        : railStatus === 'pending'
          ? mt('manual.pending')
          : mt('manual.completed');

  const stepCount =
    allTools.length + steps.filter((step) => !step.tools || step.tools.length === 0).length;
  const stepsLabel =
    stepCount > 0
      ? `${stepCount} ${mt('manual.steps')}`
      : mt('manual.activity');

  const latestPreview = getLatestInterimPreview(steps, allTools);

  const statusIcon =
    railStatus === 'working' ? (
      <Loader2 size={14} className="spin" aria-hidden="true" />
    ) : railStatus === 'failed' ? (
      <AlertCircle size={14} aria-hidden="true" />
    ) : railStatus === 'pending' ? (
      <Clock size={14} aria-hidden="true" />
    ) : (
      <CheckCircle2 size={14} aria-hidden="true" />
    );

  return (
    <div
      className="process-rail"
      data-testid="process-rail"
      data-state={expanded ? 'open' : 'closed'}
      data-status={railStatus}
    >
      <button
        type="button"
        className="process-rail-toggle"
        data-testid="process-rail-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="process-rail-main">
          <span className="process-rail-header-row">
            <span className="process-rail-title">
              <Layers size={13} aria-hidden="true" />
              <span>{stepsLabel}</span>
            </span>
            <span className={`process-rail-status process-rail-status--${railStatus}`}>
              {statusIcon}
              <span>{statusLabel}</span>
            </span>
          </span>
          {!expanded && latestPreview && (
            <span className="process-rail-preview" data-testid="process-rail-preview">
              {latestPreview}
            </span>
          )}
        </span>
        {expanded ? (
          <ChevronDown size={15} className="process-rail-chevron" aria-hidden="true" />
        ) : (
          <ChevronRight size={15} className="process-rail-chevron" aria-hidden="true" />
        )}
      </button>

      {expanded && (
        <div className="process-rail-body" data-testid="process-rail-body">
          {steps.map((step) => (
            <div className="process-step" key={step.id} data-testid="process-step">
              {(step.thinking || typeof step.thinkingTokens === 'number') && (
                <ThinkingStrip thinking={step.thinking} thinkingTokens={step.thinkingTokens} />
              )}
              {step.interimText && (
                <div className="process-step-interim" data-testid="process-step-interim">
                  <MarkdownView content={step.interimText} />
                </div>
              )}
              {step.tools && step.tools.length > 0 && (
                <div className="process-step-tools" aria-label={mt('manual.toolCalls')}>
                  {step.tools.map((tool) => (
                    <ToolCallRow
                      key={tool.id}
                      tool={tool}
                      onInspectSubagent={onInspectSubagent}
                    />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AssistantTurnView({
  turn,
  agentName,
  working,
  onInspectSubagent,
}: {
  turn: Extract<GroupedManualTurn, { kind: 'assistant_turn' }>;
  agentName: string;
  working: boolean;
  onInspectSubagent: (id: string) => void;
}) {
  const { t: mt } = useI18n();
  const formattedTime = formatTime(
    turn.message.timestamp ?? turn.message.time ?? turn.message.createdAt,
  );
  const hasProcess = turn.processSteps.length > 0;
  const hasFinalText = turn.text.trim().length > 0;

  return (
    <article
      className="message message-assistant"
      data-testid="manual-assistant-turn"
      data-turn-id={turn.anchorId}
    >
      <span className="avatar" aria-hidden="true">
        {agentName.slice(0, 1).toUpperCase()}
      </span>
      <div className="message-content" style={{ flex: 1 }}>
        <div className="message-meta">
          <strong>{agentName}</strong>
          {turn.model && (
            <span className="attachment-chip" style={{ padding: '2px 7px' }}>
              {turn.model}
            </span>
          )}
          {turn.failed && (
            <span className="tool-card-status tool-card-status--error" data-testid="turn-failed-badge">
              <AlertCircle size={12} aria-hidden="true" />
              <span>{mt('manual.failed')}</span>
            </span>
          )}
          {formattedTime && <time>{formattedTime}</time>}
        </div>

        {hasProcess && (
          <ProcessRail
            steps={turn.processSteps}
            allTools={turn.allTools}
            working={working}
            failed={Boolean(turn.failed)}
            onInspectSubagent={onInspectSubagent}
          />
        )}

        {hasFinalText ? (
          <div
            className={turn.failed ? 'message-text message-text--error' : 'message-text'}
            style={{ whiteSpace: 'normal' }}
            data-testid="turn-final-text"
          >
            <MarkdownView content={turn.text} />
          </div>
        ) : (
          working &&
          !hasProcess && (
            <div className="manual-working-pill" data-testid="manual-working-indicator">
              <Loader2 size={14} className="spin" aria-hidden="true" />
              <span>{mt('manual.working')}</span>
            </div>
          )
        )}
      </div>
    </article>
  );
}

export function ManualTimeline({
  messages,
  agentName,
  working,
  onInspectSubagent,
}: ManualTimelineProps) {
  const { t: mt } = useI18n();
  const turns = useMemo(() => groupManualMessagesIntoTurns(messages), [messages]);
  const keyMapRef = useRef<Map<string, string>>(new Map());
  const { keys, nextMap } = useMemo(
    () => resolveStableTurnKeys(turns, keyMapRef.current),
    [turns],
  );

  useEffect(() => {
    keyMapRef.current = nextMap;
  }, [nextMap]);

  const lastTurn = turns[turns.length - 1];
  const needsTrailingWorkingPlaceholder = working && (!lastTurn || lastTurn.kind !== 'assistant_turn');

  return (
    <div className="manual-timeline" data-testid="manual-timeline">
      {turns.map((turn, index) => {
        const key = keys[index];
        if (turn.kind === 'message') {
          return (
            <MessageBubble
              key={key}
              message={turn.message}
              agentName={agentName}
              onInspectSubagent={onInspectSubagent}
            />
          );
        }

        const isLastTurn = index === turns.length - 1;
        return (
          <AssistantTurnView
            key={key}
            turn={turn}
            agentName={agentName}
            working={working && isLastTurn && !turn.failed}
            onInspectSubagent={onInspectSubagent}
          />
        );
      })}

      {needsTrailingWorkingPlaceholder && (
        <article
          className="message message-assistant message-working-placeholder"
          data-testid="manual-working-indicator"
        >
          <span className="avatar" aria-hidden="true">
            {agentName.slice(0, 1).toUpperCase()}
          </span>
          <div className="message-content" style={{ flex: 1 }}>
            <div className="message-meta">
              <strong>{agentName}</strong>
            </div>
            <div className="manual-working-pill">
              <Loader2 size={14} className="spin" aria-hidden="true" />
              <span>{mt('manual.working')}</span>
            </div>
          </div>
        </article>
      )}
    </div>
  );
}

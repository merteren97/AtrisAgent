import { useState } from 'react';
import {
  AlertCircle,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Eye,
  Loader2,
  Paperclip,
  Wrench,
} from 'lucide-react';
import {
  parsePromptAttachments,
  stripAnsi,
  type MobileMessage,
  type MobileToolItem,
} from '@atris-agent-code/remote';
import { useI18n } from '../i18n';
import { MarkdownView } from './MarkdownView';

export interface RichToolSubagent {
  conversationId?: string;
  role?: string;
  typeName?: string;
  model?: string;
  runtimeType?: string;
  modelId?: string;
  modelDisplayName?: string;
  origin?: string;
  authority?: string;
  modelSource?: string;
}

export type RichToolItem = MobileToolItem & {
  title?: string;
  detail?: string;
  output?: string;
  subagent?: string | RichToolSubagent;
};

export type RichMessage = Omit<MobileMessage, 'tools'> & {
  time?: string;
  timestamp?: string;
  model?: string;
  thinking?: string;
  thinkingTokens?: number;
  toolName?: string;
  failed?: boolean;
  tools?: RichToolItem[];
};

export interface MessageBubbleProps {
  message: RichMessage;
  agentName?: string;
  onInspectSubagent?: (subagentId: string) => void;
  onLocalFileLink?: (path: string) => void;
}

export function getSubagentId(subagent?: string | RichToolSubagent): string | undefined {
  if (!subagent) return undefined;
  if (typeof subagent === 'string') {
    const trimmed = subagent.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const id = subagent.conversationId?.trim();
  return id && id.length > 0 ? id : undefined;
}

export function getSubagentLabel(subagent?: string | RichToolSubagent): string | undefined {
  if (!subagent || typeof subagent === 'string') return undefined;
  const label = subagent.role?.trim() || subagent.typeName?.trim() || subagent.modelDisplayName?.trim();
  return label && label.length > 0 ? label : undefined;
}

export function formatTime(raw?: string): string | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return raw;
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(parsed));
  } catch {
    return raw;
  }
}

export function ToolStatusBadge({ status }: { status: MobileToolItem['status'] }) {
  const { t: mt } = useI18n();
  const label =
    status === 'running'
      ? mt('manual.working')
      : status === 'completed'
        ? mt('manual.completed')
        : status === 'error'
          ? mt('manual.failed')
          : mt('manual.pending');

  const icon =
    status === 'running' ? (
      <Loader2 size={12} className="spin" aria-hidden="true" />
    ) : status === 'completed' ? (
      <CheckCircle2 size={12} aria-hidden="true" />
    ) : status === 'error' ? (
      <AlertCircle size={12} aria-hidden="true" />
    ) : (
      <Clock size={12} aria-hidden="true" />
    );

  return (
    <span className={`tool-card-status tool-card-status--${status}`} data-status={status}>
      {icon}
      <span>{label}</span>
    </span>
  );
}

export function ToolCallRow({
  tool,
  onInspectSubagent,
}: {
  tool: RichToolItem;
  onInspectSubagent?: (subagentId: string) => void;
}) {
  const { t: mt } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const cleanDetail = tool.detail ? stripAnsi(tool.detail).trim() : '';
  const cleanOutput = tool.output ? stripAnsi(tool.output).trim() : '';
  const cleanSummary = tool.summary ? stripAnsi(tool.summary).trim() : '';
  const primaryBody = cleanDetail || cleanOutput || cleanSummary;
  const secondaryOutput = cleanDetail && cleanOutput && cleanOutput !== cleanDetail ? cleanOutput : '';
  const subagentId = getSubagentId(tool.subagent);
  const subagentLabel = getSubagentLabel(tool.subagent);
  const hasExpandable = Boolean(primaryBody || secondaryOutput || subagentId);

  return (
    <div className="tool-card" data-testid="tool-card" data-tool-status={tool.status}>
      <button
        type="button"
        className="tool-card-header"
        data-testid="tool-card-toggle"
        disabled={!hasExpandable}
        aria-expanded={hasExpandable ? expanded : undefined}
        onClick={() => hasExpandable && setExpanded((prev) => !prev)}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {subagentId ? <Bot size={13} aria-hidden="true" /> : <Wrench size={13} aria-hidden="true" />}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {tool.title || cleanSummary || tool.name}
          </span>
          {subagentLabel && (
            <span className="tool-subagent-chip">{subagentLabel}</span>
          )}
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <ToolStatusBadge status={tool.status} />
          {hasExpandable &&
            (expanded ? (
              <ChevronDown size={14} aria-hidden="true" />
            ) : (
              <ChevronRight size={14} aria-hidden="true" />
            ))}
        </span>
      </button>
      {expanded && hasExpandable && (
        <div className="tool-card-body" data-testid="tool-card-body">
          {primaryBody && (
            <pre
              style={{
                margin: 0,
                fontFamily: 'var(--font-mono)',
                fontSize: 11,
                lineHeight: 1.45,
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
              }}
            >
              {primaryBody}
            </pre>
          )}
          {secondaryOutput && (
            <pre
              className="tool-card-detail-split"
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: 11,
                lineHeight: 1.45,
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
              }}
            >
              {secondaryOutput}
            </pre>
          )}
          {subagentId && onInspectSubagent && (
            <button
              type="button"
              className="account-secondary"
              data-testid="tool-inspect-subagent"
              style={{
                marginTop: primaryBody || secondaryOutput ? 10 : 0,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                minHeight: 44,
              }}
              onClick={() => onInspectSubagent(subagentId)}
            >
              <Eye size={14} aria-hidden="true" />
              <span>{mt('manual.inspect')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function ThinkingStrip({
  thinking,
  thinkingTokens,
  onLocalFileLink,
}: {
  thinking?: string;
  thinkingTokens?: number;
  onLocalFileLink?: (path: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  return (
    <div style={{ marginBottom: 10 }}>
      <button
        type="button"
        className="thinking-strip"
        style={{ width: '100%', minHeight: 44, justifyContent: 'space-between', cursor: 'pointer' }}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
          <Brain size={14} aria-hidden="true" />
          <span>{t('manual.thinking')}</span>
          {typeof thinkingTokens === 'number' && (
            <span style={{ color: 'var(--muted-fg)', fontWeight: 500 }}>
              ({thinkingTokens} tokens)
            </span>
          )}
        </span>
        {thinking ? (
          expanded ? (
            <ChevronDown size={14} aria-hidden="true" />
          ) : (
            <ChevronRight size={14} aria-hidden="true" />
          )
        ) : null}
      </button>
      {expanded && thinking && (
        <div className="tool-card-body" style={{ borderRadius: 10, border: '1px solid var(--border-hairline)' }}>
          <MarkdownView content={thinking} onLocalFileLink={onLocalFileLink} />
        </div>
      )}
    </div>
  );
}

export function MessageBubble({
  message,
  agentName = 'Assistant',
  onInspectSubagent,
  onLocalFileLink,
}: MessageBubbleProps) {
  const { t } = useI18n();
  const [legacyToolExpanded, setLegacyToolExpanded] = useState(false);

  const formattedTime = formatTime(message.timestamp ?? message.time ?? message.createdAt);

  if (message.role === 'system') {
    return (
      <div className="timeline-label" role="note" data-testid="message-system">
        <span />
        <small>{stripAnsi(message.text)}</small>
        <span />
      </div>
    );
  }

  if (message.role === 'tool') {
    const cleanText = stripAnsi(message.text).trim();
    const activityLabel = t('manual.activity');
    const firstLine = message.toolName || cleanText.split('\n')[0] || activityLabel;
    return (
      <article className="message message-tool" data-testid="message-tool">
        <span className="avatar" aria-hidden="true">
          <Wrench size={15} />
        </span>
        <div className="message-content" style={{ flex: 1 }}>
          <div className="message-meta">
            <strong>{activityLabel}</strong>
            {formattedTime && <time>{formattedTime}</time>}
          </div>
          <div className="tool-card" style={{ marginTop: 0 }}>
            <button
              type="button"
              className="tool-card-header"
              aria-expanded={legacyToolExpanded}
              onClick={() => setLegacyToolExpanded((prev) => !prev)}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {firstLine}
              </span>
              {legacyToolExpanded ? (
                <ChevronDown size={14} aria-hidden="true" />
              ) : (
                <ChevronRight size={14} aria-hidden="true" />
              )}
            </button>
            {legacyToolExpanded && (
              <div className="tool-card-body">
                <pre
                  style={{
                    margin: 0,
                    fontFamily: 'var(--font-mono)',
                    fontSize: 11,
                    lineHeight: 1.45,
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                  }}
                >
                  {cleanText}
                </pre>
              </div>
            )}
          </div>
        </div>
      </article>
    );
  }

  if (message.role === 'user') {
    const parsed =
      message.attachments && message.attachments.length > 0
        ? { text: message.text, attachments: message.attachments }
        : parsePromptAttachments(message.text);

    return (
      <article className="message message-user" data-testid="message-user">
        <div className="message-content">
          <div className="message-meta">
            {formattedTime && <time>{formattedTime}</time>}
            <strong>You</strong>
          </div>
          {parsed.attachments.length > 0 && (
            <div className="attachment-strip" aria-label={t('manual.attachments')} style={{ justifyContent: 'flex-end', marginBottom: 6, marginTop: 0 }}>
              {parsed.attachments.map((att, idx) => (
                <span className="attachment-chip" key={`${att.path}-${idx}`} title={att.path}>
                  <Paperclip size={11} aria-hidden="true" />
                  <span>{att.name}</span>
                </span>
              ))}
            </div>
          )}
          {parsed.text.trim() && <div className="message-text">{parsed.text}</div>}
        </div>
      </article>
    );
  }

  // Assistant role
  return (
    <article className="message message-assistant" data-testid="message-assistant">
      <span className="avatar" aria-hidden="true">
        {agentName.slice(0, 1).toUpperCase()}
      </span>
      <div className="message-content" style={{ flex: 1 }}>
        <div className="message-meta">
          <strong>{agentName}</strong>
          {message.model && (
            <span className="attachment-chip" style={{ padding: '2px 7px' }}>
              {message.model}
            </span>
          )}
          {message.failed && (
            <span className="tool-card-status tool-card-status--error">
              <AlertCircle size={12} aria-hidden="true" />
              <span>{t('manual.failed')}</span>
            </span>
          )}
          {formattedTime && <time>{formattedTime}</time>}
        </div>
        {(message.thinking || typeof message.thinkingTokens === 'number') && (
          <ThinkingStrip
            thinking={message.thinking}
            thinkingTokens={message.thinkingTokens}
            onLocalFileLink={onLocalFileLink}
          />
        )}
        {message.text.trim() && (
          <div
            className={message.failed ? 'message-text message-text--error' : 'message-text'}
            style={{ whiteSpace: 'normal' }}
          >
            <MarkdownView content={message.text} onLocalFileLink={onLocalFileLink} />
          </div>
        )}
        {message.tools && message.tools.length > 0 && (
          <div aria-label={t('manual.toolCalls')}>
            {message.tools.map((tool) => (
              <ToolCallRow
                key={tool.id}
                tool={tool}
                onInspectSubagent={onInspectSubagent}
              />
            ))}
          </div>
        )}
      </div>
    </article>
  );
}

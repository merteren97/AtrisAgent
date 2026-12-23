import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileDiff,
  FolderOpen,
  Layers,
  LoaderCircle,
  RefreshCw,
  Shield,
  Users,
  X,
} from 'lucide-react';
import type {
  MobileChatSnapshot,
  MobileInboxItem,
  MobileWorkerApprovalV1,
  RemoteMessageDelivery,
} from '@atris-agent-code/remote';
import { api, type Agent, type AgentControls, type Question } from '../api';
import type { ConnectionState } from '../connection-manager';
import { useI18n } from '../i18n';
import logo from '../../../desktop/public/logo.svg';
import { ChangesSheet } from './ChangesSheet';
import { ConnectionBanner } from './ConnectionBanner';
import { MarkdownPreviewSheet } from './MarkdownPreviewSheet';
import type { RichMessage } from './MessageBubble';
import { ManualTimeline } from './ManualTimeline';
import { Sheet } from './Sheet';
import { SwarmSheet } from './SwarmSheet';

export interface ChatViewProps {
  unconfirmedPrompt?: string;
  onPromptHandled?: (agentId: string) => void;
  workspaceId: string;
  agent: Agent;
  capabilities: string[];
  connectionState: ConnectionState;
  onReconnect: () => void;
  onBack: () => void;
  onOpenModels: () => void;
  onOpenControls: () => void;
  controlsOpen?: boolean;
  onAgentUpdated?: () => void;
}

const STATUS_LABEL: Record<Agent['status'], string> = {
  working: 'Working',
  waiting: 'Needs input',
  idle: 'Ready',
  offline: 'Offline',
  error: 'Needs attention',
  unknown: 'Open · status unavailable',
};

const INITIAL_LIMIT = 40;
const LOAD_MORE_STEP = 40;
const CONTEXT_LARGE_THRESHOLD = 56000;

function dotState(status: string): string {
  if (status === 'working') return 'working';
  if (status === 'waiting') return 'waiting';
  if (status === 'error') return 'error';
  return 'idle';
}

function formatCompactChars(count: number): string {
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k`;
  return String(count);
}

function InlineQuestionBar({
  agentId,
  question,
  onAnswered,
}: {
  agentId: string;
  question: Question;
  onAnswered: () => void;
}) {
  const [answers, setAnswers] = useState<string[][]>(() => question.questions.map(() => []));
  const [custom, setCustom] = useState<string[]>(() => question.questions.map(() => ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setAnswers(question.questions.map(() => []));
    setCustom(question.questions.map(() => ''));
    setError('');
  }, [question.id, question.questions]);

  const canSubmit =
    !busy &&
    !answers.some((selected, index) => selected.length === 0 && !custom[index]?.trim());

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError('');
    try {
      const payload = answers.map((selected, index) => [
        ...selected,
        ...(custom[index]?.trim() ? [custom[index].trim()] : []),
      ]);
      await api.replyQuestion(agentId, question.id, payload);
      onAnswered();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not send answer.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="inline-question-bar" onSubmit={(e) => void handleSubmit(e)}>
      {question.questions.map((item, qIndex) => (
        <div key={qIndex} style={{ display: 'grid', gap: 8 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--fg)' }}>
            {item.question}
          </div>
          {item.options.length > 0 && (
            <div className="inline-question-options">
              {item.options.map((option) => {
                const selected = answers[qIndex]?.includes(option.label) ?? false;
                return (
                  <button
                    type="button"
                    key={option.label}
                    disabled={busy}
                    className={`inline-question-opt ${selected ? 'is-selected' : ''}`}
                    onClick={() =>
                      setAnswers((prev) =>
                        prev.map((val, idx) => {
                          if (idx !== qIndex) return val;
                          if (item.multiple) {
                            return val.includes(option.label)
                              ? val.filter((l) => l !== option.label)
                              : [...val, option.label];
                          }
                          return [option.label];
                        }),
                      )
                    }
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          )}
          {(item.custom || item.options.length === 0) && (
            <input
              type="text"
              aria-label={`Answer: ${item.question}`}
              placeholder="Type your reply…"
              disabled={busy}
              value={custom[qIndex] ?? ''}
              maxLength={4000}
              style={{
                minHeight: 44,
                fontSize: 16,
                padding: '8px 12px',
                borderRadius: 10,
                border: '1px solid var(--input-border)',
                background: 'var(--bg)',
                color: 'var(--fg)',
              }}
              onChange={(e) =>
                setCustom((prev) =>
                  prev.map((val, idx) => (idx === qIndex ? e.target.value : val)),
                )
              }
            />
          )}
        </div>
      ))}
      {error && (
        <p role="alert" className="inline-error" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      <button
        type="submit"
        className="primary-button"
        disabled={!canSubmit}
        style={{ minHeight: 44 }}
      >
        {busy ? 'Sending answer…' : 'Reply to agent'}
      </button>
    </form>
  );
}

function InboxQueueBar({
  items,
  onSteer,
  onCancel,
  busyId,
}: {
  items: MobileInboxItem[];
  onSteer: (id: string) => void;
  onCancel: (id: string) => void;
  busyId: string | null;
}) {
  const { t } = useI18n();
  if (!items.length) return null;

  return (
    <div className="inbox-queue-bar" aria-label={t('manual.queue')}>
      {items.map((item) => {
        const disabled = busyId === item.id;
        return (
          <div className="inbox-queue-item" key={item.id}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <strong style={{ display: 'block', fontSize: 12, color: 'var(--fg)' }}>
                {item.title}
              </strong>
              {item.detail && (
                <span
                  style={{
                    display: 'block',
                    fontSize: 11,
                    color: 'var(--muted-fg)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {item.detail}
                </span>
              )}
            </div>
            <div className="inbox-queue-actions">
              <button
                type="button"
                className="inline-question-opt"
                disabled={disabled}
                onClick={() => onSteer(item.id)}
              >
                {t('manual.steerNow')}
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label={`${t('manual.cancel')} ${item.title}`}
                disabled={disabled}
                onClick={() => onCancel(item.id)}
              >
                <X size={16} />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function ChatView({
  unconfirmedPrompt,
  onPromptHandled,
  workspaceId,
  agent,
  capabilities,
  connectionState,
  onReconnect,
  onBack,
  onOpenModels,
  onOpenControls,
  controlsOpen = false,
  onAgentUpdated,
}: ChatViewProps) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<MobileChatSnapshot | null>(null);
  const [legacyMessages, setLegacyMessages] = useState<RichMessage[]>([]);
  const [controls, setControls] = useState<AgentControls | null>(null);
  const [limit, setLimit] = useState(INITIAL_LIMIT);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [deliveryWarning, setDeliveryWarning] = useState<{
    kind: 'unknown' | 'rejected' | 'error';
    text: string;
  } | null>(null);
  const [deliveryMode, setDeliveryMode] = useState<RemoteMessageDelivery>('auto');
  const [inboxBusyId, setInboxBusyId] = useState<string | null>(null);

  const [swarmOpen, setSwarmOpen] = useState(false);
  const [swarmWorkerId, setSwarmWorkerId] = useState<string | undefined>(undefined);
  const [swarmDockExpanded, setSwarmDockExpanded] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [previewMdPath, setPreviewMdPath] = useState<string | null>(null);
  const [workerApprovals, setWorkerApprovals] = useState<MobileWorkerApprovalV1[]>([]);
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [approvalError, setApprovalError] = useState('');

  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const followRef = useRef(true);
  const activeAgentRef = useRef(agent.id);
  activeAgentRef.current = agent.id;

  const isConnected = connectionState === 'connected';
  const draft = drafts[agent.id] ?? unconfirmedPrompt ?? '';

  const supportsSnapshot = capabilities.includes('chatSnapshot');
  const supportsWorkerApprovals = capabilities.includes('workers.approval.v1');
  const [snapshotUnsupported, setSnapshotUnsupported] = useState(false);

  const loadConversation = useCallback(async () => {
    if (!isConnected) return;
    const targetId = agent.id;
    try {
      if (supportsSnapshot && !snapshotUnsupported) {
        try {
          const snap = await api.chatSnapshot(targetId, { limit });
          if (activeAgentRef.current !== targetId) return;
          setSnapshot(snap);
        } catch (err) {
          const msg = err instanceof Error ? err.message.toLowerCase() : '';
          if (msg.includes('unsupported') || msg.includes('unknown method') || msg.includes('not found')) {
            setSnapshotUnsupported(true);
            const msgs = await api.messages(targetId);
            if (activeAgentRef.current === targetId) {
              setLegacyMessages(msgs);
            }
          } else {
            throw err;
          }
        }
      } else {
        const msgs = await api.messages(targetId);
        if (activeAgentRef.current === targetId) {
          setLegacyMessages(msgs);
        }
      }

      const [ctrl, approvalsRes] = await Promise.all([
        api.controls(targetId).catch(() => null),
        supportsWorkerApprovals
          ? api.getWorkerApprovalsV1({ workspaceId, agentId: targetId }).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (ctrl && activeAgentRef.current === targetId) {
        setControls(ctrl);
      }
      if (supportsWorkerApprovals && activeAgentRef.current === targetId) {
        setWorkerApprovals(approvalsRes?.approvals ?? []);
      }
    } catch {
      if (activeAgentRef.current === targetId) {
        setDeliveryWarning((prev) =>
          prev ?? { kind: 'error', text: 'Could not refresh this conversation.' },
        );
      }
    }
  }, [agent.id, isConnected, limit, snapshotUnsupported, supportsSnapshot, supportsWorkerApprovals, workspaceId]);

  useEffect(() => {
    setSnapshot(null);
    setLegacyMessages([]);
    setControls(null);
    setWorkerApprovals([]);
    setApprovalError('');
    setSwarmDockExpanded(false);
    setContextOpen(false);
    setPreviewMdPath(null);
    setLimit(INITIAL_LIMIT);
    setDeliveryWarning(null);
    followRef.current = true;
  }, [agent.id]);

  useEffect(() => {
    if (!isConnected) return;
    let active = true;
    let inFlight = false;
    const poll = async () => {
      if (inFlight || !active) return;
      inFlight = true;
      try {
        await loadConversation();
      } finally {
        inFlight = false;
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      if (!document.hidden) void poll();
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [isConnected, loadConversation]);

  const messages: RichMessage[] = snapshot ? snapshot.messages : legacyMessages;

  const contextStats = useMemo(() => {
    let visibleChars = 0;
    let thinkingChars = 0;
    for (const msg of messages) {
      visibleChars += msg.text?.length ?? 0;
      if (msg.thinking) {
        thinkingChars += msg.thinking.length;
      }
      if (msg.tools) {
        for (const tool of msg.tools) {
          visibleChars += tool.title?.length ?? 0;
          visibleChars += tool.summary?.length ?? 0;
          visibleChars += tool.detail?.length ?? 0;
          visibleChars += tool.output?.length ?? 0;
        }
      }
    }
    return {
      visibleChars,
      thinkingChars,
      large: visibleChars >= CONTEXT_LARGE_THRESHOLD,
    };
  }, [messages]);

  const handleWorkerApproval = async (
    approval: MobileWorkerApprovalV1,
    decision: 'approved' | 'rejected',
  ) => {
    setApprovalBusyId(approval.approvalId);
    setApprovalError('');
    try {
      await api.decideWorkerApprovalV1({
        workspaceId,
        agentId: agent.id,
        approvalId: approval.approvalId,
        decision,
        expectedBinding: {
          approvalId: approval.approvalId,
          workspaceId: approval.workspaceId,
          parentAgentId: approval.parentAgentId,
          workerId: approval.workerId,
          attemptId: approval.attemptId,
          ...(approval.providerSessionId ? { providerSessionId: approval.providerSessionId } : {}),
          ...(approval.providerApprovalId ? { providerApprovalId: approval.providerApprovalId } : {}),
          policyRevision: approval.policyRevision,
          ...(approval.operationFingerprint ? { operationFingerprint: approval.operationFingerprint } : {}),
          expiresAt: approval.expiresAt,
        },
      });
      await loadConversation();
    } catch (cause) {
      setApprovalError(cause instanceof Error ? cause.message : 'Could not submit decision.');
    } finally {
      setApprovalBusyId(null);
    }
  };

  useEffect(() => {
    if (followRef.current) {
      endRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [messages.length]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
  }, [draft]);

  const handleLoadOlder = async () => {
    if (loadingOlder) return;
    followRef.current = false;
    setLoadingOlder(true);
    setLimit((prev) => prev + LOAD_MORE_STEP);
    setLoadingOlder(false);
  };

  const isBusy = agent.status === 'working' || snapshot?.status === 'running';
  const canSendWhileBusy =
    Boolean(snapshot?.steer?.canQueue || snapshot?.steer?.canSteer) ||
    agent.runtime === 'opencode' ||
    capabilities.includes('steer');

  const showDeliveryPill =
    isBusy &&
    (snapshot?.steer?.supportsDeliveryMode ||
      (snapshot?.steer?.canQueue && snapshot?.steer?.canSteer));

  const sendDisabled =
    !draft.trim() ||
    sending ||
    !isConnected ||
    agent.status === 'offline' ||
    (isBusy && !canSendWhileBusy);

  const handleSend = async () => {
    if (sendDisabled) return;
    const submitted = draft;
    const targetId = agent.id;
    let accepted = false;
    setSending(true);
    setDeliveryWarning(null);
    try {
      const result = await api.send(
        workspaceId,
        agent,
        submitted,
        crypto.randomUUID(),
        showDeliveryPill ? deliveryMode : undefined,
      );
      if (result.status !== 'delivered') {
        setDeliveryWarning({
          kind: result.status === 'unknown' ? 'unknown' : 'rejected',
          text:
            result.status === 'unknown'
              ? 'Delivery could not be confirmed. Check before sending again.'
              : 'Desktop rejected the message. Your draft is kept.',
        });
        return;
      }
      accepted = true;
      if (unconfirmedPrompt) onPromptHandled?.(targetId);
      setDrafts((current) =>
        (current[targetId] ?? unconfirmedPrompt) === submitted ? { ...current, [targetId]: '' } : current,
      );
      followRef.current = true;
      await loadConversation();
      onAgentUpdated?.();
    } catch {
      setDeliveryWarning({
        kind: 'error',
        text: accepted
          ? 'Message delivered, but conversation history could not be refreshed.'
          : 'Delivery could not be confirmed. Your draft is kept; check before sending again.',
      });
    } finally {
      setSending(false);
    }
  };

  const handleSteerInbox = async (inboxId: string) => {
    setInboxBusyId(inboxId);
    try {
      await api.steerInbox(agent.id, inboxId);
      await loadConversation();
    } finally {
      setInboxBusyId(null);
    }
  };

  const handleCancelInbox = async (inboxId: string) => {
    setInboxBusyId(inboxId);
    try {
      await api.cancelInbox(agent.id, inboxId);
      await loadConversation();
    } finally {
      setInboxBusyId(null);
    }
  };

  const activeQuestion = controls?.questions?.[0];
  const swarmWorkers = snapshot?.swarm?.workers ?? [];
  const hasSwarm = Boolean(snapshot?.swarm?.active || swarmWorkers.length > 0);
  const managedWorkers = swarmWorkers.filter(
    (w) => (w as { origin?: string }).origin === 'managed',
  );
  const nativeWorkers = swarmWorkers.filter(
    (w) => (w as { origin?: string }).origin !== 'managed',
  );
  const activeWorkerCount = swarmWorkers.filter(
    (w) => w.status === 'working' || w.status === 'waiting',
  ).length;
  const displayStatus: Agent['status'] = isConnected ? agent.status : 'offline';

  return (
    <>
      <header className="chat-header">
        <button
          type="button"
          className="icon-button"
          aria-label="Back to workspace"
          onClick={onBack}
        >
          <ArrowLeft size={20} />
        </button>
        <span className="avatar" aria-hidden="true">
          {agent.name.slice(0, 1).toUpperCase()}
        </span>
        <div className="header-title">
          <strong>{agent.name}</strong>
          <span className={`status status-${displayStatus}`}>
            <i />
            {STATUS_LABEL[displayStatus]}
          </span>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label={t('manual.swarm')}
          style={{ position: 'relative' }}
          disabled={!isConnected}
          onClick={() => {
            setSwarmWorkerId(undefined);
            setSwarmOpen(true);
          }}
        >
          <Users size={18} />
          {hasSwarm && (
            <span
              aria-hidden="true"
              style={{
                position: 'absolute',
                top: 9,
                right: 9,
                width: 7,
                height: 7,
                borderRadius: '50%',
                background: 'hsl(var(--success))',
              }}
            />
          )}
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label={t('manual.changes')}
          disabled={!isConnected}
          onClick={() => setChangesOpen(true)}
        >
          <FileDiff size={18} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Refresh conversation"
          disabled={!isConnected}
          onClick={() => void loadConversation()}
        >
          <RefreshCw size={18} />
        </button>
      </header>

      {!isConnected && (
        <ConnectionBanner connectionState={connectionState} onReconnect={onReconnect} />
      )}

      <div className="chat-context">
        <span className="chat-context-pill">
          <FolderOpen size={13} aria-hidden="true" />
          <span>{agent.runtime}</span>
        </span>
        <span className="chat-context-pill">{agent.model}</span>
      </div>

      <section
        className="chat-scroll"
        aria-label="Conversation"
        onScroll={(event) => {
          const el = event.currentTarget;
          followRef.current = el.scrollHeight - el.clientHeight - el.scrollTop < 100;
        }}
      >
        {snapshot?.truncated && (
          <button
            type="button"
            className="load-older-btn"
            disabled={loadingOlder}
            onClick={() => void handleLoadOlder()}
          >
            <ChevronUp size={15} aria-hidden="true" />
            <span>{t('manual.loadOlder')}</span>
          </button>
        )}

        <div className="conversation-intro">
          <div className="intro-icon">
            <img src={logo} alt="AtrisAgent logo" />
          </div>
          <strong>{isConnected ? `Connected to ${agent.name}` : 'Desktop disconnected'}</strong>
          <p>The conversation runs on your desktop.</p>
        </div>

        <ManualTimeline
          messages={messages}
          agentName={agent.name}
          working={isBusy}
          onInspectSubagent={id => {
            setSwarmWorkerId(id);
            setSwarmOpen(true);
          }}
          onLocalFileLink={path => setPreviewMdPath(path)}
        />
        <div ref={endRef} />
      </section>

      {workerApprovals.length > 0 && (
        <div className="worker-approval-bar" aria-label={t('manual.workerApproval')}>
          {workerApprovals.map((approval) => {
            const busy = approvalBusyId === approval.approvalId;
            return (
              <div className="worker-approval-item" key={approval.approvalId}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <strong style={{ display: 'block', fontSize: 12, color: 'var(--fg)' }}>
                    {t('manual.workerApproval')} · {approval.workerName}
                    {approval.runtimeType ? ` (${approval.runtimeType})` : ''}
                  </strong>
                  <span style={{ display: 'block', fontSize: 11, color: 'var(--muted-fg)' }}>
                    {approval.summary}
                  </span>
                </div>
                <div className="worker-approval-actions">
                  <button
                    type="button"
                    className="worker-approval-approve"
                    disabled={busy}
                    onClick={() => void handleWorkerApproval(approval, 'approved')}
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    className="worker-approval-reject"
                    disabled={busy}
                    onClick={() => void handleWorkerApproval(approval, 'rejected')}
                  >
                    Reject
                  </button>
                </div>
              </div>
            );
          })}
          {approvalError && (
            <p role="alert" className="inline-error" style={{ margin: 0 }}>
              {approvalError}
            </p>
          )}
        </div>
      )}

      {activeQuestion && !controlsOpen && (
        <InlineQuestionBar
          agentId={agent.id}
          question={activeQuestion}
          onAnswered={() => void loadConversation()}
        />
      )}

      {snapshot?.inbox && snapshot.inbox.length > 0 && (
        <InboxQueueBar
          items={snapshot.inbox}
          busyId={inboxBusyId}
          onSteer={(id) => void handleSteerInbox(id)}
          onCancel={(id) => void handleCancelInbox(id)}
        />
      )}

      {(messages.length > 0 || hasSwarm) && (
        <div className="mobile-dock-bar">
          {swarmDockExpanded && hasSwarm && (
            <div className="swarm-inline-panel">
              <div className="swarm-inline-header">
                <span className="swarm-inline-title">
                  {swarmWorkers.length} {t('manual.workers')}
                  {activeWorkerCount > 0 ? ` · ${activeWorkerCount} ${t('manual.active')}` : ''}
                </span>
                <button
                  type="button"
                  className="swarm-roster-link"
                  style={{ minHeight: 36 }}
                  onClick={() => {
                    setSwarmWorkerId(undefined);
                    setSwarmOpen(true);
                  }}
                >
                  <span>{t('manual.roster')}</span>
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              </div>
              {managedWorkers.length > 0 && (
                <div className="swarm-inline-group">
                  <span className="swarm-section-label">{t('manual.crossCli')}</span>
                  <div className="swarm-chip-row">
                    {managedWorkers.map((w) => (
                      <button
                        type="button"
                        key={w.id}
                        className="swarm-chip badge-cross-cli"
                        onClick={() => {
                          setSwarmWorkerId(w.id);
                          setSwarmOpen(true);
                        }}
                      >
                        <span aria-hidden="true" className={`swarm-status-dot swarm-status-dot--${dotState(w.status)}`} />
                        <span className="swarm-chip-name">{w.name}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {nativeWorkers.length > 0 && (
                <div className="swarm-inline-group">
                  <span className="swarm-section-label">{t('manual.native')}</span>
                  <div className="swarm-chip-row">
                    {nativeWorkers.map((w) => (
                      <button
                        type="button"
                        key={w.id}
                        className="swarm-chip badge-native"
                        onClick={() => {
                          setSwarmWorkerId(w.id);
                          setSwarmOpen(true);
                        }}
                      >
                        <span aria-hidden="true" className={`swarm-status-dot swarm-status-dot--${dotState(w.status)}`} />
                        <span className="swarm-chip-name">{w.name}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="mobile-dock-row">
            <button
              type="button"
              className={`context-pill ${contextStats.large ? 'context-pill--warn' : ''}`}
              aria-label={`${t('manual.context')} ${formatCompactChars(contextStats.visibleChars)}`}
              onClick={() => setContextOpen(true)}
            >
              <Layers size={13} aria-hidden="true" />
              <span>{formatCompactChars(contextStats.visibleChars)}</span>
            </button>

            {hasSwarm && (
              <button
                type="button"
                className="swarm-inline-trigger"
                aria-expanded={swarmDockExpanded}
                onClick={() => setSwarmDockExpanded((prev) => !prev)}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span
                    aria-hidden="true"
                    className={`swarm-status-dot ${activeWorkerCount > 0 ? 'swarm-status-dot--working is-pulse' : 'swarm-status-dot--idle'}`}
                  />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {swarmWorkers.length} {t('manual.workers')}
                    {managedWorkers.length > 0 ? ` · ${managedWorkers.length} ${t('manual.crossCli')}` : ''}
                  </span>
                </span>
                {swarmDockExpanded ? (
                  <ChevronDown size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
                ) : (
                  <ChevronUp size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
                )}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="composer-wrap">
        {unconfirmedPrompt && !deliveryWarning && (
          <p role="alert" className="inline-error">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{t('manual.firstUnconfirmed')}</span>
          </p>
        )}
        {deliveryWarning && (
          <p
            role="alert"
            className="inline-error"
            style={
              deliveryWarning.kind === 'unknown'
                ? { color: 'hsl(var(--warning))' }
                : undefined
            }
          >
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{deliveryWarning.text}</span>
          </p>
        )}
        <div className="composer">
          <textarea
            ref={textareaRef}
            aria-label={`Message ${agent.name}`}
            value={draft}
            maxLength={32000}
            style={{ fontSize: 16 }}
            placeholder={t('manual.sendPlaceholder')}
            onChange={(event) => {
              const value = event.target.value;
              setDrafts(current => ({ ...current, [agent.id]: value }));
              if (unconfirmedPrompt) onPromptHandled?.(agent.id);
            }}
          />
          <div className="composer-actions">
            <button
              type="button"
              className="model-button"
              onClick={onOpenModels}
              disabled={!isConnected}
            >
              <span className="model-dot" />
              <span>{agent.model}</span>
              <small>· {agent.reasoning || 'default'}</small>
              <ChevronDown size={14} />
            </button>

            <div className="composer-right">
              {showDeliveryPill && (
                <button
                  type="button"
                  className="inline-question-opt"
                  style={{ minHeight: 44, padding: '0 10px' }}
                  aria-label={`Delivery mode: ${deliveryMode}`}
                  onClick={() =>
                    setDeliveryMode((prev) =>
                      prev === 'auto' ? 'queue' : prev === 'queue' ? 'steer' : 'auto',
                    )
                  }
                >
                  {deliveryMode === 'auto'
                    ? 'Auto'
                    : deliveryMode === 'queue'
                      ? t('manual.queue')
                      : 'Steer'}
                </button>
              )}
              <button
                type="button"
                className="icon-button"
                aria-label="Agent permissions, questions and memory"
                disabled={!isConnected}
                onClick={onOpenControls}
              >
                <Shield size={18} />
              </button>
              <button
                type="button"
                className="send-button"
                aria-label="Send message"
                disabled={sendDisabled}
                onClick={() => void handleSend()}
              >
                {sending ? (
                  <LoaderCircle className="spin" size={18} />
                ) : (
                  <ArrowUp size={20} />
                )}
              </button>
            </div>
          </div>
        </div>
        <p className="composer-hint">
          <Shield size={11} /> {t('manual.encryptedHint')}
        </p>
      </div>

      {contextOpen && (
        <Sheet
          title={t('manual.context')}
          onClose={() => setContextOpen(false)}
        >
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="memory-note" style={{ marginTop: 0, display: 'grid', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
                <span>{t('manual.loadedChars')}</span>
                <strong>{contextStats.visibleChars.toLocaleString()}</strong>
              </div>
              {contextStats.thinkingChars > 0 && (
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: 'var(--muted-fg)' }}>
                  <span>{t('manual.thoughts')}</span>
                  <span>{contextStats.thinkingChars.toLocaleString()}</span>
                </div>
              )}
            </div>
            <button
              type="button"
              className="primary-button"
              style={{ minHeight: 44 }}
              onClick={() => {
                setDrafts((current) => ({
                  ...current,
                  [agent.id]: 'Please summarize our current progress, open decisions, and the next concrete step in a short bullet list.',
                }));
                setContextOpen(false);
                textareaRef.current?.focus();
              }}
            >
              {t('manual.insertDraft')}
            </button>
          </div>
        </Sheet>
      )}

      {swarmOpen && (
        <SwarmSheet
          agentId={agent.id}
          initialWorkerId={swarmWorkerId}
          onClose={() => setSwarmOpen(false)}
          onLocalFileLink={(path) => setPreviewMdPath(path)}
        />
      )}

      {changesOpen && (
        <ChangesSheet
          agentId={agent.id}
          onClose={() => setChangesOpen(false)}
        />
      )}

      {previewMdPath && (
        <MarkdownPreviewSheet
          path={previewMdPath}
          agentId={agent.id}
          workspaceId={workspaceId}
          onClose={() => setPreviewMdPath(null)}
        />
      )}
    </>
  );
}

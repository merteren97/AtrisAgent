import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  FileText,
  History,
  LayoutGrid,
  List,
  MessageSquare,
  Play,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  Workflow,
} from 'lucide-react';
import { api } from '../api';
import type { ConnectionState } from '../connection-manager';
import { useI18n } from '../i18n';
import { ConnectionBanner } from './ConnectionBanner';
import { MarkdownPreviewSheet } from './MarkdownPreviewSheet';
import { extractHeadings, MarkdownView } from './MarkdownView';
import { PlanningBoardView } from './PlanningBoardView';
import { Sheet } from './Sheet';

export interface PlanningViewProps {
  workspaceId: string;
  plan: { id: string; title: string; status: string; updatedAt?: string; pinned?: boolean };
  capabilities: string[];
  connectionState: ConnectionState;
  onReconnect: () => void;
  onBack: () => void;
  onOpenAgent?: (agentId: string) => void;
}

type PlanTab = 'board' | 'document' | 'chat' | 'runs';

interface PlanExecutionSummary {
  executionId: string;
  target: 'manual' | 'orchestrator';
  targetId: string | null;
  createdAt: string;
  boardRevision: string | null;
  planRevision: string | null;
  sharedRevision?: number | null;
}

interface PlanFileEntry {
  path: string;
  byteSize?: number;
  mimeType?: string;
}

interface PlanChatProposal {
  id: string;
  title?: string;
  summary?: string;
  status?: 'pending' | 'applied' | 'dismissed' | string;
}

interface PlanChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content?: string;
  text?: string;
  createdAt?: string;
  partial?: boolean;
  proposals?: PlanChatProposal[];
}

interface PlanChatStateData {
  status?: string;
  streaming?: boolean;
  turnId?: string | null;
  revision?: number;
  messages: PlanChatMessage[];
  proposals: PlanChatProposal[];
  approvals: Array<{ id?: string; title?: string; description?: string }>;
  questions: Array<{ id?: string; question?: string; title?: string }>;
  queue: Array<{ id?: string; text?: string }>;
  error?: string;
  activity?: string;
}

function formatTimestamp(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function PlanningView({
  workspaceId,
  plan,
  capabilities,
  connectionState,
  onReconnect,
  onBack,
  onOpenAgent,
}: PlanningViewProps) {
  const { t, locale } = useI18n();
  const supportsBoard = capabilities.includes('planningBoard');

  const [activeTab, setActiveTab] = useState<PlanTab>(supportsBoard ? 'board' : 'document');
  const [loadingBoard, setLoadingBoard] = useState(false);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [board, setBoard] = useState<any>(null);
  const [revision, setRevision] = useState<string>('');
  const [outline, setOutline] = useState<any>(null);
  const [executions, setExecutions] = useState<PlanExecutionSummary[]>([]);
  const [files, setFiles] = useState<PlanFileEntry[]>([]);
  const [planUpdatedSinceLastRun, setPlanUpdatedSinceLastRun] = useState(false);

  // Document state
  const [selectedDocPath, setSelectedDocPath] = useState<string>('plan.md');
  const [docContent, setDocContent] = useState<string>('');
  const [docHasMore, setDocHasMore] = useState(false);
  const [docLoading, setDocLoading] = useState(false);
  const [docLoadingMore, setDocLoadingMore] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);
  const [tocOpen, setTocOpen] = useState(false);

  // Plan Chat state
  const [chatState, setChatState] = useState<PlanChatStateData>({
    messages: [],
    proposals: [],
    approvals: [],
    questions: [],
    queue: [],
  });
  const [chatLoading, setChatLoading] = useState(false);
  const [chatSending, setChatSending] = useState(false);
  const [applyingProposalId, setApplyingProposalId] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatDraft, setChatDraft] = useState('');
  const chatEndRef = useRef<HTMLDivElement>(null);

  // Handoff Sheet state
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffTarget, setHandoffTarget] = useState<'manual' | 'orchestrator'>('manual');
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [previewMdPath, setPreviewMdPath] = useState<string | null>(null);

  const loadBoard = useCallback(async () => {
    if (!supportsBoard) return;
    setLoadingBoard(true);
    setBoardError(null);
    try {
      const res = (await api.planBoard(workspaceId, plan.id)) as unknown as Record<string, unknown>;
      setBoard(res?.board ?? null);
      setRevision(typeof res?.revision === 'string' ? res.revision : '');
      setOutline(res?.outline ?? null);
      setExecutions(Array.isArray(res?.executions) ? (res.executions as PlanExecutionSummary[]) : []);
      setFiles(Array.isArray(res?.files) ? (res.files as PlanFileEntry[]) : []);
      setPlanUpdatedSinceLastRun(Boolean(res?.planUpdatedSinceLastRun));
    } catch (err) {
      setBoardError(err instanceof Error ? err.message : 'Failed to load planning board.');
    } finally {
      setLoadingBoard(false);
    }
  }, [supportsBoard, workspaceId, plan.id]);

  useEffect(() => {
    void loadBoard();
  }, [loadBoard]);

  const docFiles = useMemo(() => {
    const mdPaths = files
      .map((f) => f.path)
      .filter((p) => p === 'plan.md' || (p.startsWith('research/') && p.endsWith('.md')));
    if (!mdPaths.includes('plan.md')) mdPaths.unshift('plan.md');
    return Array.from(new Set(mdPaths));
  }, [files]);

  const loadDocument = useCallback(
    async (docPath: string, offset = 0, append = false) => {
      if (append) setDocLoadingMore(true);
      else setDocLoading(true);
      setDocError(null);

      try {
        if (!supportsBoard) {
          const detail = await api.planDetail(workspaceId, plan.id);
          setDocContent(detail.content ?? '');
          setDocHasMore(false);
          return;
        }

        const res = (await api.planDocument(
          workspaceId,
          plan.id,
          docPath,
          offset,
        )) as unknown as Record<string, unknown>;

        const nextChunk = typeof res?.content === 'string' ? res.content : '';
        setDocContent((prev) => (append ? `${prev}${nextChunk}` : nextChunk));
        setDocHasMore(Boolean(res?.hasMore));
      } catch (err) {
        // Fallback to planDetail if planDocument is unsupported on older desktop
        try {
          const detail = await api.planDetail(workspaceId, plan.id);
          setDocContent(detail.content ?? '');
          setDocHasMore(false);
        } catch {
          setDocError(err instanceof Error ? err.message : 'Failed to load plan document.');
        }
      } finally {
        setDocLoading(false);
        setDocLoadingMore(false);
      }
    },
    [supportsBoard, workspaceId, plan.id],
  );

  useEffect(() => {
    if (activeTab === 'document') {
      void loadDocument(selectedDocPath, 0, false);
    }
  }, [activeTab, selectedDocPath, loadDocument]);

  const tocHeadings = useMemo(() => {
    const extracted = extractHeadings(docContent);
    if (extracted.length > 0) return extracted;
    if (selectedDocPath === 'plan.md' && Array.isArray(outline?.sections)) {
      return (outline.sections as Array<{ id: string; title: string; level?: number }>).map(
        (sec) => ({
          id: sec.id,
          text: sec.title,
          level: (sec.level === 3 ? 3 : 2) as 1 | 2 | 3 | 4,
        }),
      );
    }
    return [];
  }, [docContent, selectedDocPath, outline]);

  const normalizeChatState = (raw: unknown): PlanChatStateData => {
    const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    return {
      status: typeof obj.status === 'string' ? obj.status : 'idle',
      streaming: Boolean(obj.streaming),
      turnId: typeof obj.turnId === 'string' ? obj.turnId : null,
      revision: typeof obj.revision === 'number' ? obj.revision : undefined,
      messages: Array.isArray(obj.messages) ? (obj.messages as PlanChatMessage[]) : [],
      proposals: Array.isArray(obj.proposals) ? (obj.proposals as PlanChatProposal[]) : [],
      approvals: Array.isArray(obj.approvals)
        ? (obj.approvals as Array<{ id?: string; title?: string; description?: string }>)
        : [],
      questions: Array.isArray(obj.questions)
        ? (obj.questions as Array<{ id?: string; question?: string; title?: string }>)
        : [],
      queue: Array.isArray(obj.queue) ? (obj.queue as Array<{ id?: string; text?: string }>) : [],
      error: typeof obj.error === 'string' ? obj.error : undefined,
      activity: typeof obj.activity === 'string' ? obj.activity : undefined,
    };
  };

  const loadChatState = useCallback(
    async (silent = false) => {
      if (!silent) setChatLoading(true);
      try {
        const res = await api.planChatState(workspaceId, plan.id);
        setChatState(normalizeChatState(res));
        setChatError(null);
      } catch (err) {
        if (!silent) {
          setChatError(err instanceof Error ? err.message : 'Failed to load plan chat.');
        }
      } finally {
        if (!silent) setChatLoading(false);
      }
    },
    [workspaceId, plan.id],
  );

  const isChatRunning =
    chatState.streaming === true ||
    chatState.status === 'running' ||
    chatState.status === 'streaming';

  useEffect(() => {
    if (activeTab !== 'chat') return;
    void loadChatState(false);
  }, [activeTab, loadChatState]);

  useEffect(() => {
    if (activeTab !== 'chat' || !isChatRunning) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void loadChatState(true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [activeTab, isChatRunning, loadChatState]);

  const handleSendChat = async () => {
    const text = chatDraft.trim();
    if (!text || chatSending) return;
    setChatSending(true);
    setChatError(null);
    try {
      const res = await api.planChatSend(workspaceId, plan.id, text);
      setChatDraft('');
      setChatState(normalizeChatState(res));
      setTimeout(() => chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 50);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Failed to send message.');
    } finally {
      setChatSending(false);
    }
  };

  const handleStopChat = async () => {
    try {
      const res = await api.planChatStop(workspaceId, plan.id);
      if (res && typeof res === 'object' && 'messages' in res) {
        setChatState(normalizeChatState(res));
      } else {
        await loadChatState(true);
      }
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Failed to stop generation.');
    }
  };

  const handleApplyProposal = async (proposalId: string) => {
    setApplyingProposalId(proposalId);
    setChatError(null);
    try {
      const res = await api.planChatApply(workspaceId, plan.id, undefined, proposalId);
      setChatState(normalizeChatState(res));
      void loadBoard();
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Failed to apply proposal.');
    } finally {
      setApplyingProposalId(null);
    }
  };

  const handleHandoff = async () => {
    setHandoffBusy(true);
    setHandoffError(null);
    try {
      const res = await api.planHandoff(workspaceId, plan.id, handoffTarget);
      setHandoffOpen(false);
      void loadBoard();
      const targetId =
        typeof res?.conversationId === 'string'
          ? res.conversationId
          : typeof res?.targetId === 'string'
            ? res.targetId
            : undefined;
      if (handoffTarget === 'manual' && targetId && onOpenAgent) {
        onOpenAgent(targetId);
      } else {
        setActiveTab('runs');
      }
    } catch (err) {
      setHandoffError(err instanceof Error ? err.message : 'Failed to hand off plan.');
    } finally {
      setHandoffBusy(false);
    }
  };

  const allProposals = useMemo(() => {
    const map = new Map<string, PlanChatProposal>();
    for (const p of chatState.proposals) {
      if (p?.id) map.set(p.id, p);
    }
    for (const msg of chatState.messages) {
      for (const p of msg.proposals ?? []) {
        if (p?.id) map.set(p.id, p);
      }
    }
    return Array.from(map.values());
  }, [chatState]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100dvh' }}>
      {/* Sticky Header */}
      <header className="chat-header">
        <button
          type="button"
          className="icon-button"
          aria-label={!supportsBoard ? 'Close panel' : locale === 'tr' ? 'Geri' : 'Back'}
          onClick={onBack}
        >
          <ArrowLeft size={20} />
        </button>

        <div className="header-title">
          <strong>{plan.title}</strong>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <span className={`status-badge status-badge--${plan.status === 'ready' ? 'done' : plan.status === 'in_progress' || plan.status === 'in-progress' ? 'in-progress' : 'idea'}`}>
              {plan.status === 'ready'
                ? (locale === 'tr' ? 'Hazır' : 'Ready')
                : plan.status === 'draft'
                  ? (locale === 'tr' ? 'Taslak' : 'Draft')
                  : plan.status === 'in_progress' || plan.status === 'in-progress'
                    ? t('plan.inProgress')
                    : plan.status.replace(/[_-]+/g, ' ')}
            </span>
          </div>
        </div>

        <button
          type="button"
          className="filter-chip is-active"
          style={{ minHeight: '44px', flexShrink: 0, position: 'relative' }}
          onClick={() => {
            setHandoffError(null);
            setHandoffOpen(true);
          }}
        >
          <Play size={14} />
          <span>{planUpdatedSinceLastRun ? t('plan.runUpdated') : t('plan.putToWork')}</span>
          {planUpdatedSinceLastRun && (
            <span
              aria-hidden="true"
              style={{
                width: '8px',
                height: '8px',
                borderRadius: '50%',
                background: 'hsl(var(--warning))',
              }}
            />
          )}
        </button>
      </header>

      {/* Sticky Connection Banner */}
      <ConnectionBanner connectionState={connectionState} onReconnect={onReconnect} />

      {/* Segmented Mode Switcher */}
      <div style={{ padding: '10px 16px 4px' }}>
        <div className="seg-tabs" role="tablist" aria-label="Planning mode">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'board'}
            className={`seg-tab ${activeTab === 'board' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('board')}
          >
            <LayoutGrid size={15} />
            <span>{t('plan.board')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'document'}
            className={`seg-tab ${activeTab === 'document' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('document')}
          >
            <FileText size={15} />
            <span>{t('plan.document')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'chat'}
            className={`seg-tab ${activeTab === 'chat' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('chat')}
          >
            <MessageSquare size={15} />
            <span>{t('plan.chat')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'runs'}
            className={`seg-tab ${activeTab === 'runs' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('runs')}
          >
            <History size={15} />
            <span>{t('plan.runs')}</span>
          </button>
        </div>
      </div>

      {/* Main Content */}
      <main className="page" style={{ flex: 1, paddingBottom: activeTab === 'chat' ? '12px' : '28px' }}>
        {/* BOARD TAB */}
        {activeTab === 'board' && (
          <>
            {loadingBoard && !board ? (
              <div className="empty-state">
                {locale === 'tr' ? 'Planlama panosu yükleniyor...' : 'Loading planning board...'}
              </div>
            ) : boardError && !board ? (
              <div className="empty-state" style={{ display: 'grid', gap: '10px', justifyItems: 'center' }}>
                <span style={{ color: 'hsl(var(--destructive))' }}>{boardError}</span>
                <button type="button" className="filter-chip" onClick={() => void loadBoard()}>
                  <RefreshCw size={14} />
                  <span>{locale === 'tr' ? 'Yeniden dene' : 'Retry'}</span>
                </button>
              </div>
            ) : (
              <PlanningBoardView
                workspaceId={workspaceId}
                planId={plan.id}
                board={board}
                revision={revision}
                outline={outline}
                onBoardUpdated={(nextBoard, nextRev) => {
                  setBoard(nextBoard);
                  setRevision(nextRev);
                }}
                onAskPlanChat={(promptText) => {
                  setChatDraft(promptText);
                  setActiveTab('chat');
                }}
                onRefresh={() => void loadBoard()}
              />
            )}
          </>
        )}

        {/* DOCUMENT TAB */}
        {activeTab === 'document' && (
          <div className="plan-shell">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <div className="chip-strip" style={{ flex: 1, minWidth: 0 }}>
                {docFiles.map((filePath) => (
                  <button
                    key={filePath}
                    type="button"
                    className={`filter-chip ${selectedDocPath === filePath ? 'is-active' : ''}`}
                    onClick={() => setSelectedDocPath(filePath)}
                  >
                    <FileText size={13} />
                    <span>{filePath}</span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="filter-chip"
                style={{ minHeight: '44px', flexShrink: 0 }}
                onClick={() => setTocOpen(true)}
                disabled={tocHeadings.length === 0}
              >
                <List size={15} />
                <span>{locale === 'tr' ? 'İçindekiler' : 'Contents'}</span>
              </button>
            </div>

            {docLoading ? (
              <div className="empty-state">
                {locale === 'tr' ? 'Belge yükleniyor...' : 'Loading document...'}
              </div>
            ) : docError ? (
              <div className="empty-state" style={{ color: 'hsl(var(--destructive))' }}>
                {docError}
              </div>
            ) : docContent ? (
              <div className="board-card">
                <MarkdownView
                  content={docContent}
                  onLocalFileLink={(p) => setPreviewMdPath(p)}
                />
              </div>
            ) : (
              <div className="empty-state">
                {locale === 'tr' ? 'Belge içeriği boş.' : 'Document is empty.'}
              </div>
            )}

            {docHasMore && (
              <button
                type="button"
                className="primary-button"
                disabled={docLoadingMore}
                onClick={() => void loadDocument(selectedDocPath, docContent.length, true)}
              >
                <span>
                  {docLoadingMore
                    ? locale === 'tr'
                      ? 'Yükleniyor...'
                      : 'Loading...'
                    : locale === 'tr'
                      ? 'Daha fazla yükle'
                      : 'Load more'}
                </span>
              </button>
            )}
          </div>
        )}

        {/* CHAT TAB */}
        {activeTab === 'chat' && (
          <div className="plan-shell" style={{ flex: 1 }}>
            {chatError && (
              <div className="plan-run-bar" role="alert">
                <span style={{ fontSize: '12px', color: 'hsl(var(--destructive))' }}>{chatError}</span>
              </div>
            )}

            {/* Active Approvals / Questions / Queue */}
            {(chatState.approvals.length > 0 ||
              chatState.questions.length > 0 ||
              chatState.queue.length > 0) && (
              <div className="board-card" style={{ gap: '8px' }}>
                {chatState.approvals.length > 0 && (
                  <div style={{ fontSize: '12px', fontWeight: 600, color: 'hsl(var(--warning))' }}>
                    {t('mission.approvals')}: {chatState.approvals.length}
                  </div>
                )}
                {chatState.questions.length > 0 && (
                  <div style={{ fontSize: '12px', fontWeight: 600, color: 'hsl(var(--primary))' }}>
                    {t('mission.questions')}: {chatState.questions.length}
                  </div>
                )}
                {chatState.queue.length > 0 && (
                  <div style={{ fontSize: '12px', color: 'var(--muted-fg)' }}>
                    {t('manual.queue')}: {chatState.queue.length}
                  </div>
                )}
              </div>
            )}

            {chatLoading && chatState.messages.length === 0 ? (
              <div className="empty-state">
                {locale === 'tr' ? 'Plan sohbeti yükleniyor...' : 'Loading plan chat...'}
              </div>
            ) : chatState.messages.length === 0 ? (
              <div className="empty-state">
                {locale === 'tr'
                  ? 'Planı geliştirmek veya soru sormak için mesaj gönderin.'
                  : 'Ask a question or request changes to refine this plan.'}
              </div>
            ) : (
              <div style={{ display: 'grid', gap: '10px' }}>
                {chatState.messages.map((msg) => {
                  const body = msg.content ?? msg.text ?? '';
                  const isUser = msg.role === 'user';
                  return (
                    <div
                      key={msg.id}
                      className="board-card"
                      style={{
                        background: isUser
                          ? 'color-mix(in srgb, hsl(var(--primary)) 12%, hsl(var(--card)))'
                          : 'var(--card-bg)',
                        borderColor: isUser
                          ? 'color-mix(in srgb, hsl(var(--primary)) 35%, hsl(var(--border)))'
                          : 'var(--border-hairline)',
                      }}
                    >
                      <div className="board-card-top">
                        <span className="eyebrow" style={{ fontSize: '10px' }}>
                          {isUser
                            ? locale === 'tr'
                              ? 'Siz'
                              : 'You'
                            : msg.role === 'assistant'
                              ? 'Atris'
                              : 'System'}
                        </span>
                        {msg.createdAt && (
                          <span style={{ fontSize: '11px', color: 'var(--muted-fg)' }}>
                            {formatTimestamp(msg.createdAt)}
                          </span>
                        )}
                      </div>
                      <MarkdownView
                        content={body}
                        onLocalFileLink={(p) => setPreviewMdPath(p)}
                      />
                    </div>
                  );
                })}
              </div>
            )}

            {/* Proposal Cards */}
            {allProposals.length > 0 && (
              <div style={{ display: 'grid', gap: '8px' }}>
                {allProposals.map((proposal) => {
                  const isApplied = proposal.status === 'applied';
                  const isApplying = applyingProposalId === proposal.id;
                  return (
                    <div key={proposal.id} className="plan-proposal-card">
                      <div className="board-card-top">
                        <span className="board-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <Sparkles size={14} style={{ color: 'hsl(var(--primary))' }} />
                          <span>{proposal.title || (locale === 'tr' ? 'Plan Güncellemesi' : 'Plan Update')}</span>
                        </span>
                        {proposal.status && (
                          <span className={`status-badge status-badge--${isApplied ? 'done' : 'idea'}`}>
                            {proposal.status}
                          </span>
                        )}
                      </div>
                      {proposal.summary && <p className="board-card-summary">{proposal.summary}</p>}
                      <button
                        type="button"
                        className="primary-button"
                        style={{ minHeight: '44px' }}
                        disabled={isApplied || isApplying}
                        onClick={() => void handleApplyProposal(proposal.id)}
                      >
                        <CheckCircle2 size={16} />
                        <span>
                          {isApplied
                            ? locale === 'tr'
                              ? 'Uygulandı'
                              : 'Applied'
                            : isApplying
                              ? locale === 'tr'
                                ? 'Uygulanıyor...'
                                : 'Applying...'
                              : t('plan.applyToPlan')}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div ref={chatEndRef} />
          </div>
        )}

        {/* RUNS TAB */}
        {activeTab === 'runs' && (
          <div className="plan-shell">
            {planUpdatedSinceLastRun && (
              <div className="plan-run-bar">
                <div style={{ display: 'grid', gap: '2px' }}>
                  <strong style={{ fontSize: '13px' }}>{t('plan.updatedSinceLastRun')}</strong>
                  <span style={{ fontSize: '11px', color: 'var(--muted-fg)' }}>
                    {locale === 'tr'
                      ? 'Yeni değişiklikleri çalıştırmak için planı tekrar başlatın.'
                      : 'Run the updated plan to apply recent changes.'}
                  </span>
                </div>
                <button
                  type="button"
                  className="filter-chip is-active"
                  style={{ minHeight: '44px', flexShrink: 0 }}
                  onClick={() => setHandoffOpen(true)}
                >
                  <Play size={14} />
                  <span>{t('plan.runUpdated')}</span>
                </button>
              </div>
            )}

            {executions.length === 0 ? (
              <div className="empty-state">
                {locale === 'tr'
                  ? 'Bu plan henüz çalıştırılmadı.'
                  : 'No runs yet. Tap "Put plan to work" to start.'}
              </div>
            ) : (
              executions.map((exec) => {
                const isManual = exec.target === 'manual';
                const canOpenAgent = Boolean(isManual && exec.targetId && onOpenAgent);
                return (
                  <button
                    key={exec.executionId}
                    type="button"
                    className="board-card"
                    disabled={!canOpenAgent}
                    onClick={() => {
                      if (canOpenAgent && exec.targetId) {
                        onOpenAgent?.(exec.targetId);
                      }
                    }}
                  >
                    <div className="board-card-top">
                      <span className="status-badge status-badge--in-progress">
                        {isManual ? <Bot size={12} /> : <Workflow size={12} />}
                        <span>{exec.target}</span>
                      </span>
                      <span style={{ fontSize: '11px', color: 'var(--muted-fg)' }}>
                        {formatTimestamp(exec.createdAt)}
                      </span>
                    </div>
                    <div className="board-card-meta">
                      {exec.boardRevision && (
                        <span className="mission-dep-pill">Board rev: {exec.boardRevision.slice(0, 8)}</span>
                      )}
                      {exec.planRevision && (
                        <span className="mission-dep-pill">Plan rev: {exec.planRevision.slice(0, 8)}</span>
                      )}
                      {canOpenAgent && (
                        <span style={{ color: 'hsl(var(--primary))', fontWeight: 700 }}>
                          {locale === 'tr' ? 'Ajan sohbetini aç →' : 'Open agent chat →'}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        )}
      </main>

      {/* Plan Chat Sticky Composer */}
      {activeTab === 'chat' && (
        <div
          style={{
            position: 'sticky',
            bottom: 0,
            zIndex: 6,
            padding: '10px 16px max(12px, env(safe-area-inset-bottom))',
            background: 'var(--surface-glass)',
            borderTop: '1px solid var(--border-hairline)',
            backdropFilter: 'blur(16px)',
            display: 'flex',
            alignItems: 'flex-end',
            gap: '8px',
          }}
        >
          <textarea
            rows={1}
            value={chatDraft}
            onChange={(e) => setChatDraft(e.target.value)}
            placeholder={
              locale === 'tr' ? 'Plan hakkında bir şey sorun...' : 'Ask about or refine this plan...'
            }
            style={{
              flex: 1,
              minHeight: '44px',
              maxHeight: '120px',
              padding: '10px 12px',
              borderRadius: '12px',
              border: '1px solid var(--input-border)',
              background: 'var(--card-bg)',
              color: 'var(--fg)',
              fontSize: '16px',
              resize: 'none',
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSendChat();
              }
            }}
          />
          {isChatRunning && (
            <button
              type="button"
              className="icon-button"
              style={{
                minWidth: '44px',
                minHeight: '44px',
                border: '1px solid hsl(var(--destructive))',
                color: 'hsl(var(--destructive))',
                borderRadius: '12px',
              }}
              aria-label={locale === 'tr' ? 'Durdur' : 'Stop'}
              onClick={() => void handleStopChat()}
            >
              <Square size={16} />
            </button>
          )}
          <button
            type="button"
            className="primary-button"
            style={{ width: 'auto', minWidth: '48px', minHeight: '44px', padding: '0 14px' }}
            disabled={!chatDraft.trim() || chatSending}
            aria-label={locale === 'tr' ? 'Gönder' : 'Send'}
            onClick={() => void handleSendChat()}
          >
            <Send size={16} />
          </button>
        </div>
      )}

      {/* Document TOC Sheet */}
      {tocOpen && (
        <Sheet
          title={t('plan.toc')}
          subtitle={selectedDocPath}
          size="tall"
          onClose={() => setTocOpen(false)}
        >
          <div className="plan-toc">
            {tocHeadings.map((h) => (
              <button
                key={h.id}
                type="button"
                className="plan-toc-item"
                style={{ paddingLeft: `${8 + (h.level - 1) * 14}px` }}
                onClick={() => {
                  setTocOpen(false);
                  window.setTimeout(() => {
                    document
                      .getElementById(h.id)
                      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }, 60);
                }}
              >
                {h.text}
              </button>
            ))}
          </div>
        </Sheet>
      )}

      {/* Handoff Sheet */}
      {handoffOpen && (
        <Sheet
          title={planUpdatedSinceLastRun ? t('plan.runUpdated') : t('plan.putToWork')}
          subtitle={plan.title}
          onClose={() => setHandoffOpen(false)}
          footer={
            <button
              type="button"
              className="primary-button"
              disabled={handoffBusy}
              onClick={() => void handleHandoff()}
            >
              <Play size={16} />
              <span>
                {handoffBusy
                  ? locale === 'tr'
                    ? 'Başlatılıyor...'
                    : 'Starting...'
                  : locale === 'tr'
                    ? 'Çalıştırmayı Başlat'
                    : 'Start Run'}
              </span>
            </button>
          }
        >
          <div style={{ display: 'grid', gap: '12px' }}>
            {handoffError && (
              <div style={{ fontSize: '12px', color: 'hsl(var(--destructive))' }}>
                {handoffError}
              </div>
            )}

            <button
              type="button"
              className="board-card"
              style={{
                borderColor:
                  handoffTarget === 'manual' ? 'hsl(var(--primary))' : 'var(--border-hairline)',
                background:
                  handoffTarget === 'manual'
                    ? 'color-mix(in srgb, hsl(var(--primary)) 10%, hsl(var(--card)))'
                    : 'var(--card-bg)',
              }}
              onClick={() => setHandoffTarget('manual')}
            >
              <div className="board-card-top">
                <span className="board-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
                  <Bot size={16} />
                  <span>Manual</span>
                </span>
                {handoffTarget === 'manual' && <span className="status-badge status-badge--in-progress">Selected</span>}
              </div>
              <p className="board-card-summary">
                {locale === 'tr'
                  ? 'Planı tek bir etkileşimli ajan sohbetine devreder.'
                  : 'Hand off the plan to a single interactive agent conversation.'}
              </p>
            </button>

            <button
              type="button"
              className="board-card"
              style={{
                borderColor:
                  handoffTarget === 'orchestrator' ? 'hsl(var(--primary))' : 'var(--border-hairline)',
                background:
                  handoffTarget === 'orchestrator'
                    ? 'color-mix(in srgb, hsl(var(--primary)) 10%, hsl(var(--card)))'
                    : 'var(--card-bg)',
              }}
              onClick={() => setHandoffTarget('orchestrator')}
            >
              <div className="board-card-top">
                <span className="board-card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
                  <Workflow size={16} />
                  <span>Orchestrator</span>
                </span>
                {handoffTarget === 'orchestrator' && <span className="status-badge status-badge--in-progress">Selected</span>}
              </div>
              <p className="board-card-summary">
                {locale === 'tr'
                  ? 'Planı çoklu ajan görev grafiği olarak orkestre eder.'
                  : 'Launch the plan as a multi-agent orchestrator mission.'}
              </p>
            </button>
          </div>
        </Sheet>
      )}

      {previewMdPath && (
        <MarkdownPreviewSheet
          path={previewMdPath}
          workspaceId={workspaceId}
          onClose={() => setPreviewMdPath(null)}
        />
      )}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, RefreshCw, Users } from 'lucide-react';
import type { MobileMessage, MobileSwarmWorker } from '@atris-agent-code/remote';
import { api } from '../api';
import { useI18n } from '../i18n';
import { MessageBubble } from './MessageBubble';
import { Sheet } from './Sheet';

export interface SwarmSheetProps {
  agentId: string;
  initialWorkerId?: string;
  onClose: () => void;
  onLocalFileLink?: (path: string) => void;
}

interface BoardMessage {
  id: string;
  sender: string;
  text: string;
  time?: string;
}

export interface SwarmWorkerItem extends MobileSwarmWorker {
  origin?: 'native' | 'managed';
  authority?: 'observed' | 'controlled';
  runtimeType?: string;
  accessMode?: string;
  task?: string;
  failed?: boolean;
  error?: string;
}

export interface SwarmThread {
  id: string;
  title: string;
  goal?: string;
  origin?: 'native' | 'managed';
  tasks: string[];
}

export interface SwarmGoal {
  title: string;
  line: string;
}

interface SwarmBoardWithMessages {
  title?: string;
  active: boolean;
  goal?: SwarmGoal;
  threads: SwarmThread[];
  workers: SwarmWorkerItem[];
  messages: BoardMessage[];
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
const STATUSES = ['idle', 'working', 'waiting', 'error', 'stopped'] as const;

function toWorker(raw: unknown): SwarmWorkerItem | null {
  const r = rec(raw);
  const name = str(r.name) ?? str(r.id) ?? str(r.conversationId);
  if (!name) return null;
  const id = str(r.id) ?? str(r.conversationId) ?? name;
  const status = STATUSES.find((s) => s === r.status) ?? 'idle';
  const summary = str(r.summary);
  const task = str(r.task) ?? summary;
  const originRaw = str(r.origin);
  const origin: 'native' | 'managed' | undefined =
    originRaw === 'managed' || originRaw === 'native' ? originRaw : undefined;
  const authorityRaw = str(r.authority);
  const authority: 'observed' | 'controlled' | undefined =
    authorityRaw === 'observed' || authorityRaw === 'controlled' ? authorityRaw : undefined;
  return {
    id,
    name,
    role: str(r.role),
    model: str(r.model),
    status,
    summary,
    ...(origin ? { origin } : {}),
    ...(authority ? { authority } : {}),
    ...(str(r.runtimeType) ? { runtimeType: str(r.runtimeType) } : {}),
    ...(str(r.accessMode) ? { accessMode: str(r.accessMode) } : {}),
    ...(task ? { task } : {}),
    ...(r.failed === true ? { failed: true } : {}),
    ...(str(r.error) ? { error: str(r.error) } : {}),
  };
}

function toThread(raw: unknown, idx: number): SwarmThread | null {
  const r = rec(raw);
  const id = str(r.id) ?? str(r.title) ?? `thread-${idx}`;
  const title = str(r.title) ?? id;
  const originRaw = str(r.origin);
  const origin = originRaw === 'managed' || originRaw === 'native' ? originRaw : undefined;
  const tasks = Array.isArray(r.tasks)
    ? r.tasks.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];
  return {
    id,
    title,
    ...(str(r.goal) ? { goal: str(r.goal) } : {}),
    ...(origin ? { origin } : {}),
    tasks,
  };
}

export function normalizeSwarmBoardResponse(raw: unknown): SwarmBoardWithMessages {
  const r = rec(raw);
  let source: unknown[] = [];
  if (Array.isArray(r.workers)) source = r.workers;
  else {
    if (Array.isArray(r.members)) source = source.concat(r.members);
    if (Array.isArray(r.subagents)) source = source.concat(r.subagents);
  }
  const seen = new Set<string>();
  const workers: SwarmWorkerItem[] = [];
  source.forEach((item) => {
    const w = toWorker(item);
    if (!w || seen.has(w.id)) return;
    seen.add(w.id);
    workers.push(w);
  });
  const active =
    typeof r.active === 'boolean'
      ? r.active
      : workers.some((w) => w.status === 'working' || w.status === 'waiting');

  const rawGoal = rec(r.goal);
  const goalTitle = str(rawGoal.title);
  const goalLine = str(rawGoal.line);
  const goal: SwarmGoal | undefined =
    goalTitle || goalLine ? { title: goalTitle ?? '', line: goalLine ?? '' } : undefined;

  const threads: SwarmThread[] = [];
  if (Array.isArray(r.threads)) {
    r.threads.forEach((item, i) => {
      const thread = toThread(item, i);
      if (thread) threads.push(thread);
    });
  }

  const messages: BoardMessage[] = [];
  if (Array.isArray(r.messages)) {
    r.messages.forEach((item, i) => {
      const m = rec(item);
      const text = str(m.text) ?? str(m.body) ?? '';
      const sender = str(m.sender) ?? str(m.author) ?? '';
      if (!text && !sender) return;
      const time = m.time ?? m.createdAt;
      messages.push({
        id: String(m.id ?? m.seq ?? i),
        sender,
        text,
        time: typeof time === 'string' ? time : undefined,
      });
    });
  }
  return {
    title: str(r.title),
    active,
    ...(goal ? { goal } : {}),
    threads,
    workers,
    messages,
  };
}

function workerStatusClass(status: SwarmWorkerItem['status']): string {
  if (status === 'working') return 'status-working';
  if (status === 'waiting') return 'status-waiting';
  if (status === 'error') return 'status-error';
  return 'status-idle';
}

export function SwarmSheet({
  agentId,
  initialWorkerId,
  onClose,
  onLocalFileLink,
}: SwarmSheetProps) {
  const { t } = useI18n();
  const [board, setBoard] = useState<SwarmBoardWithMessages | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<'overview' | 'board'>('overview');
  const [selectedWorker, setSelectedWorker] = useState<SwarmWorkerItem | null>(null);
  const [workerMessages, setWorkerMessages] = useState<MobileMessage[]>([]);
  const [workerLoading, setWorkerLoading] = useState(false);
  const [workerError, setWorkerError] = useState('');
  const initialApplied = useRef(false);

  const loadBoard = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await api.swarmBoard(agentId);
      const normalized = normalizeSwarmBoardResponse(data);
      setBoard(normalized);
      if (initialWorkerId && !initialApplied.current) {
        initialApplied.current = true;
        const match = normalized.workers.find((w) => w.id === initialWorkerId);
        if (match) setSelectedWorker(match);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load swarm board.');
    } finally {
      setLoading(false);
    }
  }, [agentId, initialWorkerId]);

  useEffect(() => {
    void loadBoard();
  }, [loadBoard]);

  useEffect(() => {
    if (!selectedWorker) return;
    let active = true;
    setWorkerLoading(true);
    setWorkerError('');
    void api
      .subagentMessages(agentId, selectedWorker.id)
      .then((msgs) => {
        if (active) setWorkerMessages(Array.isArray(msgs) ? msgs.filter(Boolean) : []);
      })
      .catch((cause) => {
        if (active) {
          setWorkerError(cause instanceof Error ? cause.message : 'Could not load worker messages.');
        }
      })
      .finally(() => {
        if (active) setWorkerLoading(false);
      });
    return () => {
      active = false;
    };
  }, [agentId, selectedWorker]);

  const workers = board?.workers ?? [];
  const threads = board?.threads ?? [];
  const feed = board?.messages ?? [];

  const { threadGroups, ungroupedManaged, ungroupedNative, ungroupedAll } = useMemo(() => {
    const claimedIds = new Set<string>();
    const groups = threads.map((thread) => {
      const taskSet = new Set(thread.tasks);
      const matched = workers.filter((w) => taskSet.has(w.id) || taskSet.has(w.name));
      matched.forEach((w) => claimedIds.add(w.id));
      return { thread, workers: matched };
    });
    const remaining = workers.filter((w) => !claimedIds.has(w.id));
    const managed = remaining.filter((w) => w.origin === 'managed');
    const native = remaining.filter((w) => w.origin !== 'managed');
    return {
      threadGroups: groups,
      ungroupedManaged: managed,
      ungroupedNative: native,
      ungroupedAll: remaining,
    };
  }, [threads, workers]);

  const renderWorkerRow = (worker: SwarmWorkerItem) => {
    const metaParts = [worker.runtimeType, worker.model, worker.role].filter(
      Boolean,
    );
    const taskLine = worker.task || worker.summary;

    return (
      <button
        type="button"
        key={worker.id}
        className="swarm-worker-row"
        style={{ width: '100%', textAlign: 'left', padding: '12px 14px', minHeight: 44 }}
        onClick={() => setSelectedWorker(worker)}
      >
        <div style={{ minWidth: 0, flex: 1, display: 'grid', gap: 3 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <Users size={14} aria-hidden="true" />
            <strong>{worker.name}</strong>
            {worker.origin === 'managed' && (
              <span className="badge-cross-cli">
                {t('manual.crossCli')}
              </span>
            )}
            {worker.accessMode && (
              <span className="badge-access">{worker.accessMode}</span>
            )}
          </div>
          {metaParts.length > 0 && (
            <span className="swarm-worker-meta" style={{ fontSize: 11, color: 'var(--muted-fg)' }}>
              {metaParts.join(' · ')}
            </span>
          )}
          {taskLine && (
            <span className="swarm-worker-task">{taskLine}</span>
          )}
          {(worker.failed || worker.error) && (
            <span className="swarm-worker-error" style={{ fontSize: 11, color: 'hsl(var(--destructive))' }}>
              {worker.error || t('manual.failed')}
            </span>
          )}
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <span className={`status ${workerStatusClass(worker.status)}`}>
            <i />
            {worker.status}
          </span>
          <ChevronRight size={16} aria-hidden="true" />
        </div>
      </button>
    );
  };

  return (
    <Sheet
      title={selectedWorker ? selectedWorker.name : board?.title || t('manual.swarm')}
      subtitle={
        selectedWorker
          ? [selectedWorker.runtimeType, selectedWorker.role, selectedWorker.model]
              .filter(Boolean)
              .join(' · ')
          : board
            ? `${workers.length} ${t('manual.workers')} · ${board.active ? t('manual.active') : 'Idle'}`
            : undefined
      }
      onClose={onClose}
      size="tall"
    >
      {selectedWorker ? (
        <div style={{ display: 'grid', gap: 12 }}>
          <button
            type="button"
            className="back-link"
            style={{ minHeight: 44 }}
            onClick={() => {
              setSelectedWorker(null);
              setWorkerMessages([]);
              setWorkerError('');
            }}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            <span>{t('manual.allWorkers')}</span>
          </button>
          <div className="swarm-transcript-meta" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <span className={`status ${workerStatusClass(selectedWorker.status)}`}>
              <i />
              {selectedWorker.status}
            </span>
            {selectedWorker.model && <span className="chat-context-pill">{selectedWorker.model}</span>}
            {selectedWorker.origin === 'managed' && (
              <span className="badge-cross-cli">{t('manual.crossCli')}</span>
            )}
          </div>
          {workerError && (
            <p role="alert" className="sheet-error">
              {workerError}
            </p>
          )}
          {workerLoading && <p className="empty-state">Loading worker conversation…</p>}
          {!workerLoading && !workerError && workerMessages.length === 0 && (
            <p className="empty-state">No messages recorded for this worker yet.</p>
          )}
          {workerMessages.map((msg, idx) => (
            <MessageBubble
              key={msg.id ?? idx}
              message={msg}
              agentName={selectedWorker.name}
              onLocalFileLink={onLocalFileLink}
            />
          ))}
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className={`status ${board?.active ? 'status-working' : 'status-idle'}`}>
              <i />
              {board?.active ? t('manual.swarmActive') : t('manual.swarmIdle')}
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label="Refresh swarm"
              onClick={() => void loadBoard()}
            >
              <RefreshCw size={16} className={loading ? 'spin' : undefined} />
            </button>
          </div>

          <div className="segmented" role="tablist" aria-label={t('manual.swarm')}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'overview'}
              className={`segment ${tab === 'overview' ? 'is-active' : ''}`}
              onClick={() => setTab('overview')}
            >
              {t('manual.overview')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'board'}
              className={`segment ${tab === 'board' ? 'is-active' : ''}`}
              onClick={() => setTab('board')}
            >
              {t('manual.boardFeed')} ({feed.length})
            </button>
          </div>

          {error && (
            <p role="alert" className="sheet-error">
              {error}
            </p>
          )}

          {loading && !board && <p className="empty-state">Loading swarm board…</p>}

          {board && tab === 'overview' && (
            <div style={{ display: 'grid', gap: 14 }}>
              {board.goal && (board.goal.title || board.goal.line) && (
                <div className="memory-note" style={{ marginTop: 0 }}>
                  {board.goal.title && <strong>{board.goal.title}</strong>}
                  {board.goal.line && (
                    <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--muted-fg)' }}>
                      {board.goal.line}
                    </p>
                  )}
                </div>
              )}

              {threadGroups.length > 0 && (
                <section style={{ display: 'grid', gap: 10 }}>
                  <div className="section-heading" style={{ marginTop: 2 }}>
                    <h2>
                      {t('manual.workstreams')} <span>{threadGroups.length}</span>
                    </h2>
                  </div>
                  {threadGroups.map(({ thread, workers: threadWorkers }) => (
                    <div
                      key={thread.id}
                      className={`swarm-workstream-card ${thread.origin === 'managed' ? 'swarm-workstream-card--cross-cli' : ''}`}
                    >
                      <div className="swarm-workstream-header">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong>{thread.title}</strong>
                          {thread.origin === 'managed' && (
                            <span className="badge-cross-cli">
                              {t('manual.crossCli')}
                            </span>
                          )}
                        </div>
                        {thread.goal && (
                          <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--muted-fg)' }}>
                            {thread.goal}
                          </p>
                        )}
                      </div>
                      {threadWorkers.length > 0 && (
                        <div className="workspace-items">
                          {threadWorkers.map(renderWorkerRow)}
                        </div>
                      )}
                    </div>
                  ))}
                </section>
              )}

              {ungroupedManaged.length > 0 && ungroupedNative.length > 0 ? (
                <>
                  <section>
                    <div className="section-heading" style={{ marginTop: 4 }}>
                      <h2>
                        {t('manual.crossCli')} <span>{ungroupedManaged.length}</span>
                      </h2>
                    </div>
                    <div className="workspace-items">{ungroupedManaged.map(renderWorkerRow)}</div>
                  </section>
                  <section>
                    <div className="section-heading" style={{ marginTop: 4 }}>
                      <h2>
                        {t('manual.native')} <span>{ungroupedNative.length}</span>
                      </h2>
                    </div>
                    <div className="workspace-items">{ungroupedNative.map(renderWorkerRow)}</div>
                  </section>
                </>
              ) : (
                (ungroupedAll.length > 0 || threadGroups.length === 0) && (
                  <section>
                    <div className="section-heading" style={{ marginTop: 4 }}>
                      <h2>
                        {t('manual.workers')} <span>{ungroupedAll.length}</span>
                      </h2>
                    </div>
                    {ungroupedAll.length === 0 ? (
                      <p className="empty-state">No workers in this swarm.</p>
                    ) : (
                      <div className="workspace-items">{ungroupedAll.map(renderWorkerRow)}</div>
                    )}
                  </section>
                )
              )}
            </div>
          )}

          {board && tab === 'board' && (
            <section>
              {feed.length === 0 ? (
                <p className="empty-state">No board messages yet.</p>
              ) : (
                <div style={{ display: 'grid', gap: 8 }}>
                  {feed.map((item, idx) => (
                    <article className="memory-note" key={`${item.id}-${idx}`} style={{ marginTop: 0 }}>
                      {item.sender && <strong>{item.sender}</strong>}
                      {item.text && (
                        <p style={{ margin: '4px 0 0', fontSize: 12, whiteSpace: 'pre-wrap' }}>
                          {item.text}
                        </p>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </Sheet>
  );
}

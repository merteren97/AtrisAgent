import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, ChevronRight, RefreshCw, Users } from 'lucide-react';
import type { MobileMessage, MobileSwarmSummary, MobileSwarmWorker } from '@atris-agent-code/remote';
import { api } from '../api';
import { useI18n } from '../i18n';
import { MessageBubble } from './MessageBubble';
import { Sheet } from './Sheet';

export interface SwarmSheetProps {
  agentId: string;
  initialWorkerId?: string;
  onClose: () => void;
}

type SwarmBoardWithMessages = MobileSwarmSummary & {
  messages?: Array<{ id?: string; sender?: string; text?: string; time?: string }>;
};

export function SwarmSheet({ agentId, initialWorkerId, onClose }: SwarmSheetProps) {
  const { t } = useI18n();
  const [board, setBoard] = useState<SwarmBoardWithMessages | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedWorker, setSelectedWorker] = useState<MobileSwarmWorker | null>(null);
  const [workerMessages, setWorkerMessages] = useState<MobileMessage[]>([]);
  const [workerLoading, setWorkerLoading] = useState(false);
  const [workerError, setWorkerError] = useState('');

  const loadBoard = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await api.swarmBoard(agentId);
      setBoard(data as SwarmBoardWithMessages);
      if (initialWorkerId && !selectedWorker) {
        const match = data.workers.find((w) => w.id === initialWorkerId);
        if (match) {
          setSelectedWorker(match);
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load swarm board.');
    } finally {
      setLoading(false);
    }
  }, [agentId, initialWorkerId, selectedWorker]);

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
        if (active) setWorkerMessages(msgs);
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

  return (
    <Sheet
      title={selectedWorker ? selectedWorker.name : board?.title || t('manual.swarm')}
      subtitle={
        selectedWorker
          ? [selectedWorker.role, selectedWorker.model].filter(Boolean).join(' · ')
          : board
            ? `${board.workers.length} workers · ${board.active ? 'Active' : 'Idle'}`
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
            onClick={() => {
              setSelectedWorker(null);
              setWorkerMessages([]);
              setWorkerError('');
            }}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            <span>All workers</span>
          </button>
          {workerError && (
            <p role="alert" className="sheet-error">
              {workerError}
            </p>
          )}
          {workerLoading && <p className="empty-state">Loading worker conversation…</p>}
          {!workerLoading && !workerError && workerMessages.length === 0 && (
            <p className="empty-state">No messages recorded for this worker yet.</p>
          )}
          {workerMessages.map((msg) => (
            <MessageBubble key={msg.id} message={msg} agentName={selectedWorker.name} />
          ))}
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className={`status ${board?.active ? 'status-working' : 'status-idle'}`}>
              <i />
              {board?.active ? 'Swarm active' : 'Swarm idle'}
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

          {error && (
            <p role="alert" className="sheet-error">
              {error}
            </p>
          )}

          {loading && !board && <p className="empty-state">Loading swarm board…</p>}

          {board && (
            <>
              <section>
                <div className="section-heading" style={{ marginTop: 4 }}>
                  <h2>
                    Workers <span>{board.workers.length}</span>
                  </h2>
                </div>
                {board.workers.length === 0 ? (
                  <p className="empty-state">No workers in this swarm.</p>
                ) : (
                  <div className="workspace-items">
                    {board.workers.map((worker) => (
                      <button
                        type="button"
                        key={worker.id}
                        className="workspace-item"
                        style={{ width: '100%', textAlign: 'left', padding: '12px 14px' }}
                        onClick={() => setSelectedWorker(worker)}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <Users size={14} aria-hidden="true" />
                            <strong>{worker.name}</strong>
                          </div>
                          <span style={{ display: 'block', marginTop: 3 }}>
                            {[worker.model, worker.role, worker.summary].filter(Boolean).join(' · ') || worker.status}
                          </span>
                        </div>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                          <span className={`status status-${worker.status === 'working' ? 'working' : worker.status === 'waiting' ? 'waiting' : worker.status === 'error' ? 'error' : 'idle'}`}>
                            <i />
                            {worker.status}
                          </span>
                          <ChevronRight size={16} aria-hidden="true" />
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </section>

              {board.messages && board.messages.length > 0 && (
                <section>
                  <div className="section-heading" style={{ marginTop: 8 }}>
                    <h2>
                      Board feed <span>{board.messages.length}</span>
                    </h2>
                  </div>
                  <div style={{ display: 'grid', gap: 8 }}>
                    {board.messages.map((item, idx) => (
                      <article className="memory-note" key={item.id ?? idx} style={{ marginTop: 0 }}>
                        {item.sender && <strong>{item.sender}</strong>}
                        {item.text && <p style={{ margin: '4px 0 0', fontSize: 12 }}>{item.text}</p>}
                      </article>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      )}
    </Sheet>
  );
}

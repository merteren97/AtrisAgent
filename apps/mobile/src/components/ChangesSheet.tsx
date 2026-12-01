import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, ChevronRight, FileDiff, RefreshCw, RotateCcw } from 'lucide-react';
import type { MobileChangeDiff, MobileChangeFile, MobileChangesSummary } from '@atris-agent-code/remote';
import { api } from '../api';
import { useI18n } from '../i18n';
import { Sheet } from './Sheet';

export interface ChangesSheetProps {
  agentId: string;
  onClose: () => void;
}

function DiffLines({ diff }: { diff: string }) {
  const lines = diff.split('\n');
  return (
    <div className="diff-file-card">
      <div className="diff-lines">
        {lines.map((line, idx) => {
          const cls = line.startsWith('@@')
            ? 'diff-line--hunk'
            : line.startsWith('+') && !line.startsWith('+++')
              ? 'diff-line--add'
              : line.startsWith('-') && !line.startsWith('---')
                ? 'diff-line--del'
                : 'diff-line--ctx';
          return (
            <div key={idx} className={cls}>
              {line || ' '}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ChangesSheet({ agentId, onClose }: ChangesSheetProps) {
  const { t } = useI18n();
  const [summary, setSummary] = useState<MobileChangesSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedFile, setSelectedFile] = useState<MobileChangeFile | null>(null);
  const [diff, setDiff] = useState<MobileChangeDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);

  const loadSummary = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await api.changesSummary(agentId);
      setSummary(data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load workspace changes.');
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const openFile = async (file: MobileChangeFile) => {
    setSelectedFile(file);
    setConfirmUndo(false);
    setDiff(null);
    setDiffLoading(true);
    setError('');
    try {
      const result = await api.changeFileDiff(agentId, file.path);
      setDiff(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load file diff.');
    } finally {
      setDiffLoading(false);
    }
  };

  const handleUndo = async () => {
    if (!selectedFile || undoBusy) return;
    setUndoBusy(true);
    setError('');
    try {
      await api.resolveChange(agentId, selectedFile.path, 'undo');
      setSelectedFile(null);
      setDiff(null);
      setConfirmUndo(false);
      await loadSummary();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not undo change.');
    } finally {
      setUndoBusy(false);
    }
  };

  return (
    <Sheet
      title={selectedFile ? selectedFile.path.split('/').pop() || selectedFile.path : t('manual.changes')}
      subtitle={selectedFile ? selectedFile.path : summary?.branch ? `Branch: ${summary.branch}` : undefined}
      onClose={onClose}
      size="tall"
    >
      {error && (
        <p role="alert" className="sheet-error">
          {error}
        </p>
      )}

      {selectedFile ? (
        <div style={{ display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <button
              type="button"
              className="back-link"
              onClick={() => {
                setSelectedFile(null);
                setDiff(null);
                setConfirmUndo(false);
              }}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              <span>All changes</span>
            </button>

            {!confirmUndo ? (
              <button
                type="button"
                className="account-secondary"
                style={{ width: 'auto', marginTop: 0, padding: '0 14px', display: 'inline-flex', alignItems: 'center', gap: 6 }}
                onClick={() => setConfirmUndo(true)}
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>{t('manual.undo')}</span>
              </button>
            ) : (
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="account-secondary"
                  style={{ width: 'auto', marginTop: 0, padding: '0 12px' }}
                  disabled={undoBusy}
                  onClick={() => setConfirmUndo(false)}
                >
                  {t('manual.cancel')}
                </button>
                <button
                  type="button"
                  className="primary-button"
                  style={{ width: 'auto', padding: '0 14px', background: 'hsl(var(--destructive))', color: 'hsl(var(--destructive-foreground))' }}
                  disabled={undoBusy}
                  onClick={() => void handleUndo()}
                >
                  {undoBusy ? 'Undoing…' : `Confirm ${t('manual.undo')}`}
                </button>
              </div>
            )}
          </div>

          {diffLoading && <p className="empty-state">Loading diff…</p>}
          {!diffLoading && diff?.binary && <p className="empty-state">Binary file diff cannot be previewed.</p>}
          {!diffLoading && diff && !diff.binary && <DiffLines diff={diff.diff} />}
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="subtle-label">
              {summary ? `${summary.files.length} changed files` : ''}
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label="Refresh changes"
              onClick={() => void loadSummary()}
            >
              <RefreshCw size={16} className={loading ? 'spin' : undefined} />
            </button>
          </div>

          {loading && !summary && <p className="empty-state">Loading changes…</p>}
          {!loading && summary && summary.files.length === 0 && (
            <p className="empty-state">Working tree is clean.</p>
          )}

          {summary && summary.files.length > 0 && (
            <div className="workspace-items">
              {summary.files.map((file) => (
                <button
                  type="button"
                  key={file.path}
                  className="workspace-item"
                  style={{ width: '100%', textAlign: 'left', padding: '12px 14px' }}
                  onClick={() => void openFile(file)}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <FileDiff size={14} aria-hidden="true" />
                      <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {file.path}
                      </strong>
                    </div>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 3 }}>
                      <span>{file.status}</span>
                      {typeof file.additions === 'number' && (
                        <span style={{ color: 'hsl(var(--success))' }}>+{file.additions}</span>
                      )}
                      {typeof file.deletions === 'number' && (
                        <span style={{ color: 'hsl(var(--destructive))' }}>-{file.deletions}</span>
                      )}
                    </span>
                  </div>
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}

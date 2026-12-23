import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, ArrowLeft, FileText, Loader2 } from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { MarkdownView } from './MarkdownView';
import { Sheet } from './Sheet';

export interface MarkdownPreviewSheetProps {
  path: string;
  agentId?: string;
  workspaceId?: string;
  onClose: () => void;
}

interface PreviewDoc {
  title: string;
  path: string;
  content: string;
  truncated?: boolean;
}

function getFileName(rawPath: string): string {
  const parts = rawPath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || rawPath;
}

export function MarkdownPreviewSheet({
  path,
  agentId,
  workspaceId,
  onClose,
}: MarkdownPreviewSheetProps) {
  const { t } = useI18n();
  const [history, setHistory] = useState<string[]>([]);
  const [currentPath, setCurrentPath] = useState(path);
  const [doc, setDoc] = useState<PreviewDoc | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    setHistory([]);
    setCurrentPath(path);
  }, [path]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    setDoc(null);

    void api
      .markdownPreview({ path: currentPath, agentId, workspaceId })
      .then((res) => {
        if (!active) return;
        setDoc(res);
      })
      .catch((cause) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : t('manual.docError'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [agentId, currentPath, t, workspaceId]);

  const openNested = useCallback(
    (nextPath: string) => {
      if (!nextPath || nextPath === currentPath) return;
      setHistory((prev) => [...prev, currentPath]);
      setCurrentPath(nextPath);
    },
    [currentPath],
  );

  const goBack = useCallback(() => {
    setHistory((prev) => {
      if (prev.length === 0) return prev;
      const previousPath = prev[prev.length - 1];
      setCurrentPath(previousPath);
      return prev.slice(0, -1);
    });
  }, []);

  return (
    <Sheet
      title={doc?.title || getFileName(currentPath)}
      onClose={onClose}
      size="tall"
    >
      <div style={{ display: 'grid', gap: 12 }}>
        {history.length > 0 && (
          <button
            type="button"
            className="back-link"
            style={{ minHeight: 44 }}
            onClick={goBack}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            <span>{t('new.back')}</span>
          </button>
        )}

        <div className="md-preview-path-bar" title={doc?.path || currentPath}>
          <FileText size={13} aria-hidden="true" />
          <span>{doc?.path || currentPath}</span>
        </div>

        {loading && (
          <div
            className="empty-state"
            style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}
          >
            <Loader2 size={16} className="spin" aria-hidden="true" />
            <span>{t('manual.loadingDoc')}</span>
          </div>
        )}

        {!loading && error && (
          <p role="alert" className="sheet-error" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <AlertCircle size={16} aria-hidden="true" />
            <span>{error || t('manual.docError')}</span>
          </p>
        )}

        {!loading && !error && doc && (
          <>
            {doc.truncated && (
              <p className="inline-note" style={{ margin: 0, fontSize: 12, color: 'var(--muted-fg)' }}>
                {t('manual.docTruncated')}
              </p>
            )}
            <MarkdownView content={doc.content} onLocalFileLink={openNested} />
          </>
        )}
      </div>
    </Sheet>
  );
}

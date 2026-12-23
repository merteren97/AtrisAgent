import { useState } from 'react';
import type {
  ActivityToolKind,
  RuntimeType,
  WorkerAuthority,
  WorkerModelSource,
  WorkerOrigin,
} from '@atris-agent-code/domain';
import { ArrowLeft, FileText, Loader2 } from 'lucide-react';
import { MarkdownContent, normalizeFileUri } from '@/components/chat/markdown-content';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useI18n } from '@/stores/language-store';

export interface SharedToolArtifact {
  title: string;
  summary?: string;
  path?: string;
  content?: string;
  loading?: boolean;
  error?: string;
}

export interface SharedToolItem {
  id: string;
  name: string;
  summary: string;
  detail?: string;
  output?: string;
  status: 'running' | 'completed' | 'failed';
  toolKind?: ActivityToolKind;
  labelKey?: string;
  labelParams?: Record<string, string | number>;
  target?: string;
  artifact?: SharedToolArtifact;
  subagent?: {
    conversationId?: string;
    role?: string;
    typeName?: string;
    model?: string;
    runtimeType?: RuntimeType;
    modelId?: string;
    modelDisplayName?: string;
    origin?: WorkerOrigin;
    authority?: WorkerAuthority;
    modelSource?: WorkerModelSource;
  };
}

function normalizeArtifactLookupPath(raw: string): string {
  const cleaned = normalizeFileUri(raw)
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  return /^[a-zA-Z]:\//.test(cleaned) ? cleaned.toLowerCase() : cleaned;
}

export function findMatchingArtifact<T extends SharedToolItem>(
  tools: T[] | undefined,
  clickedPath: string,
): NonNullable<T['artifact']> | undefined {
  if (!tools?.length || !clickedPath.trim()) return undefined;
  const targetNorm = normalizeArtifactLookupPath(clickedPath);
  const targetBase = targetNorm.split('/').pop()?.toLowerCase() || '';
  const withArtifacts = [...tools].reverse().filter((item) => Boolean(item.artifact?.content));

  for (const item of withArtifacts) {
    const artifact = item.artifact!;
    if (artifact.path && normalizeArtifactLookupPath(artifact.path) === targetNorm) {
      return artifact as NonNullable<T['artifact']>;
    }
  }
  if (!targetBase) return undefined;
  for (const item of withArtifacts) {
    const artifact = item.artifact!;
    const artifactBase = normalizeArtifactLookupPath(artifact.path || '').split('/').pop()?.toLowerCase();
    if (artifactBase === targetBase || artifact.title.toLowerCase() === targetBase) {
      return artifact as NonNullable<T['artifact']>;
    }
  }
  return undefined;
}

export function ArtifactPreviewDialog({
  artifact,
  cwd,
  onClose,
  onLocalFileLink,
  canGoBack,
  onBack,
}: {
  artifact: SharedToolArtifact | null;
  cwd?: string;
  onClose: () => void;
  onLocalFileLink?: (path: string) => void;
  canGoBack?: boolean;
  onBack?: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open={Boolean(artifact)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="flex max-h-[85vh] w-[min(900px,calc(100vw-2rem))] max-w-none flex-col overflow-hidden sm:max-w-none">
        <DialogHeader>
          <div className="flex items-center gap-2 pr-8">
            {canGoBack && onBack && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0"
                aria-label={t('Back')}
                title={t('Back')}
                onClick={onBack}
              >
                <ArrowLeft className="h-4 w-4" />
              </Button>
            )}
            <DialogTitle className="min-w-0 truncate text-base">{artifact?.title}</DialogTitle>
          </div>
          {artifact?.path && (
            <DialogDescription className="truncate text-xs">{artifact.path}</DialogDescription>
          )}
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto pr-1 text-sm leading-relaxed">
          {artifact?.loading ? (
            <div role="status" className="flex flex-col items-center justify-center gap-2 py-10 text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin text-primary" />
              <p className="text-xs">{t('Loading document…')}</p>
            </div>
          ) : artifact?.error ? (
            <div role="alert" className="flex flex-col items-center justify-center gap-2 py-10 text-center text-muted-foreground">
              <FileText className="h-8 w-8 opacity-40" />
              <p className="text-xs text-destructive">{artifact.error}</p>
              {artifact.path && (
                <p className="max-w-full truncate font-mono text-[11px] opacity-80">{artifact.path}</p>
              )}
            </div>
          ) : artifact?.content ? (
            <MarkdownContent
              content={artifact.content}
              cwd={cwd}
              onLocalFileLink={onLocalFileLink}
            />
          ) : (
            <div className="flex flex-col items-center justify-center gap-2 py-10 text-muted-foreground">
              <FileText className="h-8 w-8 opacity-40" />
              <p className="text-xs">{t('No inline document content available.')}</p>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Convenience hook for managing artifact preview dialog state alongside a tool list.
 */
export function useArtifactPreviewState<T extends SharedToolItem>(tools?: T[]) {
  const [openArtifact, setOpenArtifact] = useState<SharedToolArtifact | null>(null);
  const handleLocalFileLink = (path: string) => {
    const match = findMatchingArtifact(tools, path);
    if (match) setOpenArtifact(match);
  };
  return { openArtifact, setOpenArtifact, handleLocalFileLink };
}

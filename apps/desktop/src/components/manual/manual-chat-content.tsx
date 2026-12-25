import { memo, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { FileText, ImageIcon, Loader2 } from 'lucide-react';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { extractChatImages, loadLocalImagePreviewBlob, normalizeImagePath } from '@/components/chat/chat-image-preview';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useI18n } from '@/stores/language-store';
import type { ManualSwarmSummary, ManualToolArtifact, ManualToolItem } from '@/stores/manual-store';
import { ArtifactPreviewDialog, findMatchingArtifact, type SharedToolArtifact } from '@/components/shared/ArtifactPreviewDialog';
import { TurnProcessView, type TurnProcessStep } from '@/components/shared/TurnProcessView';
import { isMarkdownFilePath, loadLocalMarkdownPreview, markdownPreviewTitle } from '@/lib/markdown-file-preview';

export { ArtifactPreviewDialog, findMatchingArtifact };

interface Attachment { name: string; path: string }
interface ProjectImage { name: string; path: string }

export function assistantProjectImages(text: string): ProjectImage[] {
  return extractChatImages(text);
}

function ProjectImagePreview({ image, cwd, open, onOpenChange }: { image: ProjectImage; cwd: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState(false);
  const activeWorkspace = useWorkspaceStore(s => s.workspaces.find(w => w.id === s.activeWorkspaceId));
  const effectiveCwd = cwd || activeWorkspace?.path || '';
  useEffect(() => {
    let active = true;
    let objectUrl: string | undefined;
    setUrl(undefined);
    setError(false);
    void loadLocalImagePreviewBlob({ cwd: effectiveCwd, path: image.path })
      .then(blob => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
        setError(false);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [effectiveCwd, image.path]);
  return <>
    <button type="button" onClick={() => onOpenChange(true)} aria-label={t('Review {name}', { name: image.name })} title={image.path} className="group flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card text-left transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <div className="flex h-28 w-full items-center justify-center overflow-hidden bg-muted/40">
        {url ? <img src={url} alt="" loading="lazy" className="h-full w-full object-contain transition-transform group-hover:scale-[1.03]" /> : error ? <ImageIcon className="h-6 w-6 text-muted-foreground" /> : <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />}
      </div>
      <span className="truncate px-2 py-1.5 text-xs text-foreground">{image.name}</span>
      {error && <span className="px-2 pb-1.5 text-[11px] text-muted-foreground">{t('Image unavailable')}</span>}
    </button>
    <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="w-[min(1100px,calc(100vw-2rem))] max-w-none gap-3 p-4 sm:max-w-none">
      <DialogTitle className="pr-8 text-sm">{image.name}</DialogTitle>
      {url && <img src={url} alt={image.name} className="mx-auto max-h-[calc(100vh-9rem)] max-w-full object-contain" />}
      {!url && <p role="status" className="py-12 text-center text-sm text-muted-foreground">{error ? t('Image unavailable') : t('Loading image…')}</p>}
      <p className="truncate text-xs text-muted-foreground" title={image.path}>{image.path}</p>
    </DialogContent></Dialog>
  </>;
}
export function displayManualPrompt(text: string): { text: string; attachments: Attachment[] } {
  const normalized = text.replace(/\r\n?/g, '\n');
  const marker = 'Attached files (read these local paths to inspect their contents, including images):\n';
  const offset = normalized.lastIndexOf(marker);
  if (offset < 0 || (offset > 0 && normalized.slice(offset - 2, offset) !== '\n\n')) return { text, attachments: [] };
  const lines = normalized.slice(offset + marker.length).trimEnd().split('\n');
  const attachments: Attachment[] = [];
  for (const line of lines) {
    const match = /^- ("(?:\\.|[^"\\])*"): ("(?:\\.|[^"\\])*")$/.exec(line);
    if (!match) return { text, attachments: [] };
    try {
      const name = JSON.parse(match[1]); const path = JSON.parse(match[2]);
      if (typeof name !== 'string' || typeof path !== 'string') return { text, attachments: [] };
      attachments.push({ name, path });
    } catch { return { text, attachments: [] }; }
  }
  return attachments.length ? { text: normalized.slice(0, offset).trimEnd(), attachments } : { text, attachments: [] };
}

export function SentAttachment({ attachment, agentId, cwd }: { attachment: Attachment; agentId: string; cwd?: string }) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string>();
  const [open, setOpen] = useState(false);
  const image = /\.(png|jpe?g|webp|gif)$/i.test(attachment.name);
  useEffect(() => {
    if (!image) return;
    let active = true;
    let objectUrl: string | undefined;
    setUrl(undefined);
    const applyBlob = (blob: Blob) => {
      if (!active) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    };
    void invoke<ArrayBuffer>('manual_attachment_preview', { id: agentId, path: attachment.path })
      .then(bytes => {
        const extension = attachment.name.split('.').pop()?.toLowerCase();
        const mime = extension === 'jpg' ? 'jpeg' : extension;
        applyBlob(new Blob([bytes], { type: `image/${mime}` }));
      })
      .catch(() =>
        loadLocalImagePreviewBlob({ cwd: cwd || '', path: attachment.path })
          .then(applyBlob)
          .catch(() => {}),
      );
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [agentId, attachment.path, attachment.name, cwd, image]);
  if (!url) {
    return (
      <span title={attachment.name} className="flex max-w-full items-center gap-2 rounded-lg border border-border bg-background/50 px-2 py-1 text-xs text-muted-foreground">
        {image ? <ImageIcon className="h-4 w-4 shrink-0" /> : <FileText className="h-4 w-4 shrink-0" />}
        <span className="truncate">{attachment.name}</span>
      </span>
    );
  }
  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label={t('Preview {name}', { name: attachment.name })}
      title={attachment.path}
      className="group block w-fit overflow-hidden rounded-lg border border-border bg-muted/40 transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <img src={url} alt={attachment.name} className="max-h-52 max-w-full object-contain transition-transform group-hover:scale-[1.02]" />
    </button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="w-[min(1100px,calc(100vw-2rem))] max-w-none gap-3 p-4 sm:max-w-none">
        <DialogTitle className="pr-8 text-sm">{attachment.name}</DialogTitle>
        <img src={url} alt={attachment.name} className="mx-auto max-h-[calc(100vh-9rem)] max-w-full object-contain" />
        <p className="truncate text-xs text-muted-foreground" title={attachment.path}>{attachment.path}</p>
      </DialogContent>
    </Dialog>
  </>;
}

export function AssistantTurnProcess(props: {
  settled?: boolean;
  thinking?: string;
  thinkingTokens?: number;
  tools?: ManualToolItem[];
  steps?: Array<TurnProcessStep<ManualToolArtifact>>;
  cwd?: string;
  swarm?: ManualSwarmSummary;
  onOpenSubagent?: (conversationId: string, label?: string) => void;
  openArtifact?: ManualToolArtifact | null;
  onOpenArtifact?: (artifact: ManualToolArtifact | null) => void;
}) {
  return <TurnProcessView {...props} />;
}

export const ManualChatContent = memo(function ManualChatContent({
  text,
  agentId,
  cwd,
  user,
  thinking,
  thinkingTokens,
  tools,
  processSteps,
  settled,
  allTools,
  conversationTools,
  findOlderArtifact,
  swarm,
  readOnly,
  onOpenSubagent,
}: {
  text: string;
  agentId: string;
  cwd: string;
  user: boolean;
  thinking?: string;
  thinkingTokens?: number;
  tools?: ManualToolItem[];
  settled?: boolean;
  processSteps?: Array<TurnProcessStep<ManualToolArtifact>>;
  allTools?: ManualToolItem[];
  conversationTools?: ManualToolItem[];
  findOlderArtifact?: (path: string) => Promise<ManualToolArtifact | undefined>;
  swarm?: ManualSwarmSummary;
  readOnly?: boolean;
  onOpenSubagent?: (conversationId: string, label?: string) => void;
}) {
  const { t } = useI18n();
  const activeWorkspace = useWorkspaceStore(s => s.workspaces.find(w => w.id === s.activeWorkspaceId));
  const effectiveCwd = cwd || activeWorkspace?.path || '';
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [openArtifact, setOpenArtifact] = useState<SharedToolArtifact | null>(null);
  const [artifactHistory, setArtifactHistory] = useState<SharedToolArtifact[]>([]);
  const artifactLookup = useRef(0);
  const content = user ? displayManualPrompt(text) : { text, attachments: [] };
  const images = user ? [] : assistantProjectImages(text);
  const openImage = (path: string) => {
    const clean = normalizeImagePath(path);
    const target = images.find(image => image.path === path || image.path === clean || normalizeImagePath(image.path) === clean);
    if (target) setSelectedPath(target.path);
  };
  const openPreviewArtifact = (next: SharedToolArtifact, fromDialog: boolean) => {
    if (fromDialog && openArtifact && !openArtifact.loading) {
      setArtifactHistory(prev => [...prev, openArtifact]);
    } else if (!fromDialog) {
      setArtifactHistory([]);
    }
    setOpenArtifact(next);
  };
  const fetchMarkdownPreview = (path: string, lookup: number, fromDialog: boolean) => {
    const title = markdownPreviewTitle(path);
    openPreviewArtifact({ title, path, loading: true }, fromDialog);
    void loadLocalMarkdownPreview({ cwd: effectiveCwd, path })
      .then(doc => {
        if (artifactLookup.current === lookup) {
          setOpenArtifact({ title: doc.title, path: doc.path, content: doc.content });
        }
      })
      .catch((error: unknown) => {
        if (artifactLookup.current === lookup) {
          setOpenArtifact({
            title,
            path,
            error: error instanceof Error ? error.message : t('Unable to load document.'),
          });
        }
      });
  };
  const handleFileLink = (path: string, fromDialog = false) => {
    const lookup = ++artifactLookup.current;
    const matched = findMatchingArtifact(allTools ?? tools, path) ?? findMatchingArtifact(conversationTools, path);
    if (matched) {
      openPreviewArtifact(matched, fromDialog);
      return;
    }
    if (!readOnly && findOlderArtifact) {
      void findOlderArtifact(path)
        .then(found => {
          if (artifactLookup.current !== lookup) return;
          if (found) {
            openPreviewArtifact(found, fromDialog);
          } else if (isMarkdownFilePath(path)) {
            fetchMarkdownPreview(path, lookup, fromDialog);
          }
        })
        .catch(() => {
          if (artifactLookup.current === lookup && isMarkdownFilePath(path)) {
            fetchMarkdownPreview(path, lookup, fromDialog);
          }
        });
      return;
    }
    if (isMarkdownFilePath(path)) {
      fetchMarkdownPreview(path, lookup, fromDialog);
    }
  };
  const process = !user && (
    <AssistantTurnProcess
      settled={settled}
      thinking={thinking}
      thinkingTokens={thinkingTokens}
      tools={tools}
      steps={processSteps}
      cwd={cwd}
      swarm={swarm}
      onOpenSubagent={onOpenSubagent}
      openArtifact={openArtifact?.content && openArtifact.path ? (openArtifact as ManualToolArtifact) : null}
      onOpenArtifact={artifact => {
        artifactLookup.current++;
        setArtifactHistory([]);
        setOpenArtifact(artifact);
      }}
    />
  );
  return (
    <>
      {content.text && (
        <MarkdownContent
          content={content.text}
          className="atris-chat-prose"
          cwd={cwd}
          onLocalImageLink={images.length ? openImage : undefined}
          onLocalFileLink={!user ? (path) => handleFileLink(path, false) : undefined}
        />
      )}
      {process}
      {content.attachments.length > 0 && <div aria-label={t('Sent attachments')} className="mt-2 flex flex-wrap gap-2">{content.attachments.map((attachment, index) => <SentAttachment key={`${attachment.path}:${index}`} attachment={attachment} agentId={agentId} cwd={effectiveCwd} />)}</div>}
      {images.length > 0 && <div aria-label={t('Generated image previews')} className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">{images.map(image => <ProjectImagePreview key={image.path} image={image} cwd={cwd} open={selectedPath === image.path} onOpenChange={open => setSelectedPath(open ? image.path : null)} />)}</div>}
      <ArtifactPreviewDialog
        artifact={openArtifact}
        cwd={effectiveCwd}
        canGoBack={artifactHistory.length > 0}
        onBack={() => {
          artifactLookup.current++;
          setArtifactHistory(prev => {
            if (!prev.length) return prev;
            setOpenArtifact(prev[prev.length - 1]);
            return prev.slice(0, -1);
          });
        }}
        onClose={() => { artifactLookup.current++; setArtifactHistory([]); setOpenArtifact(null); }}
        onLocalFileLink={(path) => handleFileLink(path, true)}
      />
    </>
  );
});

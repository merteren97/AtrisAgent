import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ImageIcon, Loader2, Maximize2 } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useI18n } from '@/stores/language-store';
import { apiRequest } from '@/lib/api-client';
import { isTauriRuntime } from '@/lib/secure-storage';
import { getPlanningMediaGrant, invalidatePlanningMediaGrant } from '@/lib/planning-media-cache';
import { sharedPlanningMedia } from '@/lib/planning-share-media';
import { isSharedPlanningWorkspace, usePlanningStore } from '@/stores/planning-store';

export interface ChatImageItem {
  name: string;
  path: string;
}

export function safeDecodePercentPath(value: string): string {
  if (!value.includes('%')) return value;
  return value.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

export function normalizeImagePath(raw: string): string {
  let cleaned = raw.trim().replace(/^[`'"]+|[`'"]+$/g, '');
  if (/^file:\/\//i.test(cleaned)) {
    let afterScheme = cleaned.slice(7);
    if (/^localhost\//i.test(afterScheme)) {
      afterScheme = afterScheme.slice(9);
    }
    cleaned = /^\/[a-zA-Z]:/.test(afterScheme) ? afterScheme.slice(1) : afterScheme;
  }
  // Remove wrapping quotes or backticks if any
  cleaned = cleaned.replace(/^[`'"]+|[`'"]+$/g, '');
  // Strip URL query/hash suffix and safely percent-decode on local image paths
  if (!/^https?:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/(\.(?:png|jpe?g|webp|gif))[?#].*$/i, '$1');
    cleaned = safeDecodePercentPath(cleaned);
  }
  // Unescape double backslashes in Windows paths (from JSON / logs)
  if (/^[a-zA-Z]:\\\\/.test(cleaned) || cleaned.includes('\\\\')) {
    cleaned = cleaned.replace(/\\\\/g, '\\');
  }
  return cleaned;
}

export function detectImageMime(bytes: Uint8Array, extension?: string): string {
  const isPng = bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isGif = bytes.length >= 3 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
  const isWebp =
    bytes.length >= 12
    && bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50;
  if (isPng) return 'image/png';
  if (isJpeg) return 'image/jpeg';
  if (isGif) return 'image/gif';
  if (isWebp) return 'image/webp';
  const normalizedExt = extension?.replace(/^\./, '').toLowerCase();
  if (normalizedExt === 'jpg' || normalizedExt === 'jpeg') return 'image/jpeg';
  if (normalizedExt === 'png' || normalizedExt === 'gif' || normalizedExt === 'webp') return `image/${normalizedExt}`;
  return 'image/png';
}

export async function loadLocalImagePreviewBlob(options: { cwd?: string; path: string }): Promise<Blob> {
  const normalizedPath = normalizeImagePath(options.path);
  const cwd = options.cwd || '';
  const extension = normalizedPath.split('.').pop()?.toLowerCase();

  if (isTauriRuntime()) {
    try {
      const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('manual_project_image_preview', {
        cwd,
        path: normalizedPath,
      });
      const data = raw instanceof ArrayBuffer
        ? new Uint8Array(raw)
        : raw instanceof Uint8Array
          ? raw
          : new Uint8Array(raw);
      return new Blob([data as BlobPart], { type: detectImageMime(data, extension) });
    } catch {
      // Fall back to the API gateway endpoint when native preview rejects or predates newer allowed roots.
    }
  }

  const res = await apiRequest<{ mimeType: string; dataBase64: string }>('/manual/image-preview', {
    method: 'POST',
    body: JSON.stringify({ cwd, path: normalizedPath }),
  });
  const binary = atob(res.dataBase64);
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    data[i] = binary.charCodeAt(i);
  }
  return new Blob([data], { type: res.mimeType || detectImageMime(data, extension) });
}

export function extractChatImages(text: string): ChatImageItem[] {
  if (!text) return [];
  const images: ChatImageItem[] = [];
  const seen = new Set<string>();

  // 1. Markdown link / image syntax: ![name](path) or [name](path)
  const mdMatches = text.matchAll(/!?\[([^\]\n]{0,120})\]\(([^)\n]{1,2048})\)/g);
  for (const match of mdMatches) {
    const rawPath = match[2].trim();
    if (/^https?:\/\//i.test(rawPath)) continue;
    const path = normalizeImagePath(rawPath);
    if (!/\.(?:png|jpe?g|webp|gif)$/i.test(path) || seen.has(path.toLowerCase())) continue;
    const name = match[1]?.trim() || path.split(/[\\/]/).pop() || 'Image';
    images.push({ name, path });
    seen.add(path.toLowerCase());
    if (images.length >= 12) return images;
  }

  // 2. Raw file:/// or Windows/Unix paths ending in image extensions
  const pathMatches = text.matchAll(/(?:file:\/\/\/[^\s<>"`']+\.(?:png|jpe?g|webp|gif)|\b[a-zA-Z]:[\\/][^\s<>"`']+\.(?:png|jpe?g|webp|gif)|assets[/\\][^\s<>"`']+\.(?:png|jpe?g|webp|gif))/gi);
  for (const match of pathMatches) {
    const path = normalizeImagePath(match[0]);
    if (seen.has(path.toLowerCase()) || !/\.(?:png|jpe?g|webp|gif)$/i.test(path)) continue;
    const name = path.split(/[\\/]/).pop() || 'Image';
    images.push({ name, path });
    seen.add(path.toLowerCase());
    if (images.length >= 12) return images;
  }

  return images;
}

/** Return normalized lowercase paths of images already embedded inline via Markdown `![...](path)`. */
export function extractEmbeddedMarkdownImagePaths(text: string): Set<string> {
  const embedded = new Set<string>();
  if (!text) return embedded;
  const matches = text.matchAll(/!\[[^\]\n]{0,120}\]\(([^)\n]{1,2048})\)/g);
  for (const match of matches) {
    const rawPath = match[1].trim();
    if (/^https?:\/\//i.test(rawPath)) continue;
    const path = normalizeImagePath(rawPath);
    if (/\.(?:png|jpe?g|webp|gif)$/i.test(path)) {
      embedded.add(path.toLowerCase());
      const planningPath = extractPlanningAssetPath(path);
      if (planningPath) embedded.add(planningPath.toLowerCase());
    }
  }
  return embedded;
}

export function extractPlanningAssetPath(rawPath: string): string | undefined {
  const stripped = rawPath.replace(/^(?:\.[/\\])+/, '');
  const planningAssetMatch = /(?:^|[/\\])\.atris-plans[/\\][^/\\]+[/\\](assets[/\\][^?#]+)$/i.exec(stripped);
  const candidate = planningAssetMatch
    ? planningAssetMatch[1]
    : (/^assets[/\\]/i.test(stripped) ? stripped : undefined);
  if (!candidate) return undefined;
  const slashed = candidate.replace(/\\/g, '/');
  try {
    return decodeURIComponent(slashed);
  } catch {
    return slashed;
  }
}

export function ChatImageThumbnail({
  image,
  cwd,
  workspaceId,
  planId,
  className = '',
}: {
  image: ChatImageItem;
  cwd?: string;
  workspaceId?: string;
  planId?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState(false);
  const [open, setOpen] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const retriedOnError = useRef(false);
  const sharedMediaVersion = usePlanningStore((state) =>
    planId && isSharedPlanningWorkspace(workspaceId) ? (state.sharedMediaVersion[planId] ?? 0) : 0,
  );
  const activeWorkspace = useWorkspaceStore((s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId));
  const effectiveCwd = cwd || activeWorkspace?.path || '';

  useEffect(() => { retriedOnError.current = false; }, [effectiveCwd, image.path, workspaceId, planId]);

  useEffect(() => {
    let active = true;
    let objectUrl: string | undefined;
    setError(false);

    const loadBlobFallback = () => {
      if (!effectiveCwd) {
        if (active) setError(true);
        return;
      }
      void loadLocalImagePreviewBlob({
        cwd: effectiveCwd,
        path: image.path,
      })
        .then((blob) => {
          if (!active) return;
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          objectUrl = URL.createObjectURL(blob);
          setUrl(objectUrl);
          setError(false);
        })
        .catch(() => {
          if (active) setError(true);
        });
    };

    // If it's a planning asset and planning credentials are provided, use shared planning media or media-grant cache
    const planningPath = extractPlanningAssetPath(image.path);

    if (workspaceId && planId && planningPath && isSharedPlanningWorkspace(workspaceId)) {
      if (/^assets\//i.test(planningPath)) {
        void sharedPlanningMedia(planId, planningPath)
          .then((blob) => {
            if (!active) return;
            objectUrl = URL.createObjectURL(blob);
            setUrl(objectUrl);
            setError(false);
          })
          .catch(() => {
            if (active) setError(true);
          });
      } else {
        setError(true);
      }
      return () => {
        active = false;
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      };
    }

    if (workspaceId && planId && planningPath) {
      void getPlanningMediaGrant(workspaceId, planId, planningPath, retryCount > 0)
        .then((grant) => {
          if (!active) return;
          setUrl(current => current === grant.url ? current : grant.url);
          setError(false);
        })
        .catch(() => {
          if (!active) return;
          loadBlobFallback();
        });
      return () => {
        active = false;
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      };
    }

    // Otherwise try native Tauri preview with automatic API gateway fallback
    loadBlobFallback();

    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [effectiveCwd, image.path, workspaceId, planId, retryCount, sharedMediaVersion]);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={t('Preview {name}', { name: image.name })}
        title={image.path}
        className={`group relative flex min-w-0 max-w-xs flex-col overflow-hidden rounded-xl border border-border bg-card text-left transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${className}`}
      >
        <div className="relative flex h-32 w-full items-center justify-center overflow-hidden bg-muted/30">
          {url ? (
            <>
              <img
                src={url}
                alt={image.name}
                loading="lazy"
                decoding="async"
                onError={() => {
                  const planningPath = extractPlanningAssetPath(image.path);
                  if (workspaceId && planId && planningPath && !retriedOnError.current) {
                    retriedOnError.current = true;
                    invalidatePlanningMediaGrant(workspaceId, planId, planningPath);
                    setRetryCount(c => c + 1);
                    return;
                  }
                  setUrl(undefined);
                  setError(true);
                }}
                className="h-full w-full object-contain transition-transform group-hover:scale-[1.03]"
              />
              <span className="absolute bottom-1.5 right-1.5 rounded-md bg-background/80 p-1 opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                <Maximize2 className="h-3.5 w-3.5 text-foreground" />
              </span>
            </>
          ) : error ? (
            <div className="flex flex-col items-center gap-1 p-2 text-center text-[10px] text-muted-foreground">
              <ImageIcon className="h-5 w-5" />
              <span>{t('Image unavailable')}</span>
            </div>
          ) : (
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          )}
        </div>
        <div className="flex flex-col px-2.5 py-1.5">
          <span className="truncate text-xs font-medium text-foreground">{image.name}</span>
          <span className="truncate text-[10px] text-muted-foreground">{image.path}</span>
        </div>
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[min(1100px,calc(100vw-2rem))] max-w-none gap-3 p-4 sm:max-w-none">
          <DialogTitle className="pr-8 text-sm">{image.name}</DialogTitle>
          {url && (
            <img
              src={url}
              alt={image.name}
              decoding="async"
              className="mx-auto max-h-[calc(100vh-9rem)] max-w-full object-contain"
            />
          )}
          {!url && (
            <p role="status" className="py-12 text-center text-sm text-muted-foreground">
              {error ? t('Image unavailable') : t('Loading image…')}
            </p>
          )}
          <p className="truncate text-xs text-muted-foreground select-all" title={image.path}>
            {image.path}
          </p>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function ChatImageGallery({
  images,
  cwd,
  workspaceId,
  planId,
}: {
  images: ChatImageItem[];
  cwd?: string;
  workspaceId?: string;
  planId?: string;
}) {
  const { t } = useI18n();
  if (!images.length) return null;
  return (
    <div aria-label={t('Image previews')} className="mt-3 flex flex-wrap gap-2.5">
      {images.map((img) => (
        <ChatImageThumbnail key={img.path} image={img} cwd={cwd} workspaceId={workspaceId} planId={planId} />
      ))}
    </div>
  );
}

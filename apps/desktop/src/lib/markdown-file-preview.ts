import { apiRequest } from '@/lib/api-client';

export interface MarkdownFilePreview {
  title: string;
  path: string;
  content: string;
}

const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/i;

export function normalizeMarkdownLinkPath(raw: string): string {
  let cleaned = raw.trim().replace(/^[`'"]+|[`'"]+$/g, '');
  if (/^file:\/\//i.test(cleaned)) {
    let afterScheme = cleaned.slice(7);
    if (/^localhost\//i.test(afterScheme)) afterScheme = afterScheme.slice(9);
    const stripped = /^\/[a-zA-Z]:/.test(afterScheme) ? afterScheme.slice(1) : afterScheme;
    try {
      cleaned = decodeURIComponent(stripped);
    } catch {
      cleaned = stripped;
    }
  }
  if (/^[a-zA-Z]:\\\\/.test(cleaned) || cleaned.includes('\\\\')) {
    cleaned = cleaned.replace(/\\\\/g, '\\');
  }
  return cleaned.replace(/(\.(?:md|markdown|mdx))[?#].*$/i, '$1').trim();
}

export function isMarkdownFilePath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /^(?:https?:|mailto:|javascript:|data:|blob:)/i.test(trimmed)) {
    return false;
  }
  return MARKDOWN_EXT_RE.test(normalizeMarkdownLinkPath(trimmed));
}

export function markdownPreviewTitle(rawPath: string): string {
  const clean = normalizeMarkdownLinkPath(rawPath);
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.pop() || rawPath.trim() || 'document.md';
}

export function loadLocalMarkdownPreview({
  cwd,
  path,
  signal,
}: {
  cwd?: string;
  path: string;
  signal?: AbortSignal;
}): Promise<MarkdownFilePreview> {
  return apiRequest<MarkdownFilePreview>('/manual/markdown-preview', {
    method: 'POST',
    body: JSON.stringify({ cwd: cwd || '', path: normalizeMarkdownLinkPath(path) || path }),
    signal,
  });
}

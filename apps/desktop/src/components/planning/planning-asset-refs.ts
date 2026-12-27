import type { PlanningBoard, PlanningFile } from '@/stores/planning-store';
import { flattenBoard } from './planning-board-model';
import { resolvePlanningLink } from './planning-document';

export const MAX_SHARED_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_SHARED_ATTACHMENT_COUNT = 64;
export const MAX_SHARED_TOTAL_BYTES = 32 * 1024 * 1024;

type PortableOrLocalBoard = Omit<PlanningBoard, 'planId' | 'updatedAt'> | PlanningBoard;

function stripMarkdownLinkTarget(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('<')) {
    const closeIdx = trimmed.indexOf('>');
    if (closeIdx > 1) return trimmed.slice(1, closeIdx).trim();
  }
  // Drop optional Markdown link title: path "title" or path 'title'
  const titleSplit = /^(\S+?)(?:\s+["'(].*)?$/.exec(trimmed);
  if (titleSplit && !/\s/.test(trimmed)) return trimmed;
  const quotedTitle = /^(.*?)\s+["'][^"']*["']\s*$/.exec(trimmed);
  return (quotedTitle ? quotedTitle[1] : trimmed).trim();
}

function collectMarkdownLinks(markdown: string): string[] {
  if (!markdown) return [];
  const targets: string[] = [];
  let fenced = false;
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*`{3,}/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const match of line.matchAll(/!?\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
      const target = stripMarkdownLinkTarget(match[1]);
      if (target) targets.push(target);
    }
    for (const match of line.matchAll(/<(?:img|video|audio|source)\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
      const target = (match[1] || match[2] || '').trim();
      if (target) targets.push(target);
    }
  }
  return targets;
}

export function extractMarkdownAssetPaths(documentPath: string, markdown: string): string[] {
  const seen = new Set<string>();
  const assets: string[] = [];
  for (const target of collectMarkdownLinks(markdown)) {
    const resolved = resolvePlanningLink(documentPath, target);
    if (!resolved || !resolved.startsWith('assets/')) continue;
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    assets.push(resolved);
  }
  return assets;
}

export function extractMarkdownResearchPaths(documentPath: string, markdown: string): string[] {
  const seen = new Set<string>();
  const notes: string[] = [];
  for (const target of collectMarkdownLinks(markdown)) {
    const resolved = resolvePlanningLink(documentPath, target);
    if (!resolved || !resolved.startsWith('research/') || !/\.md$/i.test(resolved)) continue;
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    notes.push(resolved);
  }
  return notes;
}

export function boardAttachments(board: PortableOrLocalBoard | null | undefined): string[] {
  if (!board) return [];
  const refs = new Set<string>();
  const addRef = (raw?: string) => {
    if (!raw) return;
    const resolved = resolvePlanningLink('plan.md', raw);
    if (resolved && resolved.startsWith('assets/')) {
      refs.add(resolved);
    } else if (raw.startsWith('assets/')) {
      refs.add(raw);
    }
  };
  addRef(board.cover);
  for (const { section, item } of flattenBoard(board.sections)) {
    addRef(section.cover);
    for (const media of item?.media ?? []) addRef(media.path);
    if (item?.compare) {
      addRef(item.compare.before);
      addRef(item.compare.after);
    }
  }
  return [...refs];
}

export function collectPlanReferencedAssets(
  board: PortableOrLocalBoard | null | undefined,
  markdown: string,
  research: Array<{ path: string; markdown: string }> = [],
): string[] {
  const refs = new Set<string>();
  for (const ref of boardAttachments(board)) refs.add(ref);
  for (const ref of extractMarkdownAssetPaths('plan.md', markdown)) refs.add(ref);
  for (const note of research) {
    for (const ref of extractMarkdownAssetPaths(note.path, note.markdown)) refs.add(ref);
  }
  return [...refs];
}

export function matchLocalAssets(requestedPaths: string[], localAssets: PlanningFile[]): PlanningFile[] {
  if (!requestedPaths.length || !localAssets.length) return [];
  const exactMap = new Map<string, PlanningFile>();
  const lowerMap = new Map<string, PlanningFile>();
  for (const file of localAssets) {
    exactMap.set(file.path, file);
    const lower = file.path.toLowerCase();
    if (!lowerMap.has(lower)) lowerMap.set(lower, file);
  }
  const matched: PlanningFile[] = [];
  const seen = new Set<string>();
  for (const req of requestedPaths) {
    const file = exactMap.get(req) ?? lowerMap.get(req.toLowerCase());
    if (!file || seen.has(file.path)) continue;
    seen.add(file.path);
    matched.push(file);
  }
  return matched;
}

export function selectAssetsWithinSharedQuota(
  candidates: PlanningFile[],
  existingRemoteAssets: PlanningFile[] = [],
): { eligible: PlanningFile[]; skippedOversize: PlanningFile[]; skippedQuota: PlanningFile[] } {
  const eligible: PlanningFile[] = [];
  const skippedOversize: PlanningFile[] = [];
  const skippedQuota: PlanningFile[] = [];
  let totalCount = existingRemoteAssets.length;
  let totalBytes = existingRemoteAssets.reduce((sum, item) => sum + item.byteSize, 0);

  for (const file of candidates) {
    if (file.byteSize > MAX_SHARED_ATTACHMENT_BYTES) {
      skippedOversize.push(file);
      continue;
    }
    if (totalCount + 1 > MAX_SHARED_ATTACHMENT_COUNT || totalBytes + file.byteSize > MAX_SHARED_TOTAL_BYTES) {
      skippedQuota.push(file);
      continue;
    }
    eligible.push(file);
    totalCount += 1;
    totalBytes += file.byteSize;
  }
  return { eligible, skippedOversize, skippedQuota };
}

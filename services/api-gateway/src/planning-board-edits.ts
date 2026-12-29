import { PlanningError, validatePlanningBoard, type PlanningBoard, type PlanningBoardItem, type PlanningBoardSection } from './planning-store';

const fields = {
  board: ['title', 'summary', 'cover', 'coverFit', 'navLabel', 'versionLabel', 'appearance'],
  section: ['title', 'kind', 'status', 'summary', 'cover', 'body', 'bodyAppend'],
  item: ['title', 'status', 'body', 'bodyAppend', 'media', 'compare', 'prompt', 'source', 'meta', 'attachments'],
} as const;
type Target = keyof typeof fields;
type Node = PlanningBoardSection | PlanningBoardItem;
export type BoardEdit =
  | { op?: 'update'; target: Target; id?: string; changes: Record<string, unknown> }
  | { op: 'add_section'; parentId?: string; index?: number; section: PlanningBoardSection }
  | { op: 'add_item'; sectionId: string; index?: number; item: PlanningBoardItem }
  | { op: 'delete'; target: 'section' | 'item'; id: string }
  | { op: 'move'; target: 'section' | 'item'; id: string; parentId?: string; sectionId?: string; index?: number };
type Scope = Map<string, Set<string>>;

const BOARD_EDIT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const MAX_BOARD_EDITS = 64;

const keyOf = (target: Target, id?: string) => target === 'board' ? target : target + ':' + id;
const invalid = (message: string): never => { throw new PlanningError(message); };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function boardNodes(board: PlanningBoard) {
  const nodes: Array<{ target: 'section' | 'item'; node: Node; parent?: string }> = [];
  const walk = (sections: PlanningBoardSection[], parent?: string) => {
    for (const section of sections) {
      nodes.push({ target: 'section', node: section, parent });
      for (const item of section.items ?? []) nodes.push({ target: 'item', node: item, parent: section.id });
      walk(section.children ?? [], section.id);
    }
  };
  walk(board.sections);
  return nodes;
}

function pick(value: object, allowed: readonly string[]) {
  const node = value as Record<string, unknown>;
  return Object.fromEntries(allowed.filter(field => node[field] !== undefined).map(field => [field, node[field]]));
}

/** Provide a bounded index, with complete fields for the nodes most relevant to the request. */
export function boardEditContext(board: PlanningBoard, text: string) {
  const query = text.toLowerCase();
  const words = new Set(query.match(/[\p{L}\p{N}_-]+/gu) ?? []);
  const focusedItem = /\(item ID: ([a-zA-Z0-9_-]+); section path: /.exec(text)?.[1];
  const focusedSection = /\bsection path: ([a-zA-Z0-9_/ -]+)\)\. Preserve other sections\./.exec(text)?.[1].split(' / ').at(-1);
  const focus = focusedItem ?? focusedSection;
  const nodes = boardNodes(board).map(entry => {
    const { node } = entry;
    const title = node.title.toLowerCase();
    const score = (node.id === focus ? 1000 : 0)
      + (words.has(node.id.toLowerCase()) ? 100 : 0)
      + (query.includes(title) ? 50 : 0)
      + (title.match(/[\p{L}\p{N}_-]+/gu)?.filter(word => word.length >= 3 && words.has(word)).length ?? 0);
    return { ...entry, score };
  }).sort((a, b) => b.score - a.score);
  const scope: Scope = new Map();
  const overview = pick(board, fields.board);
  const boardFields = new Set<string>(fields.board);
  if (bytes(overview) > 6_000) {
    delete overview.summary;
    boardFields.delete('summary');
  }
  scope.set('board', boardFields);
  const index: Array<{ target: 'section' | 'item'; id: string; title: string; parent?: string; status?: string }> = [];
  const details: Array<{ target: 'section' | 'item'; id: string; fields: Record<string, unknown>; omitted: string[] }> = [];
  let indexBudget = 16_000;
  let detailBudget = 20_000;
  for (const { target, node, parent, score } of nodes) {
    const entry = { target, id: node.id, title: node.title, parent, status: node.status };
    const size = bytes(entry) + 1;
    if (size > indexBudget) continue;
    index.push(entry);
    indexBudget -= size;
    const current = pick(node, fields[target]);
    const allowed = new Set<string>(fields[target]);
    scope.set(keyOf(target, node.id), allowed);
    // The index exposes title/status. Other existing fields require their full value in context (bodyAppend is always safe).
    const omitted = new Set(Object.keys(current).filter(field => field !== 'title' && field !== 'status'));
    if (details.length < 18) {
      const detail = { target, id: node.id, fields: {} as Record<string, unknown>, omitted: [] as string[] };
      for (const field of omitted) {
        const candidate = { ...detail.fields, [field]: current[field] };
        if (bytes(candidate) > Math.min(score >= 100 ? 15_000 : 6_000, detailBudget)) continue;
        detail.fields = candidate;
        omitted.delete(field);
      }
      detail.omitted = [...omitted];
      const detailSize = bytes(detail) + 1;
      if (detailSize <= detailBudget) {
        details.push(detail);
        detailBudget -= detailSize;
      } else {
        for (const field of Object.keys(detail.fields)) omitted.add(field);
      }
    }
    for (const field of omitted) allowed.delete(field);
  }
  return { scope, overview, index, details, indexIncomplete: index.length < nodes.length };
}

function validOptionalIndex(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 500) {
    return invalid('Board edit index must be a non-negative integer.');
  }
  return value;
}

export function parseBoardEdits(value: unknown, scope?: Scope): BoardEdit[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BOARD_EDITS) {
    return invalid(`Expected 1–${MAX_BOARD_EDITS} board edits.`);
  }
  const seenUpdates = new Set<string>();
  return value.map((raw): BoardEdit => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid('Invalid board edit entry.');
    const edit = raw as Record<string, unknown>;
    const op = edit.op === undefined ? 'update' : edit.op;
    if (op === 'add_section') {
      const parentId = edit.parentId === undefined || edit.parentId === null ? undefined : edit.parentId;
      if (parentId !== undefined && (typeof parentId !== 'string' || !BOARD_EDIT_ID.test(parentId))) {
        return invalid('Invalid parent section ID.');
      }
      const index = validOptionalIndex(edit.index);
      const section = edit.section;
      if (!section || typeof section !== 'object' || Array.isArray(section)) return invalid('add_section requires a section object.');
      const sec = section as Record<string, unknown>;
      if (typeof sec.id !== 'string' || !BOARD_EDIT_ID.test(sec.id) || typeof sec.title !== 'string' || !sec.title.trim()) {
        return invalid('add_section requires a valid section id and title.');
      }
      return {
        op: 'add_section',
        ...(parentId !== undefined ? { parentId } : {}),
        ...(index !== undefined ? { index } : {}),
        section: { ...sec, kind: sec.kind ?? 'section' } as unknown as PlanningBoardSection,
      };
    }
    if (op === 'add_item') {
      if (typeof edit.sectionId !== 'string' || !BOARD_EDIT_ID.test(edit.sectionId)) {
        return invalid('add_item requires a valid sectionId.');
      }
      const index = validOptionalIndex(edit.index);
      const item = edit.item;
      if (!item || typeof item !== 'object' || Array.isArray(item)) return invalid('add_item requires an item object.');
      const node = item as Record<string, unknown>;
      if (typeof node.id !== 'string' || !BOARD_EDIT_ID.test(node.id) || typeof node.title !== 'string' || !node.title.trim()) {
        return invalid('add_item requires a valid item id and title.');
      }
      return {
        op: 'add_item',
        sectionId: edit.sectionId,
        ...(index !== undefined ? { index } : {}),
        item: node as unknown as PlanningBoardItem,
      };
    }
    if (op === 'delete') {
      if ((edit.target !== 'section' && edit.target !== 'item') || typeof edit.id !== 'string' || !BOARD_EDIT_ID.test(edit.id)) {
        return invalid('delete requires target ("section" or "item") and a valid id.');
      }
      return { op: 'delete', target: edit.target, id: edit.id };
    }
    if (op === 'move') {
      if ((edit.target !== 'section' && edit.target !== 'item') || typeof edit.id !== 'string' || !BOARD_EDIT_ID.test(edit.id)) {
        return invalid('move requires target ("section" or "item") and a valid id.');
      }
      const parentId = edit.parentId === undefined || edit.parentId === null ? undefined : edit.parentId;
      const sectionId = edit.sectionId === undefined || edit.sectionId === null ? undefined : edit.sectionId;
      if (parentId !== undefined && (typeof parentId !== 'string' || !BOARD_EDIT_ID.test(parentId))) {
        return invalid('Invalid move parentId.');
      }
      if (sectionId !== undefined && (typeof sectionId !== 'string' || !BOARD_EDIT_ID.test(sectionId))) {
        return invalid('Invalid move sectionId.');
      }
      const index = validOptionalIndex(edit.index);
      return {
        op: 'move',
        target: edit.target,
        id: edit.id,
        ...(parentId !== undefined ? { parentId } : {}),
        ...(sectionId !== undefined ? { sectionId } : {}),
        ...(index !== undefined ? { index } : {}),
      };
    }
    if (op !== 'update') return invalid('Unknown board edit operation.');
    if (typeof edit.target !== 'string' || !Object.hasOwn(fields, edit.target)) return invalid('Unknown board edit target.');
    const target = edit.target as Target;
    const id = edit.id as string | undefined;
    const changes = edit.changes as Record<string, unknown>;
    if (target === 'board' ? id !== undefined : typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return invalid('Invalid board edit ID.');
    const key = keyOf(target, id);
    if (seenUpdates.has(key) || !changes || typeof changes !== 'object' || Array.isArray(changes)) return invalid('Invalid or duplicate board edit.');
    seenUpdates.add(key);
    const keys = Object.keys(changes);
    const allowed: readonly string[] = fields[target];
    if (!keys.length || keys.some(field => !allowed.includes(field) || (scope && field !== 'bodyAppend' && !scope.get(key)?.has(field)))) {
      return invalid('The board edit includes an unsupported or unavailable field. No updates were applied.');
    }
    if (Object.hasOwn(changes, 'bodyAppend') && typeof changes.bodyAppend !== 'string') {
      return invalid('bodyAppend must be a string.');
    }
    if (keys.some(field => changes[field] === null && (field === 'kind' || (target !== 'board' && field === 'title')))) {
      return invalid('Required board fields cannot be cleared.');
    }
    if (Object.hasOwn(changes, 'appearance') && changes.appearance !== null) {
      const appearance = changes.appearance;
      if (!appearance || typeof appearance !== 'object' || Array.isArray(appearance)
        || Object.keys(appearance).some(field => !['font', 'accent', 'density', 'navFont', 'navSize', 'navWeight'].includes(field))) {
        return invalid('Invalid board appearance edit.');
      }
    }
    return { target, ...(id === undefined ? {} : { id }), changes };
  });
}

function findSection(sections: PlanningBoardSection[], id: string): PlanningBoardSection | undefined {
  for (const section of sections) {
    if (section.id === id) return section;
    if (section.children?.length) {
      const nested = findSection(section.children, id);
      if (nested) return nested;
    }
  }
  return undefined;
}

function removeSection(sections: PlanningBoardSection[], id: string): PlanningBoardSection | undefined {
  const idx = sections.findIndex(section => section.id === id);
  if (idx >= 0) return sections.splice(idx, 1)[0];
  for (const section of sections) {
    if (section.children?.length) {
      const removed = removeSection(section.children, id);
      if (removed) return removed;
    }
  }
  return undefined;
}

function removeItem(sections: PlanningBoardSection[], id: string): { item: PlanningBoardItem; from: PlanningBoardSection } | undefined {
  for (const section of sections) {
    if (section.items?.length) {
      const idx = section.items.findIndex(item => item.id === id);
      if (idx >= 0) return { item: section.items.splice(idx, 1)[0], from: section };
    }
    if (section.children?.length) {
      const removed = removeItem(section.children, id);
      if (removed) return removed;
    }
  }
  return undefined;
}

function insertAt<T>(list: T[], entry: T, index?: number): void {
  if (index === undefined || index >= list.length) list.push(entry);
  else list.splice(Math.max(0, index), 0, entry);
}

export function applyBoardEdits(current: PlanningBoard, edits: BoardEdit[]) {
  const board = structuredClone(current);
  for (const edit of edits) {
    if (edit.op === 'add_section') {
      const container = edit.parentId
        ? (() => {
            const parent = findSection(board.sections, edit.parentId);
            if (!parent) throw new PlanningError(`Parent section "${edit.parentId}" no longer exists.`, 409, 'REVISION_CONFLICT');
            return (parent.children ??= []);
          })()
        : board.sections;
      insertAt(container, structuredClone(edit.section), edit.index);
      continue;
    }
    if (edit.op === 'add_item') {
      const section = findSection(board.sections, edit.sectionId);
      if (!section) throw new PlanningError(`Target section "${edit.sectionId}" no longer exists.`, 409, 'REVISION_CONFLICT');
      insertAt((section.items ??= []), structuredClone(edit.item), edit.index);
      continue;
    }
    if (edit.op === 'delete') {
      const removed = edit.target === 'section' ? removeSection(board.sections, edit.id) : removeItem(board.sections, edit.id);
      if (!removed) throw new PlanningError(`The board ${edit.target} "${edit.id}" no longer exists.`, 409, 'REVISION_CONFLICT');
      continue;
    }
    if (edit.op === 'move') {
      if (edit.target === 'section') {
        const section = removeSection(board.sections, edit.id);
        if (!section) throw new PlanningError(`Section "${edit.id}" no longer exists.`, 409, 'REVISION_CONFLICT');
        const container = edit.parentId
          ? (() => {
              const parent = findSection(board.sections, edit.parentId);
              if (!parent) throw new PlanningError(`Target parent section "${edit.parentId}" no longer exists.`, 409, 'REVISION_CONFLICT');
              return (parent.children ??= []);
            })()
          : board.sections;
        insertAt(container, section, edit.index);
      } else {
        const removed = removeItem(board.sections, edit.id);
        if (!removed) throw new PlanningError(`Item "${edit.id}" no longer exists.`, 409, 'REVISION_CONFLICT');
        const dest = edit.sectionId ? findSection(board.sections, edit.sectionId) : removed.from;
        if (!dest) throw new PlanningError(`Target section "${edit.sectionId}" no longer exists.`, 409, 'REVISION_CONFLICT');
        insertAt((dest.items ??= []), removed.item, edit.index);
      }
      continue;
    }
    const nodes = new Map(boardNodes(board).map(({ target, node }) => [keyOf(target, node.id), node]));
    const { target, id, changes } = edit;
    const node = target === 'board' ? board : nodes.get(keyOf(target, id));
    if (!node) throw new PlanningError('The board edit target no longer exists.', 409, 'REVISION_CONFLICT');
    const next = node as unknown as Record<string, unknown>;
    for (const [field, value] of Object.entries(changes)) {
      switch (field) {
        case 'bodyAppend':
          if (typeof value === 'string') {
            const existing = typeof next.body === 'string' ? next.body : '';
            next.body = existing ? `${existing.replace(/\s+$/, '')}\n\n${value}` : value;
          }
          break;
        case 'title':
          if (value === null) delete next.title; else next.title = value;
          break;
        case 'kind':
          if (value === null) delete next.kind; else next.kind = value;
          break;
        case 'status':
          if (value === null) delete next.status; else next.status = value;
          break;
        case 'summary':
          if (value === null) delete next.summary; else next.summary = value;
          break;
        case 'cover':
          if (value === null) delete next.cover; else next.cover = value;
          break;
        case 'coverFit':
          if (value === null) delete next.coverFit; else next.coverFit = value;
          break;
        case 'navLabel':
          if (value === null) delete next.navLabel; else next.navLabel = value;
          break;
        case 'versionLabel':
          if (value === null) delete next.versionLabel; else next.versionLabel = value;
          break;
        case 'appearance':
          if (value === null) delete next.appearance;
          else next.appearance = { font: 'sans', accent: 'default', density: 'comfortable', ...board.appearance, ...value as object };
          break;
        case 'body':
          if (value === null) delete next.body; else next.body = value;
          break;
        case 'media':
          if (value === null) delete next.media; else next.media = value;
          break;
        case 'compare':
          if (value === null) delete next.compare; else next.compare = value;
          break;
        case 'prompt':
          if (value === null) delete next.prompt; else next.prompt = value;
          break;
        case 'source':
          if (value === null) delete next.source; else next.source = value;
          break;
        case 'meta':
          if (value === null) delete next.meta; else next.meta = value;
          break;
        case 'attachments':
          if (value === null) delete next.attachments; else next.attachments = value;
          break;
        default:
          break;
      }
    }
  }
  validatePlanningBoard(board, board.planId);
  return board;
}

function boardSnapshotMap(board: PlanningBoard): Map<string, string> {
  const map = new Map<string, string>();
  map.set('board', JSON.stringify(pick(board, fields.board)));
  for (const { target, node, parent } of boardNodes(board)) {
    const allowed = target === 'section'
      ? ['title', 'kind', 'status', 'summary', 'cover', 'body']
      : ['title', 'status', 'body', 'media', 'compare', 'prompt', 'source', 'meta', 'attachments'];
    map.set(keyOf(target, node.id), JSON.stringify({ parent: parent ?? null, ...pick(node, allowed) }));
  }
  return map;
}

export interface BoardMergeConflict {
  target: 'board' | 'section' | 'item';
  id?: string;
  title?: string;
  reason: string;
}

export type ThreeWayBoardMergeResult =
  | { ok: true; board: PlanningBoard; mergedNodes: string[] }
  | { ok: false; conflicts: BoardMergeConflict[] };

/**
 * Section/item-level 3-way merge for shared board synchronization.
 * Merges disjoint local additions/updates/deletions on top of the latest remote board;
 * reports structured conflicts whenever both sides modified or deleted the same node.
 */
export function threeWayMergeBoards(
  base: PlanningBoard,
  local: PlanningBoard,
  remote: PlanningBoard,
): ThreeWayBoardMergeResult {
  const baseMap = boardSnapshotMap(base);
  const localMap = boardSnapshotMap(local);
  const remoteMap = boardSnapshotMap(remote);
  const conflicts: BoardMergeConflict[] = [];

  const localNodesByKey = new Map(boardNodes(local).map((entry) => [keyOf(entry.target, entry.node.id), entry]));
  const remoteNodesByKey = new Map(boardNodes(remote).map((entry) => [keyOf(entry.target, entry.node.id), entry]));
  const baseNodesByKey = new Map(boardNodes(base).map((entry) => [keyOf(entry.target, entry.node.id), entry]));

  const allKeys = new Set<string>([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);
  const localChangedKeys: string[] = [];

  for (const key of allKeys) {
    const b = baseMap.get(key);
    const l = localMap.get(key);
    const r = remoteMap.get(key);
    const localChanged = b !== l;
    const remoteChanged = b !== r;
    if (!localChanged) continue;
    if (l === r) continue; // Converged identically
    if (remoteChanged) {
      const target = key === 'board' ? 'board' : key.startsWith('section:') ? 'section' : 'item';
      const id = key === 'board' ? undefined : key.slice(key.indexOf(':') + 1);
      const node = localNodesByKey.get(key)?.node ?? remoteNodesByKey.get(key)?.node ?? baseNodesByKey.get(key)?.node;
      conflicts.push({
        target,
        ...(id ? { id } : {}),
        ...(node ? { title: node.title } : {}),
        reason: l === undefined
          ? 'Deleted locally while modified remotely.'
          : r === undefined
            ? 'Modified locally while deleted remotely.'
            : 'Modified both locally and remotely.',
      });
      continue;
    }
    localChangedKeys.push(key);
  }

  if (conflicts.length > 0) {
    return { ok: false, conflicts };
  }

  const merged = structuredClone(remote);
  merged.schemaVersion = 2;
  const mergedNodes: string[] = [];

  // Apply board-level metadata changes if local modified them
  if (localChangedKeys.includes('board')) {
    for (const field of fields.board) {
      const nextVal = (local as unknown as Record<string, unknown>)[field];
      if (nextVal === undefined) delete (merged as unknown as Record<string, unknown>)[field];
      else (merged as unknown as Record<string, unknown>)[field] = structuredClone(nextVal);
    }
    mergedNodes.push('board');
  }

  // Apply section additions first (in parent-before-child order from local walk)
  for (const entry of boardNodes(local)) {
    if (entry.target !== 'section') continue;
    const key = keyOf('section', entry.node.id);
    if (!localChangedKeys.includes(key)) continue;
    if (!baseMap.has(key)) {
      const clone = structuredClone(entry.node as PlanningBoardSection);
      clone.items = [];
      clone.children = [];
      const container = entry.parent ? findSection(merged.sections, entry.parent) : null;
      if (entry.parent && !container) {
        return { ok: false, conflicts: [{ target: 'section', id: entry.node.id, title: entry.node.title, reason: 'Parent section was removed remotely.' }] };
      }
      if (container) (container.children ??= []).push(clone);
      else merged.sections.push(clone);
      mergedNodes.push(key);
    } else {
      const targetSec = findSection(merged.sections, entry.node.id);
      if (targetSec) {
        const src = entry.node as PlanningBoardSection;
        targetSec.title = src.title;
        targetSec.kind = src.kind;
        if (src.status === undefined) delete targetSec.status; else targetSec.status = src.status;
        if (src.summary === undefined) delete targetSec.summary; else targetSec.summary = src.summary;
        if (src.cover === undefined) delete targetSec.cover; else targetSec.cover = src.cover;
        if (src.body === undefined) delete targetSec.body; else targetSec.body = src.body;
        mergedNodes.push(key);
      }
    }
  }

  // Apply item additions and updates
  for (const entry of boardNodes(local)) {
    if (entry.target !== 'item') continue;
    const key = keyOf('item', entry.node.id);
    if (!localChangedKeys.includes(key)) continue;
    const src = structuredClone(entry.node as PlanningBoardItem);
    const parentSec = entry.parent ? findSection(merged.sections, entry.parent) : undefined;
    if (!parentSec) {
      return { ok: false, conflicts: [{ target: 'item', id: src.id, title: src.title, reason: 'Parent section was removed remotely.' }] };
    }
    if (!baseMap.has(key)) {
      (parentSec.items ??= []).push(src);
      mergedNodes.push(key);
    } else {
      removeItem(merged.sections, src.id);
      (parentSec.items ??= []).push(src);
      mergedNodes.push(key);
    }
  }

  // Apply local deletions
  for (const key of localChangedKeys) {
    if (localMap.has(key)) continue;
    if (key.startsWith('item:')) {
      removeItem(merged.sections, key.slice(5));
      mergedNodes.push(key);
    } else if (key.startsWith('section:')) {
      removeSection(merged.sections, key.slice(8));
      mergedNodes.push(key);
    }
  }

  try {
    validatePlanningBoard(merged, merged.planId);
  } catch {
    return { ok: false, conflicts: [{ target: 'board', reason: 'Merged board failed validation.' }] };
  }
  return { ok: true, board: merged, mergedNodes };
}

export function canAutoMergeBoardEdits(base: PlanningBoard, current: PlanningBoard, edits: BoardEdit[]): boolean {
  const baseMap = boardSnapshotMap(base);
  const currentMap = boardSnapshotMap(current);
  const changed = new Set<string>();
  for (const key of new Set([...baseMap.keys(), ...currentMap.keys()])) {
    if (baseMap.get(key) !== currentMap.get(key)) changed.add(key);
  }
  const touched = new Set<string>();
  for (const edit of edits) {
    if (edit.op === 'add_section') {
      if (currentMap.has(keyOf('section', edit.section.id)) || currentMap.has(keyOf('item', edit.section.id))) return false;
      touched.add(keyOf('section', edit.section.id));
      if (edit.parentId) touched.add(keyOf('section', edit.parentId));
    } else if (edit.op === 'add_item') {
      if (currentMap.has(keyOf('item', edit.item.id)) || currentMap.has(keyOf('section', edit.item.id))) return false;
      touched.add(keyOf('item', edit.item.id));
      touched.add(keyOf('section', edit.sectionId));
    } else if (edit.op === 'delete') {
      touched.add(keyOf(edit.target, edit.id));
      if (edit.target === 'section') {
        const targetSection = findSection(base.sections, edit.id) ?? findSection(current.sections, edit.id);
        if (targetSection) {
          for (const { target, node } of boardNodes({ ...base, sections: [targetSection] })) {
            touched.add(keyOf(target, node.id));
          }
        }
      }
    } else if (edit.op === 'move') {
      touched.add(keyOf(edit.target, edit.id));
      if (edit.parentId) touched.add(keyOf('section', edit.parentId));
      if (edit.sectionId) touched.add(keyOf('section', edit.sectionId));
    } else {
      touched.add(keyOf(edit.target, edit.id));
    }
  }
  for (const key of touched) {
    if (changed.has(key)) return false;
  }
  return true;
}

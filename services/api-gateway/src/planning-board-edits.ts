import { PlanningError, validatePlanningBoard, type PlanningBoard, type PlanningBoardItem, type PlanningBoardSection } from './planning-store';

const fields = {
  board: ['title', 'summary', 'cover', 'coverFit', 'navLabel', 'appearance'],
  section: ['title', 'kind', 'status', 'summary', 'cover', 'body'],
  item: ['title', 'status', 'body', 'media', 'compare', 'prompt', 'source'],
} as const;
type Target = keyof typeof fields;
type Node = PlanningBoardSection | PlanningBoardItem;
type Edit = { target: Target; id?: string; changes: Record<string, unknown> };
type Scope = Map<string, Set<string>>;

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
  let indexBudget = 12_000;
  let detailBudget = 15_000;
  for (const { target, node, parent, score } of nodes) {
    const entry = { target, id: node.id, title: node.title, parent, status: node.status };
    const size = bytes(entry) + 1;
    if (size > indexBudget) continue;
    index.push(entry);
    indexBudget -= size;
    const current = pick(node, fields[target]);
    const allowed = new Set<string>(fields[target]);
    scope.set(keyOf(target, node.id), allowed);
    // The index exposes title/status. Other existing fields require their full value in context.
    const omitted = new Set(Object.keys(current).filter(field => field !== 'title' && field !== 'status'));
    if (details.length < 10) {
      const detail = { target, id: node.id, fields: {} as Record<string, unknown>, omitted: [] as string[] };
      for (const field of omitted) {
        const candidate = { ...detail.fields, [field]: current[field] };
        if (bytes(candidate) > Math.min(score >= 100 ? 13_000 : 5_000, detailBudget)) continue;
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

export function parseBoardEdits(value: unknown, scope?: Scope): Edit[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) return invalid('Expected 1–32 board edits.');
  const seen = new Set<string>();
  return value.map(edit => {
    if (!edit || typeof edit !== 'object' || typeof edit.target !== 'string' || !Object.hasOwn(fields, edit.target)) return invalid('Unknown board edit target.');
    const { target, id, changes } = edit as Edit;
    if (target === 'board' ? id !== undefined : typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return invalid('Invalid board edit ID.');
    const key = keyOf(target, id);
    if (seen.has(key) || !changes || typeof changes !== 'object' || Array.isArray(changes)) return invalid('Invalid or duplicate board edit.');
    seen.add(key);
    const keys = Object.keys(changes);
    const allowed: readonly string[] = fields[target];
    if (!keys.length || keys.some(field => !allowed.includes(field) || (scope && !scope.get(key)?.has(field)))) {
      return invalid('The board edit includes an unsupported or unavailable field. No updates were applied.');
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

export function applyBoardEdits(current: PlanningBoard, edits: Edit[]) {
  const board = structuredClone(current);
  const nodes = new Map(boardNodes(board).map(({ target, node }) => [keyOf(target, node.id), node]));
  for (const { target, id, changes } of edits) {
    const node = target === 'board' ? board : nodes.get(keyOf(target, id));
    if (!node) throw new PlanningError('The board edit target no longer exists.', 409, 'REVISION_CONFLICT');
    const next = node as unknown as Record<string, unknown>;
    for (const [field, value] of Object.entries(changes)) {
      if (value === null) delete next[field];
      else if (field === 'appearance') {
        next[field] = { font: 'sans', accent: 'default', density: 'comfortable', ...board.appearance, ...value as object };
      } else next[field] = value;
    }
  }
  validatePlanningBoard(board, board.planId);
  return board;
}

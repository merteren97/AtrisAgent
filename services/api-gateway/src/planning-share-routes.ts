import type Database from 'better-sqlite3';
import type { Express, Request } from 'express';
import { extractBearerToken, type AtrisAuthService, type AuthenticatedRequest, type ProxyResponse } from './auth';
import { validatePlanningBoard, validatePlanningPath } from './planning-store';

const route = '/api/planning-shares';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const invalid = { status: 400, body: { code: 'INVALID_PLAN_REQUEST', error: 'Invalid planning request.' } };
const unavailable = { status: 503, body: { code: 'SHARING_UNAVAILABLE', error: 'Could not reach AtrisHub. Try again when connected.' } };

interface PendingWrite {
  operation_id: string;
  base_revision: number;
  payload: string;
}

function scope(req: Request) {
  const auth = (req as AuthenticatedRequest).atrisAuth;
  return auth && !auth.stale ? auth.session.user.id : null;
}

function researchNotes(input: unknown, markdown: string) {
  if (!Array.isArray(input) || input.length > 32) return null;
  const paths = new Set<string>();
  const result = [];
  let bytes = Buffer.byteLength(markdown);
  for (const note of input) {
    if (!note || typeof note !== 'object' || typeof note.path !== 'string' || note.path.length > 512 ||
        typeof note.markdown !== 'string' || note.markdown.includes('\0')) return null;
    try {
      if (!validatePlanningPath(note.path, true).startsWith('research/')) return null;
    } catch {
      return null;
    }
    const key = note.path.normalize('NFC').toLowerCase();
    if (paths.has(key)) return null;
    paths.add(key);
    bytes += Buffer.byteLength(note.markdown);
    if (bytes > 1024 * 1024) return null;
    result.push({ path: note.path as string, markdown: note.markdown as string });
  }
  return result;
}

export function installPlanningShareRoutes(app: Express, sqlite: Database.Database, auth: AtrisAuthService) {
  const read = sqlite.prepare<[string, string], PendingWrite>(
    'SELECT operation_id, base_revision, payload FROM planning_share_outbox WHERE user_id = ? AND plan_id = ?',
  );
  const enqueue = sqlite.prepare(
    'INSERT OR IGNORE INTO planning_share_outbox (user_id, plan_id, operation_id, base_revision, payload) VALUES (?, ?, ?, ?, ?)',
  );
  const clear = sqlite.prepare(
    'DELETE FROM planning_share_outbox WHERE user_id = ? AND plan_id = ? AND operation_id = ?',
  );
  const inFlight = new Map<string, Promise<ProxyResponse>>();

  const flush = (userId: string, id: string, token: string, pending: PendingWrite, key: string) => {
    const active = inFlight.get(key);
    if (active) return active;
    const attempt = auth.planningShare(token, 'PUT', new URLSearchParams({ id }), pending.payload, pending.base_revision)
      .then(result => {
        // Keep transient failures queued. Final rejections are surfaced to the
        // editor, which retains the local draft for conflict or access recovery.
        if (result.status < 500 && ![401, 408, 429].includes(result.status)) clear.run(userId, id, pending.operation_id);
        return result;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, attempt);
    return attempt;
  };

  app.all(route, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const send = (result: ProxyResponse) => res.status(result.status).json(result.body);
    const userId = scope(req);
    const token = extractBearerToken(req);
    if (!userId || !token) return void send(unavailable);
    const { id, action, after } = req.query;
    if ((id !== undefined && !isUuid(id)) || (after !== undefined && !isUuid(after)) ||
        (action !== undefined && action !== 'members' && action !== 'accept' && action !== 'pending')) return void send(invalid);
    const method = req.method;
    const query = new URLSearchParams();
    if (id) query.set('id', id);
    if (after) query.set('after', after);
    if (action) query.set('action', action);

    void Promise.resolve().then(async () => {
      if (id && action === 'pending' && method === 'GET') {
        const pending = read.get(userId, id);
        return { status: 200, body: pending ? { baseRevision: pending.base_revision, ...JSON.parse(pending.payload) } : null };
      }
      if (id && action === 'pending' && method === 'POST') {
        const pending = read.get(userId, id);
        return pending
          ? flush(userId, id, token, pending, JSON.stringify([userId, id]))
          : { status: 200, body: null };
      }
      if (id && !action && method === 'PUT') {
        const { operationId, baseRevision, title, status, markdown } = req.body || {};
        if (!isUuid(operationId) || !Number.isSafeInteger(baseRevision) || baseRevision < 1 ||
            typeof title !== 'string' || !title.trim() || title.length > 200 || /[\x00-\x1f\x7f]/.test(title) ||
            (status !== 'draft' && status !== 'ready') || typeof markdown !== 'string' ||
            markdown.includes('\0') || Buffer.byteLength(markdown) > 1024 * 1024) return invalid;
        const research = researchNotes(req.body.research ?? [], markdown);
        if (!research) return invalid;
        const board = req.body.board;
        if (board !== undefined) {
          try { validatePlanningBoard({ ...board, planId: id }, id); } catch { return invalid; }
        }
        const payload = JSON.stringify({ operationId, title, status, markdown, research, ...(board === undefined ? {} : { board }),
          ...(req.body.finalize === true ? { finalize: true } : {}) });
        enqueue.run(userId, id, operationId, baseRevision, payload);
        const pending = read.get(userId, id);
        if (!pending || pending.operation_id !== operationId || pending.base_revision !== baseRevision || pending.payload !== payload) {
          return { status: 409, body: { code: 'PLAN_WRITE_PENDING', error: 'An earlier edit is waiting to sync.' } };
        }
        return flush(userId, id, token, pending, JSON.stringify([userId, id]));
      }
      const upstreamAllowed = method === 'GET' && (!action || (id && action === 'members')) ||
        method === 'POST' && ((!id && !action) || (id && action === 'accept')) ||
        method === 'PUT' && id && action === 'members' ||
        method === 'DELETE' && id && (!action || action === 'members');
      if (!upstreamAllowed) return invalid;
      return auth.planningShare(token, method, query, req.body === undefined || method === 'GET' ||
        action === 'accept' || (method === 'DELETE' && !action) ? undefined : JSON.stringify(req.body));
    }).then(send, () => send(unavailable));
  });
}

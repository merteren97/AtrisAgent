import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import express, { type Express, type Request, type Response } from 'express';
import { extractBearerToken, type AtrisAuthService, type AuthenticatedRequest } from './auth';
import { PlanningError, validatePlanningBoard, validatePlanningPath, type PlanningBoard, type PlanningFile } from './planning-store';

const root = '/api/planning-share-workspaces/:workspaceId/plans';
const assetRoot = '/api/planning-shares/asset/:planId';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxMedia = 8 * 1024 * 1024;
type Research = { path: string; markdown: string };
type PortableBoard = Omit<PlanningBoard, 'planId' | 'updatedAt'>;
type CloudPlan = {
  id: string; title: string; status: 'draft' | 'ready'; role: 'owner' | 'editor' | 'viewer';
  revision: number; updatedAt: string; markdown: string; research: Research[];
  board?: PortableBoard | null; assets?: PlanningFile[];
};

function problem(status: number, message: string, code?: string): never {
  throw new PlanningError(message, status, code);
}

function session(req: Request) {
  const auth = (req as AuthenticatedRequest).atrisAuth;
  const token = extractBearerToken(req);
  if (!auth || auth.stale || !token) return problem(503, 'Reconnect to AtrisHub to access this shared plan.');
  return { userId: auth.session.user.id, token };
}

function planId(req: Request) {
  const id = String(req.params.planId ?? '');
  if (!uuid.test(id)) return problem(400, 'Invalid shared plan ID.');
  return id;
}

function assetPath(value: unknown) {
  if (typeof value !== 'string') return problem(400, 'Choose a plan attachment.');
  const relative = validatePlanningPath(value);
  if (!relative.startsWith('assets/')) return problem(400, 'Choose a plan attachment.');
  return relative;
}

function documentPath(req: Request) {
  if (typeof req.query.path !== 'string') return problem(400, 'Choose a plan document.');
  return validatePlanningPath(req.query.path, true);
}

function sendProblem(res: Response, error: unknown) {
  if (error instanceof PlanningError) return res.status(error.statusCode).json({ code: error.code, error: error.message });
  return res.status(503).json({ code: 'SHARING_UNAVAILABLE', error: 'Could not reach AtrisHub.' });
}

function route(handler: (req: Request, res: Response) => unknown) {
  return (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    void Promise.resolve().then(() => handler(req, res)).catch(error => sendProblem(res, error));
  };
}

async function fetchPlan(auth: AtrisAuthService, token: string, id: string): Promise<CloudPlan> {
  const response = await auth.planningShare(token, 'GET', new URLSearchParams({ id }));
  if (response.status !== 200) return problem(response.status, 'The shared plan is unavailable.');
  const plan = response.body as CloudPlan;
  if (plan?.id !== id || typeof plan.markdown !== 'string' || !Array.isArray(plan.research) ||
    !['owner', 'editor', 'viewer'].includes(plan.role) || !Number.isSafeInteger(plan.revision)) {
    return problem(502, 'AtrisHub returned an invalid plan.');
  }
  if (plan.board) validatePlanningBoard(hydrateBoard(plan), id);
  return plan;
}

function hydrateBoard(plan: CloudPlan): PlanningBoard {
  return { ...(plan.board || { schemaVersion: 1, sections: [] }), planId: plan.id, updatedAt: plan.updatedAt };
}

export function installPlanningShareWorkspaceRoutes(app: Express, sqlite: Database.Database, auth: AtrisAuthService, fenced?: (id: string) => boolean) {
  const workspace = sqlite.prepare('SELECT 1 FROM workspaces WHERE id = ?');
  const links = sqlite.prepare<[string, string], { id: string }>(
    'SELECT shared_plan_id AS id FROM planning_workspace_links WHERE user_id = ? AND workspace_id = ?',
  );
  const linked = sqlite.prepare('SELECT 1 FROM planning_workspace_links WHERE user_id = ? AND workspace_id = ? AND shared_plan_id = ?');
  const insert = sqlite.prepare('INSERT OR IGNORE INTO planning_workspace_links (user_id, workspace_id, shared_plan_id) VALUES (?, ?, ?)');
  const remove = sqlite.prepare('DELETE FROM planning_workspace_links WHERE user_id = ? AND workspace_id = ? AND shared_plan_id = ?');
  const raw = express.raw({ type: 'application/octet-stream', limit: maxMedia });
  const scope = (req: Request) => {
    const identity = session(req);
    const workspaceId = String(req.params.workspaceId);
    if (fenced?.(workspaceId)) return problem(409, 'Workspace deletion is in progress.');
    if (!workspace.get(workspaceId)) return problem(404, 'Workspace not found.');
    return { ...identity, workspaceId };
  };
  const readLinked = async (req: Request) => {
    const { userId, workspaceId, token } = scope(req);
    const id = planId(req);
    if (!linked.get(userId, workspaceId, id)) return problem(404, 'Link this shared plan to the workspace first.');
    return { token, plan: await fetchPlan(auth, token, id) };
  };
  const save = async (token: string, plan: CloudPlan, patch: Partial<CloudPlan>, expectedRevision: unknown) => {
    if (plan.role === 'viewer') return problem(403, 'This plan is shared with view permission.');
    if (expectedRevision !== String(plan.revision)) return problem(409, 'The shared plan changed. Review the latest revision.', 'REVISION_CONFLICT');
    const payload = JSON.stringify({
      operationId: randomUUID(), title: plan.title, status: plan.status, markdown: plan.markdown, research: plan.research, ...patch,
    });
    const result = await auth.planningShare(token, 'PUT', new URLSearchParams({ id: plan.id }), payload, plan.revision);
    if (result.status !== 200) {
      const detail = result.body as { error?: string; code?: string } | null;
      return problem(result.status === 412 ? 409 : result.status, detail?.error || 'Could not save this shared plan.', detail?.code);
    }
    const { revision } = result.body as { revision: number };
    if (!Number.isSafeInteger(revision)) return problem(502, 'AtrisHub did not confirm the saved revision.');
    return { ...plan, ...patch, revision, updatedAt: new Date().toISOString() };
  };

  app.get(root, route(async (req, res) => {
    const { userId, workspaceId, token } = scope(req);
    const plans = await Promise.all(links.all(userId, workspaceId).map(async ({ id }) => {
      try {
        const { title, role } = await fetchPlan(auth, token, id);
        return { id, title, role };
      } catch (error) {
        if (error instanceof PlanningError && [403, 404].includes(error.statusCode)) return null;
        throw error;
      }
    }));
    return res.json(plans.filter(Boolean));
  }));
  app.post(root + '/:planId/link', route(async (req, res) => {
    const { userId, workspaceId, token } = scope(req);
    const id = planId(req);
    const plan = await fetchPlan(auth, token, id);
    insert.run(userId, workspaceId, id);
    return res.json(plan);
  }));
  app.delete(root + '/:planId/link', route((req, res) => {
    const { userId, workspaceId } = scope(req);
    remove.run(userId, workspaceId, planId(req));
    return res.json({ unlinked: true });
  }));
  app.get(root + '/:planId', route(async (req, res) => res.json((await readLinked(req)).plan)));
  app.get(root + '/:planId/board', route(async (req, res) => {
    const { plan } = await readLinked(req);
    return res.json({ board: hydrateBoard(plan), revision: String(plan.revision) });
  }));
  app.put(root + '/:planId/board', route(async (req, res) => {
    const { token, plan } = await readLinked(req);
    validatePlanningBoard(req.body?.board, plan.id);
    const { planId: _id, updatedAt: _time, ...board } = req.body.board as PlanningBoard;
    const updated = await save(token, plan, { board, ...(board.title ? { title: board.title } : {}) }, req.body.expectedRevision);
    return res.json({ board: hydrateBoard(updated), revision: String(updated.revision) });
  }));
  app.get(root + '/:planId/document', route(async (req, res) => {
    const { plan } = await readLinked(req);
    const path = documentPath(req);
    const content = path === 'plan.md' ? plan.markdown : plan.research.find(item => item.path === path)?.markdown;
    if (content === undefined) return problem(404, 'Shared document not found.');
    return res.json({ path, content, revision: String(plan.revision) });
  }));
  app.put(root + '/:planId/document', route(async (req, res) => {
    const { token, plan } = await readLinked(req);
    const path = documentPath(req);
    const { content, expectedRevision } = req.body ?? {};
    if (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content) > 1024 * 1024) {
      return problem(400, 'Shared Markdown is limited to 1 MiB per plan.');
    }
    const note = plan.research.find(item => item.path === path);
    const patch = path === 'plan.md' ? { markdown: content } : {
      research: note ? plan.research.map(item => item.path === path ? { path, markdown: content } : item)
        : [...plan.research, { path, markdown: content }],
    };
    const updated = await save(token, plan, patch, expectedRevision === null && path !== 'plan.md' && !note ? String(plan.revision) : expectedRevision);
    return res.json({ path, content, revision: String(updated.revision) });
  }));
  app.get(root + '/:planId/files', route(async (req, res) => {
    const { plan } = await readLinked(req);
    const markdown = [{ path: 'plan.md', markdown: plan.markdown }, ...plan.research];
    return res.json([...markdown.map(item => ({ path: item.path, mimeType: 'text/markdown', byteSize: Buffer.byteLength(item.markdown) })), ...(plan.assets ?? [])]);
  }));

  const relayAsset = async (res: Response, token: string, id: string, path: string, bytes?: Buffer) => {
    const response = await auth.planningShareAsset(token, id, path, bytes);
    if (bytes || !response.ok) return res.status(response.status).json(await response.json());
    const content = Buffer.from(await response.arrayBuffer());
    if (content.length > maxMedia) return problem(502, 'AtrisHub returned an oversized file.');
    return res.set({
      'Content-Type': response.headers.get('content-type') || 'application/octet-stream',
      'Content-Disposition': response.headers.get('content-disposition') || 'attachment',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
    }).send(content);
  };
  app.get(assetRoot, route((req, res) => relayAsset(res, session(req).token, planId(req), assetPath(req.query.path))));
  app.put(assetRoot, raw, route((req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return problem(400, 'An attachment is required.');
    return relayAsset(res, session(req).token, planId(req), assetPath(req.query.path), req.body);
  }));
  app.post(root + '/:planId/assets', raw, route(async (req, res) => {
    const { token, plan } = await readLinked(req);
    if (plan.role === 'viewer') return problem(403, 'This plan is shared with view permission.');
    if (!Buffer.isBuffer(req.body) || !req.body.length || typeof req.query.filename !== 'string') return problem(400, 'An attachment is required.');
    return relayAsset(res, token, plan.id, assetPath('assets/' + req.query.filename), req.body);
  }));
}

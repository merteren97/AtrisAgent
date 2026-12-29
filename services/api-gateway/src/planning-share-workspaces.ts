import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import express, { type Express, type Request, type Response } from 'express';
import { extractBearerToken, type AtrisAuthService, type AuthenticatedRequest } from './auth';
import {
  availablePlanningRuns,
  executeSharedPlanHandoff,
  parsePlanningHandoffInput,
  type PlanningHandoffOptions,
} from './planning-handoff';
import {
  assertValidUtf8Text,
  PlanningError,
  readExecutionSummariesFromDir,
  validatePlanningBoard,
  validatePlanningPath,
  type PlanningBoard,
  type PlanningExecution,
  type PlanningFile,
} from './planning-store';
import type { SharedPlanSyncService } from './shared-plan-sync';

const root = '/api/planning-share-workspaces/:workspaceId/plans';
const assetRoot = '/api/planning-shares/asset/:planId';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const localIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const maxMedia = 8 * 1024 * 1024;
const MAX_PAGINATION_PAGES = 100;
type Research = { path: string; markdown: string };
type PortableBoard = Omit<PlanningBoard, 'planId' | 'updatedAt'>;
type MemberPreview = { name?: string | null; email?: string; avatarUrl?: string | null; role?: string };
type CloudPlanSummary = {
  id: string;
  title: string;
  status?: 'draft' | 'ready';
  role: 'owner' | 'editor' | 'viewer';
  revision?: number;
  updatedAt?: string;
  memberCount?: number;
  memberPreview?: MemberPreview[];
};
type CloudPlan = {
  id: string; title: string; status: 'draft' | 'ready'; role: 'owner' | 'editor' | 'viewer';
  revision: number; updatedAt: string; markdown: string; research: Research[];
  board?: PortableBoard | null; assets?: PlanningFile[];
  memberCount?: number; memberPreview?: MemberPreview[];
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
  if (error instanceof PlanningError) {
    const extra = error as PlanningError & { conflicts?: unknown; serverRevision?: number; localRevision?: number };
    return res.status(error.statusCode).json({
      code: error.code,
      error: error.message,
      ...(extra.conflicts ? { conflicts: extra.conflicts } : {}),
      ...(extra.serverRevision !== undefined ? { serverRevision: extra.serverRevision } : {}),
      ...(extra.localRevision !== undefined ? { localRevision: extra.localRevision } : {}),
    });
  }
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

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const SAFE_PATH_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;

function assertContained(baseDir: string, candidate: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(candidate);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new PlanningError('Invalid snapshot path.', 400);
  }
  return resolvedTarget;
}

function assertSafeSegment(value: string, label: string): string {
  if (typeof value !== 'string' || !SAFE_PATH_SEGMENT.test(value)) {
    throw new PlanningError(`Invalid ${label}.`, 400);
  }
  return value;
}

function writeReadOnlyFile(baseDir: string, relativePath: string, content: string | Buffer): { byteSize: number; sha256: string } {
  const resolvedBase = path.resolve(baseDir);
  const target = path.resolve(resolvedBase, relativePath);
  if (!target.startsWith(resolvedBase + path.sep)) {
    throw new PlanningError('Invalid snapshot path.', 400);
  }
  const parentDir = path.dirname(target);
  if (parentDir !== resolvedBase && !parentDir.startsWith(resolvedBase + path.sep)) {
    throw new PlanningError('Invalid snapshot directory.', 400);
  }
  fs.mkdirSync(parentDir, { recursive: true });
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const fd = fs.openSync(target, 'wx', 0o400);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { byteSize: bytes.length, sha256: sha256(bytes) };
}

function materializeSharedSnapshot(
  workspaceId: string,
  workspacePath: string,
  plan: CloudPlan,
  executionId: string,
  target: 'manual' | 'orchestrator',
): PlanningExecution & { snapshotPath: string } {
  const safePlanId = assertSafeSegment(plan.id, 'planId');
  const safeExecutionId = assertSafeSegment(executionId, 'executionId');
  const sharedRunsBase = path.resolve(fs.realpathSync(workspacePath), '.atris', 'plans', '.shared-runs');
  const runsRoot = path.resolve(sharedRunsBase, safePlanId);
  if (!runsRoot.startsWith(sharedRunsBase + path.sep)) {
    throw new PlanningError('Invalid shared runs root.', 400);
  }
  fs.mkdirSync(runsRoot, { recursive: true });
  const destination = path.resolve(runsRoot, safeExecutionId);
  if (!destination.startsWith(runsRoot + path.sep)) {
    throw new PlanningError('Invalid execution snapshot path.', 400);
  }
  if (fs.existsSync(destination)) {
    const receiptPath = path.resolve(destination, 'request.json');
    if (!receiptPath.startsWith(destination + path.sep)) {
      throw new PlanningError('Invalid execution receipt path.', 400);
    }
    if (fs.existsSync(receiptPath)) {
      const existing = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as PlanningExecution;
      if (existing.target !== target) problem(409, 'Execution ID already has a different request.', 'EXECUTION_CONFLICT');
      return { ...existing, snapshotPath: destination };
    }
  }
  const staging = path.resolve(runsRoot, `.prepare-${safeExecutionId}-${randomUUID()}`);
  if (!staging.startsWith(runsRoot + path.sep)) {
    throw new PlanningError('Invalid staging snapshot path.', 400);
  }
  fs.mkdirSync(staging, { recursive: true });
  const files: PlanningExecution['files'] = [];
  const planDigest = writeReadOnlyFile(staging, 'plan.md', plan.markdown);
  files.push({ path: 'plan.md', mimeType: 'text/markdown', ...planDigest });
  for (const note of plan.research) {
    const safePath = validatePlanningPath(note.path, true);
    if (!safePath.startsWith('research/')) continue;
    const noteDigest = writeReadOnlyFile(staging, safePath, note.markdown);
    files.push({ path: safePath, mimeType: 'text/markdown', ...noteDigest });
  }
  let boardRevision: string | undefined;
  if (plan.board && Array.isArray(plan.board.sections) && plan.board.sections.length > 0) {
    const boardJson = `${JSON.stringify(hydrateBoard(plan), null, 2)}\n`;
    const boardDigest = writeReadOnlyFile(staging, 'board/board.json', boardJson);
    files.push({ path: 'board/board.json', mimeType: 'application/json', ...boardDigest });
    boardRevision = boardDigest.sha256;
  }
  const receipt: PlanningExecution & { sharedRevision?: number } = {
    schemaVersion: 1,
    id: safeExecutionId,
    workspaceId,
    planId: safePlanId,
    target,
    createdAt: new Date().toISOString(),
    status: 'prepared',
    files,
    sharedRevision: plan.revision,
    ...(boardRevision ? { boardRevision } : {}),
  };
  const stagingReceiptPath = path.resolve(staging, 'request.json');
  if (!stagingReceiptPath.startsWith(staging + path.sep)) {
    throw new PlanningError('Invalid receipt path.', 400);
  }
  fs.writeFileSync(stagingReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  fs.renameSync(staging, destination);
  return { ...receipt, snapshotPath: destination };
}

function recordSharedSnapshotTarget(
  workspacePath: string,
  sharedPlanId: string,
  executionId: string,
  targetId: string,
): PlanningExecution & { snapshotPath: string } {
  const safePlanId = assertSafeSegment(sharedPlanId, 'planId');
  const safeExecutionId = assertSafeSegment(executionId, 'executionId');
  const sharedRunsBase = path.resolve(fs.realpathSync(workspacePath), '.atris', 'plans', '.shared-runs');
  const snapshotPath = path.resolve(sharedRunsBase, safePlanId, safeExecutionId);
  if (!snapshotPath.startsWith(sharedRunsBase + path.sep)) {
    throw new PlanningError('Invalid snapshot path.', 400);
  }
  const receiptPath = path.resolve(snapshotPath, 'request.json');
  if (!receiptPath.startsWith(snapshotPath + path.sep)) {
    throw new PlanningError('Invalid receipt path.', 400);
  }
  if (!fs.existsSync(receiptPath)) problem(404, 'Shared execution snapshot not found.', 'EXECUTION_NOT_FOUND');
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as PlanningExecution;
  if (receipt.targetId && receipt.targetId !== targetId) {
    problem(409, 'Execution is already linked to another target.', 'EXECUTION_CONFLICT');
  }
  receipt.targetId = targetId;
  receipt.status = 'linked';
  const tempPath = assertContained(snapshotPath, path.resolve(snapshotPath, `.request-${randomUUID()}.tmp`));
  if (!tempPath.startsWith(snapshotPath + path.sep)) {
    throw new PlanningError('Invalid temp receipt path.', 400);
  }
  fs.writeFileSync(tempPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, receiptPath);
  return { ...receipt, snapshotPath };
}

async function fetchAllRemotePlans(auth: AtrisAuthService, token: string): Promise<Map<string, CloudPlanSummary>> {
  const remotePlans = new Map<string, CloudPlanSummary>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
    const query = new URLSearchParams();
    if (cursor) query.set('after', cursor);
    const response = await auth.planningShare(token, 'GET', query);
    if (response.status !== 200) {
      return problem(response.status, 'Could not list shared plans from AtrisHub.');
    }
    const body = response.body as { plans?: CloudPlanSummary[]; next?: string | null } | null;
    if (!body || !Array.isArray(body.plans)) {
      return problem(502, 'AtrisHub returned an invalid plan list.');
    }
    for (const plan of body.plans) {
      if (plan && typeof plan.id === 'string') {
        remotePlans.set(plan.id, plan);
      }
    }
    if (!body.next) {
      return remotePlans;
    }
    if (typeof body.next !== 'string' || body.next === cursor) {
      return problem(502, 'AtrisHub returned an invalid pagination cursor.');
    }
    cursor = body.next;
  }
  return problem(502, 'AtrisHub plan pagination exceeded limit.');
}

export function installPlanningShareWorkspaceRoutes(
  app: Express,
  sqlite: Database.Database,
  auth: AtrisAuthService,
  fenced?: (id: string) => boolean,
  handoffOptions?: PlanningHandoffOptions,
  syncOptions?: {
    syncService?: SharedPlanSyncService;
    onBeforeDeleteMirror?: (workspaceId: string, planId: string) => void;
  },
) {
  const syncService = syncOptions?.syncService;
  const onBeforeDeleteMirror = syncOptions?.onBeforeDeleteMirror;
  const workspace = sqlite.prepare<[string], { id: string; path: string }>('SELECT id, path FROM workspaces WHERE id = ?');
  const links = sqlite.prepare<[string, string], { id: string; localPlanId: string | null }>(
    'SELECT shared_plan_id AS id, local_plan_id AS localPlanId FROM planning_workspace_links WHERE user_id = ? AND workspace_id = ?',
  );
  const linked = sqlite.prepare('SELECT 1 FROM planning_workspace_links WHERE user_id = ? AND workspace_id = ? AND shared_plan_id = ?');
  const upsertLink = sqlite.prepare(`
    INSERT INTO planning_workspace_links (user_id, workspace_id, shared_plan_id, local_plan_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, workspace_id, shared_plan_id) DO UPDATE SET
      local_plan_id = COALESCE(excluded.local_plan_id, planning_workspace_links.local_plan_id)
  `);
  const remove = sqlite.prepare('DELETE FROM planning_workspace_links WHERE user_id = ? AND workspace_id = ? AND shared_plan_id = ?');
  const raw = express.raw({ type: 'application/octet-stream', limit: maxMedia });
  const scope = (req: Request) => {
    const identity = session(req);
    const workspaceId = String(req.params.workspaceId);
    if (fenced?.(workspaceId)) return problem(409, 'Workspace deletion is in progress.');
    const ws = workspace.get(workspaceId);
    if (!ws) return problem(404, 'Workspace not found.');
    return { ...identity, workspaceId, workspacePath: ws.path };
  };
  const readLinked = async (req: Request) => {
    const { userId, workspaceId, workspacePath, token } = scope(req);
    const id = planId(req);
    if (!linked.get(userId, workspaceId, id)) return problem(404, 'Link this shared plan to the workspace first.');
    return { userId, token, workspaceId, workspacePath, plan: await fetchPlan(auth, token, id) };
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
    const localLinks = links.all(userId, workspaceId);
    if (localLinks.length === 0) return res.json([]);
    // Paginate full remote list until next === null; if any page fails, throws before pruning.
    const remotePlans = await fetchAllRemotePlans(auth, token);
    const results: Array<{
      id: string;
      title: string;
      role: 'owner' | 'editor' | 'viewer';
      localPlanId: string | null;
      memberCount?: number;
      memberPreview?: MemberPreview[];
      status?: 'draft' | 'ready';
      revision?: number;
      updatedAt?: string;
    }> = [];
    for (const link of localLinks) {
      const remote = remotePlans.get(link.id);
      if (!remote) {
        syncService?.cleanupMirrorOnUnlink(userId, workspaceId, link.id, onBeforeDeleteMirror);
        remove.run(userId, workspaceId, link.id);
        continue;
      }
      results.push({
        id: remote.id,
        title: remote.title,
        role: remote.role,
        localPlanId: link.localPlanId ?? null,
        ...(remote.memberCount !== undefined ? { memberCount: remote.memberCount } : {}),
        ...(remote.memberPreview !== undefined ? { memberPreview: remote.memberPreview } : {}),
        ...(remote.status !== undefined ? { status: remote.status } : {}),
        ...(remote.revision !== undefined ? { revision: remote.revision } : {}),
        ...(remote.updatedAt !== undefined ? { updatedAt: remote.updatedAt } : {}),
      });
    }
    syncService?.syncStaleLinksInBackground(userId, token, workspaceId, results);
    return res.json(results);
  }));
  app.post(root + '/:planId/link', route(async (req, res) => {
    const { userId, workspaceId, token } = scope(req);
    const id = planId(req);
    const rawLocalPlanId = req.body?.localPlanId;
    let localPlanId: string | null = null;
    if (rawLocalPlanId !== undefined && rawLocalPlanId !== null) {
      if (typeof rawLocalPlanId !== 'string' || !localIdPattern.test(rawLocalPlanId)) {
        return problem(400, 'Invalid localPlanId.');
      }
      localPlanId = rawLocalPlanId;
    }
    const plan = await fetchPlan(auth, token, id);
    upsertLink.run(userId, workspaceId, id, localPlanId);
    let syncedLocalPlanId: string | null = localPlanId;
    let planFilePath: string | null = null;
    if (syncService) {
      try {
        const synced = await syncService.mirrorCloudToLocal(userId, workspaceId, plan, { force: true });
        syncedLocalPlanId = synced.localPlanId;
        planFilePath = synced.planFilePath;
      } catch {
        // Linking still succeeds even if local mirror provisioning hits a filesystem issue
      }
    }
    return res.json({
      ...plan,
      ...(syncedLocalPlanId ? { localPlanId: syncedLocalPlanId } : {}),
      ...(planFilePath ? { planFilePath } : {}),
    });
  }));
  app.delete(root + '/:planId/link', route((req, res) => {
    const { userId, workspaceId } = scope(req);
    const id = planId(req);
    syncService?.cleanupMirrorOnUnlink(userId, workspaceId, id, onBeforeDeleteMirror);
    remove.run(userId, workspaceId, id);
    return res.json({ unlinked: true });
  }));
  app.get(root + '/:planId/executions', route((req, res) => {
    const { userId, workspaceId, workspacePath } = scope(req);
    const id = assertSafeSegment(planId(req), 'planId');
    if (!linked.get(userId, workspaceId, id)) return problem(404, 'Link this shared plan to the workspace first.');
    const sharedRunsBase = path.resolve(fs.realpathSync(workspacePath), '.atris', 'plans', '.shared-runs');
    const runsDir = path.resolve(sharedRunsBase, id);
    if (!runsDir.startsWith(sharedRunsBase + path.sep)) {
      throw new PlanningError('Invalid shared runs path.', 400);
    }
    return res.set('Cache-Control', 'no-store').json({
      executions: availablePlanningRuns(sqlite, workspaceId, readExecutionSummariesFromDir(runsDir)),
    });
  }));
  app.post(root + '/:planId/handoff', route(async (req, res) => {
    if (!handoffOptions) return problem(503, 'Planning handoff is not configured.');
    const { workspaceId, workspacePath, plan } = await readLinked(req);
    const { input, payload } = parsePlanningHandoffInput(req.body);
    const result = await executeSharedPlanHandoff(handoffOptions, {
      workspaceId,
      workspacePath,
      sharedPlanId: plan.id,
      title: plan.title,
      input,
      payload,
      createSnapshot: () => materializeSharedSnapshot(workspaceId, workspacePath, plan, input.id, input.target),
      recordSnapshotTarget: (executionId, targetId) => recordSharedSnapshotTarget(workspacePath, plan.id, executionId, targetId),
    });
    return res.status(result.duplicate ? 200 : input.target === 'manual' ? 201 : 202).json(result);
  }));
  app.get(root + '/:planId/events', (req, res) => {
    try {
      const { userId, token, workspaceId } = scope(req);
      const id = planId(req);
      if (!linked.get(userId, workspaceId, id)) {
        return void sendProblem(res, new PlanningError('Link this shared plan to the workspace first.', 404));
      }
      if (!syncService) {
        return void sendProblem(res, new PlanningError('Live sync stream is not configured.', 503));
      }
      res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      const writeEvent = (payload: unknown) => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      };
      writeEvent({
        type: 'connected',
        sharedPlanId: id,
        sync: syncService.getSyncMetadata(userId, workspaceId, id),
      });
      const unsubscribe = syncService.subscribePlanEvents(userId, token, workspaceId, id, writeEvent);
      const ping = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 20_000);
      req.on('close', () => {
        clearInterval(ping);
        unsubscribe();
      });
    } catch (error) {
      sendProblem(res, error);
    }
  });
  app.post(root + '/:planId/sync-local', route(async (req, res) => {
    if (!syncService) return problem(503, 'Local mirror sync is not configured.');
    const { userId, token, workspaceId } = scope(req);
    const id = planId(req);
    if (!linked.get(userId, workspaceId, id)) return problem(404, 'Link this shared plan to the workspace first.');
    const direction = req.body?.direction === 'push' ? 'push' : 'pull';
    const forceOverwrite = req.body?.forceOverwrite === true;
    if (direction === 'push') {
      const result = await syncService.pushLocalToCloud(userId, token, workspaceId, id, undefined, undefined, {
        forceOverwrite,
      });
      return res.json({
        direction: 'push',
        pushed: result.pushed,
        autoMerged: Boolean(result.autoMerged),
        ...(result.mergedNodes ? { mergedNodes: result.mergedNodes } : {}),
        ...(result.uploadedAssets ? { uploadedAssets: result.uploadedAssets } : {}),
        revision: result.cloud.revision,
        localPlanId: result.localPlanId,
        planFilePath: result.planFilePath,
        sync: syncService.getSyncMetadata(userId, workspaceId, id),
        plan: { ...result.cloud, localPlanId: result.localPlanId, planFilePath: result.planFilePath },
      });
    }
    const plan = await fetchPlan(auth, token, id);
    const synced = await syncService.mirrorCloudToLocal(userId, workspaceId, plan, { force: true, token });
    return res.json({
      direction: 'pull',
      revision: synced.revision,
      localPlanId: synced.localPlanId,
      planFilePath: synced.planFilePath,
      downloadedAssets: synced.downloadedAssets,
      sync: synced.sync,
      plan: { ...plan, localPlanId: synced.localPlanId, planFilePath: synced.planFilePath, sync: synced.sync },
    });
  }));
  app.get(root + '/:planId', route(async (req, res) => {
    const { userId, token, workspaceId, plan } = await readLinked(req);
    let syncedLocalPlanId: string | null = null;
    let planFilePath: string | null = null;
    let syncMeta: unknown = undefined;
    if (syncService) {
      try {
        const synced = await syncService.mirrorCloudToLocal(userId, workspaceId, plan, { token });
        syncedLocalPlanId = synced.localPlanId;
        planFilePath = synced.planFilePath;
        syncMeta = synced.sync;
      } catch {
        // Keep read working even if local disk mirror is temporarily unavailable
      }
    }
    return res.json({
      ...plan,
      ...(syncedLocalPlanId ? { localPlanId: syncedLocalPlanId } : {}),
      ...(planFilePath ? { planFilePath } : {}),
      ...(syncMeta ? { sync: syncMeta } : {}),
    });
  }));
  app.get(root + '/:planId/board', route(async (req, res) => {
    const { plan } = await readLinked(req);
    return res.json({ board: hydrateBoard(plan), revision: String(plan.revision) });
  }));
  app.put(root + '/:planId/board', route(async (req, res) => {
    const { userId, workspaceId, token, plan } = await readLinked(req);
    validatePlanningBoard(req.body?.board, plan.id);
    const { planId: _id, updatedAt: _time, ...board } = req.body.board as PlanningBoard;
    const updated = await save(token, plan, { board, ...(board.title ? { title: board.title } : {}) }, req.body.expectedRevision);
    if (syncService) {
      await syncService.mirrorCloudToLocal(userId, workspaceId, updated).catch(() => undefined);
    }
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
    const { userId, workspaceId, token, plan } = await readLinked(req);
    const path = documentPath(req);
    const { content, expectedRevision } = req.body ?? {};
    if (typeof content !== 'string' || Buffer.byteLength(content) > 1024 * 1024) {
      return problem(400, 'Shared Markdown is limited to 1 MiB per plan.');
    }
    assertValidUtf8Text(content);
    const note = plan.research.find(item => item.path === path);
    const patch = path === 'plan.md' ? { markdown: content } : {
      research: note ? plan.research.map(item => item.path === path ? { path, markdown: content } : item)
        : [...plan.research, { path, markdown: content }],
    };
    const updated = await save(token, plan, patch, expectedRevision === null && path !== 'plan.md' && !note ? String(plan.revision) : expectedRevision);
    if (syncService) {
      await syncService.mirrorCloudToLocal(userId, workspaceId, updated).catch(() => undefined);
    }
    return res.json({ path, content, revision: String(updated.revision) });
  }));
  app.get(root + '/:planId/files', route(async (req, res) => {
    const { plan } = await readLinked(req);
    const markdown = [{ path: 'plan.md', markdown: plan.markdown }, ...plan.research];
    return res.json([...markdown.map(item => ({ path: item.path, mimeType: 'text/markdown', byteSize: Buffer.byteLength(item.markdown) })), ...(plan.assets ?? [])]);
  }));
  app.post(root + '/:planId/files/rename', route(async (req, res) => {
    const { userId, workspaceId, token, plan } = await readLinked(req);
    const rawFrom = typeof req.body?.fromPath === 'string' ? req.body.fromPath : '';
    const rawTo = typeof req.body?.toPath === 'string' ? req.body.toPath : '';
    if (!rawFrom || !rawTo) return problem(400, 'fromPath and toPath are required.');
    const fromPath = validatePlanningPath(rawFrom);
    if (fromPath === 'plan.md') return problem(400, 'plan.md cannot be renamed.', 'PLAN_CORE_FILE_PROTECTED');
    if (!fromPath.startsWith('research/')) {
      return problem(400, 'Only research notes can be renamed in shared plans.', 'SHARED_ASSET_RENAME_UNSUPPORTED');
    }
    const toPath = validatePlanningPath(rawTo, true);
    if (!toPath.startsWith('research/')) {
      return problem(400, 'Research notes must stay in the research/ folder.', 'INVALID_RENAME_FOLDER');
    }
    const existing = plan.research.find(item => item.path === fromPath);
    if (!existing) return problem(404, 'Shared document not found.', 'PLANNING_FILE_NOT_FOUND');
    if (fromPath !== toPath && plan.research.some(item => item.path.toLowerCase() === toPath.toLowerCase() && item.path !== fromPath)) {
      return problem(409, 'A file with that name already exists.', 'FILE_EXISTS');
    }
    const encodedFrom = fromPath.split('/').map(encodeURIComponent).join('/');
    const encodedTo = toPath.split('/').map(encodeURIComponent).join('/');
    const rewrite = (content: string) => {
      let next = content.split(encodedFrom).join(encodedTo);
      if (encodedFrom !== fromPath) next = next.split(fromPath).join(toPath);
      return next;
    };
    const nextMarkdown = rewrite(plan.markdown);
    const nextResearch = plan.research.map(item => ({
      path: item.path === fromPath ? toPath : item.path,
      markdown: rewrite(item.markdown),
    }));
    const expected = req.body?.expectedRevision ?? String(plan.revision);
    const updated = await save(token, plan, { markdown: nextMarkdown, research: nextResearch }, expected);
    if (syncService) {
      await syncService.mirrorCloudToLocal(userId, workspaceId, updated).catch(() => undefined);
    }
    return res.json({
      oldPath: fromPath,
      newPath: toPath,
      file: { path: toPath, mimeType: 'text/markdown', byteSize: Buffer.byteLength(existing.markdown) },
      revision: String(updated.revision),
    });
  }));
  app.delete(root + '/:planId/files', route(async (req, res) => {
    const { userId, workspaceId, token, plan } = await readLinked(req);
    const targetPath = typeof req.query.path === 'string' ? validatePlanningPath(req.query.path) : problem(400, 'path is required.');
    if (targetPath === 'plan.md') return problem(400, 'plan.md cannot be deleted.', 'PLAN_CORE_FILE_PROTECTED');
    if (!targetPath.startsWith('research/')) {
      return problem(400, 'Only research notes can be deleted in shared plans.', 'SHARED_ASSET_DELETE_UNSUPPORTED');
    }
    if (!plan.research.some(item => item.path === targetPath)) {
      return problem(404, 'Shared document not found.', 'PLANNING_FILE_NOT_FOUND');
    }
    const nextResearch = plan.research.filter(item => item.path !== targetPath);
    const expected = typeof req.query.expectedRevision === 'string' ? req.query.expectedRevision : String(plan.revision);
    const updated = await save(token, plan, { research: nextResearch }, expected);
    if (syncService) {
      await syncService.mirrorCloudToLocal(userId, workspaceId, updated).catch(() => undefined);
    }
    return res.json({ deleted: true, path: targetPath, revision: String(updated.revision) });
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

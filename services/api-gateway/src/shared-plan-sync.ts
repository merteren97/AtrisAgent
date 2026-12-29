import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { AtrisAuthService } from './auth';
import { threeWayMergeBoards, type BoardMergeConflict } from './planning-board-edits';
import {
  deterministicCollaboratorColor,
  PlanningError,
  validatePlanningBoard,
  type PlanningBoard,
  type PlanningBoardAuthor,
  type PlanningBoardSection,
  type PlanningCollaborator,
  type PlanningFile,
  type PlanningStore,
  type PlanningSyncMetadata,
} from './planning-store';

export type SharedPlanRole = 'owner' | 'editor' | 'viewer';

export interface SharedPlanResearchNote {
  path: string;
  markdown: string;
}

export interface SharedPlanMemberPreview {
  name?: string | null;
  email?: string;
  avatarUrl?: string | null;
  role?: string;
}

export interface SharedPlanAssetEntry extends PlanningFile {
  digest?: string;
}

export interface SharedCloudPlan {
  id: string;
  title: string;
  status: 'draft' | 'ready';
  role: SharedPlanRole;
  revision: number;
  updatedAt: string;
  markdown: string;
  research: SharedPlanResearchNote[];
  board?: Omit<PlanningBoard, 'planId' | 'updatedAt'> | null;
  assets?: SharedPlanAssetEntry[];
  memberCount?: number;
  memberPreview?: SharedPlanMemberPreview[];
  collaborators?: PlanningCollaborator[];
  sync?: PlanningSyncMetadata;
}

export interface SharedMirrorSyncResult {
  sharedPlanId: string;
  localPlanId: string;
  revision: number;
  role: SharedPlanRole;
  mirrorManaged: boolean;
  planFilePath: string | null;
  downloadedAssets: string[];
  sync: PlanningSyncMetadata;
}

export interface SharedPushResult {
  cloud: SharedCloudPlan;
  pushed: boolean;
  autoMerged?: boolean;
  mergedNodes?: string[];
  uploadedAssets?: string[];
  localPlanId: string;
  planFilePath: string | null;
}

export interface SharedPlanSyncEvent {
  type: 'connected' | 'plan_updated' | 'sync_state' | 'conflict';
  sharedPlanId: string;
  revision?: number;
  updatedAt?: string;
  sync?: PlanningSyncMetadata;
  conflicts?: BoardMergeConflict[];
}

export interface WorkspacePlanListItem {
  id: string;
  planId: string;
  localPlanId: string | null;
  sharedPlanId: string | null;
  title: string;
  source: 'local' | 'shared';
  role?: SharedPlanRole;
  sharedRevision?: number | null;
  updatedAt?: string;
  planFilePath: string | null;
  isActiveHandoff?: boolean;
}

export type ResolvedMcpPlanTarget =
  | {
      kind: 'local';
      localPlanId: string;
      planFilePath: string | null;
    }
  | {
      kind: 'shared';
      userId: string;
      sharedPlanId: string;
      localPlanId: string;
      role: SharedPlanRole;
      sharedRevision: number | null;
      syncedLive: boolean;
      planFilePath: string | null;
    };

interface LinkRow {
  user_id: string;
  workspace_id: string;
  shared_plan_id: string;
  local_plan_id: string | null;
}

interface SyncStateRow {
  user_id: string;
  workspace_id: string;
  shared_plan_id: string;
  local_plan_id: string | null;
  mirror_managed: number;
  last_synced_revision: number | null;
  role: string | null;
  title: string | null;
  updated_at: string | null;
  pending_ops?: number;
  last_synced_at?: string | null;
  base_board_json?: string | null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SHARED_ASSET_BYTES = 8 * 1024 * 1024;

function collectBoardAssetPaths(board: Omit<PlanningBoard, 'planId' | 'updatedAt'> | null | undefined): Set<string> {
  const paths = new Set<string>();
  if (!board) return paths;
  if (board.cover?.startsWith('assets/')) paths.add(board.cover);
  const walk = (sections: PlanningBoardSection[]) => {
    for (const sec of sections) {
      if (sec.cover?.startsWith('assets/')) paths.add(sec.cover);
      for (const item of sec.items ?? []) {
        for (const m of item.media ?? []) if (m.path?.startsWith('assets/')) paths.add(m.path);
        for (const a of item.attachments ?? []) if (a.path?.startsWith('assets/')) paths.add(a.path);
        if (item.compare?.before?.startsWith('assets/')) paths.add(item.compare.before);
        if (item.compare?.after?.startsWith('assets/')) paths.add(item.compare.after);
      }
      if (sec.children) walk(sec.children);
    }
  };
  walk(board.sections ?? []);
  return paths;
}

function normalizeCollaborators(plan: SharedCloudPlan): PlanningCollaborator[] | undefined {
  if (Array.isArray(plan.collaborators) && plan.collaborators.length > 0) {
    return plan.collaborators.map((c) => ({
      userId: c.userId,
      displayName: c.displayName || c.email,
      email: c.email,
      avatarUrl: c.avatarUrl ?? null,
      color: c.color || deterministicCollaboratorColor(c.userId || c.email),
      role: normalizeRole(c.role),
    }));
  }
  if (!Array.isArray(plan.memberPreview) || !plan.memberPreview.length) return undefined;
  return plan.memberPreview
    .filter((m) => typeof m.email === 'string' && m.email.trim())
    .map((m) => {
      const email = m.email!.trim();
      return {
        userId: email,
        displayName: m.name?.trim() || email,
        email,
        avatarUrl: m.avatarUrl ?? null,
        color: deterministicCollaboratorColor(email),
        role: normalizeRole(m.role ?? 'editor'),
      };
    });
}

function normalizeRole(value: unknown): SharedPlanRole {
  return value === 'owner' || value === 'editor' || value === 'viewer' ? value : 'viewer';
}

function hydrateBoard(plan: SharedCloudPlan): PlanningBoard {
  return { ...(plan.board || { schemaVersion: 2, sections: [] }), planId: plan.id, updatedAt: plan.updatedAt };
}

function stripBoardMetadata(board: PlanningBoard): Omit<PlanningBoard, 'planId' | 'updatedAt'> {
  const { planId: _planId, updatedAt: _updatedAt, boardHealth: _health, ...rest } = board;
  return rest;
}

function boardsEqual(
  a: Omit<PlanningBoard, 'planId' | 'updatedAt'> | null | undefined,
  b: Omit<PlanningBoard, 'planId' | 'updatedAt'> | null | undefined,
): boolean {
  const normA = a ?? { schemaVersion: 1, sections: [] };
  const normB = b ?? { schemaVersion: 1, sections: [] };
  return JSON.stringify(normA) === JSON.stringify(normB);
}

function researchEqual(a: SharedPlanResearchNote[], b: SharedPlanResearchNote[]): boolean {
  if (a.length !== b.length) return false;
  const sortNotes = (notes: SharedPlanResearchNote[]) =>
    [...notes].sort((x, y) => x.path.localeCompare(y.path));
  const sa = sortNotes(a);
  const sb = sortNotes(b);
  for (let i = 0; i < sa.length; i += 1) {
    if (sa[i].path !== sb[i].path || sa[i].markdown !== sb[i].markdown) return false;
  }
  return true;
}

export class SharedPlanSyncService {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly bgSyncInFlight = new Set<string>();
  private readonly eventSubscribers = new Map<string, Set<(event: SharedPlanSyncEvent) => void>>();
  private readonly eventPollers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly debouncedPushes = new Map<string, {
    timer: ReturnType<typeof setTimeout>;
    userId: string;
    token: string;
    workspaceId: string;
    sharedPlanId: string;
    resolvers: Array<{ resolve: (result: SharedPushResult) => void; reject: (error: unknown) => void }>;
  }>();

  constructor(
    private readonly sqlite: Database.Database,
    private readonly store: PlanningStore,
    private readonly auth: AtrisAuthService,
  ) {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS planning_shared_sync_state (
        user_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        shared_plan_id TEXT NOT NULL,
        local_plan_id TEXT,
        mirror_managed INTEGER NOT NULL DEFAULT 0,
        last_synced_revision INTEGER,
        role TEXT,
        title TEXT,
        updated_at TEXT,
        pending_ops INTEGER NOT NULL DEFAULT 0,
        last_synced_at TEXT,
        base_board_json TEXT,
        PRIMARY KEY (user_id, workspace_id, shared_plan_id)
      );
      CREATE INDEX IF NOT EXISTS idx_planning_shared_sync_ws_local
        ON planning_shared_sync_state(workspace_id, local_plan_id);
      CREATE INDEX IF NOT EXISTS idx_planning_shared_sync_ws_shared
        ON planning_shared_sync_state(workspace_id, shared_plan_id);
    `);
    const cols = new Set(
      (this.sqlite.prepare("PRAGMA table_info('planning_shared_sync_state')").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!cols.has('pending_ops')) {
      this.sqlite.exec('ALTER TABLE planning_shared_sync_state ADD COLUMN pending_ops INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.has('last_synced_at')) {
      this.sqlite.exec('ALTER TABLE planning_shared_sync_state ADD COLUMN last_synced_at TEXT');
    }
    if (!cols.has('base_board_json')) {
      this.sqlite.exec('ALTER TABLE planning_shared_sync_state ADD COLUMN base_board_json TEXT');
    }
  }

  emitEvent(userId: string, workspaceId: string, sharedPlanId: string, event: SharedPlanSyncEvent): void {
    const key = `${userId}:${workspaceId}:${sharedPlanId}`;
    const listeners = this.eventSubscribers.get(key);
    if (!listeners?.size) return;
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Ignore broken subscriber callback
      }
    }
  }

  subscribePlanEvents(
    userId: string,
    token: string,
    workspaceId: string,
    sharedPlanId: string,
    onEvent: (event: SharedPlanSyncEvent) => void,
    pollIntervalMs = 2_000,
  ): () => void {
    const key = `${userId}:${workspaceId}:${sharedPlanId}`;
    let listeners = this.eventSubscribers.get(key);
    if (!listeners) {
      listeners = new Set();
      this.eventSubscribers.set(key, listeners);
    }
    listeners.add(onEvent);

    if (!this.eventPollers.has(key)) {
      let polling = false;
      const timer = setInterval(() => {
        if (polling) return;
        polling = true;
        void (async () => {
          try {
            const activeToken = this.auth.getActiveSessionToken(userId) ?? token;
            if (!activeToken) return;
            const prevState = this.readSyncState(userId, workspaceId, sharedPlanId);
            if ((prevState?.pending_ops ?? 0) > 0) {
              try {
                const flushed = await this.pushLocalToCloud(userId, activeToken, workspaceId, sharedPlanId);
                if (flushed.pushed) {
                  this.emitEvent(userId, workspaceId, sharedPlanId, {
                    type: 'plan_updated',
                    sharedPlanId,
                    revision: flushed.cloud.revision,
                    updatedAt: flushed.cloud.updatedAt,
                    sync: this.getSyncMetadata(userId, workspaceId, sharedPlanId),
                  });
                }
                return;
              } catch (err) {
                if (err instanceof PlanningError && err.statusCode === 409) {
                  this.emitEvent(userId, workspaceId, sharedPlanId, {
                    type: 'conflict',
                    sharedPlanId,
                    sync: this.getSyncMetadata(userId, workspaceId, sharedPlanId),
                    conflicts: (err as PlanningError & { conflicts?: BoardMergeConflict[] }).conflicts,
                  });
                }
                return;
              }
            }
            const cloud = await this.fetchCloudPlan(activeToken, sharedPlanId);
            if (prevState?.last_synced_revision !== cloud.revision) {
              const synced = await this.mirrorCloudToLocal(userId, workspaceId, cloud, { token: activeToken });
              this.emitEvent(userId, workspaceId, sharedPlanId, {
                type: 'plan_updated',
                sharedPlanId,
                revision: synced.revision,
                updatedAt: cloud.updatedAt,
                sync: synced.sync,
              });
            }
          } catch {
            // Transient offline / hub hiccup; retry on next tick
          } finally {
            polling = false;
          }
        })();
      }, pollIntervalMs);
      if (typeof timer === 'object' && timer && 'unref' in timer) {
        (timer as { unref?: () => void }).unref?.();
      }
      this.eventPollers.set(key, timer);
    }

    return () => {
      const current = this.eventSubscribers.get(key);
      if (!current) return;
      current.delete(onEvent);
      if (current.size === 0) {
        this.eventSubscribers.delete(key);
        const timer = this.eventPollers.get(key);
        if (timer) {
          clearInterval(timer);
          this.eventPollers.delete(key);
        }
      }
    };
  }

  getSyncMetadata(userId: string, workspaceId: string, sharedPlanId: string): PlanningSyncMetadata {
    const state = this.readSyncState(userId, workspaceId, sharedPlanId);
    return {
      mode: 'auto',
      lastSyncedAt: state?.last_synced_at ?? state?.updated_at ?? null,
      serverRevision: state?.last_synced_revision ?? null,
      pendingOps: state?.pending_ops ?? 0,
    };
  }

  incrementPendingOps(userId: string, workspaceId: string, sharedPlanId: string): number {
    this.sqlite
      .prepare(
        'UPDATE planning_shared_sync_state SET pending_ops = COALESCE(pending_ops, 0) + 1 WHERE user_id = ? AND workspace_id = ? AND shared_plan_id = ?',
      )
      .run(userId, workspaceId, sharedPlanId);
    const next = this.readSyncState(userId, workspaceId, sharedPlanId)?.pending_ops ?? 1;
    this.emitEvent(userId, workspaceId, sharedPlanId, {
      type: 'sync_state',
      sharedPlanId,
      sync: this.getSyncMetadata(userId, workspaceId, sharedPlanId),
    });
    return next;
  }

  /**
   * Resolve a verified PlanningBoardAuthor from the active authenticated AtrisHub session.
   * Never trusts client-supplied names or IDs.
   */
  resolveActorForMcp(userId?: string, agentModel?: string): PlanningBoardAuthor | undefined {
    const details = userId
      ? this.auth.getActiveSession(userId)
      : this.auth.getLatestActiveSessionDetails();
    if (!details?.session?.user?.id) return undefined;
    const user = details.session.user;
    const name = typeof user.name === 'string' && user.name.trim() ? user.name.trim() : undefined;
    const email = typeof user.email === 'string' && user.email.trim() ? user.email.trim() : undefined;
    const avatarUrl = typeof user.avatarUrl === 'string' && user.avatarUrl.trim() ? user.avatarUrl.trim() : null;
    return {
      userId: user.id,
      displayName: name || email || user.id,
      avatarUrl,
      ...(agentModel ? { agentModel } : {}),
    };
  }

  private withSyncLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    this.locks.set(key, next);
    return next.finally(() => {
      if (this.locks.get(key) === next) this.locks.delete(key);
    });
  }

  private hasWorkspaceLinksTable(): boolean {
    try {
      const row = this.sqlite
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'planning_workspace_links'")
        .get();
      return Boolean(row);
    } catch {
      return false;
    }
  }

  private readSyncState(userId: string, workspaceId: string, sharedPlanId: string): SyncStateRow | undefined {
    return this.sqlite
      .prepare<[string, string, string], SyncStateRow>(
        'SELECT * FROM planning_shared_sync_state WHERE user_id = ? AND workspace_id = ? AND shared_plan_id = ?',
      )
      .get(userId, workspaceId, sharedPlanId);
  }

  private upsertSyncState(input: {
    userId: string;
    workspaceId: string;
    sharedPlanId: string;
    localPlanId: string | null;
    mirrorManaged: boolean;
    lastSyncedRevision: number | null;
    role: SharedPlanRole;
    title: string;
    updatedAt: string;
    pendingOps?: number;
    lastSyncedAt?: string | null;
    baseBoardJson?: string | null;
  }): void {
    this.sqlite
      .prepare(
        `INSERT INTO planning_shared_sync_state (
          user_id, workspace_id, shared_plan_id, local_plan_id,
          mirror_managed, last_synced_revision, role, title, updated_at,
          pending_ops, last_synced_at, base_board_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, workspace_id, shared_plan_id) DO UPDATE SET
          local_plan_id = excluded.local_plan_id,
          mirror_managed = excluded.mirror_managed,
          last_synced_revision = excluded.last_synced_revision,
          role = excluded.role,
          title = excluded.title,
          updated_at = excluded.updated_at,
          pending_ops = excluded.pending_ops,
          last_synced_at = excluded.last_synced_at,
          base_board_json = COALESCE(excluded.base_board_json, planning_shared_sync_state.base_board_json)`,
      )
      .run(
        input.userId,
        input.workspaceId,
        input.sharedPlanId,
        input.localPlanId,
        input.mirrorManaged ? 1 : 0,
        input.lastSyncedRevision,
        input.role,
        input.title,
        input.updatedAt,
        input.pendingOps ?? 0,
        input.lastSyncedAt ?? new Date().toISOString(),
        input.baseBoardJson ?? null,
      );
  }

  private findLinkByUser(userId: string, workspaceId: string, sharedPlanId: string): LinkRow | undefined {
    if (!this.hasWorkspaceLinksTable()) return undefined;
    return this.sqlite
      .prepare<[string, string, string], LinkRow>(
        'SELECT user_id, workspace_id, shared_plan_id, local_plan_id FROM planning_workspace_links WHERE user_id = ? AND workspace_id = ? AND shared_plan_id = ?',
      )
      .get(userId, workspaceId, sharedPlanId);
  }

  private findLinkInWorkspace(workspaceId: string, idOrLocal: string): LinkRow | undefined {
    if (!this.hasWorkspaceLinksTable()) return undefined;
    const rows = this.sqlite
      .prepare<[string, string, string], LinkRow>(
        'SELECT user_id, workspace_id, shared_plan_id, local_plan_id FROM planning_workspace_links WHERE workspace_id = ? AND (shared_plan_id = ? OR local_plan_id = ?)',
      )
      .all(workspaceId, idOrLocal, idOrLocal);
    if (!rows.length) return undefined;
    const latest = this.auth.getLatestActiveSession();
    if (latest) {
      const preferred = rows.find((row) => row.user_id === latest.userId);
      if (preferred) return preferred;
    }
    return rows[0];
  }

  private bindLocalPlanToLink(userId: string, workspaceId: string, sharedPlanId: string, localPlanId: string): void {
    if (!this.hasWorkspaceLinksTable()) return;
    try {
      this.sqlite
        .prepare(
          'UPDATE planning_workspace_links SET local_plan_id = ? WHERE user_id = ? AND workspace_id = ? AND shared_plan_id = ? AND (local_plan_id IS NULL OR local_plan_id != ?)',
        )
        .run(localPlanId, userId, workspaceId, sharedPlanId, localPlanId);
    } catch {
      // Unique index conflict if another link already binds this localPlanId; keep existing link intact.
    }
  }

  async fetchCloudPlan(token: string, sharedPlanId: string): Promise<SharedCloudPlan> {
    const response = await this.auth.planningShare(token, 'GET', new URLSearchParams({ id: sharedPlanId }));
    if (response.status !== 200) {
      throw new PlanningError('The shared plan is unavailable.', response.status);
    }
    const plan = response.body as SharedCloudPlan;
    if (
      plan?.id !== sharedPlanId
      || typeof plan.markdown !== 'string'
      || !Array.isArray(plan.research)
      || !['owner', 'editor', 'viewer'].includes(plan.role)
      || !Number.isSafeInteger(plan.revision)
    ) {
      throw new PlanningError('AtrisHub returned an invalid plan.', 502);
    }
    if (plan.board) validatePlanningBoard(hydrateBoard(plan), sharedPlanId);
    return plan;
  }

  private async syncRemoteAssetsToLocal(
    token: string | null,
    workspaceId: string,
    sharedPlanId: string,
    localPlanId: string,
    remoteAssets: SharedPlanAssetEntry[] | undefined,
  ): Promise<string[]> {
    if (!token || !remoteAssets?.length) return [];
    const downloaded: string[] = [];
    for (const asset of remoteAssets) {
      if (!asset?.path?.startsWith('assets/')) continue;
      let needsDownload = true;
      try {
        const existing = this.store.readAssetBytes(workspaceId, localPlanId, asset.path);
        if (!asset.digest || existing.sha256 === asset.digest.toLowerCase()) {
          needsDownload = false;
        }
      } catch {
        needsDownload = true;
      }
      if (!needsDownload) continue;
      try {
        const response = await this.auth.planningShareAsset(token, sharedPlanId, asset.path);
        if (!response.ok) continue;
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!bytes.length || bytes.length > MAX_SHARED_ASSET_BYTES) continue;
        this.store.importAssetBuffer(workspaceId, localPlanId, {
          filename: path.basename(asset.path),
          exactPath: asset.path,
          mimeType: asset.mimeType,
          bytes,
          overwriteIfSameOrExact: true,
        });
        downloaded.push(asset.path);
      } catch {
        // Best-effort asset blob download; never break text/board mirror sync
      }
    }
    return downloaded;
  }

  private async uploadMissingAssetsToCloud(
    token: string,
    workspaceId: string,
    sharedPlanId: string,
    localPlanId: string,
    remoteAssets: SharedPlanAssetEntry[] | undefined,
    localBoard: Omit<PlanningBoard, 'planId' | 'updatedAt'> | null | undefined,
  ): Promise<string[]> {
    const remoteByPath = new Map<string, string | undefined>();
    for (const asset of remoteAssets ?? []) {
      if (asset?.path) remoteByPath.set(asset.path, asset.digest?.toLowerCase());
    }
    const candidatePaths = new Set<string>(collectBoardAssetPaths(localBoard));
    try {
      for (const file of this.store.listFiles(workspaceId, localPlanId)) {
        if (file.path.startsWith('assets/')) candidatePaths.add(file.path);
      }
    } catch {
      // Ignore listing error
    }
    const uploaded: string[] = [];
    for (const assetPath of candidatePaths) {
      try {
        const { bytes, sha256 } = this.store.readAssetBytes(workspaceId, localPlanId, assetPath);
        if (!bytes.length || bytes.length > MAX_SHARED_ASSET_BYTES) continue;
        if (remoteByPath.has(assetPath)) {
          const remoteDigest = remoteByPath.get(assetPath);
          if (!remoteDigest || remoteDigest === sha256) continue;
        }
        const res = await this.auth.planningShareAsset(token, sharedPlanId, assetPath, bytes);
        if (res.ok || res.status === 201 || res.status === 200) {
          uploaded.push(assetPath);
          remoteByPath.set(assetPath, sha256);
        }
      } catch {
        // Continue uploading remaining eligible assets
      }
    }
    return uploaded;
  }

  /**
   * Ensure a local mirror plan exists on disk for the linked shared plan and
   * write the cloud plan's latest markdown, research notes, board, and sha256 assets to disk.
   */
  async mirrorCloudToLocal(
    userId: string,
    workspaceId: string,
    plan: SharedCloudPlan,
    options?: { force?: boolean; token?: string },
  ): Promise<SharedMirrorSyncResult> {
    return this.withSyncLock(`${workspaceId}:${plan.id}`, async () => {
      const link = this.findLinkByUser(userId, workspaceId, plan.id);
      const state = this.readSyncState(userId, workspaceId, plan.id);
      let localPlanId = link?.local_plan_id ?? state?.local_plan_id ?? null;
      let mirrorManaged = state ? state.mirror_managed === 1 : false;

      // Verify existing local plan still exists on disk
      if (localPlanId) {
        try {
          const existingDoc = this.store.get(workspaceId, localPlanId);
          mirrorManaged = existingDoc.sharedMirror === true;
        } catch {
          localPlanId = null;
        }
      }

      // Auto-provision a collaborator mirror plan if none is bound
      if (!localPlanId) {
        const candidateId = `shared-${plan.id}`;
        try {
          const existingMirror = this.store.get(workspaceId, candidateId);
          localPlanId = existingMirror.id;
          mirrorManaged = existingMirror.sharedMirror === true;
        } catch {
          const created = this.store.create(workspaceId, {
            id: candidateId,
            title: plan.title,
            content: plan.markdown,
            sharedMirror: true,
          });
          localPlanId = created.id;
          mirrorManaged = true;
        }
        this.bindLocalPlanToLink(userId, workspaceId, plan.id, localPlanId);
      }

      const targetLocalId = localPlanId;
      const syncToken = options?.token ?? this.auth.getActiveSessionToken(userId);
      const downloadedAssets = await this.syncRemoteAssetsToLocal(
        syncToken,
        workspaceId,
        plan.id,
        targetLocalId,
        plan.assets,
      );

      const syncedAt = new Date().toISOString();
      const pendingOps = options?.force === true ? 0 : (state?.pending_ops ?? 0);
      const syncMeta: PlanningSyncMetadata = {
        mode: 'auto',
        lastSyncedAt: syncedAt,
        serverRevision: plan.revision,
        pendingOps,
      };
      const collaborators = normalizeCollaborators(plan);

      await this.store.withPlanLock(workspaceId, targetLocalId, () => {
        const meta = this.store.get(workspaceId, targetLocalId);
        const revisionChanged =
          options?.force === true
          || state?.last_synced_revision === null
          || state?.last_synced_revision === undefined
          || state.last_synced_revision !== plan.revision;

        this.store.update(workspaceId, targetLocalId, {
          ...(meta.title !== plan.title ? { title: plan.title } : {}),
          ...(meta.status !== plan.status ? { status: plan.status } : {}),
          ...(collaborators ? { collaborators } : {}),
          sync: syncMeta,
        });

        // Sync plan.md: overwrite existing file only when cloud revision advanced (or forced);
        // when revision is unchanged, only materialize if missing so unpushed local edits are never reverted by polling.
        let currentPlanDoc: { content: string; revision: string } | null = null;
        try {
          currentPlanDoc = this.store.readDocument(workspaceId, targetLocalId, 'plan.md');
        } catch {
          currentPlanDoc = null;
        }
        if (!currentPlanDoc || (revisionChanged && currentPlanDoc.content !== plan.markdown)) {
          this.store.writeDocument(workspaceId, targetLocalId, {
            path: 'plan.md',
            content: plan.markdown,
            expectedRevision: currentPlanDoc?.revision ?? null,
          });
        }

        // Sync research/*.md files (preserve unpushed local edits when cloud revision is unchanged)
        const cloudResearchPaths = new Set<string>();
        for (const note of plan.research ?? []) {
          cloudResearchPaths.add(note.path);
          let currentNote: { content: string; revision: string } | null = null;
          try {
            currentNote = this.store.readDocument(workspaceId, targetLocalId, note.path);
          } catch {
            currentNote = null;
          }
          if (!currentNote || (revisionChanged && currentNote.content !== note.markdown)) {
            this.store.writeDocument(workspaceId, targetLocalId, {
              path: note.path,
              content: note.markdown,
              expectedRevision: currentNote?.revision ?? null,
            });
          }
        }

        // Prune deleted cloud research notes only when cloud revision advanced
        if (revisionChanged && (mirrorManaged || (state?.last_synced_revision != null && plan.revision > state.last_synced_revision))) {
          try {
            const localFiles = this.store.listFiles(workspaceId, targetLocalId);
            for (const file of localFiles) {
              if (file.path.startsWith('research/') && file.path.endsWith('.md') && !cloudResearchPaths.has(file.path)) {
                try {
                  this.store.deleteFile(workspaceId, targetLocalId, file.path);
                } catch {
                  // Best-effort cleanup of removed remote research note
                }
              }
            }
          } catch {
            // Ignore file listing issues during mirror sync
          }
        }

        // Sync board/board.json: materialize if missing, or update when cloud revision advanced
        if (plan.board) {
          const localBoardVersion = this.store.readBoard(workspaceId, targetLocalId);
          const localPortable = localBoardVersion ? stripBoardMetadata(localBoardVersion.board) : null;
          if (!localBoardVersion || (revisionChanged && !boardsEqual(localPortable, plan.board))) {
            this.store.writeBoard(workspaceId, targetLocalId, {
              board: {
                ...plan.board,
                schemaVersion: plan.board.schemaVersion ?? 2,
                planId: targetLocalId,
                updatedAt: plan.updatedAt || syncedAt,
              },
              expectedRevision: localBoardVersion?.revision ?? null,
              source: 'shared_sync',
              summary: `Synced shared plan revision v${plan.revision}`,
            });
          }
        }
      });

      this.upsertSyncState({
        userId,
        workspaceId,
        sharedPlanId: plan.id,
        localPlanId: targetLocalId,
        mirrorManaged,
        lastSyncedRevision: plan.revision,
        role: plan.role,
        title: plan.title,
        updatedAt: plan.updatedAt || syncedAt,
        pendingOps,
        lastSyncedAt: syncedAt,
        baseBoardJson: plan.board ? JSON.stringify(plan.board) : null,
      });

      return {
        sharedPlanId: plan.id,
        localPlanId: targetLocalId,
        revision: plan.revision,
        role: plan.role,
        mirrorManaged,
        planFilePath: this.store.resolvePlanFilePath(workspaceId, targetLocalId, 'plan.md'),
        downloadedAssets,
        sync: syncMeta,
      };
    });
  }

  /**
   * Coalesce rapid back-to-back local auto-saves into a single AtrisHub push.
   * Multiple calls within `delayMs` reset the timer and share the same final push promise.
   */
  scheduleDebouncedPush(
    userId: string,
    token: string,
    workspaceId: string,
    sharedPlanId: string,
    delayMs = 1_500,
  ): Promise<SharedPushResult> {
    const key = `${userId}:${workspaceId}:${sharedPlanId}`;
    return new Promise<SharedPushResult>((resolve, reject) => {
      const existing = this.debouncedPushes.get(key);
      if (existing) {
        clearTimeout(existing.timer);
        existing.token = token;
        existing.resolvers.push({ resolve, reject });
        existing.timer = setTimeout(() => {
          void this.flushDebouncedPush(userId, workspaceId, sharedPlanId).catch(() => undefined);
        }, Math.max(0, delayMs));
        if (typeof existing.timer === 'object' && existing.timer && 'unref' in existing.timer) {
          (existing.timer as { unref?: () => void }).unref?.();
        }
        return;
      }

      const entry = {
        timer: setTimeout(() => {
          void this.flushDebouncedPush(userId, workspaceId, sharedPlanId).catch(() => undefined);
        }, Math.max(0, delayMs)),
        userId,
        token,
        workspaceId,
        sharedPlanId,
        resolvers: [{ resolve, reject }],
      };
      if (typeof entry.timer === 'object' && entry.timer && 'unref' in entry.timer) {
        (entry.timer as { unref?: () => void }).unref?.();
      }
      this.debouncedPushes.set(key, entry);
    });
  }

  /**
   * Immediately execute a pending debounced push for `(userId, workspaceId, sharedPlanId)`.
   * Returns `null` if no debounced push is currently scheduled.
   */
  async flushDebouncedPush(
    userId: string,
    workspaceId: string,
    sharedPlanId: string,
  ): Promise<SharedPushResult | null> {
    const key = `${userId}:${workspaceId}:${sharedPlanId}`;
    const entry = this.debouncedPushes.get(key);
    if (!entry) return null;
    clearTimeout(entry.timer);
    this.debouncedPushes.delete(key);
    const activeToken = this.auth.getActiveSessionToken(entry.userId) ?? entry.token;
    try {
      const result = await this.pushLocalToCloud(
        entry.userId,
        activeToken,
        entry.workspaceId,
        entry.sharedPlanId,
      );
      for (const waiter of entry.resolvers) waiter.resolve(result);
      return result;
    } catch (error) {
      for (const waiter of entry.resolvers) waiter.reject(error);
      throw error;
    }
  }

  /**
   * Cancel all pending debounce timers and event pollers (for clean shutdown / tests).
   */
  dispose(): void {
    for (const entry of this.debouncedPushes.values()) {
      clearTimeout(entry.timer);
      for (const waiter of entry.resolvers) {
        waiter.reject(new PlanningError('Shared plan sync service disposed.', 499, 'SYNC_DISPOSED'));
      }
    }
    this.debouncedPushes.clear();
    for (const timer of this.eventPollers.values()) {
      clearInterval(timer);
    }
    this.eventPollers.clear();
    this.eventSubscribers.clear();
  }

  /**
   * Push local mirror changes (e.g., from PlanningChat, MCP tools, or offline queue) back to AtrisHub.
   * Automatically uploads missing referenced local assets and attempts section/item-level 3-way merge
   * when the cloud revision advanced concurrently.
   */
  async pushLocalToCloud(
    userId: string,
    token: string,
    workspaceId: string,
    sharedPlanId: string,
    explicitLocalPlanId?: string | null,
    expectedSharedRevision?: number | null,
    options?: { forceOverwrite?: boolean },
  ): Promise<SharedPushResult> {
    const debounceKey = `${userId}:${workspaceId}:${sharedPlanId}`;
    const pendingDebounce = this.debouncedPushes.get(debounceKey);
    if (pendingDebounce) {
      clearTimeout(pendingDebounce.timer);
      this.debouncedPushes.delete(debounceKey);
    }

    const pushPromise = this.withSyncLock(`${workspaceId}:${sharedPlanId}`, async () => {
      const cloud = await this.fetchCloudPlan(token, sharedPlanId);
      if (cloud.role === 'viewer') {
        throw new PlanningError('This plan is shared with view permission.', 403, 'SHARED_VIEW_ONLY');
      }
      const link = this.findLinkByUser(userId, workspaceId, sharedPlanId);
      const state = this.readSyncState(userId, workspaceId, sharedPlanId);
      const localPlanId = explicitLocalPlanId || link?.local_plan_id || state?.local_plan_id;
      if (!localPlanId) {
        throw new PlanningError('No local mirror is linked to this shared plan.', 404, 'LOCAL_MIRROR_MISSING');
      }

      const localMeta = this.store.get(workspaceId, localPlanId);
      const localPlanDoc = this.store.readDocument(workspaceId, localPlanId, 'plan.md');
      const localFiles = this.store.listFiles(workspaceId, localPlanId);
      const localResearch: SharedPlanResearchNote[] = [];
      for (const file of localFiles) {
        if (file.path.startsWith('research/') && file.path.endsWith('.md')) {
          try {
            const doc = this.store.readDocument(workspaceId, localPlanId, file.path);
            localResearch.push({ path: file.path, markdown: doc.content });
          } catch {
            // Skip unreadable research file
          }
        }
      }
      const localBoardVersion = this.store.readBoard(workspaceId, localPlanId);
      let localPortableBoard = localBoardVersion ? stripBoardMetadata(localBoardVersion.board) : cloud.board;
      const nextTitle = localMeta.title || cloud.title;
      const nextStatus = localMeta.status || cloud.status;
      let nextMarkdown = localPlanDoc.content;
      let nextResearch = localResearch;
      let autoMerged = false;
      let mergedNodes: string[] | undefined;

      const baseExpectedRev = expectedSharedRevision ?? state?.last_synced_revision ?? null;
      if (!options?.forceOverwrite && baseExpectedRev != null && cloud.revision !== baseExpectedRev) {
        // Attempt section/item-level 3-way merge when we have a stored base board snapshot
        // and plan.md / research did not diverge with conflicting remote text edits.
        let baseBoardPortable: Omit<PlanningBoard, 'planId' | 'updatedAt'> | null = null;
        if (state?.base_board_json) {
          try {
            baseBoardPortable = JSON.parse(state.base_board_json) as Omit<PlanningBoard, 'planId' | 'updatedAt'>;
          } catch {
            baseBoardPortable = null;
          }
        }
        const markdownDiverged = localPlanDoc.content !== cloud.markdown;
        const researchDiverged = !researchEqual(localResearch, cloud.research ?? []);
        if (baseBoardPortable && localBoardVersion && cloud.board && !markdownDiverged && !researchDiverged) {
          const baseFull: PlanningBoard = { ...baseBoardPortable, planId: localPlanId, updatedAt: '' };
          const remoteFull: PlanningBoard = { ...cloud.board, planId: localPlanId, updatedAt: cloud.updatedAt };
          const mergeResult = threeWayMergeBoards(baseFull, localBoardVersion.board, remoteFull);
          if (mergeResult.ok) {
            const savedMerged = this.store.writeBoard(workspaceId, localPlanId, {
              board: mergeResult.board,
              expectedRevision: localBoardVersion.revision,
              source: 'shared_3way_merge',
              summary: `Auto-merged with cloud v${cloud.revision}`,
            });
            localPortableBoard = stripBoardMetadata(savedMerged.board);
            nextMarkdown = cloud.markdown;
            nextResearch = cloud.research ?? [];
            autoMerged = true;
            mergedNodes = mergeResult.mergedNodes;
          } else {
            const err = Object.assign(
              new PlanningError(
                `The shared plan changed remotely (local mirror v${baseExpectedRev}, cloud v${cloud.revision}). Review conflicts before syncing.`,
                409,
                'REVISION_CONFLICT',
              ),
              {
                conflicts: mergeResult.conflicts,
                serverRevision: cloud.revision,
                localRevision: baseExpectedRev,
              },
            );
            throw err;
          }
        } else {
          const conflicts: BoardMergeConflict[] = [
            {
              target: 'board',
              reason: markdownDiverged
                ? `plan.md changed remotely (v${baseExpectedRev} → v${cloud.revision}).`
                : `Shared plan changed remotely (v${baseExpectedRev} → v${cloud.revision}).`,
            },
          ];
          const err = Object.assign(
            new PlanningError(
              `The shared plan changed remotely (local mirror v${baseExpectedRev}, cloud v${cloud.revision}). Sync the latest revision before pushing.`,
              409,
              'REVISION_CONFLICT',
            ),
            {
              conflicts,
              serverRevision: cloud.revision,
              localRevision: baseExpectedRev,
            },
          );
          throw err;
        }
      }

      // Upload any missing referenced/local assets before saving board to AtrisHub
      const uploadedAssets = await this.uploadMissingAssetsToCloud(
        token,
        workspaceId,
        sharedPlanId,
        localPlanId,
        cloud.assets,
        localPortableBoard,
      );

      const changed =
        nextTitle !== cloud.title
        || nextStatus !== cloud.status
        || nextMarkdown !== cloud.markdown
        || !researchEqual(nextResearch, cloud.research ?? [])
        || !boardsEqual(localPortableBoard, cloud.board);

      const planFilePath = this.store.resolvePlanFilePath(workspaceId, localPlanId, 'plan.md');
      const syncedAt = new Date().toISOString();
      if (!changed) {
        this.upsertSyncState({
          userId,
          workspaceId,
          sharedPlanId,
          localPlanId,
          mirrorManaged: localMeta.sharedMirror === true,
          lastSyncedRevision: cloud.revision,
          role: cloud.role,
          title: cloud.title,
          updatedAt: cloud.updatedAt,
          pendingOps: 0,
          lastSyncedAt: syncedAt,
          baseBoardJson: cloud.board ? JSON.stringify(cloud.board) : null,
        });
        this.store.update(workspaceId, localPlanId, {
          sync: { mode: 'auto', lastSyncedAt: syncedAt, serverRevision: cloud.revision, pendingOps: 0 },
        });
        return { cloud, pushed: false, uploadedAssets, localPlanId, planFilePath };
      }

      const payload = JSON.stringify({
        operationId: randomUUID(),
        title: nextTitle,
        status: nextStatus,
        markdown: nextMarkdown,
        research: nextResearch,
        ...(localPortableBoard ? { board: localPortableBoard } : {}),
      });
      const result = await this.auth.planningShare(
        token,
        'PUT',
        new URLSearchParams({ id: sharedPlanId }),
        payload,
        cloud.revision,
      );
      if (result.status !== 200) {
        const detail = result.body as { error?: string; code?: string } | null;
        throw new PlanningError(
          detail?.error || 'Could not sync local changes to the shared plan.',
          result.status === 412 ? 409 : result.status,
          detail?.code || (result.status === 412 ? 'REVISION_CONFLICT' : 'SHARED_SYNC_FAILED'),
        );
      }
      const { revision } = result.body as { revision: number };
      if (!Number.isSafeInteger(revision)) {
        throw new PlanningError('AtrisHub did not confirm the saved revision.', 502);
      }
      const updatedAt = new Date().toISOString();
      const updatedCloud: SharedCloudPlan = {
        ...cloud,
        title: nextTitle,
        status: nextStatus,
        markdown: nextMarkdown,
        research: nextResearch,
        ...(localPortableBoard ? { board: localPortableBoard } : {}),
        revision,
        updatedAt,
        sync: { mode: 'auto', lastSyncedAt: updatedAt, serverRevision: revision, pendingOps: 0 },
      };
      this.upsertSyncState({
        userId,
        workspaceId,
        sharedPlanId,
        localPlanId,
        mirrorManaged: localMeta.sharedMirror === true,
        lastSyncedRevision: revision,
        role: cloud.role,
        title: nextTitle,
        updatedAt,
        pendingOps: 0,
        lastSyncedAt: updatedAt,
        baseBoardJson: localPortableBoard ? JSON.stringify(localPortableBoard) : null,
      });
      this.store.update(workspaceId, localPlanId, {
        sync: { mode: 'auto', lastSyncedAt: updatedAt, serverRevision: revision, pendingOps: 0 },
      });
      this.emitEvent(userId, workspaceId, sharedPlanId, {
        type: 'plan_updated',
        sharedPlanId,
        revision,
        updatedAt,
        sync: updatedCloud.sync,
      });
      return {
        cloud: updatedCloud,
        pushed: true,
        autoMerged,
        ...(mergedNodes ? { mergedNodes } : {}),
        uploadedAssets,
        localPlanId,
        planFilePath,
      };
    });

    try {
      const result = await pushPromise;
      if (pendingDebounce) {
        for (const waiter of pendingDebounce.resolvers) waiter.resolve(result);
      }
      return result;
    } catch (error) {
      if (pendingDebounce) {
        for (const waiter of pendingDebounce.resolvers) waiter.reject(error);
      }
      throw error;
    }
  }

  /**
   * Clean up an auto-managed collaborator mirror when unlinking a shared plan.
   * Never deletes a user-owned original local plan (sharedMirror !== true).
   */
  cleanupMirrorOnUnlink(
    userId: string,
    workspaceId: string,
    sharedPlanId: string,
    onBeforeDelete?: (workspaceId: string, planId: string) => void,
  ): void {
    const link = this.findLinkByUser(userId, workspaceId, sharedPlanId);
    const state = this.readSyncState(userId, workspaceId, sharedPlanId);
    const localPlanId = link?.local_plan_id ?? state?.local_plan_id ?? null;
    if (localPlanId) {
      const referencedByOtherUser = this.hasWorkspaceLinksTable()
        ? Boolean(
            this.sqlite
              .prepare(
                'SELECT 1 FROM planning_workspace_links WHERE workspace_id = ? AND local_plan_id = ? AND user_id != ? LIMIT 1',
              )
              .get(workspaceId, localPlanId, userId),
          )
        : false;
      if (!referencedByOtherUser) {
        try {
          const doc = this.store.get(workspaceId, localPlanId);
          if (doc.sharedMirror === true) {
            onBeforeDelete?.(workspaceId, localPlanId);
            this.store.deleteMirror(workspaceId, localPlanId);
          }
        } catch {
          // Mirror already removed or inaccessible; ignore
        }
      }
    }
    this.sqlite
      .prepare('DELETE FROM planning_shared_sync_state WHERE user_id = ? AND workspace_id = ? AND shared_plan_id = ?')
      .run(userId, workspaceId, sharedPlanId);
  }

  /**
   * Kick off best-effort background mirror updates whenever sidebar/library polling
   * discovers a newer cloud revision or a link without a local mirror yet.
   */
  syncStaleLinksInBackground(
    userId: string,
    token: string,
    workspaceId: string,
    links: Array<{ id: string; localPlanId: string | null; revision?: number; role: SharedPlanRole; title: string; updatedAt?: string }>,
  ): void {
    for (const item of links) {
      const state = this.readSyncState(userId, workspaceId, item.id);
      const localMissing = !item.localPlanId || !this.localPlanExists(workspaceId, item.localPlanId);
      const revisionStale =
        item.revision !== undefined
        && (state?.last_synced_revision === null || state?.last_synced_revision === undefined || state.last_synced_revision !== item.revision);
      if (!localMissing && !revisionStale) continue;

      const key = `${userId}:${workspaceId}:${item.id}`;
      if (this.bgSyncInFlight.has(key)) continue;
      this.bgSyncInFlight.add(key);
      void this.fetchCloudPlan(token, item.id)
        .then((plan) => this.mirrorCloudToLocal(userId, workspaceId, plan))
        .catch(() => undefined)
        .finally(() => {
          this.bgSyncInFlight.delete(key);
        });
    }
  }

  private localPlanExists(workspaceId: string, localPlanId: string): boolean {
    try {
      this.store.get(workspaceId, localPlanId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Check whether a localPlanId is backed by a read-only (`viewer`) shared plan link.
   * Scoped to the active signed-in user when known; fails closed if user identity is ambiguous.
   */
  isViewerMirror(workspaceId: string, localPlanId: string, userId?: string): boolean {
    try {
      const activeUserId = userId ?? this.auth.getLatestActiveSession()?.userId;
      if (activeUserId) {
        const row = this.sqlite
          .prepare<[string, string, string], { role: string | null }>(
            'SELECT role FROM planning_shared_sync_state WHERE workspace_id = ? AND local_plan_id = ? AND user_id = ? LIMIT 1',
          )
          .get(workspaceId, localPlanId, activeUserId);
        if (row) return row.role === 'viewer';
      }
      const anyViewer = this.sqlite
        .prepare<[string, string], { role: string | null }>(
          "SELECT role FROM planning_shared_sync_state WHERE workspace_id = ? AND local_plan_id = ? AND role = 'viewer' LIMIT 1",
        )
        .get(workspaceId, localPlanId);
      return Boolean(anyViewer);
    } catch {
      return false;
    }
  }

  /**
   * List all local and linked shared plans in a workspace for the `plan_list` MCP tool.
   */
  listWorkspacePlans(
    workspaceId: string,
    options?: { activeHandoffPlanId?: string; restrictedPlanId?: string },
  ): WorkspacePlanListItem[] {
    const normalizedHandoff = options?.activeHandoffPlanId?.replace(/^shared:/, '');
    const localPlans = this.store.list(workspaceId);
    const links: LinkRow[] = this.hasWorkspaceLinksTable()
      ? (this.sqlite
          .prepare<[string], LinkRow>(
            'SELECT user_id, workspace_id, shared_plan_id, local_plan_id FROM planning_workspace_links WHERE workspace_id = ?',
          )
          .all(workspaceId) as LinkRow[])
      : [];

    // Deduplicate links by shared_plan_id (preferring latest active session user)
    const latestUserId = this.auth.getLatestActiveSession()?.userId;
    const linkBySharedId = new Map<string, LinkRow>();
    for (const link of links) {
      const existing = linkBySharedId.get(link.shared_plan_id);
      if (!existing || (latestUserId && link.user_id === latestUserId)) {
        linkBySharedId.set(link.shared_plan_id, link);
      }
    }

    const linkByLocalId = new Map<string, LinkRow>();
    for (const link of linkBySharedId.values()) {
      if (link.local_plan_id) linkByLocalId.set(link.local_plan_id, link);
    }

    const items: WorkspacePlanListItem[] = [];
    const emittedShared = new Set<string>();

    for (const local of localPlans) {
      const link = linkByLocalId.get(local.id);
      if (link) {
        emittedShared.add(link.shared_plan_id);
        const state = this.readSyncState(link.user_id, workspaceId, link.shared_plan_id);
        items.push({
          id: link.shared_plan_id,
          planId: link.shared_plan_id,
          localPlanId: local.id,
          sharedPlanId: link.shared_plan_id,
          title: state?.title || local.title,
          source: 'shared',
          role: normalizeRole(state?.role ?? 'owner'),
          sharedRevision: state?.last_synced_revision ?? null,
          updatedAt: state?.updated_at || local.updatedAt,
          planFilePath: this.store.resolvePlanFilePath(workspaceId, local.id, 'plan.md'),
          ...(normalizedHandoff && (normalizedHandoff === link.shared_plan_id || normalizedHandoff === local.id)
            ? { isActiveHandoff: true }
            : {}),
        });
      } else {
        items.push({
          id: local.id,
          planId: local.id,
          localPlanId: local.id,
          sharedPlanId: null,
          title: local.title,
          source: 'local',
          updatedAt: local.updatedAt,
          planFilePath: this.store.resolvePlanFilePath(workspaceId, local.id, 'plan.md'),
          ...(normalizedHandoff === local.id ? { isActiveHandoff: true } : {}),
        });
      }
    }

    for (const link of linkBySharedId.values()) {
      if (emittedShared.has(link.shared_plan_id)) continue;
      const state = this.readSyncState(link.user_id, workspaceId, link.shared_plan_id);
      const localId = link.local_plan_id ?? state?.local_plan_id ?? null;
      let localTitle: string | undefined;
      let localUpdatedAt: string | undefined;
      if (localId) {
        try {
          const doc = this.store.get(workspaceId, localId);
          localTitle = doc.title;
          localUpdatedAt = doc.updatedAt;
        } catch {
          // Mirror not yet materialized on disk
        }
      }
      items.push({
        id: link.shared_plan_id,
        planId: link.shared_plan_id,
        localPlanId: localId,
        sharedPlanId: link.shared_plan_id,
        title: state?.title || localTitle || `Shared plan ${link.shared_plan_id.slice(0, 8)}`,
        source: 'shared',
        role: normalizeRole(state?.role ?? 'editor'),
        sharedRevision: state?.last_synced_revision ?? null,
        updatedAt: state?.updated_at || localUpdatedAt,
        planFilePath: localId ? this.store.resolvePlanFilePath(workspaceId, localId, 'plan.md') : null,
        ...(normalizedHandoff && (normalizedHandoff === link.shared_plan_id || (localId && normalizedHandoff === localId))
          ? { isActiveHandoff: true }
          : {}),
      });
    }

    if (options?.restrictedPlanId) {
      const target = options.restrictedPlanId.replace(/^shared:/, '');
      return items.filter((item) => item.planId === target || item.localPlanId === target || item.sharedPlanId === target);
    }

    return items;
  }

  /**
   * Resolve a plan ID (shared UUID, local ID, or omitted default) for MCP tool execution.
   * For shared plans, performs a live AtrisHub pull & mirror update when authenticated,
   * falling back to the on-disk mirror if offline.
   */
  async resolveForMcp(
    workspaceId: string,
    requestedPlanId: string | undefined,
    options: { activeHandoffPlanId?: string; allowWorkspacePlanSwitch: boolean; isWrite?: boolean },
  ): Promise<ResolvedMcpPlanTarget> {
    const rawCandidate = requestedPlanId?.trim() || undefined;
    const cleaned = rawCandidate ? rawCandidate.replace(/^shared:/, '') : undefined;

    if (!cleaned) {
      if (!options.allowWorkspacePlanSwitch) {
        throw new PlanningError('Both workspaceId and planId are required for planning tools.', 400);
      }
      if (options.activeHandoffPlanId) {
        return this.resolveForMcp(workspaceId, options.activeHandoffPlanId, {
          ...options,
          activeHandoffPlanId: undefined,
        });
      }
      const available = this.listWorkspacePlans(workspaceId);
      if (available.length === 1) {
        return this.resolveForMcp(workspaceId, available[0].planId, {
          ...options,
          activeHandoffPlanId: undefined,
        });
      }
      if (available.length === 0) {
        throw new PlanningError('No plans exist in this workspace.', 404, 'PLANNING_NOT_FOUND');
      }
      throw new PlanningError(
        `Multiple plans exist in this workspace (${available.map((item) => `${item.title}: ${item.planId}`).join(', ')}). Call plan_list and pass planId.`,
        400,
        'PLAN_ID_REQUIRED',
      );
    }

    const link = this.findLinkInWorkspace(workspaceId, cleaned);
    if (link) {
      const state = this.readSyncState(link.user_id, workspaceId, link.shared_plan_id);
      const token = this.auth.getActiveSessionToken(link.user_id);
      let localPlanId = link.local_plan_id ?? state?.local_plan_id ?? null;
      let role: SharedPlanRole = normalizeRole(state?.role ?? (link.local_plan_id ? 'owner' : 'editor'));
      let sharedRevision: number | null = state?.last_synced_revision ?? null;
      let syncedLive = false;

      if (token) {
        try {
          const livePlan = await this.fetchCloudPlan(token, link.shared_plan_id);
          const synced = await this.mirrorCloudToLocal(link.user_id, workspaceId, livePlan);
          localPlanId = synced.localPlanId;
          role = synced.role;
          sharedRevision = synced.revision;
          syncedLive = true;
        } catch (error) {
          // If AtrisHub explicitly rejected access (403/404), surface that instead of stale mirror
          if (error instanceof PlanningError && (error.statusCode === 403 || error.statusCode === 404)) {
            throw error;
          }
          // Otherwise (offline / transient 5xx), fall back to disk mirror if available
        }
      }

      if (options.isWrite && role === 'viewer') {
        throw new PlanningError('This shared plan is read-only (viewer permission).', 403, 'SHARED_VIEW_ONLY');
      }
      if (options.isWrite && !token) {
        throw new PlanningError('Reconnect to AtrisHub to save changes to this shared plan.', 503, 'SHARING_UNAVAILABLE');
      }

      if (!localPlanId || !this.localPlanExists(workspaceId, localPlanId)) {
        throw new PlanningError(
          'Shared plan is linked to this workspace but has not been synced to disk yet. Reconnect to AtrisHub or open the plan once to sync.',
          503,
          'SHARED_MIRROR_UNAVAILABLE',
        );
      }

      return {
        kind: 'shared',
        userId: link.user_id,
        sharedPlanId: link.shared_plan_id,
        localPlanId,
        role,
        sharedRevision,
        syncedLive,
        planFilePath: this.store.resolvePlanFilePath(workspaceId, localPlanId, 'plan.md'),
      };
    }

    // If caller passed a UUID that isn't linked yet, still check local store (some local plans use UUIDs!)
    if (UUID_PATTERN.test(cleaned) && !this.localPlanExists(workspaceId, cleaned)) {
      throw new PlanningError(
        'Plan not found in this workspace. If this is a shared plan, link it to this workspace first or call plan_list to see available plans.',
        404,
        'PLANNING_NOT_FOUND',
      );
    }

    return {
      kind: 'local',
      localPlanId: cleaned,
      planFilePath: this.store.resolvePlanFilePath(workspaceId, cleaned, 'plan.md'),
    };
  }

  /**
   * Push an MCP write on a shared plan's local mirror immediately back to AtrisHub.
   * When offline/unavailable, queues the change in pendingOps so it auto-syncs on reconnect.
   */
  async syncAfterMcpWrite(
    workspaceId: string,
    target: Extract<ResolvedMcpPlanTarget, { kind: 'shared' }>,
  ): Promise<{ sharedRevision: number | null; queuedOffline?: boolean; pendingOps?: number; autoMerged?: boolean }> {
    const token = this.auth.getActiveSessionToken(target.userId);
    if (!token) {
      const pendingOps = this.incrementPendingOps(target.userId, workspaceId, target.sharedPlanId);
      return { sharedRevision: target.sharedRevision, queuedOffline: true, pendingOps };
    }
    try {
      const result = await this.pushLocalToCloud(
        target.userId,
        token,
        workspaceId,
        target.sharedPlanId,
        target.localPlanId,
        target.sharedRevision,
      );
      return { sharedRevision: result.cloud.revision, autoMerged: result.autoMerged };
    } catch (error) {
      if (error instanceof PlanningError && error.statusCode >= 500) {
        const pendingOps = this.incrementPendingOps(target.userId, workspaceId, target.sharedPlanId);
        return { sharedRevision: target.sharedRevision, queuedOffline: true, pendingOps };
      }
      throw error;
    }
  }

  /**
   * Upload a newly attached local asset to AtrisHub (or queue offline if disconnected).
   */
  async syncAttachedAsset(
    workspaceId: string,
    target: Extract<ResolvedMcpPlanTarget, { kind: 'shared' }>,
    assetPath: string,
    bytes: Buffer,
  ): Promise<{ synced: boolean; pendingOps: number }> {
    const token = this.auth.getActiveSessionToken(target.userId);
    if (!token) {
      const pendingOps = this.incrementPendingOps(target.userId, workspaceId, target.sharedPlanId);
      return { synced: false, pendingOps };
    }
    try {
      const response = await this.auth.planningShareAsset(token, target.sharedPlanId, assetPath, bytes);
      if (response.ok || response.status === 200 || response.status === 201) {
        return { synced: true, pendingOps: this.getSyncMetadata(target.userId, workspaceId, target.sharedPlanId).pendingOps };
      }
      if (response.status >= 500) {
        const pendingOps = this.incrementPendingOps(target.userId, workspaceId, target.sharedPlanId);
        return { synced: false, pendingOps };
      }
      return { synced: false, pendingOps: this.getSyncMetadata(target.userId, workspaceId, target.sharedPlanId).pendingOps };
    } catch {
      const pendingOps = this.incrementPendingOps(target.userId, workspaceId, target.sharedPlanId);
      return { synced: false, pendingOps };
    }
  }
}

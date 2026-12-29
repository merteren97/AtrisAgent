import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AtrisAuthService } from './auth';
import {
  PlanningError,
  validatePlanningBoard,
  type PlanningBoard,
  type PlanningFile,
  type PlanningStore,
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
  assets?: PlanningFile[];
  memberCount?: number;
  memberPreview?: SharedPlanMemberPreview[];
}

export interface SharedMirrorSyncResult {
  sharedPlanId: string;
  localPlanId: string;
  revision: number;
  role: SharedPlanRole;
  mirrorManaged: boolean;
  planFilePath: string | null;
}

export interface SharedPushResult {
  cloud: SharedCloudPlan;
  pushed: boolean;
  localPlanId: string;
  planFilePath: string | null;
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
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeRole(value: unknown): SharedPlanRole {
  return value === 'owner' || value === 'editor' || value === 'viewer' ? value : 'viewer';
}

function hydrateBoard(plan: SharedCloudPlan): PlanningBoard {
  return { ...(plan.board || { schemaVersion: 1, sections: [] }), planId: plan.id, updatedAt: plan.updatedAt };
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
        PRIMARY KEY (user_id, workspace_id, shared_plan_id)
      );
      CREATE INDEX IF NOT EXISTS idx_planning_shared_sync_ws_local
        ON planning_shared_sync_state(workspace_id, local_plan_id);
      CREATE INDEX IF NOT EXISTS idx_planning_shared_sync_ws_shared
        ON planning_shared_sync_state(workspace_id, shared_plan_id);
    `);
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
  }): void {
    this.sqlite
      .prepare(
        `INSERT INTO planning_shared_sync_state (
          user_id, workspace_id, shared_plan_id, local_plan_id,
          mirror_managed, last_synced_revision, role, title, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, workspace_id, shared_plan_id) DO UPDATE SET
          local_plan_id = excluded.local_plan_id,
          mirror_managed = excluded.mirror_managed,
          last_synced_revision = excluded.last_synced_revision,
          role = excluded.role,
          title = excluded.title,
          updated_at = excluded.updated_at`,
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

  /**
   * Ensure a local mirror plan exists on disk for the linked shared plan and
   * write the cloud plan's latest markdown, research notes, and board to disk.
   */
  async mirrorCloudToLocal(
    userId: string,
    workspaceId: string,
    plan: SharedCloudPlan,
    options?: { force?: boolean },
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
      await this.store.withPlanLock(workspaceId, targetLocalId, () => {
        const meta = this.store.get(workspaceId, targetLocalId);
        const needsMetadataUpdate = meta.title !== plan.title || meta.status !== plan.status;
        const revisionChanged =
          options?.force === true
          || state?.last_synced_revision === null
          || state?.last_synced_revision === undefined
          || state.last_synced_revision !== plan.revision;

        if (needsMetadataUpdate) {
          this.store.update(workspaceId, targetLocalId, {
            title: plan.title,
            status: plan.status,
          });
        }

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
                planId: targetLocalId,
                updatedAt: plan.updatedAt || new Date().toISOString(),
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
        updatedAt: plan.updatedAt || new Date().toISOString(),
      });

      return {
        sharedPlanId: plan.id,
        localPlanId: targetLocalId,
        revision: plan.revision,
        role: plan.role,
        mirrorManaged,
        planFilePath: this.store.resolvePlanFilePath(workspaceId, targetLocalId, 'plan.md'),
      };
    });
  }

  /**
   * Push local mirror changes (e.g., from PlanningChat or MCP tools) back to AtrisHub.
   */
  async pushLocalToCloud(
    userId: string,
    token: string,
    workspaceId: string,
    sharedPlanId: string,
    explicitLocalPlanId?: string | null,
    expectedSharedRevision?: number | null,
  ): Promise<SharedPushResult> {
    return this.withSyncLock(`${workspaceId}:${sharedPlanId}`, async () => {
      const cloud = await this.fetchCloudPlan(token, sharedPlanId);
      if (cloud.role === 'viewer') {
        throw new PlanningError('This plan is shared with view permission.', 403, 'SHARED_VIEW_ONLY');
      }
      const link = this.findLinkByUser(userId, workspaceId, sharedPlanId);
      const state = this.readSyncState(userId, workspaceId, sharedPlanId);
      const baseExpectedRev = expectedSharedRevision ?? state?.last_synced_revision ?? null;
      if (baseExpectedRev != null && cloud.revision !== baseExpectedRev) {
        throw new PlanningError(
          `The shared plan changed remotely (local mirror v${baseExpectedRev}, cloud v${cloud.revision}). Sync the latest revision before pushing.`,
          409,
          'REVISION_CONFLICT',
        );
      }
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
      const localPortableBoard = localBoardVersion ? stripBoardMetadata(localBoardVersion.board) : cloud.board;
      const nextTitle = localMeta.title || cloud.title;
      const nextStatus = localMeta.status || cloud.status;

      const changed =
        nextTitle !== cloud.title
        || nextStatus !== cloud.status
        || localPlanDoc.content !== cloud.markdown
        || !researchEqual(localResearch, cloud.research ?? [])
        || !boardsEqual(localPortableBoard, cloud.board);

      const planFilePath = this.store.resolvePlanFilePath(workspaceId, localPlanId, 'plan.md');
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
        });
        return { cloud, pushed: false, localPlanId, planFilePath };
      }

      const payload = JSON.stringify({
        operationId: randomUUID(),
        title: nextTitle,
        status: nextStatus,
        markdown: localPlanDoc.content,
        research: localResearch,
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
        markdown: localPlanDoc.content,
        research: localResearch,
        ...(localPortableBoard ? { board: localPortableBoard } : {}),
        revision,
        updatedAt,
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
      });
      return { cloud: updatedCloud, pushed: true, localPlanId, planFilePath };
    });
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
   */
  async syncAfterMcpWrite(
    workspaceId: string,
    target: Extract<ResolvedMcpPlanTarget, { kind: 'shared' }>,
  ): Promise<{ sharedRevision: number }> {
    const token = this.auth.getActiveSessionToken(target.userId);
    if (!token) {
      throw new PlanningError('Reconnect to AtrisHub to save changes to this shared plan.', 503, 'SHARING_UNAVAILABLE');
    }
    const result = await this.pushLocalToCloud(
      target.userId,
      token,
      workspaceId,
      target.sharedPlanId,
      target.localPlanId,
      target.sharedRevision,
    );
    return { sharedRevision: result.cloud.revision };
  }
}

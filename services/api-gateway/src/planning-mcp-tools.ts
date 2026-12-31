import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSensitiveValue } from '@atris-agent-code/event-bus';
import { ActionBroker } from '@atris-agent-code/policy-engine';
import { boardEditContext } from './planning-board-edits';
import { applyDocumentPatches, parseDocumentPatches } from './planning-chat';
import type { PlanningBoardItem, PlanningBoardItemUsage, PlanningBoardSection, PlanningStore } from './planning-store';
import type { SharedPlanSyncService } from './shared-plan-sync';

export const PLANNING_MCP_TOOL_NAMES = [
  'plan_list',
  'plan_read',
  'plan_patch',
  'board_read',
  'board_edit',
  'plan_history_list',
  'plan_repair',
  'plan_attach_asset',
  'plan_timeline_list',
] as const;

export type PlanningMcpToolName = (typeof PLANNING_MCP_TOOL_NAMES)[number];

const PLANNING_TOOL_SET = new Set<string>(PLANNING_MCP_TOOL_NAMES);
const VALID_PLANNING_ROLES = new Set(['orchestrator', 'builder', 'reviewer', 'researcher', 'qa']);
const actionBroker = new ActionBroker();

export const WORKSPACE_GET_RULES_SCHEMA = {
  name: 'workspace_get_rules',
  description: 'Read Atris workspace safety and agent concurrency policy for this runtime.',
  inputSchema: { type: 'object', properties: {} },
};

const boardStatus = { type: 'string', enum: ['idea', 'in-progress', 'review', 'done', 'blocked'] };
const boardSectionKinds = [
  'section',
  'timeline',
  'rules',
  'risks',
  'decisions',
  'metrics',
  'roadmap',
  'gallery',
  'comparison',
  'checklist',
  'research',
  'note',
] as const;
const boardItemMetaDescription =
  'Metadata (commitRef/branch/verdict/tags/usage/durationMs/rules/risks/decisions/metrics/roadmap). Full limits: atris_tools_find({name:"board_edit",describe:true}).';

export const PLANNING_MCP_DETAILED_DOCS: Record<string, string> = {
  board_edit: [
    'board_edit detailed schema & limits:',
    '- meta (optional structured object on section items):',
    '  {',
    '    commitRef?: string,',
    '    branch?: string,',
    '    testSummary?: string,',
    '    verdict?: "pass" | "warn" | "fail" | "info",',
    '    tags?: string[],',
    '    usage?: { inputTokens?, outputTokens?, cachedTokens?, reasoningTokens?, totalTokens?, costUsd?, model?, provider? },',
    '    durationMs?: number (0..2592000000),',
    '    startedAt?: string (ISO-8601),',
    '    severity?: "must" | "should" | "info",',
    '    scope?: string[] (<=16 items, <=48B each),',
    '    enforcement?: string (<=240B),',
    '    impact?: "low" | "medium" | "high" | "critical",',
    '    likelihood?: "low" | "medium" | "high",',
    '    mitigation?: string (<=1200B),',
    '    killSwitch?: string (<=1200B),',
    '    decisionState?: "proposed" | "accepted" | "superseded" | "rejected",',
    '    rationale?: string (<=1200B),',
    '    alternatives?: string[] (<=12 items, <=240B each),',
    '    metric?: { value: string, target?: string, unit?: string, trend?: "up" | "down" | "flat", progress?: 0..100 },',
    '    phase?: string (<=64B),',
    '    targetDate?: string (<=64B),',
    '    progress?: 0..100',
    '  }',
    '- Section kinds:',
    '  rules (standing policies/rules, NOT checklist), risks (risks & kill-switches), decisions (ADRs with rationale/alternatives), metrics (KPIs/test targets), roadmap (phases/milestones), timeline (chronological logs; auto-receives meta.usage/durationMs when available), checklist (actionable tasks), research (findings), gallery (images), comparison (before/after), note (freeform), section (generic).',
    '- Target "board" changes: title, summary, cover, coverFit, navLabel, versionLabel (<=64B), appearance.',
    '- Use bodyAppend to extend omitted text. Supply unique id & title for add_section/add_item. Use the returned revision for the next batch.',
  ].join('\n'),
};

export const PLANNING_MCP_TOOLS = [
  {
    name: 'plan_list',
    description: 'List local and linked shared plans in this workspace.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'plan_read',
    description: 'Read a plan document (plan.md or research/<file>.md) and its SHA-256 revision.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '"plan.md" or "research/<file>.md".' },
        planId: { type: 'string', description: 'Plan ID or shared UUID.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'plan_patch',
    description: 'Patch, append, or replace a plan document with OCC and backup.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '"plan.md" or "research/<file>.md".' },
        expectedRevision: { type: ['string', 'null'], description: 'Revision from plan_read (null if new).' },
        mode: { type: 'string', enum: ['patch', 'append', 'replace'] },
        patches: {
          type: 'array',
          description: '1-64 {find,replace} patches (mode="patch").',
          items: {
            type: 'object',
            properties: {
              find: { type: 'string' },
              replace: { type: 'string' },
            },
            required: ['find', 'replace'],
          },
        },
        content: { type: 'string', description: 'Markdown (append/replace).' },
        planId: { type: 'string' },
      },
      required: ['path', 'mode', 'expectedRevision'],
    },
  },
  {
    name: 'board_read',
    description: 'Read board (compact, sectionId, focusQuery, or full) with revision and health.',
    inputSchema: {
      type: 'object',
      properties: {
        focusQuery: { type: 'string', description: 'Bounded search context.' },
        sectionId: { type: 'string', description: 'Single section ID.' },
        compact: { type: 'boolean', description: 'Outline without item bodies.' },
        planId: { type: 'string' },
      },
    },
  },
  {
    name: 'board_edit',
    description: 'Apply incremental board edits with OCC.',
    inputSchema: {
      type: 'object',
      properties: {
        expectedRevision: { type: ['string', 'null'], description: 'Revision from board_read (null if new).' },
        edits: {
          type: 'array',
          minItems: 1, maxItems: 64,
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['update', 'add_section', 'add_item', 'delete', 'move'], default: 'update' },
              target: { type: 'string', enum: ['board', 'section', 'item'] },
              id: { type: 'string' },
              changes: {
                type: 'object',
                properties: {
                  versionLabel: { type: ['string', 'null'] },
                  kind: { type: 'string', enum: boardSectionKinds },
                  status: boardStatus,
                  meta: { type: 'object', description: boardItemMetaDescription },
                  attachments: { type: 'array' },
                },
              },
              section: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  kind: { type: 'string', enum: boardSectionKinds },
                },
              },
              item: {
                type: 'object',
                properties: {
                  status: boardStatus,
                  meta: { type: 'object', description: boardItemMetaDescription },
                  attachments: { type: 'array' },
                },
              },
              sectionId: { type: 'string' },
              parentId: { type: ['string', 'null'] },
              index: { type: 'integer', minimum: 0 },
            },
          },
        },
        planId: { type: 'string' },
      },
      required: ['edits', 'expectedRevision'],
    },
  },
  {
    name: 'plan_history_list',
    description: 'List .history/ snapshots for board and documents.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['board', 'document'] },
        path: { type: 'string' },
        planId: { type: 'string' },
      },
    },
  },
  {
    name: 'plan_repair',
    description: 'Repair corrupt board nodes or documents.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['sanitize', 'restore_history', 'rebuild_from_plan'] },
        path: { type: 'string' },
        nodeId: { type: 'string' },
        planId: { type: 'string' },
      },
      required: ['mode'],
    },
  },
  {
    name: 'plan_attach_asset',
    description: 'Copy local asset into plan assets/ and return an attachment for board_edit.',
    inputSchema: {
      type: 'object',
      properties: {
        localPath: { type: 'string', description: 'Path inside workspace or temp dir.' },
        caption: { type: 'string' },
        planId: { type: 'string' },
      },
      required: ['localPath'],
    },
  },
  {
    name: 'plan_timeline_list',
    description: 'List board timeline items (newest first) with author filter and pagination.',
    inputSchema: {
      type: 'object',
      properties: {
        authorUserId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        cursor: { type: 'string' },
        planId: { type: 'string' },
      },
    },
  },
] as const;

export function isPlanningMcpTool(name: string): name is PlanningMcpToolName {
  return PLANNING_TOOL_SET.has(name);
}

export interface ExecutePlanningMcpToolInput {
  store: PlanningStore;
  workspaceId: string;
  planId?: string;
  role: string;
  tool: string;
  args: Record<string, any>;
  allowWorkspacePlanSwitch: boolean;
  sharedPlanSync?: SharedPlanSyncService;
  activeHandoffPlanId?: string;
  usageHint?: PlanningBoardItemUsage;
  resolveUsageHint?: () => PlanningBoardItemUsage | undefined;
  durationHintMs?: number;
  resolveDurationHintMs?: () => number | undefined;
}

const MAX_DURATION_HINT_MS = 2_592_000_000;

function hasUsableUsageHint(usage: PlanningBoardItemUsage | undefined): usage is PlanningBoardItemUsage {
  if (!usage || typeof usage !== 'object') return false;
  return usage.totalTokens !== undefined || usage.costUsd !== undefined;
}

function hasUsableDurationHint(durationMs: number | undefined): durationMs is number {
  return typeof durationMs === 'number' && Number.isInteger(durationMs) && durationMs > 0 && durationMs <= MAX_DURATION_HINT_MS;
}

function enrichTimelineUsageEdits(
  rawEdits: unknown,
  currentSections: PlanningBoardSection[] | undefined,
  usageHint: PlanningBoardItemUsage | undefined,
  durationHintMs?: number,
): unknown {
  const enrichUsage = hasUsableUsageHint(usageHint);
  const enrichDuration = hasUsableDurationHint(durationHintMs);
  if (!Array.isArray(rawEdits) || (!enrichUsage && !enrichDuration)) return rawEdits;

  const sectionKinds = new Map<string, PlanningBoardSection['kind']>();
  const itemSectionMap = new Map<string, string>();
  const indexSections = (sections: PlanningBoardSection[]) => {
    for (const sec of sections) {
      sectionKinds.set(sec.id, sec.kind);
      for (const item of sec.items ?? []) {
        itemSectionMap.set(item.id, sec.id);
      }
      if (sec.children) indexSections(sec.children);
    }
  };
  if (currentSections) indexSections(currentSections);

  // Also index sections added earlier in the same batch so add_section + add_item works seamlessly.
  for (const edit of rawEdits) {
    if (edit && typeof edit === 'object' && edit.op === 'add_section' && edit.section && typeof edit.section === 'object') {
      const sec = edit.section as PlanningBoardSection;
      if (typeof sec.id === 'string') {
        sectionKinds.set(sec.id, (sec.kind ?? 'section') as PlanningBoardSection['kind']);
      }
    }
  }

  return rawEdits.map((edit) => {
    if (!edit || typeof edit !== 'object' || Array.isArray(edit)) return edit;
    const record = edit as Record<string, unknown>;
    const op = record.op === undefined ? 'update' : record.op;

    if (op === 'add_item' && typeof record.sectionId === 'string' && record.item && typeof record.item === 'object' && !Array.isArray(record.item)) {
      if (sectionKinds.get(record.sectionId) !== 'timeline') return edit;
      const item = record.item as Record<string, unknown>;
      const existingMeta = item.meta && typeof item.meta === 'object' && !Array.isArray(item.meta)
        ? (item.meta as Record<string, unknown>)
        : {};
      const patchUsage = enrichUsage && existingMeta.usage === undefined;
      const patchDuration = enrichDuration && existingMeta.durationMs === undefined;
      if (!patchUsage && !patchDuration) return edit;
      return {
        ...record,
        item: {
          ...item,
          meta: {
            ...existingMeta,
            ...(patchUsage ? { usage: { ...usageHint } } : {}),
            ...(patchDuration ? { durationMs: durationHintMs } : {}),
          },
        },
      };
    }

    if (op === 'update' && record.target === 'item' && typeof record.id === 'string' && record.changes && typeof record.changes === 'object' && !Array.isArray(record.changes)) {
      const sectionId = itemSectionMap.get(record.id);
      if (!sectionId || sectionKinds.get(sectionId) !== 'timeline') return edit;
      const changes = record.changes as Record<string, unknown>;
      if (changes.meta === null) return edit;
      if (changes.meta !== undefined) {
        if (typeof changes.meta !== 'object' || Array.isArray(changes.meta)) return edit;
        const nextMeta = changes.meta as Record<string, unknown>;
        const patchUsage = enrichUsage && nextMeta.usage === undefined;
        const patchDuration = enrichDuration && nextMeta.durationMs === undefined;
        if (!patchUsage && !patchDuration) return edit;
        return {
          ...record,
          changes: {
            ...changes,
            meta: {
              ...nextMeta,
              ...(patchUsage ? { usage: { ...usageHint } } : {}),
              ...(patchDuration ? { durationMs: durationHintMs } : {}),
            },
          },
        };
      }
      // If caller updated other fields on a timeline item without touching meta, only enrich if existing item lacks usage/durationMs.
      let existingItem: PlanningBoardItem | undefined;
      const findItem = (sections: PlanningBoardSection[]) => {
        for (const sec of sections) {
          if (sec.id === sectionId) {
            existingItem = sec.items?.find((it) => it.id === record.id);
            return;
          }
          if (sec.children) findItem(sec.children);
          if (existingItem) return;
        }
      };
      if (currentSections) findItem(currentSections);
      const patchUsage = enrichUsage && existingItem?.meta?.usage === undefined;
      const patchDuration = enrichDuration && existingItem?.meta?.durationMs === undefined;
      if (!patchUsage && !patchDuration) return edit;
      return {
        ...record,
        changes: {
          ...changes,
          meta: {
            ...(existingItem?.meta ?? {}),
            ...(patchUsage ? { usage: { ...usageHint } } : {}),
            ...(patchDuration ? { durationMs: durationHintMs } : {}),
          },
        },
      };
    }

    return edit;
  });
}

function failPlanningTool(message: string, status = 400): never {
  throw Object.assign(new Error(String(redactSensitiveValue(message))), { status });
}

export async function executePlanningMcpTool(input: ExecutePlanningMcpToolInput): Promise<unknown> {
  const normalizedRole = String(input.role || '').trim().toLowerCase();
  if (!VALID_PLANNING_ROLES.has(normalizedRole)) {
    failPlanningTool(`Role '${input.role || 'unknown'}' is not allowed to access planning tools.`, 403);
  }
  const decision = actionBroker.authorize({
    action: 'plan',
    boundary: 'planning',
    profile: 'auto',
    role: normalizedRole,
    toolName: 'planning',
  });
  if (!decision.allowed) {
    failPlanningTool(decision.reason || `Role '${normalizedRole}' is not permitted to use planning tools.`, 403);
  }

  const args = input.args && typeof input.args === 'object' ? input.args : {};
  if (!input.allowWorkspacePlanSwitch) {
    if (args.workspaceId !== undefined && String(args.workspaceId) !== input.workspaceId) {
      failPlanningTool('workspaceId cannot be overridden in planning_only scope.', 403);
    }
    if (args.planId !== undefined && String(args.planId) !== input.planId) {
      failPlanningTool('planId cannot be overridden in planning_only scope.', 403);
    }
  } else if (args.workspaceId !== undefined && String(args.workspaceId) !== input.workspaceId) {
    failPlanningTool('workspaceId cannot be overridden outside the bound workspace.', 403);
  }

  const workspaceId = input.workspaceId;
  if (!workspaceId) {
    failPlanningTool('workspaceId is required for planning tools.', 400);
  }

  try {
    if (input.tool === 'plan_list') {
      if (input.sharedPlanSync) {
        const plans = input.sharedPlanSync.listWorkspacePlans(workspaceId, {
          activeHandoffPlanId: input.activeHandoffPlanId,
          restrictedPlanId: input.allowWorkspacePlanSwitch ? undefined : input.planId,
        });
        return { plans };
      }
      const localPlans = input.store.list(workspaceId);
      const filtered = input.allowWorkspacePlanSwitch
        ? localPlans
        : localPlans.filter((plan) => plan.id === input.planId);
      return {
        plans: filtered.map((plan) => ({
          id: plan.id,
          planId: plan.id,
          localPlanId: plan.id,
          sharedPlanId: null,
          title: plan.title,
          source: 'local' as const,
          updatedAt: plan.updatedAt,
          planFilePath: input.store.resolvePlanFilePath(workspaceId, plan.id, 'plan.md'),
        })),
      };
    }

    const requestedPlanId = input.allowWorkspacePlanSwitch
      ? (typeof args.planId === 'string' && args.planId.trim() ? args.planId.trim() : input.planId)
      : input.planId;
    const isWriteTool = input.tool === 'plan_patch'
      || input.tool === 'board_edit'
      || input.tool === 'plan_repair'
      || input.tool === 'plan_attach_asset';

    const resolvedTarget = input.sharedPlanSync
      ? await input.sharedPlanSync.resolveForMcp(workspaceId, requestedPlanId, {
          activeHandoffPlanId: input.activeHandoffPlanId,
          allowWorkspacePlanSwitch: input.allowWorkspacePlanSwitch,
          isWrite: isWriteTool,
        })
      : null;

    const planId = resolvedTarget ? resolvedTarget.localPlanId : requestedPlanId;
    if (!planId) {
      failPlanningTool('Both workspaceId and planId are required for planning tools.', 400);
    }

    const sharedReadMeta = resolvedTarget && resolvedTarget.kind === 'shared'
      ? {
          planId: resolvedTarget.sharedPlanId,
          sharedPlanId: resolvedTarget.sharedPlanId,
          sharedRevision: resolvedTarget.sharedRevision,
          role: resolvedTarget.role,
          syncedLive: resolvedTarget.syncedLive,
          ...(resolvedTarget.planFilePath ? { planFilePath: resolvedTarget.planFilePath } : {}),
        }
      : {};

    switch (input.tool) {
      case 'plan_read': {
        const docPath = typeof args.path === 'string' ? args.path.trim() : '';
        if (!docPath) failPlanningTool('plan_read requires a non-empty "path".');
        const doc = input.store.readDocument(workspaceId, planId, docPath);
        return { path: doc.path, content: doc.content, revision: doc.revision, ...sharedReadMeta };
      }

      case 'plan_patch': {
        const docPath = typeof args.path === 'string' ? args.path.trim() : '';
        if (!docPath) failPlanningTool('plan_patch requires a non-empty "path".');
        const mode = args.mode === 'append' || args.mode === 'replace' || args.mode === 'patch'
          ? args.mode
          : (Array.isArray(args.patches) || typeof args.patches === 'string' ? 'patch' : '');
        if (!mode) failPlanningTool('plan_patch requires "mode" ("patch", "append", or "replace").');

        const written = await input.store.withPlanLock(workspaceId, planId, () => {
          let current: { path: string; content: string; revision: string } | undefined;
          try {
            current = input.store.readDocument(workspaceId, planId, docPath);
          } catch (error: any) {
            if (error?.status !== 404 && error?.statusCode !== 404 && error?.code !== 'PLANNING_NOT_FOUND' && error?.code !== 'PLANNING_FILE_NOT_FOUND') throw error;
          }

          if (args.expectedRevision === undefined && current) {
            failPlanningTool('expectedRevision is required; call plan_read first and pass its revision.');
          }
          const expectedRevision = args.expectedRevision === undefined
            ? null
            : (args.expectedRevision === null ? null : String(args.expectedRevision));

          // A stale find string can disappear after another editor saves. Surface
          // the conflict before trying to match against the wrong revision.
          if (expectedRevision !== (current?.revision ?? null)) {
            throw Object.assign(new Error('Document changed. Call plan_read and merge against the latest revision.'), {
              status: 409, code: 'REVISION_CONFLICT',
            });
          }

          let nextContent: string;
          if (mode === 'patch') {
            if (!current) {
              failPlanningTool(`Cannot patch "${docPath}" because it does not exist yet. Use mode "replace" instead.`, 404);
            }
            const patches = parseDocumentPatches(args.patches);
            nextContent = applyDocumentPatches(current.content, patches);
          } else if (mode === 'append') {
            if (typeof args.content !== 'string' || !args.content.length) {
              failPlanningTool('plan_patch with mode "append" requires a non-empty string "content".');
            }
            const base = current?.content ?? '';
            nextContent = base
              ? `${base.replace(/\s+$/, '')}\n\n${args.content.replace(/^\s+/, '')}`
              : args.content;
          } else {
            if (typeof args.content !== 'string') {
              failPlanningTool('plan_patch with mode "replace" requires a string "content".');
            }
            nextContent = args.content;
          }

          const saved = input.store.writeDocument(workspaceId, planId, {
            path: docPath,
            content: nextContent,
            expectedRevision,
          });
          return { path: saved.path, revision: saved.revision };
        });
        if (resolvedTarget?.kind === 'shared' && input.sharedPlanSync) {
          const pushed = await input.sharedPlanSync.syncAfterMcpWrite(workspaceId, resolvedTarget);
          return {
            ...written,
            sharedPlanId: resolvedTarget.sharedPlanId,
            sharedRevision: pushed.sharedRevision,
          };
        }
        return written;
      }

      case 'board_read': {
        const version = input.store.readBoard(workspaceId, planId);
        const sectionId = typeof args.sectionId === 'string' ? args.sectionId.trim() : '';
        if (sectionId) {
          if (!version) {
            failPlanningTool('Board section not found.', 404);
          }
          const findSection = (sections: PlanningBoardSection[]): PlanningBoardSection | undefined => {
            for (const sec of sections) {
              if (sec.id === sectionId) return sec;
              if (sec.children?.length) {
                const nested = findSection(sec.children);
                if (nested) return nested;
              }
            }
            return undefined;
          };
          const section = findSection(version.board.sections);
          if (!section) {
            failPlanningTool('Board section not found.', 404);
          }
          return {
            planId,
            revision: version.revision,
            boardHealth: version.board.boardHealth ?? null,
            mode: 'section',
            section,
            ...sharedReadMeta,
          };
        }
        if (args.compact === true) {
          if (!version) {
            return {
              planId,
              revision: null,
              boardHealth: null,
              mode: 'compact',
              sections: [],
              ...sharedReadMeta,
            };
          }
          const mapCompactSections = (sections: PlanningBoardSection[]): Array<Record<string, unknown>> =>
            sections.map((sec) => {
              const items = (sec.items ?? []).map((item) => ({
                id: item.id,
                title: item.title,
                ...(item.status ? { status: item.status } : {}),
              }));
              return {
                id: sec.id,
                title: sec.title,
                kind: sec.kind,
                ...(sec.status ? { status: sec.status } : {}),
                itemCount: items.length,
                items,
                ...(sec.children?.length ? { children: mapCompactSections(sec.children) } : {}),
              };
            });
          return {
            planId,
            revision: version.revision,
            boardHealth: version.board.boardHealth ?? null,
            mode: 'compact',
            ...(version.board.title !== undefined ? { title: version.board.title } : {}),
            ...(version.board.versionLabel !== undefined ? { versionLabel: version.board.versionLabel } : {}),
            sections: mapCompactSections(version.board.sections),
            ...sharedReadMeta,
          };
        }
        if (!version) {
          return {
            revision: null,
            mode: 'full',
            board: { schemaVersion: 1, planId, updatedAt: '', sections: [] },
            boardHealth: null,
            ...sharedReadMeta,
          };
        }
        const focusQuery = typeof args.focusQuery === 'string' ? args.focusQuery.trim() : '';
        if (focusQuery) {
          const { scope: _scope, ...compact } = boardEditContext(version.board, focusQuery);
          return {
            revision: version.revision,
            mode: 'edits',
            ...compact,
            boardHealth: version.board.boardHealth ?? null,
            ...sharedReadMeta,
          };
        }
        return {
          revision: version.revision,
          mode: 'full',
          board: version.board,
          boardHealth: version.board.boardHealth ?? null,
          ...sharedReadMeta,
        };
      }

      case 'board_edit': {
        const actor = input.sharedPlanSync?.resolveActorForMcp(
          resolvedTarget?.kind === 'shared' ? resolvedTarget.userId : undefined,
        );
        const usageHint = input.usageHint ?? input.resolveUsageHint?.();
        const durationHintMs = input.durationHintMs ?? input.resolveDurationHintMs?.();
        const result = await input.store.withPlanLock(workspaceId, planId, () => {
          const current = input.store.readBoard(workspaceId, planId);
          if (args.expectedRevision === undefined && current) {
            failPlanningTool('expectedRevision is required; call board_read first and pass its revision.');
          }
          const expectedRevision = args.expectedRevision === undefined ? null : args.expectedRevision;
          const edits = enrichTimelineUsageEdits(args.edits, current?.board.sections, usageHint, durationHintMs);
          const updated = input.store.patchBoard(workspaceId, planId, {
            expectedRevision,
            edits,
            ...(actor ? { actor } : {}),
          });
          return {
            revision: updated.revision,
            updatedAt: updated.board.updatedAt,
            boardHealth: updated.board.boardHealth ?? null,
          };
        });
        if (resolvedTarget?.kind === 'shared' && input.sharedPlanSync) {
          const pushed = await input.sharedPlanSync.syncAfterMcpWrite(workspaceId, resolvedTarget);
          return {
            ...result,
            sharedPlanId: resolvedTarget.sharedPlanId,
            sharedRevision: pushed.sharedRevision,
            ...(pushed.queuedOffline ? { queuedOffline: true, pendingOps: pushed.pendingOps } : {}),
            ...(pushed.autoMerged ? { autoMerged: true } : {}),
          };
        }
        return result;
      }

      case 'plan_attach_asset': {
        const rawLocalPath = typeof args.localPath === 'string' ? args.localPath.trim() : '';
        if (!rawLocalPath || rawLocalPath.length > 1024 || /[\x00-\x1f\x7f]/.test(rawLocalPath)) {
          throw Object.assign(new Error('plan_attach_asset requires a valid "localPath".'), { status: 400 });
        }
        const caption = typeof args.caption === 'string' && args.caption.trim()
          ? args.caption.trim().slice(0, 1000)
          : undefined;
        const wsRoot = path.resolve(fs.realpathSync(input.store.workspace(workspaceId).path));
        const tmpRoot = path.resolve(fs.realpathSync(os.tmpdir()));
        const candidate = path.isAbsolute(rawLocalPath)
          ? path.resolve(rawLocalPath)
          : path.resolve(wsRoot, rawLocalPath);
        const safeRoot = candidate.startsWith(wsRoot + path.sep)
          ? wsRoot
          : candidate.startsWith(tmpRoot + path.sep)
            ? tmpRoot
            : null;
        if (!safeRoot) {
          throw Object.assign(new Error('localPath must be inside the workspace or system temp directory.'), { status: 403 });
        }
        const normalizedCandidate = path.resolve(safeRoot, path.relative(safeRoot, candidate));
        if (!normalizedCandidate.startsWith(safeRoot + path.sep)) {
          throw Object.assign(new Error('localPath must be inside the workspace or system temp directory.'), { status: 403 });
        }
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(normalizedCandidate);
        } catch {
          throw Object.assign(new Error('Asset file not found at localPath.'), { status: 404 });
        }
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
          throw Object.assign(new Error('localPath must point to a regular non-symlink file.'), { status: 400 });
        }
        const realFile = path.resolve(fs.realpathSync(normalizedCandidate));
        if (!realFile.startsWith(safeRoot + path.sep)) {
          throw Object.assign(new Error('localPath resolves outside allowed directories.'), { status: 403 });
        }
        if (stat.size <= 0 || stat.size > 8 * 1024 * 1024) {
          throw Object.assign(new Error('Asset file must be between 1 byte and 8 MiB.'), { status: 413 });
        }
        const bytes = fs.readFileSync(realFile);
        const imported = await input.store.withPlanLock(workspaceId, planId, () =>
          input.store.importAssetBuffer(workspaceId, planId, {
            filename: path.basename(realFile),
            bytes,
          }),
        );
        const attachmentId = `att-${imported.sha256.slice(0, 12)}-${randomUUID().slice(0, 6)}`;
        let synced = true;
        let pendingOps = 0;
        let remoteUrl: string | undefined;
        if (resolvedTarget?.kind === 'shared' && input.sharedPlanSync) {
          const uploadRes = await input.sharedPlanSync.syncAttachedAsset(
            workspaceId,
            resolvedTarget,
            imported.path,
            bytes,
          );
          synced = uploadRes.synced;
          pendingOps = uploadRes.pendingOps;
          remoteUrl = `/api/planning-shares/asset/${encodeURIComponent(resolvedTarget.sharedPlanId)}?path=${encodeURIComponent(imported.path)}`;
        }
        const attachment = {
          id: attachmentId,
          path: imported.path,
          ...(remoteUrl ? { remoteUrl } : {}),
          ...(caption ? { caption } : {}),
          ...(imported.width !== undefined ? { width: imported.width } : {}),
          ...(imported.height !== undefined ? { height: imported.height } : {}),
          sha256: imported.sha256,
        };
        return {
          attachment,
          mimeType: imported.mimeType,
          byteSize: imported.byteSize,
          synced,
          ...(pendingOps > 0 ? { pendingOps } : {}),
          ...sharedReadMeta,
        };
      }

      case 'plan_timeline_list': {
        const authorFilter = typeof args.authorUserId === 'string' && args.authorUserId.trim()
          ? args.authorUserId.trim()
          : undefined;
        const limitRaw = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20;
        const limit = Math.min(Math.max(limitRaw, 1), 100);
        const offsetRaw = typeof args.cursor === 'string' && /^\d+$/.test(args.cursor.trim())
          ? Number.parseInt(args.cursor.trim(), 10)
          : 0;
        const offset = Number.isSafeInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;

        const version = input.store.readBoard(workspaceId, planId);
        const docMeta = input.store.get(workspaceId, planId);
        const collected: Array<{
          sectionId: string;
          sectionTitle: string;
          sectionKind: PlanningBoardSection['kind'];
          path: string[];
          item: PlanningBoardItem;
          sortMs: number;
        }> = [];
        const walk = (sections: PlanningBoardSection[], trail: string[]) => {
          for (const sec of sections) {
            const nextPath = [...trail, sec.id];
            for (const item of sec.items ?? []) {
              const include =
                sec.kind === 'timeline'
                || Boolean(item.createdAt || item.updatedAt || item.createdBy || item.meta || item.attachments?.length);
              if (!include) continue;
              if (
                authorFilter
                && item.createdBy?.userId !== authorFilter
                && item.updatedBy?.userId !== authorFilter
              ) {
                continue;
              }
              const ts = Date.parse(item.createdAt || item.updatedAt || '');
              collected.push({
                sectionId: sec.id,
                sectionTitle: sec.title,
                sectionKind: sec.kind,
                path: nextPath,
                item,
                sortMs: Number.isFinite(ts) ? ts : 0,
              });
            }
            if (sec.children) walk(sec.children, nextPath);
          }
        };
        if (version?.board) walk(version.board.sections, []);
        collected.sort((a, b) => b.sortMs - a.sortMs || b.item.id.localeCompare(a.item.id));
        const page = collected.slice(offset, offset + limit).map(({ sortMs: _sortMs, ...entry }) => entry);
        const nextCursor = offset + limit < collected.length ? String(offset + limit) : null;
        return {
          items: page,
          total: collected.length,
          nextCursor,
          collaborators: docMeta.collaborators ?? [],
          ...sharedReadMeta,
        };
      }

      case 'plan_history_list': {
        const filter: { kind?: 'board' | 'document'; path?: string } = {};
        if (args.kind === 'board' || args.kind === 'document') filter.kind = args.kind;
        if (typeof args.path === 'string' && args.path.trim()) filter.path = args.path.trim();
        return { entries: input.store.listHistory(workspaceId, planId, filter), ...sharedReadMeta };
      }

      case 'plan_repair': {
        const mode = args.mode;
        if (mode !== 'sanitize' && mode !== 'restore_history' && mode !== 'rebuild_from_plan') {
          failPlanningTool('plan_repair requires mode "sanitize", "restore_history", or "rebuild_from_plan".');
        }
        const repaired = await input.store.withPlanLock(workspaceId, planId, () =>
          input.store.repairPlan(workspaceId, planId, {
            mode,
            ...(typeof args.path === 'string' && args.path.trim() ? { path: args.path.trim() } : {}),
            ...(typeof args.nodeId === 'string' && args.nodeId.trim() ? { nodeId: args.nodeId.trim() } : {}),
          }),
        );
        if (resolvedTarget?.kind === 'shared' && input.sharedPlanSync) {
          const pushed = await input.sharedPlanSync.syncAfterMcpWrite(workspaceId, resolvedTarget);
          return {
            ...(repaired as Record<string, unknown>),
            sharedPlanId: resolvedTarget.sharedPlanId,
            sharedRevision: pushed.sharedRevision,
          };
        }
        return repaired;
      }

      default:
        failPlanningTool(`Unknown planning MCP tool: ${input.tool}`);
    }
  } catch (error: any) {
    const message = String(redactSensitiveValue(error?.message || 'Planning MCP tool failed.'));
    throw Object.assign(new Error(message), {
      status: error?.status || error?.statusCode || 400,
      ...(error?.code ? { code: error.code } : {}),
    });
  }
}

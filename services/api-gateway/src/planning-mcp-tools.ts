import { redactSensitiveValue } from '@atris-agent-code/event-bus';
import { ActionBroker } from '@atris-agent-code/policy-engine';
import { boardEditContext } from './planning-board-edits';
import { applyDocumentPatches, parseDocumentPatches } from './planning-chat';
import type { PlanningStore } from './planning-store';

export const PLANNING_MCP_TOOL_NAMES = [
  'plan_read',
  'plan_patch',
  'board_read',
  'board_edit',
  'plan_history_list',
  'plan_repair',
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

export const PLANNING_MCP_TOOLS = [
  {
    name: 'plan_read',
    description: 'Read a planning document (plan.md or research/<file>.md) and its current SHA-256 revision.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Document path: "plan.md" or "research/<file>.md".' },
        planId: { type: 'string', description: 'Optional plan ID when operating in workspace_planning mode.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'plan_patch',
    description: 'Atomically patch, append to, or replace a planning document with UTF-8/NUL validation and .history/ backup.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Document path: "plan.md" or "research/<file>.md".' },
        expectedRevision: { type: ['string', 'null'], description: 'Required SHA-256 revision from plan_read (or null for a new file).' },
        mode: { type: 'string', enum: ['patch', 'append', 'replace'], description: 'Update mode.' },
        patches: {
          type: 'array',
          description: '1-64 targeted {find, replace} patches when mode is "patch".',
          items: {
            type: 'object',
            properties: {
              find: { type: 'string' },
              replace: { type: 'string' },
            },
            required: ['find', 'replace'],
          },
        },
        content: { type: 'string', description: 'Markdown content when mode is "append" or "replace".' },
        planId: { type: 'string', description: 'Optional plan ID when operating in workspace_planning mode.' },
      },
      required: ['path', 'mode', 'expectedRevision'],
    },
  },
  {
    name: 'board_read',
    description: 'Read the planning board (or a bounded focus context via focusQuery) and its current revision and health.',
    inputSchema: {
      type: 'object',
      properties: {
        focusQuery: { type: 'string', description: 'Optional search query to return a bounded boardEditContext.' },
        planId: { type: 'string', description: 'Optional plan ID when operating in workspace_planning mode.' },
      },
    },
  },
  {
    name: 'board_edit',
    description: 'Atomically apply incremental board edits (update, add_section, add_item, delete, move) with OCC and .history/ backup.',
    inputSchema: {
      type: 'object',
      properties: {
        expectedRevision: { type: ['string', 'null'], description: 'Required board revision from board_read (or null for a new board).' },
        edits: {
          type: 'array',
          description: '1-64 board edit operations.',
          minItems: 1, maxItems: 64,
          items: {
            type: 'object',
            description: 'Update each target once per batch. Supply target and id for update/delete/move (omit id for board). Use the returned revision for the next batch.',
            properties: {
              op: { type: 'string', enum: ['update', 'add_section', 'add_item', 'delete', 'move'], default: 'update' },
              target: { type: 'string', enum: ['board', 'section', 'item'] },
              id: { type: 'string', description: 'Existing section or item ID from board_read.' },
              changes: { type: 'object', properties: { status: boardStatus }, description: 'Fields to update. Use bodyAppend to extend omitted text.' },
              section: { type: 'object', description: 'For add_section, include a unique id and title.' },
              item: { type: 'object', properties: { status: boardStatus }, description: 'For add_item, include a unique id and title.' },
              sectionId: { type: 'string', description: 'Destination section for add_item or moving an item.' },
              parentId: { type: ['string', 'null'], description: 'Destination parent for sections. Omit for root.' },
              index: { type: 'integer', minimum: 0 },
            },
          },
        },
        planId: { type: 'string', description: 'Optional plan ID when operating in workspace_planning mode.' },
      },
      required: ['edits', 'expectedRevision'],
    },
  },
  {
    name: 'plan_history_list',
    description: 'List .history/ snapshots for the plan board and documents.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['board', 'document'] },
        path: { type: 'string' },
        planId: { type: 'string', description: 'Optional plan ID when operating in workspace_planning mode.' },
      },
    },
  },
  {
    name: 'plan_repair',
    description: 'Repair corrupt board nodes or documents via sanitize, restore_history, or rebuild_from_plan.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['sanitize', 'restore_history', 'rebuild_from_plan'] },
        path: { type: 'string' },
        nodeId: { type: 'string' },
        planId: { type: 'string', description: 'Optional plan ID when operating in workspace_planning mode.' },
      },
      required: ['mode'],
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
  const planId = input.allowWorkspacePlanSwitch
    ? (typeof args.planId === 'string' && args.planId.trim() ? args.planId.trim() : input.planId)
    : input.planId;
  if (!workspaceId || !planId) {
    failPlanningTool('Both workspaceId and planId are required for planning tools.', 400);
  }

  try {
    switch (input.tool) {
      case 'plan_read': {
        const docPath = typeof args.path === 'string' ? args.path.trim() : '';
        if (!docPath) failPlanningTool('plan_read requires a non-empty "path".');
        const doc = input.store.readDocument(workspaceId, planId, docPath);
        return { path: doc.path, content: doc.content, revision: doc.revision };
      }

      case 'plan_patch': {
        const docPath = typeof args.path === 'string' ? args.path.trim() : '';
        if (!docPath) failPlanningTool('plan_patch requires a non-empty "path".');
        const mode = args.mode === 'append' || args.mode === 'replace' || args.mode === 'patch'
          ? args.mode
          : (Array.isArray(args.patches) || typeof args.patches === 'string' ? 'patch' : '');
        if (!mode) failPlanningTool('plan_patch requires "mode" ("patch", "append", or "replace").');

        return await input.store.withPlanLock(workspaceId, planId, () => {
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

          const written = input.store.writeDocument(workspaceId, planId, {
            path: docPath,
            content: nextContent,
            expectedRevision,
          });
          return { path: written.path, revision: written.revision };
        });
      }

      case 'board_read': {
        const version = input.store.readBoard(workspaceId, planId);
        if (!version) {
          return {
            revision: null,
            mode: 'full',
            board: { schemaVersion: 1, planId, updatedAt: '', sections: [] },
            boardHealth: null,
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
          };
        }
        return {
          revision: version.revision,
          mode: 'full',
          board: version.board,
          boardHealth: version.board.boardHealth ?? null,
        };
      }

      case 'board_edit': {
        return await input.store.withPlanLock(workspaceId, planId, () => {
          const current = input.store.readBoard(workspaceId, planId);
          if (args.expectedRevision === undefined && current) {
            failPlanningTool('expectedRevision is required; call board_read first and pass its revision.');
          }
          const expectedRevision = args.expectedRevision === undefined ? null : args.expectedRevision;
          const updated = input.store.patchBoard(workspaceId, planId, {
            expectedRevision,
            edits: args.edits,
          });
          return {
            revision: updated.revision,
            updatedAt: updated.board.updatedAt,
            boardHealth: updated.board.boardHealth ?? null,
          };
        });
      }

      case 'plan_history_list': {
        const filter: { kind?: 'board' | 'document'; path?: string } = {};
        if (args.kind === 'board' || args.kind === 'document') filter.kind = args.kind;
        if (typeof args.path === 'string' && args.path.trim()) filter.path = args.path.trim();
        return { entries: input.store.listHistory(workspaceId, planId, filter) };
      }

      case 'plan_repair': {
        const mode = args.mode;
        if (mode !== 'sanitize' && mode !== 'restore_history' && mode !== 'rebuild_from_plan') {
          failPlanningTool('plan_repair requires mode "sanitize", "restore_history", or "rebuild_from_plan".');
        }
        return await input.store.withPlanLock(workspaceId, planId, () =>
          input.store.repairPlan(workspaceId, planId, {
            mode,
            ...(typeof args.path === 'string' && args.path.trim() ? { path: args.path.trim() } : {}),
            ...(typeof args.nodeId === 'string' && args.nodeId.trim() ? { nodeId: args.nodeId.trim() } : {}),
          }),
        );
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

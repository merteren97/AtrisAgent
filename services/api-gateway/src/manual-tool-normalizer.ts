import path from 'node:path';
import type { ActivityToolKind } from '@atris-agent-code/domain';
import { redactSensitiveValue } from '@atris-agent-code/event-bus';

export interface NormalizedManualTool {
  toolKind: ActivityToolKind;
  labelKey: string;
  labelParams?: Record<string, string | number>;
  summary: string;
  target?: string;
}

const PLAN_TOOLS = new Set(['update_steps', 'update_plan', 'todowrite', 'todo_write']);
const READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read',
]);
const SEARCH_TOOLS = new Set([
  'grep_search',
  'find_by_name',
  'list_dir',
  'grep',
  'glob',
  'ls',
  'search_web',
  'web_search',
]);
const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'edit',
  'write',
  'apply_patch',
  'patch',
]);
const WRITE_CREATE_TOOLS = new Set(['write_file', 'write_to_file', 'write']);
const COMMAND_TOOLS = new Set([
  'run_command',
  'command_status',
  'bash',
  'shell_command',
  'exec_command',
  'shell',
]);
const SUBAGENT_TOOLS = new Set([
  'invoke_subagent',
  'agent_spawn',
  'agent',
  'task',
  'spawn_agent',
]);
const COORDINATION_TOOLS = new Set([
  'swarm',
  'read_board',
  'post_message',
  'swarm_wait',
  'send_message',
  'manage_subagents',
  'agent_send_message',
  'agent_read_messages',
  'agent_await',
  'agent_list',
  'agent_stop',
  'agent_cleanup',
  'agent_list_models',
  'atris_batch',
  'atris_tools_find',
  'atris_tool_call',
]);

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function basenameAny(filePath: string): string {
  return filePath.includes('\\') ? path.win32.basename(filePath) : path.basename(filePath);
}

/**
 * Redacts credentials/secrets BEFORE truncating so partial secrets never leak
 * across snapshot boundaries or transcript readers.
 */
export function sanitizePublicText(text: string | undefined, maxLen?: number): string | undefined {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  let redacted = String(redactSensitiveValue(trimmed));
  redacted = redacted.replace(/\b(Bearer\s+)[^\s"'`]+/gi, '$1[REDACTED]');
  if (typeof maxLen === 'number' && maxLen > 0 && redacted.length > maxLen) {
    return redacted.slice(0, maxLen);
  }
  return redacted;
}

function extractPathArg(args: Record<string, unknown>, extraKeys: readonly string[] = []): string {
  const keys = [
    ...extraKeys,
    'Path',
    'path',
    'file_path',
    'filePath',
    'TargetFile',
    'target_file',
    'targetFile',
    'TargetPath',
    'targetPath',
    'AbsolutePath',
    'absolute_path',
    'filename',
    'file',
    'Uri',
    'uri',
  ];
  for (const key of keys) {
    const candidate = str(args[key]);
    if (candidate) return candidate;
  }
  return '';
}

function sanitizeShortTarget(rawPath: string, preferBasename = false): string | undefined {
  const redacted = sanitizePublicText(rawPath);
  if (!redacted) return undefined;
  const stripped = redacted.replace(/^file:\/+/i, '');
  const base = basenameAny(stripped);
  const isAbsOrUnsafe = preferBasename
    || path.isAbsolute(stripped)
    || path.win32.isAbsolute(stripped)
    || /^[A-Za-z]:[\\/]/.test(stripped)
    || stripped.startsWith('~')
    || stripped.includes('..');
  if (isAbsOrUnsafe) {
    return sanitizePublicText(base || stripped, 60);
  }
  const normalized = stripped.replace(/\\/g, '/');
  if (normalized.length <= 60) return normalized;
  return sanitizePublicText(base || normalized, 60);
}

function humanizeToolName(name: string): string {
  const spaced = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spaced) return 'Tool';
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function summarizePlanSteps(args: Record<string, unknown>): { summary: string; labelParams?: Record<string, string | number> } {
  const rawSteps = Array.isArray(args.steps)
    ? args.steps
    : Array.isArray(args.todos)
      ? args.todos
      : Array.isArray(args.plan)
        ? args.plan
        : undefined;
  if (!rawSteps || rawSteps.length === 0) return { summary: 'Updated execution steps' };
  const doneCount = rawSteps.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const rec = entry as Record<string, unknown>;
    return /^(?:done|completed)$/i.test(str(rec.status)) || rec.completed === true;
  }).length;
  return doneCount > 0
    ? {
        summary: `Updated steps (${doneCount}/${rawSteps.length} done)`,
        labelParams: { done: doneCount, total: rawSteps.length },
      }
    : {
        summary: `Updated steps (${rawSteps.length})`,
        labelParams: { count: rawSteps.length },
      };
}

function resolveExistingSummary(existingSummary: string | undefined, rawName: string): string | undefined {
  const sanitized = sanitizePublicText(existingSummary, 160);
  if (!sanitized) return undefined;
  if (sanitized.toLowerCase() === rawName.toLowerCase()) return undefined;
  return sanitized;
}

export function sanitizeCommandSummary(candidate: string | undefined, isStatus = false): string {
  const fallback = isStatus ? 'Check command status' : 'Run command';
  const sanitized = sanitizePublicText(candidate);
  if (!sanitized) return fallback;
  if (sanitized.length > 60) return fallback;
  if (/[\r\n\u0000-\u001f\u007f]/.test(sanitized)) return fallback;
  if (/--|(?:^|\s)-[A-Za-z0-9]/.test(sanitized)) return fallback;
  if (/["'`|<>&;=$]/.test(sanitized)) return fallback;
  if (/\[REDACTED/i.test(sanitized)) return fallback;
  return sanitized;
}

export function normalizeManualTool(
  name: string,
  args?: Record<string, unknown>,
  existingSummary?: string,
): NormalizedManualTool {
  const rawName = str(name) || 'Tool';
  const lower = rawName.toLowerCase();
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const explicitSummary = resolveExistingSummary(existingSummary, rawName);

  if (PLAN_TOOLS.has(lower)) {
    const planSummary = summarizePlanSteps(safeArgs);
    return {
      toolKind: 'plan',
      labelKey: 'tool.plan',
      ...(!explicitSummary && planSummary.labelParams ? { labelParams: planSummary.labelParams } : {}),
      summary: explicitSummary || planSummary.summary,
    };
  }

  if (READ_TOOLS.has(lower)) {
    const rawPath = extractPathArg(safeArgs);
    const target = rawPath ? sanitizeShortTarget(rawPath, false) : undefined;
    const base = target ? basenameAny(target) : undefined;
    const fallback = lower === 'view_file_outline'
      ? 'View file outline'
      : lower === 'view_code_item'
        ? 'View code item'
        : 'Read file';
    return {
      toolKind: 'read',
      labelKey: 'tool.read',
      ...(!explicitSummary && base ? { labelParams: { target: base } } : {}),
      summary: explicitSummary || (base ? `Read ${base}` : fallback),
      ...(target ? { target } : {}),
    };
  }

  if (SEARCH_TOOLS.has(lower)) {
    if (lower === 'search_web' || lower === 'web_search') {
      const query = sanitizePublicText(str(safeArgs.query ?? safeArgs.Query ?? safeArgs.q), 60);
      return {
        toolKind: 'search',
        labelKey: 'tool.search',
        ...(!explicitSummary && query ? { labelParams: { target: `"${query}"` } } : {}),
        summary: explicitSummary || (query ? `Search "${query}"` : 'Search web'),
        ...(query ? { target: query } : {}),
      };
    }
    if (lower === 'list_dir' || lower === 'ls') {
      const rawDir = extractPathArg(safeArgs, ['DirectoryPath', 'directory_path', 'dir']);
      const target = rawDir ? sanitizeShortTarget(rawDir, false) : undefined;
      return {
        toolKind: 'search',
        labelKey: 'tool.search.list_dir',
        ...(!explicitSummary && target ? { labelParams: { target } } : {}),
        summary: explicitSummary || (target ? `List ${target}` : 'List directory'),
        ...(target ? { target } : {}),
      };
    }
    if (lower === 'find_by_name' || lower === 'glob') {
      const pattern = sanitizePublicText(str(safeArgs.Pattern ?? safeArgs.pattern ?? safeArgs.glob), 60);
      const rawDir = extractPathArg(safeArgs, ['SearchDirectory', 'search_directory']);
      const dirTarget = rawDir ? sanitizeShortTarget(rawDir, false) : undefined;
      const target = pattern || dirTarget;
      return {
        toolKind: 'search',
        labelKey: 'tool.search',
        summary: explicitSummary || (pattern ? `Find ${pattern}` : dirTarget ? `Find in ${dirTarget}` : 'Find files'),
        ...(target ? { target } : {}),
      };
    }
    const query = sanitizePublicText(
      str(safeArgs.Query ?? safeArgs.query ?? safeArgs.pattern ?? safeArgs.Pattern ?? safeArgs.regex),
      60,
    );
    const rawPath = extractPathArg(safeArgs, ['SearchPath', 'search_path']);
    const pathTarget = rawPath ? sanitizeShortTarget(rawPath, false) : undefined;
    const target = query || pathTarget;
    const searchLabelTarget = query ? `"${query}"` : pathTarget;
    return {
      toolKind: 'search',
      labelKey: 'tool.search',
      ...(!explicitSummary && searchLabelTarget ? { labelParams: { target: searchLabelTarget } } : {}),
      summary: explicitSummary || (query ? `Search "${query}"` : pathTarget ? `Search ${pathTarget}` : 'Search files'),
      ...(target ? { target } : {}),
    };
  }

  if (EDIT_TOOLS.has(lower)) {
    const rawPath = extractPathArg(safeArgs);
    const target = rawPath ? sanitizeShortTarget(rawPath, true) : undefined;
    const isCreate = WRITE_CREATE_TOOLS.has(lower) && safeArgs.Overwrite !== true;
    const fallback = (lower === 'apply_patch' || lower === 'patch')
      ? 'Applied patch'
      : isCreate
        ? 'Created file'
        : 'Edited file';
    return {
      toolKind: 'edit',
      labelKey: 'tool.edit',
      ...(!explicitSummary && target ? { labelParams: { target, mode: isCreate ? 'create' : 'edit' } } : {}),
      summary: explicitSummary || (target ? `${isCreate ? 'Created' : 'Edited'} ${target}` : fallback),
      ...(target ? { target } : {}),
    };
  }

  if (COMMAND_TOOLS.has(lower)) {
    const isStatus = lower === 'command_status';
    const rawCandidate = explicitSummary ?? str(safeArgs.toolSummary);
    return {
      toolKind: 'command',
      labelKey: isStatus ? 'tool.command.status' : 'tool.command',
      summary: sanitizeCommandSummary(rawCandidate, isStatus),
    };
  }

  if (SUBAGENT_TOOLS.has(lower)) {
    const role = sanitizePublicText(
      str(safeArgs.Role ?? safeArgs.role ?? safeArgs.name ?? safeArgs.displayName ?? safeArgs.subagent_type ?? safeArgs.TypeName ?? safeArgs.typeName),
      60,
    );
    const model = sanitizePublicText(str(safeArgs.Model ?? safeArgs.model), 40);
    const defaultSummary = role && model ? `${role} (${model})` : role || 'Subagent';
    return {
      toolKind: 'subagent',
      labelKey: 'tool.subagent',
      summary: explicitSummary || defaultSummary,
      ...(role ? { target: role } : {}),
    };
  }

  if (COORDINATION_TOOLS.has(lower)) {
    let defaultSummary = humanizeToolName(rawName);
    if (lower === 'swarm') {
      const action = str(safeArgs.action).toLowerCase();
      defaultSummary = action ? `Swarm ${action}` : 'Swarm';
    } else if (lower === 'read_board') {
      defaultSummary = 'Read swarm board';
    } else if (lower === 'post_message') {
      defaultSummary = 'Post to swarm board';
    } else if (lower === 'swarm_wait') {
      defaultSummary = 'Wait for swarm board';
    } else if (lower === 'send_message') {
      const recipient = sanitizePublicText(str(safeArgs.Recipient), 36);
      defaultSummary = recipient ? `Message ${recipient}` : 'Send message';
    }
    return {
      toolKind: 'coordination',
      labelKey: 'tool.coordination',
      summary: explicitSummary || defaultSummary,
    };
  }

  if (lower === 'call_mcp_tool' || lower.startsWith('mcp__')) {
    if (lower.startsWith('mcp__')) {
      const parts = rawName.slice(5).split('__').filter(Boolean);
      const server = sanitizePublicText(parts[0], 40);
      const tool = sanitizePublicText(parts.slice(1).join('__'), 60);
      const defaultSummary = server && tool ? `${server}: ${tool}` : tool ? `MCP: ${tool}` : 'Call MCP tool';
      return {
        toolKind: 'mcp',
        labelKey: 'tool.mcp',
        summary: explicitSummary || defaultSummary,
        ...(tool || server ? { target: tool || server } : {}),
      };
    }

    const server = sanitizePublicText(str(safeArgs.ServerName ?? safeArgs.serverName ?? safeArgs.server_name), 40);
    const tool = sanitizePublicText(str(safeArgs.ToolName ?? safeArgs.toolName ?? safeArgs.tool_name), 60);
    if (server === 'atris_workspace' && tool) {
      if (tool === 'agent_spawn' || tool === 'spawn_agent') {
        return {
          toolKind: 'subagent',
          labelKey: 'tool.subagent',
          summary: explicitSummary || `${server}: ${tool}`,
          target: tool,
        };
      }
      if (tool.startsWith('workspace_') || tool.startsWith('plan_') || tool.startsWith('board_') || tool.startsWith('agent_') || COORDINATION_TOOLS.has(tool.toLowerCase())) {
        return {
          toolKind: 'coordination',
          labelKey: 'tool.coordination',
          summary: explicitSummary || `${server}: ${tool}`,
          target: tool,
        };
      }
    }
    const defaultSummary = server && tool
      ? `${server}: ${tool}`
      : tool
        ? `MCP: ${tool}`
        : server
          ? `MCP: ${server}`
          : 'Call MCP tool';
    return {
      toolKind: 'mcp',
      labelKey: 'tool.mcp',
      summary: explicitSummary || defaultSummary,
      ...(tool || server ? { target: tool || server } : {}),
    };
  }

  return {
    toolKind: 'other',
    labelKey: 'tool.other',
    summary: explicitSummary || humanizeToolName(rawName),
  };
}

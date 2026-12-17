import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '@/lib/secure-storage';
import type { McpLink } from './mcp-connections';

// The gateway supplies pairingKey for a specific, still-authorized OAuth grant.
export function geminiRoots(links: McpLink[], workspace?: string | null) {
  return links.filter(item => item.webProvider === 'gemini' && item.workspaceId === workspace
    && item.id === item.rootId && item.mode === 'remote' && !item.temporary
    && item.status === 'ready' && !!item.pairingKey);
}

export function geminiRequest(workspaceId: string, kind: McpLink['kind'], access: string, root?: McpLink) {
  if (root && !geminiRoots([root], workspaceId).length) return;
  return {workspaceId, kind, access, mode: 'remote' as const, webProvider: 'gemini' as const,
    temporary: false, rootId: root?.id, pairingKey: root?.pairingKey,
    title: 'Gemini Web' + (kind === 'manual' ? '' : kind === 'planning' ? ' · Planning' : kind === 'worker' ? ' · Worker' : ' · Orchestrator')};
}

export async function openGemini(setup: boolean) {
  if (isTauriRuntime()) return invoke<void>('open_gemini_web', {setup});
  window.open(setup ? 'https://gemini.google.com/apps' : 'https://gemini.google.com/app', '_blank', 'noopener,noreferrer');
}

// Only complete an interactive first launch, never open tabs when restoring old conversations.
const pending = new Map<string,number>();
export function beginGeminiSetup(id: string) {
  const expiry = Date.now()+600000;
  pending.set(id,expiry);
  setTimeout(() => { if (pending.get(id) === expiry) pending.delete(id); },600000);
}
export function takeGeminiLaunch(id: string) {
  const expiry = pending.get(id);
  pending.delete(id);
  return !!expiry && Date.now() < expiry;
}

export type WebMode = 'temporary' | 'persistent' | 'reuse';

function reusable(link: McpLink, workspace?: string | null) {
  return link.workspaceId === workspace && link.rootId === link.id && !link.temporary
    && link.mode === 'remote' && link.connected && link.status === 'ready';
}

export function availableRoots(links: McpLink[], workspace?: string | null) {
  return links.filter(link => reusable(link, workspace));
}

export function webRequest(workspaceId: string, kind: 'manual' | 'orchestrator' | 'worker', access: string,
  mode: WebMode, root?: McpLink) {
  if (mode === 'reuse' && (!root || !reusable(root, workspaceId))) return;
  const title = kind === 'manual' ? 'Web MCP' : kind === 'worker' ? 'Web MCP · Worker' : 'Web MCP · Orchestrator';
  return { workspaceId, kind, access, mode: 'remote' as const, title,
    temporary: mode === 'temporary', rootId: mode === 'reuse' ? root?.id : undefined };
}

export function sharedChats(links: McpLink[], workspace: string, planId?: string) {
  return links.filter(link => link.workspaceId === workspace && link.kind !== 'worker'
    && (link.kind !== 'planning' || !planId || link.planId === planId));
}

export const connectors = {
  gemini: 'https://gemini.google.com/app',
  chatgpt: 'https://chatgpt.com/',
  claude: 'https://claude.ai/new',
} as const;
export type Connector = keyof typeof connectors;

export function connectorUrl(provider: Connector, id: string, worker: boolean) {
  if (!Object.prototype.hasOwnProperty.call(connectors, provider) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
    throw Error('Invalid MCP chat');
  }
  return connectors[provider] + '#atris-mcp=' + id + (worker ? '.worker' : '.chat');
}

export async function openConnector(provider: Connector, id: string, worker: boolean) {
  const url = connectorUrl(provider, id, worker);
  if (isTauriRuntime()) return invoke<void>('open_mcp_connector', { provider, id, worker });
  window.open(url, '_blank', 'noopener,noreferrer');
}

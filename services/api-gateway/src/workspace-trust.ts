import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';

export type TrustableCliRuntime = 'antigravity' | 'codex';
export type TrustTargetRuntime = TrustableCliRuntime | 'all';

export interface WorkspaceTrustStatus {
  trusted: boolean;
  runtimeType: TrustableCliRuntime;
  path: string;
  source: 'atris_trust' | 'cli_config' | 'none';
}

export interface WorkspaceTrustGrantResult {
  trusted: true;
  runtimeType: TrustTargetRuntime;
  path: string;
  cliSynced: boolean;
}

export function isTrustableCliRuntime(value: unknown): value is TrustableCliRuntime {
  return value === 'antigravity' || value === 'codex';
}

/**
 * Resolve a directory path canonically for trust comparison and storage.
 * Strips trailing separators (preserving drive/filesystem roots).
 */
export function canonicalizeTrustPath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    canonical = resolved;
  }
  const parsedRoot = path.parse(canonical).root;
  while (canonical.length > parsedRoot.length && (canonical.endsWith('/') || canonical.endsWith('\\'))) {
    canonical = canonical.slice(0, -1);
  }
  return canonical;
}

export function trustPathKey(rawPath: string): string {
  const canonical = canonicalizeTrustPath(rawPath).replace(/\\/g, '/');
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function defaultAntigravitySettingsPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
}

export function defaultCodexConfigPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.codex', 'config.toml');
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.atris-tmp-${randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

export function isAntigravityPathTrustedInCliConfig(
  targetPath: string,
  settingsPath = defaultAntigravitySettingsPath(),
): boolean {
  try {
    if (!fs.existsSync(settingsPath)) return false;
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed = JSON.parse(raw) as { trustedWorkspaces?: unknown };
    if (!Array.isArray(parsed?.trustedWorkspaces)) return false;
    const targetKey = trustPathKey(targetPath);
    return parsed.trustedWorkspaces.some(
      (entry) => typeof entry === 'string' && entry.trim().length > 0 && trustPathKey(entry) === targetKey,
    );
  } catch {
    return false;
  }
}

export function trustAntigravityPathInCliConfig(
  targetPath: string,
  settingsPath = defaultAntigravitySettingsPath(),
): boolean {
  try {
    const canonical = canonicalizeTrustPath(targetPath);
    const targetKey = trustPathKey(canonical);
    let parsed: Record<string, unknown> = {};
    if (fs.existsSync(settingsPath)) {
      const raw = fs.readFileSync(settingsPath, 'utf8');
      if (raw.trim()) {
        const candidate = JSON.parse(raw);
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
          return false;
        }
        parsed = candidate as Record<string, unknown>;
      }
    }
    const existing = Array.isArray(parsed.trustedWorkspaces)
      ? parsed.trustedWorkspaces.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    if (existing.some((entry) => trustPathKey(entry) === targetKey)) {
      return true;
    }
    const next = {
      ...parsed,
      trustedWorkspaces: [...existing, canonical],
    };
    writeFileAtomic(settingsPath, `${JSON.stringify(next, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

function unquoteTomlKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function isCodexPathTrustedInCliConfig(
  targetPath: string,
  configPath = defaultCodexConfigPath(),
): boolean {
  try {
    if (!fs.existsSync(configPath)) return false;
    const raw = fs.readFileSync(configPath, 'utf8');
    const targetKey = trustPathKey(targetPath);
    let inMatchingProject = false;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[')) {
        const match = /^\[\s*projects\.(.+?)\s*\]$/.exec(trimmed);
        if (match) {
          const projectPath = unquoteTomlKey(match[1]);
          inMatchingProject = projectPath.length > 0 && trustPathKey(projectPath) === targetKey;
        } else {
          inMatchingProject = false;
        }
        continue;
      }
      if (inMatchingProject) {
        const kv = /^trust_level\s*=\s*(.+?)\s*(?:#.*)?$/.exec(trimmed);
        if (kv && unquoteTomlKey(kv[1]).toLowerCase() === 'trusted') {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function trustCodexPathInCliConfig(
  targetPath: string,
  configPath = defaultCodexConfigPath(),
): boolean {
  try {
    const canonical = canonicalizeTrustPath(targetPath);
    if (isCodexPathTrustedInCliConfig(canonical, configPath)) {
      return true;
    }
    const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    const targetKey = trustPathKey(canonical);
    const lines = existing ? existing.split(/\r?\n/) : [];
    let matchingHeaderIdx = -1;
    let sectionEndIdx = lines.length;
    let trustLineIdx = -1;

    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[')) {
        if (matchingHeaderIdx >= 0) {
          sectionEndIdx = i;
          break;
        }
        const match = /^\[\s*projects\.(.+?)\s*\]$/.exec(trimmed);
        if (match) {
          const projectPath = unquoteTomlKey(match[1]);
          if (projectPath.length > 0 && trustPathKey(projectPath) === targetKey) {
            matchingHeaderIdx = i;
          }
        }
        continue;
      }
      if (matchingHeaderIdx >= 0 && /^trust_level\s*=/.test(trimmed)) {
        trustLineIdx = i;
      }
    }

    if (matchingHeaderIdx >= 0) {
      if (trustLineIdx >= 0) {
        lines[trustLineIdx] = 'trust_level = "trusted"';
      } else {
        lines.splice(sectionEndIdx, 0, 'trust_level = "trusted"');
      }
      const next = lines.join('\n');
      writeFileAtomic(configPath, next.endsWith('\n') ? next : `${next}\n`);
      return true;
    }

    const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n\n' : existing.length > 0 ? '\n' : '';
    const block = `[projects.${JSON.stringify(canonical)}]\ntrust_level = "trusted"\n`;
    writeFileAtomic(configPath, `${existing}${separator}${block}`);
    return true;
  } catch {
    return false;
  }
}

export interface WorkspaceTrustStoreOptions {
  antigravitySettingsPath?: string;
  codexConfigPath?: string;
}

export class WorkspaceTrustStore {
  private readonly antigravitySettingsPath: string;
  private readonly codexConfigPath: string;

  constructor(private readonly sqlite: Database.Database, options: WorkspaceTrustStoreOptions = {}) {
    this.antigravitySettingsPath = options.antigravitySettingsPath ?? defaultAntigravitySettingsPath();
    this.codexConfigPath = options.codexConfigPath ?? defaultCodexConfigPath();
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS workspace_cli_trust (
        workspace_id TEXT NOT NULL,
        runtime_type TEXT NOT NULL,
        trusted_path_key TEXT NOT NULL,
        trusted_path TEXT NOT NULL,
        trusted_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, runtime_type, trusted_path_key)
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_cli_trust_ws
        ON workspace_cli_trust(workspace_id, runtime_type);
    `);
  }

  isTrusted(
    workspaceId: string,
    runtimeType: TrustableCliRuntime,
    targetPath: string,
  ): WorkspaceTrustStatus {
    const canonical = canonicalizeTrustPath(targetPath);
    const key = trustPathKey(canonical);

    const row = this.sqlite
      .prepare('SELECT 1 FROM workspace_cli_trust WHERE workspace_id = ? AND runtime_type = ? AND trusted_path_key = ?')
      .get(workspaceId, runtimeType, key);
    if (row) {
      return { trusted: true, runtimeType, path: canonical, source: 'atris_trust' };
    }

    const cliTrusted = runtimeType === 'antigravity'
      ? isAntigravityPathTrustedInCliConfig(canonical, this.antigravitySettingsPath)
      : isCodexPathTrustedInCliConfig(canonical, this.codexConfigPath);
    if (cliTrusted) {
      return { trusted: true, runtimeType, path: canonical, source: 'cli_config' };
    }

    return { trusted: false, runtimeType, path: canonical, source: 'none' };
  }

  grantTrust(
    workspaceId: string,
    runtimeType: TrustTargetRuntime,
    targetPath: string,
  ): WorkspaceTrustGrantResult {
    const canonical = canonicalizeTrustPath(targetPath);
    const key = trustPathKey(canonical);
    const now = new Date().toISOString();
    const targets: TrustableCliRuntime[] = runtimeType === 'all' ? ['antigravity', 'codex'] : [runtimeType];

    const insert = this.sqlite.prepare(`
      INSERT INTO workspace_cli_trust (workspace_id, runtime_type, trusted_path_key, trusted_path, trusted_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, runtime_type, trusted_path_key) DO UPDATE SET
        trusted_path = excluded.trusted_path,
        trusted_at = excluded.trusted_at
    `);
    this.sqlite.transaction(() => {
      for (const rt of targets) {
        insert.run(workspaceId, rt, key, canonical, now);
      }
    })();

    let cliSynced = true;
    for (const rt of targets) {
      const ok = rt === 'antigravity'
        ? trustAntigravityPathInCliConfig(canonical, this.antigravitySettingsPath)
        : trustCodexPathInCliConfig(canonical, this.codexConfigPath);
      if (!ok) cliSynced = false;
    }

    return {
      trusted: true,
      runtimeType,
      path: canonical,
      cliSynced,
    };
  }
}

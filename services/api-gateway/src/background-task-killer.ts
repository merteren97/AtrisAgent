import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface StopWorkspaceBackgroundProcessOptions {
  cwd: string;
  commandLine?: string;
  summary?: string;
}

export interface StopWorkspaceBackgroundProcessResult {
  killedPids: number[];
}

export interface ProcessEntry {
  pid: number;
  ppid: number;
  name: string;
  commandLine: string;
}

const PROTECTED_BINARY_NAME_RE = /^(?:agy|antigravity|codex|claude|opencode|atris-agent|atrisagent|explorer|svchost|wininit|csrss|lsass|services|smss|systemd|init|launchd)(?:\.exe)?$/i;

const GENERIC_COMMAND_TOKENS = new Set([
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'bash', 'sh', 'zsh', 'node', 'node.exe', 'npm', 'npm.cmd', 'npx', 'npx.cmd',
  'pnpm', 'pnpm.cmd', 'yarn', 'yarn.cmd', 'bun', 'bun.exe', 'run', 'exec',
  'start', 'env', 'python', 'python3', 'cargo', 'cargo.exe',
  'dev', 'test', 'build', 'lint', 'web', 'api', 'app', 'watch', 'serve',
]);

function normalizeSlash(value: string): string {
  return value.replace(/\\/g, '/').toLowerCase().trim();
}

function extractExecutableName(commandLine: string): string {
  const trimmed = commandLine.trim();
  if (!trimmed) return '';
  let argv0 = '';
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    argv0 = end > 1 ? trimmed.slice(1, end) : trimmed.slice(1);
  } else if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    argv0 = end > 1 ? trimmed.slice(1, end) : trimmed.slice(1);
  } else {
    argv0 = trimmed.split(/\s+/)[0] || '';
  }
  const normalized = argv0.replace(/\\/g, '/');
  return path.posix.basename(normalized).toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesTokenWithBoundary(haystack: string, token: string): boolean {
  const re = new RegExp(`(?:^|[\\s"'=/\\\\])${escapeRegExp(token)}(?:$|[\\s"'&;|/\\\\])`, 'i');
  return re.test(haystack);
}

function matchesCwdWithBoundary(cmdNorm: string, normalizedCwd: string): boolean {
  const idx = cmdNorm.indexOf(normalizedCwd);
  if (idx < 0) return false;
  const end = idx + normalizedCwd.length;
  if (end === cmdNorm.length) return true;
  const nextChar = cmdNorm[end];
  return nextChar === '/' || nextChar === ' ' || nextChar === '"' || nextChar === "'" || nextChar === ';' || nextChar === '&';
}

export function deriveCommandTokens(commandLine?: string): string[] {
  if (!commandLine) return [];
  const cleaned = commandLine
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return [];

  const tokens = new Set<string>();
  const lower = cleaned.toLowerCase();

  // Extract explicit script names like `npm run tauri:dev`, `pnpm dev`, `yarn start`
  const scriptMatches = lower.matchAll(/\b(npm|pnpm|yarn|bun)\s+(run\s+)?([a-z0-9:_-]{2,})/gi);
  for (const m of scriptMatches) {
    const runner = m[1].toLowerCase();
    const hasRun = Boolean(m[2]);
    const script = m[3].trim();
    if (!GENERIC_COMMAND_TOKENS.has(script)) {
      tokens.add(script);
      if (script.includes(':')) tokens.add(script.replace(/:/g, ' '));
    } else {
      // Pair generic script names like `dev` with the runner (`npm run dev` / `pnpm dev`)
      tokens.add(hasRun ? `${runner} run ${script}` : `${runner} ${script}`);
    }
  }

  // Common dev server / watcher signatures
  for (const pattern of ['tauri:dev', 'tauri dev', 'next dev', 'vite dev', 'vite preview', 'vite', 'webpack serve', 'cargo run', 'cargo watch', 'nodemon', 'tsx watch', 'vitest']) {
    if (lower.includes(pattern)) tokens.add(pattern);
  }

  // Extract specific non-generic non-flag tokens if still empty
  if (tokens.size === 0) {
    const rawParts = cleaned
      .replace(/^["']|["']$/g, '')
      .split(/\s+/)
      .map(p => p.replace(/^["']+|["']+$/g, ''))
      .filter(p => p.length >= 4 && !p.startsWith('-'));
    for (const part of rawParts) {
      const base = path.basename(part).toLowerCase();
      if (!GENERIC_COMMAND_TOKENS.has(base) && base.length >= 4) {
        tokens.add(part.toLowerCase());
      }
    }
  }

  return Array.from(tokens).filter(t => t.length >= 3);
}

export function selectMatchingBackgroundPids(
  processes: ProcessEntry[],
  options: StopWorkspaceBackgroundProcessOptions & { selfPid?: number; parentPid?: number },
): number[] {
  const selfPid = options.selfPid ?? process.pid;
  const parentPid = options.parentPid ?? process.ppid;
  const normalizedCwd = normalizeSlash(options.cwd || '').replace(/\/+$/, '');
  const tokens = deriveCommandTokens(options.commandLine);
  if (!normalizedCwd || tokens.length === 0) return [];

  const protectedPids = new Set<number>([selfPid, parentPid].filter(p => Number.isInteger(p) && p > 0));
  const byPid = new Map<number, ProcessEntry>();
  const childrenByPpid = new Map<number, number[]>();
  for (const proc of processes) {
    byPid.set(proc.pid, proc);
    if (proc.ppid > 0 && proc.ppid !== proc.pid) {
      const list = childrenByPpid.get(proc.ppid) || [];
      list.push(proc.pid);
      childrenByPpid.set(proc.ppid, list);
    }
  }

  // Protect full ancestor chain of AtrisAgent
  let cursor = parentPid;
  for (let depth = 0; depth < 12 && cursor > 0; depth += 1) {
    protectedPids.add(cursor);
    const parent = byPid.get(cursor);
    if (!parent || parent.ppid === cursor) break;
    cursor = parent.ppid;
  }

  // Protect descendants of selfPid (API gateway's own MCP bridges / helper children)
  const queue = [selfPid];
  while (queue.length > 0 && protectedPids.size < 2048) {
    const current = queue.shift()!;
    for (const childPid of childrenByPpid.get(current) || []) {
      if (!protectedPids.has(childPid)) {
        protectedPids.add(childPid);
        queue.push(childPid);
      }
    }
  }

  const matched: number[] = [];
  for (const proc of processes) {
    if (!Number.isInteger(proc.pid) || proc.pid <= 0) continue;
    if (protectedPids.has(proc.pid)) continue;
    const cmd = proc.commandLine || '';
    const cmdNorm = normalizeSlash(cmd);
    if (!cmdNorm) continue;

    // Never kill CLI agent binaries or core OS/AtrisAgent host executables (check executable name / argv[0] only, not workspace path args)
    const procNameBase = path.posix.basename(normalizeSlash(proc.name || ''));
    const argv0Base = extractExecutableName(cmd);
    if (PROTECTED_BINARY_NAME_RE.test(procNameBase) || PROTECTED_BINARY_NAME_RE.test(argv0Base)) {
      continue;
    }

    const matchesCommand = tokens.some(tok => matchesTokenWithBoundary(cmdNorm, tok));
    if (!matchesCommand) continue;

    if (!matchesCwdWithBoundary(cmdNorm, normalizedCwd)) continue;

    matched.push(proc.pid);
  }

  return Array.from(new Set(matched));
}

async function listWindowsProcesses(): Promise<ProcessEntry[]> {
  const psScript = [
    '$ErrorActionPreference = "SilentlyContinue"',
    'Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine | ConvertTo-Json -Compress',
  ].join('; ');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript],
    {
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    },
  );
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed) as Array<{
    ProcessId?: number;
    ParentProcessId?: number;
    Name?: string;
    CommandLine?: string;
  }> | {
    ProcessId?: number;
    ParentProcessId?: number;
    Name?: string;
    CommandLine?: string;
  };
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows
    .filter(row => typeof row.ProcessId === 'number' && row.ProcessId > 0)
    .map(row => ({
      pid: row.ProcessId!,
      ppid: typeof row.ParentProcessId === 'number' ? row.ParentProcessId : 0,
      name: String(row.Name || ''),
      commandLine: String(row.CommandLine || ''),
    }));
}

async function listUnixProcesses(): Promise<ProcessEntry[]> {
  const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,comm=,args='], {
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const rows: ProcessEntry[] = [];
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number.parseInt(match[1], 10),
      ppid: Number.parseInt(match[2], 10),
      name: match[3],
      commandLine: match[4],
    });
  }
  return rows;
}

async function terminateProcessTree(pid: number): Promise<boolean> {
  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        timeout: 3_000,
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return false;
  }
  await new Promise(resolve => setTimeout(resolve, 250));
  try {
    process.kill(pid, 0);
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already exited
  }
  return true;
}

export async function stopWorkspaceBackgroundProcess(
  options: StopWorkspaceBackgroundProcessOptions,
): Promise<StopWorkspaceBackgroundProcessResult> {
  const cwd = options.cwd?.trim();
  const commandLine = options.commandLine?.trim();
  if (!cwd || !commandLine) return { killedPids: [] };

  let processes: ProcessEntry[];
  try {
    processes = process.platform === 'win32'
      ? await listWindowsProcesses()
      : await listUnixProcesses();
  } catch {
    return { killedPids: [] };
  }

  const targetPids = selectMatchingBackgroundPids(processes, { cwd, commandLine, summary: options.summary });
  const killedPids: number[] = [];
  for (const pid of targetPids) {
    const killed = await terminateProcessTree(pid);
    if (killed) killedPids.push(pid);
  }
  return { killedPids };
}

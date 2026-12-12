import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { redactSensitiveString } from '@atris-agent-code/event-bus';
import { ActionBroker } from '@atris-agent-code/policy-engine';

type Args = Record<string, unknown>;
type Field = { type: 'string'; maxLength: number; minLength: number; description?: string; enum?: string[] };
type Rule = Field | { type: 'integer'; minimum: number; maximum: number }
  | { type: 'array'; items: Field; minItems: number; maxItems: number };
function validArgument(rule: Rule, value: unknown): boolean {
  if (rule.type === 'array') {
    return Array.isArray(value) && value.length >= rule.minItems && value.length <= rule.maxItems &&
      Array.from(value).every(item => validArgument(rule.items, item));
  }
  if (rule.type === 'integer') {
    return typeof value === 'number' && Number.isInteger(value) && value >= rule.minimum && value <= rule.maximum;
  }
  return typeof value === 'string' && !value.includes('\0') && value.length >= rule.minLength && value.length <= rule.maxLength &&
    (!rule.enum || rule.enum.includes(value)) && Buffer.from(value).toString() === value;
}
const field = (maxLength: number, minLength = 1): Field => ({ type: 'string', minLength, maxLength });
const file = { ...field(512), description: 'Workspace-relative path using forward slashes.' };
const directory = { ...file, description: 'Workspace-relative directory or "." for root.' };
const expectedHash = { ...field(64), description: 'Current SHA-256 from workspace_read_file.' };
const commands = ['npm test', 'npm run build', 'npm run typecheck'];
const limit = 64 * 1024;
const broker = new ActionBroker();
function tool(name: string, description: string, properties: Record<string, Rule>) {
  return { name, description, inputSchema: { type: 'object' as const, properties, required: Object.keys(properties), additionalProperties: false } };
}

export const actionTools = [
  tool('workspace_tree', 'Explore up to 200 visible entries in one call. Depth 1 lists immediate children.', {
    path: directory, depth: { type: 'integer', minimum: 1, maximum: 4 },
  }),
  tool('workspace_read_files', 'Read up to 8 UTF-8 files and their SHA-256 values in one call, 64 KiB total.', {
    paths: { type: 'array', items: file, minItems: 1, maxItems: 8 },
  }),
  tool('workspace_list_files', 'List up to 200 visible entries in one directory.', { path: directory }),
  tool('workspace_search', 'Find literal text in small UTF-8 files under a directory. Returns up to 40 hits.', { path: directory, query: field(256) }),
  tool('workspace_read_file', 'Read a UTF-8 file up to 64 KiB and its SHA-256.', { path: file }),
  tool('workspace_write_file', 'Create or replace a UTF-8 file in an existing directory. For creation pass expectedHash "new".', {
    path: file, expectedHash: { ...expectedHash, description: 'Current SHA-256 or "new" for exclusive creation.' }, content: field(limit, 0),
  }),
  tool('workspace_apply_patch', 'Replace exactly one unique literal occurrence in a UTF-8 file.', {
    path: file, expectedHash, find: field(limit), replace: field(limit, 0),
  }),
  tool('workspace_git_diff', 'Show unstaged git diff for one existing workspace file.', { path: file }),
  tool('workspace_run_command', 'Run a local npm script with explicit approval. Executes project code with local user privileges.', {
    command: { ...field(32), enum: commands },
  }),
];

function checkedPath(root: string, relative: string, write = false, command?: string): string {
  const parts = relative === '.' ? [] : relative.split('/');
  let resolved = root;
  for (const part of parts) {
    if (!part || part.trim() !== part || part.startsWith('.') || part.endsWith('.') ||
      /[\\:<>"|?*\x00-\x1f~\u202a-\u202e\u2066-\u2069]/.test(part) ||
      /^(?:aux|prn|con|nul|com\d|lpt\d|node_modules|dist|target|credentials|secrets?)(?:\.|$)|\.(?:key|pfx|pem|p12|jks|kdbx|sqlite\d?|db)$/i.test(part)) {
      throw new Error('Workspace path is restricted.');
    }
    resolved = path.join(resolved, part);
    const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))) {
      throw new Error('Linked and special files are restricted.');
    }
  }
  broker.assertAllowed({
    action: command ? 'commandExecution' : write ? 'fileWrite' : 'plan',
    toolName: command ? 'run_command' : write ? 'write_file' : 'read_file',
    profile: 'ask', role: 'builder', boundary: 'workspace', command,
    workspacePath: root, path: resolved,
    runtimeCapabilities: { worktreeAwareness: true, interactiveApproval: true, structuredEventStreaming: true },
  });
  return resolved;
}

function resolveAction(cwd: string, name: string, args: Args) {
  const schema = actionTools.find(t => t.name === name)?.inputSchema;
  if (!schema || Object.keys(args).some(k => !schema.required.includes(k))) throw new Error('Unknown action or argument.');
  for (const [key, rule] of Object.entries(schema.properties)) {
    if (!validArgument(rule, args[key])) throw new Error('Invalid argument: ' + key);
  }
  const write = name === 'workspace_write_file' || name === 'workspace_apply_patch';
  if (write && !(args.expectedHash === 'new' && name === 'workspace_write_file') && !/^[a-f0-9]{64}$/.test(String(args.expectedHash))) {
    throw new Error('An expected SHA-256 revision is required.');
  }
  const root = fs.realpathSync.native(cwd);
  if (name === 'workspace_read_files') {
    let bytes = 0;
    const files = (args.paths as string[]).map(relative => {
      const filePath = checkedPath(root, relative);
      const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
      if (!stat?.isFile()) throw new Error('File not found.');
      bytes += stat.size;
      if (bytes > limit) throw new Error('Combined file size exceeds 64 KiB.');
      return { relative, filePath };
    });
    return { root, target: root, files };
  }
  const command = name === 'workspace_git_diff' ? 'git diff --no-ext-diff --no-textconv -- ' + args.path : args.command as string | undefined;
  const target = checkedPath(root, (args.path as string | undefined) ?? '.', write, command);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (name === 'workspace_tree' || name === 'workspace_list_files' || name === 'workspace_search' || name === 'workspace_run_command') {
    if (!stat?.isDirectory()) throw new Error('Directory not found.');
    if (command && !fs.statSync(checkedPath(root, 'package.json'), { throwIfNoEntry: false })?.isFile()) throw new Error('Missing package.json.');
  } else if (args.expectedHash === 'new') {
    if (stat || !fs.statSync(path.dirname(target), { throwIfNoEntry: false })?.isDirectory()) throw new Error('Expected a new file in an existing directory.');
  } else if (!stat?.isFile()) throw new Error('File not found.');
  return { root, target };
}

function safeError(error: unknown): never {
  if (error instanceof Error && 'errno' in error) throw new Error('Workspace operation failed. Check the path and permissions.');
  throw error;
}

export function validateAction(cwd: string, name: string, args: Args): void {
  try { resolveAction(cwd, name, args); } catch (error) { safeError(error); }
}

function sha256(text: string) { return createHash('sha256').update(text).digest('hex'); }

function readText(target: string) {
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('Only single-link files up to 64 KiB are supported.');
    const data = Buffer.alloc(stat.size);
    if (fs.readSync(fd, data) !== data.length || data.includes(0)) throw new Error('Expected a UTF-8 text file.');
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    if (redactSensitiveString(content) !== content) throw new Error('File contains potentially sensitive data.');
    return { content, hash: sha256(content), mode: stat.mode & 0o777 };
  } finally { fs.closeSync(fd); }
}

function writeText(root: string, target: string, args: Args) {
  const current = args.expectedHash === 'new' ? undefined : readText(target);
  if (current && current.hash !== args.expectedHash) throw new Error('Revision conflict. Read the file again.');
  let content = args.content as string;
  if (current && args.find !== undefined) {
    const find = args.find as string;
    const index = current.content.indexOf(find);
    if (index < 0 || index !== current.content.lastIndexOf(find)) throw new Error('Patch must match exactly once.');
    content = current.content.slice(0, index) + args.replace + current.content.slice(index + find.length);
  }
  if (Buffer.byteLength(content) > limit || redactSensitiveString(content) !== content) throw new Error('Content too large or potentially sensitive.');
  const temp = path.join(path.dirname(target), '.atris-' + randomUUID());
  const fd = fs.openSync(temp, 'wx', current?.mode ?? 0o600);
  try {
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    checkedPath(root, args.path as string, true);
    if (current) {
      if (readText(target).hash !== current.hash) throw new Error('Revision conflict. Read the file again.');
      fs.renameSync(temp, target);
    } else {
      fs.linkSync(temp, target); // Never overwrite a file created during the approval window.
    }
  } finally { fs.rmSync(temp, { force: true }); }
  return { path: args.path, hash: sha256(content) };
}

async function browse(root: string, target: string, query: string | undefined, signal: AbortSignal, depth = 1) {
  const dirs = [{ directory: target, level: 1 }];
  const entries: { path: string; type: string; line?: number; preview?: string }[] = [];
  let scanned = 0;
  while (dirs.length) {
    const { directory, level } = dirs.pop()!;
    checkedPath(root, path.relative(root, directory).split(path.sep).join('/') || '.');
    const stream = await fs.promises.opendir(directory);
    for await (const entry of stream) {
      signal.throwIfAborted();
      if (++scanned > 1500) return { entries, truncated: true };
      if (scanned % 32 === 0) await setImmediate();
      if (!entry.isFile() && !entry.isDirectory()) continue;
      const relative = path.relative(root, path.join(directory, entry.name)).split(path.sep).join('/');
      if (relative.length > 512 || redactSensitiveString(relative) !== relative) continue;
      try {
        const full = checkedPath(root, relative);
        if (!query) {
          entries.push({ path: relative, type: entry.isFile() ? 'file' : 'directory' });
        }
        if (entry.isDirectory()) {
          if (query || level < depth) dirs.push({ directory: full, level: level + 1 });
        } else if (query) {
          const { content } = readText(full);
          const index = content.indexOf(query);
          if (index >= 0) entries.push({ path: relative, type: 'file', line: content.slice(0, index).split('\n').length,
            preview: content.slice(Math.max(0, index - 60), index + 180) });
        }
      } catch { continue; } // Restricted, non-text or concurrently removed.
      if (entries.length >= (query ? 40 : 200)) return { entries, truncated: true };
    }
  }
  return { entries, truncated: false };
}

const windows = process.platform === 'win32';
function executable(root: string, name: string) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, name);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const real = fs.realpathSync.native(file);
    const relative = path.relative(root, real);
    if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return real;
  }
  throw new Error(name + ' is unavailable on PATH.');
}

// npm scripts run as the local user. Never pass gateway credentials, arbitrary flags or shell input.
async function runApproved(root: string, args: Args, signal: AbortSignal) {
  const git = !args.command;
  let file: string;
  let argv: string[];
  if (git) {
    file = executable(root, windows ? 'git.exe' : 'git');
    argv = ['--literal-pathspecs', '-c', 'core.fsmonitor=false', 'diff', '--no-ext-diff', '--no-textconv', '--', String(args.path)];
  } else {
    file = executable(root, windows ? 'node.exe' : 'npm');
    argv = String(args.command).split(' ').slice(1);
    // A standalone Node distribution (including the packaged runtime) may not ship npm.
    if (windows) argv.unshift(executable(root, path.join('node_modules', 'npm', 'bin', 'npm-cli.js')));
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LOCALAPPDATA|APPDATA|USERPROFILE|HOME|LANG)$/i.test(key)));
  return new Promise<{ exitCode: number | null; output: string; truncated: boolean }>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(file, argv, { cwd: root, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, CI: 'true', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: path.dirname(root) } });
    const chunks: Buffer[] = [];
    let size = 0;
    let stopped = false;
    function stop() {
      if (stopped || !child.pid) return;
      stopped = true;
      // Descendants can keep inherited stdio handles open after the parent exits.
      child.stdout.destroy();
      child.stderr.destroy();
      if (windows) {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
        killer.once('error', () => child.kill());
        killer.once('close', code => { if (code !== 0) child.kill(); });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    }
    const timer = setTimeout(stop, git ? 15_000 : 180_000);
    signal.addEventListener('abort', stop, { once: true });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => {
      if (size < limit) chunks.push(chunk.subarray(0, limit - size));
      size += chunk.length;
    });
    child.once('error', () => reject(new Error('Command could not start.')));
    child.once('close', exitCode => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (stopped) return reject(new Error(signal.aborted ? 'Command cancelled.' : 'Command timed out.'));
      const output = redactSensitiveString(Buffer.concat(chunks).toString('utf8')).replaceAll(root, '<workspace>');
      resolve({ exitCode, output, truncated: size > limit });
    });
  });
}

/** Call only after gateway approval of the action and its scope. */
export async function executeAction(cwd: string, name: string, args: Args, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  try {
    const { root, target, files } = resolveAction(cwd, name, args);
    switch (name) {
      case 'workspace_read_files': {
        let bytes = 0;
        return { files: files!.map(({ relative, filePath }) => {
          const { content, hash } = readText(filePath);
          bytes += Buffer.byteLength(content);
          if (bytes > limit) throw new Error('Combined file size exceeds 64 KiB.');
          return { path: relative, content, hash };
        }) };
      }
      case 'workspace_tree':
      case 'workspace_list_files':
      case 'workspace_search':
        return await browse(root, target, args.query as string | undefined, signal, args.depth as number | undefined);
      case 'workspace_read_file': {
        const { content, hash } = readText(target);
        return { path: args.path, content, hash };
      }
      case 'workspace_write_file':
      case 'workspace_apply_patch':
        return writeText(root, target, args);
      case 'workspace_git_diff':
        readText(target);
        return await runApproved(root, args, signal);
      case 'workspace_run_command':
        return await runApproved(root, args, signal);
      default: throw new Error('Unknown action.');
    }
  } catch (error) { safeError(error); }
}

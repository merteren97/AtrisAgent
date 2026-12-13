import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { actionTools, executeAction, isGitMutating, validateAction } from './external-mcp-actions';

function fixture(t: TestContext) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'external mcp '));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'project');
  fs.mkdirSync(root);
  const file = path.join(root, 'source.ts');
  fs.writeFileSync(file, 'line one\nline two\n');
  const run = (name: string, args: Record<string, unknown>, signal = new AbortController().signal) =>
    executeAction(root, 'workspace_' + name, args, signal);
  return { root, temp, run, file };
}

test('policy rejects unsafe paths, links, special files, non-enumerated arguments and commands', async t => {
  const { root, file, run, temp } = fixture(t);
  fs.symlinkSync(temp, path.join(root, 'escape'), 'junction');
  fs.linkSync(file, path.join(root, 'linked'));
  for (const target of ['../source.ts', 'C:/source.ts', 'source.ts:stream', '/file', 'secrets.json', '.env.local',
    'hi/.git/config', 'escape/next', 'dir\\source.ts', 'con.txt', 'file.', 'linked', '~tmp']) {
    assert.throws(() => validateAction(root, 'workspace_write_file', { path: target, content: 'change', expectedHash: 'new' }));
  }
  await assert.rejects(run('read_file', { path: 'source.ts' }), /Linked/);
  await assert.rejects(run('run_command', { command: 'npm test && whoami' }), /Invalid/);
  await assert.rejects(run('run_command', { command: 'npm test', cwd: temp }), /Unknown/);
  await assert.rejects(run('not_a_tool', {}), /Unknown/);
  assert.equal(new Set(actionTools.map(tool => tool.name)).size, 10);
});

test('edits use exact revisions, unique matching, exclusive creation and cancellation', async t => {
  const { root, run, file } = fixture(t);
  const { hash } = await run('read_file', { path: 'source.ts' }) as { hash: string };
  const patch = { path: 'source.ts', find: 'line', replace: 'row', expectedHash: hash };
  await assert.rejects(run('apply_patch', patch), /exactly once/);
  const exact = { ...patch, find: 'line one', replace: 'row $&' };
  await run('apply_patch', exact);
  assert.equal(fs.readFileSync(file, 'utf8'), 'row $&\nline two\n');
  await assert.rejects(run('apply_patch', exact), /conflict/);
  const create = { path: 'new.md', expectedHash: 'new', content: 'hello' };
  await assert.rejects(run('write_file', create, AbortSignal.abort()), /abort/i);
  await run('write_file', create);
  await assert.rejects(run('write_file', create), /new file/);
  assert.deepEqual(fs.readdirSync(root).sort(), ['new.md', 'source.ts']);
});

test('browse skips secrets, generated and binary files, search returns matching line numbers', async t => {
  const { root, run } = fixture(t);
  fs.writeFileSync(path.join(root, '.env'), 'line two');
  fs.writeFileSync(path.join(root, 'note.md'), 'token=abcdefghijklmn line two');
  fs.writeFileSync(path.join(root, 'binary'), '\0line two');
  fs.mkdirSync(path.join(root, 'node_modules'));
  await assert.rejects(run('read_file', { path: 'note.md' }), /sensitive/);
  const names = await run('list_files', { path: '.' }) as { entries: { path: string }[] };
  assert.deepEqual(names.entries.map(v => v.path).sort(), ['binary', 'note.md', 'source.ts']);
  const results = await run('search', { path: '.', query: 'line two' }) as { entries: { line: number }[] };
  assert.equal(results.entries.length, 1);
  assert.equal(results.entries[0].line, 2);
});

test('approved diff limits output to one literal file', async t => {
  const { root, run, file } = fixture(t);
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', 'source.ts'], { cwd: root });
  fs.appendFileSync(file, 'new line\n');
  const result = await run('git_diff', { path: 'source.ts' }) as { exitCode: number; output: string };
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /\+new line/);
});

test('approved script runs with a reduced environment and redacted output', async t => {
  const { root, run } = fixture(t);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node script.cjs' } }));
  fs.writeFileSync(path.join(root, 'script.cjs'), 'console.log("token=abcdefghijklmn", process.env.ATRIS_TEST_SECRET || "filtered")');
  const old = process.env.ATRIS_TEST_SECRET;
  try {
    process.env.ATRIS_TEST_SECRET = 'must-not-inherit';
    const result = await run('run_command', { command: 'npm test' }) as { exitCode: number; output: string };
    assert.equal(result.exitCode, 0, result.output);
    assert.match(result.output, /filtered/);
    assert.doesNotMatch(result.output, /must-not-inherit|abcdefghijklmn/);
  } finally {
    if (old === undefined) delete process.env.ATRIS_TEST_SECRET;
    else process.env.ATRIS_TEST_SECRET = old;
  }
});

test('cancellation stops an already running approved script', { timeout: 15_000 }, async t => {
  const { root, run } = fixture(t);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node slow.cjs' } }));
  fs.writeFileSync(path.join(root, 'slow.cjs'), 'setTimeout(() => {}, 8000)');
  const controller = new AbortController();
  const output = run('run_command', { command: 'npm test' }, controller.signal);
  const timeout = setTimeout(() => controller.abort(), 700);
  try { await assert.rejects(output, /cancelled/); } finally { clearTimeout(timeout); }
});

test('tree observes depth and visibility, including nested links and restricted directories', async t => {
  const { root, run, temp } = fixture(t);
  const docs = path.join(root, 'docs');
  fs.mkdirSync(path.join(docs, 'pages'), { recursive: true });
  fs.mkdirSync(path.join(docs, 'dist'));
  fs.symlinkSync(temp, path.join(docs, 'outside'), 'junction');
  fs.writeFileSync(path.join(docs, '.env'), 'private');
  fs.writeFileSync(path.join(docs, 'pages', 'intro.md'), 'intro');
  const tree = async (depth: unknown) => {
    const result = await run('tree', { path: '.', depth }) as { entries: { path: string }[] };
    return result.entries.map(entry => entry.path).sort();
  };
  assert.deepEqual(await tree(1), ['docs', 'source.ts']);
  assert.deepEqual(await tree(2), ['docs', 'docs/pages', 'source.ts']);
  assert.deepEqual(await tree(4), ['docs', 'docs/pages', 'docs/pages/intro.md', 'source.ts']);
  for (const depth of [undefined, '2', 0, 1.5, 5]) await assert.rejects(tree(depth), /Invalid/);
  await assert.rejects(run('tree', { path: 'docs/outside', depth: 2 }), /Linked/);
  await assert.rejects(run('tree', { path: '.', depth: 2 }, AbortSignal.abort()), /abort/i);
});

test('batch reads validate every file and reject the whole batch on unsafe or over-budget content', async t => {
  const { root, run } = fixture(t);
  const note = path.join(root, 'note.md');
  fs.writeFileSync(note, 'second');
  const paths = ['source.ts', 'note.md'];
  const files = await Promise.all(paths.map(path => run('read_file', { path })));
  assert.deepEqual(await run('read_files', { paths }), { files });
  for (const invalid of [[], Array(9).fill('source.ts'), ['source.ts', 1], ['source.ts', '.env'], ['source.ts', '../bad']]) {
    assert.throws(() => validateAction(root, 'workspace_read_files', { paths: invalid }));
  }
  fs.writeFileSync(note, 'token=abcdefghijklmn');
  await assert.rejects(run('read_files', { paths }), /sensitive/);
  fs.writeFileSync(note, 'é'.repeat(32 * 1024));
  assert.throws(() => validateAction(root, 'workspace_read_files', { paths }), /Combined/);
  await assert.rejects(run('read_files', { paths }), /Combined/);
});

test('workspace_git runs safe subcommands and rejects dangerous flags or metacharacters', async t => {
  const { root, run } = fixture(t);
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root });

  const status = await run('git', { subcommand: 'status', args: ['--short'] }) as { exitCode: number; output: string };
  assert.equal(status.exitCode, 0);
  assert.match(status.output, /\?\? source\.ts/);

  const statusNoArgs = await run('git', { subcommand: 'status' }) as { exitCode: number; output: string };
  assert.equal(statusNoArgs.exitCode, 0);

  const added = await run('git', { subcommand: 'add', args: ['source.ts'] }) as { exitCode: number };
  assert.equal(added.exitCode, 0);
  const committed = await run('git', { subcommand: 'commit', args: ['-m', 'initial commit'] }) as { exitCode: number; output: string };
  assert.equal(committed.exitCode, 0, committed.output);
  const log = await run('git', { subcommand: 'log', args: ['--oneline', '-n', '1'] }) as { exitCode: number; output: string };
  assert.equal(log.exitCode, 0);
  assert.match(log.output, /initial commit/);

  // Disallowed subcommands
  for (const subcommand of ['reset', 'clean', 'config', 'rebase', 'filter-branch']) {
    assert.throws(() => validateAction(root, 'workspace_git', { subcommand }), /Invalid/);
  }
  // Disallowed flags, refspecs, metacharacters, traversal
  for (const args of [
    ['-c', 'core.pager=evil'],
    ['--config-env=foo=BAR'],
    ['--exec=evil'],
    ['--upload-pack=evil'],
    ['--receive-pack=evil'],
    ['--ext-diff'],
    ['--textconv'],
    ['--output=out.txt'],
    ['--force'],
    ['-f'],
    ['--hard'],
    ['--mirror'],
    ['--delete'],
    ['-D', 'main'],
    ['-C', '..'],
    ['../outside'],
    ['main;whoami'],
    ['$(whoami)'],
    ['a\nb'],
    Array(13).fill('--short'),
  ]) {
    assert.throws(() => validateAction(root, 'workspace_git', { subcommand: 'status', args }));
  }
  assert.throws(() => validateAction(root, 'workspace_git', { subcommand: 'push', args: ['origin', '+main'] }), /refspec/);
  assert.throws(() => validateAction(root, 'workspace_git', { subcommand: 'push', args: ['origin', ':main'] }), /refspec/);

  // Read-only vs mutating classification
  assert.equal(isGitMutating({ subcommand: 'status' }), false);
  assert.equal(isGitMutating({ subcommand: 'branch', args: ['-a'] }), false);
  assert.equal(isGitMutating({ subcommand: 'branch', args: ['new-branch'] }), true);
  assert.equal(isGitMutating({ subcommand: 'remote', args: ['-v'] }), false);
  assert.equal(isGitMutating({ subcommand: 'remote', args: ['add', 'origin', 'https://example.com/repo.git'] }), true);
  assert.equal(isGitMutating({ subcommand: 'tag', args: ['-l'] }), false);
  assert.equal(isGitMutating({ subcommand: 'tag', args: ['v1.0.0'] }), true);
  assert.equal(isGitMutating({ subcommand: 'commit', args: ['-m', 'msg'] }), true);
  assert.equal(isGitMutating({ subcommand: 'push' }), true);
});

test('generalized workspace_run_command runs safe single commands and blocks shells/chaining/denylist', async t => {
  const { root, run } = fixture(t);
  const nodeOut = await run('run_command', { command: 'node -e "console.log(\'hello from node\')"' }) as { exitCode: number; output: string };
  assert.equal(nodeOut.exitCode, 0, nodeOut.output);
  assert.match(nodeOut.output, /hello from node/);

  const gitVer = await run('run_command', { command: 'git --version' }) as { exitCode: number; output: string };
  assert.equal(gitVer.exitCode, 0, gitVer.output);
  assert.match(gitVer.output, /git version/i);

  for (const unsafe of [
    'node -e "1" && whoami',
    'node -e "1" || whoami',
    'node -e "1"; whoami',
    'node -e "1" | cat',
    'node -e "`whoami`"',
    'node -e "$(whoami)"',
    'node -e "1" > out.txt',
    'cmd /c whoami',
    'powershell -Command Get-ChildItem',
    'sh -c id',
    'curl https://example.com',
    'wget https://example.com',
    'sudo rm -rf /',
    './local-bin --help',
    'node -e "unclosed',
  ]) {
    assert.throws(() => validateAction(root, 'workspace_run_command', { command: unsafe }), /Invalid/);
  }
});

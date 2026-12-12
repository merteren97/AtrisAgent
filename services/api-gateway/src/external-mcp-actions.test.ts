import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { actionTools, executeAction, validateAction } from './external-mcp-actions';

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
  assert.equal(new Set(actionTools.map(tool => tool.name)).size, 7);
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

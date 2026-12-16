import assert from 'node:assert/strict';
import { normalizeManualTool, sanitizePublicText } from './manual-tool-normalizer';

// 1. sanitizePublicText redacts BEFORE truncation
{
  const secretInput = `Authorization: Bearer super_secret_token_1234567890 ${'x'.repeat(200)}`;
  const sanitized = sanitizePublicText(secretInput, 40);
  assert.ok(sanitized);
  assert.ok(sanitized.length <= 40);
  assert.ok(!sanitized.includes('super_secret_token'));
  assert.ok(sanitized.includes('[REDACTED'));

  const skInput = 'Run with sk-abcdefghijklmnopqrstuvwxyz123456';
  const skSanitized = sanitizePublicText(skInput, 25);
  assert.ok(skSanitized);
  assert.ok(!skSanitized.includes('abcdefghijklmnopqrstuvwxyz'));

  const jwtInput = 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  assert.ok(!sanitizePublicText(jwtInput, 30)?.includes('eyJhbGci'));

  const shortBearer = sanitizePublicText('Bearer abc12345');
  assert.ok(shortBearer);
  assert.ok(!shortBearer.includes('abc12345'));
  assert.equal(shortBearer, 'Bearer [REDACTED]');

  assert.equal(sanitizePublicText(undefined), undefined);
  assert.equal(sanitizePublicText('   '), undefined);
}

// 2. Plan tools (safe counts only, no raw sensitive step content)
{
  const plan = normalizeManualTool('update_steps', {
    steps: [
      { title: 'SECRET_STEP_TITLE', status: 'done' },
      { title: 'SECRET_STEP_2', status: 'completed' },
      { title: 'SECRET_STEP_3', status: 'in_progress' },
      { title: 'SECRET_STEP_4', status: 'pending' },
      { title: 'SECRET_STEP_5', status: 'pending' },
    ],
  });
  assert.equal(plan.toolKind, 'plan');
  assert.equal(plan.labelKey, 'tool.plan');
  assert.deepEqual(plan.labelParams, { done: 2, total: 5 });
  assert.equal(plan.summary, 'Updated steps (2/5 done)');
  assert.ok(!JSON.stringify(plan).includes('SECRET_STEP'));

  const todoPlan = normalizeManualTool('TodoWrite', { todos: [{ status: 'pending' }, { status: 'pending' }] });
  assert.equal(todoPlan.summary, 'Updated steps (2)');
  assert.deepEqual(todoPlan.labelParams, { count: 2 });
  assert.equal(normalizeManualTool('update_plan').summary, 'Updated execution steps');
}

// 3. Read tools
{
  const readWin = normalizeManualTool('read_file', { Path: 'D:\\Users\\alice\\repo\\src\\index.ts' });
  assert.equal(readWin.toolKind, 'read');
  assert.equal(readWin.labelKey, 'tool.read');
  assert.equal(readWin.summary, 'Read index.ts');
  assert.equal(readWin.target, 'index.ts');

  const readRel = normalizeManualTool('Read', { file_path: 'src/routes/auth.ts' });
  assert.equal(readRel.toolKind, 'read');
  assert.equal(readRel.summary, 'Read auth.ts');
  assert.equal(readRel.target, 'src/routes/auth.ts');

  assert.equal(normalizeManualTool('view_file_outline').toolKind, 'read');
  assert.equal(normalizeManualTool('view_code_item').toolKind, 'read');
}

// 4. Search tools (redacted & truncated <= 60)
{
  const grep = normalizeManualTool('grep_search', { Query: `Authorization: Bearer secret_token_999999 ${'a'.repeat(80)}` });
  assert.equal(grep.toolKind, 'search');
  assert.equal(grep.labelKey, 'tool.search');
  assert.ok(grep.target && grep.target.length <= 60);
  assert.ok(!grep.target?.includes('secret_token_999999'));
  assert.ok(!grep.summary.includes('secret_token_999999'));

  const web = normalizeManualTool('search_web', { query: 'TypeScript 5.8 release notes' });
  assert.equal(web.toolKind, 'search');
  assert.equal(web.target, 'TypeScript 5.8 release notes');

  const ls = normalizeManualTool('list_dir', { DirectoryPath: '/Users/dev/project/services' });
  assert.equal(ls.toolKind, 'search');
  assert.equal(ls.labelKey, 'tool.search.list_dir');
  assert.deepEqual(ls.labelParams, { target: 'services' });
  assert.equal(ls.target, 'services');
  assert.equal(ls.summary, 'List services');

  const lsShort = normalizeManualTool('LS', { path: 'src/lib' });
  assert.equal(lsShort.toolKind, 'search');
  assert.equal(lsShort.labelKey, 'tool.search.list_dir');
  assert.deepEqual(lsShort.labelParams, { target: 'src/lib' });
}

// 5. Edit tools
{
  const edit = normalizeManualTool('replace_file_content', { TargetFile: '/home/user/repo/src/server.ts' });
  assert.equal(edit.toolKind, 'edit');
  assert.equal(edit.labelKey, 'tool.edit');
  assert.equal(edit.target, 'server.ts');
  assert.equal(edit.summary, 'Edited server.ts');

  const create = normalizeManualTool('write_file', { Path: '/home/user/repo/src/new-file.ts' });
  assert.equal(create.toolKind, 'edit');
  assert.equal(create.target, 'new-file.ts');
  assert.equal(create.summary, 'Created new-file.ts');

  const overwrite = normalizeManualTool('write_to_file', { TargetFile: 'src/existing.ts', Overwrite: true });
  assert.equal(overwrite.summary, 'Edited existing.ts');
}

// 6. Command tools
{
  const withSummary = normalizeManualTool('run_command', {
    CommandLine: 'curl -H "Authorization: Bearer my-secret-token-123456" https://api.test',
    toolSummary: 'Fetch status endpoint',
  });
  assert.equal(withSummary.toolKind, 'command');
  assert.equal(withSummary.labelKey, 'tool.command');
  assert.equal(withSummary.summary, 'Fetch status endpoint');

  const withoutSummary = normalizeManualTool('Bash', {
    command: 'api_key=super_secret_key_123456 npm test',
  });
  assert.equal(withoutSummary.toolKind, 'command');
  assert.equal(withoutSummary.labelKey, 'tool.command');
  assert.equal(withoutSummary.summary, 'Run command');
  assert.ok(!withoutSummary.summary.includes('super_secret_key_123456'));

  const rawPrivateCmd = normalizeManualTool('run_command', {
    CommandLine: 'demo --password PRIVATE_ARG',
  });
  assert.equal(rawPrivateCmd.toolKind, 'command');
  assert.equal(rawPrivateCmd.labelKey, 'tool.command');
  assert.equal(rawPrivateCmd.summary, 'Run command');
  assert.equal(rawPrivateCmd.target, undefined);
  assert.ok(!rawPrivateCmd.summary.includes('PRIVATE_ARG'));

  const cmdStatus = normalizeManualTool('command_status', { TaskId: 'task-1' });
  assert.equal(cmdStatus.toolKind, 'command');
  assert.equal(cmdStatus.labelKey, 'tool.command.status');
  assert.equal(cmdStatus.summary, 'Check command status');

  for (const unsafeSummary of [
    'npm test --watch',
    'curl -H "Authorization: Bearer tok"',
    'cat .env | grep KEY',
    'echo hi > out.txt',
    'API_KEY=123 npm test',
    'a'.repeat(61),
  ]) {
    const rejected = normalizeManualTool('run_command', { toolSummary: unsafeSummary });
    assert.equal(rejected.summary, 'Run command', `Unsafe summary must fall back: ${unsafeSummary}`);
    const rejectedStatus = normalizeManualTool('command_status', { toolSummary: unsafeSummary });
    assert.equal(rejectedStatus.labelKey, 'tool.command.status');
    assert.equal(rejectedStatus.summary, 'Check command status');
  }
}

// 7. Subagent, coordination, MCP, other
{
  const sub = normalizeManualTool('Agent', { subagent_type: 'Explore', model: 'sonnet' });
  assert.equal(sub.toolKind, 'subagent');
  assert.equal(sub.labelKey, 'tool.subagent');
  assert.equal(sub.summary, 'Explore (sonnet)');

  const coord = normalizeManualTool('read_board', { since: 3 });
  assert.equal(coord.toolKind, 'coordination');
  assert.equal(coord.labelKey, 'tool.coordination');

  const mcp = normalizeManualTool('mcp__github__list_issues');
  assert.equal(mcp.toolKind, 'mcp');
  assert.equal(mcp.labelKey, 'tool.mcp');
  assert.equal(mcp.summary, 'github: list_issues');

  const other = normalizeManualTool('my_custom_helper_tool');
  assert.equal(other.toolKind, 'other');
  assert.equal(other.labelKey, 'tool.other');
  assert.equal(other.summary, 'My custom helper tool');
}

console.log('Manual tool normalizer unit tests passed.');

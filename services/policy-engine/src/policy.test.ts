import { PolicyEngine, resolveAutomationAction, trustProfileForExecutionMode } from './policy';

async function runPolicyTests() {
  console.log('--- Starting PolicyEngine Security Controls Tests ---');
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`[PASS] ${message}`);
      passed++;
    } else {
      console.error(`[FAIL] ${message}`);
      failed++;
    }
  }

  const engine = new PolicyEngine('balanced');

  // Test 1: Path Traversal Protection
  assert(!engine.isPathAllowed('../../etc/passwd'), 'Blocks path traversal with ../');
  assert(!engine.isPathAllowed('src\\..\\..\\secret.txt'), 'Blocks path traversal with Windows ..\\');
  assert(!engine.isPathAllowed('/workspace/.env'), 'Blocks access to .env sensitive file');
  assert(engine.isPathAllowed('src/components/button.tsx'), 'Allows clean relative path');
  assert(!engine.isPathAllowed('/other/dir/file.txt', '/workspace/root'), 'Blocks path outside workspace boundary');
  assert(!engine.isPathAllowed('/workspace/root-secrets/file.txt', '/workspace/root'), 'Blocks sibling paths that only share a string prefix with the workspace');

  // Test 2: Command Denylist Filtering
  const cmdCheck1 = engine.validateCommand('rm -rf /');
  assert(!cmdCheck1.allowed, 'Blocks rm -rf command via denylist');

  const cmdCheck2 = engine.validateCommand('git status');
  assert(cmdCheck2.allowed, 'Allows git status command');

  // Test 3: Secret Redaction
  const rawLog = 'Connecting with sk-proj-1234567890abcdef12345678 and Authorization: Bearer eyJhbGciOi...';
  const redacted = engine.redactSecrets(rawLog);
  assert(!redacted.includes('sk-proj-1234567890abcdef12345678'), 'Redacts API Key from string');
  assert(!redacted.includes('Authorization: Bearer eyJhbGciOi...'), 'Redacts Authorization header from string');
  assert(redacted.includes('[REDACTED_API_KEY]'), 'Includes REDACTED_API_KEY placeholder');

  const objLog = {
    user: 'admin',
    apiKey: 'sk-proj-99999999999999999999',
    config: {
      password: 'super-secret-password',
      normalVal: 'hello',
    },
  };
  const redactedObj = engine.redactObject(objLog);
  assert(redactedObj.apiKey === '[REDACTED]', 'Redacts apiKey object field');
  assert(redactedObj.config.password === '[REDACTED]', 'Redacts password nested object field');
  assert(redactedObj.config.normalVal === 'hello', 'Preserves non-secret fields');

  // Test 4: Trust Modes Matrix
  const reviewEngine = new PolicyEngine('review_driven');
  assert(reviewEngine.getConfig().planApproval === 'always', 'review_driven requires planApproval always');

  const autoEngine = new PolicyEngine('autonomous');
  assert(autoEngine.getConfig().planApproval === 'never', 'autonomous has planApproval never');
  assert(resolveAutomationAction('ask', 'fileWrite') === 'ask', 'Ask profile requires governed file-write approval');
  assert(resolveAutomationAction('review', 'workspaceApply') === 'review', 'Review profile preserves a distinct reviewed workspace apply');
  assert(resolveAutomationAction('auto', 'gitPush') === 'ask', 'Auto profile still requires explicit push approval');
  assert(resolveAutomationAction('auto', 'packageInstall', { packageInstall: 'deny' }) === 'deny', 'per-action override wins over profile defaults');
  assert(trustProfileForExecutionMode('autonomous') === 'auto', 'autonomous execution mode recovers the auto trust profile');
  assert(trustProfileForExecutionMode('review_driven') === 'ask', 'review-driven execution mode recovers the ask trust profile');
  assert(trustProfileForExecutionMode('balanced') === undefined && trustProfileForExecutionMode('candidate') === undefined,
    'balanced and candidate modes do not infer permissions when a policy snapshot is absent');

  // Test 5: Shell marker hardening ('bash') + read-only inspection for reviewer/researcher
  assert(!engine.canExecuteTool('reviewer', 'shell'), 'Reviewer cannot execute unrestricted shell without a safe command');
  assert(!engine.canExecuteTool('reviewer', 'bash'), 'Reviewer cannot execute unrestricted bash without a safe command');
  assert(!engine.canExecuteTool('researcher', 'bash'), 'Researcher cannot execute unrestricted bash without a safe command');
  assert(!engine.canExecuteTool('orchestrator', 'bash'), 'Orchestrator cannot execute bash');
  assert(engine.canExecuteTool('reviewer', 'bash', 'git diff --stat'), 'Reviewer can execute validated read-only git diff');
  assert(engine.canExecuteTool('reviewer', 'shell', 'git status --short'), 'Reviewer can execute validated read-only git status');
  assert(engine.canExecuteTool('researcher', 'shell', 'git log -n 5 --oneline'), 'Researcher can execute validated read-only git log');
  assert(engine.canExecuteTool('researcher', 'shell', 'git show HEAD:package.json'), 'Researcher can execute validated read-only git show');
  assert(engine.canExecuteTool('researcher', 'shell', 'git rev-parse --git-common-dir'), 'Researcher can execute validated read-only git rev-parse');
  assert(engine.canExecuteTool('researcher', 'shell', 'rg "PolicyEngine" services/'), 'Researcher can execute validated read-only rg');
  assert(engine.canExecuteTool('reviewer', 'shell', 'dir /b'), 'Reviewer can execute validated read-only dir');
  assert(engine.canExecuteTool('reviewer', 'shell', 'ls -la'), 'Reviewer can execute validated read-only ls');
  assert(engine.canExecuteTool('reviewer', 'shell', 'powershell.exe -NoProfile -Command "git diff"'), 'Reviewer can execute Windows-wrapped read-only git diff');
  assert(!engine.canExecuteTool('reviewer', 'shell', 'git commit -m "nope"'), 'Reviewer cannot execute mutating git commit');
  assert(!engine.canExecuteTool('reviewer', 'shell', 'git diff --output=leak.txt'), 'Reviewer cannot write files via git diff --output');
  assert(!engine.canExecuteTool('reviewer', 'shell', 'git status > out.txt'), 'Reviewer cannot redirect read-only command output');
  assert(!engine.canExecuteTool('researcher', 'shell', 'rm -rf /'), 'Researcher cannot execute destructive commands');
  assert(!engine.canExecuteTool('reviewer', 'write_file', 'git status'), 'Reviewer cannot bypass write_file block with a read-only command');

  // Test 6: Windows shell wrapper unwrapping in validateCommand
  assert(engine.validateCommand('powershell.exe -NoProfile -Command "git status"').allowed, 'Unwraps powershell.exe -NoProfile -Command for safe inner command');
  assert(engine.validateCommand('pwsh -Command "git diff --stat"').allowed, 'Unwraps pwsh -Command for safe inner command');
  assert(engine.validateCommand('cmd.exe /c "dir /b"').allowed, 'Unwraps cmd.exe /c for safe inner command');
  assert(!engine.validateCommand('powershell.exe -NoProfile -Command "rm -rf /"').allowed, 'Rejects destructive inner command inside powershell wrapper');
  assert(!engine.validateCommand('cmd.exe /c "git status && rm -rf /"').allowed, 'Rejects shell chaining inside cmd.exe wrapper');
  assert(!engine.validateCommand('pwsh -Command "git status; whoami"').allowed, 'Rejects semicolon chaining inside pwsh wrapper');
  assert(!engine.validateCommand('powershell.exe -NoProfile -Command "echo $(whoami)"').allowed, 'Rejects command substitution inside powershell wrapper');
  assert(!engine.validateCommand('powershell.exe -NoProfile -Command "git status `whoami`"').allowed, 'Rejects backtick substitution inside powershell wrapper');
  assert(!engine.validateCommand('powershell.exe -EncodedCommand ZQBjAGgAbwA=').allowed, 'Still blocks opaque PowerShell -EncodedCommand');
  assert(!engine.validateCommand('powershell.exe -NoProfile -Command "cmd.exe /c git status"').allowed, 'Still blocks nested subshell inside unwrapped Windows wrapper');
  assert(!engine.validateCommand('bash -c "git status"').allowed, 'Still blocks POSIX bash -c subshell');

  console.log(`\nPolicy Test Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

runPolicyTests().catch((err) => {
  console.error('Policy test error:', err);
  process.exit(1);
});

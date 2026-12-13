import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ChildProcess } from 'child_process';
import {
  assertRuntimeLaunchPreconditions,
  normalizeExecutablePath,
  prepareInteractiveTerminalLaunch,
  prepareBackgroundSpawnOptions,
  prepareRuntimeCommand,
  runCommand,
  sanitizedChildEnv,
  spawnHiddenChecked,
  terminateProcessTree,
  waitForHttp,
} from './runtime-utils';

async function runTests() {
  console.log('--- Starting Runtime Command Utility Tests ---');
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`[PASS] ${message}`);
      passed += 1;
    } else {
      console.error(`[FAIL] ${message}`);
      failed += 1;
    }
  }

  const decodeBase64 = (value: string | undefined) => Buffer.from(value || '', 'base64').toString('utf8');

  const cleanedEnv = sanitizedChildEnv({
    PATH: '/usr/bin',
    ATRIS_RUNTIME_TOKEN: 'secret-rt',
    ATRIS_CONTROL_PLANE_TOKEN: 'secret-cp',
    ATRIS_CONTROL_PLANE_URL: 'http://127.0.0.1:3001',
    ATRIS_HUB_API_KEY: 'secret-hub',
    ATRIS_HUB_SESSION: 'hub-sess',
    ATRIS_AGENT_DATA_DIR: '/data/atris',
  });
  assert(
    !('ATRIS_RUNTIME_TOKEN' in cleanedEnv)
      && !('ATRIS_CONTROL_PLANE_TOKEN' in cleanedEnv)
      && !('ATRIS_CONTROL_PLANE_URL' in cleanedEnv)
      && !('ATRIS_HUB_API_KEY' in cleanedEnv)
      && !('ATRIS_HUB_SESSION' in cleanedEnv),
    'sanitizedChildEnv strips internal Atris runtime/control-plane/hub tokens',
  );
  assert(
    cleanedEnv.PATH === '/usr/bin' && cleanedEnv.ATRIS_AGENT_DATA_DIR === '/data/atris',
    'sanitizedChildEnv preserves unrelated environment variables',
  );

  const windowsBackgroundOptions = prepareBackgroundSpawnOptions({
    shell: true,
    windowsHide: false,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  }, 'win32');
  assert(windowsBackgroundOptions.shell === false, 'forces background runtime launches to bypass the shell');
  assert(windowsBackgroundOptions.windowsHide === true, 'forces background runtime launches to hide Windows consoles');
  assert(windowsBackgroundOptions.detached === false, 'keeps Windows background children attached for reliable tree cancellation');
  assert(
    JSON.stringify(windowsBackgroundOptions.stdio) === JSON.stringify(['pipe', 'pipe', 'pipe']),
    'preserves background runtime streaming and stdin/stdout configuration',
  );
  assert(
    prepareBackgroundSpawnOptions({ detached: false }, 'linux').detached === true,
    'preserves detached process-group behavior on non-Windows platforms',
  );

  const escalationSignals: Array<NodeJS.Signals | number | undefined> = [];
  let confirmedSignal: NodeJS.Signals | null = null;
  const signaledChild = {
    exitCode: null,
    get signalCode() { return confirmedSignal; },
    killed: true,
    pid: undefined,
    kill(signal?: NodeJS.Signals | number) {
      escalationSignals.push(signal);
      confirmedSignal = typeof signal === 'string' ? signal : null;
      return true;
    },
  } as unknown as ChildProcess;
  await terminateProcessTree(signaledChild, true);
  assert(
    escalationSignals.length === 1 && escalationSignals[0] === 'SIGKILL',
    'force-escalates after a prior signal set killed=true without confirming process exit',
  );
  await terminateProcessTree(signaledChild, true);
  assert(escalationSignals.length === 1, 'keeps repeated termination safe after signal exit is confirmed');

  const cancelled = await spawnHiddenChecked(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await terminateProcessTree(cancelled);
  assert(cancelled.exitCode != null || cancelled.signalCode != null, 'cancellation confirms actual child exit before returning to filesystem cleanup');

  const quotedOpenCode = '"C:\\Users\\ExampleUser\\AppData\\Roaming\\npm\\opencode.cmd"';
  assert(
    normalizeExecutablePath(quotedOpenCode) === 'C:\\Users\\ExampleUser\\AppData\\Roaming\\npm\\opencode.cmd',
    'normalizes legacy executable paths with wrapping quotes',
  );

  const prepared = prepareRuntimeCommand(
    quotedOpenCode,
    ['serve', '--hostname', '127.0.0.1', '--port', '4096'],
    'win32',
    { ComSpec: 'C:\\untrusted\\cmd.exe', SystemRoot: 'C:\\untrusted-windows' },
  );
  assert(prepared.command === 'powershell.exe', 'routes Windows script shims through the static PowerShell bridge');
  assert(prepared.usesPowerShellBridge === true, 'marks Windows script shims as bridged invocations');
  assert(prepared.args.includes('-EncodedCommand'), 'uses a static encoded PowerShell program instead of a dynamic shell command string');
  assert(
    !prepared.args.join(' ').includes('opencode.cmd') && !prepared.args.join(' ').includes('serve'),
    'does not interpolate executable paths or runtime arguments into PowerShell argv',
  );
  assert(
    decodeBase64(prepared.env?.ATRIS_RUNTIME_COMMAND_B64) === 'C:\\Users\\ExampleUser\\AppData\\Roaming\\npm\\opencode.cmd',
    'transfers the normalized wrapper path as an opaque environment value',
  );
  assert(
    JSON.stringify(JSON.parse(decodeBase64(prepared.env?.ATRIS_RUNTIME_ARGS_B64)))
      === JSON.stringify(['serve', '--hostname', '127.0.0.1', '--port', '4096']),
    'transfers runtime argv losslessly through Base64 JSON',
  );
  assert(
    prepared.command !== 'C:\\untrusted\\cmd.exe' && !prepared.args.join(' ').includes('C:\\untrusted-windows'),
    'does not trust caller-controlled ComSpec or SystemRoot values as shell executables',
  );

  const interactiveCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-interactive-terminal-'));
  try {
    const interactive = prepareInteractiveTerminalLaunch(
      process.execPath,
      ['--print', 'sign-in & continue', '--output-format', 'json'],
      { cwd: interactiveCwd, title: 'Antigravity CLI Sign-In' },
      'win32',
      { Path: 'C:\\Windows\\System32' },
    );
    assert(interactive.command === 'powershell.exe', 'uses PowerShell as the visible Windows terminal host');
    assert(interactive.args.includes('-NoExit'), 'keeps the sign-in terminal open after the CLI exits');
    assert(!interactive.args.includes('-NonInteractive'), 'keeps the sign-in host interactive for browser/terminal setup');
    assert(interactive.args.includes('-WindowStyle') && interactive.args.includes('Normal'), 'requests a normal visible PowerShell window explicitly');
    assert(!interactive.args.includes('Hidden') && !interactive.args.includes('hidden'), 'does not hide the sign-in terminal window');
    assert(
      JSON.stringify(JSON.parse(decodeBase64(interactive.env.ATRIS_TERMINAL_ARGS_B64)))
        === JSON.stringify(['--print', 'sign-in & continue', '--output-format', 'json']),
      'passes interactive CLI arguments without PowerShell-only flags or shell interpolation',
    );
    assert(decodeBase64(interactive.env.ATRIS_TERMINAL_CWD_B64) === interactiveCwd, 'passes the interactive working directory as opaque data');
    assert(decodeBase64(interactive.env.ATRIS_TERMINAL_TITLE_B64) === 'Antigravity CLI Sign-In', 'passes the interactive window title as opaque data');
  } finally {
    fs.rmSync(interactiveCwd, { recursive: true, force: true });
  }

  const resolutionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-path-resolution-'));
  try {
    fs.writeFileSync(path.join(resolutionRoot, 'atris-cli.cmd'), '@echo off\r\n', 'utf8');
    fs.writeFileSync(path.join(resolutionRoot, 'atris-cli.ps1'), 'Write-Output ignored\r\n', 'utf8');
    const resolvedBareCommand = prepareRuntimeCommand(
      'atris-cli',
      ['--version'],
      'win32',
      { Path: resolutionRoot, ComSpec: 'C:\\untrusted\\cmd.exe' },
    );
    assert(resolvedBareCommand.command === 'powershell.exe', 'resolves a bare Windows CLI name before entering the static bridge');
    assert(
      decodeBase64(resolvedBareCommand.env?.ATRIS_RUNTIME_COMMAND_B64).endsWith('atris-cli.cmd'),
      'prefers the native cmd shim when a PowerShell shim would collapse argv',
    );
  } finally {
    fs.rmSync(resolutionRoot, { recursive: true, force: true });
  }

  const originalFetch = globalThis.fetch;
  const startedAt = Date.now();
  try {
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    })) as typeof fetch;
    await waitForHttp('http://127.0.0.1:1/health', {}, 40);
    assert(false, 'bounds an individual hung startup health request');
  } catch {
    assert(Date.now() - startedAt < 1_500, 'bounds an individual hung startup health request');
  } finally {
    globalThis.fetch = originalFetch;
  }

  const hostileArguments = [
    'hello&echo injected',
    'left|right',
    'redirect>file',
    '100% complete',
    'caret^value',
    'bang!value',
    'quote"value',
    'trailing\\',
  ];
  const hostilePrepared = prepareRuntimeCommand(
    'C:\\tools\\agent.cmd',
    hostileArguments,
    'win32',
    { ComSpec: 'C:\\untrusted\\cmd.exe' },
  );
  const staticPowerShellArgv = hostilePrepared.args.join(' ');
  assert(
    hostileArguments.every((argument) => !staticPowerShellArgv.includes(argument)),
    'keeps metacharacter-bearing runtime arguments out of the shell program text',
  );
  assert(
    JSON.stringify(JSON.parse(decodeBase64(hostilePrepared.env?.ATRIS_RUNTIME_ARGS_B64))) === JSON.stringify(hostileArguments),
    'preserves hostile-looking arguments as data rather than shell syntax',
  );

  const missingCwd = path.join(os.tmpdir(), `atris-missing-cwd-${crypto.randomUUID()}`);
  try {
    assertRuntimeLaunchPreconditions(process.execPath, missingCwd);
    assert(false, 'rejects a missing runtime working directory before spawning');
  } catch (error: any) {
    assert(
      String(error?.message || error).includes('Runtime working directory is unavailable'),
      'rejects a missing runtime working directory before spawning',
    );
  }

  const missingExecutable = path.join(os.tmpdir(), `atris-missing-runtime-${crypto.randomUUID()}${process.platform === 'win32' ? '.exe' : ''}`);
  try {
    assertRuntimeLaunchPreconditions(missingExecutable, os.tmpdir());
    assert(false, 'rejects stale explicit runtime executable paths before spawning');
  } catch (error: any) {
    assert(
      String(error?.message || error).includes('Runtime executable no longer exists'),
      'rejects stale explicit runtime executable paths before spawning',
    );
  }

  try {
    await spawnHiddenChecked(`atris-runtime-does-not-exist-${crypto.randomUUID()}`, [], { stdio: 'ignore' });
    assert(false, 'converts asynchronous ENOENT into a caught runtime launch failure');
  } catch (error: any) {
    assert(
      /Runtime command|Runtime process could not start/i.test(String(error?.message || error)),
      'converts asynchronous ENOENT into a caught runtime launch failure',
    );
  }

  // Discovery/auth helper commands are expected to return compact metadata. A
  // malfunctioning or hostile CLI must not be able to grow the API process heap
  // without bound before a timeout is reached.
  try {
    await runCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(32768))'], {
      timeoutMs: 5_000,
      maxOutputBytes: 4_096,
    });
    assert(false, 'rejects helper commands that exceed the configured stdout capture limit');
  } catch (error: any) {
    assert(error?.code === 'OUTPUT_LIMIT_EXCEEDED' && error?.stream === 'stdout', 'reports deterministic stdout output-limit failure');
    assert(Buffer.byteLength(String(error?.stdout || ''), 'utf8') <= 4_096, 'keeps captured stdout memory within the configured byte limit');
  }

  try {
    await runCommand(process.execPath, ['-e', 'process.stderr.write("e".repeat(32768))'], {
      timeoutMs: 5_000,
      maxOutputBytes: 4_096,
    });
    assert(false, 'rejects helper commands that exceed the configured stderr capture limit');
  } catch (error: any) {
    assert(error?.code === 'OUTPUT_LIMIT_EXCEEDED' && error?.stream === 'stderr', 'reports deterministic stderr output-limit failure');
    assert(Buffer.byteLength(String(error?.stderr || ''), 'utf8') <= 4_096, 'keeps captured stderr memory within the configured byte limit');
  }

  if (process.platform === 'win32') {
    // GitHub-hosted Windows runners can spend several seconds cold-starting the
    // PowerShell -> Node -> cmd bridge. These success-path checks validate argv
    // integrity and injection isolation; timeout enforcement is covered below.
    const liveBridgeSuccessTimeoutMs = 30_000;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris runtime wrapper '));
    const wrapper = path.join(root, 'test wrapper.cmd');
    const printer = path.join(root, 'print-args.cjs');
    fs.writeFileSync(printer, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));', 'utf8');
    fs.writeFileSync(wrapper, '@echo off\r\nnode "%~dp0print-args.cjs" %*\r\n', 'utf8');
    const dangerousArguments = [
      'hello world',
      'hello&echo ATRIS_INJECTED',
      'left|right',
      'redirect>injected.txt',
      '100% complete',
      'caret^value',
      'bang!value',
      'quote"value',
      'trailing\\',
    ];
    try {
      const result = await runCommand(`"${wrapper}"`, dangerousArguments, { cwd: root, timeoutMs: liveBridgeSuccessTimeoutMs });
      const received = JSON.parse(result.stdout.trim()) as string[];
      assert(
        JSON.stringify(received) === JSON.stringify(dangerousArguments),
        'preserves spaces, quotes and command metacharacters as literal .cmd arguments through the static bridge',
      );
      assert(!fs.existsSync(path.join(root, 'injected.txt')), 'does not allow a prompt argument to create a redirected file');
      assert(!result.stdout.includes('\nATRIS_INJECTED'), 'does not execute an injected command separator payload');

      const genericWrapper = path.join(root, 'generic wrapper.cmd');
      const powershellPrinter = path.join(root, 'print-args.ps1');
      fs.writeFileSync(powershellPrinter, 'ConvertTo-Json -InputObject ([string[]]$args) -Compress', 'utf8');
      fs.writeFileSync(genericWrapper, '@echo off\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File "%~dp0print-args.ps1" %*\r\n', 'utf8');
      const genericArguments = ['hello world', '--mode', 'safe'];
      const genericResult = await runCommand(`"${genericWrapper}"`, genericArguments, { cwd: root, timeoutMs: liveBridgeSuccessTimeoutMs });
      const genericReceived = JSON.parse(genericResult.stdout.trim()) as string[];
      assert(
        JSON.stringify(genericReceived) === JSON.stringify(genericArguments),
        'forwards arguments to a non-Node .cmd wrapper without relying on NODE_OPTIONS',
      );

      const failingShim = path.join(root, 'catalog-error.ps1');
      fs.writeFileSync(failingShim, [
        'Write-Progress -Activity "Loading model catalog" -PercentComplete 50',
        '[Console]::Error.WriteLine("Unknown catalog option")',
        'exit 1',
      ].join('\n'));
      try {
        await runCommand(failingShim, [], { cwd: root, timeoutMs: liveBridgeSuccessTimeoutMs });
        assert(false, 'surfaces a failed model catalog command');
      } catch (error: any) {
        assert(error.exitCode === 1 && error.message.trim() === 'Unknown catalog option',
          'reports the CLI error without PowerShell progress or CLIXML');
      }

      const cancellationMarker = path.join(root, 'descendant-survived.txt');
      const cancellationWorker = path.join(root, 'cancellation-worker.cjs');
      const cancellationWrapper = path.join(root, 'cancellation-wrapper.cmd');
      fs.writeFileSync(
        cancellationWorker,
        `const fs = require('node:fs'); setTimeout(() => fs.writeFileSync(${JSON.stringify(cancellationMarker)}, 'alive'), 800); setInterval(() => {}, 1000);`,
        'utf8',
      );
      fs.writeFileSync(cancellationWrapper, '@echo off\r\nnode "%~dp0cancellation-worker.cjs"\r\n', 'utf8');
      try {
        await runCommand(cancellationWrapper, [], { cwd: root, timeoutMs: 100 });
        assert(false, 'times out a Windows wrapper command');
      } catch (error: any) {
        assert(String(error?.message || error).includes('timed out'), 'times out a Windows wrapper command');
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert(!fs.existsSync(cancellationMarker), 'kills Windows wrapper descendants when a background command times out');
    } catch (error: any) {
      console.error('[FAIL] securely executes a quoted .cmd path containing spaces through the static bridge');
      console.error(error?.message || error);
      failed += 1;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  } else {
    console.log('[SKIP] live .cmd bridge and metacharacter isolation are covered by the Windows CI job');
  }

  console.log(`\nRuntime command utility tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runTests().catch((error) => {
  console.error(error);
  process.exit(1);
});

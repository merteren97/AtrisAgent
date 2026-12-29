import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { LocalEventBus } from '@atris-agent-code/event-bus';
import type { ProviderAttachment } from '@atris-agent-code/domain';
import { configureRuntimeControlPlaneBridge } from '../control-plane';
import { CodexAdapter, buildCodexExecArgs, buildCodexTurnInput } from './codex-adapter';
import { ClaudeCodeAdapter, buildClaudeSpawnArgs } from './claude-code-adapter';
import { translatePermissionForRuntime } from '../permission-translator';
import { AntigravityAdapter } from './antigravity-adapter';
import { OpenCodeAdapter } from './opencode-adapter';
import { stageWorkspaceAttachments } from './base-adapter';
import { RuntimeHost } from '../runtime-host';
import { RuntimeHostV2 } from '../runtime-host-v2';

class MockChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 42424;
  exitCode: number | null = null;
  killed = false;
  writtenLines: any[] = [];

  constructor() {
    super();
    let buf = '';
    this.stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          this.writtenLines.push(JSON.parse(line));
        } catch {
          this.writtenLines.push(line);
        }
      }
    });
  }

  kill(): boolean {
    this.killed = true;
    if (this.exitCode === null) {
      this.exitCode = 0;
      queueMicrotask(() => this.emit('close', 0, null));
    }
    return true;
  }

  sendJson(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-phase-b-'));
const imagePath = path.join(tempRoot, 'diagram.png');
const textPath = path.join(tempRoot, 'notes.md');
fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
fs.writeFileSync(textPath, '# Architecture Notes\n', 'utf8');

const attachments: ProviderAttachment[] = [
  {
    id: 'att-img',
    workspaceId: 'ws-1',
    name: 'diagram.png',
    mimeType: 'image/png',
    byteSize: 4,
    sha256: 'abc',
    createdAt: new Date().toISOString(),
    providerPath: imagePath,
  },
  {
    id: 'att-doc',
    workspaceId: 'ws-1',
    name: '../../escape/notes.md',
    mimeType: 'text/markdown',
    byteSize: 21,
    sha256: 'def',
    createdAt: new Date().toISOString(),
    providerPath: textPath,
  },
  {
    id: 'att-missing',
    workspaceId: 'ws-1',
    name: 'missing.txt',
    mimeType: 'text/plain',
    byteSize: 10,
    sha256: 'ghi',
    createdAt: new Date().toISOString(),
    providerPath: path.join(tempRoot, 'does-not-exist.txt'),
  },
];

try {
  // 1. Codex app-server JSON-RPC lifecycle: thread/start, turn/start, attachments, turn/steer, approval, turn/resume, fallback
  {
    const bus = new LocalEventBus();
    const events: any[] = [];
    bus.on('*', (event) => { events.push(event); });

    const spawned: Array<{ args: string[]; child: MockChildProcess }> = [];
    const adapter = new CodexAdapter(bus, ((_cmd: string, args: string[]) => {
      const child = new MockChildProcess();
      spawned.push({ args, child });
      if (args[0] === 'app-server') {
        const originalWrite = child.stdin.write.bind(child.stdin);
        child.stdin.write = ((chunk: any, ...rest: any[]) => {
          const ok = originalWrite(chunk, ...rest);
          const lines = String(chunk).split(/\r?\n/).filter(Boolean);
          for (const line of lines) {
            const msg = JSON.parse(line);
            if (msg.method === 'initialize') {
              child.sendJson({ id: msg.id, result: { serverInfo: { name: 'codex', version: '0.10.0' } } });
            } else if (msg.method === 'thread/start') {
              child.sendJson({ id: msg.id, result: { thread: { id: 'thr-1' } } });
            } else if (msg.method === 'thread/resume') {
              child.sendJson({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
            } else if (msg.method === 'turn/start') {
              child.sendJson({ id: msg.id, result: { turn: { id: 'turn-1' } } });
              child.sendJson({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: 'turn-1' } } });
            } else if (msg.method === 'turn/steer') {
              child.sendJson({ id: msg.id, result: { ok: true } });
            }
          }
          return ok;
        }) as any;
      }
      return child as unknown as ChildProcess;
    }) as any);

    adapter.probeCapabilities = async () => ({
      structuredEventStreaming: true, sessionResume: true, modelSelection: true,
      reasoningControl: true, toolCallEvents: true, interactiveApproval: true,
      usageInfo: true, cancellation: true, worktreeAwareness: true,
      headlessAuth: true, nativeSubAgent: false,
    });

    assert.deepEqual(adapter.getAdapterCapabilities(), {
      liveSteer: true,
      interactiveApproval: true,
      sessionResume: true,
      reuseWhileAlive: true,
      nativeAttachments: true,
    });
    assert.deepEqual(adapter.getSessionContinuityCapabilities(), {
      reuseWhileAlive: true,
      resumeAfterRestart: true,
    });

    const session = await adapter.spawnAgent({
      sessionId: 'codex-s1',
      missionId: 'm-1',
      taskId: 't-1',
      prompt: 'Inspect the diagram',
      role: 'builder',
      cwd: tempRoot,
      attachments,
      enableCoordinationMcp: false,
      preserveProviderSession: true,
    });

    assert.equal(session.runtimeSessionId, 'thr-1');
    assert.equal(spawned[0].args[0], 'app-server');
    assert.equal(spawned[0].args[1], '--stdio');

    const turnStartRpc = spawned[0].child.writtenLines.find((m) => m.method === 'turn/start');
    assert.ok(turnStartRpc, 'turn/start RPC was sent');
    assert.equal(turnStartRpc.params.input[0].type, 'text');
    assert.ok(turnStartRpc.params.input[0].text.includes('notes.md'));
    assert.deepEqual(turnStartRpc.params.input[1], { type: 'localImage', path: imagePath });

    // Live steer during active turn uses turn/steer
    await adapter.sendInput('codex-s1', { type: 'text', content: 'Also check tests' });
    const steerRpc = spawned[0].child.writtenLines.find((m) => m.method === 'turn/steer');
    assert.ok(steerRpc, 'sendInput during active turn uses turn/steer');
    assert.equal(steerRpc.params.expectedTurnId, 'turn-1');

    // Server-initiated approval request & reply
    spawned[0].child.sendJson({
      id: 'srv-req-7',
      method: 'item/commandExecution/requestApproval',
      params: { command: ['powershell', '-Command', 'npm test'], cwd: tempRoot },
    });
    await new Promise((r) => setTimeout(r, 20));
    const approvalEvent = events.find((e) => e.type === 'approval_requested');
    assert.ok(approvalEvent, 'approval_requested event emitted');
    assert.equal(approvalEvent.approvalId, 'codex-s1:srv-req-7');
    assert.equal(approvalEvent.command, 'powershell -Command npm test');
    assert.equal(approvalEvent.description, 'Run shell command');
    assert.equal(approvalEvent.path, tempRoot);

    await adapter.respondToApproval(approvalEvent.approvalId, 'approved');
    const approvalReply = spawned[0].child.writtenLines.find((m) => m.id === 'srv-req-7' && m.result);
    assert.deepEqual(approvalReply, { id: 'srv-req-7', result: { decision: 'accept' } });

    // Complete turn while preserving provider session
    spawned[0].child.sendJson({ method: 'item/agentMessage/delta', params: { delta: 'All good.' } });
    spawned[0].child.sendJson({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(events.some((e) => e.type === 'task_completed' && e.result === 'All good.'));
    assert.equal(await adapter.probeProviderSession('thr-1'), true);

    // Next spawnAgent with providerSessionId reuses live app-server
    const session2 = await adapter.spawnAgent({
      sessionId: 'codex-s2',
      missionId: 'm-1',
      taskId: 't-2',
      prompt: 'Follow-up turn',
      role: 'builder',
      cwd: tempRoot,
      providerSessionId: 'thr-1',
      enableCoordinationMcp: false,
    });
    assert.equal(session2.runtimeSessionId, 'thr-1');
    assert.equal(spawned.length, 1, 'reused live app-server process without respawning');

    // sendInput when idle uses turn/start
    spawned[0].child.sendJson({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    await new Promise((r) => setTimeout(r, 20));
    await adapter.releaseProviderSession('thr-1');
    await adapter.shutdown();
    console.log('[PASS] Codex app-server lifecycle (thread/start, turn/start, turn/steer, approval, reuse)');
  }

  // 2. Codex thread/resume on fresh app-server + automatic fallback to codex exec --json with --image
  {
    const bus = new LocalEventBus();
    const spawned: Array<{ args: string[]; child: MockChildProcess }> = [];
    const adapter = new CodexAdapter(bus, ((_cmd: string, args: string[]) => {
      const child = new MockChildProcess();
      spawned.push({ args, child });
      if (args[0] === 'app-server') {
        // Simulate app-server startup failure to trigger automatic exec fallback
        queueMicrotask(() => child.emit('close', 2, null));
      } else if (args[0] === 'exec') {
        queueMicrotask(() => {
          child.sendJson({ type: 'thread.started', thread_id: 'exec-thr-1' });
          child.sendJson({ type: 'turn.completed' });
          child.emit('close', 0, null);
        });
      }
      return child as unknown as ChildProcess;
    }) as any);
    adapter.probeCapabilities = async () => ({
      structuredEventStreaming: true, sessionResume: true, modelSelection: true,
      reasoningControl: true, toolCallEvents: true, interactiveApproval: false,
      usageInfo: true, cancellation: true, worktreeAwareness: true,
      headlessAuth: true, nativeSubAgent: false,
    });

    await adapter.spawnAgent({
      sessionId: 'codex-fallback',
      missionId: 'm-2',
      taskId: 't-2',
      prompt: 'Fallback check',
      role: 'builder',
      cwd: tempRoot,
      attachments,
      enableCoordinationMcp: false,
    });

    assert.equal(spawned.length, 2);
    assert.equal(spawned[0].args[0], 'app-server');
    assert.equal(spawned[1].args[0], 'exec');
    assert.ok(spawned[1].args.includes('--image'), 'codex exec fallback includes --image flag');
    assert.ok(spawned[1].args.includes(imagePath));
    assert.equal(buildCodexTurnInput('hi', attachments).length, 2);
    assert.ok(buildCodexExecArgs({ role: 'builder', attachments }, 'hi').includes('--image'));
    await adapter.shutdown();
    console.log('[PASS] Codex automatic fallback to codex exec --json with --image');
  }

  // 3. ClaudeCodeAdapter --resume, builder tool permissions, and staged attachments
  {
    const claudeWorkspace = path.join(tempRoot, 'claude-ws');
    fs.mkdirSync(claudeWorkspace, { recursive: true });
    const spawned: Array<{ args: string[]; child: MockChildProcess }> = [];
    let nextClaudeSid = 'claude-prev-1';
    const adapter = new ClaudeCodeAdapter(new LocalEventBus(), ((_cmd: string, args: string[]) => {
      const child = new MockChildProcess();
      spawned.push({ args, child });
      const sid = nextClaudeSid;
      queueMicrotask(() => {
        child.sendJson({ type: 'system', session_id: sid });
        child.sendJson({ type: 'result', session_id: sid, result: 'done' });
        child.emit('close', 0, null);
      });
      return child as unknown as ChildProcess;
    }) as any);
    adapter.probeCapabilities = async () => ({
      structuredEventStreaming: true, sessionResume: true, modelSelection: true,
      reasoningControl: true, toolCallEvents: true, interactiveApproval: false,
      usageInfo: true, cancellation: true, worktreeAwareness: true,
      headlessAuth: true, nativeSubAgent: true,
    });

    assert.deepEqual(adapter.getAdapterCapabilities(), {
      liveSteer: false,
      interactiveApproval: false,
      sessionResume: true,
      reuseWhileAlive: false,
      nativeAttachments: false,
    });
    assert.deepEqual(adapter.getSessionContinuityCapabilities(), {
      reuseWhileAlive: false,
      resumeAfterRestart: true,
    });

    const seedSession = await adapter.spawnAgent({
      sessionId: 'claude-0',
      missionId: 'm-3',
      taskId: 't-2',
      prompt: 'Initial seed session',
      role: 'builder',
      isolated: true,
      worktreePath: claudeWorkspace,
      cwd: claudeWorkspace,
      enableCoordinationMcp: false,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(seedSession.runtimeSessionId, 'claude-prev-1');

    nextClaudeSid = 'claude-sess-99';
    const session = await adapter.spawnAgent({
      sessionId: 'claude-1',
      missionId: 'm-3',
      taskId: 't-3',
      prompt: 'Build and test',
      role: 'builder',
      isolated: true,
      worktreePath: claudeWorkspace,
      cwd: claudeWorkspace,
      providerSessionId: 'claude-prev-1',
      attachments,
      enableCoordinationMcp: false,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(session.runtimeSessionId, 'claude-sess-99');
    const args = spawned[1].args;
    const resumeIdx = args.indexOf('--resume');
    assert.ok(resumeIdx >= 0 && args[resumeIdx + 1] === 'claude-prev-1', '--resume passes providerSessionId');
    assert.ok(args.includes('--permission-mode') && args[args.indexOf('--permission-mode') + 1] === 'acceptEdits');
    assert.ok(args.includes('--allowedTools') && args.includes('Bash') && args.includes('Edit'), 'builder gets safe Bash/Edit tools');

    const promptArg = args[args.indexOf('-p') + 1];
    assert.ok(promptArg.includes('.atris-attachments/diagram.png'));
    assert.ok(promptArg.includes('.atris-attachments/notes.md'), 'traversal filename sanitized into .atris-attachments/');
    assert.equal(fs.existsSync(path.join(claudeWorkspace, '.atris-attachments')), false, 'ClaudeCodeAdapter cleans up .atris-attachments/ on close');

    const qaArgs = buildClaudeSpawnArgs(
      { role: 'qa', profileCapabilities: ['testing', 'run_command'] },
      'Run tests',
      { reasoningControl: true },
    );
    assert.equal(qaArgs[qaArgs.indexOf('--permission-mode') + 1], 'plan');
    assert.ok(qaArgs.includes('Bash') && !qaArgs.includes('Edit'), 'QA gets Bash without Edit/Write');

    const researcherArgs = buildClaudeSpawnArgs(
      { role: 'researcher', readableRoots: [tempRoot] },
      'Read files',
      { reasoningControl: true },
    );
    assert.ok(!researcherArgs.includes('Bash'), 'Researcher does not get unrestricted Bash');
    assert.ok(
      researcherArgs.includes('Bash(git status:*)')
        && researcherArgs.includes('Bash(git diff:*)')
        && researcherArgs.includes('Bash(git log:*)')
        && researcherArgs.includes('Bash(git show:*)'),
      'Researcher gets scoped read-only git inspection tools alongside Read/Glob/Grep',
    );
    assert.ok(researcherArgs.includes('--add-dir') && researcherArgs.includes(tempRoot), 'ClaudeCodeAdapter passes --add-dir for readableRoots');
    const reviewerArgs = buildClaudeSpawnArgs(
      { role: 'reviewer' },
      'Review diff',
      { reasoningControl: true },
    );
    assert.ok(!reviewerArgs.includes('Bash') && reviewerArgs.includes('Bash(git diff:*)'), 'Reviewer gets scoped read-only git Bash tools without unrestricted Bash');

    // SEC-01: Read-only & unknown roles cannot escalate via accessMode: 'workspace-write'
    for (const roRole of ['reviewer', 'researcher', 'qa', 'orchestrator', 'unknown-role', undefined]) {
      const clampedArgs = buildClaudeSpawnArgs(
        { role: roRole, accessMode: 'workspace-write' },
        'Inspect',
        { reasoningControl: true },
      );
      assert.equal(
        clampedArgs[clampedArgs.indexOf('--permission-mode') + 1],
        'plan',
        `ClaudeCodeAdapter clamps ${String(roRole)} with accessMode=workspace-write to plan mode`,
      );
      assert.ok(!clampedArgs.includes('Edit') && !clampedArgs.includes('Write'), `${String(roRole)} never gets Edit/Write tools`);
    }
    const planningClaudeArgs = buildClaudeSpawnArgs(
      { role: 'researcher', accessMode: 'workspace-write', planningScope: { workspaceId: 'w', planId: 'p', mode: 'planning_only' } },
      'Plan',
      { reasoningControl: true },
    );
    assert.equal(planningClaudeArgs[planningClaudeArgs.indexOf('--permission-mode') + 1], 'dontAsk', 'non-isolated supervised planning_only fails closed with dontAsk');
    const isolatedPlanningClaudeArgs = buildClaudeSpawnArgs(
      { role: 'researcher', accessMode: 'workspace-write', isolated: true, planningScope: { workspaceId: 'w', planId: 'p', mode: 'planning_only' } },
      'Plan',
      { reasoningControl: true },
    );
    assert.equal(isolatedPlanningClaudeArgs[isolatedPlanningClaudeArgs.indexOf('--permission-mode') + 1], 'acceptEdits', 'isolated planning_only explicit grant preserves acceptEdits');

    // Phase P1B: Claude never emits --permission-mode default, clamps unconfirmed full_access, and supports confirmed bypassPermissions
    const claudeAutoArgs = buildClaudeSpawnArgs(
      { role: 'builder', permissionMode: 'auto_safe' },
      'Build',
      { reasoningControl: true },
    );
    assert.equal(claudeAutoArgs[claudeAutoArgs.indexOf('--permission-mode') + 1], 'acceptEdits');
    const claudeUnconfirmedFull = buildClaudeSpawnArgs(
      { role: 'builder', permissionMode: 'full_access' },
      'Build',
      { reasoningControl: true },
    );
    assert.equal(claudeUnconfirmedFull[claudeUnconfirmedFull.indexOf('--permission-mode') + 1], 'dontAsk', 'unconfirmed full_access clamps to dontAsk');
    assert.ok(!claudeUnconfirmedFull.includes('default'), 'Claude never emits --permission-mode default');
    const claudeConfirmedFull = buildClaudeSpawnArgs(
      {
        role: 'builder',
        permissionMode: 'full_access',
        sessionId: 'claude-full-1',
        policyRevision: 1,
        fullAccessConfirmation: {
          confirmed: true,
          userId: 'u-1',
          workspaceId: '',
          sessionId: 'claude-full-1',
          runtimeType: 'claude_code',
          policyRevision: 1,
          scope: 'manual',
          confirmedAt: '2026-12-16T00:00:00Z',
        },
      },
      'Build',
      { reasoningControl: true },
    );
    assert.equal(claudeConfirmedFull[claudeConfirmedFull.indexOf('--permission-mode') + 1], 'dontAsk', 'empty workspaceId confirmation cannot authorize bypassPermissions');
    const claudeSelfValidatedAttempt = buildClaudeSpawnArgs(
      {
        role: 'builder',
        permissionMode: 'full_access',
        sessionId: 'claude-full-self',
        policyRevision: 2,
        fullAccessConfirmation: {
          confirmed: true,
          userId: 'u-1',
          workspaceId: 'ws-claude',
          sessionId: 'claude-full-self',
          runtimeType: 'claude_code',
          policyRevision: 2,
          scope: 'manual',
          confirmedAt: '2026-12-16T00:00:00Z',
        },
      },
      'Build',
      { reasoningControl: true },
    );
    assert.equal(claudeSelfValidatedAttempt[claudeSelfValidatedAttempt.indexOf('--permission-mode') + 1], 'dontAsk', 'missing expectedFullAccessScope cannot self-validate bypassPermissions');

    const claudeMissingUserAttempt = buildClaudeSpawnArgs(
      {
        role: 'builder',
        permissionMode: 'full_access',
        sessionId: 'claude-full-missing-user',
        policyRevision: 2,
        expectedFullAccessScope: {
          workspaceId: 'ws-claude',
          sessionId: 'claude-full-missing-user',
          runtimeType: 'claude_code',
          policyRevision: 2,
          scope: 'manual',
        },
        fullAccessConfirmation: {
          confirmed: true,
          userId: 'u-1',
          workspaceId: 'ws-claude',
          sessionId: 'claude-full-missing-user',
          runtimeType: 'claude_code',
          policyRevision: 2,
          scope: 'manual',
          confirmedAt: '2026-12-16T00:00:00Z',
        },
      },
      'Build',
      { reasoningControl: true },
    );
    assert.equal(claudeMissingUserAttempt[claudeMissingUserAttempt.indexOf('--permission-mode') + 1], 'dontAsk', 'missing expected userId cannot authorize bypassPermissions');

    const claudeValidFull = buildClaudeSpawnArgs(
      {
        role: 'builder',
        permissionMode: 'full_access',
        sessionId: 'claude-full-2',
        policyRevision: 2,
        expectedFullAccessScope: {
          userId: 'u-1',
          workspaceId: 'ws-claude',
          sessionId: 'claude-full-2',
          runtimeType: 'claude_code',
          policyRevision: 2,
          scope: 'manual',
        },
        fullAccessConfirmation: {
          confirmed: true,
          userId: 'u-1',
          workspaceId: 'ws-claude',
          sessionId: 'claude-full-2',
          runtimeType: 'claude_code',
          policyRevision: 2,
          scope: 'manual',
          confirmedAt: '2026-12-16T00:00:00Z',
        },
      },
      'Build',
      { reasoningControl: true },
    );
    assert.equal(claudeValidFull[claudeValidFull.indexOf('--permission-mode') + 1], 'bypassPermissions', 'valid scoped confirmation enables bypassPermissions for builder');
    console.log('[PASS] ClaudeCodeAdapter --resume, builder/QA/reviewer tool policy, readableRoots, and staged attachments');
  }

  // 3b. Phase P6 Gate B: Claude Code explicit -p --resume ownership verification & getSessionTransport
  {
    const ws1 = path.join(tempRoot, 'claude-gateb-ws1');
    const ws2 = path.join(tempRoot, 'claude-gateb-ws2');
    fs.mkdirSync(ws1, { recursive: true });
    fs.mkdirSync(ws2, { recursive: true });

    const spawnedGateB: Array<{ args: string[]; child: MockChildProcess }> = [];
    let emitCounter = 0;
    const gateBAdapter = new ClaudeCodeAdapter(new LocalEventBus(), ((_cmd: string, args: string[]) => {
      emitCounter += 1;
      const child = new MockChildProcess();
      spawnedGateB.push({ args: [...args], child });
      const sid = `claude-owned-${emitCounter}`;
      setTimeout(() => {
        child.sendJson({ type: 'system', session_id: sid });
        child.sendJson({ type: 'result', session_id: sid, result: 'ok' });
        child.emit('close', 0, null);
      }, 15);
      return child as unknown as ChildProcess;
    }) as any);
    gateBAdapter.probeCapabilities = async () => ({
      structuredEventStreaming: true, sessionResume: true, modelSelection: true,
      reasoningControl: true, toolCallEvents: true, interactiveApproval: false,
      usageInfo: true, cancellation: true, worktreeAwareness: true,
      headlessAuth: true, nativeSubAgent: true,
    });

    const initialSession = await gateBAdapter.spawnAgent({
      sessionId: 'claude-gb-1',
      missionId: 'm-gb',
      taskId: 't-gb-1',
      prompt: 'Initial task',
      role: 'builder',
      profileId: 'prof-claude-a',
      permissionMode: 'auto_safe',
      cwd: ws1,
      enableCoordinationMcp: false,
    });
    assert.equal(gateBAdapter.getSessionTransport(initialSession.id), 'resumable-process');
    assert.equal(gateBAdapter.getSessionTransport('nonexistent-claude'), undefined);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(gateBAdapter.getSessionTransport(initialSession.id), undefined);
    assert.equal(initialSession.runtimeSessionId, 'claude-owned-1');
    assert.equal(spawnedGateB[0].args.includes('--continue'), false, 'never uses --continue');

    const expectedFp = translatePermissionForRuntime({
      runtimeType: 'claude_code',
      transport: 'resumable-process',
      role: 'builder',
      profileId: 'prof-claude-a',
      permissionMode: 'auto_safe',
      cwd: ws1,
      capabilities: { reasoningControl: true, supportsClaudeAutoMode: false, nativeSubAgent: true },
      enableCoordinationMcp: false,
    } as any).policyFingerprint;

    // probeProviderSession validates ownership context and rejects malformed IDs
    assert.equal(await gateBAdapter.probeProviderSession('claude-owned-1', { profileId: 'prof-claude-a', cwd: ws1, policyFingerprint: expectedFp }), true);
    assert.equal(await gateBAdapter.probeProviderSession('claude-owned-1', { profileId: 'prof-claude-b', cwd: ws1, policyFingerprint: expectedFp }), false);
    assert.equal(await gateBAdapter.probeProviderSession('claude-owned-1', { profileId: 'prof-claude-a', cwd: ws2, policyFingerprint: expectedFp }), false);
    assert.equal(await gateBAdapter.probeProviderSession('claude-owned-1', { profileId: 'prof-claude-a', cwd: ws1, policyFingerprint: 'mismatch-fp' }), false);
    for (const badId of ['--continue', '-p', 'bad id', 'bad\nid', '   ', 'bad\x00id']) {
      assert.equal(await gateBAdapter.probeProviderSession(badId), false, `probeProviderSession rejects malformed id: ${JSON.stringify(badId)}`);
      assert.throws(() => buildClaudeSpawnArgs({ role: 'builder', providerSessionId: badId }, 'x', { reasoningControl: true }), /Invalid Claude/);
      await assert.rejects(
        gateBAdapter.spawnAgent({
          missionId: 'm-gb', taskId: 't-bad', prompt: 'Bad id', role: 'builder', cwd: ws1, providerSessionId: badId, enableCoordinationMcp: false,
        }),
        /Invalid Claude Code providerSessionId/,
      );
    }

    // Matching context resumes explicitly with -p ... --resume <id> (never --continue)
    await gateBAdapter.spawnAgent({
      sessionId: 'claude-gb-2',
      missionId: 'm-gb',
      taskId: 't-gb-2',
      prompt: 'Resume matching',
      role: 'builder',
      profileId: 'prof-claude-a',
      permissionMode: 'auto_safe',
      cwd: path.join(ws2, '..', 'claude-gateb-ws1'),
      providerSessionId: 'claude-owned-1',
      enableCoordinationMcp: false,
    });
    await new Promise((r) => setTimeout(r, 40));
    const resumeArgs = spawnedGateB[1].args;
    assert.equal(resumeArgs[0], '-p');
    assert.equal(resumeArgs.includes('--continue'), false);
    assert.equal(resumeArgs[resumeArgs.indexOf('--resume') + 1], 'claude-owned-1');

    // Cross-workspace mismatch without requireVerifiedResume fails closed by dropping --resume (fresh session)
    await gateBAdapter.spawnAgent({
      sessionId: 'claude-gb-3',
      missionId: 'm-gb',
      taskId: 't-gb-3',
      prompt: 'Cross workspace',
      role: 'builder',
      profileId: 'prof-claude-a',
      permissionMode: 'auto_safe',
      cwd: ws2,
      providerSessionId: 'claude-owned-1',
      enableCoordinationMcp: false,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(spawnedGateB[2].args.includes('--resume'), false, 'cross-workspace mismatch refuses --resume');
    assert.equal(spawnedGateB[2].args.includes('--continue'), false, 'cross-workspace mismatch never emits --continue');

    // Cross-policy mismatch with requireVerifiedResume: true rejects before spawning
    const countBeforeReject = spawnedGateB.length;
    await assert.rejects(
      gateBAdapter.spawnAgent({
        sessionId: 'claude-gb-4',
        missionId: 'm-gb',
        taskId: 't-gb-4',
        prompt: 'Cross policy strict',
        role: 'builder',
        profileId: 'prof-claude-a',
        permissionMode: 'supervised',
        cwd: ws1,
        providerSessionId: 'claude-owned-1',
        requireVerifiedResume: true,
        enableCoordinationMcp: false,
      }),
      /ownership mismatch/,
    );
    assert.equal(spawnedGateB.length, countBeforeReject, 'requireVerifiedResume rejects before spawning on mismatch');

    // P1-05: Unknown session ID fails probeProviderSession, fails requireVerifiedResume: true, and drops --resume when unverified
    assert.equal(
      await gateBAdapter.probeProviderSession('claude-unknown-1', { profileId: 'prof-claude-a', cwd: ws1, policyFingerprint: expectedFp, role: 'builder', controlPlaneEnabled: false }),
      false,
      'P1-05: probeProviderSession returns false for unknown providerSessionId',
    );
    const countBeforeUnknownStrict = spawnedGateB.length;
    await assert.rejects(
      gateBAdapter.spawnAgent({
        sessionId: 'claude-gb-unknown-strict',
        missionId: 'm-gb',
        taskId: 't-gb-unknown-strict',
        prompt: 'Unknown strict',
        role: 'builder',
        profileId: 'prof-claude-a',
        permissionMode: 'auto_safe',
        cwd: ws1,
        providerSessionId: 'claude-unknown-1',
        requireVerifiedResume: true,
        enableCoordinationMcp: false,
      }),
      /ownership could not be verified/,
    );
    assert.equal(spawnedGateB.length, countBeforeUnknownStrict, 'P1-05: requireVerifiedResume: true rejects unknown providerSessionId before spawning');

    await gateBAdapter.spawnAgent({
      sessionId: 'claude-gb-unknown-soft',
      missionId: 'm-gb',
      taskId: 't-gb-unknown-soft',
      prompt: 'Unknown soft',
      role: 'builder',
      profileId: 'prof-claude-a',
      permissionMode: 'auto_safe',
      cwd: ws1,
      providerSessionId: 'claude-unknown-1',
      enableCoordinationMcp: false,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(spawnedGateB.at(-1)!.args.includes('--resume'), false, 'P1-05: unknown providerSessionId drops --resume even when requireVerifiedResume is falsy');

    // P1-05: Role mismatch fails probeProviderSession, fails requireVerifiedResume: true, and drops --resume
    assert.equal(
      await gateBAdapter.probeProviderSession('claude-owned-1', { profileId: 'prof-claude-a', cwd: ws1, policyFingerprint: expectedFp, role: 'reviewer', controlPlaneEnabled: false }),
      false,
      'P1-05: probeProviderSession rejects mismatched role',
    );
    const countBeforeRoleStrict = spawnedGateB.length;
    await assert.rejects(
      gateBAdapter.spawnAgent({
        sessionId: 'claude-gb-role-strict',
        missionId: 'm-gb',
        taskId: 't-gb-role-strict',
        prompt: 'Role mismatch strict',
        role: 'reviewer',
        profileId: 'prof-claude-a',
        permissionMode: 'auto_safe',
        cwd: ws1,
        providerSessionId: 'claude-owned-1',
        requireVerifiedResume: true,
        enableCoordinationMcp: false,
      }),
      /ownership mismatch/,
    );
    assert.equal(spawnedGateB.length, countBeforeRoleStrict);
    await gateBAdapter.spawnAgent({
      sessionId: 'claude-gb-role-soft',
      missionId: 'm-gb',
      taskId: 't-gb-role-soft',
      prompt: 'Role mismatch soft',
      role: 'reviewer',
      profileId: 'prof-claude-a',
      permissionMode: 'auto_safe',
      cwd: ws1,
      providerSessionId: 'claude-owned-1',
      enableCoordinationMcp: false,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(spawnedGateB.at(-1)!.args.includes('--resume'), false, 'P1-05: role mismatch drops --resume');

    // P1-05: controlPlaneKey mismatch fails probeProviderSession and verified resume
    assert.equal(
      await gateBAdapter.probeProviderSession('claude-owned-1', { profileId: 'prof-claude-a', cwd: ws1, policyFingerprint: expectedFp, role: 'builder', controlPlaneKey: 'grant:other' }),
      false,
      'P1-05: probeProviderSession rejects mismatched controlPlaneKey',
    );
    assert.equal(
      await gateBAdapter.probeProviderSession('claude-owned-1', { profileId: 'prof-claude-a', cwd: ws1, policyFingerprint: expectedFp, role: 'builder', controlPlaneEnabled: false }),
      true,
      'P1-05: probeProviderSession succeeds when role and controlPlaneKey match',
    );
    configureRuntimeControlPlaneBridge({
      endpoint: 'http://127.0.0.1:0/mcp',
      bridgeScriptPath: path.join(tempRoot, 'bridge-claude.js'),
      issueGrant: () => ({ token: 'claude-cp-tok-1', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      revokeAgent: () => undefined,
    });
    try {
      const countBeforeCpStrict = spawnedGateB.length;
      await assert.rejects(
        gateBAdapter.spawnAgent({
          sessionId: 'claude-gb-cp-strict',
          missionId: 'm-gb',
          taskId: 't-gb-cp-strict',
          prompt: 'ControlPlane mismatch strict',
          role: 'builder',
          profileId: 'prof-claude-a',
          permissionMode: 'auto_safe',
          cwd: ws1,
          providerSessionId: 'claude-owned-1',
          requireVerifiedResume: true,
          enableCoordinationMcp: true,
        }),
        /ownership mismatch/,
      );
      assert.equal(spawnedGateB.length, countBeforeCpStrict, 'P1-05: controlPlaneKey mismatch rejects before spawning');
    } finally {
      configureRuntimeControlPlaneBridge(undefined);
    }

    await gateBAdapter.shutdown();
    console.log('[PASS] ClaudeCodeAdapter Gate B explicit -p --resume ownership verification & getSessionTransport');
  }

  // 4. Antigravity & OpenCode attachments + RuntimeHost / RuntimeHostV2 forwarding
  {
    const agyWorkspace = path.join(tempRoot, 'agy-ws');
    fs.mkdirSync(agyWorkspace, { recursive: true });
    const staged = stageWorkspaceAttachments(agyWorkspace, attachments);
    assert.equal(staged.staged.length, 2);
    assert.equal(staged.staged[1].relativePath, '.atris-attachments/notes.md');
    staged.cleanup();
    assert.equal(fs.existsSync(path.join(agyWorkspace, '.atris-attachments')), false, 'stageWorkspaceAttachments cleanup removes staged files and empty dir');

    const agyArgsList: string[][] = [];
    const agyEnvs: Array<Record<string, string | undefined>> = [];
    const expectedTempStageDir = path.join(os.tmpdir(), 'AtrisAgent', 'attachments', 'agy-1');
    const agy = new AntigravityAdapter(
      new LocalEventBus(),
      { getHelpText: async () => '--print --output-format stream-json --sandbox --mode --model', runCommand: async () => ({ stdout: '', stderr: '', exitCode: 0 }) } as any,
      (async (_cmd: string, args: string[], opts: any) => {
        agyArgsList.push(args);
        agyEnvs.push(opts?.env || {});
        assert.equal(fs.existsSync(path.join(agyWorkspace, '.atris-attachments')), false, 'read-only Antigravity role does not dirty workspace with .atris-attachments/');
        assert.ok(fs.existsSync(path.join(expectedTempStageDir, 'diagram.png')), 'read-only attachment is staged in %TEMP%/AtrisAgent/attachments/<sessionId> while process runs');
        const child = new MockChildProcess();
        setTimeout(() => {
          child.sendJson({ type: 'result', result: 'ok' });
          child.emit('close', 0, null);
        }, 10);
        return child as unknown as ChildProcess;
      }) as any,
    );
    agy.discoverInstallation = async () => ({ installed: true, path: 'agy', version: '1.1.12' });
    (agy as any).resolveRequestedModelRoute = async () => ({ modelRoute: 'agy-default', args: [] });
    await agy.spawnAgent({
      sessionId: 'agy-1',
      missionId: 'm-4',
      taskId: 't-4',
      prompt: 'Check files',
      role: 'researcher',
      cwd: agyWorkspace,
      readableRoots: [tempRoot],
      attachments,
      enableCoordinationMcp: false,
    });
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(agyArgsList[0][1].includes('diagram.png'));
    assert.ok(agyArgsList[0].includes('--add-dir') && agyArgsList[0].includes(tempRoot), 'Antigravity passes --add-dir for readableRoots');
    assert.ok(agyArgsList[0].includes(expectedTempStageDir), 'Antigravity adds temp attachment dir via --add-dir for read-only roles');
    assert.equal(agyEnvs[0].GIT_OPTIONAL_LOCKS, '0', 'Antigravity injects GIT_OPTIONAL_LOCKS=0');
    assert.equal(fs.existsSync(expectedTempStageDir), false, 'AntigravityAdapter cleans up temp attachment dir after exit');

    // OpenCode attachments, accessMode mapping, accumulated text on session.idle, and preserved dedicated server
    const opencodeBodies: any[] = [];
    const opencodeEvents: any[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/global/health')) {
        return new Response(JSON.stringify({ version: '1.0.0' }), { headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/session')) {
        return new Response(JSON.stringify({ id: 'oc-sess-1' }), { headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/event')) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'message.part.updated', properties: { sessionID: 'oc-sess-1', part: { id: 'p1', type: 'text', text: 'Hello ' }, delta: 'Hello ' } })}\n\n`));
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'message.part.updated', properties: { sessionID: 'oc-sess-1', part: { id: 'p1', type: 'text', text: 'Hello world!' }, delta: 'world!' } })}\n\n`));
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc-sess-1' } })}\n\n`));
          },
        });
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.includes('/prompt_async')) {
        opencodeBodies.push(JSON.parse(String(init?.body || '{}')));
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as any;
    try {
      const ocBus = new LocalEventBus();
      ocBus.on('*', (event) => { opencodeEvents.push(event); });
      const oc = new OpenCodeAdapter(ocBus);
      let dedicatedKilled = false;
      const dedicatedServer = {
        key: 'k-dedicated', profileId: 'default', cwd: tempRoot, url: 'http://127.0.0.1:1',
        username: 'u', password: 'p', dedicated: true,
        process: { killed: false, exitCode: null, kill: () => { dedicatedKilled = true; return true; } } as any,
        diagnostics: '',
      };
      (oc as any).servers.set(dedicatedServer.key, dedicatedServer);
      (oc as any).ensureServer = async () => dedicatedServer;
      await oc.spawnAgent({
        sessionId: 'oc-1',
        missionId: 'm-4',
        taskId: 't-4',
        prompt: 'Check attachment',
        role: 'researcher',
        accessMode: 'workspace-write',
        planningScope: { workspaceId: 'w', planId: 'p', mode: 'planning_only' },
        cwd: tempRoot,
        attachments,
        preserveProviderSession: true,
        enableCoordinationMcp: false,
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(opencodeBodies.length, 1);
      assert.equal(opencodeBodies[0].agent, 'build', 'OpenCode mapAgentMode respects workspace-write under explicit planning_only grant');
      assert.equal(opencodeBodies[0].parts.length, 3);
      assert.equal(opencodeBodies[0].parts[1].type, 'file');
      assert.equal(opencodeBodies[0].parts[1].url, pathToFileURL(imagePath).href);
      const completed = opencodeEvents.find((e) => e.type === 'task_completed');
      assert.equal(completed?.result, 'Hello world!', 'OpenCode session.idle emits accumulated assistant text instead of hardcoded fallback');
      assert.equal(dedicatedKilled, false, 'OpenCode does not kill dedicated server on session.idle when preserveProviderSession is true');
      assert.equal((oc as any).servers.has('k-dedicated'), true, 'OpenCode keeps preserved dedicated server registered');

      // SEC-01: OpenCode clamps read-only and unknown roles to 'plan' even when accessMode: 'workspace-write' is passed without explicit grant
      for (const roRole of ['researcher', 'reviewer', 'qa', 'orchestrator', 'unknown-role', undefined]) {
        const beforeLen: number = opencodeBodies.length;
        await oc.spawnAgent({
          sessionId: `oc-ro-${String(roRole)}`,
          missionId: 'm-sec',
          taskId: 't-sec',
          prompt: 'Inspect only',
          role: roRole,
          accessMode: 'workspace-write',
          cwd: tempRoot,
          preserveProviderSession: true,
          enableCoordinationMcp: false,
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(opencodeBodies.length, beforeLen + 1);
        assert.equal(opencodeBodies.at(-1).agent, 'plan', `OpenCode clamps ${String(roRole)} to plan mode`);
      }
    } finally {
      globalThis.fetch = origFetch;
    }

    // RuntimeHost task_created forwarding + RuntimeHost.sendInput() + RuntimeHostV2 runSupervisorTurn forwarding
    const bus = new LocalEventBus();
    const spawnedCalls: any[] = [];
    const receivedInputs: Array<{ sessionId: string; input: any }> = [];
    const host = new RuntimeHost(bus, { watchdogInterval: 0 });
    host.registerAdapter({
      id: 'codex', name: 'Codex', runtimeType: 'codex',
      setEventBus() {},
      configureProfile() {},
      discoverModels: async () => [],
      getAdapterCapabilities: () => ({ liveSteer: true, interactiveApproval: true, sessionResume: true, reuseWhileAlive: true, nativeAttachments: true }),
      probeCapabilities: async () => ({ structuredEventStreaming: true }),
      sendInput: async (sessionId: string, input: any) => {
        receivedInputs.push({ sessionId, input });
      },
      spawnAgent: async (opts: any) => {
        spawnedCalls.push(opts);
        const sid = opts.sessionId || 'sess-att-1';
        return { id: sid, agentInstanceId: `agent-${sid}`, runtimeSessionId: 'r1', startedAt: new Date().toISOString(), endedAt: null };
      },
      shutdown: async () => {},
      cancel: async () => {},
    } as any);
    (host as any).profileManager.getProfiles = async () => [{
      id: 'profile-primary', provider: 'openai', runtimeType: 'codex', profileName: 'Primary', authStatus: 'connected',
      configDir: '', supportedModels: ['gpt-5'], usageScope: null, createdAt: '', updatedAt: '', allowedRoles: ['researcher', 'reviewer'], schedulerAuto: true,
    }];
    (host as any).catalogService.getCachedCatalog = () => [{
      catalogId: 'c1', runtimeId: 'codex', accountProfileId: 'profile-primary', providerId: 'openai', runtimeModelId: 'gpt-5',
      displayName: 'GPT-5', supportedRoles: ['researcher', 'reviewer'], supportedReasoning: ['medium'], inputModalities: ['text'], availability: 'available', source: 'discovered',
    }];
    const spawnedSession = await host.handleTaskCreated({
      id: 'evt-att-1',
      type: 'task_created',
      missionId: 'm-att',
      taskId: 't-att',
      agentInstanceId: 'sess-att-1',
      title: 'With attachment',
      assignedRole: 'researcher',
      attachments,
      timestamp: new Date().toISOString(),
    } as any);
    assert.equal(spawnedCalls[0]?.attachments?.length, 3, 'RuntimeHost forwards task_created attachments to spawnAgent');
    assert.equal(await host.sendInput(spawnedSession.id, { content: 'Steer by sessionId' }), true, 'RuntimeHost.sendInput delivers input by sessionId');
    assert.equal(await host.sendInput(spawnedSession.agentInstanceId, { content: 'Steer by agentInstanceId' }), true, 'RuntimeHost.sendInput delivers input by agentInstanceId');
    assert.equal(await host.sendInput('missing-session', { content: 'Nope' }), false, 'RuntimeHost.sendInput returns false for unknown session');
    assert.equal(receivedInputs.length, 2);
    assert.equal(receivedInputs[0].input.content, 'Steer by sessionId');
    assert.equal(receivedInputs[1].input.content, 'Steer by agentInstanceId');

    await host.handleTaskCreated({
      id: 'evt-rev-1',
      type: 'task_created',
      missionId: 'm-att',
      taskId: 't-rev',
      agentInstanceId: 'sess-rev-1',
      title: 'Review worktree',
      assignedRole: 'reviewer',
      timestamp: new Date().toISOString(),
    } as any);
    const reviewerPrompt = String(spawnedCalls[1]?.prompt || '');
    assert.ok(reviewerPrompt.includes('blocked_by_env') && reviewerPrompt.includes('inconclusive'), 'Reviewer prompt includes blocked_by_env and inconclusive verdicts');
    assert.ok(reviewerPrompt.includes('task_get_changed_files') && reviewerPrompt.includes('task_get_diff') && reviewerPrompt.includes('artifact_read'), 'Reviewer prompt mentions MCP diff/artifact inspection tools');
    await host.stopAll();

    // RuntimeHost worktree readableRoots + GIT_OPTIONAL_LOCKS + respondToRuntimeApproval worktree containment
    {
      const repoRoot = path.join(tempRoot, 'wt-repo');
      const gitCommonDir = path.join(repoRoot, '.git');
      const gitWorktreeDir = path.join(gitCommonDir, 'worktrees', 'task-wt');
      const worktreeRoot = path.join(repoRoot, '.atris-worktrees', 'task-wt');
      fs.mkdirSync(gitWorktreeDir, { recursive: true });
      fs.mkdirSync(worktreeRoot, { recursive: true });
      fs.writeFileSync(path.join(gitWorktreeDir, 'commondir'), '../..\n', 'utf8');
      fs.writeFileSync(path.join(worktreeRoot, '.git'), `gitdir: ${gitWorktreeDir}\n`, 'utf8');

      const wtBus = new LocalEventBus();
      const wtSpawns: any[] = [];
      let approvedIds: string[] = [];
      const wtManager: any = {
        async getTask(id: string) {
          return { id, missionId: 'm-wt', title: 'Build in worktree', assignedRole: 'builder', worktreeId: null, dependsOn: [], priority: 'medium' };
        },
        async getMission() {
          return { id: 'm-wt', workspaceId: 'ws-wt', executionMode: 'autonomous', automationPolicy: { profile: 'auto' } };
        },
        async getWorkspace() {
          return { id: 'ws-wt', path: path.join(tempRoot, 'other-base-workspace') };
        },
        async createWorktreeForTask() { return worktreeRoot; },
        async claimTaskAttempt() { return { id: 'att-wt-1', attemptNumber: 1 }; },
        async markTaskAttemptRunning() { return true; },
        async finishTaskAttempt() { return true; },
        async updateTask() {},
        async resolveRoleExecutionPolicy() { return undefined; },
      };
      const wtHost = new RuntimeHost(wtBus, { watchdogInterval: 0, workspaceManager: wtManager });
      wtHost.registerAdapter({
        id: 'codex', name: 'Codex', runtimeType: 'codex',
        setEventBus() {},
        configureProfile() {},
        discoverModels: async () => [],
        getAdapterCapabilities: () => ({ liveSteer: true, interactiveApproval: true, sessionResume: true, reuseWhileAlive: true, nativeAttachments: true }),
        probeCapabilities: async () => ({ structuredEventStreaming: true, worktreeAwareness: true, interactiveApproval: true }),
        approveToolCall: async (reqId: string) => { approvedIds.push(reqId); },
        spawnAgent: async (opts: any) => {
          wtSpawns.push(opts);
          return { id: opts.sessionId, agentInstanceId: opts.sessionId, runtimeSessionId: 'r-wt', startedAt: new Date().toISOString(), endedAt: null };
        },
        shutdown: async () => {},
        cancel: async () => {},
      } as any);
      (wtHost as any).profileManager.getProfiles = async () => [{
        id: 'p-wt', provider: 'openai', runtimeType: 'codex', profileName: 'Primary', authStatus: 'connected',
        configDir: '', supportedModels: ['gpt-5'], usageScope: null, createdAt: '', updatedAt: '', allowedRoles: ['builder'], schedulerAuto: true,
        capabilitySnapshot: { worktreeAwareness: true, structuredEventStreaming: true },
      }];
      (wtHost as any).catalogService.getCachedCatalog = () => [{
        catalogId: 'c-wt', runtimeId: 'codex', accountProfileId: 'p-wt', providerId: 'openai', runtimeModelId: 'gpt-5',
        displayName: 'GPT-5', supportedRoles: ['builder'], supportedReasoning: ['medium'], inputModalities: ['text'], availability: 'available', source: 'discovered',
      }];

      await wtHost.handleTaskCreated({
        id: 'evt-wt-1',
        type: 'task_created',
        missionId: 'm-wt',
        taskId: 't-wt',
        agentInstanceId: 'sess-wt-1',
        title: 'Build in worktree',
        assignedRole: 'builder',
        timestamp: new Date().toISOString(),
      } as any);
      assert.equal(wtSpawns[0]?.env?.GIT_OPTIONAL_LOCKS, '0', 'Worktree spawn injects GIT_OPTIONAL_LOCKS=0');
      assert.ok(wtSpawns[0]?.readableRoots?.includes(path.resolve(repoRoot)), 'Worktree spawn resolves parent repo root in readableRoots');
      assert.ok(wtSpawns[0]?.readableRoots?.includes(path.resolve(gitCommonDir)), 'Worktree spawn resolves git common dir in readableRoots');

      // Emit a runtime approval targeting a file inside the worktree (outside other-base-workspace)
      wtBus.emit({
        id: 'ev-appr-wt',
        type: 'approval_requested',
        missionId: 'm-wt',
        taskId: 't-wt',
        agentInstanceId: 'sess-wt-1',
        approvalId: 'sess-wt-1:req-wt-1',
        approvalType: 'file_change',
        toolName: 'file_change',
        path: path.join(worktreeRoot, 'src', 'app.ts'),
        description: 'Edit file in worktree',
        timestamp: new Date().toISOString(),
      } as any);
      await wtHost.respondToRuntimeApproval('sess-wt-1:req-wt-1', 'approved');
      assert.deepEqual(approvedIds, ['sess-wt-1:req-wt-1'], 'respondToRuntimeApproval validates file path against effective worktreePath');
      await wtHost.stopAll();
    }

    const v2 = new RuntimeHostV2(undefined, { watchdogInterval: 0 });
    const v2Spawns: any[] = [];
    (v2 as any).profileManager.getProfiles = async () => [{
      id: 'default', provider: 'openai', runtimeType: 'codex', profileName: 'Primary', authStatus: 'connected',
      configDir: '', supportedModels: ['gpt-5'], usageScope: null, createdAt: '', updatedAt: '', allowedRoles: [], schedulerAuto: true,
    }];
    (v2 as any).catalogService.getCachedCatalog = () => [{
      catalogId: 'c1', runtimeId: 'codex', accountProfileId: 'default', providerId: 'openai', runtimeModelId: 'gpt-5',
      displayName: 'GPT-5', supportedRoles: ['orchestrator', 'builder'], supportedReasoning: ['medium'], inputModalities: ['text'], availability: 'available', source: 'discovered',
    }];
    (v2 as any).getSupervisorPlanningResources = async () => ({
      models: [{ catalogId: 'c1', accountProfileId: 'default', runtimeId: 'codex', runtimeModelId: 'gpt-5', displayName: 'GPT-5', supportedRoles: ['builder'], supportedReasoning: [] }],
      specialists: [],
    });
    (v2 as any).resolveRouteForRole = async () => ({
      adapterId: 'codex',
      model: { catalogId: 'c1', runtimeModelId: 'gpt-5', displayName: 'GPT-5', accountProfileId: 'default', runtimeId: 'codex', providerId: 'openai', supportedRoles: ['orchestrator'], supportedReasoning: [], inputModalities: ['text'], availability: 'available', source: 'discovered' },
    });
    let supBus: LocalEventBus | undefined;
    (v2 as any).createIsolatedAdapter = (_runtimeType: string, eventBus: LocalEventBus) => {
      supBus = eventBus;
      return {
        id: 'codex', name: 'Codex', runtimeType: 'codex',
        setEventBus(b: LocalEventBus) { supBus = b; },
        configureProfile() {},
        getSessionContinuityCapabilities: () => ({ reuseWhileAlive: false, resumeAfterRestart: false }),
        spawnAgent: async (opts: any) => {
          v2Spawns.push(opts);
          queueMicrotask(() => supBus?.emit({
            id: crypto.randomUUID(), type: 'task_completed', missionId: opts.missionId, taskId: opts.taskId,
            agentInstanceId: opts.sessionId, result: 'ok', timestamp: new Date().toISOString(),
          }));
          return { id: opts.sessionId, agentInstanceId: opts.sessionId, runtimeSessionId: 'r2', startedAt: new Date().toISOString(), endedAt: null };
        },
        shutdown: async () => {},
      };
    };
    await v2.runSupervisorTurn({
      missionId: 'm-sup-att',
      turnId: 'turn-att',
      workspacePath: tempRoot,
      prompt: 'Review attachment',
      attachments,
    } as any);
    assert.equal(v2Spawns[0]?.attachments?.length, 3, 'RuntimeHostV2 forwards attachments to supervisor spawnAgent');
    await v2.stopAll();
    console.log('[PASS] Antigravity, OpenCode, RuntimeHost & RuntimeHostV2 attachments');
  }

  // 5. Regression tests for Codex control-plane grants on fallback/reuse and post-startup turn/start errors
  {
    const activeGrants = new Set<string>();
    const issuedIds: string[] = [];
    const revokedIds: string[] = [];
    configureRuntimeControlPlaneBridge({
      endpoint: 'http://127.0.0.1:0/mcp',
      bridgeScriptPath: path.join(tempRoot, 'bridge.js'),
      issueGrant: ({ agentInstanceId }) => {
        issuedIds.push(agentInstanceId);
        activeGrants.add(agentInstanceId);
        return { token: `tok-${issuedIds.length}`, expiresAt: new Date(Date.now() + 60_000).toISOString() };
      },
      revokeAgent: (agentInstanceId) => {
        revokedIds.push(agentInstanceId);
        activeGrants.delete(agentInstanceId);
      },
    });
    try {
      // 5a. Fallback from app-server startup failure leaves an active (unrevoked) control-plane grant for exec
      const bus = new LocalEventBus();
      const envs: Array<Record<string, string | undefined>> = [];
      const adapter = new CodexAdapter(bus, ((_cmd: string, args: string[], opts: any) => {
        envs.push({ token: opts?.env?.ATRIS_CONTROL_PLANE_TOKEN });
        const child = new MockChildProcess();
        if (args[0] === 'app-server') {
          queueMicrotask(() => child.emit('close', 2, null));
        } else {
          assert.ok(activeGrants.has('fb-grant-1'), 'exec fallback runs with an active, unrevoked control-plane grant');
          queueMicrotask(() => {
            child.sendJson({ type: 'turn.completed' });
            child.emit('close', 0, null);
          });
        }
        return child as unknown as ChildProcess;
      }) as any);
      adapter.probeCapabilities = async () => ({
        structuredEventStreaming: true, sessionResume: true, modelSelection: true,
        reasoningControl: true, toolCallEvents: true, interactiveApproval: false,
        usageInfo: true, cancellation: true, worktreeAwareness: true,
        headlessAuth: true, nativeSubAgent: false,
      });
      await adapter.spawnAgent({
        sessionId: 'fb-grant-1',
        missionId: 'm-5',
        taskId: 't-5',
        prompt: 'Fallback grant check',
        role: 'builder',
        cwd: tempRoot,
        enableCoordinationMcp: true,
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(envs[1]?.token, 'tok-2', 'exec fallback receives fresh unrevoked token');
      assert.equal(activeGrants.size, 0, 'all grants revoked after exec completion');

      // 5b. Post-startup turn/start error does NOT fall back to exec, and reuseAppServerSession does not leak grants
      issuedIds.length = 0;
      revokedIds.length = 0;
      let execSpawned = false;
      const reuseAdapter = new CodexAdapter(bus, ((_cmd: string, args: string[]) => {
        if (args[0] === 'exec') execSpawned = true;
        const child = new MockChildProcess();
        const origWrite = child.stdin.write.bind(child.stdin);
        child.stdin.write = ((chunk: any, ...rest: any[]) => {
          const ok = origWrite(chunk, ...rest);
          for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.method === 'initialize') child.sendJson({ id: msg.id, result: {} });
            else if (msg.method === 'thread/start') child.sendJson({ id: msg.id, result: { thread: { id: 'thr-reuse' } } });
            else if (msg.method === 'turn/start') {
              if (msg.params?.input?.[0]?.text?.includes('trigger-429')) {
                child.sendJson({ id: msg.id, error: { code: 429, message: 'HTTP 429 Too Many Requests' } });
              } else {
                child.sendJson({ id: msg.id, result: { turn: { id: 't-ok' } } });
              }
            }
          }
          return ok;
        }) as any;
        return child as unknown as ChildProcess;
      }) as any);
      reuseAdapter.probeCapabilities = adapter.probeCapabilities;

      await assert.rejects(
        reuseAdapter.spawnAgent({
          sessionId: 'turn-err-1',
          missionId: 'm-5b',
          taskId: 't-5b',
          prompt: 'trigger-429',
          role: 'builder',
          cwd: tempRoot,
          enableCoordinationMcp: true,
        }),
        /429/,
      );
      assert.equal(execSpawned, false, 'post-startup turn/start error must not fall back to codex exec');
      assert.equal(activeGrants.size, 0, 'grant revoked after post-startup turn/start error');

      issuedIds.length = 0;
      revokedIds.length = 0;
      await reuseAdapter.spawnAgent({
        sessionId: 'reuse-orig',
        missionId: 'm-5c',
        taskId: 't-5c',
        prompt: 'first turn',
        role: 'builder',
        cwd: tempRoot,
        preserveProviderSession: true,
        enableCoordinationMcp: true,
      });
      // Complete turn 1 so thr-reuse moves to reusableAppServers
      const activeChild = (reuseAdapter as any).appServerBySession.get('reuse-orig').child as MockChildProcess;
      activeChild.sendJson({ method: 'turn/completed', params: { turn: { id: 't-ok', status: 'completed' } } });
      await new Promise((r) => setTimeout(r, 20));
      await reuseAdapter.spawnAgent({
        sessionId: 'reuse-second',
        missionId: 'm-5c',
        taskId: 't-5d',
        prompt: 'second turn',
        role: 'builder',
        cwd: tempRoot,
        providerSessionId: 'thr-reuse',
        enableCoordinationMcp: true,
      });
      assert.deepEqual(issuedIds, ['reuse-orig'], 'reused app-server session does not mint extra grants');
      await reuseAdapter.shutdown();
      assert.deepEqual(revokedIds, ['reuse-orig'], 'shutdown revokes the original spawned grant cleanly');
      assert.equal(activeGrants.size, 0);
      console.log('[PASS] Codex control-plane grant lifecycle (fallback, post-startup error, reuse cleanup)');
    } finally {
      configureRuntimeControlPlaneBridge(undefined);
    }
  }

  // Claude Code regression tests: exitCode===0 without result event, error subtype/object, empty result,
  // user content array guard, string assistant content, reasoning field.
  {
    const bus = new LocalEventBus();
    const events: any[] = [];
    bus.on('*', (e) => { events.push(e); });

    let mode: 'no-output' | 'streamed-only' | 'error-subtype' | 'empty-result' = 'no-output';
    const claude = new ClaudeCodeAdapter(bus, (() => {
      const child = new MockChildProcess();
      queueMicrotask(() => {
        if (mode === 'streamed-only') {
          child.sendJson({ type: 'assistant', message: { content: 'Streamed text' } });
          child.sendJson({ type: 'assistant', message: { content: [{ type: 'reasoning', reasoning: 'Thought text' }] } });
          child.sendJson({ type: 'user', message: { content: 'not-an-array' } });
        } else if (mode === 'error-subtype') {
          child.sendJson({ type: 'result', subtype: 'error_max_turns', error: { message: 'hit max turns' } });
        } else if (mode === 'empty-result') {
          child.sendJson({ type: 'assistant', message: { content: [{ type: 'text', text: 'Final answer' }] } });
          child.sendJson({ type: 'result', subtype: 'success', result: '' });
        }
        child.emit('close', 0, null);
      });
      return child as unknown as ChildProcess;
    }) as any);
    claude.probeCapabilities = async () => ({
      structuredEventStreaming: true, sessionResume: true, modelSelection: true,
      reasoningControl: true, toolCallEvents: true, interactiveApproval: false,
      usageInfo: true, cancellation: true, worktreeAwareness: true,
      headlessAuth: true, nativeSubAgent: true,
    });

    mode = 'no-output';
    await claude.spawnAgent({ sessionId: 'cc-reg-1', missionId: 'm', taskId: 't1', prompt: 'hi', role: 'builder', cwd: tempRoot, enableCoordinationMcp: false });
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(events.some((e) => e.agentInstanceId === 'cc-reg-1' && e.type === 'task_failed' && e.error.includes('without emitting a result event')));

    mode = 'streamed-only';
    await claude.spawnAgent({ sessionId: 'cc-reg-2', missionId: 'm', taskId: 't2', prompt: 'hi', role: 'builder', cwd: tempRoot, enableCoordinationMcp: false });
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(events.some((e) => e.agentInstanceId === 'cc-reg-2' && e.type === 'task_completed' && e.result === 'Streamed text'));
    assert.ok(events.some((e) => e.agentInstanceId === 'cc-reg-2' && e.type === 'agent_thought' && e.thought === 'Thought text'));

    mode = 'error-subtype';
    await claude.spawnAgent({ sessionId: 'cc-reg-3', missionId: 'm', taskId: 't3', prompt: 'hi', role: 'builder', cwd: tempRoot, enableCoordinationMcp: false });
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(events.some((e) => e.agentInstanceId === 'cc-reg-3' && e.type === 'task_failed' && e.error.includes('hit max turns')));

    mode = 'empty-result';
    await claude.spawnAgent({ sessionId: 'cc-reg-4', missionId: 'm', taskId: 't4', prompt: 'hi', role: 'builder', cwd: tempRoot, enableCoordinationMcp: false });
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(events.some((e) => e.agentInstanceId === 'cc-reg-4' && e.type === 'task_completed' && e.result === 'Final answer'));

    await claude.shutdown();
    console.log('[PASS] Claude Code regression tests (exit 0 without result, error subtype, empty result, string/reasoning content)');
  }
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore Windows EBUSY */ }
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildManualHandoffPack } from './manual-handoff';
import type { ManualAgent, ManualMessage } from './manual-conversations';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-handoff-test-'));
try {
  const agent: ManualAgent = {
    id: 'agent-codex-1',
    conversationId: 'conv-1',
    name: 'Codex 1',
    catalogId: 'codex:gpt-6.3-astra-medium',
    runtimeType: 'codex',
    model: 'gpt-6.3-astra',
    accountProfileId: 'acc-1',
    providerSessionId: 'thread-1',
    cwd: tmpDir,
    configDir: tmpDir,
    sharedProfile: true,
    createdAt: new Date().toISOString(),
  };

  const messages: ManualMessage[] = [
    { id: 'm1', role: 'user', text: 'AtrisShare 1.1.0 Shorts adaylarını tamamla ve .atris-plans/plan-1/plan.md planını güncelle' },
    {
      id: 'm2',
      role: 'assistant',
      text: '591 test geçti. Token sızıntısı testi: sk-test-secret-token-12345678901234567890 temizlenmeli.',
      thinking: 'PRIVATE THINKING MUST NOT APPEAR',
      tools: [
        { id: 't1', name: 'run_tests', summary: 'npm test', status: 'completed' },
        { id: 't2', name: 'deploy_release', summary: 'gh release create', status: 'failed' },
      ],
    },
    { id: 'm3', role: 'user', text: 'Şimdi sadece Shorts adayları ve ses miksajından devam et.' },
    { id: 'm4', role: 'assistant', text: 'Blueprint Atölyesi ve Pro editör tamamlandı. Sırada Shorts adayları var.' },
  ];

  // Preview mode (default persistArchive: false) must NOT write orphan archive files.
  const previewPack = await buildManualHandoffPack({
    agent,
    dataDir: tmpDir,
    messages,
    density: 'balanced',
    includeGit: false,
    locale: 'tr',
  });
  assert.equal(previewPack.archivePath, undefined, 'Preview handoff pack must not write archive file');

  const pack = await buildManualHandoffPack({
    agent,
    dataDir: tmpDir,
    messages,
    questions: [
      {
        id: 'q1',
        nonBlocking: true,
        questions: [{ header: 'Release', question: 'Publish 1.0.11 to GitHub?', options: [{ label: 'Yes' }] }],
      },
    ],
    changedFiles: [
      { path: 'src/shorts/candidates.ts', status: 'modified' },
      { path: 'src/editor/timeline.tsx', status: 'added' },
    ],
    swarm: {
      members: [
        { name: 'coordinator', conversationId: 'c0', role: 'coordinator', state: 'working' },
        { name: 'paketler', conversationId: 'c1', role: 'worker', state: 'waiting', outcome: 'completed', task: '1.0.11 setup.exe paketlemesi' },
      ],
      subagents: [],
      totalBoardCount: 2,
      latestBoardSeq: 2,
    },
    density: 'balanced',
    targetRuntimeType: 'antigravity',
    targetModelName: 'Gemini Neon (Medium)',
    extraInstructions: 'Sadece eksik Shorts testlerini bitir.',
    includeGit: false,
    persistArchive: true,
    locale: 'tr',
  });

  assert.match(pack.brief, /Oturum Devri — Codex 1/);
  assert.match(pack.brief, /Hedef: Antigravity · Gemini Neon \(Medium\)/);
  assert.match(pack.brief, /Sadece eksik Shorts testlerini bitir\./);
  assert.match(pack.brief, /Blueprint Atölyesi/);
  assert.match(pack.brief, /Publish 1\.0\.11 to GitHub\?/);
  assert.match(pack.brief, /deploy_release: gh release create \(failed\)/);
  assert.match(pack.brief, /src\/shorts\/candidates\.ts/);
  assert.match(pack.brief, /paketler \[completed\]/);
  assert.match(pack.brief, /\.atris-plans\/plan-1\/plan\.md/);
  assert.ok(!pack.brief.includes('PRIVATE THINKING MUST NOT APPEAR'), 'Thinking must never enter handoff brief');
  assert.ok(!pack.brief.includes('sk-test-secret-token-12345678901234567890'), 'Secrets must be redacted from handoff brief');
  assert.equal(pack.stats.userTurns, 2);
  assert.equal(pack.stats.assistantTurns, 2);
  assert.equal(pack.stats.changedFileCount, 2);
  assert.equal(pack.stats.swarmWorkerCount, 1);
  assert.equal(pack.stats.linkedPlanPath, '.atris-plans/plan-1/plan.md');
  assert.ok(pack.archivePath && fs.existsSync(pack.archivePath), 'Archive markdown is persisted inside dataDir, not project repo');

  // Compact density produces a tighter brief than detailed density.
  const compact = await buildManualHandoffPack({ agent, dataDir: tmpDir, messages, density: 'compact', includeGit: false, locale: 'en' });
  const detailed = await buildManualHandoffPack({ agent, dataDir: tmpDir, messages, density: 'detailed', includeGit: false, locale: 'en' });
  assert.ok(compact.brief.length <= detailed.brief.length);
  assert.match(compact.brief, /Session Handoff — Codex 1/);

  console.log('manual-handoff unit tests passed.');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

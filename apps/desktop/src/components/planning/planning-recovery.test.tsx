import assert from 'node:assert/strict';
import fs from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { computeLineDiff, PlanningDiffView } from './planning-diff-view';
import { CorruptNodeNotice, PlanningRecoveryPanel } from './planning-recovery-panel';
import { SectionCard } from './planning-board-content';

// 1. Recovery panel for UTF-8 / NUL byte error (never "Start with an idea.")
const recoveryHtml = renderToStaticMarkup(
  <PlanningRecoveryPanel
    workspaceId="ws-1"
    planId="plan-1"
    error="Document must be UTF-8 without NUL bytes."
    hasCorruptDraft={true}
    onRetry={() => {}}
    onOpenHistory={() => {}}
    onDiscardDraft={() => {}}
  />,
);
assert.ok(recoveryHtml.includes('Encoding or NUL-byte corruption detected'));
assert.ok(recoveryHtml.includes('Document must be UTF-8 without NUL bytes.'));
assert.ok(recoveryHtml.includes('Restore from history'));
assert.ok(recoveryHtml.includes('Sanitize UTF-8'));
assert.ok(recoveryHtml.includes('Rebuild from plan.md'));
assert.ok(recoveryHtml.includes('Discard corrupt draft'));
assert.ok(!recoveryHtml.includes('Start with an idea.'));

// 2. Per-node corrupt notice
const corruptNodeHtml = renderToStaticMarkup(
  <CorruptNodeNotice
    workspaceId="ws-1"
    planId="plan-1"
    nodeId="sec-1"
    title="Architecture"
    error="Invalid UTF-8 in board/content/sec-1.md"
    onRepaired={() => {}}
    onOpenHistory={() => {}}
  />,
);
assert.ok(corruptNodeHtml.includes('Corrupt section content'));
assert.ok(corruptNodeHtml.includes('Architecture'));
assert.ok(corruptNodeHtml.includes('Sanitize UTF-8'));

// 3. SectionCard isolates corrupt node and renders progress pill
const sectionCardHtml = renderToStaticMarkup(
  <SectionCard
    section={{
      id: 'sec-1',
      title: 'Backend API',
      kind: 'checklist',
      status: 'in-progress',
      corrupt: true,
      bodyError: 'Checksum mismatch',
      items: [
        { id: 'i-1', title: 'Route A', status: 'done' },
        { id: 'i-2', title: 'Route B', status: 'idea' },
      ],
    }}
    workspaceId="ws-1"
    planId="plan-1"
    onOpen={() => {}}
    onRepaired={() => {}}
    onOpenHistory={() => {}}
    actions={{
      onEdit: () => {},
      onDelete: () => {},
      onMove: () => {},
      onReorder: () => {},
      first: true,
      last: true,
    }}
  />,
);
assert.ok(sectionCardHtml.includes('Backend API'));
assert.ok(sectionCardHtml.includes('1/2'));
assert.ok(sectionCardHtml.includes('Corrupt section content'));

// 4. Diff computation and rendering
const diffLines = computeLineDiff('alpha\nbeta\ngamma', 'alpha\nbeta-2\ngamma\ndelta');
assert.equal(diffLines.filter(l => l.kind === 'add').length, 2);
assert.equal(diffLines.filter(l => l.kind === 'remove').length, 1);

const diffHtml = renderToStaticMarkup(
  <PlanningDiffView
    before={'line 1\nline 2'}
    after={'line 1\nline 2 updated'}
    beforeLabel="Saved"
    afterLabel="Draft"
    summaryItems={['Updated line 2']}
  />,
);
assert.ok(diffHtml.includes('Updated line 2'));
assert.ok(diffHtml.includes('Saved → Draft'));

// 5. Verify board & document views guard against Image 2 collapse and unguarded JSON.parse
const boardSource = fs.readFileSync(new URL('./planning-board.tsx', import.meta.url), 'utf8');
assert.ok(boardSource.includes('if (error && !version)'));
assert.ok(boardSource.includes('PlanningRecoveryPanel'));
assert.ok(boardSource.includes('Local draft JSON is corrupted'));

const docSource = fs.readFileSync(new URL('./planning-document.tsx', import.meta.url), 'utf8');
assert.ok(docSource.includes('!version && error'));
assert.ok(docSource.includes('PlanningRecoveryPanel'));

// 6. Verify .history/ contract alignment (targetPath, createdAt, board fallback)
const storeSource = fs.readFileSync(new URL('../../stores/planning-store.ts', import.meta.url), 'utf8');
assert.ok(storeSource.includes('targetPath: string;'));
assert.ok(storeSource.includes('createdAt: string;'));
const historyPanelSource = fs.readFileSync(new URL('./planning-history-panel.tsx', import.meta.url), 'utf8');
assert.ok(historyPanelSource.includes('entry.targetPath'));
assert.ok(historyPanelSource.includes('entry.createdAt'));
assert.ok(historyPanelSource.includes('detail.content || (detail.board ? JSON.stringify(detail.board, null, 2) : \'\')'));

console.log('Planning recovery, corrupt-card isolation, history contract, and diff view tests passed.');

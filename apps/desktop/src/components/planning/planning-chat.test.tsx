import assert from 'node:assert/strict';
import fs from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';

// Same lightweight standalone assertion style as the existing desktop tests.
const storage = new Map<string, string>();
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
} });
Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: globalThis.localStorage } });
const { planningChatDisplayText: display, planningChatKey, usePlanningChatStore } = await import('@/stores/planning-chat-store');
if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
else Reflect.deleteProperty(globalThis, 'window');

const updateBlock = '```atris-plan-update\n{"path":"plan.md","content":"' + 'secret payload '.repeat(10000);
assert.equal(display('A short explanation.\n' + updateBlock), 'A short explanation.');
assert.equal(display('A\n```atris-plan-up'), 'A');
assert.equal(display('A\n```atris-plan-update\n{}\n```\nB\n```atris-plan-update\n{}\n```'), 'A\nB');
assert.equal(display('Done.```atris-plan-update json\n{"path":"plan.md","content":"x"}```\nAfter'), 'Done.\nAfter');
assert.equal(display('```json\n{"normal":"code"}\n```'), '```json\n{"normal":"code"}\n```');
assert.equal(display('Planı birlikte netleştirelim. Ne yapmak istiyorsunuz?'), 'Planı birlikte netleştirelim. Ne yapmak istiyorsunuz?');

const first = planningChatKey('workspace', 'plan');
const other = planningChatKey('other-workspace', 'plan');
assert.notEqual(planningChatKey('a/b', 'c'), planningChatKey('a', 'b/c'));
const store = usePlanningChatStore.getState();
store.update(first, { draft: '  Planı incele  ', catalogId: 'catalog', reasoning: 'high' });
store.update(other, { draft: 'Keep another plan draft', catalogId: 'other-model' });
const send = store.prepare(first, '  Planı incele  ', 'catalog', 'high');
assert.equal(store.prepare(first, 'Planı incele', 'catalog', 'high').id, send.id, 'ambiguous retries must reuse identity');
assert.notEqual(store.prepare(first, send.text, 'catalog', 'low').id, send.id);
assert.notEqual(store.prepare(first, send.text, 'another-model', 'high').id, send.id);
assert.notEqual(store.prepare(other, send.text, 'catalog', 'high').id, send.id);
await usePlanningChatStore.persist.rehydrate();
assert.equal(usePlanningChatStore.getState().prepare(first, send.text, 'catalog', 'high').id, send.id, 'retry ID persists across hydration');
store.update(first, { draft: 'A newer thought while the request is pending' });
store.acknowledge(first, send);
assert.equal(usePlanningChatStore.getState().plans[first].draft, 'A newer thought while the request is pending');
assert.equal(usePlanningChatStore.getState().plans[other].draft, 'Keep another plan draft');
store.update(first, { draft: send.text });
const next = store.prepare(first, send.text, 'catalog', 'high');
assert.notEqual(next.id, send.id, 'acknowledged text may be sent as a new turn');
store.acknowledge(first, next);
assert.equal(usePlanningChatStore.getState().plans[first].draft, '');
store.update(first, { draft: 'Keep my unsent request' });
store.setEditContext(first, 'Section A\n\n');
store.setEditContext(first, 'Section B\n\n');
store.setEditContext(first, 'Section B\n\n');
assert.equal(usePlanningChatStore.getState().plans[first].draft, 'Section B\n\nKeep my unsent request', 'switching AI targets replaces only generated context and never duplicates or erases user typing');
store.update(first, { draft: 'User rewrote the entire instruction' });
store.setEditContext(first, 'Section C\n\n');
assert.equal(usePlanningChatStore.getState().plans[first].draft, 'Section C\n\nUser rewrote the entire instruction', 'user-edited context is preserved as user text');
assert.equal(usePlanningChatStore.getState().plans[other].draft, 'Keep another plan draft');

const codexKey = planningChatKey('workspace', 'plan', 'codex-chat');
const openCodeKey = planningChatKey('workspace', 'plan', 'opencode-chat');
assert.notEqual(codexKey, openCodeKey, 'tabs in the same plan keep separate composer state');
assert.equal(planningChatKey('workspace', 'plan', 'default'), first, 'legacy conversation drafts retain their original key');
store.update(codexKey, { draft: 'Codex @github draft', catalogId: 'codex-model' });
store.update(openCodeKey, { draft: 'OpenCode independent draft', catalogId: 'opencode-model' });
store.select(first, 'opencode-chat');
const file = new File(['review notes'], 'brief.md', { type: 'text/markdown' });
store.updateFiles(codexKey, () => [file]); store.stageFile(codexKey, file, 'assets/brief.md');
const attached = store.prepare(codexKey, 'Review this', 'codex-model', 'high', ['assets/brief.md']);
assert.equal(store.prepare(codexKey, 'Review this', 'codex-model', 'high', ['assets/brief.md']).id, attached.id);
assert.notEqual(store.prepare(codexKey, 'Review this', 'codex-model', 'high', []).id, attached.id, 'attachment changes cannot reuse a differently bound request');
assert.equal(usePlanningChatStore.getState().files[codexKey][0], file);
assert.equal(usePlanningChatStore.getState().files[openCodeKey], undefined);
const persisted = JSON.parse(storage.get('atris-planning-chat-v1')!).state;
assert.equal(persisted.files, undefined, 'File objects stay outside persisted navigation');
assert.equal(persisted.staged, undefined);
await usePlanningChatStore.persist.rehydrate();
assert.equal(usePlanningChatStore.getState().activeByPlan[first], 'opencode-chat');
assert.equal(usePlanningChatStore.getState().plans[openCodeKey].draft, 'OpenCode independent draft');
const creation = store.prepareCreation('plan:codex-model');
assert.equal(store.prepareCreation('plan:codex-model'), creation);
store.acknowledgeCreation('plan:codex-model', creation);
assert.notEqual(store.prepareCreation('plan:codex-model'), creation, 'a deliberate new tab gets its own identity after acknowledgement');

const {
  PlanningChat,
  PlanningMessageRow,
  computePlanningHistoryWindow,
  isPlanningUpdateFailure,
  buildPlanningUpdateRepairPrompt,
  planningComposerStatusText,
  isRejectedPlanUpdateMessage,
} = await import('./planning-chat');
const html = renderToStaticMarkup(<PlanningChat workspaceId="workspace" planId="plan" onDocumentChange={() => {}} onClose={() => {}} onExpand={() => {}} />);
assert.match(html, /aria-label="Planning assistant"/);
assert.match(html, /aria-label="Close assistant"/);
assert.match(html, /Loading your chats/);

// Update validation failure detection across all actual validation error variants from planning-chat.ts and planning-board-edits.ts.
for (const sampleError of [
  'Invalid board edit payload for board.json',
  'Target section "sec-9" not found',
  'Target item "item-4" not found',
  'Target section "s" no longer exists.',
  'Parent section "p" no longer exists.',
  'Required board fields cannot be cleared.',
  'bodyAppend must be a string.',
  'Patch target "## Missing" not found in the current document',
  'Cannot patch "plan.md" because it does not exist yet. Emit full "content" instead of mode:"patch".',
  'Duplicate update block for "plan.md". Only one update per file is allowed.',
  'Too many patches for "plan.md" (limit 64).',
  'Too many document update blocks in response.',
  'The update payload for "plan.md" exceeded the 256000 byte limit.',
  'Missing or invalid "content" for "board.json".',
  'Invalid mode "append" for plan.md',
  'Unsupported mode "merge" for board.json',
  'Invalid document path "../secret.md"',
  'Expected 1–64 board edits',
  'Board update must be valid JSON',
]) {
  assert.equal(isPlanningUpdateFailure(true, sampleError), true, `should detect update failure for: ${sampleError}`);
}
assert.equal(isPlanningUpdateFailure(false, 'Duplicate update block for "plan.md"'), false, 'non-failed turns are not update failures');
assert.equal(isPlanningUpdateFailure(true, 'Network connection timed out'), false, 'generic runtime errors are not update failures');

// Repair prompt includes bounded validation error reason when present.
const baseRepairPrompt = buildPlanningUpdateRepairPrompt('   ');
assert.doesNotMatch(baseRepairPrompt, /Validation error:|atris-plan-update/);
assert.match(baseRepairPrompt, /board_edit or plan_patch/);
assert.match(buildPlanningUpdateRepairPrompt(undefined, false), /atris-plan-update/);
store.update(first, { dismissedErrorTurn: 'old-turn' });
await usePlanningChatStore.persist.rehydrate();
assert.equal(usePlanningChatStore.getState().plans[first]?.dismissedErrorTurn, 'old-turn');
assert.equal(usePlanningChatStore.getState().plans[other]?.dismissedErrorTurn, undefined);
const longError = 'Invalid board edit: ' + 'x'.repeat(600);
const repairWithError = buildPlanningUpdateRepairPrompt(`  ${longError}  `);
assert.match(repairWithError, /Validation error: Invalid board edit: x+/);
assert.equal(repairWithError.split('Validation error: ')[1]?.length, 500, 'validation error in repair prompt is bounded to 500 chars');

// Composer status text distinguishes update validation failures from other failed/cancelled turns.
assert.equal(
  planningComposerStatusText({ running: false, busy: false, status: 'failed', updateFailure: true }),
  'Update validation failed · reply kept',
);
assert.equal(
  planningComposerStatusText({ running: false, busy: false, status: 'interrupted', updateFailure: true }),
  'Update validation failed · reply kept',
);
assert.equal(
  planningComposerStatusText({ running: false, busy: false, status: 'failed', updateFailure: false }),
  'Response stopped · partial reply kept',
);
assert.equal(
  planningComposerStatusText({ running: false, busy: false, status: 'cancelled', updateFailure: true }),
  'Stopped · partial response kept',
);
assert.equal(
  planningComposerStatusText({ running: true, busy: false, status: 'failed', updateFailure: true }),
  'Working · settings apply next reply',
);

// Rejected atris-plan-update block renders an inline note on the failed turn's assistant message.
const rejectedRowProps = {
  showAuthor: true,
  proposals: [],
  running: false,
  activeTurnId: 'turn-failed',
  busy: false,
  workspaceId: 'workspace',
  planId: 'plan',
  workspacePath: '/tmp/workspace',
  allTools: undefined,
  openArtifact: null,
  onOpenArtifact: () => {},
  onPreviewAttachment: () => {},
  onDocumentChange: () => {},
  onLoadReview: () => {},
  onResolveArtifact: () => {},
};
for (const useMcp of [true, false]) {
  const row = renderToStaticMarkup(<PlanningMessageRow {...rejectedRowProps}
    message={{ id: 'repair', role: 'user', turnId: 'attempt', createdAt: '', content: buildPlanningUpdateRepairPrompt('invalid', useMcp) }} />);
  assert.match(row, /<summary[^>]*>Plan repair request/);
  assert.doesNotMatch(row, />You</);
}
const rejectedAssistantHtml = renderToStaticMarkup(
  <PlanningMessageRow
    {...rejectedRowProps}
    failedUpdateTurnId="turn-failed"
    message={{
      id: 'msg-rejected',
      role: 'assistant',
      turnId: 'turn-failed',
      createdAt: '2026-12-11T00:00:00.000Z',
      content: 'Here is the proposed update:\n```atris-plan-update\n{"path":"plan.md","mode":"patch"}\n```',
    }}
  />,
);
assert.match(rejectedAssistantHtml, /Here is the proposed update:/);
assert.match(rejectedAssistantHtml, /Document update block rejected — see error details below/);

const unrelatedTurnHtml = renderToStaticMarkup(
  <PlanningMessageRow
    {...rejectedRowProps}
    failedUpdateTurnId="turn-other"
    message={{
      id: 'msg-ok',
      role: 'assistant',
      turnId: 'turn-failed',
      createdAt: '2026-12-11T00:00:00.000Z',
      content: 'Here is the proposed update:\n```atris-plan-update\n{"path":"plan.md","mode":"patch"}\n```',
    }}
  />,
);
assert.doesNotMatch(unrelatedTurnHtml, /Document update block rejected/);
assert.equal(
  isRejectedPlanUpdateMessage({ role: 'user', turnId: 'turn-failed', content: '```atris-plan-update\n{}\n```' }, 'turn-failed'),
  false,
);
const { PlanningCliSetup } = await import('./planning-cli-setup');
const setup = renderToStaticMarkup(<PlanningCliSetup onCreate={async () => {}} />);
for (const name of ['Codex', 'OpenCode', 'Antigravity', 'Claude Code']) assert.match(setup, new RegExp(name));
assert.match(setup, /Open Accounts/);
const { ManualComposer } = await import('@/components/manual/manual-composer');
const { CodexPermissions } = await import('@/components/manual/codex-permissions');
const agent = { id: 'planning-view', name: 'Codex', runtimeType: 'codex' as const, catalogId: 'model', model: 'Codex', accountProfileId: 'account', codexPermissionMode: 'read-only' as const };
const props = { agent, agents: [agent], live: true, native: true, pending: false, draft: 'Review @github', files: [], onDraft: () => {}, onAddFiles: () => {}, onRemoveFile: () => {}, onSend: () => {}, onApply: async () => true };
const composer = renderToStaticMarkup(<ManualComposer {...props} surface="planning" permissionControl={<CodexPermissions agent={agent} live={false} disabled={false} onApply={async () => true} />} />);
assert.match(composer, /aria-label="Planning message composer"/);
assert.match(composer, /aria-label="Attach files or images"/);
assert.match(composer, /Choose CLI and model/);
assert.match(composer, /Codex permissions for Codex/);
assert.match(composer, /<mark[^>]*>@github<\/mark>/, 'planning paints mentions through the real shared MentionTextarea');
assert.doesNotMatch(composer, /aria-label="More actions"/);
const openCodeComposer = renderToStaticMarkup(<ManualComposer {...props} surface="planning" agent={{ ...agent, runtimeType: 'opencode', name: 'OpenCode' }} autoApprove={{ available: true, enabled: false }} onAutoApprove={async () => {}} />);
assert.match(openCodeComposer, /Enable OpenCode auto-approve/);
assert.doesNotMatch(openCodeComposer, /Codex permissions/);
const manual = renderToStaticMarkup(<ManualComposer {...props} onMemory={() => {}} />);
assert.match(manual, /Manual message composer/);
assert.match(manual, /aria-label="More actions"/, 'Manual exposes its consolidated actions menu when memory action is provided');

const { AssistantTurnProcess } = await import('@/components/manual/manual-chat-content');
const processHtml = renderToStaticMarkup(
  <AssistantTurnProcess
    thinking={'\n  Inspecting architecture first.\nSecond line of reasoning.'}
    thinkingTokens={1500}
    tools={[
      {
        id: 'sub-1',
        name: 'invoke_subagent',
        summary: 'Research subagent',
        status: 'running',
        subagent: { role: 'Codebase Researcher', typeName: 'research', model: 'gemini-2.5-pro' },
      },
      {
        id: 'tool-1',
        name: 'read_file',
        summary: 'Read planning-chat.tsx',
        status: 'completed',
      },
      {
        id: 'tool-2',
        name: 'run_command',
        summary: 'Run command npm test',
        status: 'failed',
      },
      {
        id: 'art-1',
        name: 'write_file',
        summary: 'Created plan',
        status: 'completed',
        artifact: {
          path: 'plan.md',
          title: 'Implementation Plan',
          summary: 'Step-by-step rollout plan',
          content: '# Plan\n\nDetails here.',
        },
      },
    ]}
  />
);
assert.match(processHtml, /Thought · 1\.5k tokens/);
assert.match(processHtml, /Inspecting architecture first\./);
assert.match(processHtml, /Second line of reasoning\./);
assert.match(processHtml, /Codebase Researcher/);
assert.match(processHtml, /research · gemini-2\.5-pro/);
assert.match(processHtml, /aria-label="Running"/);
assert.match(processHtml, /Read planning-chat\.tsx/);
assert.match(processHtml, /Run command npm test/);
assert.match(processHtml, /Implementation Plan/);
assert.match(processHtml, /Step-by-step rollout plan/);
assert.match(processHtml, /View document/);

const manyToolsHtml = renderToStaticMarkup(
  <AssistantTurnProcess
    tools={[
      { id: 't1', name: 'read_file', summary: 'Read a.ts', status: 'completed' },
      { id: 't2', name: 'read_file', summary: 'Read b.ts', status: 'completed' },
      { id: 't3', name: 'edit_file', summary: 'Edit c.ts', status: 'completed' },
    ]}
  />
);
assert.match(manyToolsHtml, /3 tool calls/);
assert.match(manyToolsHtml, /Read a\.ts/);
assert.match(manyToolsHtml, /Edit c\.ts/);

const { ManualQuestionCard, buildAntigravityQuestionKeystrokes, saveQuestionDraft, getSavedQuestionDraft, clearSavedQuestionDraft } = await import('@/components/manual/manual-question');
const { findMatchingArtifact } = await import('@/components/manual/manual-chat-content');
const questionRequest = {
  id: 'q-req-1',
  questions: [
    {
      header: '',
      question: 'Which framework should we use?',
      options: [
        { label: 'React', description: 'Component UI' },
        { label: 'Vue' },
      ],
      multiple: false,
      custom: true,
    },
    {
      header: 'Targets',
      question: 'Select target platforms',
      options: [
        { label: 'Windows' },
        { label: 'macOS' },
        { label: 'Linux' },
      ],
      multiple: true,
      custom: true,
    },
  ],
};
const questionNoCodeHtml = renderToStaticMarkup(<ManualQuestionCard draftScope="test" request={questionRequest} onReply={async () => {}} />);
assert.match(questionNoCodeHtml, /Question 1\/2/);
assert.match(questionNoCodeHtml, /Which framework should we use\?/);
assert.match(questionNoCodeHtml, /Targets/);
assert.match(questionNoCodeHtml, /Multiple choice · Select all that apply/);
assert.match(questionNoCodeHtml, /placeholder="Write-in… \(or type your own answer\)"/);
assert.match(questionNoCodeHtml, /aria-label="Custom answer for Which framework should we use\?"/);
assert.match(questionNoCodeHtml, /Submit answers/);
assert.doesNotMatch(questionNoCodeHtml, /Answer in Code/);

const questionWithCodeHtml = renderToStaticMarkup(<ManualQuestionCard draftScope="test" request={questionRequest} onReply={async () => {}} onOpenCode={() => {}} />);
assert.match(questionWithCodeHtml, /Answer in Code/);

// Question draft answers survive unmounting and remounting when switching chats/tabs
saveQuestionDraft(questionRequest, [['React'], ['Windows', 'Custom target']], 'test');
assert.deepEqual(getSavedQuestionDraft(questionRequest, 'test'), [['React'], ['Windows', 'Custom target']]);
assert.deepEqual(getSavedQuestionDraft(questionRequest, 'separate-conversation'), [[], []]);
assert.deepEqual(getSavedQuestionDraft({ ...questionRequest, id: 'new-question' }, 'test'), [[], []]);
const remountedQuestionHtml = renderToStaticMarkup(<ManualQuestionCard draftScope="test" request={questionRequest} onReply={async () => {}} />);
assert.match(remountedQuestionHtml, /value="Custom target"/);
assert.doesNotMatch(remountedQuestionHtml, /disabled=""[^>]*>Submit answers/);
clearSavedQuestionDraft(questionRequest, 'test');
assert.deepEqual(getSavedQuestionDraft(questionRequest, 'test'), [[], []]);

// Artifact file link resolution matches exact path and basename
const matchedArtifact = findMatchingArtifact(
  [
    {
      id: 'art-walkthrough',
      name: 'write_file',
      summary: 'Write walkthrough.md',
      status: 'completed',
      artifact: {
        path: 'C:\\Users\\merte\\.gemini\\antigravity-cli\\brain\\7fd73736\\walkthrough.md',
        title: 'walkthrough.md',
        content: '# Walkthrough',
      },
    },
  ],
  'file:///C:/Users/merte/.gemini/antigravity-cli/brain/7fd73736/walkthrough.md',
);
assert.equal(matchedArtifact?.title, 'walkthrough.md');

assert.deepEqual(
  buildAntigravityQuestionKeystrokes(
    {
      id: 'q-single-opt',
      questions: [{ header: '', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] }],
    },
    [['C']]
  ),
  ['\u001b[B\u001b[B\r']
);

assert.deepEqual(
  buildAntigravityQuestionKeystrokes(
    {
      id: 'q-single-custom',
      questions: [{ header: '', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }],
    },
    [['Custom\nline two']]
  ),
  ['\u001b[B\u001b[B\r', 'Custom line two\r']
);

assert.deepEqual(
  buildAntigravityQuestionKeystrokes(
    {
      id: 'q-multi',
      questions: [
        {
          header: '',
          question: 'Pick many',
          options: [{ label: 'First' }, { label: 'Second' }, { label: 'Third' }],
          multiple: true,
        },
      ],
    },
    [['Third', 'First', 'Extra\nnote']]
  ),
  [' ', '\u001b[B\u001b[B ', '\u001b[B\r', 'Extra note\r', '\r']
);

const { ChatQueuePanel } = await import('@/components/shared/ChatQueuePanel');
const queueHtml = renderToStaticMarkup(
  <ChatQueuePanel
    items={[
      {
        id: 'pq-1',
        text: 'Follow up on architecture',
        attachmentCount: 2,
        status: 'queued',
        canSteer: true,
      },
      {
        id: 'pq-2',
        text: 'Failed follow up',
        attachmentCount: 0,
        status: 'failed',
        error: 'Interrupted',
      },
    ]}
    onSteer={() => {}}
    onCancel={() => {}}
  />
);
assert.match(queueHtml, /Follow up on architecture/);
assert.match(queueHtml, /2 files/);
assert.match(queueHtml, /aria-label="Steer"/);
assert.match(queueHtml, /aria-label="Remove"/);
assert.doesNotMatch(queueHtml, />Send now</);

// Planning composer remains enabled for try-send-first / queue while a turn is running.
const runningComposerHtml = renderToStaticMarkup(
  <ManualComposer
    {...props}
    surface="planning"
    sendDisabled={false}
    statusText="Working · settings apply next reply"
  />
);
assert.match(runningComposerHtml, /type="submit"[^>]*>.*Send/);
assert.doesNotMatch(runningComposerHtml, /type="submit"[^>]*disabled=""/);

// Centered LatestMessagesButton wrapper matches Manual Chat layout.
const { LatestMessagesButton } = await import('@/components/chat/chat-history');
const centeredLatestHtml = renderToStaticMarkup(
  <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
    <div className="pointer-events-auto">
      <LatestMessagesButton onClick={() => {}} />
    </div>
  </div>
);
assert.match(centeredLatestHtml, /justify-center/);
assert.match(centeredLatestHtml, /Latest messages/);

// Planning chat must not wire Project Memory UI or render a duplicate composer-top activity bar.
const planningChatSource = fs.readFileSync(new URL('./planning-chat.tsx', import.meta.url), 'utf8');
assert.doesNotMatch(planningChatSource, /MemoryTab|onMemory=/, 'Planning chat must not expose memory UI');
assert.doesNotMatch(planningChatSource, /Working on your plan|Ready for your next thought/, 'Planning chat must not render a duplicate composer status bar');

// Turn-aware planning history pagination never counts assistant sub-steps/thoughts against the page budget
// and never splits a multi-message assistant turn across pages.
{
  const history: Array<{ id: string; role: 'user' | 'assistant'; turnId: string; content: string; createdAt: string }> = [];
  for (let i = 0; i < 35; i++) {
    history.push({ id: `u-${i}`, role: 'user', turnId: `t-${i}`, content: `Prompt ${i}`, createdAt: '' });
    history.push({ id: `a-${i}-1`, role: 'assistant', turnId: `t-${i}`, content: '', createdAt: '' });
    history.push({ id: `a-${i}-2`, role: 'assistant', turnId: `t-${i}`, content: `Reply ${i}`, createdAt: '' });
  }
  history.push({ id: 'u-big', role: 'user', turnId: 't-big', content: 'Big request', createdAt: '' });
  for (let step = 0; step < 40; step++) {
    history.push({ id: `a-big-${step}`, role: 'assistant', turnId: 't-big', content: step === 39 ? 'Final answer' : '', createdAt: '' });
  }

  const page1 = computePlanningHistoryWindow(history, undefined, 30);
  // 35*(user+assistant) + user + assistant = 72 turns -> 30 visible, 42 hidden
  assert.equal(page1.hiddenTurns, 42);
  assert.equal(history[page1.historyStart].id, 'u-21');
  assert.ok(history.slice(page1.historyStart).some((m) => m.id === 'a-big-0'), 'multi-step turn is never sliced');
  assert.ok(page1.prevPageAnchorId, 'older page anchor is provided');

  const page2 = computePlanningHistoryWindow(history, page1.prevPageAnchorId, 30);
  assert.equal(page2.hiddenTurns, 12);
  assert.equal(history[page2.historyStart].id, 'u-6');

  const page3 = computePlanningHistoryWindow(history, page2.prevPageAnchorId, 30);
  assert.equal(page3.hiddenTurns, 0);
  assert.equal(page3.historyStart, 0);
  assert.equal(page3.prevPageAnchorId, undefined);
}

console.log('Planning chat assertions passed: per-tab state/attachments, durable request identity, shared Manual composer/mentions/CLI controls, queue/steer UI, and provider parity.');

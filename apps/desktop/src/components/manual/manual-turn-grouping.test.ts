import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ManualMessage, ManualSwarmSummary, ManualToolItem } from '@/stores/manual-store';
import { t, useLanguageStore } from '@/stores/language-store';
import { chatEn, chatTr } from '@/i18n/chat';
import { TurnProcessView, formatToolSummary } from '@/components/shared/TurnProcessView';
import { ManualSwarmPanel } from './manual-swarm-panel';
import { groupManualMessagesIntoTurns, resolveStableTurnKeys } from './manual-turn-grouping';

test('settled tool history stops spinning while retaining explicit failures and live turns', () => {
  const tools = [tool('a', 'exec', 'running'), tool('b', 'wait', 'failed')];
  const history = renderToStaticMarkup(createElement(TurnProcessView, { tools, settled: true }));
  assert.doesNotMatch(history, /animate-spin/);
  assert.match(history, /text-destructive/);
  assert.match(history, /Worked/);
  assert.equal(tools[0].status, 'running');
  const live = renderToStaticMarkup(createElement(TurnProcessView, { tools, settled: false }));
  assert.match(live, /animate-spin/);
  assert.match(live, /Working/);
});

function tool(id: string, name = 'read_file', status: ManualToolItem['status'] = 'completed'): ManualToolItem {
  return { id, name, summary: `${name}:${id}`, status };
}

test('the current activity keeps one thought section and collapses a repeated call ID without mutating the input', () => {
  const start = tool('same','read_file','running');
  const html = renderToStaticMarkup(createElement(TurnProcessView, {pinned:'manual', steps:[
    {id:'start',thinking:'Checking',tools:[start]},
    {id:'end',thinking:'Reviewing',tools:[tool('same','read_file','completed')]},
  ]}));
  assert.match(html,/data-turn-activity="pinned"/);
  assert.equal(html.match(/class="group\/thought /g)?.length,1);
  assert.match(html,/Worked · 2 thoughts · 1 tool/);
  assert.equal(start.status,'running');
});

test('coalesces multi-step Antigravity thought+tool loops into one assistant turn with stable first-message key', () => {
  const messages: ManualMessage[] = [
    { id: 'u1', role: 'user', text: 'Inspect the repo' },
    { id: 'a1', role: 'assistant', thinking: 'Reading files first', thinkingTokens: 420, tools: [tool('t1', 'read_file')], text: '', model: 'gemini-4-neon' },
    { id: 'a2', role: 'assistant', thinking: 'Searching call sites', thinkingTokens: 310, tools: [tool('t2', 'grep_search'), tool('t3', 'find_by_name')], text: 'Found the components, running tests next.', model: 'gemini-4-neon' },
    { id: 'a3', role: 'assistant', thinking: 'Tests look good', thinkingTokens: 121, tools: [tool('t4', 'run_command')], text: '' },
    { id: 'a4', role: 'assistant', text: 'All checks passed and changes are ready.' },
    { id: 'u2', role: 'user', text: 'Thanks!' },
  ];

  const turns = groupManualMessagesIntoTurns(messages);
  assert.equal(turns.length, 3);

  assert.equal(turns[0].kind, 'message');
  assert.equal(turns[0].key, 'u1');

  const turn = turns[1];
  assert.equal(turn.kind, 'assistant_turn');
  if (turn.kind !== 'assistant_turn') return;
  assert.equal(turn.key, 'a1');
  assert.equal(turn.firstMessageId, 'a1');
  assert.equal(turn.model, 'gemini-4-neon');
  assert.equal(turn.text, 'Found the components, running tests next.\n\nAll checks passed and changes are ready.');
  assert.equal(turn.allTools.length, 4);
  assert.equal(turn.processSteps.length, 3);
  assert.deepEqual(turn.processSteps.map((s) => s.id), ['a1', 'a2', 'a3']);
  assert.equal(turn.processSteps[0].thinking, 'Reading files first');
  assert.equal(turn.processSteps[0].thinkingTokens, 420);
  assert.equal(turn.processSteps[1].interimText, undefined);
  assert.equal(turn.processSteps[2].interimText, undefined);

  assert.equal(turns[2].kind, 'message');
  assert.equal(turns[2].key, 'u2');
});

test('keeps question boundaries outside collapsed activity rails', () => {
  const messages: ManualMessage[] = [
    { id: 'a1', role: 'assistant', thinking: 'Checking config', tools: [tool('t1')], text: '' },
    {
      id: 'a2',
      role: 'assistant',
      text: 'Which palette should I use?',
      question: {
        id: 'q1',
        questions: [{ header: 'Palette', question: 'Pick one', options: [{ label: 'Ocean' }, { label: 'Forest' }] }],
      },
    },
    { id: 'a3', role: 'assistant', thinking: 'Applying choice', tools: [tool('t2', 'edit_file')], text: 'Applied Ocean palette.' },
  ];

  const turns = groupManualMessagesIntoTurns(messages);
  assert.equal(turns.length, 3);
  assert.equal(turns[0].kind, 'assistant_turn');
  assert.equal(turns[1].kind, 'assistant_turn');
  assert.equal(turns[2].kind, 'assistant_turn');

  if (turns[1].kind === 'assistant_turn') {
    assert.equal(turns[1].key, 'a2');
    assert.equal(turns[1].text, 'Which palette should I use?');
    assert.equal(turns[1].question?.id, 'q1');
  }
  if (turns[2].kind === 'assistant_turn') {
    assert.equal(turns[2].key, 'a3');
    assert.equal(turns[2].text, 'Applied Ocean palette.');
  }
});

test('keeps failed assistant messages as visible standalone boundaries', () => {
  const messages: ManualMessage[] = [
    { id: 'a1', role: 'assistant', tools: [tool('t1')], text: '' },
    { id: 'a2', role: 'assistant', failed: true, text: 'Rate limit exceeded while calling provider.' },
    { id: 'a3', role: 'assistant', text: 'Recovered on retry.' },
  ];

  const turns = groupManualMessagesIntoTurns(messages);
  assert.equal(turns.length, 3);
  if (turns[1].kind === 'assistant_turn') {
    assert.equal(turns[1].failed, true);
    assert.equal(turns[1].text, 'Rate limit exceeded while calling provider.');
    assert.equal(turns[1].key, 'a2');
  }
  if (turns[2].kind === 'assistant_turn') {
    assert.equal(turns[2].failed, undefined);
    assert.equal(turns[2].text, 'Recovered on retry.');
  }
});

test('breaks group cleanly when model switches mid-turn and ignores missing intermediate model tags', () => {
  const messages: ManualMessage[] = [
    { id: 'a1', role: 'assistant', model: 'claude-sonnet-4', tools: [tool('t1')], text: '' },
    { id: 'a2', role: 'assistant', text: 'Part 1 complete.' },
    { id: 'a3', role: 'assistant', model: 'gemini-4-neon', tools: [tool('t2')], text: 'Part 2 from Gemini.' },
  ];

  const turns = groupManualMessagesIntoTurns(messages);
  assert.equal(turns.length, 2);
  if (turns[0].kind === 'assistant_turn') {
    assert.equal(turns[0].model, 'claude-sonnet-4');
    assert.equal(turns[0].text, 'Part 1 complete.');
  }
  if (turns[1].kind === 'assistant_turn') {
    assert.equal(turns[1].model, 'gemini-4-neon');
    assert.equal(turns[1].text, 'Part 2 from Gemini.');
  }
});

test('keeps visible assistant text outside Worked rail even when tools follow the text', () => {
  const messages: ManualMessage[] = [
    { id: 'u1', role: 'user', text: 'Coordinate the workers' },
    { id: 'a1', role: 'assistant', thinking: 'Checking board first', thinkingTokens: 200, tools: [tool('t1', 'read_board')], text: '' },
    { id: 'a2', role: 'assistant', text: 'Workers are active; waiting for completion.' },
    { id: 'a3', role: 'assistant', thinking: 'Parking until mention', tools: [tool('t2', 'swarm_wait')], text: '' },
  ];

  const turns = groupManualMessagesIntoTurns(messages);
  assert.equal(turns.length, 2);
  const turn = turns[1];
  assert.equal(turn.kind, 'assistant_turn');
  if (turn.kind !== 'assistant_turn') return;
  assert.equal(turn.text, 'Workers are active; waiting for completion.');
  assert.equal(turn.processSteps.length, 2);
  assert.deepEqual(turn.processSteps.map((s) => s.id), ['a1', 'a3']);
  assert.ok(turn.processSteps.every((s) => s.interimText === undefined));
});

test('preserves deterministic key and visible text across streaming tail updates', () => {
  const poll1: ManualMessage[] = [
    { id: 'u1', role: 'user', text: 'Run checks' },
    { id: 'a1', role: 'assistant', thinking: 'Starting', tools: [tool('t1', 'read_file', 'completed')], text: 'Reading package.json...' },
  ];
  const poll2: ManualMessage[] = [
    ...poll1,
    { id: 'a2', role: 'assistant', thinking: 'Running tests', tools: [tool('t2', 'run_command', 'running')], text: '' },
  ];
  const poll3: ManualMessage[] = [
    poll1[0],
    poll1[1],
    { id: 'a2', role: 'assistant', thinking: 'Running tests', tools: [tool('t2', 'run_command', 'completed')], text: '' },
    { id: 'a3', role: 'assistant', text: 'All tests passed.' },
  ];

  const t1 = groupManualMessagesIntoTurns(poll1)[1];
  const t2 = groupManualMessagesIntoTurns(poll2)[1];
  const t3 = groupManualMessagesIntoTurns(poll3)[1];

  assert.equal(t1.key, 'a1');
  assert.equal(t2.key, 'a1');
  assert.equal(t3.key, 'a1');

  if (t2.kind === 'assistant_turn') {
    assert.equal(t2.text, 'Reading package.json...');
    assert.equal(t2.processSteps[0].interimText, undefined);
    assert.equal(t2.processSteps[1].tools?.[0].status, 'running');
  }
  if (t3.kind === 'assistant_turn') {
    assert.equal(t3.text, 'Reading package.json...\n\nAll tests passed.');
    assert.equal(t3.processSteps[0].interimText, undefined);
  }
});

test('breaks cleanly around tool-role messages', () => {
  const messages: ManualMessage[] = [
    { id: 'a1', role: 'assistant', tools: [tool('t1')], text: '' },
    { id: 'tool1', role: 'tool', toolName: 'ask_question', text: 'Asked question' },
    { id: 'a2', role: 'assistant', text: 'Continuing after tool.' },
  ];

  const turns = groupManualMessagesIntoTurns(messages);
  assert.equal(turns.length, 3);
  assert.equal(turns[0].kind, 'assistant_turn');
  assert.equal(turns[1].kind, 'message');
  assert.equal(turns[2].kind, 'assistant_turn');
});

test('TurnProcessView renders unified collapsible rail with semantic tokens, plan label, and CLI/model subagent badges', () => {
  const html = renderToStaticMarkup(
    createElement(TurnProcessView, {
      steps: [
        {
          id: 'step-1',
          thinking: 'Checking layout tokens first.',
          thinkingTokens: 851,
          tools: [
            { id: 't1', name: 'update_steps', summary: 'update_steps', status: 'completed', toolKind: 'plan' },
            { id: 't2', name: 'read_file', summary: 'Read manual-workspace.tsx', detail: 'apps/desktop/src/components/manual/manual-workspace.tsx', status: 'completed', toolKind: 'read' },
          ],
          interimText: 'Inspecting worker states next.',
        },
        {
          id: 'step-2',
          thinking: 'Spawning cross-CLI reviewer.',
          tools: [
            {
              id: 't3',
              name: 'agent_spawn',
              summary: 'reviewer',
              status: 'completed',
              toolKind: 'subagent',
              subagent: {
                conversationId: 'sub-conv-1',
                role: 'reviewer',
                runtimeType: 'codex',
                model: 'gpt-5.3-codex',
                modelDisplayName: 'GPT-5.3-Codex (High)',
                origin: 'managed',
              },
            },
          ],
        },
      ],
      swarm: {
        members: [
          {
            name: 'reviewer',
            conversationId: 'sub-conv-1',
            state: 'waiting',
            completedSignaled: true,
            outcome: 'completed',
            cleanedUp: true,
            runtimeType: 'codex',
            modelDisplayName: 'GPT-5.3-Codex (High)',
            origin: 'managed',
          },
        ],
      },
      onOpenSubagent: () => {},
    }),
  );

  assert.match(html, /Worked · 2 thoughts · 1 subagent · 2 tools/);
  assert.match(html, /Thought · 851 tokens/);
  assert.match(html, /Updated steps/);
  assert.match(html, /Inspecting worker states next\./);
  assert.match(html, /Codex/);
  assert.match(html, /GPT-5\.3-Codex \(High\)/);
  assert.match(html, /Cross-CLI/);
  assert.match(html, /Completed &amp; cleaned up/);
  assert.match(html, /text-success/);
  assert.doesNotMatch(html, /(?:amber|emerald)-[45]00/);
});

test('ManualSwarmPanel renders CLI/model on members & subagents and wraps with +more button instead of clipping', () => {
  const swarm: ManualSwarmSummary = {
    title: 'Multi-CLI Review',
    totalBoardCount: 2,
    latestBoardSeq: 2,
    members: [
      {
        name: 'coordinator',
        conversationId: 'c0',
        role: 'coordinator',
        state: 'working',
        runtimeType: 'antigravity',
        modelDisplayName: 'Gemini 4 Neon (Medium)',
      },
      {
        name: 'worker-1',
        conversationId: 'c1',
        role: 'worker',
        state: 'waiting',
        completedSignaled: true,
        outcome: 'completed',
        runtimeType: 'claude_code',
        modelDisplayName: 'Claude Sonnet 4.5',
      },
      {
        name: 'worker-2',
        conversationId: 'c2',
        role: 'worker',
        state: 'working',
        runtimeType: 'codex',
        modelDisplayName: 'GPT-5.3-Codex',
      },
      {
        name: 'worker-3',
        conversationId: 'c3',
        role: 'worker',
        state: 'waiting',
        outcome: 'ended',
        runtimeType: 'opencode',
        modelDisplayName: 'Gemini 4 Flash',
      },
      {
        name: 'worker-4',
        conversationId: 'c4',
        role: 'worker',
        state: 'waiting',
      },
      {
        name: 'worker-5',
        conversationId: 'c5',
        role: 'worker',
        state: 'waiting',
      },
    ],
    subagents: [
      {
        conversationId: 'sub-only-1',
        role: 'flash-researcher',
        runtimeType: 'antigravity',
        model: 'flash',
        state: 'alive',
      },
    ],
  };

  const html = renderToStaticMarkup(
    createElement(ManualSwarmPanel, {
      agentId: 'agent-1',
      swarm,
      onOpenOverview: () => {},
      onOpenBoard: () => {},
      onInspectWorker: () => {},
    }),
  );

  assert.match(html, /flex-wrap/);
  assert.match(html, /\+4 more/);
  assert.match(html, /Claude Code/);
  assert.match(html, /Claude Sonnet 4\.5/);
  assert.match(html, /bg-success/);
  assert.doesNotMatch(html, /(?:amber|emerald)-[45]00/);

  const subOnlyHtml = renderToStaticMarkup(
    createElement(ManualSwarmPanel, {
      agentId: 'agent-1',
      swarm: {
        title: 'Subagents',
        totalBoardCount: 0,
        latestBoardSeq: 0,
        members: [],
        subagents: [
          {
            conversationId: 'sub-only-1',
            role: 'researcher',
            runtimeType: 'antigravity',
            modelDisplayName: 'Gemini 4 Flash',
            origin: 'native',
            state: 'alive',
          },
        ],
      },
      onOpenOverview: () => {},
      onOpenBoard: () => {},
      onInspectWorker: () => {},
    }),
  );
  assert.match(subOnlyHtml, /Antigravity/);
  assert.match(subOnlyHtml, /Gemini 4 Flash/);
  assert.doesNotMatch(subOnlyHtml, /Board \(0\)/);
});

test('prepending an older message from the same assistant turn preserves anchor identity and stable render key', () => {
  const page1: ManualMessage[] = [
    { id: 'a3', role: 'assistant', thinking: 'Final step', tools: [tool('t3', 'edit_file')], text: '' },
    { id: 'a4', role: 'assistant', text: 'Done.' },
  ];
  const turns1 = groupManualMessagesIntoTurns(page1);
  assert.equal(turns1.length, 1);
  assert.equal(turns1[0].kind, 'assistant_turn');
  if (turns1[0].kind !== 'assistant_turn') return;
  assert.equal(turns1[0].firstMessageId, 'a3');
  assert.equal(turns1[0].lastMessageId, 'a4');
  assert.equal(turns1[0].anchorId, 'a4');

  const firstRender = resolveStableTurnKeys(turns1, new Map());

  // Older page prepends u1, a1, a2 from the same assistant turn (a1..a4)
  const page2: ManualMessage[] = [
    { id: 'u1', role: 'user', text: 'Inspect and fix' },
    { id: 'a1', role: 'assistant', thinking: 'Reading', tools: [tool('t1', 'read_file')], text: '' },
    { id: 'a2', role: 'assistant', thinking: 'Searching', tools: [tool('t2', 'grep_search')], text: '' },
    ...page1,
  ];
  const turns2 = groupManualMessagesIntoTurns(page2);
  assert.equal(turns2.length, 2);
  assert.equal(turns2[1].kind, 'assistant_turn');
  if (turns2[1].kind !== 'assistant_turn') return;
  assert.equal(turns2[1].firstMessageId, 'a1');
  assert.equal(turns2[1].lastMessageId, 'a4');
  assert.equal(turns2[1].anchorId, 'a4', 'Anchor ID remains invariant on lastMessageId when older steps prepend');

  const secondRender = resolveStableTurnKeys(turns2, firstRender.nextMap);
  assert.equal(secondRender.keys[1], firstRender.keys[0], 'React render key stays identical across pagination prepend');
});

test('resolveStableTurnKeys never produces duplicate keys when a single turn splits in two', () => {
  const combined: ManualMessage[] = [
    { id: 'a1', role: 'assistant', thinking: 'Step 1', tools: [tool('t1', 'read_file')], text: 'Working...' },
    { id: 'a2', role: 'assistant', text: 'Done.' },
  ];
  const initialTurns = groupManualMessagesIntoTurns(combined);
  assert.equal(initialTurns.length, 1);
  const initialKeys = resolveStableTurnKeys(initialTurns, new Map());

  // Same firstMessageId (a1) and lastMessageId (a2) now split by a user/tool/question boundary.
  const split: ManualMessage[] = [
    { id: 'a1', role: 'assistant', thinking: 'Step 1', tools: [tool('t1', 'read_file')], text: 'Working...' },
    { id: 't-mid', role: 'tool', toolName: 'ask_question', text: 'Mid-turn boundary' },
    { id: 'a2', role: 'assistant', text: 'Done.' },
  ];
  const splitTurns = groupManualMessagesIntoTurns(split);
  assert.equal(splitTurns.length, 3);
  const splitKeys = resolveStableTurnKeys(splitTurns, initialKeys.nextMap);
  assert.equal(new Set(splitKeys.keys).size, splitKeys.keys.length, 'Split turns must have unique React keys');
});

test('TurnProcessView localizes normalized tool summaries in Turkish while preserving explicit model toolSummary', () => {
  const expectedToolKeys = [
    'tool.plan',
    'tool.plan.progress',
    'tool.plan.count',
    'tool.read',
    'tool.read.target',
    'tool.search',
    'tool.search.target',
    'tool.search.list_dir',
    'tool.search.list_dir.target',
    'tool.edit',
    'tool.edit.target',
    'tool.create.target',
    'tool.command',
    'tool.command.status',
    'tool.subagent',
    'tool.coordination',
    'tool.mcp',
    'tool.other',
  ];
  for (const key of expectedToolKeys) {
    assert.ok(chatEn[key], `Missing EN key: ${key}`);
    assert.ok(chatTr[key], `Missing TR key: ${key}`);
  }

  const prevLang = useLanguageStore.getState().language;
  useLanguageStore.getState().setLanguage('tr');
  try {
    assert.equal(
      formatToolSummary(
        { id: 't1', name: 'update_steps', summary: 'Updated steps (1/2 done)', status: 'completed', toolKind: 'plan', labelKey: 'tool.plan', labelParams: { done: 1, total: 2 } },
        t,
      ),
      'Adımlar güncellendi (1/2 tamamlandı)',
    );
    assert.equal(
      formatToolSummary(
        { id: 't2', name: 'read_file', summary: 'Read auth.ts', status: 'completed', toolKind: 'read', labelKey: 'tool.read', labelParams: { target: 'auth.ts' } },
        t,
      ),
      'auth.ts dosyasını oku',
    );
    assert.equal(
      formatToolSummary(
        { id: 't3', name: 'write_file', summary: 'Created new.ts', status: 'completed', toolKind: 'edit', labelKey: 'tool.edit', labelParams: { target: 'new.ts', mode: 'create' } },
        t,
      ),
      'new.ts oluşturuldu',
    );
    assert.equal(
      formatToolSummary(
        { id: 't4', name: 'run_command', summary: 'Run command', status: 'completed', toolKind: 'command', labelKey: 'tool.command' },
        t,
      ),
      'Komut çalıştır',
    );
    assert.equal(
      formatToolSummary(
        { id: 't5', name: 'run_command', summary: 'Run custom build check', status: 'completed', toolKind: 'command', labelKey: 'tool.command' },
        t,
      ),
      'Run custom build check',
    );
    assert.equal(
      formatToolSummary(
        { id: 't6', name: 'command_status', summary: 'Check command status', status: 'completed', toolKind: 'command', labelKey: 'tool.command.status' },
        t,
      ),
      'Komut durumunu kontrol et',
    );
    assert.equal(
      formatToolSummary(
        { id: 't6b', name: 'command_status', summary: 'Check command status', status: 'completed', toolKind: 'command', labelKey: 'tool.command' },
        t,
      ),
      'Komut durumunu kontrol et',
    );
    assert.equal(
      formatToolSummary(
        { id: 't7', name: 'list_dir', summary: 'List directory', status: 'completed', toolKind: 'search', labelKey: 'tool.search.list_dir' },
        t,
      ),
      'Dizini listele',
    );
    assert.equal(
      formatToolSummary(
        { id: 't8', name: 'list_dir', summary: 'Listed src/lib', status: 'completed', toolKind: 'search', labelKey: 'tool.search.list_dir.target', labelParams: { target: 'src/lib' } },
        t,
      ),
      'src/lib dizini listelendi',
    );
    assert.equal(
      formatToolSummary(
        { id: 't9', name: 'list_dir', summary: 'List apps/desktop', status: 'completed', toolKind: 'search', labelKey: 'tool.search.list_dir', target: 'apps/desktop' },
        t,
      ),
      'apps/desktop dizini listelendi',
    );
    assert.equal(
      formatToolSummary(
        { id: 't10', name: 'list_dir', summary: 'List packages/domain', status: 'completed', toolKind: 'search', labelKey: 'tool.search', target: 'packages/domain' },
        t,
      ),
      'packages/domain dizini listelendi',
    );
    assert.equal(
      formatToolSummary(
        { id: 't11', name: 'update_steps', summary: 'update_steps', status: 'completed', toolKind: 'plan', labelKey: 'tool.plan.progress', labelParams: { done: 2, total: 3 } },
        t,
      ),
      'Adımlar güncellendi (2/3 tamamlandı)',
    );
  } finally {
    useLanguageStore.getState().setLanguage(prevLang);
  }

  // English fallback via TurnProcessView renderToStaticMarkup
  const enHtml = renderToStaticMarkup(
    createElement(TurnProcessView, {
      steps: [
        {
          id: 'en-step-1',
          tools: [
            { id: 'e1', name: 'update_steps', summary: 'Updated steps (1/2 done)', status: 'completed', toolKind: 'plan', labelKey: 'tool.plan', labelParams: { done: 1, total: 2 } },
            { id: 'e2', name: 'read_file', summary: 'Read auth.ts', status: 'completed', toolKind: 'read', labelKey: 'tool.read', labelParams: { target: 'auth.ts' } },
            { id: 'e3', name: 'run_command', summary: 'Run command', status: 'completed', toolKind: 'command', labelKey: 'tool.command' },
            { id: 'e4', name: 'command_status', summary: 'command_status', status: 'completed', toolKind: 'command', labelKey: 'tool.command.status' },
            { id: 'e5', name: 'list_dir', summary: 'list_dir', status: 'completed', toolKind: 'search', labelKey: 'tool.search.list_dir' },
            { id: 'e6', name: 'list_dir', summary: 'List src/lib', status: 'completed', toolKind: 'search', labelKey: 'tool.search.list_dir', target: 'src/lib' },
          ],
        },
      ],
    }),
  );
  assert.match(enHtml, /Updated steps \(1\/2 done\)/);
  assert.match(enHtml, /Read auth\.ts/);
  assert.match(enHtml, /Run command/);
  assert.match(enHtml, /Check command status/);
  assert.match(enHtml, /List directory/);
  assert.match(enHtml, /Listed src\/lib/);
});

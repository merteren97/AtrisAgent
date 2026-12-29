import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executePlanningMcpTool } from './planning-mcp-tools';
import { PlanningStore } from './planning-store';

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-planning-mcp-tools-'));
  try {
    const workspaceDir = path.join(root, 'ws');
    fs.mkdirSync(workspaceDir, { recursive: true });
    const store = new PlanningStore((id) => (id === 'ws-1' ? { id: 'ws-1', path: workspaceDir } : undefined));
    const created = store.create('ws-1', { id: 'mcp-plan', title: 'MCP Plan', content: '# MCP Plan\n\nInitial body.\n' });
    const planId = created.id;

    // 1. Unknown roles fail closed
    await assert.rejects(
      executePlanningMcpTool({
        store, workspaceId: 'ws-1', planId, role: 'unknown_role', tool: 'plan_read', args: { path: 'plan.md' }, allowWorkspacePlanSwitch: false,
      }),
      /not allowed/i,
    );

    // 2. planning_only rejects workspaceId / planId overrides
    await assert.rejects(
      executePlanningMcpTool({
        store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'plan_read',
        args: { path: 'plan.md', planId: 'other-plan' }, allowWorkspacePlanSwitch: false,
      }),
      /cannot be overridden/i,
    );
    await assert.rejects(
      executePlanningMcpTool({
        store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'plan_read',
        args: { path: 'plan.md', workspaceId: 'ws-2' }, allowWorkspacePlanSwitch: false,
      }),
      /cannot be overridden/i,
    );

    // 3. plan_read + plan_patch (patch, append, replace) + .history/ backup + NUL rejection + 409 conflict
    const read1 = (await executePlanningMcpTool({
      store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'plan_read',
      args: { path: 'plan.md' }, allowWorkspacePlanSwitch: false,
    })) as { path: string; content: string; revision: string };
    assert.equal(read1.path, 'plan.md');
    assert.match(read1.content, /Initial body\./);

    const patched = (await executePlanningMcpTool({
      store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'plan_patch',
      args: { path: 'plan.md', expectedRevision: read1.revision, mode: 'patch', patches: [{ find: 'Initial body.', replace: 'Patched body.' }] },
      allowWorkspacePlanSwitch: false,
    })) as { path: string; revision: string };
    assert.notEqual(patched.revision, read1.revision);

    for (const patches of [[JSON.stringify({ find: 'Patched body.', replace: 'Patched body.' })],
      JSON.stringify([{ find: 'Patched body.', replace: 'Patched body.' }])]) {
      await executePlanningMcpTool({ store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'plan_patch',
        args: { path:'plan.md', expectedRevision:patched.revision, patches }, allowWorkspacePlanSwitch:false });
    }
    await assert.rejects(executePlanningMcpTool({store, workspaceId:'ws-1', planId, role:'researcher', tool:'plan_patch',
      args:{path:'plan.md',expectedRevision:patched.revision,patches:['bad JSON']},allowWorkspacePlanSwitch:false}), /patches\[0\]/);

    // Omitting expectedRevision on an existing document is rejected (strict OCC)
    await assert.rejects(
      executePlanningMcpTool({
        store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'plan_patch',
        args: { path: 'plan.md', mode: 'append', content: 'Should fail without expectedRevision.' },
        allowWorkspacePlanSwitch: false,
      }),
      /expectedRevision is required/i,
    );

    // Stale expectedRevision returns 409
    await assert.rejects(
      executePlanningMcpTool({
        store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'plan_patch',
        args: { path: 'plan.md', expectedRevision: read1.revision, mode: 'append', content: 'More.' },
        allowWorkspacePlanSwitch: false,
      }),
      (err: any) => err?.status === 409,
    );

    // Stale anchors must still produce a revision conflict, not a missing-target failure.
    await assert.rejects(
      executePlanningMcpTool({
        store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'plan_patch',
        args: { path: 'plan.md', expectedRevision: read1.revision, mode: 'patch', patches: [{ find: 'Initial body.', replace: 'Stale.' }] },
        allowWorkspacePlanSwitch: false,
      }),
      (err: any) => err?.status === 409 && err.code === 'REVISION_CONFLICT' && /plan_read/.test(err.message),
    );

    // NUL byte rejected
    await assert.rejects(
      executePlanningMcpTool({
        store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'plan_patch',
        args: { path: 'research/bad.md', expectedRevision: null, mode: 'replace', content: 'abc\0def' },
        allowWorkspacePlanSwitch: false,
      }),
      /NUL|UTF-8/i,
    );

    // 4. board_read + board_edit + plan_history_list + plan_repair
    const boardRead1 = (await executePlanningMcpTool({
      store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'board_read',
      args: {}, allowWorkspacePlanSwitch: false,
    })) as { revision: string | null };

    const boardEdited = (await executePlanningMcpTool({
      store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'board_edit',
      args: {
        expectedRevision: boardRead1.revision,
        edits: [
          { op: 'add_section', section: { id: 'sec-1', title: 'Phase 1', kind: 'section', body: 'Hello', items: [{ id: 'item-1', title: 'Task A', status: 'idea', body: 'Details' }] } },
        ],
      },
      allowWorkspacePlanSwitch: false,
    })) as { revision: string };
    assert(boardEdited.revision);

    // Omitting expectedRevision on an existing board is rejected (strict OCC)
    await assert.rejects(
      executePlanningMcpTool({
        store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'board_edit',
        args: {
          edits: [{ op: 'update', target: 'item', id: 'item-1', changes: { status: 'done' } }],
        },
        allowWorkspacePlanSwitch: false,
      }),
      /expectedRevision is required/i,
    );

    const boardFocus = (await executePlanningMcpTool({
      store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'board_read',
      args: { focusQuery: 'Task A' }, allowWorkspacePlanSwitch: false,
    })) as { mode: string; index: Array<{ id: string }> };
    assert.equal(boardFocus.mode, 'edits');
    assert(boardFocus.index.some((entry) => entry.id === 'item-1'));

    const history = (await executePlanningMcpTool({
      store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'plan_history_list',
      args: {}, allowWorkspacePlanSwitch: false,
    })) as { entries: Array<{ id: string }> };
    assert(history.entries.length >= 1);

    // Corrupt a board content file with a NUL byte and verify plan_repair(sanitize) repairs it
    const boardJson = JSON.parse(fs.readFileSync(path.join(workspaceDir, '.atris-plans', `mcp-plan--${planId}`, 'board', 'board.json'), 'utf8'));
    fs.writeFileSync(path.join(workspaceDir, '.atris-plans', `mcp-plan--${planId}`, boardJson.sections[0].bodyPath), Buffer.from('corrupt\0body'));

    const repaired = (await executePlanningMcpTool({
      store, workspaceId: 'ws-1', planId, role: 'researcher', tool: 'plan_repair',
      args: { mode: 'sanitize' }, allowWorkspacePlanSwitch: false,
    })) as { repaired: boolean };
    assert.equal(repaired.repaired, true);

    // 5. workspace_planning allows args.planId but blocks args.workspaceId
    const secondPlan = store.create('ws-1', { id: 'second-plan', title: 'Second Plan', content: '# Second\n' });
    const readSecond = (await executePlanningMcpTool({
      store, workspaceId: 'ws-1', role: 'builder', tool: 'plan_read',
      args: { path: 'plan.md', planId: secondPlan.id }, allowWorkspacePlanSwitch: true,
    })) as { content: string };
    assert.match(readSecond.content, /# Second/);

    await assert.rejects(
      executePlanningMcpTool({
        store, workspaceId: 'ws-1', role: 'builder', tool: 'plan_read',
        args: { path: 'plan.md', planId: secondPlan.id, workspaceId: 'ws-other' }, allowWorkspacePlanSwitch: true,
      }),
      /cannot be overridden/i,
    );

    // 6. Auto-enrich meta.usage on timeline board_edit when usageHint is provided (without overriding explicit usage)
    const boardBeforeUsage = (await executePlanningMcpTool({
      store, workspaceId: 'ws-1', planId, role: 'builder', tool: 'board_read',
      args: {}, allowWorkspacePlanSwitch: false,
    })) as { revision: string | null };

    const withTimeline = (await executePlanningMcpTool({
      store, workspaceId: 'ws-1', planId, role: 'builder', tool: 'board_edit',
      args: {
        expectedRevision: boardBeforeUsage.revision,
        edits: [
          { op: 'update', target: 'board', changes: { versionLabel: 'v3.0-mcp' } },
          { op: 'add_section', section: { id: 'tl-sec', title: 'Activity', kind: 'timeline' } },
          { op: 'add_item', sectionId: 'tl-sec', item: { id: 'tl-auto', title: 'Auto usage entry' } },
          {
            op: 'add_item',
            sectionId: 'tl-sec',
            item: { id: 'tl-explicit', title: 'Explicit usage entry', meta: { durationMs: 777, usage: { totalTokens: 99, costUsd: 0.01 } } },
          },
          { op: 'add_section', section: { id: 'rules-sec', title: 'Rules', kind: 'rules' } },
          { op: 'add_item', sectionId: 'rules-sec', item: { id: 'rule-auto', title: 'No auto usage on rules', meta: { severity: 'must' } } },
        ],
      },
      allowWorkspacePlanSwitch: false,
      resolveUsageHint: () => ({ inputTokens: 200, outputTokens: 100, totalTokens: 300, costUsd: 0.05, model: 'test-model' }),
      resolveDurationHintMs: () => 4321,
    })) as { revision: string };

    const afterUsage = store.readBoard('ws-1', planId)!;
    assert.equal(afterUsage.board.versionLabel, 'v3.0-mcp');
    const tlSection = afterUsage.board.sections.find((s) => s.id === 'tl-sec')!;
    assert.deepEqual(
      tlSection.items?.find((i) => i.id === 'tl-auto')?.meta?.usage,
      { inputTokens: 200, outputTokens: 100, totalTokens: 300, costUsd: 0.05, model: 'test-model' },
    );
    assert.equal(tlSection.items?.find((i) => i.id === 'tl-auto')?.meta?.durationMs, 4321);
    assert.deepEqual(
      tlSection.items?.find((i) => i.id === 'tl-explicit')?.meta?.usage,
      { totalTokens: 99, costUsd: 0.01 },
    );
    assert.equal(tlSection.items?.find((i) => i.id === 'tl-explicit')?.meta?.durationMs, 777);
    const rulesSection = afterUsage.board.sections.find((s) => s.id === 'rules-sec')!;
    assert.equal(rulesSection.items?.find((i) => i.id === 'rule-auto')?.meta?.usage, undefined);
    assert.equal(rulesSection.items?.find((i) => i.id === 'rule-auto')?.meta?.durationMs, undefined);

    // Updating a timeline item without usage merges usageHint while preserving existing meta fields
    await executePlanningMcpTool({
      store, workspaceId: 'ws-1', planId, role: 'builder', tool: 'board_edit',
      args: {
        expectedRevision: withTimeline.revision,
        edits: [
          { op: 'add_item', sectionId: 'tl-sec', item: { id: 'tl-update', title: 'To update', meta: { tags: ['sync'] } } },
        ],
      },
      allowWorkspacePlanSwitch: false,
    });
    const preUpdateRev = store.readBoard('ws-1', planId)!.revision;
    await executePlanningMcpTool({
      store, workspaceId: 'ws-1', planId, role: 'builder', tool: 'board_edit',
      args: {
        expectedRevision: preUpdateRev,
        edits: [
          { op: 'update', target: 'item', id: 'tl-update', changes: { title: 'Updated title', meta: { tags: ['sync', 'done'] } } },
        ],
      },
      allowWorkspacePlanSwitch: false,
      usageHint: { totalTokens: 500, costUsd: 0.08 },
      durationHintMs: 9000,
    });
    const updatedItem = store.readBoard('ws-1', planId)!.board.sections.find((s) => s.id === 'tl-sec')!.items!.find((i) => i.id === 'tl-update')!;
    assert.deepEqual(updatedItem.meta?.tags, ['sync', 'done']);
    assert.deepEqual(updatedItem.meta?.usage, { totalTokens: 500, costUsd: 0.08 });
    assert.equal(updatedItem.meta?.durationMs, 9000);

    console.log('Planning MCP tools unit tests passed.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

void run();

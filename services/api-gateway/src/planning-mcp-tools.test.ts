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

    console.log('Planning MCP tools unit tests passed.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

void run();

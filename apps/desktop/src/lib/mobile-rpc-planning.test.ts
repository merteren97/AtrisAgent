import assert from 'node:assert/strict';
import { utf8ByteLength } from '@atris-agent-code/remote';
import {
  handlePlanningMobileRpc,
  PLANNING_MUTATING_METHODS,
  summarizeWorkspacePlans,
  type GatewayPlanningBoard,
  type PlanningRpcDeps,
} from './mobile-rpc-planning';

function required(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 200) {
    throw new Error('Invalid identifier');
  }
  return value;
}

function makeBoard(overrides?: Partial<GatewayPlanningBoard>): GatewayPlanningBoard {
  return {
    schemaVersion: 1,
    planId: 'plan-1',
    updatedAt: '2026-12-01T10:00:00.000Z',
    sections: [
      {
        id: 'sec-1',
        title: 'Architecture',
        kind: 'checklist',
        status: 'in-progress',
        body: 'Top-level architecture notes',
        items: [
          {
            id: 'item-1',
            title: 'Define RPC contract',
            status: 'done',
            body: 'Short item body',
            media: [{ path: 'assets/diagram.png', alt: 'Diagram' }],
          },
          {
            id: 'item-2',
            title: 'Implement mobile client',
            status: 'in-progress',
            body: 'Pending work',
          },
        ],
        children: [
          {
            id: 'sec-1-1',
            title: 'Sub-section',
            kind: 'note',
            status: 'idea',
            items: [{ id: 'item-3', title: 'Blocked task', status: 'blocked' }],
          },
        ],
      },
    ],
    ...overrides,
  };
}

async function main() {
  assert.deepEqual(
    [...PLANNING_MUTATING_METHODS],
    ['planBoardUpdate', 'planChatSend', 'planChatApply', 'planChatStop', 'planHandoff'],
  );

  // 1. summarizeWorkspacePlans: shared guard, active filter, graceful board failure
  {
    assert.deepEqual(
      await summarizeWorkspacePlans('shared:ws-1', async () => {
        throw new Error('Should not be called');
      }),
      [],
    );

    const summaries = await summarizeWorkspacePlans('ws-1', (async (path: string) => {
      if (path === '/workspaces/ws-1/plans') {
        return [
          { id: 'plan-1', workspaceId: 'ws-1', title: 'Plan A', status: 'ready', updatedAt: '2026-12-01', pinned: true, archivedAt: null },
          { id: 'plan-2', workspaceId: 'ws-1', title: 'Plan B', status: 'draft', updatedAt: '2026-12-01', pinned: false, archivedAt: null },
          { id: 'plan-old', workspaceId: 'ws-1', title: 'Archived', status: 'draft', updatedAt: '2026-12-01', pinned: false, archivedAt: '2026-11-01' },
        ];
      }
      if (path === '/workspaces/ws-1/plans/plan-1/board') {
        return { board: makeBoard(), revision: 'rev-1' };
      }
      if (path === '/workspaces/ws-1/plans/plan-2/board') {
        throw new Error('Board missing');
      }
      throw new Error(`Unexpected path: ${path}`);
    }) as <T>(path: string, init?: RequestInit) => Promise<T>);

    assert.equal(summaries?.length, 2);
    assert.deepEqual(summaries?.[0], {
      id: 'plan-1',
      title: 'Plan A',
      status: 'ready',
      updatedAt: '2026-12-01',
      pinned: true,
      boardSummary: { totalItems: 3, doneItems: 1, inProgressItems: 1, blockedItems: 1 },
    });
    assert.deepEqual(summaries?.[1], {
      id: 'plan-2',
      title: 'Plan B',
      status: 'draft',
      updatedAt: '2026-12-01',
      pinned: false,
    });
  }

  // 2. planBoard: huge board > 350KB automatic body summarization + planUpdatedSinceLastRun
  {
    const hugeBody = 'X'.repeat(60_000);
    const hugeBoard = makeBoard({
      sections: Array.from({ length: 8 }, (_, idx) => ({
        id: `sec-${idx}`,
        title: `Section ${idx}`,
        kind: 'section' as const,
        status: 'in-progress' as const,
        body: hugeBody,
        items: [
          {
            id: `item-${idx}-1`,
            title: `Item ${idx}`,
            status: 'idea' as const,
            body: hugeBody,
            media: [{ path: `assets/img-${idx}.png` }],
          },
        ],
      })),
    });

    const deps: PlanningRpcDeps = {
      required,
      apiRequest: async (path) => {
        if (path === '/workspaces/ws-1/plans') {
          return [{ id: 'plan-1', workspaceId: 'ws-1', title: 'Huge Plan', status: 'ready', updatedAt: '2026-12-01', pinned: false, archivedAt: null }] as any;
        }
        if (path === '/workspaces/ws-1/plans/plan-1/board') {
          return { board: hugeBoard, revision: 'rev-2' } as any;
        }
        if (path === '/workspaces/ws-1/plans/plan-1/outline') {
          return { sourceDocument: 'plan.md', revision: 'doc-2', sections: [] } as any;
        }
        if (path === '/workspaces/ws-1/plans/plan-1/executions') {
          return { executions: [{ executionId: 'exec-1', target: 'manual', targetId: 'conv-1', createdAt: '2026-12-01', boardRevision: 'rev-1', planRevision: 'doc-1' }] } as any;
        }
        if (path === '/workspaces/ws-1/plans/plan-1/files') {
          return [{ path: 'plan.md', byteSize: 100, mimeType: 'text/markdown' }] as any;
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    };

    await assert.rejects(
      handlePlanningMobileRpc('planBoard', { workspaceId: 'shared:ws-1', planId: 'plan-1' }, deps),
      /Shared workspace/,
    );

    const res = await handlePlanningMobileRpc('planBoard', { workspaceId: 'ws-1', planId: 'plan-1' }, deps);
    assert.equal(res.handled, true);
    if (!res.handled) throw new Error('Expected handled');
    const payload = res.result as any;
    assert.equal(payload.truncated, true);
    assert.equal(payload.planUpdatedSinceLastRun, true);
    assert.equal(payload.board.sections.length, 8);
    assert.equal(payload.board.sections[7].items[0].id, 'item-7-1');
    assert.equal(payload.board.sections[7].items[0].media[0].path, 'assets/img-7.png');
    assert.ok(utf8ByteLength(JSON.stringify(payload)) <= 350_000, 'planBoard must fit within 350KB');
  }

  // 3. planBoardSection: returns full untruncated section
  {
    const fullBody = 'Detailed section body '.repeat(500);
    const board = makeBoard();
    board.sections[0].items![0].body = fullBody;
    const deps: PlanningRpcDeps = {
      required,
      apiRequest: async (path) => {
        if (path === '/workspaces/ws-1/plans') return [{ id: 'plan-1', archivedAt: null }] as any;
        if (path === '/workspaces/ws-1/plans/plan-1/board') return { board, revision: 'rev-1' } as any;
        throw new Error(`Unexpected path: ${path}`);
      },
    };
    const res = await handlePlanningMobileRpc('planBoardSection', { workspaceId: 'ws-1', planId: 'plan-1', sectionId: 'sec-1' }, deps);
    assert.equal(res.handled, true);
    if (!res.handled) throw new Error('Expected handled');
    const payload = res.result as any;
    assert.equal(payload.truncated, false);
    assert.equal(payload.section.items[0].body, fullBody);
  }

  // 4. planDocument: pagination & path traversal rejection
  {
    const content = 'A'.repeat(200_000);
    const deps: PlanningRpcDeps = {
      required,
      apiRequest: async (path) => {
        if (path === '/workspaces/ws-1/plans') return [{ id: 'plan-1', archivedAt: null }] as any;
        if (path.startsWith('/workspaces/ws-1/plans/plan-1/document?path=')) {
          return { path: 'plan.md', content, revision: 'doc-1' } as any;
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    };

    await assert.rejects(
      handlePlanningMobileRpc('planDocument', { workspaceId: 'ws-1', planId: 'plan-1', path: '../secret' }, deps),
      /Invalid path/,
    );
    await assert.rejects(
      handlePlanningMobileRpc('planDocument', { workspaceId: 'ws-1', planId: 'plan-1', path: 'research/../../secret.md' }, deps),
      /Invalid path/,
    );
    await assert.rejects(
      handlePlanningMobileRpc('planDocument', { workspaceId: 'ws-1', planId: 'plan-1', path: '/etc/passwd' }, deps),
      /Invalid path/,
    );
    await assert.rejects(
      handlePlanningMobileRpc('planDocument', { workspaceId: 'ws-1', planId: 'plan-1', path: 'notes.md' }, deps),
      /plan\.md or under research\//,
    );

    const page1 = await handlePlanningMobileRpc('planDocument', { workspaceId: 'ws-1', planId: 'plan-1', offset: 0, limit: 150_000 }, deps);
    assert.equal(page1.handled, true);
    if (!page1.handled) throw new Error('Expected handled');
    assert.equal((page1.result as any).content.length, 150_000);
    assert.equal((page1.result as any).hasMore, true);
    assert.equal((page1.result as any).truncated, true);
    assert.equal((page1.result as any).totalLength, 200_000);

    const page2 = await handlePlanningMobileRpc('planDocument', { workspaceId: 'ws-1', planId: 'plan-1', offset: 150_000, limit: 150_000 }, deps);
    assert.equal(page2.handled, true);
    if (!page2.handled) throw new Error('Expected handled');
    assert.equal((page2.result as any).content.length, 50_000);
    assert.equal((page2.result as any).hasMore, false);
    assert.equal((page2.result as any).truncated, false);
  }

  // 5. planBoardUpdate: status toggle, validation, expectedRevision, 409 conflict
  {
    let boardState = makeBoard();
    let putCalled = false;
    let simulateConflict = false;
    const deps: PlanningRpcDeps = {
      required,
      apiRequest: async (path, init) => {
        if (path === '/workspaces/ws-1/plans') return [{ id: 'plan-1', archivedAt: null }] as any;
        if (path === '/workspaces/ws-1/plans/plan-1/board' && (!init || init.method !== 'PUT')) {
          return { board: boardState, revision: 'rev-1' } as any;
        }
        if (path === '/workspaces/ws-1/plans/plan-1/board' && init?.method === 'PUT') {
          if (simulateConflict) {
            throw Object.assign(new Error('Board changed on disk.'), { status: 409 });
          }
          putCalled = true;
          const body = JSON.parse(String(init.body));
          assert.equal(body.expectedRevision, 'rev-1');
          boardState = body.board;
          return { board: boardState, revision: 'rev-2' } as any;
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    };

    await assert.rejects(
      handlePlanningMobileRpc('planBoardUpdate', { workspaceId: 'ws-1', planId: 'plan-1', expectedRevision: '', op: { type: 'setItemStatus', sectionId: 'sec-1', itemId: 'item-2', status: 'done' } }, deps),
      /expectedRevision is required/,
    );
    await assert.rejects(
      handlePlanningMobileRpc('planBoardUpdate', { workspaceId: 'ws-1', planId: 'plan-1', expectedRevision: 'rev-1', op: { type: 'setItemStatus', sectionId: 'sec-1', itemId: 'item-2', status: 'bogus' } }, deps),
      /Invalid board status/,
    );

    const updated = await handlePlanningMobileRpc('planBoardUpdate', {
      workspaceId: 'ws-1',
      planId: 'plan-1',
      expectedRevision: 'rev-1',
      op: { type: 'setItemStatus', sectionId: 'sec-1', itemId: 'item-2', status: 'done' },
    }, deps);
    assert.equal(putCalled, true);
    assert.equal(updated.handled, true);
    if (!updated.handled) throw new Error('Expected handled');
    assert.equal((updated.result as any).board.sections[0].items[1].status, 'done');

    simulateConflict = true;
    await assert.rejects(
      handlePlanningMobileRpc('planBoardUpdate', {
        workspaceId: 'ws-1',
        planId: 'plan-1',
        expectedRevision: 'rev-1',
        op: { type: 'setSectionStatus', sectionId: 'sec-1', status: 'review' },
      }, deps),
      /Board changed on desktop\. Refresh to load latest revision\./,
    );
  }

  // 6. planMedia: non-image rejected, >150KB returns tooLarge, <=150KB returns dataUrl
  {
    let grantCalls = 0;
    const deps: PlanningRpcDeps = {
      required,
      apiRequest: async (path, init) => {
        if (path === '/workspaces/ws-1/plans') return [{ id: 'plan-1', archivedAt: null }] as any;
        if (path === '/workspaces/ws-1/plans/plan-1/files') {
          return [
            { path: 'assets/doc.pdf', byteSize: 1024, mimeType: 'application/pdf' },
            { path: 'assets/huge.png', byteSize: 200_000, mimeType: 'image/png' },
            { path: 'assets/small.png', byteSize: 4, mimeType: 'image/png' },
          ] as any;
        }
        if (path === '/workspaces/ws-1/plans/plan-1/media-grant' && init?.method === 'POST') {
          grantCalls++;
          return { url: '/api/workspaces/ws-1/plans/plan-1/content?path=assets%2Fsmall.png&grant=tok', expiresAt: '2026-12-01T12:00:00Z' } as any;
        }
        throw new Error(`Unexpected path: ${path}`);
      },
      fetchBinary: async () => ({
        bytes: new Uint8Array([137, 80, 78, 71]),
        mimeType: 'image/png',
      }),
    };

    await assert.rejects(
      handlePlanningMobileRpc('planMedia', { workspaceId: 'ws-1', planId: 'plan-1', path: 'assets/doc.pdf' }, deps),
      /Only image media files/,
    );

    const tooLarge = await handlePlanningMobileRpc('planMedia', { workspaceId: 'ws-1', planId: 'plan-1', path: 'assets/huge.png' }, deps);
    assert.equal(tooLarge.handled, true);
    if (!tooLarge.handled) throw new Error('Expected handled');
    assert.deepEqual(tooLarge.result, {
      path: 'assets/huge.png',
      mimeType: 'image/png',
      byteSize: 200_000,
      tooLarge: true,
    });
    assert.equal(grantCalls, 0);

    const small = await handlePlanningMobileRpc('planMedia', { workspaceId: 'ws-1', planId: 'plan-1', path: 'assets/small.png' }, deps);
    assert.equal(small.handled, true);
    if (!small.handled) throw new Error('Expected handled');
    assert.equal(grantCalls, 1);
    assert.equal((small.result as any).dataUrl, 'data:image/png;base64,iVBORw==');
  }

  // 7. planChatState: strips atris-plan-update fence while keeping proposals
  {
    const deps: PlanningRpcDeps = {
      required,
      apiRequest: async (path) => {
        if (path === '/workspaces/ws-1/plans') return [{ id: 'plan-1', archivedAt: null }] as any;
        if (path === '/planning/ws-1/plans/plan-1/chat') {
          return {
            status: 'idle',
            turnId: null,
            revision: 3,
            messages: [
              {
                id: 'm1',
                role: 'assistant',
                content: 'Here is the updated plan.\n```atris-plan-update\n{"path":"plan.md","content":"# New"}\n```\nLet me know what you think.',
                turnId: 't1',
                createdAt: '2026-12-01',
              },
            ],
            proposals: [{ id: 'prop-1', turnId: 't1', path: 'plan.md', content: '# New', baseRevision: '1', status: 'pending' }],
            approvals: [],
            questions: [],
            queue: [],
          } as any;
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    };

    const res = await handlePlanningMobileRpc('planChatState', { workspaceId: 'ws-1', planId: 'plan-1' }, deps);
    assert.equal(res.handled, true);
    if (!res.handled) throw new Error('Expected handled');
    const state = res.result as any;
    assert.equal(state.messages[0].content, 'Here is the updated plan.\nLet me know what you think.');
    assert.equal(state.proposals.length, 1);
    assert.equal(state.proposals[0].id, 'prop-1');
  }

  // 8. planHandoff: proxies POST .../handoff
  {
    let receivedBody: any;
    const deps: PlanningRpcDeps = {
      required,
      apiRequest: async (path, init) => {
        if (path === '/workspaces/ws-1/plans') return [{ id: 'plan-1', archivedAt: null }] as any;
        if (path === '/workspaces/ws-1/plans/plan-1/handoff' && init?.method === 'POST') {
          receivedBody = JSON.parse(String(init.body));
          return { id: receivedBody.id, target: 'orchestrator', status: 'queued', missionId: 'mission-1' } as any;
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    };

    const res = await handlePlanningMobileRpc('planHandoff', {
      workspaceId: 'ws-1',
      planId: 'plan-1',
      target: 'orchestrator',
      catalogId: 'cat-1',
      reasoning: 'high',
      idempotencyKey: 'idem-123',
    }, deps);
    assert.equal(res.handled, true);
    if (!res.handled) throw new Error('Expected handled');
    assert.deepEqual(receivedBody, {
      id: 'idem-123',
      target: 'orchestrator',
      catalogId: 'cat-1',
      reasoning: 'high',
    });
    assert.equal((res.result as any).missionId, 'mission-1');
  }

  // 9. Unhandled method returns { handled: false }
  {
    const res = await handlePlanningMobileRpc('workspaces', {}, { required, apiRequest: async () => ({}) as any });
    assert.deepEqual(res, { handled: false });
  }

  console.log('mobile-rpc-planning tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

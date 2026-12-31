import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { executeMcpBatch, MAX_BATCH_STEPS } from './mcp-batch-runner';
import { installManualCoordinationCallRoute, manualCoordination } from './manual-coordination';

async function postCall(baseUrl: string, token: string, tool: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`${baseUrl}/api/internal/manual-coordination/call`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ tool, arguments: args }),
  });
  const body = (await res.json()) as { result?: unknown; error?: string };
  return { status: res.status, body };
}

async function run() {
  // 1. Sequential $steps.<id>.<path> piping (typed + embedded interpolation)
  const seq = await executeMcpBatch(
    {
      steps: [
        { id: 'list', tool: 'plan_list', omitResult: true },
        {
          id: 'read',
          tool: 'plan_read',
          arguments: {
            planId: '$steps.list.plans.0.planId',
            path: 'research/{{$steps.list.plans.0.slug}}.md',
            meta: '$steps.list.attachment',
          },
          select: ['planId', 'nested.revision'],
        },
      ],
    },
    async (tool, args) => {
      if (tool === 'plan_list') {
        return {
          plans: [{ planId: 'plan-abc', slug: 'auth-flow' }],
          attachment: { sha256: 'deadbeef', bytes: 42 },
        };
      }
      assert.equal(tool, 'plan_read');
      assert.equal(args.planId, 'plan-abc');
      assert.equal(args.path, 'research/auth-flow.md');
      assert.deepEqual(args.meta, { sha256: 'deadbeef', bytes: 42 });
      return { planId: args.planId, hugeBody: 'x'.repeat(500), nested: { revision: 'rev-7', extra: true } };
    },
  );
  assert.equal(seq.ok, true);
  assert.equal(seq.executed, 2);
  assert.equal(seq.succeeded, 2);
  assert.equal(seq.failed, 0);
  // First step omitted for LLM, yet downstream step read its full output
  assert.deepEqual(seq.results[0], { id: 'list', tool: 'plan_list', ok: true, omitted: true });
  // Second step projected via select
  assert.deepEqual(seq.results[1], {
    id: 'read',
    tool: 'plan_read',
    ok: true,
    result: { planId: 'plan-abc', nested: { revision: 'rev-7' } },
  });

  // 2. parallel: true executes concurrently and rejects $steps references
  const order: string[] = [];
  const par = await executeMcpBatch(
    {
      parallel: true,
      steps: [
        { id: 'p1', tool: 't1' },
        { id: 'p2', tool: 't2' },
      ],
    },
    async (tool) => {
      order.push(`start:${tool}`);
      await new Promise((r) => setTimeout(r, tool === 't1' ? 25 : 5));
      order.push(`end:${tool}`);
      return { tool };
    },
  );
  assert.equal(par.ok, true);
  assert.equal(par.succeeded, 2);
  assert.deepEqual(order.slice(0, 2), ['start:t1', 'start:t2']);

  await assert.rejects(
    () =>
      executeMcpBatch(
        { parallel: true, steps: [{ id: 'a', tool: 't1' }, { id: 'b', tool: 't2', arguments: { x: '$steps.a.v' } }] },
        async () => ({}),
      ),
    /parallel/i,
  );

  // 3. onError: 'stop' vs 'continue'
  const stopped = await executeMcpBatch(
    {
      steps: [
        { id: 's1', tool: 'ok1' },
        { id: 's2', tool: 'fail' },
        { id: 's3', tool: 'never' },
      ],
    },
    async (tool) => {
      if (tool === 'fail') throw new Error('boom');
      return { tool };
    },
  );
  assert.equal(stopped.ok, false);
  assert.equal(stopped.executed, 2);
  assert.equal(stopped.succeeded, 1);
  assert.equal(stopped.failed, 1);
  assert.equal(stopped.results[1].error, 'boom');

  const continued = await executeMcpBatch(
    {
      steps: [
        { id: 's1', tool: 'fail', onError: 'continue' },
        { id: 's2', tool: 'ok2' },
      ],
    },
    async (tool) => {
      if (tool === 'fail') throw new Error('soft fail');
      return { tool };
    },
  );
  assert.equal(continued.ok, false);
  assert.equal(continued.executed, 2);
  assert.equal(continued.succeeded, 1);
  assert.equal(continued.failed, 1);
  assert.equal(continued.results[1].ok, true);

  // 4. Reject forbidden tools, > MAX_BATCH_STEPS, and prototype pollution
  for (const forbidden of ['atris_batch', 'atris_tool_call', 'heartbeat', 'integration_list', 'integration_call']) {
    await assert.rejects(
      () => executeMcpBatch({ steps: [{ tool: forbidden }] }, async () => ({})),
      /not allowed/i,
    );
  }
  await assert.rejects(
    () =>
      executeMcpBatch(
        { steps: Array.from({ length: MAX_BATCH_STEPS + 1 }, () => ({ tool: 'x' })) },
        async () => ({}),
      ),
    new RegExp(`at most ${MAX_BATCH_STEPS}`),
  );
  const protoResult = await executeMcpBatch(
    {
      steps: [
        { id: 's1', tool: 't1' },
        { id: 's2', tool: 't2', arguments: { bad: '$steps.s1.__proto__.polluted' } },
      ],
    },
    async () => ({ ok: true }),
  );
  assert.equal(protoResult.ok, false);
  assert.match(String(protoResult.results[1].error), /Forbidden path segment/);
  await assert.rejects(
    () => executeMcpBatch({ steps: [{ tool: 't1', select: ['constructor'] }] }, async () => ({})),
    /Forbidden path segment/,
  );

  // 5. Integration through installManualCoordinationCallRoute: readOnly, rate limit, atris_tools_find, atris_tool_call
  const app = express();
  installManualCoordinationCallRoute(app, express.json({ limit: '256kb' }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  manualCoordination.configure({ endpoint: baseUrl, script: 'bridge.mjs' });
  manualCoordination.setPlanningStore({} as any, () => 'ws-test');
  const roGrant = manualCoordination.issue({
    id: 'ro-agent',
    cwd: process.cwd(),
    name: 'RO',
    runtimeType: 'codex',
    workspaceId: 'ws-test',
    planId: 'plan-ro',
    maxAccessMode: 'read-only',
  });

  try {
    // readOnly planning guard enforced inside atris_batch
    const roBatch = await postCall(baseUrl, roGrant.token, 'atris_batch', {
      steps: [
        {
          id: 'edit',
          tool: 'board_edit',
          arguments: { expectedRevision: null, edits: [] },
        },
      ],
    });
    assert.equal(roBatch.status, 200);
    const roPayload = roBatch.body.result as { ok: boolean; results: Array<{ ok: boolean; error?: string }> };
    assert.equal(roPayload.ok, false);
    assert.match(String(roPayload.results[0].error), /Read-only planning turn/);

    // atris_tools_find returns detailedDocs for board_edit
    const found = await postCall(baseUrl, roGrant.token, 'atris_tools_find', { name: 'board_edit' });
    assert.equal(found.status, 200);
    const foundPayload = found.body.result as { found: boolean; tool: { name: string; detailedDocs?: string; inputSchema?: unknown } };
    assert.equal(foundPayload.found, true);
    assert.equal(foundPayload.tool.name, 'board_edit');
    assert.match(String(foundPayload.tool.detailedDocs), /commitRef/i);
    assert.match(String(foundPayload.tool.detailedDocs), /meta/i);
    assert.ok(foundPayload.tool.inputSchema);

    // atris_tool_call dispatches allowed tool and rejects recursion
    const joined = await postCall(baseUrl, roGrant.token, 'atris_tool_call', {
      name: 'workspace_join',
      arguments: { summary: 'batch tester' },
    });
    assert.equal(joined.status, 200);
    assert.deepEqual(joined.body.result, { agentId: 'ro-agent' });

    const recursive = await postCall(baseUrl, roGrant.token, 'atris_tool_call', {
      name: 'atris_batch',
      arguments: { steps: [] },
    });
    assert.equal(recursive.status, 400);

    // Rate limit (240 requests per 60s window) is enforced per step inside atris_batch
    const rlGrant = manualCoordination.issue({
      id: 'rl-agent',
      cwd: process.cwd(),
      name: 'RL',
      runtimeType: 'codex',
    });
    // Consume 235 calls via atris_batch of 10 -> should hit 429 on step 6
    let hitRateLimit = false;
    for (let i = 0; i < 26; i++) {
      const batchRes = await postCall(baseUrl, rlGrant.token, 'atris_batch', {
        steps: Array.from({ length: 10 }, () => ({ tool: 'workspace_get_state' })),
      });
      const resData = batchRes.body.result as { ok: boolean; results: Array<{ ok: boolean; error?: string }> };
      if (!resData.ok && resData.results.some((r) => /rate limit/i.test(String(r.error)))) {
        hitRateLimit = true;
        break;
      }
    }
    assert.equal(hitRateLimit, true, 'Expected rate limit enforcement inside atris_batch');
    manualCoordination.revoke('rl-agent');
  } finally {
    manualCoordination.revoke('ro-agent');
    manualCoordination.setPlanningStore(undefined, undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log('MCP batch runner tests passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

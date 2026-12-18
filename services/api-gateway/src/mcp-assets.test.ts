import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { actionTools } from './external-mcp-actions';
import { assetTools, createAssetRunner } from './mcp-assets';
import type { Link } from './mcp-links';
import { PlanningStore } from './planning-store';

// Valid 1x1 transparent PNG
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

function makeFixture(nowRef = { value: 1_000_000 }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-mcp-assets-'));
  const workspaceDir = path.join(root, 'ws');
  fs.mkdirSync(workspaceDir, { recursive: true });

  const store = new PlanningStore((id) => (id === 'ws-1' ? { id: 'ws-1', path: workspaceDir } : undefined));
  store.create('ws-1', { id: 'plan-1', title: 'Asset Test Plan', content: '# Plan\n\nInitial content.\n' });

  const makeLink = (overrides: Partial<Link> = {}): Link => ({
    id: 'chat-a',
    workspaceId: 'ws-1',
    rootId: 'chat-a',
    title: 'Planning Chat',
    mode: 'local',
    kind: 'planning',
    access: 'edit',
    planId: 'plan-1',
    cwd: workspaceDir,
    ...overrides,
  });

  const runner = createAssetRunner(store, {
    now: () => nowRef.value,
    uploadTtlMs: 5_000,
    maxUploadBytes: 256,
    maxChatPendingBytes: 300,
    maxGlobalPendingBytes: 400,
    maxPendingUploadsPerChat: 2,
  });

  return {
    root,
    store,
    makeLink,
    runner,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('assetTools matches actionTools schema shape', () => {
  assert.equal(assetTools.length, 4);
  assert.deepEqual(
    assetTools.map((t) => t.name),
    ['asset_import', 'asset_list', 'asset_read', 'plan_validate'],
  );

  const actionKeys = Object.keys(actionTools[0]!).sort();
  const actionSchemaKeys = Object.keys(actionTools[0]!.inputSchema).sort();

  for (const tool of assetTools) {
    assert.deepEqual(Object.keys(tool).sort(), actionKeys);
    assert.deepEqual(Object.keys(tool.inputSchema).sort(), actionSchemaKeys);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(Array.isArray(tool.inputSchema.required));
  }
});

test('runner requires link.planId and respects AbortSignal', async () => {
  const fx = makeFixture();
  try {
    const linkNoPlan = fx.makeLink({ planId: undefined });
    await assert.rejects(
      () => fx.runner(linkNoPlan, 'asset_list', {}, new AbortController().signal),
      /Plan ID is required/,
    );

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      () => fx.runner(fx.makeLink(), 'asset_list', {}, aborted.signal),
      /aborted/i,
    );
  } finally {
    fx.cleanup();
  }
});

test('asset_import supports single-chunk and multi-chunk base64 uploads and asset_list / asset_read', async () => {
  const fx = makeFixture();
  try {
    const link = fx.makeLink();
    const signal = new AbortController().signal;

    // Single-chunk PNG upload
    const single = (await fx.runner(
      link,
      'asset_import',
      { filename: 'pixel.png', mimeType: 'image/png', data: PNG_BYTES.toString('base64') },
      signal,
    )) as { status: string; file: { path: string; byteSize: number; mimeType: string } };
    assert.equal(single.status, 'completed');
    assert.equal(single.file.path, 'assets/pixel.png');
    assert.equal(single.file.byteSize, PNG_BYTES.length);
    assert.equal(single.file.mimeType, 'image/png');

    // Multi-chunk text upload (3 chunks)
    const fullText = 'Hello chunked world! '.repeat(5); // 105 bytes
    const buf = Buffer.from(fullText, 'utf8');
    const c0 = buf.subarray(0, 35).toString('base64');
    const c1 = buf.subarray(35, 70).toString('base64');
    const c2 = buf.subarray(70).toString('base64');

    const r0 = (await fx.runner(
      link,
      'asset_import',
      { filename: 'notes.txt', mimeType: 'text/plain', data: c0, chunkIndex: 0, totalChunks: 3 },
      signal,
    )) as { status: string; uploadId: string; receivedChunks: number; bytesReceived: number };
    assert.equal(r0.status, 'uploading');
    assert.ok(r0.uploadId);
    assert.equal(r0.receivedChunks, 1);
    assert.equal(r0.bytesReceived, 35);

    const r1 = (await fx.runner(
      link,
      'asset_import',
      {
        filename: 'notes.txt',
        mimeType: 'text/plain',
        data: c1,
        uploadId: r0.uploadId,
        chunkIndex: 1,
        totalChunks: 3,
      },
      signal,
    )) as { status: string; receivedChunks: number; bytesReceived: number };
    assert.equal(r1.status, 'uploading');
    assert.equal(r1.receivedChunks, 2);
    assert.equal(r1.bytesReceived, 70);

    const r2 = (await fx.runner(
      link,
      'asset_import',
      {
        filename: 'notes.txt',
        mimeType: 'text/plain',
        data: c2,
        uploadId: r0.uploadId,
        chunkIndex: 2,
        totalChunks: 3,
      },
      signal,
    )) as { status: string; file: { path: string; byteSize: number } };
    assert.equal(r2.status, 'completed');
    assert.equal(r2.file.path, 'assets/notes.txt');
    assert.equal(r2.file.byteSize, buf.length);

    // asset_list (assets only by default)
    const listed = (await fx.runner(link, 'asset_list', {}, signal)) as {
      count: number;
      totalBytes: number;
      files: Array<{ path: string }>;
    };
    assert.equal(listed.count, 2);
    assert.equal(listed.totalBytes, PNG_BYTES.length + buf.length);
    assert.deepEqual(
      listed.files.map((f) => f.path),
      ['assets/notes.txt', 'assets/pixel.png'],
    );

    // asset_list with includeDocuments
    const listedAll = (await fx.runner(link, 'asset_list', { includeDocuments: true }, signal)) as {
      files: Array<{ path: string }>;
    };
    assert.ok(listedAll.files.some((f) => f.path === 'plan.md'));

    // asset_read bounded chunks
    const chunkA = (await fx.runner(
      link,
      'asset_read',
      { path: 'assets/notes.txt', offset: 0, length: 60 },
      signal,
    )) as { bytesRead: number; eof: boolean; nextOffset: number | null; data: string };
    assert.equal(chunkA.bytesRead, 60);
    assert.equal(chunkA.eof, false);
    assert.equal(chunkA.nextOffset, 60);

    const chunkB = (await fx.runner(
      link,
      'asset_read',
      { path: 'assets/notes.txt', offset: 60, length: 60 },
      signal,
    )) as { bytesRead: number; eof: boolean; nextOffset: number | null; data: string };
    assert.equal(chunkB.bytesRead, buf.length - 60);
    assert.equal(chunkB.eof, true);
    assert.equal(chunkB.nextOffset, null);

    const reassembled = Buffer.concat([Buffer.from(chunkA.data, 'base64'), Buffer.from(chunkB.data, 'base64')]).toString(
      'utf8',
    );
    assert.equal(reassembled, fullText);

    // Reading past EOF returns empty chunk cleanly
    const pastEof = (await fx.runner(
      link,
      'asset_read',
      { path: 'assets/notes.txt', offset: 9999, length: 10 },
      signal,
    )) as { bytesRead: number; eof: boolean; data: string };
    assert.equal(pastEof.bytesRead, 0);
    assert.equal(pastEof.eof, true);
    assert.equal(pastEof.data, '');
  } finally {
    fx.cleanup();
  }
});

test('asset_import enforces per-chat isolation, expiry, size limits, and rejects URLs/paths', async () => {
  const nowRef = { value: 1_000_000 };
  const fx = makeFixture(nowRef);
  try {
    const chatA = fx.makeLink({ id: 'chat-a' });
    const chatB = fx.makeLink({ id: 'chat-b' });
    const signal = new AbortController().signal;

    // Reject URLs & arbitrary paths
    for (const badName of ['https://example.com/a.png', 'file:///etc/passwd', '../a.png', 'assets/a.png', 'dir\\a.png']) {
      await assert.rejects(
        () =>
          fx.runner(
            chatA,
            'asset_import',
            { filename: badName, mimeType: 'image/png', data: PNG_BYTES.toString('base64') },
            signal,
          ),
        /URLs are not allowed|Arbitrary paths are not allowed|Unsupported MIME/,
      );
    }

    // Reject invalid base64
    await assert.rejects(
      () =>
        fx.runner(
          chatA,
          'asset_import',
          { filename: 'bad.txt', mimeType: 'text/plain', data: 'not!valid!base64!' },
          signal,
        ),
      /Invalid base64/,
    );

    // Reject non-assets path in asset_read
    await assert.rejects(
      () => fx.runner(chatA, 'asset_read', { path: 'plan.md' }, signal),
      /Only assets\/ paths/,
    );

    // Per-chat isolation: chatB cannot use chatA's uploadId
    const startA = (await fx.runner(
      chatA,
      'asset_import',
      {
        filename: 'isolated.txt',
        mimeType: 'text/plain',
        data: Buffer.from('part1-').toString('base64'),
        uploadId: 'shared-id',
        chunkIndex: 0,
        totalChunks: 2,
      },
      signal,
    )) as { status: string };
    assert.equal(startA.status, 'uploading');

    await assert.rejects(
      () =>
        fx.runner(
          chatB,
          'asset_import',
          {
            filename: 'isolated.txt',
            mimeType: 'text/plain',
            data: Buffer.from('part2').toString('base64'),
            uploadId: 'shared-id',
            chunkIndex: 1,
            totalChunks: 2,
          },
          signal,
        ),
      /expired or not found/,
    );

    // Expiry: advance clock past 5_000ms
    nowRef.value += 5_001;
    await assert.rejects(
      () =>
        fx.runner(
          chatA,
          'asset_import',
          {
            filename: 'isolated.txt',
            mimeType: 'text/plain',
            data: Buffer.from('part2').toString('base64'),
            uploadId: 'shared-id',
            chunkIndex: 1,
            totalChunks: 2,
          },
          signal,
        ),
      /expired or not found/,
    );

    // Size limit: maxUploadBytes is 256
    const tooBig = Buffer.alloc(260, 0x61).toString('base64');
    await assert.rejects(
      () =>
        fx.runner(
          chatA,
          'asset_import',
          { filename: 'big.txt', mimeType: 'text/plain', data: tooBig },
          signal,
        ),
      /maximum upload size limit/,
    );

    // Global pending bytes limit (400) across chats
    await fx.runner(
      chatA,
      'asset_import',
      {
        filename: 'p1.txt',
        mimeType: 'text/plain',
        data: Buffer.alloc(240, 0x61).toString('base64'),
        uploadId: 'g1',
        chunkIndex: 0,
        totalChunks: 2,
      },
      signal,
    );
    await assert.rejects(
      () =>
        fx.runner(
          chatB,
          'asset_import',
          {
            filename: 'p2.txt',
            mimeType: 'text/plain',
            data: Buffer.alloc(200, 0x62).toString('base64'),
            uploadId: 'g2',
            chunkIndex: 0,
            totalChunks: 2,
          },
          signal,
        ),
      /global limit/,
    );
  } finally {
    fx.cleanup();
  }
});

test('plan_validate reports unsupported local concept art paths without fetching remote images', async () => {
  const fx = makeFixture();
  try {
    const doc = fx.store.readDocument('ws-1', 'plan-1', 'plan.md');
    fx.store.writeDocument('ws-1', 'plan-1', {
      path:'plan.md', expectedRevision:doc.revision,
      content:'![ship](Docs/ConceptArt/ship.png) ![](https://example.com/remote.png)',
    });
    const result = await fx.runner(fx.makeLink(), 'plan_validate', {}, new AbortController().signal) as {invalidAssets:{path:string}[]};
    assert.deepEqual(result.invalidAssets.map(a=>a.path), ['Docs/ConceptArt/ship.png']);
  } finally { fx.cleanup(); }
});

test('plan_validate detects missing assets across documents and board', async () => {
  const fx = makeFixture();
  try {
    const link = fx.makeLink();
    const signal = new AbortController().signal;

    // Import one real asset
    await fx.runner(
      link,
      'asset_import',
      { filename: 'ok.png', mimeType: 'image/png', data: PNG_BYTES.toString('base64') },
      signal,
    );

    // Reference both existing and missing assets in plan.md, research/spec.md, and board
    const planDoc = fx.store.readDocument('ws-1', 'plan-1', 'plan.md');
    fx.store.writeDocument('ws-1', 'plan-1', {
      path: 'plan.md',
      content: '# Plan\n\n![ok](assets/ok.png)\n![missing](assets/missing-doc.png)\n',
      expectedRevision: planDoc.revision,
    });
    fx.store.writeDocument('ws-1', 'plan-1', {
      path: 'research/spec.md',
      content: 'See [chart](assets/missing-research.png "chart").\n',
      expectedRevision: null,
    });

    const boardVersion = fx.store.readBoard('ws-1', 'plan-1')!;
    fx.store.writeBoard('ws-1', 'plan-1', {
      expectedRevision: boardVersion.revision,
      board: {
        schemaVersion: 1,
        planId: 'plan-1',
        updatedAt: new Date().toISOString(),
        cover: 'assets/ok.png',
        sections: [
          {
            id: 'sec-1',
            title: 'Gallery',
            kind: 'gallery',
            cover: 'assets/missing-section-cover.png',
            items: [
              {
                id: 'item-1',
                title: 'Comparison',
                media: [{ path: 'assets/ok.png' }, { path: 'assets/missing-media.png' }],
                compare: {
                  mode: 'slider',
                  before: 'assets/ok.png',
                  after: 'assets/missing-after.png',
                },
              },
            ],
          },
        ],
      },
    });

    const validation = (await fx.runner(link, 'plan_validate', {}, signal)) as {
      valid: boolean;
      referencedAssets: string[];
      missingAssets: Array<{ path: string; locations: string[] }>;
      invalidAssets: Array<{ path: string; locations: string[]; error: string }>;
    };

    assert.equal(validation.valid, false);
    assert.equal(validation.invalidAssets.length, 0);
    assert.deepEqual(
      validation.missingAssets.map((m) => m.path),
      [
        'assets/missing-after.png',
        'assets/missing-doc.png',
        'assets/missing-media.png',
        'assets/missing-research.png',
        'assets/missing-section-cover.png',
      ],
    );
    assert.deepEqual(validation.missingAssets[0]!.locations, ['board.items[item-1].compare.after']);
    assert.deepEqual(validation.missingAssets[1]!.locations, ['plan.md']);
    assert.deepEqual(validation.missingAssets[3]!.locations, ['research/spec.md']);

    // Now import all missing assets and re-validate
    for (const name of [
      'missing-after.png',
      'missing-doc.png',
      'missing-media.png',
      'missing-research.png',
      'missing-section-cover.png',
    ]) {
      await fx.runner(
        link,
        'asset_import',
        { filename: name, mimeType: 'image/png', data: PNG_BYTES.toString('base64') },
        signal,
      );
    }

    const clean = (await fx.runner(link, 'plan_validate', {}, signal)) as {
      valid: boolean;
      missingAssets: unknown[];
      invalidAssets: unknown[];
    };
    assert.equal(clean.valid, true);
    assert.equal(clean.missingAssets.length, 0);
    assert.equal(clean.invalidAssets.length, 0);
  } finally {
    fx.cleanup();
  }
});

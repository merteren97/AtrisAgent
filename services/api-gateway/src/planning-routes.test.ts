import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { PlanningStore } from './planning-store';
import { createPlanningMediaAccess, installPlanningRoutes, planningByteRange } from './planning-routes';

async function fixture(t: TestContext, maxAssetBytes = 1024, extraOptions: { onBeforeDelete?: (w: string, p: string) => void | Promise<void> } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-planning-routes-'));
  for (const id of ['one', 'two']) fs.mkdirSync(path.join(root, id));
  const store = new PlanningStore((id) => ['one', 'two'].includes(id) ? { id, path: path.join(root, id) } : undefined, { maxAssetBytes });
  store.create('one', { id: 'plan-one', title: 'Media plan' });
  let clock = Date.now();
  let fenced = false;
  const media = createPlanningMediaAccess(store, { clock: () => clock, ttlMs: 1000, fenced: () => fenced });
  const app = express();
  app.use(media.middleware);
  app.use((req, res, next) => { if (req.headers.authorization !== 'Bearer local-test') res.status(401).json({ error: 'Runtime token required' }); else next(); });
  app.use(express.json({ limit: '5mb' }));
  installPlanningRoutes(app, store, { mediaAccess: media, fenced: () => fenced, onBeforeDelete: extraOptions.onBeforeDelete });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = '/api/workspaces/one/plans/plan-one';
  const request = (relative: string, init: RequestInit = {}) => fetch(`${origin}${relative}`, { ...init, headers: { Authorization: 'Bearer local-test', ...init.headers } });
  return { store, origin, base, request, advance: () => { clock += 1001; }, fence: () => { fenced = true; } };
}
const jsonBody = (value: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

test('Markdown can be imported atomically as a new plan with its original content', async (t) => {
  const { store, request } = await fixture(t);
  const content = '# Existing plan\n\n![Portable reference](assets/diagram.png)\n';
  const imported = await request('/api/workspaces/one/plans/import', jsonBody({ id: 'imported-plan', title: 'Existing plan', content }));
  assert.equal(imported.status, 201);
  assert.equal((await imported.json() as any).id, 'imported-plan');
  assert.equal(store.readDocument('one', 'imported-plan', 'plan.md').content, content);
  assert.equal((await request('/api/workspaces/one/plans/import', jsonBody({ id: 'invalid-plan', title: 'Invalid', content: 'bad\u0000text' }))).status, 400);
  assert(!store.list('one').some((plan) => plan.id === 'invalid-plan'));
});

test('document routes expose real revisions and reject stale saves and scoped escapes', async (t) => {
  const { base, origin, request } = await fixture(t);
  assert.equal((await fetch(`${origin}${base}/document?path=plan.md`)).status, 401);
  const original = await (await request(`${base}/document?path=plan.md`)).json() as any;
  const save = { content: '# Saved from HTTP', expectedRevision: original.revision };
  const response = await request(`${base}/document?path=plan.md`, { ...jsonBody(save), method: 'PUT' });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).content, save.content);
  const stale = await request(`${base}/document?path=plan.md`, { ...jsonBody(save), method: 'PUT' });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as any).code, 'REVISION_CONFLICT');
  assert.equal((await request(`${base}/document?path=research%2F..%2Fplan.md`)).status, 400);
  assert.equal((await request('/api/workspaces/two/plans/plan-one/document?path=plan.md')).status, 404);
  const imported = await request(`${base}/import`, jsonBody({ filename: 'notes.md', content: 'Portable import' }));
  assert.equal(imported.status, 201);
  assert.equal((await imported.json() as any).path, 'research/notes.md');
  const files = await (await request(`${base}/files`)).json() as any[];
  assert(files.some((file) => file.path === 'research/notes.md'));
});

test('raw asset uploads stream and validated media supports bounded and suffix ranges', async (t) => {
  const { store, base, request } = await fixture(t);
  const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.from('0123456789abcdefghijklmnopqrstuv')]);
  const upload = await request(`${base}/assets?filename=clip.mp4&mimeType=video%2Fmp4`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes });
  assert.equal(upload.status, 201, await upload.clone().text());
  assert.equal((await upload.json() as any).path, 'assets/clip.mp4');
  const content = `${base}/content?path=assets%2Fclip.mp4`;
  const first = await request(content, { headers: { Range: 'bytes=4-11' } });
  assert.equal(first.status, 206);
  assert.equal(first.headers.get('content-range'), `bytes 4-11/${bytes.length}`);
  assert.equal(first.headers.get('content-type'), 'video/mp4');
  assert.equal(first.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), bytes.subarray(4, 12));
  const suffix = await request(content, { headers: { Range: 'bytes=-5' } });
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), bytes.subarray(-5));
  const unsatisfiable = await request(content, { headers: { Range: 'bytes=10000-' } });
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get('content-range'), `bytes */${bytes.length}`);
  assert.equal((await request(content, { headers: { Range: 'bytes=0-1,4-5' } })).status, 416);
  const head = await request(content, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(bytes.length));
  assert.equal(await head.text(), '');
  assert.equal(store.listFiles('one', 'plan-one').find((file) => file.path === 'assets/clip.mp4')?.byteSize, bytes.length);
});

test('opaque grants allow one exact media path without cookies and expire', async (t) => {
  const { store, origin, base, request, advance } = await fixture(t);
  for (const filename of ['one.txt', 'two.txt']) await store.importAsset('one', 'plan-one', { filename, mimeType: 'text/plain', stream: Readable.from([filename]) });
  const issued = await request(`${base}/media-grant`, jsonBody({ path: 'assets/one.txt' }));
  assert.equal(issued.status, 200);
  const grant = await issued.json() as any;
  assert(!grant.url.includes('local-test'));
  const allowed = await fetch(`${origin}${grant.url}`);
  assert.equal(allowed.status, 200);
  assert.equal(await allowed.text(), 'one.txt');
  assert.equal((await fetch(`${origin}${grant.url.replace('one.txt', 'two.txt')}`)).status, 401);
  assert.equal((await fetch(`${origin}${grant.url.replace('/one/', '/two/')}`)).status, 401);
  assert.equal((await fetch(`${origin}${grant.url.replace('/plan-one/', '/other-plan/')}`)).status, 401);
  assert.equal((await fetch(`${origin}${grant.url}`, { method: 'POST' })).status, 401);
  const token = new URL(grant.url, origin).searchParams.get('grant');
  assert.equal((await fetch(`${origin}/api/workspaces/one/plans?grant=${token}`)).status, 401);
  assert.equal((await fetch(`${origin}${base}/document?path=plan.md&grant=${token}`)).status, 401);
  advance();
  assert.equal((await fetch(`${origin}${grant.url}`)).status, 401);
});

test('media grants respect a workspace deletion fence even after issuance', async (t) => {
  const { origin, base, request, fence } = await fixture(t);
  const grant = await (await request(`${base}/media-grant`, jsonBody({ path: 'plan.md' }))).json() as any;
  fence();
  assert.equal((await fetch(`${origin}${grant.url}`)).status, 401);
  assert.equal((await request(`${base}/files`)).status, 409);
});

test('a file changed to HTML after a grant was issued is not streamed as media', async (t) => {
  const { store, origin, base, request } = await fixture(t);
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const file = await store.importAsset('one', 'plan-one', { filename: 'safe.png', mimeType: 'image/png', stream: Readable.from([bytes]) });
  const grant = await (await request(`${base}/media-grant`, jsonBody({ path: file.path }))).json() as any;
  fs.writeFileSync(store.resolveFile('one', 'plan-one', file.path).absolutePath, '<script>unsafe()</script>');
  const response = await fetch(`${origin}${grant.url}`);
  assert.equal(response.status, 400);
  assert(response.headers.get('content-type')?.startsWith('application/json'));
  assert(!((await response.text()).includes('<script>')));
});

test('unsupported MIME, mismatched bytes and oversized uploads cannot publish assets', async (t) => {
  const { store, base, request } = await fixture(t, 64);
  const upload = (filename: string, mime: string, bytes: Buffer) => request(`${base}/assets?filename=${filename}&mimeType=${encodeURIComponent(mime)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(bytes) });
  assert.equal((await upload('fake.png', 'image/png', Buffer.from('<html>'))).status, 400);
  assert.equal((await upload('page.html', 'text/html', Buffer.from('<html>'))).status, 400);
  assert.equal((await upload('large.mp4', 'video/mp4', Buffer.alloc(65))).status, 413);
  assert.equal(store.listFiles('one', 'plan-one').filter((file) => file.path.startsWith('assets/')).length, 0);
});

test('chunked uploads enforce limits with a structured 413 and no partial asset', async (t) => {
  const { store, origin, base } = await fixture(t, 64);
  const result = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const req = http.request(`${origin}${base}/assets?filename=large.mp4&mimeType=video%2Fmp4`, { method: 'POST', headers: { Authorization: 'Bearer local-test', 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' } }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk.toString(); });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.write(Buffer.alloc(40));
    req.end(Buffer.alloc(40));
  });
  assert.equal(result.status, 413, result.body);
  assert.equal(store.listFiles('one', 'plan-one').filter((file) => file.path.startsWith('assets/')).length, 0);
});

test('execution routes prepare immutable snapshots and persist an idempotent target link', async (t) => {
  const { base, request } = await fixture(t);
  const input = { id: 'execution-one', target: 'orchestrator' };
  const created = await request(`${base}/executions`, jsonBody(input));
  assert.equal(created.status, 201);
  const receipt = await created.json() as any;
  assert.equal(receipt.status, 'prepared');
  assert.equal(receipt.files[0].path, 'plan.md');
  const retry = await request(`${base}/executions`, jsonBody(input));
  assert.deepEqual(await retry.json(), receipt);
  const linked = await request(`${base}/executions/execution-one`, { ...jsonBody({ targetId: 'mission-one' }), method: 'PATCH' });
  assert.equal((await linked.json() as any).targetId, 'mission-one');
  const conflict = await request(`${base}/executions/execution-one`, { ...jsonBody({ targetId: 'mission-two' }), method: 'PATCH' });
  assert.equal(conflict.status, 409);
  assert.equal((await (await request(`${base}/executions/execution-one`)).json() as any).status, 'linked');
});

test('board routes persist Markdown bodies and reject stale revisions', async (t) => {
  const { base, request } = await fixture(t);
  const empty = await (await request(`${base}/board`)).json() as any;
  assert.deepEqual(empty.board.sections, []);
  const board = { schemaVersion: 1, planId: 'plan-one', updatedAt: '', sections: [{ id: 'scope', title: 'Scope', kind: 'section', body: 'Keep it focused.', items: [{ id: 'item-one', title: 'First', body: 'One next step.' }] }] };
  const saved = await request(`${base}/board`, { ...jsonBody({ board, expectedRevision: empty.revision }), method: 'PUT' });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json() as any;
  assert.equal(savedBody.board.sections[0].body, 'Keep it focused.');
  assert.equal(savedBody.board.sections[0].items[0].body, 'One next step.');
  const stale = await request(`${base}/board`, { ...jsonBody({ board, expectedRevision: empty.revision }), method: 'PUT' });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as any).code, 'REVISION_CONFLICT');
  const outline = await (await request(`${base}/outline`)).json() as any;
  assert.equal(outline.sourceDocument, 'plan.md');
  const malformed = { ...board, sections: [{ id: 'x', title: 'X', kind: 'section', items: [{ id: 'i', title: 'I', media: [{ path: 'research/note.md' }] }] }] };
  assert.equal((await request(`${base}/board`, { ...jsonBody({ board: malformed, expectedRevision: savedBody.revision }), method: 'PUT' })).status, 400);
  assert.equal((await request(`${base}/board`, { ...jsonBody({ board, expectedRevision: savedBody.revision }), method: 'PUT' })).status, 200);
});

test('Markdown boards can be converted once from an outline', async (t) => {
  const { base, request } = await fixture(t);
  const document = await (await request(`${base}/document?path=plan.md`)).json() as any;
  await request(`${base}/document?path=plan.md`, { ...jsonBody({ content: '# Plan\n\n## Alpha\n\nFirst.\n\n## Beta\n\nSecond.\n', expectedRevision: document.revision }), method: 'PUT' });
  const converted = await request(`${base}/board/convert`, jsonBody({}));
  assert.equal(converted.status, 201);
  const result = await converted.json() as any;
  assert.deepEqual(result.board.sections.map((section: any) => [section.id, section.body]), [['alpha', 'First.'], ['beta', 'Second.']]);
  assert.equal((await request(`${base}/board/convert`, jsonBody({}))).status, 409);
});

test('range parser rejects invalid and unsafe integers', () => {
  assert.deepEqual(planningByteRange('bytes=8-', 10), { start: 8, end: 9 });
  assert.deepEqual(planningByteRange('bytes=-100', 10), { start: 0, end: 9 });
  assert.deepEqual(planningByteRange('bytes=1-100', 10), { start: 1, end: 9 });
  assert.equal(planningByteRange(undefined, 0), null);
  for (const header of ['bytes=-0', 'bytes=-', 'bytes=5-1', 'bytes=9007199254740993-', 'items=0-1']) assert.throws(() => planningByteRange(header, 10));
  assert.throws(() => planningByteRange('bytes=0-0', 0));
});

test('history, repair, and PATCH /board routes isolate corrupt nodes and auto-merge disjoint edits', async (t) => {
  const { store, base, request } = await fixture(t);
  const empty = await (await request(`${base}/board`)).json() as any;
  const saved = await (await request(`${base}/board`, {
    ...jsonBody({
      expectedRevision: empty.revision,
      board: {
        schemaVersion: 1,
        planId: 'plan-one',
        updatedAt: '',
        sections: [
          { id: 'alpha', title: 'Alpha', kind: 'section', body: 'Alpha v1' },
          { id: 'beta', title: 'Beta', kind: 'section', body: 'Beta v1' },
        ],
      },
    }),
    method: 'PUT',
  })).json() as any;

  // PATCH /board updates alpha, then stale PATCH on beta auto-merges
  const patch1 = await request(`${base}/board`, {
    ...jsonBody({ expectedRevision: saved.revision, edits: [{ op: 'update', target: 'section', id: 'alpha', changes: { body: 'Alpha v2' } }] }),
    method: 'PATCH',
  });
  assert.equal(patch1.status, 200);
  const patch2 = await request(`${base}/board`, {
    ...jsonBody({ expectedRevision: saved.revision, edits: [{ op: 'update', target: 'section', id: 'beta', changes: { body: 'Beta v2' } }] }),
    method: 'PATCH',
  });
  assert.equal(patch2.status, 200);
  const merged = await patch2.json() as any;
  assert.equal(merged.board.sections[0].body, 'Alpha v2');
  assert.equal(merged.board.sections[1].body, 'Beta v2');

  // History list + read + restore
  const history = await (await request(`${base}/history?kind=board`)).json() as any[];
  assert(history.length >= 2);
  const entry = await (await request(`${base}/history/${encodeURIComponent(history[0].id)}`)).json() as any;
  assert(entry.board);
  assert.equal(typeof entry.content, 'string');
  assert.equal(JSON.parse(entry.content).sections.length, entry.board.sections.length);

  // Corrupt alpha's body file directly on disk; GET /board still returns 200 with boardHealth
  const planDir = path.dirname(store.resolveFile('one', 'plan-one', 'plan.md').absolutePath);
  const manifest = JSON.parse(fs.readFileSync(path.join(planDir, 'board', 'board.json'), 'utf8'));
  fs.writeFileSync(path.join(planDir, manifest.sections[0].bodyPath), Buffer.from('bad\x00body'));
  const degraded = await request(`${base}/board`);
  assert.equal(degraded.status, 200);
  const degradedBody = await degraded.json() as any;
  assert.equal(degradedBody.board.boardHealth?.corruptCount, 1);
  assert.equal(degradedBody.board.sections[0].corrupt, true);
  assert.equal(degradedBody.board.sections[1].body, 'Beta v2');

  // Repair via POST /repair
  const repaired = await request(`${base}/repair`, jsonBody({ mode: 'sanitize', nodeId: 'alpha' }));
  assert.equal(repaired.status, 200);
  const repairedBody = await repaired.json() as any;
  assert.equal(repairedBody.repaired, true);
  assert.equal(repairedBody.board.board.boardHealth, undefined);
});

test('DELETE /plans/:planId requires archivedAt, cancels chat, removes files, and revokes media grants', async (t) => {
  const beforeDeleteCalls: Array<[string, string]> = [];
  const { store, origin, base, request } = await fixture(t, 1024, {
    onBeforeDelete: (w, p) => { beforeDeleteCalls.push([w, p]); },
  });
  const planDir = path.dirname(store.resolveFile('one', 'plan-one', 'plan.md').absolutePath);
  store.writeDocument('one', 'plan-one', { path: 'research/spec.md', content: '# Spec', expectedRevision: null });
  const asset = await store.importAsset('one', 'plan-one', { filename: 'note.txt', mimeType: 'text/plain', stream: Readable.from(['hello']) });
  const doc0 = store.readDocument('one', 'plan-one', 'plan.md');
  store.writeDocument('one', 'plan-one', { path: 'plan.md', content: '# Plan v2', expectedRevision: doc0.revision });
  const board0 = store.readBoard('one', 'plan-one')!;
  store.writeBoard('one', 'plan-one', {
    expectedRevision: board0.revision,
    board: { schemaVersion: 1, planId: 'plan-one', updatedAt: '', sections: [{ id: 's1', title: 'S1', kind: 'section', body: 'B' }] },
  });
  store.appendMessage('one', 'plan-one', { id: 'm1', role: 'user', text: 'Hi', createdAt: new Date().toISOString() });
  store.createExecution('one', 'plan-one', { id: 'exec-1', target: 'manual' });

  const grantRes = await request(`${base}/media-grant`, jsonBody({ path: asset.path }));
  assert.equal(grantRes.status, 200);
  const grant = await grantRes.json() as { url: string };
  assert.equal((await fetch(`${origin}${grant.url}`)).status, 200);

  // Unarchived delete is rejected with 409 PLAN_NOT_ARCHIVED and leaves grant/files intact
  const rejected = await request(base, { method: 'DELETE' });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json() as any).code, 'PLAN_NOT_ARCHIVED');
  assert.equal(beforeDeleteCalls.length, 0);
  assert.equal((await fetch(`${origin}${grant.url}`)).status, 200);
  assert(fs.existsSync(planDir));

  // Path traversal attempt is rejected
  const traversal = await request('/api/workspaces/one/plans/..%2Fescape', { method: 'DELETE' });
  assert.equal(traversal.status, 400);

  // Archive and delete permanently
  const archive = await request(base, { ...jsonBody({ archivedAt: new Date().toISOString() }), method: 'PATCH' });
  assert.equal(archive.status, 200);

  const deleted = await request(base, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true, id: 'plan-one', workspaceId: 'one' });
  assert.deepEqual(beforeDeleteCalls, [['one', 'plan-one']]);
  assert(!fs.existsSync(planDir));

  // Excluded from list, 404 on get, and media grant is revoked
  const plans = await (await request('/api/workspaces/one/plans')).json() as any[];
  assert(!plans.some((plan) => plan.id === 'plan-one'));
  assert.equal((await request(base)).status, 404);
  assert.equal((await fetch(`${origin}${grant.url}`)).status, 401);
});

test('POST /files/rename and DELETE /files update board/doc references, revoke grants, and protect plan.md', async (t) => {
  const { store, origin, base, request } = await fixture(t, 4096);
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const asset = await store.importAsset('one', 'plan-one', {
    filename: 'hero-old.png',
    mimeType: 'image/png',
    stream: Readable.from([pngBytes]),
  });
  store.writeDocument('one', 'plan-one', {
    path: 'research/notes-old.md',
    content: '# Notes\n\n![hero](assets/hero-old.png)\n',
    expectedRevision: null,
  });
  const doc0 = store.readDocument('one', 'plan-one', 'plan.md');
  store.writeDocument('one', 'plan-one', {
    path: 'plan.md',
    content: '# Plan\n\n![hero](assets/hero-old.png)\n[notes](research/notes-old.md)\n',
    expectedRevision: doc0.revision,
  });
  const board0 = store.readBoard('one', 'plan-one')!;
  store.writeBoard('one', 'plan-one', {
    expectedRevision: board0.revision,
    board: {
      schemaVersion: 1,
      planId: 'plan-one',
      updatedAt: '',
      cover: asset.path,
      sections: [{
        id: 's1',
        title: 'S1',
        kind: 'gallery',
        cover: asset.path,
        items: [{ id: 'i1', title: 'Item', media: [{ path: asset.path }] }],
      }],
    },
  });

  // Issue media grant before rename
  const grantRes = await request(`${base}/media-grant`, jsonBody({ path: asset.path }));
  assert.equal(grantRes.status, 200);
  const grant = await grantRes.json() as { url: string };

  // Protecting plan.md from rename/delete
  assert.equal((await request(`${base}/files/rename`, jsonBody({ fromPath: 'plan.md', toPath: 'research/plan.md' }))).status, 400);
  assert.equal((await request(`${base}/files?path=plan.md`, { method: 'DELETE' })).status, 400);

  // Cross-folder rename rejected
  assert.equal((await request(`${base}/files/rename`, jsonBody({ fromPath: 'assets/hero-old.png', toPath: 'research/hero.md' }))).status, 400);

  // Rename asset -> updates board cover/media, updates plan.md & research doc links, revokes old grant
  const renameAssetRes = await request(`${base}/files/rename`, jsonBody({
    fromPath: 'assets/hero-old.png',
    toPath: 'assets/hero-renamed.png',
  }));
  assert.equal(renameAssetRes.status, 200);
  const renameAssetBody = await renameAssetRes.json() as any;
  assert.equal(renameAssetBody.newPath, 'assets/hero-renamed.png');
  assert.equal(renameAssetBody.updatedReferences.board, true);
  assert(renameAssetBody.updatedReferences.documents.includes('plan.md'));
  assert(renameAssetBody.updatedReferences.documents.includes('research/notes-old.md'));
  assert.equal((await fetch(`${origin}${grant.url}`)).status, 401);

  const boardAfterRename = store.readBoard('one', 'plan-one')!.board;
  assert.equal(boardAfterRename.cover, 'assets/hero-renamed.png');
  assert.equal(boardAfterRename.sections[0].cover, 'assets/hero-renamed.png');
  assert.equal(boardAfterRename.sections[0].items?.[0].media?.[0].path, 'assets/hero-renamed.png');

  // Rename research note
  const renameNoteRes = await request(`${base}/files/rename`, jsonBody({
    fromPath: 'research/notes-old.md',
    toPath: 'research/notes-new.md',
  }));
  assert.equal(renameNoteRes.status, 200);
  assert.match(store.readDocument('one', 'plan-one', 'plan.md').content, /research\/notes-new\.md/);

  // Collision check
  store.writeDocument('one', 'plan-one', { path: 'research/other.md', content: '# Other', expectedRevision: null });
  assert.equal((await request(`${base}/files/rename`, jsonBody({
    fromPath: 'research/notes-new.md',
    toPath: 'research/other.md',
  }))).status, 409);

  // Delete renamed asset -> removes file and cleans board cover/media
  const deleteAssetRes = await request(`${base}/files?path=${encodeURIComponent('assets/hero-renamed.png')}`, { method: 'DELETE' });
  assert.equal(deleteAssetRes.status, 200);
  const deleteAssetBody = await deleteAssetRes.json() as any;
  assert.equal(deleteAssetBody.deleted, true);
  assert.equal(deleteAssetBody.updatedBoard, true);
  const boardAfterDelete = store.readBoard('one', 'plan-one')!.board;
  assert.equal(boardAfterDelete.cover, undefined);
  assert.equal(boardAfterDelete.sections[0].items?.[0].media, undefined);

  // Delete research note
  const deleteNoteRes = await request(`${base}/files?path=${encodeURIComponent('research/notes-new.md')}`, { method: 'DELETE' });
  assert.equal(deleteNoteRes.status, 200);
  const remaining = store.listFiles('one', 'plan-one').map((f) => f.path);
  assert(!remaining.includes('assets/hero-renamed.png'));
  assert(!remaining.includes('research/notes-new.md'));
  assert(remaining.includes('plan.md'));
});

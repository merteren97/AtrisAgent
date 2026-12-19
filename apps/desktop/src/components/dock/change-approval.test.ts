import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approveChanges, retryableApprovals } from './change-approval';

const files = Array.from({length: 401}, (_, i) => ({path: 'file-' + i, revision: 'v-' + i, state: 'pending'}));

test('large approval runs sequentially and retries only unresolved original revisions', async () => {
  const progress: number[] = [];
  let running = false;
  const result = await approveChanges(files, async batch => {
    assert.equal(running, false);
    assert.ok(batch.length <= 200);
    running = true;
    await Promise.resolve();
    running = false;
    return {
      completed: batch.filter(file => !['file-5', 'file-6'].includes(file.path)).map(file => file.path),
      conflicts: batch.includes(files[5]) ? [{ path: 'file-5', reason: 'busy' }] : [],
    };
  }, n => progress.push(n), 'missing');
  assert.deepEqual(progress, [0, 200, 400, 401]);
  assert.equal(result.completed.length, 399);
  assert.deepEqual(result.conflicts.map(item => item.reason), ['busy', 'missing']);
  assert.deepEqual(retryableApprovals(result.retry, [files[0], files[5], {...files[6], revision:'new'}]), [files[5]]);
});

test('transport interruption stops the queue and refresh excludes already approved files', async () => {
  let requests = 0;
  const result = await approveChanges(files, async batch => {
    if (++requests === 2) throw new Error('offline');
    return {completed: batch.map(file => file.path)};
  }, () => {}, 'unknown');
  assert.equal(requests, 2);
  assert.equal(result.error, 'offline');
  assert.equal(result.completed.length, 200);
  assert.deepEqual(retryableApprovals(result.retry, [{...files[200],state:'approved'},files[400]]), [files[400]]);
});

test('exactly 200 files make one request', async () => {
  const result = await approveChanges(files.slice(0,200), async batch => {
    assert.equal(batch.length, 200);
    return {completed:batch.map(file=>file.path)};
  }, () => {}, 'unknown');
  assert.equal(result.completed.length, 200);
  assert.deepEqual(result.retry, []);
});

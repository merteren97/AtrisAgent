import assert from 'node:assert/strict';
import { growTimelineWindow, tailWindow, tailWindowByTurns } from './timeline-window';

assert.deepEqual(tailWindow([1, 2, 3, 4], 2), { items: [3, 4], hiddenCount: 2 });
assert.deepEqual(tailWindow([1, 2], 10), { items: [1, 2], hiddenCount: 0 });
assert.equal(growTimelineWindow(160, 500), 320);
assert.equal(growTimelineWindow(480, 500), 500);

// Turn-aware tail window: auxiliary thinking/tool rows never consume primary turn slots
// and leading auxiliary steps stay attached to their turn.
type Entry = { id: string; kind: 'item' | 'thinking' | 'tool' };
const entries: Entry[] = [
  { id: 't1-think', kind: 'thinking' },
  { id: 't1-msg', kind: 'item' },
  { id: 't2-think', kind: 'thinking' },
  { id: 't2-tool', kind: 'tool' },
  { id: 't2-msg', kind: 'item' },
  { id: 't3-think-1', kind: 'thinking' },
  { id: 't3-tool-1', kind: 'tool' },
  { id: 't3-tool-2', kind: 'tool' },
  { id: 't3-msg', kind: 'item' },
];
const win2 = tailWindowByTurns(entries, 2, (e) => e.kind !== 'item');
assert.equal(win2.hiddenUnits, 1, 'only 1 primary turn is hidden');
assert.equal(win2.hiddenCount, 2, 'hiddenCount equals raw hidden entry offset');
assert.deepEqual(win2.items.map((e) => e.id), [
  't2-think', 't2-tool', 't2-msg',
  't3-think-1', 't3-tool-1', 't3-tool-2', 't3-msg',
]);

const win1 = tailWindowByTurns(entries, 1, (e) => e.kind !== 'item');
assert.equal(win1.hiddenUnits, 2);
assert.equal(win1.hiddenCount, 5);
assert.deepEqual(win1.items.map((e) => e.id), ['t3-think-1', 't3-tool-1', 't3-tool-2', 't3-msg']);

const winAll = tailWindowByTurns(entries, 10, (e) => e.kind !== 'item');
assert.equal(winAll.hiddenUnits, 0);
assert.equal(winAll.hiddenCount, 0);
assert.equal(winAll.items.length, entries.length);

const onlyAux: Entry[] = [
  { id: 'a1', kind: 'thinking' },
  { id: 'a2', kind: 'tool' },
];
assert.deepEqual(tailWindowByTurns(onlyAux, 1, (e) => e.kind !== 'item'), {
  items: onlyAux,
  hiddenCount: 0,
  hiddenUnits: 0,
});

console.log('timeline window tests passed');

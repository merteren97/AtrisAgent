import assert from 'node:assert/strict';
import { extractClipboardFiles } from './clipboard-files';

function makeDataTransfer(options: {
  items?: Array<{ kind: string; type?: string; file?: File | null }>;
  files?: File[];
}): DataTransfer {
  const items = (options.items || []).map(entry => ({
    kind: entry.kind,
    type: entry.type || entry.file?.type || '',
    getAsFile: () => entry.file ?? null,
  }));
  const files = options.files || [];
  return {
    items: items as unknown as DataTransferItemList,
    files: files as unknown as FileList,
  } as DataTransfer;
}

const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);

// 1. Chromium/WebView2 screenshot paste populates BOTH items and files with distinct lastModified timestamps.
const itemShot = new File([pngBytes], 'image.png', { type: 'image/png', lastModified: 1700000000001 });
const filesShot = new File([pngBytes], 'image.png', { type: 'image/png', lastModified: 1700000000005 });
const pastedSingle = extractClipboardFiles(makeDataTransfer({
  items: [
    { kind: 'string', type: 'text/html', file: null },
    { kind: 'file', type: 'image/png', file: itemShot },
  ],
  files: [filesShot],
}));
assert.equal(pastedSingle.length, 1, 'Ctrl+V screenshot present in both items and files must attach exactly once');
assert.match(pastedSingle[0].name, /^pasted-image-\d+-1\.png$/);
assert.equal(pastedSingle[0].size, pngBytes.byteLength);

// 2. Duplicate generic image entries within clipboardData.items itself must also deduplicate.
const dupItems = extractClipboardFiles(makeDataTransfer({
  items: [
    { kind: 'file', type: 'image/png', file: new File([pngBytes], 'image.png', { type: 'image/png', lastModified: 100 }) },
    { kind: 'file', type: 'image/png', file: new File([pngBytes], 'blob', { type: 'image/png', lastModified: 105 }) },
  ],
}));
assert.equal(dupItems.length, 1, 'Duplicate generic clipboard image entries in items must deduplicate');

// 3. Multiple distinct named files copied from Explorer stay intact without renaming.
const docA = new File(['hello'], 'notes.txt', { type: 'text/plain', lastModified: 1000 });
const docB = new File([pngBytes], 'mockup.png', { type: 'image/png', lastModified: 2000 });
const explorerFiles = extractClipboardFiles(makeDataTransfer({
  items: [
    { kind: 'file', type: 'text/plain', file: docA },
    { kind: 'file', type: 'image/png', file: docB },
  ],
  files: [docA, docB],
}));
assert.equal(explorerFiles.length, 2);
assert.deepEqual(explorerFiles.map(f => f.name), ['notes.txt', 'mockup.png']);

// 4. Fallback to clipboardData.files when items is empty/absent.
const fallbackOnly = extractClipboardFiles(makeDataTransfer({
  items: [],
  files: [new File([pngBytes], 'image.png', { type: 'image/png', lastModified: 3000 })],
}));
assert.equal(fallbackOnly.length, 1);
assert.match(fallbackOnly[0].name, /^pasted-image-\d+-1\.png$/);

// 5. Null/undefined clipboardData returns empty array.
assert.deepEqual(extractClipboardFiles(null), []);
assert.deepEqual(extractClipboardFiles(undefined), []);

console.log('Clipboard file extraction tests passed: no duplicate image paste across items/files, Explorer multi-file preserved, fallback normalized.');

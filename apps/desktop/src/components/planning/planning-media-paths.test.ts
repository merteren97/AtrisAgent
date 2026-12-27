import assert from 'node:assert/strict';
import { extractPlanningAssetPath } from '../chat/chat-image-preview';
import {
  collectPlanReferencedAssets,
  extractMarkdownAssetPaths,
  extractMarkdownResearchPaths,
  matchLocalAssets,
  selectAssetsWithinSharedQuota,
} from './planning-asset-refs';
import { resolvePlanningLink } from './planning-document';

// extractPlanningAssetPath
assert.equal(extractPlanningAssetPath('./assets/foo.png'), 'assets/foo.png');
assert.equal(extractPlanningAssetPath('.\\assets\\foo.png'), 'assets/foo.png');
assert.equal(extractPlanningAssetPath('././assets/sub/bar.png'), 'assets/sub/bar.png');
assert.equal(
  extractPlanningAssetPath('.atris-plans/my-plan/assets/my screenshot.png'),
  'assets/my screenshot.png',
);
assert.equal(
  extractPlanningAssetPath('C:\\repo\\.atris-plans\\my-plan\\assets\\my%20screenshot.png'),
  'assets/my screenshot.png',
);
assert.equal(
  extractPlanningAssetPath('assets/broken%ZZname.png'),
  'assets/broken%ZZname.png',
);
assert.equal(
  extractPlanningAssetPath('Assets/Textures/hero.png'),
  'Assets/Textures/hero.png',
);
assert.equal(extractPlanningAssetPath('src/components/App.tsx'), undefined);

// resolvePlanningLink
assert.equal(resolvePlanningLink('research/foo.md', 'assets/bar.png'), 'assets/bar.png');
assert.equal(resolvePlanningLink('research/foo.md', './assets/bar.png'), 'assets/bar.png');
assert.equal(resolvePlanningLink('plan.md', '.\\assets\\bar.png'), 'assets/bar.png');
assert.equal(
  resolvePlanningLink('research/foo.md', '.atris-plans/my-plan/assets/my%20bar.png'),
  'assets/my bar.png',
);
assert.equal(
  resolvePlanningLink('research/foo.md', 'C:\\repo\\.atris-plans\\my-plan\\assets\\my bar.png'),
  'assets/my bar.png',
);
assert.equal(resolvePlanningLink('research/foo.md', 'notes.md'), 'research/notes.md');
assert.equal(resolvePlanningLink('plan.md', 'assets/../../etc/passwd'), null);
assert.equal(resolvePlanningLink('plan.md', '.atris-plans/my-plan/assets/../../etc/passwd'), null);
assert.equal(resolvePlanningLink('plan.md', 'https://example.com/a.png'), null);

// extractMarkdownAssetPaths
const samplePlanMarkdown = [
  '# Plan',
  '![Hero](assets/hero.png)',
  '![Encoded](./assets/sub/my%20diagram.webp "Optional title")',
  '[Absolute](.atris-plans/plan-1/assets/screen.jpg)',
  '<img src="assets/inline-html.png" alt="inline" />',
  '```md',
  '![Ignored inside code fence](assets/ignored.png)',
  '```',
  '![External](https://example.com/remote.png)',
  '![Traversal](assets/../../etc/passwd)',
  '[Research Note](research/competitors.md)',
].join('\n');

assert.deepEqual(extractMarkdownAssetPaths('plan.md', samplePlanMarkdown), [
  'assets/hero.png',
  'assets/sub/my diagram.webp',
  'assets/screen.jpg',
  'assets/inline-html.png',
]);

assert.deepEqual(extractMarkdownResearchPaths('plan.md', samplePlanMarkdown), [
  'research/competitors.md',
]);

assert.deepEqual(
  extractMarkdownAssetPaths('research/competitors.md', '![Chart](../assets/chart.png)\n![Direct](assets/direct.png)'),
  ['assets/chart.png', 'assets/direct.png'],
);

// collectPlanReferencedAssets combines board + plan.md + research notes without duplicates
assert.deepEqual(
  collectPlanReferencedAssets(
    {
      schemaVersion: 1,
      cover: 'assets/cover.png',
      sections: [
        {
          id: 's1',
          kind: 'gallery',
          title: 'Visuals',
          cover: 'assets/hero.png',
          items: [
            {
              id: 'i1',
              title: 'Mockup',
              media: [{ path: 'assets/card.png' }],
              compare: { mode: 'slider', before: 'assets/before.png', after: 'assets/after.png' },
            },
          ],
        },
      ],
    },
    '![Hero](assets/hero.png)\n![DocOnly](assets/doc-only.png)',
    [{ path: 'research/notes.md', markdown: '![NoteImg](../assets/note-img.png)' }],
  ),
  [
    'assets/cover.png',
    'assets/hero.png',
    'assets/card.png',
    'assets/before.png',
    'assets/after.png',
    'assets/doc-only.png',
    'assets/note-img.png',
  ],
);

// matchLocalAssets matches exact first, then case-insensitive fallback
const localFiles = [
  { path: 'assets/Hero.PNG', byteSize: 1024, mimeType: 'image/png' },
  { path: 'assets/doc-only.png', byteSize: 2048, mimeType: 'image/png' },
];
assert.deepEqual(
  matchLocalAssets(['assets/hero.png', 'assets/doc-only.png', 'assets/missing.png'], localFiles).map((f) => f.path),
  ['assets/Hero.PNG', 'assets/doc-only.png'],
);

// selectAssetsWithinSharedQuota enforces 8 MiB per-file and 32 MiB total limits
const quotaResult = selectAssetsWithinSharedQuota([
  { path: 'assets/ok.png', byteSize: 1024, mimeType: 'image/png' },
  { path: 'assets/too-big.png', byteSize: 9 * 1024 * 1024, mimeType: 'image/png' },
]);
assert.deepEqual(quotaResult.eligible.map((f) => f.path), ['assets/ok.png']);
assert.deepEqual(quotaResult.skippedOversize.map((f) => f.path), ['assets/too-big.png']);


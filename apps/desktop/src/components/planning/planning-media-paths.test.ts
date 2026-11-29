import assert from 'node:assert/strict';
import { extractPlanningAssetPath } from '../chat/chat-image-preview';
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

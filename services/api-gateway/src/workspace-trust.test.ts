import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  WorkspaceTrustStore,
  isAntigravityPathTrustedInCliConfig,
  isCodexPathTrustedInCliConfig,
  trustAntigravityPathInCliConfig,
  trustCodexPathInCliConfig,
} from './workspace-trust';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-workspace-trust-test-'));
try {
  const workspaceDir = path.join(root, 'My New Project');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const agySettings = path.join(root, 'antigravity', 'settings.json');
  const codexConfig = path.join(root, 'codex', 'config.toml');

  // Seed pre-existing settings to confirm non-destructive atomic updates
  fs.mkdirSync(path.dirname(agySettings), { recursive: true });
  fs.writeFileSync(agySettings, JSON.stringify({ model: 'Gemini Helium (Medium)', trustedWorkspaces: ['C:\\existing'] }, null, 2));
  fs.mkdirSync(path.dirname(codexConfig), { recursive: true });
  fs.writeFileSync(codexConfig, 'model = "gpt-5"\n');

  const db = new Database(':memory:');
  const trustStore = new WorkspaceTrustStore(db, {
    antigravitySettingsPath: agySettings,
    codexConfigPath: codexConfig,
  });

  // Initially untrusted for both Antigravity and Codex
  assert.equal(trustStore.isTrusted('ws-1', 'antigravity', workspaceDir).trusted, false);
  assert.equal(trustStore.isTrusted('ws-1', 'codex', workspaceDir).trusted, false);

  // Grant trust for Antigravity
  const agyGrant = trustStore.grantTrust('ws-1', 'antigravity', workspaceDir);
  assert.equal(agyGrant.trusted, true);
  assert.equal(agyGrant.cliSynced, true);
  assert.equal(trustStore.isTrusted('ws-1', 'antigravity', workspaceDir).source, 'atris_trust');
  assert.equal(isAntigravityPathTrustedInCliConfig(workspaceDir, agySettings), true);

  // Verify existing settings keys were preserved and duplicate entries are not added
  assert.equal(trustAntigravityPathInCliConfig(workspaceDir, agySettings), true);
  const parsedAgy = JSON.parse(fs.readFileSync(agySettings, 'utf8'));
  assert.equal(parsedAgy.model, 'Gemini Helium (Medium)');
  assert.equal(parsedAgy.trustedWorkspaces.length, 2);

  // Fresh DB still recognizes trust via CLI config
  const db2 = new Database(':memory:');
  const trustStore2 = new WorkspaceTrustStore(db2, {
    antigravitySettingsPath: agySettings,
    codexConfigPath: codexConfig,
  });
  assert.equal(trustStore2.isTrusted('ws-2', 'antigravity', workspaceDir).source, 'cli_config');
  assert.equal(trustStore2.isTrusted('ws-2', 'codex', workspaceDir).trusted, false);

  // Grant trust for Codex
  const codexGrant = trustStore.grantTrust('ws-1', 'codex', workspaceDir);
  assert.equal(codexGrant.trusted, true);
  assert.equal(codexGrant.cliSynced, true);
  assert.equal(isCodexPathTrustedInCliConfig(workspaceDir, codexConfig), true);
  assert.equal(trustCodexPathInCliConfig(workspaceDir, codexConfig), true);
  const codexRaw = fs.readFileSync(codexConfig, 'utf8');
  assert.ok(codexRaw.includes('model = "gpt-5"'));
  assert.equal((codexRaw.match(/trust_level = "trusted"/g) || []).length, 1);
  assert.equal(trustStore2.isTrusted('ws-2', 'codex', workspaceDir).source, 'cli_config');

  // Updating an existing untrusted Codex section edits it in place without duplicating the TOML header
  const untrustedDir = path.join(root, 'Previously Untrusted');
  fs.mkdirSync(untrustedDir, { recursive: true });
  fs.appendFileSync(codexConfig, `\n[projects.${JSON.stringify(untrustedDir)}]\ntrust_level = "untrusted"\n`);
  assert.equal(isCodexPathTrustedInCliConfig(untrustedDir, codexConfig), false);
  assert.equal(trustCodexPathInCliConfig(untrustedDir, codexConfig), true);
  assert.equal(isCodexPathTrustedInCliConfig(untrustedDir, codexConfig), true);
  const codexUpdated = fs.readFileSync(codexConfig, 'utf8');
  assert.equal(
    (codexUpdated.match(new RegExp(`\\[projects\\.${JSON.stringify(untrustedDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`, 'g')) || []).length,
    1,
    'must not create duplicate TOML table headers',
  );
  assert.ok(!codexUpdated.includes('trust_level = "untrusted"'));

  db.close();
  db2.close();
  console.log('workspace-trust unit tests passed.');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

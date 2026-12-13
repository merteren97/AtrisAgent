import assert from 'node:assert/strict';
import test from 'node:test';
import { t, translate, useLanguageStore } from './language-store';

test('language-store switches between en and tr and interpolates variables', () => {
  useLanguageStore.getState().setLanguage('en');
  assert.equal(useLanguageStore.getState().language, 'en');
  assert.equal(t('Settings'), 'Settings');
  assert.equal(translate('en', 'Update to {version}', { version: '1.2.3' }), 'Update to 1.2.3');

  useLanguageStore.getState().setLanguage('tr');
  assert.equal(useLanguageStore.getState().language, 'tr');
  assert.equal(t('Settings'), 'Ayarlar');
  assert.equal(t('Workspaces'), 'Çalışma Alanları');

  // Unknown keys fall back safely with variable interpolation
  assert.equal(
    translate('tr', 'Unmapped {count} items', { count: 4 }),
    'Unmapped 4 items',
  );

  // Restore default language
  useLanguageStore.getState().setLanguage('en');
  assert.equal(useLanguageStore.getState().language, 'en');
});

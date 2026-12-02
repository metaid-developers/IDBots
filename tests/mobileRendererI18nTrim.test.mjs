import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildTrimmedMobileRendererI18nCode,
  collectMobileRendererI18nUsage,
  extractRendererI18nSubset,
} from '../scripts/mobile-renderer-i18n-plugin.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RENDERER_I18N_PATH = path.join(REPO_ROOT, 'src/renderer/services/i18n.ts');

test('mobile renderer i18n trim collects every referenced key with zero unhandled dynamic calls', () => {
  const usage = collectMobileRendererI18nUsage(REPO_ROOT);
  assert.ok(usage.importers.length >= 10, `expected >= 10 importers, got ${usage.importers.length}`);
  assert.ok(usage.keys.length >= 100, `expected >= 100 keys, got ${usage.keys.length}`);
  assert.deepEqual(
    usage.unhandledDynamicCalls,
    [],
    `unhandled dynamic i18nService.t(...) calls found: ${JSON.stringify(usage.unhandledDynamicCalls)}`,
  );

  const i18nSource = fs.readFileSync(RENDERER_I18N_PATH, 'utf8');
  const { subset, missingEn, missingZh } = extractRendererI18nSubset(i18nSource, usage.keys);
  assert.deepEqual(missingEn, [], `missing en keys in renderer i18n: ${missingEn.join(', ')}`);
  assert.deepEqual(missingZh, [], `missing zh keys in renderer i18n: ${missingZh.join(', ')}`);

  // Spot-check critical static and dynamic keys across shared renderer components.
  for (const key of [
    'copyToClipboard',
    'assistantStatusWaitingForOwner',
    'assistantStatusSearchingLocal',
    'assistantStatusVerifyingDelivery',
    'coworkQuestionWizardNext',
    'coworkQuestionWizardSubmit',
    'escrowStateCreated',
    'escrowStateDisputed',
    'tradeBadgeP2PLabel',
    'tradeBadgeEscrowTooltip',
    'metaAppPinWriteTitle',
    'mobilePageCardHeader',
  ]) {
    assert.ok(subset.en[key], `expected en translation for ${key}`);
    assert.ok(subset.zh[key], `expected zh translation for ${key}`);
  }
});

test('trimmed mobile renderer i18n module is dramatically smaller than full desktop i18n.ts', () => {
  const fullBytes = fs.statSync(RENDERER_I18N_PATH).size;
  const trimmedCode = buildTrimmedMobileRendererI18nCode(REPO_ROOT);
  const trimmedBytes = Buffer.byteLength(trimmedCode, 'utf8');

  assert.ok(fullBytes > 300_000, `expected full i18n.ts > 300 KB, got ${fullBytes}`);
  assert.ok(trimmedBytes < 40_000, `expected trimmed mobile i18n < 40 KB, got ${trimmedBytes}`);
  assert.ok(trimmedCode.includes('export const i18nService'), 'must export i18nService');
  assert.ok(trimmedCode.includes('tIn(language, key)'), 'must support tIn()');
});

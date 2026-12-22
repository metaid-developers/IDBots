import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { normalizeMainlandPhoneInput } from '../src/mobile/login/phoneInput.ts';
import {
  isPreparingTerminalStatus,
  preparingTerminalCopyKey,
} from '../src/mobile/login/PreparingScreen.tsx';
import { loginEnTranslations, loginZhTranslations } from '../src/mobile/login/loginCopy.ts';
import { AccountDeleteSheet } from '../src/mobile/app/screens/me/AccountPage.tsx';
import { mobileI18n } from '../src/mobile/i18n.ts';

test('normalizeMainlandPhoneInput strips +86, 86, 0086, and formatting characters', () => {
  assert.equal(normalizeMainlandPhoneInput('13800138000'), '13800138000');
  assert.equal(normalizeMainlandPhoneInput('+8613800138000'), '13800138000');
  assert.equal(normalizeMainlandPhoneInput('+86 138 0013 8000'), '13800138000');
  assert.equal(normalizeMainlandPhoneInput('+86-138-0013-8000'), '13800138000');
  assert.equal(normalizeMainlandPhoneInput('8613800138000'), '13800138000');
  assert.equal(normalizeMainlandPhoneInput('86-138-0013-8000'), '13800138000');
  assert.equal(normalizeMainlandPhoneInput('008613800138000'), '13800138000');
  assert.equal(normalizeMainlandPhoneInput('0086 138 0013 8000'), '13800138000');
  assert.equal(normalizeMainlandPhoneInput('138 0013 8000'), '13800138000');
  assert.equal(normalizeMainlandPhoneInput('+86 1380013800'), '1380013800');
  // Partial typing starting with 86 is not stripped prematurely.
  assert.equal(normalizeMainlandPhoneInput('86138'), '86138');
  // Extra trailing digits beyond 11 are clamped.
  assert.equal(normalizeMainlandPhoneInput('1380013800099'), '13800138000');
});

test('PreparingScreen treats failed, stopped, and suspended as terminal with bilingual copy', () => {
  for (const status of ['failed', 'stopped', 'suspended'] as const) {
    assert.equal(isPreparingTerminalStatus(status), true);
    const key = preparingTerminalCopyKey(status);
    assert.ok(key, `expected copy key for ${status}`);
    assert.ok(loginZhTranslations[key]?.length, `expected zh copy for ${key}`);
    assert.ok(loginEnTranslations[key]?.length, `expected en copy for ${key}`);
  }
  for (const status of ['provisioning', 'booting', 'onboarding', 'ready', 'degraded', 'upgrading', null, undefined] as const) {
    assert.equal(isPreparingTerminalStatus(status), false);
    assert.equal(preparingTerminalCopyKey(status), null);
  }
});

test('AccountDeleteSheet renders inline error alert when error prop is set', () => {
  const previous = mobileI18n.getLanguage();
  try {
    mobileI18n.setLanguage('en');
    const cleanHtml = renderToStaticMarkup(
      React.createElement(AccountDeleteSheet, {
        busy: false,
        done: false,
        reason: '',
        confirmText: '',
        onReasonChange: () => {},
        onConfirmTextChange: () => {},
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    assert.doesNotMatch(cleanHtml, /data-testid="account-delete-error"/);

    const errHtml = renderToStaticMarkup(
      React.createElement(AccountDeleteSheet, {
        busy: false,
        done: false,
        error: 'Could not submit deletion request. Please try again.',
        reason: '',
        confirmText: 'DELETE',
        onReasonChange: () => {},
        onConfirmTextChange: () => {},
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    assert.match(errHtml, /data-testid="account-delete-error"/);
    assert.match(errHtml, /role="alert"/);
    assert.match(errHtml, /Could not submit deletion request/);
  } finally {
    mobileI18n.setLanguage(previous);
  }
});

test('AccountPage clears session on deletion and surfaces errors on logout/delete failures', () => {
  const source = readFileSync(
    new URL('../src/mobile/app/screens/me/AccountPage.tsx', import.meta.url),
    'utf8',
  );
  // Deletion path unregisters push and calls logout() after requestAccountDeletion succeeds.
  const doDeleteSection = source.slice(source.indexOf('const doDelete'), source.indexOf('return ('));
  assert.match(doDeleteSection, /await requestAccountDeletion\(reason\.trim\(\) \|\| undefined\)/);
  assert.match(doDeleteSection, /await logout\(\)/);
  assert.match(doDeleteSection, /setActionError\(t\('mobile\.me\.deleteFailed'\)\)/);
  // Logout path handles errors and does not let push-unregister failure block logout.
  const doLogoutSection = source.slice(source.indexOf('const doLogout'), source.indexOf('const doDelete'));
  assert.match(doLogoutSection, /setActionError\(t\('mobile\.me\.logoutFailed'\)\)/);
});

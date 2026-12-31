import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import UserProfileAvatarButton from '../src/renderer/features/userProfile/UserProfileAvatarButton';
import { getUserProfileCopy } from '../src/renderer/features/userProfile/i18n';
import { refreshUserProfileIdentity, resetUserProfileStoresForTests } from '../src/renderer/features/userProfile/userProfileStore';

test('the empty profile entry is a single action with a localized name and no upload target', () => {
  const html = renderToStaticMarkup(<UserProfileAvatarButton />);
  assert.equal(html.match(/<button /g)?.length, 1);
  assert.match(html, /data-user-profile-has-avatar="false"/);
  assert.match(html, /aria-label="[^"]+" aria-haspopup="dialog"/);
  assert.match(html, /data-slot="user-profile-avatar-empty-slot" aria-hidden="true"/);
  assert.doesNotMatch(html, /border-dashed|<input|<img/);
  assert.equal(getUserProfileCopy('zh').avatarSlotEmptyHint, '我的 · 设置头像');
  assert.equal(getUserProfileCopy('en').avatarSlotEmptyHint, 'My profile · Set avatar');
});

test('a profile with an avatar keeps the same hit area and names the owner', async (t) => {
  const before = renderToStaticMarkup(<UserProfileAvatarButton />);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const identity = { name: 'Studio Tester', avatar: 'data:image/png;base64,AA==' };
  t.after(() => {
    resetUserProfileStoresForTests();
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { electron: { userIdentity: { get: async () => ({ success: true, identity }) } } },
  });
  await refreshUserProfileIdentity();
  const after = renderToStaticMarkup(<UserProfileAvatarButton />);
  assert.match(after, /data-user-profile-has-avatar="true"/);
  assert.match(after, /aria-label="[^"]*Studio Tester"/);
  assert.doesNotMatch(after, /user-profile-avatar-empty-slot/);
  const trigger = (markup: string) => markup.match(/<button [^>]*class="([^"]+)"/)?.[1];
  assert.match(trigger(before) ?? '', /size-12/);
  assert.equal(trigger(after), trigger(before));
  for (const markup of [before, after]) assert.match(markup, /size-10 rounded-\[10px\]/);
});

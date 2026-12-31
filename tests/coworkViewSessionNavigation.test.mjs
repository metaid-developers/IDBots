import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appSource = fs.readFileSync(path.join(root, 'src/renderer/App.tsx'), 'utf8');

test('route managed links before switching to BotWorks and switch home before selecting a real chat', () => {
  const listenerStart = appSource.indexOf("window.addEventListener('cowork:viewSession'");
  assert.notEqual(listenerStart, -1, 'cowork:viewSession listener must exist');

  const effectStart = appSource.lastIndexOf('useEffect(() => {', listenerStart);
  const listenerEnd = appSource.indexOf("window.removeEventListener('cowork:viewSession'", listenerStart);
  const effectSource = appSource.slice(effectStart, listenerEnd);

  const switchIndex = effectSource.indexOf('botBrowserShell.switchToHome()');
  const route = effectSource.indexOf('openManagedProcess(session.id, session)');
  assert.ok(route > effectSource.indexOf('!isBotWorksConversation(session)'));
  assert.ok(switchIndex > route && effectSource.slice(route, switchIndex).includes('return false;'),
    'managed sessions must not switch to BotWorks');
  assert.ok(effectSource.indexOf('return true;',switchIndex) > switchIndex, 'only select a chat after switching home');
  const service = fs.readFileSync(path.join(root, 'src/renderer/services/cowork.ts'), 'utf8');
  const guard = service.indexOf('!options.beforeSelect(result.session)');
  const select = service.indexOf('store.dispatch(setCurrentSession(result.session))',service.indexOf('async loadSession(sessionId:'));
  assert.ok(guard > 0 && guard < select, 'an intercepted view must not briefly select the hidden transcript');
});

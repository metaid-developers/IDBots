import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { IMStore } from '../src/main/im/imStore';
import { DEFAULT_IM_CONFIG } from '../src/renderer/types/im';
import { commitIMText } from '../src/renderer/components/im/IMTextInput';

test('tabbing through IM fields never submits a snapshot, deliberate edits and clears still commit', () => {
  const writes: string[] = [];
  const save = (next: string) => { writes.push(next); };
  commitIMText('loaded', null, save);
  commitIMText('same', 'same', save);
  assert.deepEqual(writes, []);
  commitIMText('old', 'new', save);
  commitIMText('new', '', save);
  assert.deepEqual(writes, ['new', '']);
});

test('global Settings save must not replace an unopened IM panel with renderer defaults', async t => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  t.after(() => db.close());
  const im = new IMStore(db, () => {});
  const binding = { enabled: true, metabotId: 17 };
  const route = () => {
    const { enabled, metabotId } = im.getConfig().telegram;
    return { enabled, metabotId };
  };
  im.setTelegramConfig(binding);
  assert.deepEqual(route(), binding);
  // Exercise the old payload on an isolated database. The store deliberately
  // supports disabling a route, so prevention belongs to the owner of Save.
  im.setConfig(DEFAULT_IM_CONFIG);
  assert.deepEqual(route(), { enabled: false, metabotId: null });
  im.setTelegramConfig(binding);
  const settings = readFileSync('src/renderer/components/Settings.tsx', 'utf8');
  assert.doesNotMatch(settings, /imService\.updateConfig|electron\.im\.setConfig|state\.im\.config/);
  assert.match(settings, /case 'im':\s*return <IMSettings/);
  assert.deepEqual(route(), binding);
});

test('saving one channel setting leaves other platforms and the rest of the same route intact', async t => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  t.after(() => db.close());
  const im = new IMStore(db, () => {});
  im.setTelegramConfig({ enabled: true, metabotId: 17 });
  im.setFeishuConfig({ enabled: true, metabotId: 18 });
  const other = im.getConfig().feishu;
  im.setTelegramConfig({ proxyUrl: 'http://localhost:9000' });
  im.setTelegramConfig({ metabotId: 19 });
  assert.equal(im.getConfig().telegram.enabled, true);
  assert.equal(im.getConfig().telegram.metabotId, 19);
  assert.equal(im.getConfig().telegram.proxyUrl, 'http://localhost:9000');
  assert.deepEqual(im.getConfig().feishu, other);

  const component = readFileSync('src/renderer/components/im/IMSettings.tsx', 'utf8');
  assert.doesNotMatch(component, /updateConfig\((?:config\)|.*\.im\.config)/);
  assert.equal((component.match(/<IMTextInput\b/g) || []).length, 7);
  assert.match(component, /updateConfig\(\{ \[platform\]: \{ metabotId \} \}\)/);
  assert.match(component, /updateConfig\(\{ settings: \{ channelPermissions \} \}\)/);
});

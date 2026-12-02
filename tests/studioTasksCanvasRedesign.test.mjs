import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');

const repoRoot = path.resolve(import.meta.dirname, '..');

test('Studio Tasks Canvas read projections: enriches sessionLinks with cowork_sessions metadata and summarizes sessionCount / primarySessionId', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-task-canvas-'));
  const sqliteStore = await SqliteStore.create(dir);
  try {
    const db = sqliteStore.getDatabase();
    const now = Date.now();
    // Seed real cowork_sessions rows to verify read-time title / metabot / status enrichment
    db.run(
      `INSERT INTO cowork_sessions (id, title, status, cwd, system_prompt, metabot_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['sess-origin', '商业化主线立项讨论', 'idle', '/tmp', '', 1, now - 60_000, now - 60_000],
    );
    db.run(
      `INSERT INTO cowork_sessions (id, title, status, cwd, system_prompt, metabot_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['sess-worker-1', 'Builder阿码：钱包多签回归测试', 'running', '/tmp', '', 15, now - 30_000, now - 10_000],
    );

    const store = new LongTermTaskStore(db, sqliteStore.getSaveFunction(), {
      resolveParticipants: (ids) =>
        ids.map((id) => ({
          id,
          name: id === 1 ? 'TwinBot' : id === 15 ? 'Builder阿码' : `Bot-${id}`,
          avatar: null,
        })),
    });

    const created = store.createUnifiedTask(
      {
        title: 'AI 互联网商业化主线',
        goal: '完成移动端与多签主链路闭环',
        originSessionId: 'sess-origin',
        isLongTerm: true,
        subtasks: [
          { title: '多签安全回归测试', assigneeMetabotId: 15 },
          { title: '上线灰度验收' },
        ],
      },
      'twin',
    );
    assert.equal(created.ok, true);
    const task = created.value;
    const sub1 = task.subtasks[0];

    store.bindSession(sub1.id, 'sess-worker-1', 'twin');
    store.linkSession(task.id, 'sess-worker-1', {
      role: 'worker_exec',
      subtaskId: sub1.id,
      channel: 'studio',
    });

    const detail = store.getTask(task.id);
    assert.ok(detail);
    assert.equal(detail.sessionCount, 2);
    assert.equal(detail.primarySessionId, 'sess-worker-1');

    const links = detail.sessionLinks ?? [];
    assert.equal(links.length, 2);
    const workerLink = links.find((l) => l.sessionId === 'sess-worker-1');
    const originLink = links.find((l) => l.sessionId === 'sess-origin');
    assert.ok(workerLink);
    assert.equal(workerLink.role, 'worker_exec');
    assert.equal(workerLink.sessionTitle, 'Builder阿码：钱包多签回归测试');
    assert.equal(workerLink.sessionMetabotId, 15);
    assert.equal(workerLink.sessionStatus, 'running');

    assert.ok(originLink);
    assert.equal(originLink.role, 'origin');
    assert.equal(originLink.sessionTitle, '商业化主线立项讨论');
    assert.equal(originLink.sessionMetabotId, 1);

    // When subtask enters waiting_owner, its session remains prioritized as primarySessionId
    store.waitSubtask(sub1.id, { kind: 'owner', note: '请确认是否放行主网广播' }, 'twin');
    const board = store.listBoard();
    const card = board.cards.find((c) => c.id === task.id);
    assert.ok(card);
    assert.equal(card.sessionCount, 2);
    assert.equal(card.primarySessionId, 'sess-worker-1');
  } finally {
    try { sqliteStore.close?.(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Studio Tasks Direction C UI invariants: Peek Drawer, 5-lane Canvas, and 3-Zone Detail Hub controls exist', () => {
  const board = fs.readFileSync(
    path.join(repoRoot, 'src/renderer/components/longTermTasks/LongTermTasksBoard.tsx'),
    'utf8',
  );
  const peek = fs.readFileSync(
    path.join(repoRoot, 'src/renderer/components/longTermTasks/LongTermTaskPeekDrawer.tsx'),
    'utf8',
  );
  const detail = fs.readFileSync(
    path.join(repoRoot, 'src/renderer/components/longTermTasks/LongTermTaskDetail.tsx'),
    'utf8',
  );

  assert.match(board, /LongTermTaskPeekDrawer/);
  assert.match(board, /defining_paused/);
  assert.match(peek, /data-slot="task-peek-drawer"/);
  assert.match(peek, /longTermTask\.peek\.expandDetail/);
  assert.match(detail, /role="switch"/);
  assert.match(detail, /selectedSubtask\.submission/);
  assert.match(detail, /longTermTask\.sessions\.title/);
  // MetaTask progress chip must subscribe reactively via useSelector rather than reading store.getState() directly.
  assert.doesNotMatch(detail, /store\.getState\(\)/);
  assert.match(detail, /useSelector\(\(state: RootState\)\s*=>\s*\{[\s\S]*state\.metatask\.board\?\.tasks/);
});

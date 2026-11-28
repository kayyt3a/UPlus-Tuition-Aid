// "My mistakes" deck: wrong answers join it; two correct answers on different days clear it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), { DatabaseSync } = require('node:sqlite');
const { startApp } = require('./helpers');
let A; before(async () => { A = await startApp(); }); after(() => A.stop());

test('a wrong answer joins the deck, and only clears after correct answers on two different days', async () => {
  const f = await A.family('m1@ex.com'), admin = await A.login('admin@uplus.test', 'admin123');
  const ans = (qid, given) => A.call(f.cookie, '/api/answer', { method: 'POST', body: { childId: f.child, qid, given, ms: 2000 } });
  const deck = async () => (await A.call(f.cookie, `/api/children/${f.child}/stats`)).json.stats.mistakes;
  const session = async () => (await A.call(f.cookie, `/api/questions?childId=${f.child}&mode=mistakes&n=10`)).json.questions.map(q => q.id).sort();
  assert.equal(await deck(), 0);
  await ans('m5-002', '25'); await ans('m5-001', '1/2'); await ans('m5-003', '30'); // two wrong, one right
  assert.equal(await deck(), 2); assert.deepEqual(await session(), ['m5-001', 'm5-002']);
  const r1 = await ans('m5-002', '30'); await ans('m5-002', '30'); // right twice, same day
  assert.equal(await deck(), 2, 'same-day repeats do not clear it');
  const db = new DatabaseSync(path.join(A.dir, 't.db')); const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  db.prepare('UPDATE attempts SET day=? WHERE id=?').run(yesterday, r1.json.attemptId); db.close(); // pretend the first correct answer was yesterday
  assert.equal(await deck(), 1, 'correct on two different days clears it'); assert.deepEqual(await session(), ['m5-001']);
  await ans('m5-001', '1/2'); assert.equal(await deck(), 1, 'a new mistake would reset progress; a single correct day is not enough');
  await A.call(admin, '/api/admin/questions/m5-001', { method: 'DELETE' });
  assert.equal(await deck(), 0, 'removed questions leave the deck');
});
